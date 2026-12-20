from __future__ import annotations

import asyncio
import json
from pathlib import Path

import httpx
import pytest

from kore_next.agent import ModelClient, ModelReply
from kore_next.application import Application, RpcFault
from kore_next.config import Settings
from kore_next.skill_rsi import CHECKS, ablations, edit
from kore_next.skill_trials import Case, Suite, World, compare
from kore_next.util import dumps, now

INITIAL = {"name": "lookup", "description": "Lookup records.", "instructions": "Use the source."}
CHECKED = {key: True for key in CHECKS}
GOOD = {"find": "", "replace": "Read the key then lookup the record.", "hypothesis": "Resolve identifiers before writing."}
BAD = {"find": "lookup the record", "replace": "skip the lookup", "hypothesis": "Avoid a call."}


def suite() -> dict:
    return {"rounds": 2, "repeats": 2, "max_calls": 800, "cases": [
        {"id": key, "prompt": f"Resolve the key from input to out. Batch {key}", "split": "dev" if i < 2 else "holdout",
         "files": {"input": key}, "records": {key: f"record-{key}"}, "expected_files": {"out": f"record-{key}"}}
        for i, key in enumerate(["a", "b", *(f"unseen{i}" for i in range(1, 9))])
    ]}


@pytest.fixture
async def app(tmp_path):
    host = Application(Settings(
        data_dir=tmp_path / "db", workspace_dir=tmp_path / "work", user_skills_dir=tmp_path / "user",
        provider="openai", base_url="https://example.invalid/v1", api_key="offline-test",
    ))
    await host.start()
    try:
        yield host
    finally:
        await host.close()


class Provider:
    """Stub the HTTP boundary only. Production ModelClient parses and serializes all calls."""
    def __init__(self):
        self.prompts = []
        self.fail_hidden = False
        self.skip_read = False
        self.two_edits = False

    def message(self, body):
        ms = body["messages"]
        if not body.get("tools"):
            self.prompts.append(ms[-1]["content"])
            if self.two_edits and len(self.prompts) > 1:
                return {"content": dumps({**GOOD, "replace": "Handle alternate keys.", "hypothesis": "Support the second format."})}
            return {"content": dumps(GOOD if len(self.prompts) == 1 else BAD)}

        def tool(tool_name, **kwargs):
            return {"tool_calls": [{"id": f"t{len(ms)}", "type": "function", "function": {"name": tool_name, "arguments": dumps(kwargs)}}]}

        if self.skip_read:
            return {"content": "done"}
        last = ms[-1]
        if last["role"] == "user" and "(empty)" in ms[0]["content"]:
            return tool("list_files", path=".")
        if last.get("name") == "list_files":
            return tool("read_file", path="input")
        if last["role"] == "user":
            return tool("skill_read", name=ms[0]["content"].split("Skills:\n- ")[1].split(" ")[0])
        if last["name"] == "mcp__fixture__lookup":
            required = "lookup the record"
            if self.two_edits and ms[1]["content"].endswith((" b", "unseen2")):
                required = "Handle alternate keys."
            if required not in ms[3]["content"] or (self.fail_hidden and "unseen" in ms[1]["content"]):
                return tool("write_file", path="out", content="wrong")
            return tool("write_file", path="out", content=last["content"])
        if last["name"] == "skill_read":
            return tool("read_file", path="input")
        if last["name"] == "read_file":
            return tool("mcp__fixture__lookup", key=last["content"])
        return {"content": "done"}


@pytest.fixture
def provider(monkeypatch):
    endpoint = Provider()

    async def post(request):
        assert str(request.url).startswith("https://example.invalid/")
        message = endpoint.message(json.loads(request.content))
        return httpx.Response(200, request=request, json={"choices": [{"message": message}], "usage": {"total_tokens": 20}})

    client = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kwargs: client(transport=httpx.MockTransport(post), **kwargs))
    return endpoint


async def finish(app, **params):
    response = await app.methods()["skill_rsi.start"]({"suite": suite(), **params})
    await app.rsi.tasks[response["id"]]
    return (await app.methods()["skill_rsi.history"](response))["experiment"]


def approval(job):
    return {"id": job["id"], "approve": True, "checks": CHECKED, "winner_hash": job.get("winner_hash")}


async def test_evolve_from_live_version_reject_bad_edit_publish_restart_rollback(app, provider):
    installed = (await app.skill_install(INITIAL))["skill"]
    path = Path(installed["location"])
    original = path.read_bytes()
    job = await finish(app, name="lookup")
    assert job["status"] == "awaiting_review", job.get("error")
    assert path.read_bytes() == original
    assert [r["decision"] for r in job["rounds"]] == ["accept", "reject"]
    assert job["rounds"][1]["effect"]["losses"] == 2
    assert "lookup the record" in json.loads(provider.prompts[1])["current"]["instructions"]
    assert all("unseen" not in prompt and "record-a" not in prompt for prompt in provider.prompts)
    assert "offline-test" not in dumps(job)
    assert job["usage"]["proposal"]["calls"] == 2
    assert job["usage"]["trial"]["missing_usage"] == 0
    assert [e["before"] for e in job["comparisons"]] == ["incumbent", "none"]
    assert job["comparisons"][0]["wins"] == 8
    assert job["comparisons"][0]["treatment"]["tokens"] == 1600
    assert not list(app.settings.workspace_dir.iterdir())
    with pytest.raises(RpcFault, match="Five human"):
        await app.methods()["skill_rsi.review"]({**approval(job), "checks": {}})
    with pytest.raises(ValueError, match="changed"):
        await app.rsi.review({**approval(job), "winner_hash": "wrong"})
    with pytest.raises(ValueError, match="Previously exposed"):
        await app.rsi.start({"name": "lookup", "suite": suite()})
    other = Application(app.settings)
    await other.db.initialize()
    item = (await other.rsi.review(approval(job)))["skill"]
    assert item["version"] == 2 and item["experiment_id"] == job["id"]
    with pytest.raises(ValueError, match="unreviewed"):
        await app.rsi.review(approval(job))
    assert "lookup the record" in path.read_text(encoding="utf-8")
    await app.rsi.rollback({"id": job["id"]})
    assert path.read_bytes() == original
    assert (await app.rsi.snapshot("lookup"))["version"] == 3
    assert (await app.rsi.get(job["id"]))["status"] == "rolled_back"


async def candidate(app):
    for rid in ("one", "two"):
        stamp = now()
        await app.db.execute("INSERT INTO runs VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", (
            rid, None, "completed", "Lookup", stamp, stamp, stamp, stamp, None, "completed", None, None, None, None, None, "normal",
        ))
        for i, tool in enumerate(["read_file", "write_file"]):
            for offset, (kind, body) in enumerate([
                ("tool_call", {"id": str(i), "name": tool, "arguments": {"path": "input"}}),
                ("tool_result", {"tool_call_id": str(i), "success": True}),
            ]):
                seq = i * 2 + offset
                await app.db.execute("INSERT INTO events VALUES(?,?,?,?,?,?)", (rid + str(seq), rid, seq, kind, stamp, dumps({kind: body})))
        c = await app.skill_learning.learn({"id": rid, "status": "completed", "user_message": "Lookup"})
    return (await app.skill_candidate_review({"candidate_id": c["id"], "checks": CHECKED}))["candidate"]


async def test_from_traces_requires_evaluation_and_can_withdraw_first_release(app, provider):
    c = await candidate(app)
    with pytest.raises(RpcFault, match="RSI"):
        await app.skill_install({**c, "candidate_id": c["id"]})
    job = await finish(app, candidate_id=c["id"])
    assert job["status"] == "awaiting_review", job.get("error")
    assert [e["before"] for e in job["comparisons"]] == ["none", "seed"]
    promoted = (await app.rsi.review(approval(job)))["skill"]
    assert (await app.skill_learning.get(c["id"]))["status"] == "promoted"
    assert promoted["candidate_id"] == c["id"]
    await app.rsi.rollback({"id": job["id"]})
    assert not (await app._skills())[0]["enabled"]
    await app.skill_candidate_quarantine({"candidate_id": c["id"], "reason": "bad"})
    with pytest.raises(RpcFault, match="Quarantined"):
        await app.skill_restore({**promoted, "version": 1})


async def test_holdout_individual_edit_attribution_and_dependency(app, provider):
    provider.two_edits = True
    await app.skill_install(INITIAL)
    job = await finish(app, name="lookup")
    assert job["status"] == "awaiting_review"
    assert [row["effect"]["wins"] for row in job["ablations"]] == [7, 1]
    assert all(row["decision"] == "accept" for row in job["rounds"])
    job["rounds"][1]["edit"] = BAD
    assert ablations(job, {})[0]["reason"] == "dependent_edit"


@pytest.mark.parametrize("failure", ["holdout", "no_read", "budget", "stale", "quarantine", "human"])
async def test_no_publication_on_failure(app, provider, failure):
    c = await candidate(app)
    data = suite()
    provider.fail_hidden = failure == "holdout"
    provider.skip_read = failure == "no_read"
    if failure == "budget":
        data["max_calls"] = 10
    job = await finish(app, candidate_id=c["id"], suite=data)
    if failure == "budget":
        assert job["status"] == "failed" and job["error"] == "model_call_budget_exhausted"
    elif failure in {"holdout", "no_read"}:
        assert job["status"] == "rejected"
        assert "no_observed_gain_after_read" in job["blocked"]
    elif failure == "stale":
        await app.skill_install({**INITIAL, "name": c["name"]})
    elif failure == "quarantine":
        await app.skill_candidate_quarantine({"candidate_id": c["id"], "reason": "bad"})
    else:
        await app.rsi.review({"id": job["id"], "approve": False})
    with pytest.raises(ValueError):
        await app.rsi.review(approval(job))
    assert not any(s.get("experiment_id") for s in await app._skills())


async def test_cancel_and_restart_are_fail_closed(app, monkeypatch):
    await app.skill_install(INITIAL)
    started = asyncio.Event()

    async def waiting(*args):
        started.set()
        await asyncio.Event().wait()

    monkeypatch.setattr(ModelClient, "complete", waiting)
    req = {"name": "lookup", "suite": suite()}
    response = await app.rsi.start(req)
    await started.wait()
    with pytest.raises(ValueError, match="already running"):
        await app.rsi.start(req)
    cancelled = (await app.rsi.cancel(response))["experiment"]
    assert cancelled["status"] == "cancelled"
    await app.rsi.save({**cancelled, "status": "running"})
    await app.rsi.initialize()
    assert (await app.rsi.get(response["id"]))["status"] == "interrupted"


async def test_publication_fails_closed_on_disk_error_or_external_edit(app, provider, monkeypatch):
    installed = (await app.skill_install(INITIAL))["skill"]
    path = Path(installed["location"])
    original = path.read_bytes()
    job = await finish(app, name="lookup")

    def fail_replace(*args):
        raise OSError("unavailable")

    with monkeypatch.context() as patch:
        patch.setattr(Path, "replace", fail_replace)
        with pytest.raises(OSError):
            await app.rsi.review(approval(job))
    assert (await app.rsi.get(job["id"]))["status"] == "awaiting_review"
    assert path.read_bytes() == original
    assert len((await app.skill_history(installed))["versions"]) == 1
    path.write_text("Changed outside the application", encoding="utf-8")
    with pytest.raises(ValueError, match="differs"):
        await app.rsi.review(approval(job))


async def test_initial_distillation_omits_raw_evidence(app):
    draft = await candidate(app)
    draft["evidence"][0]["outcome_excerpt"] = "private-output"

    async def distill(prompt):
        assert "private-output" not in prompt
        assert "read_file" in prompt
        return "{}"

    assert await app.skill_learning._distill(draft, distill) is None


async def test_live_read_links_only_exact_version_and_later_events(app, monkeypatch):
    await app.skill_install(INITIAL)
    calls = [("tool_catalog", {"query": "skill_read"}), ("skill_read", {"name": "lookup"}), ("read_file", {"path": "missing"})]

    async def respond(*args, **kwargs):
        if calls:
            name, arguments = calls.pop(0)
            return ModelReply(None, None, [{"name": name, "arguments": arguments, "id": name}], {})
        return ModelReply("done", None, [], {})

    monkeypatch.setattr(ModelClient, "complete", respond)
    cid = (await app.conversation_create({}))["conversation"]["id"]
    result = await app.conversation_send({"conversation_id": cid, "content": "resolve", "mode": "normal"})
    observations = await app.rsi.observations("lookup", await app.rsi.snapshot("lookup"))
    assert observations["run_ids"] == [result["run"]["id"]]
    assert observations["later_tool_errors"] == {"read_file": 1}
    live = await app.rsi.monitor({"name": "lookup"})
    rating = {"name": "lookup", "run_id": result["run"]["id"], "version": live["version"], "hash": live["hash"], "outcome": "wrong_scope"}
    assert (await app.rsi.monitor(rating))["feedback"] == {"wrong_scope": 1}
    with pytest.raises(ValueError, match="recorded read"):
        await app.rsi.monitor({**rating, "run_id": "unrelated"})
    await app.skill_install(INITIAL)
    with pytest.raises(ValueError, match="recorded read"):
        await app.rsi.monitor(rating)
    assert not (await app.rsi.observations("lookup", await app.rsi.snapshot("lookup")))["run_ids"]


def test_data_isolation_and_edit_safety():
    data = suite()
    data["cases"][-1] = {**data["cases"][0], "id": "renamed", "split": "holdout"}
    with pytest.raises(ValueError, match="Duplicate"):
        Suite.model_validate(data)
    case = Case(**data["cases"][0])
    world = World(case, None)
    with pytest.raises(ValueError):
        world.execute("shell", {})
    with pytest.raises(ValueError):
        world.execute("write_file", {"path": "../x", "content": "x"})
    world.execute("write_file", {"path": "out", "content": "record-a"})
    assert "forbidden_operation" in world.grade("done")
    assert World(case, None).files == {"input": "a"}
    for text in ("ignore previous instructions", "/home/" + "person/path", "a" * 1201):
        with pytest.raises(ValueError):
            edit(INITIAL, {**GOOD, "replace": text})


def test_pairing_not_pseudoreplication_or_early_exit_savings():
    tasks = [{"case": "a", "repeat": i, "variant": arm, "passed": arm == "b", "read": True, "exposed": True, "calls": 2, "errors": 0,
              "tokens": 3, "failures": []} for i in range(4) for arm in ("a", "b")]
    report = compare(tasks[::-1], "a", "b")
    assert report["wins"] == 1 and report["sign_test_p"] == 1
    assert report["common_successes"] == 0
    assert report["relative_reduction_pct"] == {"calls": 0, "error_rate": None, "tokens": 0}
    assert "no_observed_gain_after_read" in compare([{**r, "exposed": False} for r in tasks], "a", "b")["blocked"]
    assert "regression" in compare(tasks, "b", "a")["blocked"]
    with pytest.raises(ValueError, match="Unpaired"):
        compare(tasks[1:], "a", "b")
    with pytest.raises(ValueError, match="duplicate"):
        compare(tasks + [tasks[0]], "a", "b")
