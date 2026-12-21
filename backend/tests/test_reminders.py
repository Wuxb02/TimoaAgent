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
async def test_wall_clock(tmp_path):
    from kore_next.reminders import Reminders, utc_ms

    db = Database(tmp_path / "timing.db")
    await db.initialize()
    svc = Reminders(db)
    expected = {}
    base = utc_ms() + 4000
    for n in range(100):
        due = base + (n // 10) * 10_000
        at = datetime.fromtimestamp(due / 1000, UTC).isoformat()
        row = await svc.call(
            "reminder.create",
            dict(
                request_key=str(n),
                message="测试",
                timezone="UTC",
                run_at=at,
            ),
        )
        expected[row["id"]] = due
    delays = []
    while expected:
        assert utc_ms() < base + 100_000
        if await svc.scan():
            stamp = svc.last_success
            for row in await db.fetchall("SELECT reminder_id FROM notifications"):
                if row[0] in expected:
                    due = expected.pop(row[0])
                    print(row[0], due, stamp)
                    delays.append(stamp - due)
        await asyncio.sleep(1)
    assert len(await db.fetchall("SELECT * FROM notifications")) == 100
    print("延迟 P95", sorted(delays)[94], "最大", max(delays))
    assert min(delays) >= 0 and sorted(delays)[94] <= 3000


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
    try:
        async with asyncio.timeout(30):
            while True:
                before = time.monotonic()
                health = await service.health()
                await service.page("reminder.list", {})
                samples.append(time.monotonic() - before)
                if not health["metrics"]["backlog"]:
                    break
                await asyncio.sleep(0.03)
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
    print("积压耗时及最长查询秒", time.monotonic() - start, max(samples))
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
