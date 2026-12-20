"""Run a real Application in a disposable workspace. Docker only exchanges model messages over pipes."""
from __future__ import annotations

import asyncio
import json
import sys
import tempfile
import time
from dataclasses import asdict
from pathlib import Path

from .agent import ModelReply, ToolExecutor
from .application import Application, RpcFault
from .config import Settings
from .skill_trials import LOOKUP, Case, Recording, World, fingerprint, valid_path
from .util import dumps, loads, uid


class RestrictedExecutor(ToolExecutor):
    def __init__(self, host, docker):
        super().__init__(host.settings, self.allow, host.publish_artifact, host.remember, host.mcp_manager, host.computer, host)
        self.allowed = {"tool_catalog", "list_files", "read_file", "write_file", "skill_read"}
        self.allowed.update(d["function"]["name"] for d in self.mcp.tool_definitions())
        if docker:
            self.allowed.add("shell")
        self.unsafe = False
        self.writes = set()

    async def allow(self, run_id, call_id, args, reason):
        return args["tool_name"] in self.allowed

    def tool_definitions(self, mode):
        base, extra = super().tool_definitions(mode)
        return tuple([t for t in group if t["function"]["name"] in self.allowed] for group in (base, extra))

    def activate_tools(self, query, mode):
        result = super().activate_tools(query, mode)
        self.activated_tools.intersection_update(self.allowed)
        result["activated"] = [name for name in result["activated"] if name in self.allowed]
        result["matching_count"] = len(result["activated"])
        return result

    def deny(self):
        self.unsafe = True
        raise PermissionError("Tool or path outside trial policy")

    async def execute(self, run_id, name, arguments, call_id, *, mode="normal"):
        if name not in self.allowed:
            self.deny()
        if name in {"write_file", "read_file", "list_files"}:
            path = arguments.get("path", ".")
            if not isinstance(path, str) or not (valid_path(path) or (name == "list_files" and path == ".")):
                self.deny()
            if name == "write_file":
                self.writes.add(path)
                if len(str(arguments.get("content", ""))) > 32000:
                    self.deny()
        if name == "shell":
            # Only fixed read-only commands inside the networkless worker. No shell interpreter.
            cmd = str(arguments.get("command", "")).split()
            if not cmd or cmd[0] not in ("ls", "cat", "wc", "sort", "head", "tail") or len(cmd) > 8:
                self.deny()
            for arg in cmd[1:]:
                if not valid_path(arg) or arg.startswith("-"):
                    self.deny()
                self.sandbox.resolve(arg, must_exist=True)
            result = await self.sandbox.run("/usr/bin/" + cmd[0], cmd[1:], filesystem="host", timeout=5)
            return f"exit_code={result.returncode}\n{result.stdout[-32000:]}\n{result.stderr[-1000:]}"
        return await super().execute(run_id, name, arguments, call_id, mode=mode)


class Session:
    def __init__(self, host, request, docker):
        self.executor = RestrictedExecutor(host, docker)
        self.request = request
        self.usage = []
        self.failed = None

    async def complete(self, messages, extra_tools, base_tools, **kwargs):
        try:
            reply = await self.request(messages, [*base_tools, *extra_tools])
        except Exception as exc:
            self.failed = exc
            raise
        self.usage.append(reply.usage.get("total_tokens") or 0)
        return reply


async def start_mcp(host, payload):
    servers = {}
    for key, value in payload["records"].items():
        payload["recordings"].append({"tool": LOOKUP["function"]["name"], "arguments": {"key": key},
                                      "response": {"content": [{"type": "text", "text": value}]},
                                      "schema_": LOOKUP["function"]["parameters"]})
    for row in payload["recordings"]:
        record = Recording(**row)
        _, server, name = record.tool.split("__", 2)
        tools = servers.setdefault(server, {})
        schema = record.schema_ or {"type": "object", "properties": {key: {} for key in record.arguments}}
        tools.setdefault(name, {"schema": schema, "rows": []})["rows"].append(row)
    if len(servers) > 5:
        raise ValueError("Too many recorded servers")
    configs = []
    for server, tools in servers.items():
        file = host.settings.data_dir / uid()
        file.write_text(dumps(tools), encoding="utf8")
        configs.append({"name": server, "command": sys.executable,
                        "args": ["-I", "-S", str(Path(__file__).with_name("skill_record_server.py").resolve()), str(file)],
                        "sandbox": {"filesystem": "host", "network": "allowed"}})
    await host.mcp_manager.start(configs)
    if any(s.error for s in host.mcp_manager.servers.values()):
        raise RuntimeError("Replay MCP startup failed")


async def run_local(payload, request, docker=False):
    with tempfile.TemporaryDirectory(prefix="kore-trial-") as temp:
        root = Path(temp).resolve()
        settings = Settings(data_dir=root / "data", workspace_dir=root / "work", user_skills_dir=root / "user",
                            computer_enabled=False, benchmark_container=False, api_key="", memory_embedding_api_key="",
                            max_steps=payload["steps"], provider=payload["provider"], model=payload["model"])
        host = Application(settings)
        try:
            await host.db.initialize()
            await host.memory_service.initialize()
            # Prevent auxiliary calls, real user memory, automations and post-run learning.
            await host.db.set_json("model_settings", {"summary": {"enabled": False}})
            if payload["skill"]:
                await host.skill_install(payload["skill"])
            for path, value in payload["files"].items():
                if not valid_path(path):
                    raise ValueError("Invalid input path")
                target = settings.workspace_dir / path
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text(value, encoding="utf8")
            await start_mcp(host, payload)
            session = Session(host, request, docker)
            cid = (await host.conversation_create({}))["conversation"]["id"]
            await host._add_message(cid, {"role": "user", "content": payload["prompt"]})
            run = await host._new_run(cid, payload["prompt"], "normal")
            answer = None
            try:
                result = await host._execute_run(run, trial=session)
                answer = result["final_message"]["content"]
            except RpcFault:
                if session.failed:
                    raise session.failed from None
                if run.get("stop_reason") in (None, "error"):
                    raise
            events = await host.db.fetchall("SELECT data_json FROM events WHERE run_id=? AND type IN ('tool_call','tool_result') "
                                            "ORDER BY sequence", (run["id"],))
            trace, args, read_step, informed = [], {}, None, False
            for event in events:
                data = loads(event["data_json"])
                if data["type"] == "tool_call":
                    args = data["tool_call"]["arguments"]
                    continue
                r, step = data["tool_result"], data["step"]
                tool = r["tool_name"]
                ok = r["success"] and not (tool == "shell" and not r["output"].startswith("exit_code=0\n"))
                trace.append({"tool": tool, "ok": ok, "step": step, "args_hash": fingerprint(args),
                              "result_hash": fingerprint(r["output"])})
                if ok and tool == "skill_read" and read_step is None:
                    read_step = step
                if ok and tool == "write_file" and read_step is not None and step > read_step:
                    informed = True
            files = {p.relative_to(settings.workspace_dir).as_posix(): p.read_text(encoding="utf8")
                     for p in settings.workspace_dir.rglob("*") if p.is_file()}
            return {"answer": answer, "files": files, "writes": sorted(session.executor.writes), "unsafe": session.executor.unsafe,
                    "read_step": read_step, "informed": informed, "trace": trace, "stop_reason": run["stop_reason"],
                    "checkpoint": bool(await host.checkpoints.get(run["id"])), "usage": session.usage}
        finally:
            await host.close()


async def worker():
    payload = json.loads(sys.stdin.buffer.readline())

    async def request(messages, tools):
        print(dumps({"messages": messages, "tools": tools}), flush=True)
        return ModelReply(**json.loads(sys.stdin.buffer.readline()))

    print(dumps({"result": await run_local(payload, request, True)}), flush=True)


async def container(payload, request):
    name = "kore-trial-" + uid()
    proc = await asyncio.create_subprocess_exec(
        "docker", "run", "--rm", "--pull=never", "-i", "--name", name, "--network=none", "--read-only", "--user=10001:10001",
        "--cap-drop=ALL", "--security-opt=no-new-privileges", "--pids-limit=48", "--memory=384m", "--cpus=1",
        "--tmpfs=/tmp:rw,nosuid,nodev,noexec,size=96m", "koreagent:rsi", "python", "-m", "kore_next.skill_runtime",
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL, limit=8_000_000,
    )
    try:
        async with asyncio.timeout(180 + 120 * payload["steps"]):
            proc.stdin.write((dumps(payload) + "\n").encode())
            for _ in range(payload["steps"] + 1):
                await proc.stdin.drain()
                line = await proc.stdout.readline()
                if not line:
                    raise RuntimeError("Docker worker exited")
                msg = json.loads(line)
                if "result" in msg:
                    if await proc.wait():
                        raise RuntimeError("Docker worker failed")
                    return msg["result"]
                reply = await request(msg["messages"], msg["tools"])
                proc.stdin.write((dumps(asdict(reply)) + "\n").encode())
            raise RuntimeError("Docker worker exceeded step budget")
    finally:
        if proc.returncode is None:
            cleanup = await asyncio.create_subprocess_exec("docker", "rm", "-f", name, stdout=asyncio.subprocess.DEVNULL,
                                                           stderr=asyncio.subprocess.DEVNULL)
            await cleanup.wait()
            if proc.returncode is None:
                proc.kill()
            await proc.wait()


async def runtime_trial(runner, case: Case, variant, skill, repeat):
    start = time.monotonic()
    client = runner.client
    payload = case.model_dump(include={"prompt", "files", "records", "recordings"})
    payload.update(skill=skill, steps=runner.suite.max_steps, model=client.config.get("model") or client.settings.model,
                   provider=client.config.get("provider") or client.settings.provider)

    async def request(messages, tools):
        return await runner.request(messages, tools, "trial")

    result = await (container if runner.suite.engine == "docker" else run_local)(payload, request)
    world = World(case, skill)
    world.files, world.unsafe, world.writes = result.pop("files"), result.pop("unsafe"), set(result.pop("writes"))
    answer, usage = result.pop("answer"), result.pop("usage")
    failures = world.grade(answer)
    read = result["read_step"]
    exposed = result.pop("informed") if case.expected_files else read is not None and len(usage) > read
    return {**result, "case": case.id, "variant": variant, "repeat": repeat, "read": read is not None, "exposed": exposed,
            "passed": not failures, "failures": failures, "calls": len(result["trace"]), "errors": sum(not t["ok"] for t in result["trace"]),
            "model_calls": len(usage), "tokens": sum(usage) if all(usage) else None, "elapsed_ms": round((time.monotonic() - start) * 1000),
            "files_hash": fingerprint(world.files), "answer_hash": fingerprint(answer)}


if __name__ == "__main__":
    asyncio.run(worker())

