"""Pair on case/repeat, then resample independent tasks. No model is used for grading."""
from __future__ import annotations

import math
import random
from collections import Counter, defaultdict
from difflib import SequenceMatcher
from itertools import combinations
from statistics import fmean


def interval(values: list[float]) -> list[float]:
    rng = random.Random(3449)
    draws = sorted(fmean(rng.choices(values, k=len(values))) for _ in range(1000))
    return [draws[24], draws[974]]


def evidence(values: list[float]) -> dict:
    wins, losses = sum(v > 0 for v in values), sum(v < 0 for v in values)
    n = wins + losses
    p = min(1.0, 2 * sum(math.comb(n, i) for i in range(min(wins, losses) + 1)) / (2**n))
    return {"mean": fmean(values), "ci95": interval(values), "p": p, "wins": wins, "losses": losses}


def aligned(x: dict, y: dict) -> list[dict]:
    def sequence(row):
        return [(t["tool"], t["ok"]) for t in row.get("trace", [])]
    a, b = sequence(x), sequence(y)
    return [{"before_step_index": i, "after_step_index": k, "removed": a[i:j], "added": b[k:m]}
            for tag, i, j, k, m in SequenceMatcher(None, a, b, autojunk=False).get_opcodes() if tag != "equal"]


def statistics(pairs: list[dict]) -> dict:
    grouped = defaultdict(list)
    for pair in pairs:
        grouped[pair["case"]].append(pair)
    quality, calls, errors = [], [], []
    for group in grouped.values():
        # Do not give credit to successes without prior exposure. Retain all regressions.
        quality.append(fmean(p["delta"] if p["exposed"] or p["delta"] < 0 else 0 for p in group))
        if all(p["both_pass"] and p["exposed"] for p in group):
            calls.append(-fmean(p["calls_delta"] for p in group))
            errors.append(-fmean(p["errors_delta"] for p in group))
    return {"tasks": len(grouped), "min_repeats": min(map(len, grouped.values())), "exposed_quality": evidence(quality),
            "paired_quality": evidence([fmean(p["delta"] for p in g) for g in grouped.values()]),
            "cost_tasks": len(calls), "saved_calls": evidence(calls) if calls else None,
            "saved_errors": evidence(errors) if errors else None}


POLICY = {"min_tasks": 8, "min_repeats": 2, "alpha": 0.05, "max_token_ratio": 1.25, "max_call_ratio": 1.25}


def release_checks(report: dict) -> list[str]:
    stats = report["statistics"]
    reasons = []
    if stats["tasks"] < POLICY["min_tasks"] or stats["min_repeats"] < POLICY["min_repeats"]:
        reasons.append("insufficient_sample")
    quality = stats["exposed_quality"]
    if report["wins"]:
        if quality["p"] > POLICY["alpha"] or quality["ci95"][0] <= 0:
            reasons.append("uncertain_quality")
    else:
        # Bonferroni adjustment for the two alternative efficiency endpoints.
        if stats["cost_tasks"] < POLICY["min_tasks"] or not any(
            result and result["p"] <= POLICY["alpha"] / 2 and result["ci95"][0] > 0
            for result in (stats["saved_calls"], stats["saved_errors"])
        ):
            reasons.append("uncertain_cost")
    for a, b in [(report["control"], report["treatment"]), *report["by_family"].values()]:
        if a["tokens"] is None or b["tokens"] is None:
            reasons.append("missing_usage")
        elif b["tokens"] > a["tokens"] * POLICY["max_token_ratio"]:
            reasons.append("token_growth")
        if b["calls"] > a["calls"] * POLICY["max_call_ratio"]:
            reasons.append("call_growth")
        if b["passed"] < a["passed"]:
            reasons.append("family_regression")
    return list(dict.fromkeys(reasons))


def coalition_plan(job: dict, arms: dict, edit) -> list[dict]:
    """At most 32 subsets. Invalid anchored rewrites are explicit missing counterfactuals."""
    accepted = [r for r in job["rounds"] if r["decision"] == "accept"]
    plan = []
    for mask in range(1 << len(accepted)):
        subset = [r for i, r in enumerate(accepted) if mask & (1 << i)]
        entry = {"mask": mask, "edits": [r["index"] for r in subset]}
        version = job["seed"]
        try:
            for row in subset:
                version = edit(version, row["edit"])
        except ValueError:
            entry["reason"] = "dependent_edit"
        else:
            label = next((name for name, arm in arms.items() if version == arm), f"subset-{mask}")
            arms[label] = version
            entry["arm"] = label
        plan.append(entry)
    return plan


def attribution(plan: list[dict], rows: list[dict]) -> dict:
    if any("reason" in entry for entry in plan):
        return {"available": False, "reason": "dependent_edit"}
    ids = plan[-1]["edits"]
    n = len(ids)
    scores = defaultdict(dict)
    for r in rows:
        scores[r["variant"]][r["case"], r["repeat"]] = r
    by_mask = {e["mask"]: scores[e["arm"]] for e in plan}
    if not by_mask[0] or any(group.keys() != by_mask[0].keys() for group in by_mask.values()):
        raise ValueError("Incomplete attribution matrix")
    effects, interactions = [], []
    for metric in ("passed", "calls", "errors"):
        values = {m: fmean(r[metric] for r in group.values()) for m, group in by_mask.items()}
        for i, index in enumerate(ids):
            bit = 1 << i
            phi = sum((values[m | bit] - values[m]) / (n * math.comb(n - 1, m.bit_count()))
                      for m in values if not m & bit)
            effects.append({"edit": index, "metric": metric, "shapley": phi})
        for i, j in combinations(range(n), 2):
            a, b = 1 << i, 1 << j
            cross = fmean(values[m | a | b] - values[m | a] - values[m | b] + values[m] for m in values if not m & (a | b))
            interactions.append({"edits": [ids[i], ids[j]], "metric": metric, "interaction": cross})
    return {"available": True, "effects": effects, "interactions": interactions}


def diagnose(events: list[dict], label: str | None, status: str) -> list[dict]:
    """Route hypotheses by observable evidence. Never treat infrastructure failures as training labels."""
    findings = []

    def add(category, target, event=None):
        findings.append({"category": category, "target": target, "sequence": (event or {}).get("sequence"),
                         "tool": ((event or {}).get("tool_result") or {}).get("tool_name")})

    if label == "wrong_scope":
        add("wrong_scope", "retrieval")
    if label in ("wrong_result", "unnecessary_calls"):
        add(label, "instructions")
    if status in ("interrupted", "cancelled"):
        add(status, "runtime")
    for event in events:
        r = event.get("tool_result") or {}
        if event["type"] == "run_budget_exceeded":
            add("budget", "runtime", event)
        if event["type"] == "context_prepared" and event.get("context", {}).get("compacted") and status == "failed":
            add("context_compacted", "investigate", event)
        if event["type"] != "tool_result":
            continue
        output = str(r.get("output") or "")
        err = str(r.get("error") or "").lower()
        if output.startswith("Denied by user") or any(word in err for word in ("denied", "forbidden", "permission")):
            add("denied", "permissions", event)
        elif any(word in err for word in ("timeout", "unavailable", "uncertain", "network", "connection", "timed out")):
            add("transport", "infrastructure", event)
        elif "not active" in err:
            add("activation", "instructions", event)
        elif any(word in err for word in ("missing", "invalid", "parameter", "argument", "not found", "no such file", "cannot find")):
            add("invalid_input", "instructions", event)
        elif r.get("success") is False or (output.startswith("exit_code=") and not output.startswith("exit_code=0\n")):
            add("unclassified_error", "investigate", event)
    if status == "failed" and not findings:
        add("unclassified_failure", "investigate")
    return findings


def trigger(samples: list[dict]) -> dict:
    recent = [s for s in samples if s["status"] in ("failed", "completed")][:20]
    signals = [{d["category"] for d in s["diagnosis"] if d["target"] == "instructions"} for s in recent]
    reasons = []
    if len(signals) >= 3 and set.intersection(*signals[:3]):
        reasons.append("consecutive_errors")
    if len(signals) >= 10 and sum(bool(s) for s in signals) / len(signals) > 0.30:
        reasons.append("high_error_rate")
    if sum(s["label"] in {"wrong_result", "unnecessary_calls"} for s in recent) >= 2:
        reasons.append("negative_feedback")
    if any("schema_changed" in group for group in signals[:3]):
        reasons.append("schema_changed")
    if len(recent) >= 10:
        current = fmean(s.get("calls", 0) for s in recent[:5])
        previous = fmean(s.get("calls", 0) for s in recent[5:10])
        if previous and current >= previous * 1.5 and current >= previous + 2 and not any(
            d["target"] in {"infrastructure", "permissions"} for s in recent[:5] for d in s["diagnosis"]
        ):
            reasons.append("call_growth")
    return {"reasons": reasons, "window": len(recent), "categories": dict(Counter(c for group in signals for c in group))}

