"""Reconstruct safe, bounded fixtures from recorded runs and independently verified outcomes."""
from __future__ import annotations

import json
import re
from collections import defaultdict

from .skill_trials import Case, Strict, fingerprint, safe_text
from .util import dumps, loads


class Automation(Strict):
    enabled: bool = False
    # Optional deterministic business oracle, explicitly configured for this Skill.
    transform: str = ""
    input_path: str = ""
    output_path: str = ""


TRANSFORMS = {"upper": str.upper, "lower": str.lower, "strip": str.strip, "sorted_lines": lambda s: "\n".join(sorted(s.splitlines()))}


def check_text(text):
    safe_text(text)
    if re.search(r"[\w.+-]+@[\w.-]+\.[a-z]{2,}|(?<!\d)1[3-9]\d{9}(?!\d)|(?i:password|authorization|api[_-]?key|cookie|access[_-]?token)", text):
        raise ValueError("Sensitive trace")


async def reconstruct(db, rid: str, rule: Automation, correction: dict | None, confirmed: bool) -> Case:
    run = await db.fetchone("SELECT * FROM runs WHERE id=?", (rid,))
    if (not run or run["source"] == "reminder" or run["mode"] != "normal"
            or run["status"] not in ("completed", "failed") or run["recovered_from_run_id"]):
        raise ValueError("Not a replayable Run")
    events = await db.fetchall("SELECT data_json FROM events WHERE run_id=? AND type IN "
                               "('model_request','tool_call','tool_result','agent_completed') ORDER BY sequence", (rid,))
    text, files, writes, final = run["user_message"], {}, {}, ""
    schemas, pending, recordings = {}, {}, {}
    for row in events:
        event = loads(row["data_json"])
        if event["type"] == "model_request":
            for tool in event.get("request", {}).get("tools", []):
                fn = tool["function"]
                schemas[fn["name"]] = fn.get("parameters", {})
        if event["type"] == "agent_completed":
            final = (event.get("message") or {}).get("content", "")
        if event["type"] == "tool_call":
            call = event["tool_call"]
            pending[call["id"]] = call
        if event["type"] != "tool_result":
            continue
        result = event["tool_result"]
        call = pending.pop(result["tool_call_id"])
        name, args = call["name"], call["arguments"]
        if name in {"tool_catalog", "skill_read", "list_files"}:
            continue
        if name not in {"read_file", "write_file"} and not name.startswith("mcp__"):
            raise ValueError("Unrecorded side effect or unsupported tool")
        if not result.get("success") or result.get("output") == "Denied by user":
            continue
        out = result["output"]
        if name == "read_file":
            path = args["path"]
            if path not in writes and files.setdefault(path, out) != out:
                raise ValueError("Input changed during trace")
        elif name == "write_file":
            writes[args["path"]] = args["content"]
        else:
            key = fingerprint([name, args])
            record = {"tool": name, "arguments": args, "response": json.loads(out), "schema_": schemas.get(name, {})}
            if recordings.setdefault(key, record) != record:
                raise ValueError("Non-deterministic recording")
    if pending:
        raise ValueError("Incomplete tool round")
    if correction:
        if not set(correction) <= {"expected_files", "expected_answer"}:
            raise ValueError("Only expected results may be supplied")
        oracle = correction
    elif confirmed and run["status"] == "completed":
        oracle = {"expected_files": writes} if writes else {"expected_answer": final}
    elif rule.transform in TRANSFORMS and rule.input_path in files:
        oracle = {"expected_files": {rule.output_path: TRANSFORMS[rule.transform](files[rule.input_path])}}
    else:
        raise ValueError("Independent oracle required")
    case = Case(id="run-" + fingerprint(rid)[:16], prompt=text, split="dev", files=files,
                recordings=list(recordings.values()), family="mcp" if recordings else "files", **oracle)
    check_text(dumps(case.model_dump()))
    return case


async def assemble(db, name, samples, rule):
    """Assign previously unseen verified tasks before exposing development diagnostics."""
    rejected, buckets, used = defaultdict(int), defaultdict(list), set()
    source_ids = set()
    for row in await db.fetchall("SELECT data_json FROM skill_candidates"):
        candidate = loads(row["data_json"])
        source_ids.update(candidate.get("example_run_ids", []))
        source_ids.add(candidate.get("first_run_id"))
    for row in await db.fetchall("SELECT data_json FROM skill_experiments WHERE name=?", (name,)):
        job = loads(row["data_json"])
        source_ids.update(job.get("observations", {}).get("run_ids", []))
    for sample in samples:
        rid = sample["run_id"]
        if any(d["category"] == "schema_changed" for d in sample["diagnosis"]):
            rejected["stale_recording"] += 1
            continue
        approval = await db.get_json(f"rsi_gold:{name}:{rid}", {})
        try:
            case = await reconstruct(db, rid, rule, approval.get("correction"), approval.get("confirmed", False))
            if approval and approval["hash"] != fingerprint(case.model_dump()):
                raise ValueError("Trace changed after verification")
        except (KeyError, ValueError, TypeError, AttributeError):
            rejected["needs_verification_or_unsupported"] += 1
            continue
        prior = await db.fetchone("SELECT split FROM skill_cases WHERE fingerprint=?", (case.key,))
        if case.key in used or (prior and prior["split"] == "holdout"):
            rejected["duplicate_or_consumed"] += 1
            continue
        used.add(case.key)
        pool = "dev" if prior or rid in source_ids else "fresh"
        buckets[pool].append((rid, case))
    fresh = sorted(buckets["fresh"], key=lambda entry: entry[1].key)
    # Reserve two learning and one regression cases even for a small initial corpus.
    n = min(12, len(fresh), max(0, len(used) - 3))
    learning = (buckets["dev"] + fresh[n:])[:8]
    reserved = fresh[:n]
    cases = [dict(c.model_dump(), split="holdout") for _, c in reserved]
    cases += [dict(c.model_dump(), split="dev" if i < 2 or i > 3 else "regression") for i, (_, c) in enumerate(learning)]
    return {"suite": {"engine": "runtime", "rounds": 2, "repeats": 2, "max_steps": 10, "max_calls": 1600, "cases": cases},
            "holdout": n, "ready": n >= 8 and len(learning) >= 3, "skipped": dict(rejected),
            "withheld": [rid for rid, _ in reserved] + [rid for rid, _ in learning[2:4]]}

