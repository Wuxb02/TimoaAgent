"""仅使用合成正文、隔离数据库和可控的模型边界。"""

import asyncio
from datetime import UTC, datetime
from unittest.mock import AsyncMock

import pytest

from kore_next.agent import ModelClient
from kore_next.application import Application
from kore_next.config import Settings
from kore_next.desktop_api import DesktopAPI


@pytest.fixture
async def chat(tmp_path, monkeypatch):
    app = Application(
        Settings(
            data_dir=tmp_path / "data",
            workspace_dir=tmp_path / "work",
            user_skills_dir=tmp_path / "skills",
            computer_enabled=False,
            api_key="",
            memory_embedding_api_key="",
        )
    )
    await app.start()

    class WaitingDesktop(DesktopAPI):
        async def dispatch(self, method, params):
            result = await super().dispatch(method, params)
            if method == "chat.submit" and result["source"] == "reminder":
                task = app.running.get(result["run_id"])
                if task:
                    await asyncio.shield(task)
                return await app.direct.status(result["run_id"])
            return result

    api = WaitingDesktop(app, tmp_path / "private")
    monkeypatch.setattr(app, "broadcast", AsyncMock())
    stamp = [int(datetime(2026, 12, 19, 16, 30, tzinfo=UTC).timestamp() * 1000)]
    app.reminders.clock = lambda: stamp[0]
    cid = (await app.conversation_create({}))["conversation"]["id"]
    request = dict(
        conversation_id=cid, client_request_id="first", mode="normal", timezone="Asia/Shanghai", content="明天下午三点提醒我检查 private-marker"
    )
    try:
        yield api, request, stamp
    finally:
        await app.close()


async def test_replay_and_privacy(chat, monkeypatch):
    api, request, clock = chat
    call = api.dispatch
    model = AsyncMock()
    monkeypatch.setattr(ModelClient, "complete", model)
    results = await asyncio.gather(*(call("chat.submit", request) for _ in range(4)))
    assert len({item["run_id"] for item in results}) == 1
    (turn,) = await call("chat.turns", request)
    assert turn["state"] == "pending"
    assert turn["args"]["run_at"] == "2026-12-21T15:00:00+08:00"
    assert turn["local_date"] == "2026-12-20"
    assert not await api.app.db.fetchall("SELECT * FROM reminders")
    with pytest.raises(ValueError, match="REQUEST_CONFLICT"):
        await call("chat.submit", dict(request, content="不同"))
    clock[0] += 86400000
    decision = dict(intent_id=turn["intent_id"], version=1, decision="once")
    result = await call("chat.decide", decision)
    assert result["state"] == "done"
    rid = result["result_id"]
    item = await call("reminder.get", {"id": rid})
    assert item["due_at"] == int(datetime(2026, 12, 21, 7, tzinfo=UTC).timestamp() * 1000)
    clock[0] = item["due_at"]
    assert (await call("chat.decide", decision))["result_id"] == rid
    assert (await call("chat.submit", dict(request, timezone="UTC")))["result_id"] == rid
    assert len(await api.app.db.fetchall("SELECT * FROM reminders")) == 1
    assert len(await api.app.db.fetchall("SELECT * FROM runs")) == 1
    model.assert_not_called()
    assert "private-marker" not in str(api.app.broadcast.call_args_list)
    for name in ("messages", "runs", "events", "approvals", "memories"):
        rows = await api.app.db.fetchall(f"SELECT * FROM {name}")
        assert "private-marker" not in str([dict(row) for row in rows])
    await api.app.conversation_delete(request)
    assert not await call("chat.turns", request)
    await api.app.reminders.scan()
    assert (await call("reminder.get", {"id": rid}))["status"] == "fired"


@pytest.mark.parametrize("decision", ["deny", "revoke", "late"])
async def test_rejected(chat, decision):
    api, params, stamp = chat
    turn = await api.dispatch("chat.submit", params)
    if decision == "late":
        stamp[0] += 2 * 86400000
        decision = "once"
    result = await api.dispatch(
        "chat.decide",
        dict(
            intent_id=turn["intent_id"],
            version=1,
            decision=decision,
        ),
    )
    assert result["state"] in ("denied", "revoked", "expired")
    assert not await api.app.db.fetchall("SELECT * FROM reminders")


async def test_ordinary_submission_and_pending_restore(chat, monkeypatch):
    from kore_next.agent import ModelReply

    api, request, _ = chat
    app = api.app
    send = AsyncMock(return_value=ModelReply("正常结果", None, [], {}))
    monkeypatch.setattr(ModelClient, "complete", send)
    await app.db.set_json("memory_enabled", False)
    regular = dict(request, content="列出今天的任务")
    with monkeypatch.context() as context:
        context.setattr(app.direct, "launch", lambda _: None)
        first = await api.dispatch("chat.submit", regular)
        assert first["status"] == "pending"
    await app.direct.restore()
    await app.running[first["run_id"]]
    again = await api.dispatch("chat.submit", regular)
    assert again["run_id"] == first["run_id"]
    assert again["answer"] == "正常结果"
    assert send.await_count == 1
    trace = await app.trace_get(dict(run_id=first["run_id"], include_model_requests=True))
    assert any("request" in e for e in trace["events"] if e["type"] == "model_request")


async def test_restore_and_replan(chat):
    from kore_next.agent import ToolExecutor

    api, request, _ = chat
    app = api.app
    first = await api.dispatch("chat.submit", request)
    key = first["intent_id"]
    await app.direct.restore()
    assert (await app.direct.status(first["run_id"]))["state"] == "interrupted"
    resumed = await api.dispatch("chat.decide", dict(intent_id=key, version=1, decision="resume"))
    assert resumed["version"] == 2
    args = dict(first["args"], message="新的内容")
    edit = await api.dispatch("chat.decide", dict(intent_id=key, version=2, decision="edit", args=args))
    assert edit["version"] == 3
    with pytest.raises(ValueError, match="REQUEST_CONFLICT"):
        await api.dispatch("chat.decide", dict(intent_id=key, version=2, decision="once"))
    result = await api.dispatch("chat.decide", dict(intent_id=key, version=3, decision="once"))
    run = (await app.run_get(first))["run"]
    async with app.db.connect() as conn:
        for call_id in ("one", "one", "new"):
            actual = await ToolExecutor.direct_reminder(app.direct, conn, run, first["message_id"], call_id, first["action"], args)
            assert actual == result["result_id"]
        with pytest.raises(ValueError):
            await ToolExecutor.direct_reminder(app.direct, conn, run, first["message_id"], "new", first["action"], first["args"])
        await conn.commit()
    assert len(await app.db.fetchall("SELECT id FROM reminders")) == 1
    other = await api.dispatch("chat.submit", dict(request, client_request_id="other"))
    second = await api.dispatch("chat.decide", dict(intent_id=other["intent_id"], version=1, decision="once"))
    assert second["result_id"] != result["result_id"]


async def test_rules_scope_and_cancel(chat):
    api, params, _ = chat
    app = api.app
    rule = dict(tool_name="reminder_create", arguments={}, scope="global", scope_id="*", description="test")
    await app.permission_rules.add(**rule, effect="allow")
    first = await api.dispatch("chat.submit", params)
    assert first["state"] == "pending"
    denied = await app.permission_rules.add(**rule, effect="deny")
    result = await api.dispatch("chat.decide", dict(intent_id=first["intent_id"], decision="once", version=1))
    assert result["state"] == "denied" and result["authority"] == denied["id"]
    assert not await app.db.fetchall("SELECT id FROM reminders")
    item = await api.dispatch(
        "reminder.create",
        dict(
            request_key="k",
            run_at="2030-01-01T00:00:00Z",
            timezone="UTC",
            message="private-marker",
        ),
    )
    listing = await api.dispatch("chat.submit", dict(params, content="列出待提醒", client_request_id="list"))
    assert item["id"] in listing["answer"] and "private-marker" not in str(listing)
    cancel = dict(params, content="取消提醒 " + item["id"], client_request_id="cancel")
    plan = await api.dispatch("chat.submit", dict(cancel, mode="plan", client_request_id="plan"))
    assert plan["state"] == "denied"
    target = await api.dispatch("chat.submit", cancel)
    assert target["state"] == "pending"
    assert target["args"]["message"] == "private-marker"
    await api.dispatch("chat.decide", dict(intent_id=target["intent_id"], version=1, decision="once"))
    assert (await api.dispatch("reminder.get", item))["status"] == "cancelled"
    assert not set(app.methods()).intersection({"chat.submit", "chat.decide", "reminder_create"})


@pytest.mark.parametrize("outcome", ["success", "timeout", "network", "429", "503", "deny"])
async def test_single_external_request(chat, monkeypatch, outcome, caplog):
    import httpx

    from kore_next.skill_dataset import reconstruct

    api, request, _ = chat
    app = api.app
    config = dict(provider="openai", api_key="dummy", model="sample", base_url="https://example.invalid/v1")
    monkeypatch.setattr(app, "_active_model_config", AsyncMock(return_value=config))
    sent = []

    async def transport(req):
        sent.append(req.content.decode())
        if outcome == "timeout":
            raise httpx.ReadTimeout("private-marker")
        if outcome == "network":
            raise httpx.ConnectError("private-marker")
        body = 'data: {"choices":[{"delta":{"content":"private-marker"}}]}\n\ndata: [DONE]\n\n'
        return httpx.Response(200 if outcome == "success" else int(outcome), request=req, text=body)

    client = httpx.AsyncClient
    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda **kwargs: client(transport=httpx.MockTransport(transport), trust_env=False, **kwargs),
    )
    item = await api.dispatch(
        "reminder.create",
        dict(
            request_key="k",
            message="private-marker <script>shell</script>",
            timezone="UTC",
            run_at="2030-01-05T07:00:00Z",
        ),
    )
    params = dict(request, content="读取提醒 " + item["id"])
    first = await api.dispatch("chat.submit", params)
    assert not sent and first["args"]["model"]["model"] == "sample"
    decision = dict(intent_id=first["intent_id"], version=1, decision="deny" if outcome == "deny" else "once")
    await asyncio.gather(*(api.dispatch("chat.decide", decision) for _ in range(3)))
    async with asyncio.timeout(3):
        while (await app.direct.status(first["run_id"]))["state"] == "sending":
            await asyncio.sleep(0.01)
    result = await api.dispatch("chat.submit", params)
    if outcome == "deny":
        assert not sent
    else:
        assert len(sent) == 1 and "private-marker" in sent[0] and '"tools"' not in sent[0]
        assert result["state"] == ("done" if outcome == "success" else "failed")
    assert "private-marker" not in caplog.text
    assert "private-marker" not in str(app.broadcast.call_args_list)
    assert "private-marker" not in str(await app.conversation_get(params))
    assert "private-marker" not in str(await app.trace_get(dict(first, include_model_requests=True)))
    run = (await app.run_get(first))["run"]
    assert await app.skill_learning.learn(run) is None
    if outcome == "success":
        from kore_next.agent import ModelReply

        ordinary = AsyncMock(return_value=ModelReply("正常", None, [], {}))
        monkeypatch.setattr(ModelClient, "complete", ordinary)
        await app.db.set_json("memory_enabled", False)
        later = await api.dispatch("chat.submit", dict(request, content="普通任务", client_request_id="next"))
        await app.running[later["run_id"]]
        assert ordinary.await_count == 1
        assert "private-marker" not in str(ordinary.await_args)
    with pytest.raises(ValueError, match="Not a replayable"):
        await reconstruct(app.db, first["run_id"], None, None, False)


@pytest.mark.parametrize(
    "text",
    [
        "下午提醒我喝水",
        "明天三点提醒我开会，后天三点提醒我开会",
        "America/New_York 2027-03-14 02:30提醒我测试",
        "America/New_York 2027-11-07 01:30提醒我测试",
        "UTC Asia/Shanghai 明天下午三点提醒我测试",
        "2020-01-01T00:00:00+08:00提醒我旧事",
        "列出提醒",
        "提醒我",
    ],
)
async def test_clarification(chat, text):
    api, request, _ = chat
    turn = await api.dispatch("chat.submit", dict(request, content=text))
    assert turn["state"] == "clarify"
    assert not await api.app.db.fetchall("SELECT * FROM reminders")


async def test_time_priority(chat):
    api, request, stamp = chat
    call = api.dispatch
    missing = await call("chat.submit", dict(request, timezone=None))
    assert missing["state"] == "clarify"
    await call("reminder.preferences.update", {"timezone": "America/New_York"})
    relative = await call("chat.submit", dict(request, client_request_id="two", content="10 分钟后提醒我休息"))
    assert relative["timezone"] == "America/New_York"
    assert datetime.fromisoformat(relative["args"]["run_at"]).timestamp() == stamp[0] / 1000 + 600
    explicit = await call("chat.submit", dict(request, client_request_id="three", content="Asia/Shanghai 明天下午三点提醒我休息"))
    assert explicit["timezone"] == "Asia/Shanghai"


async def test_model_change_reapproval(chat, monkeypatch):
    api, params, _ = chat
    item = await api.dispatch(
        "reminder.create",
        dict(
            request_key="k",
            message="sensitive",
            timezone="UTC",
            run_at="2030-01-01T00:00:00Z",
        ),
    )
    turn = await api.dispatch("chat.submit", dict(params, content="读取提醒 " + item["id"]))
    external = AsyncMock()
    monkeypatch.setattr(ModelClient, "_complete_once", external)
    monkeypatch.setattr(api.app, "_active_model_config", AsyncMock(return_value={"model": "different"}))
    result = await api.dispatch("chat.decide", dict(intent_id=turn["intent_id"], version=1, decision="once"))
    assert result["version"] == 2 and result["state"] == "pending"
    external.assert_not_called()


async def test_disconnect_before_dispatch_and_restart(chat, monkeypatch):
    api, params, _ = chat
    app = api.app
    started, release = asyncio.Event(), asyncio.Event()
    original = app.direct.submit

    async def delayed(payload):
        started.set()
        await release.wait()
        return await original(payload)

    monkeypatch.setattr(app.direct, "submit", delayed)
    waiting = asyncio.create_task(app.direct.dispatch("chat.submit", params))
    await started.wait()
    waiting.cancel()
    with pytest.raises(asyncio.CancelledError):
        await waiting
    release.set()
    async with asyncio.timeout(3):
        while not await app.db.fetchone("SELECT 1 FROM reminder_intents"):
            await asyncio.sleep(0.01)
    turn = await api.dispatch("chat.submit", params)
    decision = dict(intent_id=turn["intent_id"], version=1, decision="once")
    result = await api.dispatch("chat.decide", decision)
    await app.close()
    other = Application(app.settings)
    await other.start()
    try:
        replay = await asyncio.gather(*(other.direct.dispatch("chat.submit", params) for _ in range(4)))
        assert {row["result_id"] for row in replay} == {result["result_id"]}
        assert {row["run_id"] for row in replay} == {turn["run_id"]}
        for table in ("chat_submissions", "messages", "runs", "reminder_intents", "reminder_operations", "reminders"):
            assert len(await other.db.fetchall(f"SELECT 1 FROM {table}")) == 1
    finally:
        await other.close()


async def test_invalid_bindings(chat):
    from kore_next.agent import ToolExecutor

    api, params, _ = chat
    app = api.app
    call = api.dispatch
    turn = await call("chat.submit", params)
    decision = dict(intent_id=turn["intent_id"], decision="once", version=1)
    past = dict(turn["args"], run_at="2020-01-01T00:00:00+08:00")
    for method, payload, error in [
        ("chat.submit", dict(params, mode="auto"), "INVALID_INPUT"),
        ("chat.submit", dict(params, conversation_id="missing"), "NOT_FOUND"),
        ("chat.status", {"run_id": "unknown"}, "NOT_FOUND"),
        ("chat.admin", {}, "NOT_ALLOWED"),
        ("chat.decide", dict(decision, version=True), "INVALID_INPUT"),
        ("chat.decide", dict(decision, intent_id="missing"), "NOT_FOUND"),
        ("chat.decide", dict(decision, decision="always"), "NOT_ALLOWED"),
        ("chat.decide", dict(decision, decision="resume"), "NOT_ALLOWED"),
        ("chat.decide", dict(decision, decision="edit", args=past), "PAST_TIME"),
    ]:
        with pytest.raises(ValueError, match=error):
            await call(method, payload)
    rid, mid = turn["run_id"], turn["message_id"]
    op = await app.db.fetchone("SELECT call_id FROM reminder_operations")
    await call("chat.decide", dict(decision, decision="edit", args=turn["args"]))
    async with app.db.connect() as conn:
        for source, mode, message in [
            ("automation", "normal", mid),
            ("reminder", "plan", mid),
            ("reminder", "normal", mid + 1),
        ]:
            with pytest.raises(ValueError, match="NOT_ALLOWED"):
                await ToolExecutor.direct_reminder(
                    app.direct,
                    conn,
                    dict(id=rid, mode=mode, source=source),
                    message,
                    "fake",
                    turn["action"],
                    turn["args"],
                )
        with pytest.raises(ValueError, match="REQUEST_CONFLICT"):
            await app.direct.propose(conn, rid, mid, op[0], turn["action"], turn["args"])
    assert not await app.db.fetchall("SELECT id FROM reminders")


async def test_changed_targets_and_denial(chat, monkeypatch):
    api, params, _ = chat
    config = {"base_url": "https://example.invalid"}
    monkeypatch.setattr(api.app, "_active_model_config", AsyncMock(return_value=config))

    async def ask(text, key):
        return await api.dispatch("chat.submit", dict(params, content=text, client_request_id=key))

    async def approve(turn):
        return await api.dispatch(
            "chat.decide",
            dict(
                intent_id=turn["intent_id"],
                decision="once",
                version=1,
            ),
        )

    assert (await ask("取消提醒 " + "a" * 32, "missing"))["state"] == "missing"
    item = await api.dispatch(
        "reminder.create",
        dict(
            request_key="item",
            message="test",
            timezone="UTC",
            run_at="2030-01-01T00:00:00Z",
        ),
    )
    target = item["id"]
    cancel = await ask("取消提醒 " + target, "cancel")
    await api.dispatch("reminder.cancel", {"id": target})
    assert (await approve(cancel))["state"] == "changed"
    read = "读取提醒 " + target
    assert (await approve(await ask(read, "no-key")))["state"] == "failed"
    pending = await ask(read, "changed")
    config["base_url"] = "https://secret@example.invalid"
    assert (await approve(pending))["state"] == "failed"
    blocked = await ask(read, "secret")
    assert blocked["state"] == "failed" and "secret@" not in str(blocked)
    config["base_url"] = "https://example.invalid"
    for key in ("other", target):
        await api.app.permission_rules.add(
            tool_name="reminder_get",
            arguments={"id": key},
            scope="global",
            scope_id="*",
            description="test",
            effect="deny",
        )
    assert (await ask(read, "blocked"))["state"] == "denied"


async def test_ordinary_retry(chat, monkeypatch):
    import httpx

    from kore_next.agent import ModelReply

    api, _, _ = chat
    reply = ModelReply("ok", None, [], {})
    once = AsyncMock(side_effect=[httpx.ReadTimeout("timeout"), reply])
    monkeypatch.setattr(ModelClient, "_complete_once", once)
    assert await ModelClient(api.app.settings, {}).complete([], [], []) == reply
    assert once.await_count == 2


async def test_no_checkpoint_and_old_trace(chat, monkeypatch):
    from kore_next.agent import ToolExecutor
    from kore_next.application import RpcFault

    api, params, _ = chat
    app = api.app
    with monkeypatch.context() as patch:
        patch.setattr(ToolExecutor, "direct_reminder", AsyncMock(side_effect=ValueError("private-marker")))
        with pytest.raises(ValueError, match="private-marker"):
            await api.dispatch("chat.submit", params)
    replay = await api.dispatch("chat.submit", params)
    assert replay["status"] == "interrupted" and replay["intent_id"] is None
    with pytest.raises(RpcFault):
        await app.run_recover(replay)
    with pytest.raises(RpcFault):
        await app.conversation_send(params)
    await app.db.execute(
        """INSERT INTO events VALUES('legacy',?,1,'restricted','2026-01-01',
        '{"type":"restricted","status":"done","request":"private-marker"}')""",
        (replay["run_id"],),
    )
    trace = await app.trace_get(dict(replay, include_model_requests=True))
    assert trace["events"] == [{"type": "restricted", "status": "done"}]
    assert "private-marker" not in str(trace)
    assert not await app.db.fetchall("SELECT * FROM reminders")


async def test_zone_in_body_and_compound_action(chat):
    api, params, _ = chat
    text = "明天下午三点提醒我核对 America/New_York 的时间"
    turn = await api.dispatch("chat.submit", dict(params, content=text))
    assert turn["args"]["timezone"] == "Asia/Shanghai"
    multiple = dict(params, client_request_id="multiple", content=text + "，并取消提醒 " + "b" * 32)
    assert (await api.dispatch("chat.submit", multiple))["state"] == "clarify"


def test_desktop_request_survives_rpc_disconnect(tmp_path):
    import json
    import time

    from fastapi.testclient import TestClient

    from kore_next.server import create_app

    app = Application(
        Settings(
            data_dir=tmp_path / "data",
            workspace_dir=tmp_path / "work",
            user_skills_dir=tmp_path / "skills",
            computer_enabled=False,
            api_key="",
        )
    )
    directory = tmp_path / "private"
    with TestClient(create_app(app, directory), client=("127.0.0.1", 12345)) as client:
        token = json.loads((directory / f"{app.settings.port}.json").read_text())["token"]
        auth = {"Authorization": "Bearer " + token}

        def call(method, params):
            request = {"method": method, "params": params}
            return client.post("/desktop", headers=auth, json=request).json()["result"]

        with client.websocket_connect("/rpc") as ws:
            ws.send_json(dict(jsonrpc="2.0", id=1, method="conversation.create", params={}))
            cid = ws.receive_json()["result"]["conversation"]["id"]
            params = dict(conversation_id=cid, mode="normal", client_request_id="ws", timezone="UTC", content="10分钟后提醒我 private-marker")
            for headers in ({}, dict(auth, Origin="http://localhost")):
                response = client.post("/desktop", json=dict(method="chat.submit", params=params), headers=headers)
                assert response.status_code == 403
            assert not call("chat.turns", params)
            turn = call("chat.submit", params)
        deadline = time.monotonic() + 3
        while not turn["state"]:
            assert time.monotonic() < deadline
            time.sleep(0.01)
            turn = call("chat.status", {"run_id": turn["run_id"]})
        assert turn["state"] == "pending"
        with client.websocket_connect("/rpc") as ws:
            ws.send_json(dict(jsonrpc="2.0", id=2, method="chat.decide", params={}))
            assert ws.receive_json()["error"]["code"] == -32601
            decision = dict(intent_id=turn["intent_id"], version=1, decision="once")
            approved = call("chat.decide", decision)
            assert "private-marker" not in str(ws.receive_json())
        assert call("chat.submit", params)["result_id"] == approved["result_id"]


async def test_legacy_cli(tmp_path, monkeypatch, capsys):
    from kore_next import cli
    from kore_next.agent import ModelReply

    settings = Settings(
        data_dir=tmp_path / "data",
        workspace_dir=tmp_path / "work",
        user_skills_dir=tmp_path / "skills",
        computer_enabled=False,
        api_key="",
    )
    monkeypatch.setattr(cli, "Settings", lambda: settings)
    inputs = iter(["你好", "/quit"])
    monkeypatch.setattr("builtins.input", lambda _: next(inputs))
    send = AsyncMock(return_value=ModelReply("普通回答", None, [], {}))
    monkeypatch.setattr(ModelClient, "complete", send)
    await cli.chat()
    assert "普通回答" in capsys.readouterr().out
    assert "reminder_create" not in str(send.await_args)


async def test_consumed_read_after_crash(chat, monkeypatch):
    api, params, _ = chat
    app = api.app
    item = await api.dispatch(
        "reminder.create",
        dict(
            request_key="r",
            message="test",
            timezone="UTC",
            run_at="2030-01-01T00:00:00Z",
        ),
    )
    params["content"] = "读取提醒 " + item["id"]
    monkeypatch.setattr(app, "_active_model_config", AsyncMock(return_value={"api_key": "dummy"}))
    started = asyncio.Event()
    release = asyncio.Event()

    async def paused(*args, **kwargs):
        started.set()
        await release.wait()
        raise TimeoutError

    model = AsyncMock(side_effect=paused)
    monkeypatch.setattr(ModelClient, "_complete_once", model)
    first = await api.dispatch("chat.submit", params)
    decision = dict(intent_id=first["intent_id"], decision="once", version=1)
    await api.dispatch("chat.decide", decision)
    await asyncio.wait_for(started.wait(), 2)
    await app.direct.restore()
    release.set()
    assert (await api.dispatch("chat.decide", decision))["state"] == "unknown"
    assert (await api.dispatch("chat.submit", params))["state"] == "unknown"
    model.assert_awaited_once()


async def test_untrusted_model_tool_call(chat, monkeypatch):
    from kore_next.agent import ModelReply

    api, params, _ = chat
    app = api.app
    item = await api.dispatch(
        "reminder.create",
        dict(
            request_key="r",
            message="test",
            timezone="UTC",
            run_at="2030-01-01T00:00:00Z",
        ),
    )
    params["content"] = "读取提醒 " + item["id"]
    monkeypatch.setattr(app, "_active_model_config", AsyncMock(return_value={"api_key": "dummy"}))
    reply = ModelReply("private-marker", None, [{"name": "reminder_cancel"}], {})
    model = AsyncMock(return_value=reply)
    monkeypatch.setattr(ModelClient, "_complete_once", model)
    first = await api.dispatch("chat.submit", params)
    decision = dict(intent_id=first["intent_id"], decision="once", version=1)
    turn = await api.dispatch("chat.decide", decision)
    async with asyncio.timeout(2):
        while turn["state"] == "sending":
            await asyncio.sleep(0.01)
            turn = await app.direct.status(first["run_id"])
    assert turn["state"] == "failed" and "private-marker" not in turn["answer"]
    assert (await api.dispatch("reminder.get", item))["status"] == "scheduled"
    model.assert_awaited_once()


async def test_old_restricted_event_excluded_from_experiments(chat, monkeypatch):
    from kore_next.util import dumps, now, uid

    api, params, _ = chat
    app = api.app
    turn = await api.dispatch("chat.submit", dict(params, content="列出待提醒"))
    rid = turn["run_id"]
    ref = dict(name="private-marker", scope="project", version=1, hash="sample")
    payload = dumps(dict(type="tool_result", tool_result={"skill_ref": ref}))
    await app.db.execute(
        "INSERT INTO events VALUES(?,?,2,'tool_result',?,?)",
        (uid(), rid, now(), payload),
    )
    auto = AsyncMock()
    monkeypatch.setattr(app.rsi, "auto", auto)
    await app.rsi.after_run(rid)
    auto.assert_not_awaited()
    observations = await app.rsi.observations(ref["name"], ref)
    assert not observations["run_ids"] and not observations["samples"]
    assert "private-marker" not in str(await app.trace_get(turn))
    row = await app.db.fetchone("SELECT data_json FROM events WHERE run_id=? AND sequence=2", (rid,))
    assert row[0] == payload


async def test_plan_scoped_reads(chat, monkeypatch):
    api, params, _ = chat
    app = api.app
    item = await api.dispatch(
        "reminder.create",
        dict(
            request_key="r",
            message="private-marker",
            timezone="UTC",
            run_at="2030-01-01T00:00:00Z",
        ),
    )
    params.update(mode="plan")
    for content, state in [
        ("列出待提醒", "done"),
        ("取消提醒 " + item["id"], "denied"),
        ("10分钟后提醒我休息", "denied"),
        ("读取提醒 " + item["id"], "pending"),
    ]:
        turn = await api.dispatch(
            "chat.submit",
            dict(
                params,
                client_request_id=state + str(len(content)),
                content=content,
            ),
        )
        assert turn["state"] == state and "private-marker" not in str(turn)
    model = AsyncMock()
    monkeypatch.setattr(ModelClient, "_complete_once", model)
    await api.dispatch(
        "chat.decide",
        dict(
            intent_id=turn["intent_id"],
            version=1,
            decision="deny",
        ),
    )
    model.assert_not_awaited()
    assert (await api.dispatch("reminder.get", item))["status"] == "scheduled"
    assert len(await app.db.fetchall("SELECT 1 FROM reminders")) == 1


async def test_v8_history_and_offline_restore(tmp_path):
    import sqlite3
    from contextlib import closing

    from kore_next.database import Database

    db = Database(tmp_path / "history.db")
    await db.initialize()
    with closing(sqlite3.connect(db.path)) as conn:
        conn.executescript("""
            DROP TABLE reminder_operations;
            DROP TABLE reminder_intents;
            DROP TABLE chat_submissions;
            UPDATE schema_migrations SET version=8 WHERE version=9;
            PRAGMA user_version=8;
            INSERT INTO runs(id,status,user_message,created_at,updated_at)
            VALUES('r','completed','ordinary','t','t');
            INSERT INTO events VALUES('e','r',1,'model_request','t',
              '{"type":"model_request","request":"ordinary"}');
            INSERT INTO reminders(id,request_key,message,due_at,timezone,status,created_at)
            VALUES('a','form:old','private-marker',1,'UTC','fired',0);
            INSERT INTO notifications(id,reminder_id,created_at) VALUES('n','a',1);
            INSERT INTO notification_deliveries VALUES('d','n','desktop','shown',1);
        """)
    tables = ("runs", "events", "reminders", "notifications", "notification_deliveries")

    def records(conn):
        return [conn.execute(f"SELECT * FROM {name}").fetchall() for name in tables]

    with closing(sqlite3.connect(db.path)) as conn:
        expected = records(conn)
    await db.initialize()
    await db.initialize()
    with closing(sqlite3.connect(db.path)) as upgraded:
        assert upgraded.execute("PRAGMA user_version").fetchone() == (9,)
        assert records(upgraded) == expected
        assert not upgraded.execute("PRAGMA foreign_key_check").fetchall()
        assert not upgraded.execute("SELECT * FROM chat_submissions").fetchall()
    (backup,) = tmp_path.glob("*.backup-v8-*.db")
    with closing(sqlite3.connect(backup)) as source, closing(sqlite3.connect(tmp_path / "restored.db")) as restored:
        source.backup(restored)
        assert restored.execute("PRAGMA user_version").fetchone() == (8,)
        assert records(restored) == expected
        assert not restored.execute("SELECT 1 FROM sqlite_master WHERE name='chat_submissions'").fetchall()
