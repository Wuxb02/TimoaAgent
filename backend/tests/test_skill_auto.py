"""Live evidence -> unattended, budgeted RSI -> genuine runtime holdout -> human review."""
from __future__ import annotations

import asyncio

import pytest

from kore_next.agent import ModelClient, ModelReply
from kore_next.application import Application
from kore_next.config import Settings
from kore_next.skill_dataset import Automation, reconstruct
from kore_next.skill_rsi import CHECKS
from kore_next.util import dumps, now


async def history(app, name, prompt, value):
    parent = await app.rsi.snapshot(name)
    run = await app._new_run(None, prompt, "normal")
    ref = {"scope": "project", "name": name, "hash": parent["hash"], "version": parent["version"]}
    for i, (tool, args, output) in enumerate([
        ("skill_read", {"name": name}, "old"),
        ("read_file", {"path": "in"}, value),
        ("read_file", {"path": "missing"}, ""),
        ("write_file", {"path": "out", "content": "incorrect"}, "wrote"),
    ]):
        await app._event(run, "tool_call", tool_call={"name": tool, "id": str(i), "arguments": args})
        await app._event(run, "tool_result", tool_result={
            "tool_call_id": str(i), "tool_name": tool, "output": output, "success": i != 2,
            "error": "invalid path" if i == 2 else None, "skill_ref": ref if not i else None,
        })
    run.update(status="completed", completed_at=now())
    await app._save_run(run)
    return run["id"]


async def test_unattended_loop_with_verified_data(tmp_path, monkeypatch):
    host = Application(Settings(data_dir=tmp_path / "db", workspace_dir=tmp_path / "work",
                                user_skills_dir=tmp_path / "user", api_key="offline", provider="openai"))
    await host.start()
    proposals = []

    async def respond(self, messages, extra_tools, base_tools, **kwargs):
        def answer(text=None, call=None):
            return ModelReply(text, None, [call] if call else [], {"total_tokens": 15})

        def tool(name, **args):
            return answer(call={"name": name, "arguments": args, "id": name})

        if not base_tools:
            proposals.append(messages[-1]["content"])
            if len(proposals) > 1:
                return answer("{}")
            return answer(dumps({"hypothesis": "Normalize text", "find": "", "replace": "Use uppercase."}))
        last = messages[-1]
        if last["role"] == "user":
            if "formatter" in messages[0]["content"]:
                return tool("tool_catalog", query="skill_read")
            return tool("list_files")
        if last["name"] == "tool_catalog":
            return answer(call={"name": "skill_read", "arguments": {"name": "formatter"}, "id": "r"})
        if last["name"] in ("list_files", "skill_read"):
            return tool("read_file", path="in")
        if last["name"] == "read_file":
            correct = any("Use uppercase." in (m.get("content") or "") for m in messages)
            return tool("write_file", path="out", content=last["content"].upper() if correct else "incorrect")
        return answer("done")

    monkeypatch.setattr(ModelClient, "complete", respond)
    try:
        name = "formatter"
        await host.skill_install({"name": name, "description": "Normalize files", "instructions": "Read in and write out."})
        for i in range(11):
            rid = await history(host, name, f"Normalize batch {i:03}", f"value{i}")
        with pytest.raises(ValueError, match="oracle"):
            await reconstruct(host.db, rid, Automation(), None, False)
        await host.rsi.after_run(rid)
        assert not host.rsi.tasks
        summary = await host.rsi.monitor({"name": name})
        assert summary["last_trigger"]["state"] == "suggested"
        result = await host.methods()["skill_rsi.dataset"]({
            "name": name, "automation": {"enabled": True, "transform": "upper", "input_path": "in", "output_path": "out"},
        })
        assert result["ready"] and result["holdout"] == 8
        assert all(c["expected_files"]["out"] == c["files"]["in"].upper() for c in result["suite"]["cases"])
        while host.background_tasks:
            await asyncio.gather(*list(host.background_tasks))
        jobs = (await host.rsi.history({}))["experiments"]
        assert len(jobs) == 1
        job = await host.rsi.get(jobs[0]["id"])
        assert job["automatic"] and job["status"] == "awaiting_review", (job.get("error"), job.get("blocked"), job["rounds"])
        assert job["regression"]["wins"] == 1
        assert all(t["checkpoint"] for t in job["trials"])
        assert job["comparisons"][0]["statistics"]["tasks"] == 8
        assert job["attribution"]["effects"][0]["shapley"] == 1
        for c in result["suite"]["cases"]:
            if c["split"] != "dev":
                assert all(c["prompt"] not in p for p in proposals)
        await host.rsi.after_run(rid)
        assert len((await host.rsi.history({}))["experiments"]) == 1
        assert (await host.rsi.snapshot(name))["version"] == 1
        published = await host.rsi.review({"id": job["id"], "checks": dict.fromkeys(CHECKS, True), "approve": True,
                                           "winner_hash": job["winner_hash"]})
        assert published["skill"]["version"] == 2
    finally:
        await host.close()


async def test_verified_results_sensitive_inputs_and_incomplete_data(tmp_path):
    host = Application(Settings(data_dir=tmp_path / "db", workspace_dir=tmp_path / "work",
                                user_skills_dir=tmp_path / "user", api_key=""))
    await host.db.initialize()
    try:
        name = "formatter"
        await host.skill_install({"name": name, "description": "Normalize", "instructions": "Read the input."})
        rid = await history(host, name, "Normalize", "first")
        bad = await history(host, name, "Normalize", "sample@example.org")
        await history(host, name, "Normalize", "third")
        live = await host.rsi.monitor({"name": name})
        args = {"name": name, "version": live["version"], "hash": live["hash"]}
        with pytest.raises(ValueError, match="unsafe"):
            await host.rsi.dataset({**args, "run_id": bad, "confirmed": True})
        result = await host.rsi.dataset({**args, "run_id": rid, "correction": {"expected_files": {"out": "FIXED"}}})
        assert result["suite"]["cases"][0]["expected_files"] == {"out": "FIXED"}
        assert not result["ready"]
        await host.db.set_json("rsi_rule:" + name, {"enabled": True})
        await host.rsi.auto(name)
        assert (await host.rsi.monitor({"name": name}))["last_trigger"]["state"] == "needs_verified_cases"
        await host.db.set_json("rsi_daily", [10**11, 10**11])
        await host.rsi.auto(name)
        assert (await host.rsi.monitor({"name": name}))["last_trigger"]["state"] == "cooldown_or_busy"
        assert not host.rsi.tasks
    finally:
        await host.close()

