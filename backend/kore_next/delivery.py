"""每个私有 Host 数据目录服务一个安装，凭据轮换不清除授权记录。"""

import re
import secrets
import time

WINDOW = 3_600_000
LEASE = 30_000
RATE = 60_000
OUTCOMES = {
    "shown": {None},
    "failed": {"UNSUPPORTED", "DENIED"},
    "temporary": {"NOT_SUBMITTED"},
    "unknown": {None, "UNCONFIRMED"},
    "expired": {None},
    "suppressed": {None},
}


async def first(conn, sql, args=()):
    async with conn.execute(sql, args) as cursor:
        return await cursor.fetchone()


class Delivery:
    def __init__(self, service):
        self.service = service
        self.boot = secrets.token_hex(16)
        self.monotonic = lambda: time.monotonic_ns() // 1_000_000
        self.started = None
        self.channel = "unconfigured"
        self.reason = "NO_CREDENTIAL"
        self.generation = None

    async def settle(self, conn, stamp):
        tick = self.monotonic()
        if self.started is None:
            self.started = tick
        rows = await conn.execute_fetchall(
            "SELECT l.*,d.state FROM delivery_leases l "
            "JOIN notification_deliveries d ON d.id=l.id "
            "WHERE d.state IN ('claimed','dispatching','retry_wait')"
        )
        for row in rows:
            restart = row["boot"] != self.boot
            if row["state"] == "retry_wait":
                if restart:
                    remaining = min(row["delay"], max(0, row["until_utc"] - stamp))
                    await conn.execute(
                        "UPDATE delivery_leases SET boot=?,deadline=? WHERE id=?",
                        (self.boot, tick + remaining, row["id"]),
                    )
                    if remaining:
                        continue
                elif tick < row["deadline"]:
                    continue
            elif not restart and tick < row["deadline"] and stamp < row["until_utc"]:
                continue
            if row["state"] == "dispatching":
                await self.transition(conn, row["id"], stamp, "unknown", "NO_RECEIPT")
            else:
                await self.transition(conn, row["id"], stamp, "pending")
        await conn.execute(
            "UPDATE notification_deliveries SET state='expired',updated_at=? "
            "WHERE state IN ('pending','retry_wait','claimed') AND notification_id IN "
            "(SELECT n.id FROM notifications n JOIN reminders r "
            "ON r.id=n.reminder_id WHERE r.due_at<=?)",
            (stamp, stamp - WINDOW),
        )

    async def transition(self, conn, did, stamp, state, reason=None):
        await conn.execute(
            "UPDATE notification_deliveries SET state=?,updated_at=? WHERE id=?",
            (state, stamp, did),
        )
        await conn.execute(
            "UPDATE delivery_leases SET reason=? WHERE id=?", (reason, did)
        )
        return state

    async def wait(self, conn, did, stamp, delay, reason):
        await conn.execute(
            "UPDATE delivery_leases SET deadline=?,until_utc=?,delay=? WHERE id=?",
            (self.monotonic() + delay, stamp + delay, delay, did),
        )
        return await self.transition(conn, did, stamp, "retry_wait", reason)

    async def call(self, method, params, generation="local", valid=None):
        if method not in {"delivery.claim", "delivery.authorize", "delivery.report"}:
            raise ValueError("NOT_ALLOWED")
        self.service.check_writable()
        async with self.service.write() as (conn, stamp):
            if valid is not None and not valid():
                raise ValueError("REVOKED")
            await self.settle(conn, stamp)
            if method == "delivery.claim":
                return await self.claim(conn, stamp, generation)
            did, token = params.get("delivery_id"), params.get("lease_token")
            if not isinstance(did, str) or not isinstance(token, str):
                raise ValueError("INVALID_INPUT")
            if method == "delivery.report":
                prior = await self.prior(conn, params, generation)
                if prior:
                    return prior
            row = await first(
                conn,
                "SELECT l.*,d.state,n.resolution,n.id nid,r.due_at,r.message,r.id rid "
                "FROM delivery_leases l JOIN notification_deliveries d ON l.id=d.id "
                "JOIN notifications n ON d.notification_id=n.id "
                "JOIN reminders r ON n.reminder_id=r.id "
                "WHERE l.id=? AND l.token=? AND l.generation=? AND l.boot=?",
                (did, token, generation, self.boot),
            )
            if not row:
                raise ValueError("STALE_LEASE")
            if method == "delivery.authorize":
                return await self.authorize(conn, stamp, row)
            if row["state"] != "dispatching":
                raise ValueError("STALE_LEASE")
            return await self.report(conn, stamp, row, params)

    async def claim(self, conn, stamp, generation):
        row = await first(
            conn,
            "SELECT d.id,n.id nid,r.due_at FROM notification_deliveries d "
            "JOIN notifications n ON d.notification_id=n.id "
            "JOIN reminders r ON n.reminder_id=r.id WHERE d.state='pending' "
            "AND d.channel='desktop' AND n.resolution='unresolved' AND r.due_at<=? "
            "ORDER BY r.due_at,d.id LIMIT 1", (stamp,),
        )
        if not row:
            return None
        token = secrets.token_hex(32)
        await conn.execute(
            "INSERT INTO delivery_leases VALUES(?,?,?,?,?,?,0,0,NULL) "
            "ON CONFLICT(id) DO UPDATE SET token=excluded.token,boot=excluded.boot,"
            "generation=excluded.generation,deadline=excluded.deadline,"
            "until_utc=excluded.until_utc",
            (row["id"], token, generation, self.boot,
             self.monotonic() + LEASE, stamp + LEASE),
        )
        await self.transition(conn, row["id"], stamp, "claimed")
        return dict(delivery_id=row["id"], notification_id=row["nid"],
                    lease_token=token, lease_until=stamp + LEASE,
                    expires_at=row["due_at"] + WINDOW)

    async def quota(self, conn, tick):
        # 换进程时不能跨进程比较单调时间，保守等待一个窗口。
        if tick < self.started + RATE and await first(
            conn, "SELECT 1 FROM delivery_attempts WHERE boot<>? LIMIT 1", (self.boot,)
        ):
            return self.started + RATE - tick
        row = await first(
            conn,
            "SELECT tick FROM delivery_attempts WHERE boot=? AND tick>? "
            "ORDER BY tick DESC LIMIT 1 OFFSET 4", (self.boot, tick - RATE),
        )
        return row[0] + RATE - tick if row else 0

    async def authorize(self, conn, stamp, row):
        did = row["id"]
        if row["state"] == "dispatching":
            raise ValueError("ALREADY_AUTHORIZED")
        if row["state"] != "claimed" or stamp < row["due_at"]:
            raise ValueError("STALE_LEASE")
        tick = self.monotonic()
        delay = await self.quota(conn, tick)
        if delay:
            await self.wait(conn, did, stamp, delay, "RATE_LIMIT")
            return {"wait_ms": delay}
        await conn.execute(
            "INSERT INTO delivery_attempts(token,delivery_id,generation,boot,"
            "authorized_at,tick) VALUES(?,?,?,?,?,?)",
            (row["token"], did, row["generation"], self.boot, stamp, tick),
        )
        await conn.execute(
            "UPDATE delivery_leases SET attempts=attempts+1,deadline=?,"
            "until_utc=? WHERE id=?", (tick + LEASE, stamp + LEASE, did),
        )
        await self.transition(conn, did, stamp, "dispatching")
        result = dict(reminder_id=row["rid"], authorized_at=stamp,
                      report_until=stamp + LEASE, due_at=row["due_at"],
                      expires_at=row["due_at"] + WINDOW)
        if await first(
            conn, "SELECT 1 FROM kv WHERE key='reminder_preview' AND value_json='true'"
        ):
            line = re.sub(r"[\r\n]+", " ", row["message"])
            result["preview"] = line if len(line) <= 120 else line[:119] + "…"
        return result

    async def prior(self, conn, params, generation):
        report_id = params.get("report_id")
        if not isinstance(report_id, str) or not 1 <= len(report_id) <= 128:
            raise ValueError("INVALID_INPUT")
        prior = await first(
            conn,
            "SELECT * FROM delivery_attempts WHERE report_id=? OR "
            "(token=? AND report_id IS NOT NULL)",
            (report_id, params["lease_token"]),
        )
        if prior:
            keys = ("delivery_id", "report_id", "outcome", "error_code")
            if (prior["generation"] != generation
                    or prior["token"] != params["lease_token"]
                    or any(prior[key] != params.get(key) for key in keys)):
                raise ValueError("REPORT_CONFLICT")
            return prior["result"]

    async def report(self, conn, stamp, row, params):
        outcome, code = params.get("outcome"), params.get("error_code")
        if outcome not in OUTCOMES or code not in OUTCOMES[outcome]:
            raise ValueError("INVALID_OUTCOME")
        did = row["id"]
        result = outcome
        if outcome == "temporary":
            delay = 5000 if row["attempts"] == 1 else 30000
            if row["resolution"] != "unresolved":
                result = "suppressed"
            elif row["attempts"] >= 3:
                result = "failed"
            elif stamp + delay >= row["due_at"] + WINDOW:
                result = "expired"
            else:
                result = await self.wait(conn, did, stamp, delay, code)
        if result != "retry_wait":
            await self.transition(conn, did, stamp, result, code)
        await conn.execute(
            "UPDATE delivery_attempts SET report_id=?,outcome=?,error_code=?,"
            "result=? WHERE token=?",
            (params["report_id"], outcome, code, result, row["token"]),
        )
        return result
