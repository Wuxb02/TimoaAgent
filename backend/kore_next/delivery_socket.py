"""专用投递连接永不加入普通 RPC 广播。"""

import asyncio
import json
import os
import re
import secrets
import sqlite3
from pathlib import Path

from fastapi import WebSocket, WebSocketDisconnect


def private_pair(path, mounted=False):
    try:
        if not mounted:
            for part in (path.parent, path):
                info = part.lstat()
                if part.is_symlink() or info.st_uid != os.getuid() or info.st_mode & 0o077:
                    return None
        elif not os.statvfs(path).f_flag & os.ST_RDONLY:
            return None
        data = json.loads(path.read_text())
        if (re.fullmatch("[0-9a-f]{64}", data["token"])
                and re.fullmatch("[0-9a-f]{32}", data["host"])):
            return data
    except (OSError, ValueError, TypeError, KeyError):
        return None


class DeliverySocket:
    def __init__(self, app, file: Path, mounted=False):
        self.app = app
        self.delivery = app.reminders.delivery
        self.file = file
        self.mounted = mounted
        self.active = None
        self.host = None

    async def register(self):
        if self.file.resolve().is_relative_to(self.app.settings.workspace_dir.resolve()):
            self.delivery.reason = "UNSAFE_DIRECTORY"
            return
        if self.mounted:
            pair = private_pair(self.file, True)
            if not pair:
                return
            self.host = pair["host"]
        else:
            self.host = await self.app.db.get_json("desktop_host_id")
            pair = dict(host=self.host, token=secrets.token_hex(32))
            temp = self.file.with_suffix("." + secrets.token_hex(8))
            with os.fdopen(os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as stream:
                json.dump(pair, stream)
            temp.replace(self.file)
        self.delivery.channel = "offline"
        self.delivery.reason = None

    def current(self):
        pair = private_pair(self.file, self.mounted)
        if not pair or pair["host"] != self.host:
            self.delivery.channel = "unconfigured"
            self.delivery.reason = "INVALID_CREDENTIAL"
            return None
        return pair

    async def endpoint(self, ws: WebSocket):
        pair = self.current()
        if (
            not pair or not ws.client
            or (not self.mounted and ws.client.host != "127.0.0.1")
            or "origin" in ws.headers
            or len(ws.headers.getlist("authorization")) != 1
            or not secrets.compare_digest(
                ws.headers["authorization"].encode(), ("Bearer " + pair["token"]).encode()
            )
        ):
            await ws.close(code=1008)
            return
        await ws.accept()
        self.active = ws
        self.delivery.channel = "online"
        self.delivery.reason = None
        self.app.reminders.invalidate()
        # 凭据版本只在内存比较；数据库保存无密钥的会话代次。
        if getattr(self, "_pair", None) != pair:
            self._pair = pair
            self.delivery.generation = secrets.token_hex(16)
        generation = self.delivery.generation

        def valid():
            return self.active is ws and self.current() == pair

        try:
            while valid():
                try:
                    data = await asyncio.wait_for(ws.receive_json(), 15)
                except TimeoutError:
                    break
                if not valid() or not isinstance(data, dict):
                    break
                response = {"id": data.get("id"), "jsonrpc": "2.0"}
                try:
                    params = data["params"]
                    if not isinstance(params, dict):
                        raise TypeError
                    response["result"] = await self.delivery.call(
                        data["method"], params, generation, valid
                    )
                except (TypeError, KeyError):
                    response["error"] = "INVALID_INPUT"
                except ValueError as exc:
                    response["error"] = str(exc)
                except sqlite3.Error:
                    response["error"] = "STORAGE_UNAVAILABLE"
                if not valid():
                    break
                await ws.send_json(response)
            await ws.close(code=1008)
        except WebSocketDisconnect:
            pass
        except (ValueError, KeyError):
            await ws.close(code=1003)
        finally:
            if self.active is ws:
                self.active = None
                if self.current():
                    self.delivery.channel = "offline"
                self.app.reminders.invalidate()
