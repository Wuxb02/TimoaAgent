import asyncio
import secrets
from unittest.mock import AsyncMock, patch

import pytest

from kore_next.agent import ModelClient, ModelReply
from kore_next.application import Application, RpcFault
from kore_next.config import Settings
from kore_next.desktop_api import DesktopAPI
from kore_next.secrets import SecretStore


@pytest.fixture
async def api(tmp_path):
    settings = Settings(
        data_dir=tmp_path / "data",
        workspace_dir=tmp_path / "work",
        user_skills_dir=tmp_path / "skills",
        api_key="",
        memory_embedding_api_key="",
        computer_enabled=False,
    )
    with (
        patch.object(SecretStore, "permission_signing_key", return_value=secrets.token_bytes(32)),
        patch.object(SecretStore, "get", return_value=""),
    ):
        app = Application(settings)
        await app.start()
        try:
            yield DesktopAPI(app, tmp_path / "private")
        finally:
            await app.close()


async def test_permissions(api):
    store = api.app.permission_rules
    args = dict(tool_name="write_file", arguments={"path": "sample"})
    rule = await store.add(**args, scope="global", scope_id="*", effect="allow", description="test")
    target = dict(args, conversation_id="c", run_id="r")
    assert (await store.evaluate(**target)).effect == "allow"
    (item,) = await api.dispatch("permissions.list", {})
    assert item["id"] == rule["id"] and "matcher_json" not in item
    await api.dispatch("permissions.revoke", item)
    assert (await store.evaluate(**target)).effect == "ask"


async def test_temporary_chat(api):
    messages = [{"role": "user", "content": "独立会话"}]
    reply = ModelReply("ok", None, [], {})
    with patch.object(ModelClient, "complete", new=AsyncMock(return_value=reply)) as model:
        assert await api.dispatch("temporary.chat", dict(messages=messages)) == "ok"
        model.assert_awaited_once_with(messages, [], [])
    for table in ["messages", "events", "memories", "runs"]:
        assert not await api.app.db.fetchall(f"SELECT * FROM {table}")


async def test_memory_management(api):
    memory = api.app.memory_service
    item = await memory.create(title="偏好", summary="简洁", content="中文简洁", reason="manual", source_ref="manual")
    checks = dict.fromkeys(["relevance", "source", "applicability", "sensitive_information", "prompt_injection"], True)
    await memory.approve(item["id"], reviewer="test", checks=checks)
    for method, status in [("archive", "archived"), ("restore", "active")]:
        await api.dispatch("memory." + method, item)
        assert (await memory.get(item["id"], touch=False))["status"] == status
    await api.dispatch("memory.delete", item)
    await memory.initialize()
    assert not await api.app.db.fetchall("SELECT * FROM memories")
    assert not await api.app.db.fetchall("SELECT * FROM memories_fts")
    assert not memory.store.path(item["id"]).exists()


async def test_recovery_lock(api):
    app = api.app
    cid = (await app.conversation_create({}))["conversation"]["id"]
    run = await app._new_run(cid, "test", "normal")
    rid = run["id"]
    await app.db.execute("UPDATE runs SET status='interrupted' WHERE id=?", (rid,))
    await app.checkpoints.save(run_id=rid, conversation_id=cid, sequence=1, state={"next_step": 1})
    with patch.object(app, "_execute_run", new=AsyncMock(return_value={})):
        results = await asyncio.gather(
            *(app.run_recover({"run_id": rid}) for _ in range(2)),
            return_exceptions=True,
        )
    assert sum(isinstance(result, RpcFault) for result in results) == 1
    assert len(await app.db.fetchall("SELECT * FROM runs WHERE recovered_from_run_id=?", (rid,))) == 1


async def test_desktop_access(api):
    import httpx
    from fastapi import FastAPI

    assert "reminder.create" not in api.app.methods()
    await api.register()
    server = FastAPI()
    server.add_api_route("/desktop", api.endpoint, methods=["POST"])
    transport = httpx.ASGITransport(app=server)
    auth = {"Authorization": "Bearer " + api.token}
    request = {"method": "reminder.list", "params": {}}
    async with httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1") as client:
        for headers in [{}, {**auth, "Origin": ""}, {"Authorization": "Bearer wrong"}, {**auth, "Origin": "https://example.org"}]:
            assert (await client.post("/desktop", headers=headers, json=request)).status_code == 403
        assert (await client.post("/desktop", headers=auth, json=request)).json()["result"]["items"] == []
        for name in ["delivery.claim", "conversation.send", "model_settings.get"]:
            reply = await client.post("/desktop", headers=auth, json=dict(request, method=name))
            assert reply.json() == {"error": "NOT_ALLOWED"}
        api.token = secrets.token_hex(32)
        assert (await client.post("/desktop", headers=auth, json=request)).status_code == 403
    before = await api.dispatch("inbox.watch", {})
    watch = asyncio.create_task(api.dispatch("inbox.watch", {"version": before}))
    await asyncio.sleep(0)
    await api.dispatch("reminder.preferences.update", {"timezone": "UTC"})
    assert await asyncio.wait_for(watch, 1) != before


async def test_approval_race_and_unknown_effect(api):
    app = api.app
    cid = (await app.conversation_create({}))["conversation"]["id"]
    run = await app._new_run(cid, "test", "normal")
    rid = run["id"]
    await app.db.execute("UPDATE runs SET status='interrupted' WHERE id=?", (rid,))
    await app.checkpoints.save(run_id=rid, conversation_id=cid, sequence=1, state={"next_step": 1})
    await app._event(run, "tool_call", step=1, tool_call={"name": "write_file"})
    with pytest.raises(RpcFault, match="未核实"):
        await app.run_recover({"run_id": rid})
    await app.checkpoints.save(run_id=rid, conversation_id=cid, sequence=2, state={"next_step": 2})
    with pytest.raises(RpcFault, match="外部操作"):
        await app.run_recover({"run_id": rid})
    waiter = asyncio.create_task(app._request_approval(rid, "call", {"tool_name": "write_file"}, "test"))
    async with asyncio.timeout(3):
        while not app.approval_waiters:
            await asyncio.sleep(0.01)
    aid = next(iter(app.approval_waiters))
    results = await asyncio.gather(*(app.approval_deny({"approval_id": aid}) for _ in range(2)), return_exceptions=True)
    assert sum(isinstance(result, RpcFault) for result in results) == 1
    assert not await waiter


async def test_memory_input_and_switch(api):
    app = api.app
    checks = dict.fromkeys(["relevance", "source", "applicability", "sensitive_information", "prompt_injection"], True)

    async def review(item):
        await app.memory_approve({"memory_id": item["id"], "checks": checks})

    base = dict(applicability="user", title="Python formatting", summary="Use Ruff", content="Ruff", source_ref="manual")
    item = (await app.memory_propose(base))["memory"]
    await review(item)
    update = dict(base, summary="Use Black", content="Black", memory_id=item["id"])
    new = (await app.memory_revise(update))["memory"]
    await review(new)

    async def ask():
        answer = f"OK [memory:{new['id']}] [memory:{item['id']}]"
        reply = ModelReply(answer, None, [], {})
        with patch.object(ModelClient, "complete", new=AsyncMock(return_value=reply)) as model, patch.object(app, "_post_run", new=AsyncMock()):
            cid = (await app.conversation_create({}))["conversation"]["id"]
            result = await app.conversation_send({"conversation_id": cid, "content": "Python formatting"})
            messages = (await app.conversation_get({"conversation_id": cid}))["messages"]
            return model.await_args.args[0][0]["content"], messages[-1], result["run"]["id"]

    content, response, rid = await ask()
    assert "Use Black" in content and "Use Ruff" not in content
    assert response["memory_inputs"][0]["id"] == new["id"]
    assert response["memory_citations"] == [{"id": new["id"], "title": "Python formatting"}]
    await api.dispatch("memory.enabled", {"enabled": False})
    assert not await api.dispatch("memory.enabled", {})
    with pytest.raises(RpcFault):
        await app.tool_call("memory_list", {}, run_id=rid, mode="normal")
    content, response, _ = await ask()
    assert "Use Black" not in content and "memory_inputs" not in response
    await api.dispatch("memory.enabled", {"enabled": True})
    await api.dispatch("memory.delete", new)
    assert "Use Black" not in (await ask())[0]


async def test_task_continuation_is_scoped(api):
    app = api.app
    tasks = app.task_service
    task = await tasks.create(title="写报告", goal="授权目标", conversation_id="old")
    await tasks.create(title="其他", goal="未选目标", conversation_id="old")
    pending = await tasks.create(title="计划", goal="未批准", status="pending")
    with pytest.raises(ValueError, match="NOT_ACTIVE"):
        await api.dispatch("task.continue", pending)
    cid = await api.dispatch("task.continue", task)
    assert not (await app.conversation_get({"conversation_id": cid}))["messages"]
    assert not await tasks.active_context("other")
    assert not await tasks.active_context(None)
    text = await tasks.active_context(cid, run_id="authorized")
    assert "授权目标" in text and "未选目标" not in text
    assert "authorized" in (await tasks.get(task["id"]))["run_ids"]
    await app.conversation_delete({"conversation_id": cid})
    assert not await tasks.active_context(cid)


@pytest.mark.parametrize(
    "name,args",
    [
        ("shell", {"command": "rm isolated-sample.txt"}),
        ("http_request", {"method": "POST", "url": "https://example.invalid/messages"}),
        ("http_request", {"method": "PUT", "url": "https://example.invalid/publications"}),
    ],
)
async def test_sensitive_tools_wait_before_effect(api, name, args):
    from kore_next.agent import ToolExecutor

    app = api.app
    tool = ToolExecutor(
        app.settings, app._request_approval, app.publish_artifact, app.remember,
        app.mcp_manager, app.computer, app,
    )
    tool.activated_tools.add(name)
    cid = (await app.conversation_create({}))["conversation"]["id"]
    run = await app._new_run(cid, "权限边界测试", "normal")
    with (
        patch.object(tool.sandbox, "run", new=AsyncMock()) as command,
        patch.object(tool, "_http_request", new=AsyncMock()) as network,
    ):
        task = asyncio.create_task(tool.execute(run["id"], name, args, "call"))
        async with asyncio.timeout(3):
            while not app.approval_waiters:
                assert not task.done()
                await asyncio.sleep(0.01)
        command.assert_not_called()
        network.assert_not_called()
        await app.approval_deny({"approval_id": next(iter(app.approval_waiters))})
        with pytest.raises(PermissionError, match="Denied"):
            await task
        command.assert_not_called()
        network.assert_not_called()


async def test_reminder_privacy_matrix(api, caplog, monkeypatch):
    import httpx
    from fastapi import FastAPI

    methods = {
        "reminder.create", "reminder.list", "reminder.get", "reminder.cancel",
        "reminder.health", "reminder.preferences.get", "reminder.preferences.update",
        "notification.list", "notification.read", "notification.resolve", "inbox.watch",
    }
    assert methods.isdisjoint(api.app.methods())
    server = FastAPI()
    server.add_api_route("/desktop", api.endpoint, methods=["POST"])
    token = {"Authorization": "Bearer " + api.token}
    marker = secrets.token_hex(24)
    body = f"<script>{marker}</script> $(echo {marker})"
    form = dict(request_key="private", message=body, timezone="Asia/Shanghai",
                run_at="2030-01-05T15:00:00+08:00")
    model, broadcast = AsyncMock(), AsyncMock()
    monkeypatch.setattr(ModelClient, "complete", model)
    monkeypatch.setattr(api.app, "broadcast", broadcast)
    svc = api.app.reminders
    svc.clock = lambda: 0
    for host in ("192.0.2.1", "127.0.0.1"):
        transport = httpx.ASGITransport(app=server, client=(host, 1234))
        async with httpx.AsyncClient(
            transport=transport, base_url="http://127.0.0.1"
        ) as client:
            for method in methods:
                payload = dict(method=method, params=form | {"role": "desktop"})
                for headers in (
                    {}, token | {"Origin": "null"},
                    {"Authorization": "Bearer " + secrets.token_hex(32)},
                ):
                    response = await client.post("/desktop", headers=headers, json=payload)
                    assert response.status_code == 403
                if host != "127.0.0.1":
                    response = await client.post("/desktop", headers=token, json=payload)
                    assert response.status_code == 403
            assert not await api.app.db.fetchall("SELECT * FROM reminders")
            if host != "127.0.0.1":
                continue

            async def invoke(method, **params):
                response = await client.post(
                    "/desktop", headers=token, json=dict(method=method, params=params)
                )
                assert "error" not in response.json(), response.json().get("error")
                return response.json()["result"]

            item = await invoke("reminder.create", **form)
            assert item["message"] == body
            assert await invoke("reminder.get", id=item["id"]) == item
            assert (await invoke("reminder.list"))["items"] == [item]
            assert await invoke("inbox.watch") == svc.version
            assert (await invoke("reminder.health"))["channel"] == "unconfigured"
            await invoke("reminder.preferences.update", timezone="UTC")
            assert await invoke("reminder.preferences.get") == {"timezone": "UTC", "preview": False}
            extra = await invoke("reminder.create", **(form | {"request_key": "two"}))
            await invoke("reminder.cancel", id=extra["id"])
            svc.clock = lambda due=item["due_at"]: due
            await svc.scan()
            row, = (await invoke("notification.list"))["items"]
            await invoke("notification.read", id=row["notification_id"])
            await invoke("notification.resolve", id=row["notification_id"],
                         action="acknowledge")
    model.assert_not_called()
    assert marker not in str(broadcast.call_args_list)
    assert marker not in caplog.text and api.token not in caplog.text
    for table in ("runs", "conversations", "events", "memories", "memory_inputs"):
        assert not await api.app.db.fetchall(f"SELECT * FROM {table}")


@pytest.mark.parametrize("state", ["pending", "running"])
async def test_automation_overlap_during_scan_failure(api, state, monkeypatch):
    from kore_next.util import dumps

    app = api.app
    monkeypatch.setattr("kore_next.application.now", lambda: "2030-01-01T00:00:00Z")
    item = (await app.automation_create(dict(
        title="计划", prompt="对照", kind="interval", interval_seconds=60,
    )))["automation"]
    await app.db.execute("ALTER TABLE notification_deliveries RENAME TO broken")
    await asyncio.wait_for(app.reminder_task, 3)
    assert app.reminders.stopped and not app.automation_task.done()

    async def claim(stamp):
        item["next_run_at"] = stamp
        await app.db.execute(
            "UPDATE automations SET data_json=?,next_run_at=? WHERE id=?",
            (dumps(item), stamp, item["id"]),
        )
        return await app._claim_automation_occurrence(item["id"])

    run = await claim("2029-12-31T23:58:00Z")
    await app.db.execute("UPDATE runs SET status=? WHERE id=?", (state, run["id"]))
    assert await claim("2029-12-31T23:59:00Z") is None
    row = await app.db.fetchone("SELECT next_run_at FROM automations WHERE id=?", (item["id"],))
    assert row[0] == "2030-01-01T00:01:00Z"
    assert len(await app.db.fetchall("SELECT * FROM automation_occurrences")) == 1


def memory_checks():
    return dict.fromkeys(
        ["relevance", "source", "applicability", "sensitive_information", "prompt_injection"],
        True,
    )


@pytest.mark.parametrize("review_now", [True, False])
async def test_review_memory_during_approval(api, review_now):
    from kore_next.agent import ToolExecutor

    app = api.app
    executor = ToolExecutor(
        app.settings, app._request_approval, app.publish_artifact, app.remember,
        app.mcp_manager, app.computer, app,
    )
    executor.activated_tools.add("core_memory_update")
    cid = (await app.conversation_create({}))["conversation"]["id"]
    run = await app._new_run(cid, "请记住我叫小林", "normal")
    args = {"key": "preferred_name", "value": "小林", "memory_checks": memory_checks()}
    task = asyncio.create_task(
        executor.execute(run["id"], "core_memory_update", args, "call")
    )
    async with asyncio.timeout(3):
        while not app.approval_waiters:
            assert not task.done()
            await asyncio.sleep(0.01)
    params = {"approval_id": next(iter(app.approval_waiters))}
    if review_now:
        params["memory_checks"] = memory_checks()
        with pytest.raises(RpcFault):
            await app.approval_approve({**params, "scope": "global"})
    await app.approval_approve(params)
    await task
    data = await app.memory_service.list()
    assert len(data["active"]) == int(review_now)
    assert len(data["candidates"]) == int(not review_now)
    assert ("小林" in data["core"]) == review_now


async def test_memory_duplicate_conflict_and_rejection(api):
    service = api.app.memory_service
    args = dict(title="称呼", summary="偏好", core_key="preferred_name")
    review = dict(reviewer="test", checks=memory_checks())
    first = await service.create(**args, content="小林")
    same = await service.create(**args, content=" 小林 ")
    assert same["id"] == first["id"]
    await service.approve(first["id"], **review)
    second = await service.create(**args, content="小李")
    with pytest.raises(ValueError, match="确认替换"):
        await service.approve(second["id"], **review)
    await service.quarantine(second["id"], "拒绝")
    assert await service.core_entries() == {"preferred_name": "小林"}
    third = await service.create(**args, content="小张")
    await service.update(third["id"], content="张先生")
    with pytest.raises(ValueError, match="重新审核"):
        await service.approve(third["id"], revision=1, **review)
    await service.approve(third["id"], replace_id=first["id"], **review)
    assert await service.core_entries() == {"preferred_name": "张先生"}
    assert len((await service.list())["active"]) == 1
    with pytest.raises(ValueError, match="重新审核"):
        await api.app.memory_quarantine({
            "memory_id": third["id"], "candidate_revision": 2, "reason": "旧页面拒绝",
        })
    assert await service.core_entries() == {"preferred_name": "张先生"}
