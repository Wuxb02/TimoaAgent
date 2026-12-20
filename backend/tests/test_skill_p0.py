from __future__ import annotations

import json
import os
from types import SimpleNamespace

import pytest

from kore_next.agent import ModelReply
from kore_next.skill_analysis import attribution, diagnose, release_checks, trigger
from kore_next.skill_rsi import decision
from kore_next.skill_trials import Case, Suite, TrialRunner, compare

DOCKER = pytest.mark.skipif(os.getenv("KORE_TEST_RSI_DOCKER") != "1", reason="opt-in container integration")


@pytest.mark.parametrize("engine", ["runtime", pytest.param("docker", marks=DOCKER)])
async def test_real_runtime_catalog_mcp_checkpoint_and_files(engine):
    cases = [Case(id=str(i), split="dev" if i < 2 else "holdout", prompt=f"Resolve {i}", files={"input": str(i)},
                  expected_files={"output": "verified"}, recordings=[
                      {"tool": "mcp__ledger__get", "arguments": {"id": str(i)}, "response": {"content": [{"type": "text", "text": "verified"}]}}
                  ]) for i in range(5)]
    suite = Suite(engine=engine, cases=cases, max_steps=10)
    calls = [("tool_catalog", {"query": "skill_read mcp__ledger__get"}),
             ("skill_read", {"name": "lookup"}), ("read_file", {"path": "input"}),
             ("mcp__ledger__get", {"id": "0"}), ("write_file", {"path": "output", "content": "verified"})]
    if engine == "docker":
        calls.append(("shell", {"command": "cat output"}))
    seen = []

    async def complete(messages, extra, base):
        names = {d["function"]["name"] for d in base}
        assert "web_search" not in names
        if not seen:
            assert "verified" not in json.dumps(messages)
            assert "skill_read" not in names
        if seen and seen[-1] == "mcp__ledger__get":
            assert json.loads(messages[-1]["content"])["content"][0]["text"] == "verified"
        if seen and seen[-1] == "shell":
            assert "exit_code=0\nverified" in messages[-1]["content"]
        if not calls:
            return ModelReply("finished", None, [], {"total_tokens": 12})
        name, args = calls.pop(0)
        assert name in names
        seen.append(name)
        return ModelReply(None, None, [{"id": name, "name": name, "arguments": args}], {"total_tokens": 12})

    client = SimpleNamespace(config={"provider": "openai", "model": "offline"}, complete=complete)
    usage = {"trial": {"calls": 0, "missing_usage": 0, "reported_tokens": 0}}
    runner = TrialRunner(client, suite, usage)
    skill = {"name": "lookup", "description": "Lookup", "instructions": "Look up records."}
    row = await runner.trial(cases[0], "winner", skill, 0)
    assert row["passed"] and row["exposed"] and row["checkpoint"] and not row["errors"], row
    assert row["tokens"] == 12 * (1 + len(seen))
    assert not calls


def test_diagnosis_routes_and_consecutive_signal():
    def findings(error):
        return diagnose([{"type": "tool_result", "sequence": 4, "tool_result": {"tool_name": "lookup", "success": False, "error": error}}],
                        None, "failed")
    for error in ("timeout", "permission denied", "server unavailable"):
        samples = [{"status": "failed", "label": None, "diagnosis": findings(error)}] * 20
        assert not trigger(samples)["reasons"]
    assert trigger([{"status": "failed", "label": None, "diagnosis": findings("invalid argument")}] * 3)["reasons"]
    assert diagnose([], "wrong_scope", "completed")[0]["target"] == "retrieval"


def test_release_and_attribution():
    def rows(n, repeats, metric):
        return [{"case": str(i), "variant": v, "repeat": j, "passed": metric(i, v), "calls": 3, "errors": 0, "tokens": 30,
                 "read": True, "exposed": True, "failures": [], "trace": []}
                for i in range(n) for j in range(repeats) for v in ["a", "b"]]
    small = rows(3, 1, lambda i, v: i == 0 or (i == 1 and v == "b"))
    for row in small:
        if row["variant"] == "b":
            row.update(tokens=90, calls=5)
    assert {"insufficient_sample", "uncertain_quality", "token_growth", "call_growth"} <= set(decision([compare(small, "a", "b")]))
    larger = rows(8, 2, lambda i, v: v == "b")
    assert not release_checks(compare(larger, "a", "b"))
    larger[0]["tokens"] = None
    assert "missing_usage" in release_checks(compare(larger, "a", "b"))
    plan = [{"mask": i, "edits": [1, 2], "arm": str(i)} for i in range(4)]
    game = [{**small[0], "variant": str(i), "passed": i == 3} for i in range(4)]
    results = attribution(plan, game)
    assert [r["shapley"] for r in results["effects"] if r["metric"] == "passed"] == [0.5, 0.5]
    assert results["interactions"][0]["interaction"] == 1

