"""仅供本机桌面主进程使用的通道，不加入普通 RPC 或广播。"""

import asyncio
import json
import os
import secrets
import sqlite3
from pathlib import Path

from fastapi import HTTPException, Request

from .agent import ModelClient
from .util import now, uid


class DesktopAPI:
    def __init__(self, application, directory: Path):
        self.app = application
        self.directory = directory
        self.token = secrets.token_hex(32)
        self.file = directory / f"{application.settings.port}.json"

    async def register(self):
        self.directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        info = self.directory.lstat()
        if self.directory.is_symlink() or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise PermissionError("桌面凭据目录必须为当前用户私有")
        host_id = await self.app.db.get_json("desktop_host_id")
        if not host_id:
            host_id = secrets.token_hex(16)
            await self.app.db.set_json("desktop_host_id", host_id)
        temp = self.file.with_suffix("." + secrets.token_hex(8))
        with os.fdopen(os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as stream:
            json.dump({"token": self.token, "host": host_id}, stream)
        temp.replace(self.file)

    async def endpoint(self, request: Request):
        if (
            not request.client
            or request.client.host != "127.0.0.1"
            or "origin" in request.headers
            or len(request.headers.getlist("authorization")) != 1
            or not secrets.compare_digest(request.headers.get("authorization", "").encode(), f"Bearer {self.token}".encode())
        ):
            raise HTTPException(403)
        try:
            data = await request.json()
            method = data["method"]
            params = data["params"]
            if not isinstance(params, dict) or not isinstance(method, str):
                raise TypeError
            result = await self.dispatch(method, params)
            return {"result": result}
        except ValueError as exc:
            code = str(exc)
            return {"error": code if code.isascii() and code.replace("_", "").isalpha() and code.isupper() else "INVALID_INPUT"}
        except (TypeError, KeyError, sqlite3.ProgrammingError):
            return {"error": "INVALID_INPUT"}
        except (sqlite3.Error, OSError):
            return {"error": "STORAGE_UNAVAILABLE"}

    async def dispatch(self, method, params):
        service = self.app.reminders
        if method == "event.template":
            row = await self.app.db.fetchone(
                "SELECT e.type FROM events e JOIN runs r ON r.id=e.run_id "
                "WHERE e.id=? AND e.type IN ('agent_completed','agent_failed') "
                "AND julianday(e.event_time)>=julianday('now','-1 minute') "
                "UNION ALL SELECT 'artifact' FROM artifacts a JOIN runs r "
                "ON r.id=json_extract(a.data_json,'$.run_id') WHERE a.id=? "
                "AND julianday(a.created_at)>=julianday('now','-1 minute')",
                (params["id"], params["id"]),
            )
            if not row:
                raise ValueError("NOT_ALLOWED")
            return row[0]
        if method.startswith("chat."):
            return await self.app.direct.dispatch(method, params)
        if method == "inbox.watch":
            if params.get("version") == service.version:
                try:
                    await asyncio.wait_for(service.changed.wait(), timeout=15)
                except TimeoutError:
                    pass
            return service.version
        if method == "task.continue":
            cid, stamp = uid(), now()
            async with self.app.db.connect() as conn:
                await conn.execute("BEGIN IMMEDIATE")
                result = await conn.execute(
                    "INSERT INTO conversations(id,title,created_at,updated_at) "
                    "SELECT ?,substr(json_extract(data_json,'$.title'),1,120),?,? FROM tasks "
                    "WHERE id=? AND json_extract(data_json,'$.status') IN ('active','blocked')",
                    (cid, stamp, stamp, params["id"]),
                )
                if result.rowcount != 1:
                    raise ValueError("NOT_ACTIVE")
                await conn.execute("INSERT INTO task_continuations VALUES(?,?)", (cid, params["id"]))
                await conn.commit()
            return cid
        if method == "memory.enabled":
            if "enabled" in params:
                if type(params["enabled"]) is not bool:
                    raise ValueError("INVALID_INPUT")
                await self.app.db.set_json("memory_enabled", params["enabled"])
            return await self.app.db.get_json("memory_enabled", True)
        if method in {"memory.archive", "memory.restore", "memory.delete"}:
            operation = getattr(self.app.memory_service, method.split(".")[1])
            await operation(params["id"])
            return True
        if method == "temporary.chat":
            messages = params["messages"]
            if not isinstance(messages, list) or not messages or len(messages) > 101:
                raise ValueError("INVALID_INPUT")
            for index, message in enumerate(messages):
                if (
                    not isinstance(message, dict)
                    or set(message) != {"role", "content"}
                    or message["role"] != ("assistant" if index % 2 else "user")
                    or not isinstance(message["content"], str)
                ):
                    raise ValueError("INVALID_INPUT")
            client = ModelClient(self.app.settings, await self.app._active_model_config())
            try:
                response = await client.complete(messages, [], [])
            except Exception as exc:
                raise ValueError("MODEL_ERROR") from exc
            return response.content
        if method == "permissions.list":
            rows = await self.app.db.fetchall(
                "SELECT id,tool_name,scope,scope_id,created_at FROM permission_rules WHERE effect='allow' ORDER BY created_at DESC"
            )
            return [dict(row) for row in rows]
        if method == "permissions.revoke":
            await self.app.db.execute("DELETE FROM permission_rules WHERE id=? AND effect='allow'", (params["id"],))
            return True
        return await service.call(method, params)
