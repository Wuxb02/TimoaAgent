"""原生提醒仅使用隔离库、合成凭据和可控时钟。"""

import os
import sys

import pytest


@pytest.mark.skipif(
    sys.platform != "darwin" or not os.getenv("TEST_SEATBELT"),
    reason="需在 macOS 独立运行 sandbox-exec",
)
async def test_credential_isolation(tmp_path):
    from kore_next.sandbox import SandboxError, SandboxSupervisor

    work = tmp_path / "work"
    work.mkdir()
    private = tmp_path / "private"
    private.write_text("synthetic")
    sandbox = SandboxSupervisor(work)
    with pytest.raises(SandboxError):
        sandbox.resolve("../private")
    visible = work / "visible"
    visible.write_text("allowed")
    assert (await sandbox.run("/usr/bin/head", [str(visible)])).stdout == "allowed"
    result = await sandbox.run("/usr/bin/head", [str(private)])
    assert result.returncode and not result.stdout
    assert "Operation not permitted" in result.stderr


@pytest.fixture
async def channel(tmp_path):
    from kore_next.database import Database
    from kore_next.reminders import Reminders

    db = Database(tmp_path / "test.db")
    await db.initialize()
    times = [10_000, 0]
    svc = Reminders(db, lambda: times[0])
    svc.delivery.monotonic = lambda: times[1]
    await svc.scan()

    async def seed(count=1):
        async with db.connect() as conn:
            await conn.executemany(
                "INSERT INTO reminders(id,request_key,message,due_at,timezone,"
                "status,created_at) VALUES(?,?,?,10000,'UTC','scheduled',0)",
                [(str(n), str(n), "一\n" + "🟢" * 125) for n in range(count)],
            )
            await conn.commit()
        while await svc.scan() == 50:
            pass

    def advance(ms):
        times[0] += ms
        times[1] += ms

    return svc, svc.delivery.call, advance, seed, times


async def test_deadlines(channel):
    svc, call, advance, seed, _ = channel
    await seed()
    lease = await call("delivery.claim", {})
    advance(29000)
    permit = await call("delivery.authorize", lease)
    assert "preview" not in permit
    with pytest.raises(ValueError, match="ALREADY_AUTHORIZED"):
        await call("delivery.authorize", lease)
    advance(2000)
    report = dict(lease, report_id="first", outcome="shown")
    assert await call("delivery.report", report) == "shown"
    assert await call("delivery.report", report) == "shown"
    with pytest.raises(ValueError, match="REPORT_CONFLICT"):
        await call("delivery.report", dict(report, outcome="unknown"))
    assert (await svc.health())["metrics"]["deliveries"] == {"shown": 1}


async def test_rate_limit(channel):
    svc, call, advance, seed, _ = channel
    await seed(100)
    for i in range(5):
        lease = await call("delivery.claim", {})
        await call("delivery.authorize", lease)
        await call("delivery.report", dict(lease, report_id=str(i), outcome="shown"))
    lease = await call("delivery.claim", {})
    assert await call("delivery.authorize", lease) == {"wait_ms": 60000}
    await svc.call("notification.resolve", dict(id=lease["notification_id"], action="acknowledge"))
    advance(3600000)
    await svc.scan()
    assert (await svc.health())["metrics"]["deliveries"] == {
        "shown": 5, "suppressed": 1, "expired": 94,
    }


def test_delivery_socket(tmp_path):
    import json
    from unittest.mock import patch

    from fastapi.testclient import TestClient
    from starlette.websockets import WebSocketDisconnect

    from kore_next.application import Application
    from kore_next.config import Settings
    from kore_next.secrets import SecretStore
    from kore_next.server import create_app

    settings = Settings(data_dir=tmp_path / "data", workspace_dir=tmp_path / "work",
                        user_skills_dir=tmp_path / "skills", computer_enabled=False)
    directory = tmp_path / "pair"
    with patch.object(SecretStore, "permission_signing_key", return_value=bytes(32)):
        app = create_app(Application(settings), directory)
        with TestClient(app, client=("127.0.0.1", 1234)) as client:
            file = directory / f"{settings.port}.delivery"
            pair = json.loads(file.read_text())
            desktop = json.loads(file.with_suffix(".json").read_text())
            auth = {"authorization": "Bearer " + pair["token"]}
            for headers in ({}, auth | {"origin": "null"},
                            {"authorization": "Bearer " + desktop["token"]}):
                with pytest.raises(WebSocketDisconnect), client.websocket_connect(
                    "/delivery", headers=headers
                ):
                    pytest.fail("unexpected authorization")
            with client.websocket_connect("/delivery", headers=auth) as ws:
                def request(method):
                    ws.send_json(dict(jsonrpc="2.0", id=1, method=method, params={}))
                    return ws.receive_json()

                assert request("delivery.claim")["result"] is None
                assert request("reminder.list")["error"] == "NOT_ALLOWED"
                file.unlink()
                with pytest.raises(WebSocketDisconnect):
                    request("delivery.claim")


@pytest.mark.parametrize("outcome,code", [
    ("failed", "DENIED"), ("failed", "UNSUPPORTED"), ("unknown", "UNCONFIRMED"),
    ("expired", None), ("suppressed", None),
])
async def test_terminal(channel, outcome, code):
    svc, call, advance, seed, _ = channel
    await seed()
    advance(3_599_000)
    lease = await call("delivery.claim", {})
    await call("delivery.authorize", lease)
    advance(1000)
    report = dict(lease, outcome=outcome, error_code=code, report_id="end")
    assert await call("delivery.report", report) == outcome
    assert not await call("delivery.claim", {})
    assert (await svc.health())["metrics"]["deliveries"] == {outcome: 1}


@pytest.mark.parametrize("case", ["exhaust", "expire", "feedback"])
async def test_retries(channel, case):
    svc, call, advance, seed, _ = channel
    await seed()
    if case == "expire":
        advance(3_599_000)
    for index, delay in enumerate([5000, 30000, 0]):
        lease = await call("delivery.claim", {})
        await call("delivery.authorize", lease)
        if case == "feedback":
            await svc.call("notification.resolve", dict(id=lease["notification_id"], action="snooze"))
        report = dict(lease, report_id=str(index), outcome="temporary", error_code="NOT_SUBMITTED")
        result = await call("delivery.report", report)
        if case != "exhaust":
            assert result == ("expired" if case == "expire" else "suppressed")
            return
        if delay:
            assert result == "retry_wait"
            advance(delay - 1)
            assert not await call("delivery.claim", {})
            advance(1)
    assert result == "failed"
    assert not await call("delivery.claim", {})


async def test_rollback_restart_and_timeout(channel):
    from kore_next.reminders import Reminders

    svc, call, advance, seed, times = channel
    await seed(4)
    lease = await call("delivery.claim", {})
    times[1] += 30001
    with pytest.raises(ValueError, match="STALE_LEASE"):
        await call("delivery.authorize", lease)
    lease = await call("delivery.claim", {})
    await call("delivery.authorize", lease)
    times[0] -= 3600000
    times[1] += 30000
    await svc.scan()
    assert not await call("delivery.claim", {})
    times[0] += 3600000
    with pytest.raises(ValueError, match="STALE_LEASE"):
        await call("delivery.report", dict(lease, report_id="late", outcome="shown"))
    lease = await call("delivery.claim", {})
    await call("delivery.authorize", lease)
    await call("delivery.claim", {})
    fresh = Reminders(svc.db, svc.clock)
    fresh.delivery.monotonic = lambda: times[1]
    await fresh.scan()
    assert (await fresh.health())["metrics"]["deliveries"] == {"unknown": 2, "pending": 2}
    call = fresh.delivery.call
    lease = await call("delivery.claim", {})
    assert await call("delivery.authorize", lease) == {"wait_ms": 60000}
    advance(60000)
    await svc.call("reminder.preferences.update", {"preview": True})
    lease = await call("delivery.claim", {})
    permit = await call("delivery.authorize", lease)
    assert len(permit["preview"]) == 120 and permit["preview"].endswith("…")
    assert "\n" not in permit["preview"]


@pytest.mark.parametrize("winner", ["acknowledge", "snooze", "authorize"])
async def test_feedback_order(channel, winner):
    svc, call, _, seed, _ = channel
    await seed()
    lease = await call("delivery.claim", {})
    feedback = dict(id=lease["notification_id"], action="snooze" if winner == "snooze" else "acknowledge")
    if winner == "authorize":
        await call("delivery.authorize", lease)
    await svc.call("notification.resolve", feedback)
    if winner == "authorize":
        assert await call("delivery.report", dict(lease, report_id="one", outcome="shown")) == "shown"
    else:
        with pytest.raises(ValueError, match="STALE_LEASE"):
            await call("delivery.authorize", lease)
        assert (await svc.health())["metrics"]["deliveries"] == {"suppressed": 1}


@pytest.mark.skipif(not os.getenv("TEST_DOCKER_DELIVERY"), reason="需要独立 Docker 测试镜像")
def test_docker_socket(tmp_path):
    import json
    import subprocess
    import time
    from pathlib import Path

    import httpx
    from websockets.exceptions import InvalidStatus
    from websockets.sync.client import connect

    script = Path(__file__).resolve().parents[2] / "scripts" / "pair-delivery.py"
    subprocess.run(
        [sys.executable, script, "8765"], check=True,
        env=dict(os.environ, HOME=str(tmp_path)),
    )
    pair = tmp_path / ".timoa-desktop" / "8765.delivery"
    assert pair.stat().st_mode & 0o777 == 0o600
    token = json.loads(pair.read_text())["token"]
    container = subprocess.check_output([
        "docker", "run", "--rm", "-d", "-p", "127.0.0.1::8765",
        "--mount", f"type=bind,source={pair},target=/run/timoa,readonly",
        "-e", "KORENEXT_DELIVERY_FILE=/run/timoa", "timoa-b-host-test",
    ], text=True).strip()
    try:
        addr = subprocess.check_output(
            ["docker", "port", container, "8765/tcp"], text=True
        ).strip()
        assert addr.startswith("127.0.0.1:")
        with httpx.Client(trust_env=False) as client:
            for _ in range(60):
                try:
                    if client.get(f"http://{addr}/health").is_success:
                        break
                except httpx.TransportError:
                    pass
                time.sleep(0.25)
            else:
                pytest.fail("Docker Host 未就绪")
        url = f"ws://{addr}/delivery"
        with pytest.raises(InvalidStatus):
            connect(url, proxy=None)
        with pytest.raises(InvalidStatus):
            connect(url, additional_headers={"Authorization": "Bearer wrong"}, proxy=None)
        with pytest.raises(InvalidStatus):
            connect(url, origin="https://example.invalid",
                    additional_headers={"Authorization": "Bearer " + token}, proxy=None)
        with pytest.raises(InvalidStatus):
            connect(f"ws://{addr}/rpc", proxy=None)
        with connect(f"ws://{addr}/rpc", origin="http://localhost:8765", proxy=None) as rpc:
            for method in ("delivery.claim", "delivery.authorize", "delivery.report", "chat.submit"):
                rpc.send(json.dumps(dict(jsonrpc="2.0", method=method, params={}, id=1)))
                assert json.loads(rpc.recv())["error"]["code"] == -32601
        with connect(url, additional_headers={"Authorization": "Bearer " + token}, proxy=None) as ws:
            for method in ("reminder.create", "reminder.list", "notification.read",
                           "notification.resolve", "chat.turns", "chat.decide", "reminder.health"):
                ws.send(json.dumps(dict(method=method, params={}, id=1)))
                assert json.loads(ws.recv())["error"] == "NOT_ALLOWED"
            ws.send(json.dumps(dict(method="delivery.claim", params={}, id=1)))
            assert json.loads(ws.recv())["result"] is None
    finally:
        subprocess.run(["docker", "stop", "-t", "2", container], check=True)


async def test_retry_restart_and_invalid_calls(channel):
    from kore_next.reminders import Reminders

    svc, call, advance, seed, times = channel
    await seed()
    for method, payload, error in [
        ("reminder.list", {}, "NOT_ALLOWED"),
        ("delivery.authorize", {}, "INVALID_INPUT"),
        ("delivery.authorize", dict(delivery_id="old", lease_token="old"), "STALE_LEASE"),
        ("delivery.report", dict(delivery_id="old", lease_token="old"), "INVALID_INPUT"),
    ]:
        with pytest.raises(ValueError, match=error):
            await call(method, payload)
    with pytest.raises(ValueError, match="REVOKED"):
        await call("delivery.claim", {}, valid=lambda: False)
    lease = await call("delivery.claim", {})
    await call("delivery.authorize", lease)
    with pytest.raises(ValueError, match="INVALID_OUTCOME"):
        await call("delivery.report", dict(lease, report_id="invalid", outcome="invalid"))
    await call("delivery.report", dict(lease, report_id="one", outcome="temporary", error_code="NOT_SUBMITTED"))
    fresh = Reminders(svc.db, svc.clock)
    fresh.delivery.monotonic = lambda: times[1]
    await fresh.scan()
    assert not await fresh.delivery.call("delivery.claim", {})
    advance(5000)
    assert await fresh.delivery.call("delivery.claim", {})


async def test_invalid_pair_and_rotation(channel, tmp_path):
    import json
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from kore_next.delivery_socket import DeliverySocket, private_pair

    svc, _, _, _, _ = channel
    work = tmp_path / "work"
    app = SimpleNamespace(reminders=svc, db=svc.db, settings=SimpleNamespace(workspace_dir=work))
    await DeliverySocket(app, work / "bad").register()
    assert svc.delivery.reason == "UNSAFE_DIRECTORY"
    folder = tmp_path / "pair"
    folder.mkdir(mode=0o700)
    path = folder / "private"
    path.write_text("invalid")
    assert not private_pair(path)
    path.chmod(0o600)
    assert not private_pair(path)
    await svc.db.set_json("desktop_host_id", "a" * 32)
    gateway = DeliverySocket(app, path)
    await gateway.register()
    token = json.loads(path.read_text())["token"]
    socket = AsyncMock()
    socket.client.host = "127.0.0.1"
    from starlette.datastructures import Headers

    socket.headers = Headers({"authorization": "Bearer " + token})
    from starlette.websockets import WebSocketDisconnect

    socket.receive_json.side_effect = [
        {"method": "delivery.claim", "params": []}, WebSocketDisconnect()
    ]
    await gateway.endpoint(socket)
    assert socket.send_json.call_args.args[0]["error"] == "INVALID_INPUT"
    assert svc.delivery.channel == "offline"
    await gateway.register()
    await gateway.endpoint(socket)
    socket.close.assert_awaited_with(code=1008)


async def test_sliding_window_with_restart(channel):
    from kore_next.reminders import Reminders

    svc, call, advance, seed, times = channel
    await seed(100)
    for idx in range(100):
        if idx == 3:
            svc = Reminders(svc.db, svc.clock)
            svc.delivery.monotonic = lambda: times[1]
            call = svc.delivery.call
        while True:
            lease = await call("delivery.claim", {})
            permit = await call("delivery.authorize", lease)
            if "wait_ms" not in permit:
                break
            advance(permit["wait_ms"])
        await call("delivery.report", dict(lease, report_id=str(idx), outcome="shown"))
        advance(10)
    rows = await svc.db.fetchall("SELECT authorized_at FROM delivery_attempts ORDER BY authorized_at")
    assert len(rows) == 100
    assert all(rows[i][0] - rows[i - 5][0] >= 60000 for i in range(5, 100))
    assert (await svc.health())["metrics"]["deliveries"] == {"shown": 100}


async def test_delivery_commit_loss(channel, monkeypatch):
    import sqlite3

    import aiosqlite

    svc, call, advance, seed, _ = channel
    await seed()
    lease = await call("delivery.claim", {})
    commit = aiosqlite.Connection.commit

    async def lose_response(conn):
        await commit(conn)
        raise sqlite3.OperationalError("SQLITE_IOERR")

    with monkeypatch.context() as patch:
        patch.setattr(aiosqlite.Connection, "commit", lose_response)
        with pytest.raises(sqlite3.OperationalError):
            await call("delivery.authorize", lease)
    with pytest.raises(ValueError, match="ALREADY_AUTHORIZED"):
        await call("delivery.authorize", lease)
    advance(30000)
    assert not await call("delivery.claim", {})
    assert (await svc.health())["metrics"]["deliveries"] == {"unknown": 1}


async def test_upgrade_v7_and_storage(tmp_path):
    import sqlite3

    from kore_next.database import Database
    from kore_next.reminders import Reminders

    db = Database(tmp_path / "upgrade.db")
    await db.initialize()
    with sqlite3.connect(db.path) as conn:
        conn.executescript("""
            DROP TABLE delivery_attempts;
            DROP TABLE delivery_leases;
            DROP TABLE reminder_operations;
            DROP TABLE reminder_intents;
            DROP TABLE chat_submissions;
            DELETE FROM schema_migrations WHERE version>=8;
            PRAGMA user_version=7;
            INSERT INTO reminders(id,request_key,message,due_at,timezone,status,created_at)
            VALUES('legacy','form:legacy','x',1,'UTC','fired',0);
            INSERT INTO notifications(id,reminder_id,created_at) VALUES('n','legacy',1);
            INSERT INTO notification_deliveries VALUES('d','n','desktop','pending',1);
        """)
    conn.close()
    await db.initialize()
    backup, = tmp_path.glob("*.backup-v7-*.db")
    with sqlite3.connect(backup) as old:
        assert old.execute("PRAGMA user_version").fetchone()[0] == 7
        assert old.execute("SELECT state FROM notification_deliveries").fetchone()[0] == "pending"
    old.close()
    svc = Reminders(db, lambda: 5000)
    await svc.scan()
    lease = await svc.delivery.call("delivery.claim", {})
    assert lease["delivery_id"] == "d"
    await svc.delivery.call("delivery.authorize", lease)
    await svc.delivery.call("delivery.report", dict(lease, report_id="shown", outcome="shown"))
    assert (await svc.call("reminder.get", {"id": "legacy"}))["delivery"] == "shown"


@pytest.mark.parametrize("feedback_first", [True, False])
async def test_concurrent_authorization(channel, monkeypatch, feedback_first):
    import asyncio

    import aiosqlite

    svc, call, _, seed, _ = channel
    await seed()
    lease = await call("delivery.claim", {})
    paused, release, competing = asyncio.Event(), asyncio.Event(), asyncio.Event()
    execute = aiosqlite.Connection.execute
    commit = aiosqlite.Connection.commit

    async def barrier(conn):
        paused.set()
        await release.wait()
        await commit(conn)

    def observe(conn, statement, *args):
        if paused.is_set() and statement == "BEGIN IMMEDIATE":
            competing.set()
        return execute(conn, statement, *args)

    monkeypatch.setattr(aiosqlite.Connection, "execute", observe)
    monkeypatch.setattr(aiosqlite.Connection, "commit", barrier)
    actions = [
        call("delivery.authorize", lease),
        svc.call("notification.resolve", dict(id=lease["notification_id"], action="snooze")),
    ]
    async with asyncio.timeout(5):
        first = asyncio.create_task(actions[int(feedback_first)])
        await paused.wait()
        second = asyncio.create_task(actions[int(not feedback_first)])
        await competing.wait()
        release.set()
        await first
        if feedback_first:
            with pytest.raises(ValueError, match="STALE_LEASE"):
                await second
        else:
            await second
            await call("delivery.report", dict(lease, report_id="sent", outcome="shown"))
    assert len(await svc.db.fetchall("SELECT * FROM delivery_attempts")) == int(not feedback_first)
    assert len(await svc.db.fetchall("SELECT * FROM reminders WHERE parent_id IS NOT NULL")) == 1
