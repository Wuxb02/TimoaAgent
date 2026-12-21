"""用隔离数据目录和真实 Electron、Uvicorn、SQLite 进行联调。"""

import asyncio
import multiprocessing
import os
import secrets
import socket
import subprocess
import time
from pathlib import Path
from unittest.mock import patch

import httpx
import pytest
import uvicorn

from kore_next.agent import ModelClient, ModelReply
from kore_next.application import Application
from kore_next.config import Settings
from kore_next.secrets import SecretStore
from kore_next.server import create_app


async def local_reply(self, messages, *args, **kwargs):
    # 只替换模型边界，不模拟 RPC、审批、工具、调度或数据库。
    latest = messages[-1]
    text = latest.get("content") or ""
    if latest["role"] == "tool":
        if "Activated tools are available" in text:
            title = next(m["content"] for m in reversed(messages) if m["role"] == "user")
            args = {"path": title + ".txt", "title": title}
            tool = dict(id="publish", name="publish_file", arguments=args)
            return ModelReply("", None, [tool], {})
        return ModelReply("工具返回 " + text, None, [], {})
    if text in {"审批样例", "第二审批"}:
        path = "approval-test.txt" if text == "审批样例" else "second-test.txt"
        tool = dict(id="write-1", name="write_file", arguments={"path": path, "content": "sample"})
        return ModelReply("", None, [tool], {})
    if text == "后台样例":
        await asyncio.sleep(2)
    if text in {"后台样例", "并行样例"}:
        tool = dict(id="catalog", name="tool_catalog", arguments={"query": "publish_file"})
        return ModelReply("", None, [tool], {})
    if text == "中断样例":
        await asyncio.sleep(4)
    if text == "故障样例":
        raise RuntimeError("预期联调故障")
    return ModelReply("已收到 " + text, None, [], {})


class FixtureHost(Application):
    async def start(self):
        await super().start()
        if not await self.db.fetchone("SELECT 1 FROM notifications"):
            original = self.reminders.call

            async def hold_response(method, params):
                result = await original(method, params)
                if method == "reminder.create" and params.get("message") == "test-only-2":
                    # 事务已提交，等测试端终止进程，模拟响应丢失。
                    await asyncio.Event().wait()
                return result

            self.reminders.call = hold_response
            return
        for title in ("后台样例", "并行样例"):
            (self.settings.workspace_dir / (title + ".txt")).write_text(title)
        cid = (await self.conversation_create({}))["conversation"]["id"]
        run = await self._new_run(cid, "偏好来源样例", "normal")
        await self.db.execute("UPDATE runs SET status='completed' WHERE id=?", (run["id"],))
        item = await self.memory_service.create(
            title="联调偏好",
            summary="简洁",
            content="简洁",
            source_type="run",
            source_ref=run["id"],
        )
        fields = ["relevance", "source", "applicability", "sensitive_information", "prompt_injection"]
        await self.memory_service.approve(item["id"], reviewer="test", checks=dict.fromkeys(fields, True))
        await self.permission_rules.add(
            tool_name="read_file", arguments={"path": "sample"}, scope="global",
            scope_id="*", effect="allow", description="test",
        )


class LiveMemoryHost(Application):
    async def start(self):
        await super().start()
        fields = ["relevance", "source", "applicability", "sensitive_information", "prompt_injection"]
        checks = dict.fromkeys(fields, True)
        base = dict(title="Python formatting", applicability="user", source_ref="manual")
        old = (await self.memory_propose(dict(base, summary="Use Ruff", content="Ruff")))["memory"]
        await self.memory_approve(dict(memory_id=old["id"], checks=checks))
        update = dict(base, memory_id=old["id"], summary="Use Black", content="Black")
        new = (await self.memory_revise(update))["memory"]
        await self.memory_approve(dict(memory_id=new["id"], checks=checks))


def serve(root, port, live_key=None, native=False):
    settings = Settings(
        data_dir=root / "data",
        workspace_dir=root / "work",
        user_skills_dir=root / "skills",
        port=port,
        computer_enabled=native,
        api_key="",
        memory_embedding_api_key="",
        web_dir=None,
    )
    if live_key:
        from kore_next.agent import ToolExecutor

        with (
            patch.object(SecretStore, "permission_signing_key", return_value=secrets.token_bytes(32)),
            patch.object(SecretStore, "get", return_value=""),
            patch.object(ToolExecutor, "tool_definitions", return_value=([], [])),
            patch.object(LiveMemoryHost, "_post_run"),
        ):
            host = LiveMemoryHost(settings)

            async def model_config():
                return dict(provider="openai", model="deepseek-flash", api_key=live_key,
                            base_url="https://api.deepseek.com")

            host._active_model_config = model_config
            uvicorn.run(create_app(host, root / "pair"), host="127.0.0.1", port=port, log_level="error")
        return
    with (
        patch.object(SecretStore, "permission_signing_key", return_value=secrets.token_bytes(32)),
        patch.object(SecretStore, "get", return_value=""),
        patch.object(ModelClient, "complete", local_reply),
    ):
        host = FixtureHost(settings)
        if native:
            async def heartbeat(*args, **kwargs):
                # 只驱动原生会话，不截屏或发送键鼠事件。
                rid = next(iter(host.running))
                client = host.computer
                session = client._acquire_lease(rid)
                await client.request("begin_session", {"session_id": session.session_id})
                while True:
                    state = await client.request("status", {})
                    assert state["session_id"] == session.session_id
                    await asyncio.sleep(0.1)

            ModelClient.complete = heartbeat

            async def check_release(params):
                result = await Application.run_interrupt(host, params)
                assert host.computer.session is None
                assert (await host.computer.request("status", {}))["session_id"] is None
                await host.db.set_json("native_released", True)
                return result

            host.run_interrupt = check_release
        uvicorn.run(create_app(host, root / "pair"), host="127.0.0.1", port=port, log_level="error", access_log=False)


def start_host(root, port, live_key=None, *, native=False):
    process = multiprocessing.get_context("spawn").Process(
        target=serve,
        args=(root, port, live_key, native),
        daemon=True,
    )
    process.start()
    with httpx.Client(trust_env=False) as client:
        for _ in range(100):
            if not process.is_alive():
                raise RuntimeError("测试 Host 启动失败")
            try:
                if client.get(f"http://127.0.0.1:{port}/health").is_success:
                    return process
            except httpx.ConnectError:
                time.sleep(0.1)
    process.kill()
    process.join()
    raise TimeoutError


@pytest.mark.skipif(os.getenv("TEST_ELECTRON") != "1", reason="需 Electron")
def test_real_desktop(tmp_path):
    import sqlite3

    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    desktop = Path(__file__).resolve().parents[2] / "desktop"
    host = start_host(tmp_path, port)
    try:
        with subprocess.Popen(
            ["node_modules/.bin/electron", "real-host.e2e.cjs"],
            cwd=desktop,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
            env=dict(os.environ, TEST_ROOT=str(tmp_path), TEST_PORT=str(port)),
        ) as client:
            for line in client.stdout:
                print(line.strip())
                if line.strip() == "restart":
                    host.kill()
                    host.join()
                    time.sleep(5)
                    host = start_host(tmp_path, port)
                    client.stdin.write("ready\n")
                    client.stdin.flush()
            assert client.wait(timeout=10) == 0
    finally:
        host.kill()
        host.join()
    db = sqlite3.connect(tmp_path / "data" / "koreagent-next.db")
    try:
        assert db.execute("SELECT COUNT(*) FROM runs WHERE recovered_from_run_id IS NOT NULL AND status='completed'").fetchone()[0] == 1
        assert db.execute("SELECT COUNT(*) FROM reminders WHERE message='test-only-2'").fetchone()[0] == 1
        assert not list((tmp_path / "pair").glob("*.pending"))
        artifacts = db.execute(
            "SELECT r.user_message, json_extract(a.data_json,'$.title') FROM artifacts a "
            "JOIN runs r ON r.id=json_extract(a.data_json,'$.run_id') "
            "AND r.conversation_id=json_extract(a.data_json,'$.conversation_id')"
        ).fetchall()
        assert sorted(artifacts) == sorted((name, name) for name in ("后台样例", "并行样例"))
        assert not (tmp_path / "work" / "approval-test.txt").exists()
        assert not (tmp_path / "work" / "second-test.txt").exists()
        assert db.execute("SELECT COUNT(*) FROM task_continuations").fetchone()[0] == 1
        assert not db.execute("SELECT 1 FROM messages WHERE content LIKE '%test-only-%'").fetchall()
        assert not db.execute("SELECT 1 FROM runs WHERE user_message LIKE '%test-only-%'").fetchall()
        assert db.execute("SELECT COUNT(*) FROM approvals WHERE status='denied'").fetchone()[0] == 2
        assert db.execute("SELECT COUNT(*) FROM runs WHERE status='completed'").fetchone()[0] >= 3
        assert db.execute("SELECT COUNT(*) FROM notifications").fetchone()[0] == 2
        assert db.execute("SELECT COUNT(*) FROM reminders WHERE parent_id IS NOT NULL").fetchone()[0] == 1
        assert not db.execute("SELECT 1 FROM events WHERE data_json LIKE '%test-only-%'").fetchall()
    finally:
        db.close()


@pytest.mark.skipif(os.getenv("TEST_DEEPSEEK") != "1", reason="需交互输入临时密钥")
def test_live_memory(tmp_path):
    import getpass
    import sqlite3

    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    desktop = Path(__file__).resolve().parents[2] / "desktop"
    key = getpass.getpass("DeepSeek: ")
    if not key:
        pytest.fail("未提供测试凭据")
    host = start_host(tmp_path, port, key)
    del key
    try:
        subprocess.run(
            ["node_modules/.bin/electron", "real-host.e2e.cjs"],
            cwd=desktop,
            env=dict(os.environ, TEST_ROOT=str(tmp_path), TEST_PORT=str(port), LIVE_MEMORY_CASE="1"),
            check=True,
            timeout=90,
        )
    finally:
        host.kill()
        host.join()
    with sqlite3.connect(tmp_path / "data" / "koreagent-next.db") as db:
        (answer, mid), = db.execute(
            "SELECT m.content,i.memory_id FROM messages m JOIN memory_inputs i ON m.id=i.message_id "
            "WHERE m.role='assistant'"
        ).fetchall()
        assert "Black" in answer and "Ruff" not in answer
        assert f"[memory:{mid}]" in answer


@pytest.mark.skipif(os.getenv("TEST_NATIVE_STOP") != "1", reason="需要 macOS 原生助手")
def test_native_stop(tmp_path):
    import sqlite3

    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    desktop = Path(__file__).resolve().parents[2] / "desktop"
    host = start_host(tmp_path, port, native=True)
    try:
        subprocess.run(
            ["node_modules/.bin/electron", "real-host.e2e.cjs"],
            cwd=desktop,
            env=dict(os.environ, TEST_ROOT=str(tmp_path), TEST_PORT=str(port), NATIVE_STOP_CASE="1"),
            check=True,
            timeout=90,
        )
        with sqlite3.connect(tmp_path / "data" / "koreagent-next.db") as db:
            assert db.execute("SELECT status FROM runs").fetchall() == [("interrupted",)]
            assert db.execute("SELECT value_json FROM kv WHERE key='native_released'").fetchone() == ("true",)
    finally:
        host.kill()
        host.join()
