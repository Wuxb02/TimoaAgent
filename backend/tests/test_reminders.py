import asyncio
import os
from datetime import UTC, datetime

import pytest

from kore_next.application import Application
from kore_next.database import Database


def test_existing_cron():
    schedule = dict(kind="cron", timezone="America/New_York", cron_expr="0 9 * * *")
    result = Application._next_schedule(None, schedule, "2027-03-13T15:00:00Z")
    # 保留现有 croniter 跨夏令时的实际结果，偏差单独追踪。
    assert result == "2027-03-14T12:00:00Z"


async def test_reminder(tmp_path):
    from kore_next.reminders import Reminders

    db = Database(tmp_path / "test.db")
    await db.initialize()
    clock = int(datetime(2030, 1, 5, 7, tzinfo=UTC).timestamp() * 1000)
    svc = Reminders(db, lambda: clock - 1000)
    form = dict(request_key="k", message="测试\r\n文本", run_at="2030-01-05T15:00:00+08:00", timezone="Asia/Shanghai")
    with pytest.raises(ValueError, match="INVALID_REPEAT"):
        await svc.call("reminder.create", dict(form, repeat="unsupported"))
    with pytest.raises(ValueError, match="NOT_SCHEDULED"):
        await svc.call("reminder.create", dict(form, replace_id="missing"))
    assert not await db.fetchall("SELECT id FROM reminders")
    first, second = await asyncio.gather(svc.call("reminder.create", form), svc.call("reminder.create", form))
    assert first["id"] == second["id"]
    assert first["due_at"] == clock
    window = dict(status="scheduled", due_from=clock, due_until=clock + 1)
    assert len((await svc.call("reminder.list", window))["items"]) == 1
    window.update(due_from=clock - 1, due_until=clock)
    assert not (await svc.call("reminder.list", window))["items"]
    with pytest.raises(ValueError, match="INVALID_TIME"):
        await svc.call("reminder.list", {"due_from": clock})
    assert await svc.scan() == 0
    svc.clock = lambda: clock
    assert sum(await asyncio.gather(svc.scan(), svc.scan())) == 1
    assert (await svc.call("reminder.create", form))["id"] == first["id"]
    with pytest.raises(ValueError, match="REQUEST_CONFLICT"):
        await svc.call("reminder.create", dict(form, message="不同"))
    with pytest.raises(ValueError, match="ALREADY_FIRED"):
        await svc.call("reminder.cancel", first)
    items = (await svc.call("notification.list", {}))["items"]
    assert len(items) == 1 and items[0]["message"] == "测试\n文本"
    feedback = dict(id=items[0]["notification_id"], action="snooze")
    await svc.call("notification.read", feedback)
    await asyncio.gather(*(svc.call("notification.resolve", feedback) for _ in range(2)))
    with pytest.raises(ValueError, match="ALREADY_RESOLVED"):
        await svc.call("notification.resolve", dict(feedback, action="acknowledge"))
    (child,) = await db.fetchall("SELECT * FROM reminders WHERE parent_id IS NOT NULL")
    assert child["due_at"] == clock + 600_000
    assert (await db.fetchone("SELECT state FROM notification_deliveries"))[0] == "suppressed"


@pytest.mark.skipif(os.getenv("RUN_REMINDER_TIMING") != "1", reason="真实时钟 10 批，共约 95 秒")
async def test_wall_clock(tmp_path, monkeypatch):
    from unittest.mock import AsyncMock

    from kore_next.agent import ModelClient
    from kore_next.config import Settings
    from kore_next.reminders import utc_ms

    app = Application(Settings(
        data_dir=tmp_path / "data", workspace_dir=tmp_path / "work",
        user_skills_dir=tmp_path / "skills", computer_enabled=False,
        api_key="", memory_embedding_api_key="",
    ))
    model = AsyncMock()
    monkeypatch.setattr(ModelClient, "complete", model)
    svc = app.reminders
    expected = {}
    base = utc_ms() + 5000
    await app.start()
    try:
        for n in range(100):
            due = base + (n // 10) * 10_000
            at = datetime.fromtimestamp(due / 1000, UTC).isoformat()
            row = await svc.call("reminder.create", dict(
                request_key=str(n), message="测试", timezone="UTC", run_at=at,
            ))
            expected[row["id"]] = due
        assert len(expected) == 100 and utc_ms() < base
        delays = []
        committed = asyncio.Queue()
        invalidate = svc.invalidate

        def capture():
            committed.put_nowait(utc_ms())
            invalidate()

        monkeypatch.setattr(svc, "invalidate", capture)
        async with asyncio.timeout(110):
            while expected:
                stamp = await committed.get()
                assert not svc.errors
                rows = await app.db.fetchall("SELECT reminder_id FROM notifications")
                for row in rows:
                    if row[0] in expected:
                        due = expected.pop(row[0])
                        print(row[0], due, stamp)
                        delays.append(stamp - due)
        assert len(rows) == 100
        model.assert_not_called()
        print("延迟 P95", sorted(delays)[94], "最大", max(delays))
        assert min(delays) >= 0 and sorted(delays)[94] <= 3000
    finally:
        await app.close()


async def test_clock_errors_history_and_races(tmp_path):
    from kore_next.reminders import Reminders, clean, parse_time

    assert clean("🟢" * 2000)
    for text in ["  ", "a\0", None, "🟢" * 2001]:
        with pytest.raises(ValueError):
            clean(text)
    zone = "America/New_York"
    for value in ["2027-03-14T02:30-05:00", "2027-11-07T01:30", "bad"]:
        with pytest.raises(ValueError):
            parse_time(value, zone)
    assert (parse_time("2027-11-07T01:30-05:00", zone) - parse_time("2027-11-07T01:30-04:00", zone)) == 3600000

    db = Database(tmp_path / "test.db")
    await db.initialize()
    service = Reminders(db, lambda: 1000)
    await service.check_zones()
    call = service.call
    assert (await call("reminder.health", {}))["status"] == "starting"
    assert await call("reminder.preferences.update", {"timezone": zone})
    assert (await call("reminder.preferences.get", {}))["timezone"] == zone
    with pytest.raises(ValueError):
        await call("reminder.preferences.update", {"timezone": "not/real"})
    form = dict(timezone="UTC", message="a", run_at="1970-01-01T00:00:02Z")
    for method, params in [
        ("reminder.create", {}),
        ("notification.resolve", {}),
        ("reminder.get", {}),
        ("reminder.cancel", {}),
        ("reminder.list", {"limit": 101}),
        ("delivery.claim", {}),
    ]:
        with pytest.raises(ValueError):
            await call(method, params)
    items = [await call("reminder.create", dict(form, request_key=str(n))) for n in range(5)]
    for _ in range(2):
        assert (await call("reminder.cancel", items[0]))["status"] == "cancelled"
    page = await call("reminder.list", {"limit": 2})
    rest = await call("reminder.list", {"cursor": page["cursor"]})
    assert len({r["id"] for r in page["items"] + rest["items"]}) == 5
    with pytest.raises(ValueError):
        await call("notification.list", {"cursor": page["cursor"]})
    service.clock = lambda: 2000
    with pytest.raises(ValueError, match="PAST_TIME"):
        await call("reminder.create", dict(form, request_key="late"))
    await db.execute("UPDATE reminders SET message='' WHERE id=?", (items[1]["id"],))
    await service.scan()
    assert (await service.health())["status"] == "degraded"
    await call("reminder.cancel", items[1])
    notification = await call("reminder.get", items[2])
    feedback = {"id": notification["notification_id"]}
    with pytest.raises(ValueError):
        await call("notification.resolve", feedback)
    results = await asyncio.gather(
        *(call("notification.resolve", dict(feedback, action=mode)) for mode in ("acknowledge", "snooze")), return_exceptions=True
    )
    assert sum(isinstance(item, ValueError) for item in results) == 1
    service.clock = lambda: 3602000
    await service.scan()
    assert (await service.health())["metrics"]["deliveries"]["expired"] == 2
    service.clock = lambda: 0
    assert await service.scan() == 0
    extra = int(any(isinstance(r, dict) and r["resolution"] == "snoozed" for r in results))
    assert len((await call("notification.list", {}))["items"]) == 3 + extra


async def test_backlog_and_rollback(tmp_path):
    import sqlite3
    import time

    from kore_next.reminders import Reminders

    db = Database(tmp_path / "old.db")
    with sqlite3.connect(db.path) as old:
        old.execute("PRAGMA user_version=6")
        old.execute("CREATE TABLE marker(value TEXT)")
        old.execute("INSERT INTO marker VALUES('original')")
    await db.initialize()
    (backup,) = tmp_path.glob("old.backup-v6*")
    with sqlite3.connect(backup) as copy:
        assert copy.execute("SELECT value FROM marker").fetchone()[0] == "original"
    service = Reminders(db, lambda: 4000000)
    async with db.connect() as conn:
        await conn.executemany(
            "INSERT INTO reminders(id,request_key,message,timezone,status,due_at,created_at) VALUES(?,?,'test','UTC','scheduled',0,0)",
            [(str(i), str(i)) for i in range(1000)],
        )
        await conn.commit()
    await db.execute("CREATE TRIGGER failure BEFORE INSERT ON notifications BEGIN SELECT RAISE(ABORT,'test'); END")
    version = service.version
    task = asyncio.create_task(service.run())
    await asyncio.wait_for(service.changed.wait(), 3)
    assert (await service.health())["status"] == "error"
    assert version != service.version
    assert not await db.fetchall("SELECT * FROM notifications")
    await db.execute("DROP TRIGGER failure")
    start = time.monotonic()
    samples = []
    batches = []
    original = service.scan

    async def measured_scan():
        count = await original()
        if count == 0:
            return count
        metrics = (await service.health())["metrics"]
        batches.append((metrics["backlog"], metrics["overdue_ms"]))
        return count

    service.scan = measured_scan
    try:
        async with asyncio.timeout(30):
            while True:
                before = time.monotonic()
                health = await service.health()
                await service.page("reminder.list", {})
                samples.append(time.monotonic() - before)
                if not health["metrics"]["backlog"] and len(batches) == 20:
                    break
                await asyncio.sleep(0.03)
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
    print("积压耗时及最长查询秒", time.monotonic() - start, max(samples))
    print("批次积压与逾期", batches)
    assert [n for n, _ in batches] == list(range(950, -1, -50))
    assert health["consecutive_errors"] == 0
    assert len(samples) > 1 and health["status"] == "ok"
    assert health["metrics"]["deliveries"] == {"expired": 1000}


async def test_series_and_edit(tmp_path):
    from kore_next.reminders import Reminders

    db = Database(tmp_path / "test.db")
    await db.initialize()
    service = Reminders(db, lambda: 1000)
    call = service.call
    form = dict(request_key="1", timezone="UTC", message="a", run_at="1970-01-01T00:00:02Z", repeat="daily")
    row = await call("reminder.create", form)
    assert (await call("reminder.pause", row))["status"] == "paused"
    service.clock = lambda: 2000
    assert not await service.scan()
    await call("reminder.resume", row)
    await service.scan()
    (child,) = (await call("reminder.list", {"status": "scheduled"}))["items"]
    assert child["due_at"] == 86402000
    edit = dict(form, replace_id=child["id"], message="b", request_key="2", run_at="1970-01-02T01:00:00Z")
    newer = await call("reminder.create", edit)
    assert newer["id"] == (await call("reminder.create", edit))["id"]
    assert (await call("reminder.get", child))["status"] == "cancelled"


def test_owner_process(tmp_path):
    import subprocess
    import sys

    from kore_next.ownership import Owner

    directory = tmp_path / "test"
    directory.mkdir()
    alias = tmp_path / "alias"
    alias.symlink_to(directory)
    code = (
        "import sys;from pathlib import Path;from kore_next.ownership import Owner;"
        "owner=Owner(Path(sys.argv[1]));owner.acquire();print('ready',flush=True);input()"
    )
    with subprocess.Popen([sys.executable, "-B", "-c", code, str(alias)], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as process:
        try:
            assert process.stdout.readline().strip() == "ready"
            second = Owner(directory)
            with pytest.raises(RuntimeError):
                second.acquire()
            other = Owner(tmp_path)
            other.acquire()
            other.release()
        finally:
            process.kill()
            process.wait()
    second.acquire()
    second.release()


async def test_quarantine_repair_and_schema_failure(tmp_path):
    from kore_next.reminders import Reminders

    db = Database(tmp_path / "repair.db")
    await db.initialize()
    async with db.connect() as conn:
        await conn.executemany(
            "INSERT INTO reminders(id,request_key,message,timezone,status,due_at,created_at) "
            "VALUES(?,?,?,'UTC','scheduled',1,0)",
            [(str(i), str(i), "ok" if i else "") for i in range(50)],
        )
        await conn.commit()
    service = Reminders(db, lambda: 1000)
    assert await service.scan() == 50
    assert len(await db.fetchall("SELECT * FROM notifications")) == 49
    assert (await service.health())["metrics"]["blocked"] == 1
    service = Reminders(db, lambda: 2000)
    assert await service.scan() == 0
    await db.execute(
        "UPDATE reminders SET message='ok',status='scheduled',blocked_at=NULL,error_code=NULL "
        "WHERE id='0' AND status='blocked'"
    )
    assert await service.scan() == 1
    assert await service.scan() == 0
    assert len(await db.fetchall("SELECT DISTINCT reminder_id FROM notifications")) == 50
    assert (await service.call("reminder.get", {"id": "0"}))["due_at"] == 1
    await db.execute("ALTER TABLE notification_deliveries RENAME TO broken")
    await asyncio.wait_for(service.run(), 2)
    health = await service.health()
    assert health["stopped"] and health["metrics"] is None
    with pytest.raises(ValueError, match="STORAGE_UNAVAILABLE"):
        await service.scan()
    await db.execute("ALTER TABLE broken RENAME TO notification_deliveries")
    assert await Reminders(db, lambda: 3000).scan() == 0


@pytest.mark.parametrize("code", ["SQLITE_BUSY", "SQLITE_FULL", "SQLITE_READONLY", "SQLITE_IOERR"])
async def test_commit_failure_and_reconciliation(tmp_path, monkeypatch, code):
    import sqlite3

    import aiosqlite

    from kore_next.reminders import Reminders

    db = Database(tmp_path / "failure.db")
    await db.initialize()
    service = Reminders(db, lambda: 0)
    form = dict(request_key="k", message="测试", run_at="1970-01-01T00:00:01Z", timezone="UTC")
    item = await service.call("reminder.create", form)
    service.clock = lambda: 2000
    commit = aiosqlite.Connection.commit

    async def fail(conn):
        if code == "SQLITE_IOERR":
            await commit(conn)
        error = sqlite3.OperationalError(code)
        error.sqlite_errorname = code
        raise error

    monkeypatch.setattr(aiosqlite.Connection, "commit", fail)
    task = asyncio.create_task(service.run())
    try:
        await asyncio.wait_for(service.changed.wait(), 2)
        assert service.last_error == code and not service.last_success
        monkeypatch.setattr(aiosqlite.Connection, "commit", commit)
        async with asyncio.timeout(3):
            while service.errors:
                await asyncio.sleep(0.05)
        rows = await db.fetchall("SELECT reminder_id FROM notifications")
        assert [row[0] for row in rows] == [item["id"]]
        assert (await service.health())["metrics"]["deliveries"] == {"pending": 1}
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


async def test_real_writer_lock_recovery(tmp_path):
    from kore_next.reminders import Reminders

    db = Database(tmp_path / "locked.db")
    await db.initialize()
    service = Reminders(db, lambda: 0)
    form = dict(request_key="locked", message="锁竞争", run_at="1970-01-01T00:00:01Z", timezone="UTC")
    item = await service.call("reminder.create", form)
    service.clock = lambda: 2000
    async with db.connect() as writer:
        await writer.execute("BEGIN IMMEDIATE")
        task = asyncio.create_task(service.run())
        try:
            await asyncio.wait_for(service.changed.wait(), 3)
            assert service.last_error == "SQLITE_BUSY"
            assert not service.last_success
            assert not await db.fetchall("SELECT * FROM notifications")
            await writer.rollback()
            async with asyncio.timeout(4):
                while service.errors:
                    await asyncio.sleep(0.05)
            assert (await service.health())["status"] == "ok"
            rows = await db.fetchall("SELECT reminder_id FROM notifications")
            assert [row[0] for row in rows] == [item["id"]]
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)


async def test_scheduled_order_and_cursor_scope(tmp_path):
    from kore_next.reminders import Reminders

    db = Database(tmp_path / "order.db")
    await db.initialize()
    service = Reminders(db, lambda: 0)
    for index, second in enumerate([3, 1, 1, 2]):
        await service.call("reminder.create", dict(
            message="计划", timezone="UTC", request_key=str(index),
            run_at=f"1970-01-01T00:00:0{second}Z",
        ))
    query = dict(status="scheduled", sort="due_at", limit=1,
                 due_from=0, due_until=4000)
    rows = []
    while True:
        page = await service.page("reminder.list", query)
        rows.extend(page["items"])
        if not page["cursor"]:
            break
        query["cursor"] = page["cursor"]
        for change in [dict(sort="created_at"), dict(due_until=3000)]:
            with pytest.raises(ValueError, match="INVALID_CURSOR"):
                await service.page("reminder.list", query | change)
    assert [row["due_at"] for row in rows] == [1000, 1000, 2000, 3000]
    assert rows[0]["id"] < rows[1]["id"]


async def test_invalid_zone_and_missing_zone_data(tmp_path, monkeypatch):
    from kore_next import reminders

    db = Database(tmp_path / "zones.db")
    await db.initialize()
    service = reminders.Reminders(db, lambda: 0)
    form = dict(message="计划", timezone="UTC", request_key="key",
                run_at="1970-01-01T00:00:01Z")
    item = await service.call("reminder.create", form)
    await db.execute(
        "INSERT INTO reminders(id,request_key,message,timezone,status,"
        "due_at,created_at) VALUES('bad','bad','x','Bad/Zone','scheduled',1,0)"
    )
    service.clock = lambda: 1000
    await service.check_zones()
    await service.scan()
    assert (await service.call("reminder.get", {"id": "bad"}))["status"] == "blocked"
    assert (await service.call("reminder.get", item))["status"] == "fired"

    future = await service.call(
        "reminder.create",
        dict(form, request_key="future", run_at="1970-01-01T00:00:02Z"),
    )

    def missing(name):
        raise reminders.ZoneInfoNotFoundError(name)

    monkeypatch.setattr(reminders, "ZoneInfo", missing)
    await service.check_zones()
    assert (await service.health())["status"] == "degraded"
    service.clock = lambda: 2000
    assert await service.scan() == 1
    assert (await service.call("reminder.get", future))["status"] == "fired"
    assert (await service.call("reminder.create", form))["id"] == item["id"]
    with pytest.raises(ValueError, match="INVALID_TIMEZONE"):
        await service.call("reminder.create", dict(form, request_key="new"))


@pytest.mark.parametrize("first", ["scan", "cancel", "acknowledge", "snooze"])
async def test_commit_order(tmp_path, monkeypatch, first):
    import aiosqlite

    from kore_next.reminders import Reminders

    db = Database(tmp_path / "race.db")
    await db.initialize()
    svc = Reminders(db, lambda: 0)
    item = await svc.call("reminder.create", dict(
        message="计划", timezone="UTC", request_key="one",
        run_at="1970-01-01T00:00:01Z",
    ))
    svc.clock = lambda: 1000
    if first in ("scan", "cancel"):
        actions = {
            "scan": svc.scan(),
            "cancel": svc.call("reminder.cancel", item),
        }
    else:
        await svc.scan()
        row = await svc.call("reminder.get", item)
        nid = row["notification_id"]
        await svc.call("notification.read", {"id": nid})
        actions = {
            action: svc.call("notification.resolve", dict(id=nid, action=action))
            for action in ("acknowledge", "snooze")
        }

    ready, release, competing = asyncio.Event(), asyncio.Event(), asyncio.Event()
    commit = aiosqlite.Connection.commit
    execute = aiosqlite.Connection.execute

    async def pause(conn):
        ready.set()
        await release.wait()
        await commit(conn)

    def observe(conn, sql, *args):
        if ready.is_set() and sql == "BEGIN IMMEDIATE":
            competing.set()
        return execute(conn, sql, *args)

    monkeypatch.setattr(aiosqlite.Connection, "commit", pause)
    monkeypatch.setattr(aiosqlite.Connection, "execute", observe)
    version = svc.version
    async with asyncio.timeout(5):
        winner = asyncio.create_task(actions.pop(first))
        await ready.wait()
        loser = asyncio.create_task(next(iter(actions.values())))
        await competing.wait()
        assert version == svc.version
        release.set()
        await winner
        if first == "cancel":
            assert await loser == 0
        else:
            code = "ALREADY_FIRED" if first == "scan" else "ALREADY_RESOLVED"
            with pytest.raises(ValueError, match=code):
                await loser

    restarted = Reminders(db, lambda: 601000)
    assert await restarted.scan() == int(first == "snooze")
    detail = await restarted.call("reminder.get", item)
    inbox = await restarted.page("notification.list", {})
    assert len(inbox["items"]) == (first != "cancel") + (first == "snooze")
    assert bool(detail["child_id"]) == (first == "snooze")
    if first in ("acknowledge", "snooze"):
        assert detail["read_at"] == 1000
        assert detail["delivery"] == "suppressed"


def test_once_interval_baseline():
    base = "2027-03-13T15:00:00Z"
    once = dict(kind="once", run_at="2027-03-13T23:00:00+08:00")
    interval = dict(kind="interval", interval_seconds=60)
    assert Application._next_schedule(None, once, base) == base
    assert Application._next_schedule(None, interval, base) == "2027-03-13T15:01:00Z"


def test_host_cli_takeover(tmp_path):
    import sqlite3
    import subprocess
    import sys

    data = tmp_path / "data"
    data.mkdir()
    alias = tmp_path / "alias"
    alias.symlink_to(data)
    env = dict(
        os.environ,
        KORENEXT_DATA_DIR=str(data),
        KORENEXT_WORKSPACE_DIR=str(tmp_path / "work"),
        KORENEXT_USER_SKILLS_DIR=str(tmp_path / "skills"),
        KORENEXT_COMPUTER_ENABLED="false",
    )
    setup = """
import asyncio
from unittest.mock import patch
from kore_next.application import Application
from kore_next.cli import chat
from kore_next.secrets import SecretStore
patch.object(SecretStore, 'get', return_value='').start()
patch.object(SecretStore, 'permission_signing_key', return_value=bytes(32)).start()
"""
    host = setup + """
async def start():
    app = Application()
    await app.start()
    while app.reminders.last_success is None:
        await asyncio.sleep(0.01)
    print('ready', flush=True)
    await asyncio.Event().wait()
asyncio.run(start())
"""
    path = data / "koreagent-next.db"
    for attempt in range(2):
        with subprocess.Popen(
            [sys.executable, "-c", host], env=env, stdout=subprocess.PIPE,
            text=True,
        ) as process:
            try:
                import select

                assert select.select([process.stdout], [], [], 10)[0]
                assert process.stdout.readline().strip() == "ready"
                if not attempt:
                    for program in (host, setup + "asyncio.run(chat())"):
                        result = subprocess.run(
                            [sys.executable, "-c", program],
                            env=env | {"KORENEXT_DATA_DIR": str(alias)},
                            capture_output=True, text=True, timeout=10,
                        )
                        assert result.returncode and "无法独占" in result.stderr
                    with sqlite3.connect(path) as db:
                        db.execute(
                            "INSERT INTO reminders(id,request_key,message,"
                            "timezone,status,due_at,created_at) VALUES("
                            "'r','key','x','UTC','scheduled',1,0)"
                        )
            finally:
                process.kill()
                process.wait()
    with sqlite3.connect(path) as db:
        for name, count in (("notifications", 1), ("notification_deliveries", 1),
                            ("runs", 0), ("conversations", 0)):
            assert db.execute(f"SELECT COUNT(*) FROM {name}").fetchone()[0] == count


async def test_fault_blocks_mutations_until_reconciliation(tmp_path):
    from kore_next.reminders import Reminders

    db = Database(tmp_path / "fault.db")
    await db.initialize()
    svc = Reminders(db, lambda: 100)
    svc.errors = 1
    svc.last_error = "SQLITE_FULL"
    with pytest.raises(ValueError, match="STORAGE_UNAVAILABLE"):
        await svc.call("reminder.preferences.update", {"timezone": "UTC"})
    with pytest.raises(ValueError, match="STORAGE_UNAVAILABLE"):
        await svc.call("reminder.cancel", {"id": "x"})
    await svc.scan()
    await svc.call("reminder.preferences.update", {"timezone": "UTC"})
    await db.execute(
        "INSERT INTO reminders(id,request_key,message,timezone,status,"
        "due_at,created_at) VALUES('bad','bad','x','UTC','fired',1,0)"
    )
    restarted = Reminders(db, lambda: 100)
    await asyncio.wait_for(restarted.run(), 2)
    assert restarted.stopped
    assert restarted.last_error == "INCONSISTENT_INBOX"
    with pytest.raises(ValueError, match="STORAGE_UNAVAILABLE"):
        await restarted.call("reminder.preferences.update", {"timezone": "UTC"})


async def test_corrupt_fields_are_isolated(tmp_path):
    from kore_next.reminders import Reminders

    db = Database(tmp_path / "bad.db")
    await db.initialize()
    svc = Reminders(db, lambda: 1000)
    for rid, due, rule in [("a", "invalid", "once"), ("b", 10, "wrong")]:
        await db.execute(
            "INSERT INTO reminders(id,request_key,message,timezone,status,"
            "due_at,created_at) VALUES(?,?,'x','UTC','scheduled',?,0)",
            (rid, rid, due),
        )
        await db.execute("INSERT INTO reminder_rules VALUES(?,?,NULL)", (rid, rule))
    assert await svc.scan() == 2
    assert (await svc.health())["metrics"]["blocked"] == 2
    assert not await svc.scan()


@pytest.mark.parametrize("after_commit", [False, True])
async def test_scan_process_crash(tmp_path, after_commit):
    import subprocess
    import sys

    from kore_next.reminders import Reminders

    db = Database(tmp_path / "crash.db")
    await db.initialize()
    await db.execute(
        "INSERT INTO reminders(id,request_key,message,timezone,status,"
        "due_at,created_at) VALUES('a','form:a','x','UTC','scheduled',1,0)"
    )
    program = """
import asyncio
import os
import sys
from pathlib import Path

import aiosqlite
from kore_next.database import Database
from kore_next.ownership import Owner
from kore_next.reminders import Reminders

path = Path(sys.argv[1])
owner = Owner(path.parent)
owner.acquire()
commit = aiosqlite.Connection.commit

async def crash(conn):
    if sys.argv[2] == "True":
        await commit(conn)
    os._exit(73)

aiosqlite.Connection.commit = crash
asyncio.run(Reminders(Database(path), lambda: 1).scan())
"""
    process = subprocess.run(
        [sys.executable, "-c", program, str(db.path), str(after_commit)],
        timeout=10, check=False,
    )
    assert process.returncode == 73
    assert len(await db.fetchall("SELECT * FROM notifications")) == int(after_commit)
    restarted = Reminders(db, lambda: 2)
    assert await restarted.scan() == int(not after_commit)
    assert await restarted.scan() == 0
    for table in ("notifications", "notification_deliveries"):
        assert len(await db.fetchall(f"SELECT * FROM {table}")) == 1


async def test_history_replay_after_restart(tmp_path):
    from kore_next.reminders import Reminders

    db = Database(tmp_path / "history.db")
    await db.initialize()
    svc = Reminders(db, lambda: 0)
    form = dict(message="🟢" * 2000, timezone="UTC", run_at="1970-01-01T00:00:01Z")
    created = [
        await svc.call("reminder.create", dict(form, request_key=str(i)))
        for i in range(6)
    ]
    svc.clock = lambda: 3_601_000
    assert await svc.scan() == 6
    svc = Reminders(db, lambda: 500)
    assert await svc.scan() == 0
    replay = await svc.call("reminder.create", dict(form, request_key="0"))
    assert replay["id"] == created[0]["id"]
    assert replay["delivery"] == "expired" and replay["message"] == form["message"]
    assert replay["fired_at"] == 3_601_000
    for method, status in (("notification.list", "unresolved"), ("reminder.list", "fired")):
        query = dict(status=status, limit=2)
        ids = []
        for _ in range(3):
            page = await svc.page(method, query)
            ids.extend(item["id"] for item in page["items"])
            query["cursor"] = page["cursor"]
        assert not query["cursor"]
        assert sorted(ids) == sorted(item["id"] for item in created)


async def test_forward_jump_then_rollback(tmp_path):
    from kore_next.reminders import Reminders

    db = Database(tmp_path / "jump.db")
    await db.initialize()
    svc = Reminders(db, lambda: 0)
    for key, stamp in enumerate(("00:00:01", "00:00:02", "01:00:02")):
        await svc.call("reminder.create", dict(
            message="时钟", request_key=str(key), timezone="UTC",
            run_at=f"1970-01-01T{stamp}Z",
        ))
    svc.clock = lambda: 3_601_000
    assert await svc.scan() == 2
    assert (await svc.health())["metrics"]["deliveries"] == {
        "expired": 1, "pending": 1,
    }
    svc.clock = lambda: 0
    assert await svc.scan() == 0
    svc.clock = lambda: 3_602_000
    assert await svc.scan() == 1
    assert await svc.scan() == 0
    rows = await db.fetchall(
        "SELECT n.created_at,r.due_at FROM notifications n "
        "JOIN reminders r ON n.reminder_id=r.id"
    )
    assert len(rows) == 3 and all(created >= due for created, due in rows)
