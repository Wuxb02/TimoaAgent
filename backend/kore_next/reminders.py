"""本机提醒。业务正文只进入专用表，不经过会话事件总线。"""

import asyncio
import sqlite3
import time
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from importlib.metadata import version
from pathlib import Path
from uuid import uuid4
from zoneinfo import TZPATH, ZoneInfo, ZoneInfoNotFoundError

from .database import Database
from .delivery import WINDOW, Delivery

MAX_DUE = 253402300799999  # ISO 8601 四位年份的最后一毫秒
DETAIL = """
SELECT COALESCE(q.recurrence,'once') AS repeat,q.replaces_id,r.id,r.message,r.due_at,r.timezone,r.status,r.created_at,r.parent_id,
 r.error_code,n.id notification_id,n.created_at fired_at,n.read_at,
 n.resolution,n.resolved_at,d.state delivery,c.id child_id,l.reason delivery_error,COALESCE(l.attempts,0) attempts
FROM reminders r
LEFT JOIN reminder_rules q ON q.reminder_id=r.id
LEFT JOIN notifications n ON n.reminder_id=r.id
LEFT JOIN notification_deliveries d ON d.notification_id=n.id AND d.channel='desktop'
LEFT JOIN delivery_leases l ON l.id=d.id
LEFT JOIN reminders c ON c.parent_id=r.id
"""


def uid():
    return uuid4().hex


def utc_ms():
    return time.time_ns() // 1_000_000


def zone(name):
    try:
        return ZoneInfo(name)
    except (TypeError, ValueError, ZoneInfoNotFoundError) as exc:
        raise ValueError("INVALID_TIMEZONE") from exc


def clean(text):
    if not isinstance(text, str):
        raise ValueError("INVALID_MESSAGE")
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    if not text.strip() or "\0" in text or len(text) > 2000:
        raise ValueError("INVALID_MESSAGE")
    text.encode("utf-8")
    return text


def zone_source():
    for directory in TZPATH:
        root = Path(directory)
        if (root / "UTC").is_file():
            for filename in ("tzdata.zi", "+VERSION"):
                path = root / filename
                if path.is_file():
                    with path.open(encoding="utf-8") as stream:
                        return f"{root} {stream.readline().strip()}"
            return str(root)
    return f"tzdata {version('tzdata')}"


def parse_time(raw, name, *, replay=False):
    try:
        local = datetime.fromisoformat(raw)
        if not local.tzinfo or local.microsecond % 1000:
            raise ValueError
        instant = local.astimezone(UTC)
        if replay:
            return round(instant.timestamp() * 1000)
        back = instant.astimezone(zone(name))
        if back.isoformat() != local.isoformat():
            raise ValueError
        return round(instant.timestamp() * 1000)
    except (ValueError, TypeError, OverflowError) as exc:
        raise ValueError("INVALID_TIME") from exc


async def one(conn, statement, args=()):
    async with conn.execute(statement, args) as cursor:
        return await cursor.fetchone()


class Reminders:
    def __init__(self, db: Database, clock=utc_ms):
        self.db = db
        self.delivery = Delivery(self)
        self.clock = clock
        self.last_success = None
        self.last_tick = time.monotonic()
        self.errors = 0
        self.stopped = False
        self.last_error = None
        self.version = uid()
        self.changed = asyncio.Event()
        self.zone_errors = []
        self.zone_source = zone_source()
        self.missing_zones = False

    async def check_zones(self):
        names = {"UTC", "Asia/Shanghai", "America/New_York"}
        required = names.copy()
        names.update(row[0] for row in await self.db.fetchall("SELECT DISTINCT timezone FROM reminders"))
        self.zone_errors = []
        for name in names:
            try:
                zone(name)
            except ValueError:
                self.zone_errors.append(name)
        self.missing_zones = bool(required.intersection(self.zone_errors))

    def invalidate(self):
        self.version = uid()
        self.changed.set()
        self.changed = asyncio.Event()

    @asynccontextmanager
    async def write(self):
        if self.stopped:
            raise ValueError("STORAGE_UNAVAILABLE")
        async with self.db.connect() as conn:
            await conn.execute("PRAGMA busy_timeout=500")
            await conn.execute("BEGIN IMMEDIATE")
            try:
                yield conn, self.clock()
                await conn.commit()
            except BaseException:
                await conn.rollback()
                raise
            if conn.total_changes:
                self.invalidate()

    async def next_occurrence(self, conn, row, stamp):
        repeat = row["recurrence"]
        if repeat not in ("daily", "weekly"):
            return
        tz = zone(row["timezone"])
        local = datetime.fromtimestamp(row["due_at"] / 1000, tz)
        days = 1 if repeat == "daily" else 7
        # 停机期间补一条，跳过其余错过的周期。跳时日不自动改变时分。
        elapsed = (datetime.fromtimestamp(stamp / 1000, tz).date() - local.date()).days
        candidate = local + timedelta(days=max(1, elapsed // days) * days)
        while True:
            due = round(candidate.timestamp() * 1000)
            if due > stamp and datetime.fromtimestamp(due / 1000, tz) == candidate:
                break
            candidate += timedelta(days=days)
        rid = uid()
        await conn.execute(
            "INSERT INTO reminders(id,request_key,message,due_at,timezone,status,created_at) VALUES(?,?,?,?,?,'scheduled',?)",
            (rid, "next:" + row["id"], row["message"], due, row["timezone"], stamp),
        )
        await conn.execute("INSERT INTO reminder_rules VALUES(?,?,NULL)", (rid, repeat))

    def check_writable(self):
        if self.stopped or (
            self.errors and self.last_error.startswith(
                ("SQLITE_FULL", "SQLITE_READONLY", "SQLITE_IOERR")
            )
        ):
            raise ValueError("STORAGE_UNAVAILABLE")

    async def call(self, method, params):
        if method == "reminder.health":
            return await self.health()
        if method == "reminder.preferences.get":
            return {
                "timezone": await self.db.get_json("reminder_timezone"),
                "preview": await self.db.get_json("reminder_preview", False),
            }
        if method == "reminder.preferences.update":
            self.check_writable()
            if "preview" in params:
                preview = params["preview"]
                if type(preview) is not bool or len(params) != 1:
                    raise ValueError("INVALID_INPUT")
                await self.db.set_json("reminder_preview", preview)
                self.invalidate()
                return {"preview": preview}
            name = zone(params.get("timezone")).key
            await self.db.set_json("reminder_timezone", name)
            self.invalidate()
            return {"timezone": name}
        if method in {"reminder.list", "notification.list"}:
            return await self.page(method, params)
        if method == "reminder.get":
            row = await self.db.fetchone(DETAIL + " WHERE r.id=?", (params.get("id"),))
            if not row:
                raise ValueError("NOT_FOUND")
            return dict(row)
        self.check_writable()
        async with self.write() as (conn, stamp):
            if method == "reminder.create":
                rid = await self.create(conn, stamp, params)
            elif method in {"reminder.pause", "reminder.resume"}:
                rid = params.get("id")
                target = "paused" if method == "reminder.pause" else "scheduled"
                row = await one(conn, "SELECT status FROM reminders WHERE id=?", (rid,))
                if not row or row[0] not in ("scheduled", "paused"):
                    raise ValueError("NOT_SCHEDULED")
                await conn.execute("UPDATE reminders SET status=? WHERE id=? AND status<>?", (target, rid, target))
            elif method == "reminder.cancel":
                rid = params.get("id")
                row = await one(conn, "SELECT status FROM reminders WHERE id=?", (rid,))
                if not row:
                    raise ValueError("NOT_FOUND")
                if row[0] == "fired":
                    raise ValueError("ALREADY_FIRED")
                await conn.execute("UPDATE reminders SET status='cancelled' WHERE id=? AND status IN ('scheduled','blocked','paused')", (rid,))
            elif method in {"notification.read", "notification.resolve"}:
                rid = await self.feedback(conn, stamp, params, method)
            else:
                raise ValueError("NOT_ALLOWED")
            return dict(await one(conn, DETAIL + " WHERE r.id=?", (rid,)))

    async def create(self, conn, stamp, params, *, namespace="form"):
        key = params.get("request_key")
        if not isinstance(key, str) or not key.strip() or len(key) > 128:
            raise ValueError("INVALID_KEY")
        text = clean(params.get("message"))
        name = params.get("timezone")
        row = await one(conn, DETAIL + " WHERE r.request_key=?", (namespace + ":" + key,))
        if self.missing_zones and not row:
            raise ValueError("INVALID_TIMEZONE")
        due = parse_time(
            params.get("run_at"), name, replay=bool(row and self.missing_zones)
        )
        repeat = params.get("repeat", "once")
        replace_id = params.get("replace_id")
        if repeat not in ("once", "daily", "weekly"):
            raise ValueError("INVALID_REPEAT")
        args = (text, due, name)
        if row:
            if (row["message"], row["due_at"], row["timezone"], row["repeat"], row["replaces_id"]) != (*args, repeat, replace_id):
                raise ValueError("REQUEST_CONFLICT")
            return row["id"]
        if due <= stamp:
            raise ValueError("PAST_TIME")
        if replace_id is not None:
            updated = await conn.execute("UPDATE reminders SET status='cancelled' WHERE id=? AND status IN ('scheduled','paused')", (replace_id,))
            if updated.rowcount != 1:
                raise ValueError("NOT_SCHEDULED")
        rid = uid()
        await conn.execute(
            "INSERT INTO reminders(id,request_key,message,due_at,timezone,status,created_at) VALUES(?,?,?,?,?,'scheduled',?)",
            (rid, namespace + ":" + key, *args, stamp),
        )
        await conn.execute("INSERT INTO reminder_rules VALUES(?,?,?)", (rid, repeat, replace_id))
        return rid

    async def feedback(self, conn, stamp, params, method):
        nid = params.get("id")
        row = await one(conn, "SELECT * FROM notifications WHERE id=?", (nid,))
        if not row:
            raise ValueError("NOT_FOUND")
        rid = row["reminder_id"]
        if method == "notification.read":
            await conn.execute("UPDATE notifications SET read_at=? WHERE id=? AND read_at IS NULL", (stamp, nid))
            return rid
        action = params.get("action")
        if action not in ("acknowledge", "snooze"):
            raise ValueError("INVALID_ACTION")
        state = "snoozed" if action == "snooze" else "acknowledged"
        if row["resolution"] == state:
            return rid
        if row["resolution"] != "unresolved":
            raise ValueError("ALREADY_RESOLVED")
        await conn.execute("UPDATE notifications SET resolution=?,resolved_at=? WHERE id=?", (state, stamp, nid))
        await conn.execute(
            "UPDATE notification_deliveries SET state='suppressed',updated_at=? WHERE notification_id=? "
            "AND state IN ('pending','claimed','retry_wait')",
            (stamp, nid),
        )
        if action == "snooze":
            await conn.execute(
                "INSERT INTO reminders(id,request_key,message,due_at,timezone,status,created_at,parent_id) "
                "SELECT ?,?,message,?,timezone,'scheduled',?,id FROM reminders WHERE id=?",
                (uid(), "snooze:" + nid, stamp + 600_000, stamp, rid),
            )
        return rid

    async def page(self, method, params):
        inbox = method == "notification.list"
        table = "n" if inbox else "r"

        field = "n.resolution" if inbox else "r.status"
        status = params.get("status")
        limit = params.get("limit", 50)
        sort = params.get("sort", "created_at")
        ascending = sort == "due_at" and not inbox and status == "scheduled"
        if not ascending and sort != "created_at":
            raise ValueError("INVALID_SORT")
        column = "r.due_at" if ascending else f"{table}.created_at"
        direction, operator = ("ASC", ">") if ascending else ("DESC", "<")
        if type(limit) is not int or not 1 <= limit <= 100:
            raise ValueError("INVALID_LIMIT")
        sql = DETAIL + f" WHERE {field} IS NOT NULL"
        args = []
        if status:
            sql += f" AND {field}=?"
            args.append(status)
        if "due_from" in params or "due_until" in params:
            start = params.get("due_from")
            end = params.get("due_until")
            if type(start) is not int or type(end) is not int or start >= end:
                raise ValueError("INVALID_TIME")
            sql += " AND r.due_at >= ? AND r.due_at < ?"
            args.extend((start, end))
        scope = [method, status, sort, params.get("due_from"), params.get("due_until")]
        cursor = params.get("cursor")
        if cursor is not None:
            if (
                not isinstance(cursor, list)
                or len(cursor) != 7
                or cursor[:-2] != scope
                or type(cursor[-2]) is not int
                or not isinstance(cursor[-1], str)
            ):
                raise ValueError("INVALID_CURSOR")
            sql += f" AND ({column},{table}.id) {operator} (?,?)"
            args.extend(cursor[-2:])
        sql += f" ORDER BY {column} {direction},{table}.id {direction} LIMIT ?"
        rows = await self.db.fetchall(sql, (*args, limit + 1))
        items = [dict(row) for row in rows[:limit]]
        after = None
        if len(rows) > limit:
            last = items[-1]
            after = [
                *scope,
                last["fired_at" if inbox else sort],
                last["notification_id" if inbox else "id"],
            ]
        return {"items": items, "cursor": after}

    async def scan(self):
        async with self.write() as (conn, stamp):
            if self.errors or self.last_success is None:
                # 启动及提交结果未知时，先核对已提交的三张表。
                inconsistent = await one(
                    conn,
                    "SELECT r.id FROM reminders r "
                    "LEFT JOIN notifications n ON n.reminder_id=r.id "
                    "LEFT JOIN notification_deliveries d ON d.notification_id=n.id AND d.channel='desktop' "
                    "WHERE (r.status='fired') != (n.id IS NOT NULL) "
                    "OR (n.id IS NOT NULL AND d.id IS NULL) LIMIT 1",
                )
                if inconsistent:
                    error = sqlite3.DatabaseError("INCONSISTENT_INBOX")
                    error.sqlite_errorname = "INCONSISTENT_INBOX"
                    raise error
            await self.delivery.settle(conn, stamp)
            rows = await conn.execute_fetchall(
                "SELECT r.*,q.recurrence FROM reminders r LEFT JOIN reminder_rules q ON q.reminder_id=r.id "
                "WHERE status='scheduled' AND (due_at<=? OR due_at>? "
                "OR typeof(due_at)!='integer') ORDER BY due_at,id LIMIT 50",
                (stamp, MAX_DUE),
            )
            for row in rows:
                rid = row["id"]
                try:
                    clean(row["message"])
                    if not self.missing_zones:
                        zone(row["timezone"])
                    if row["recurrence"] not in (None, "daily", "weekly", "once"):
                        raise ValueError("INVALID_REPEAT")
                    if not isinstance(row["due_at"], int) or not 0 <= row["due_at"] <= MAX_DUE:
                        raise ValueError("INVALID_TIME")
                    await self.next_occurrence(conn, row, stamp)
                except (OverflowError, ValueError) as exc:
                    await conn.execute(
                        "UPDATE reminders SET status='blocked',blocked_at=?,error_code=? WHERE id=?",
                        (stamp, "INVALID_RECORD" if isinstance(exc, OverflowError) else str(exc), rid),
                    )
                    continue
                nid = uid()
                state = "expired" if stamp - row["due_at"] >= WINDOW else "pending"
                await conn.execute("UPDATE reminders SET status='fired' WHERE id=?", (rid,))
                await conn.execute("INSERT INTO notifications(id,reminder_id,created_at) VALUES(?,?,?)", (nid, rid, stamp))
                await conn.execute("INSERT INTO notification_deliveries VALUES(?,?,'desktop',?,?)", (uid(), nid, state, stamp))
        self.last_success = self.clock()
        self.last_tick = time.monotonic()
        self.errors = 0
        return len(rows)

    async def run(self):
        retries = 0
        while True:
            delay = 1
            try:
                if await self.scan() == 50:
                    delay = 0
            except sqlite3.Error as exc:
                code = getattr(exc, "sqlite_errorname", "SQLITE_ERROR")
                if code.startswith(("SQLITE_BUSY", "SQLITE_LOCKED")) and retries < 2:
                    retries += 1
                    await asyncio.sleep(0.05 * retries)
                    continue
                self.last_error = code
                self.errors += 1
                self.invalidate()
                if code.startswith((
                    "SQLITE_ERROR", "SQLITE_CORRUPT", "SQLITE_NOTADB",
                    "SQLITE_SCHEMA", "INCONSISTENT_INBOX",
                )):
                    self.stopped = True
                    return
                delay = min(30, 2 ** min(self.errors - 1, 5))
            retries = 0
            await asyncio.sleep(delay)

    async def health(self):
        state = "ok" if self.last_success is not None else "starting"
        if self.errors or time.monotonic() - self.last_tick >= 5:
            state = "error"
        data = dict(
            last_success_at=self.last_success,
            consecutive_errors=self.errors,
            stopped=self.stopped,
            last_error=self.last_error,
            channel=self.delivery.channel,
            channel_reason=self.delivery.reason,

            timezone_errors=self.zone_errors,
            timezone_source=self.zone_source,
        )
        try:
            async with self.db.connect() as conn:
                await conn.execute("BEGIN")
                data["preview"] = bool(await one(conn, "SELECT 1 FROM kv WHERE key='reminder_preview' AND value_json='true'"))
                stamp = self.clock()
                count, first = await one(conn, "SELECT COUNT(*),MIN(due_at) FROM reminders WHERE status='scheduled' AND due_at<=?", (stamp,))
                blocked, oldest = await one(conn, "SELECT COUNT(*),MIN(blocked_at) FROM reminders WHERE status='blocked'")
                deliveries = await conn.execute_fetchall("SELECT state,COUNT(*) FROM notification_deliveries GROUP BY state")
        except sqlite3.Error:
            return dict(data, status="error", metrics=None)
        if (blocked or self.zone_errors) and state == "ok":
            state = "degraded"
        return dict(
            data,
            status=state,
            metrics=dict(
                backlog=count,
                overdue_ms=stamp - first if count else 0,
                blocked=blocked,
                oldest_blocked=oldest,
                deliveries=dict(deliveries),
            ),
        )
