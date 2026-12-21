from __future__ import annotations

import asyncio
from copy import deepcopy

import httpx
import pytest

from kore_next.agent import ModelReply
from kore_next.application import Application, RpcFault
from kore_next.config import Settings
from kore_next.util import dumps, now


@pytest.fixture
async def app(tmp_path, monkeypatch):
    for name in (
        "KORENEXT_API_KEY",
        "KORENEXT_OPENAI_API_KEY",
        "KORENEXT_QWEN_API_KEY",
        "KORENEXT_DEEPSEEK_API_KEY",
        "KORENEXT_ANTHROPIC_API_KEY",
    ):
        monkeypatch.delenv(name, raising=False)
    settings = Settings(data_dir=tmp_path / "data", workspace_dir=tmp_path / "workspace", user_skills_dir=tmp_path / "user-skills", api_key="")
    application = Application(settings)
    await application.start()
    yield application
    await application.close()


def test_rpc_contract_contains_expected_methods(app):
    expected = {
        "approval.approve",
        "approval.deny",
        "approval.get",
        "approval.list",
        "artifact.get",
        "artifact.list",
        "automation.cancel",
        "automation.create",
        "automation.get",
        "automation.list",
        "automation.pause",
        "automation.resume",
        "computer.latest_observation",
        "computer.request_permission",
        "computer.status",
        "conversation.create",
        "conversation.delete",
        "conversation.get",
        "conversation.search",
        "conversation.list",
        "conversation.rename",
        "conversation.send",
        "extension.import.apply",
        "extension.import.preview",
        "extension.list",
        "mcp.add",
        "mcp.delete",
        "mcp.set_enabled",
        "memory.list",
        "memory.propose",
        "memory.revise",
        "memory.approve",
        "memory.quarantine",
        "memory.history",
        "wiki.list",
        "wiki.get",
        "wiki.propose",
        "wiki.approve",
        "wiki.quarantine",
        "wiki.history",
        "skill_candidate.review",
        "skill_candidate.quarantine",
        "skill.history",
        "skill.restore",
        "model_settings.get",
        "model_settings.test",
        "model_settings.update",
        "run.cancel",
        "run.get",
        "run.interrupt",
        "run.list",
        "run.recover",
        "skill.delete",
        "skill_rsi.start",
        "skill_rsi.history",
        "skill_rsi.dataset",
        "skill_rsi.monitor",
        "skill_rsi.cancel",
        "skill_rsi.review",
        "skill_rsi.rollback",
        "skill.install",
        "skill.set_enabled",
        "system.info",
        "system.restart",
        "task.get",
        "task.list",
        "task.plan_accept",
        "task.plan_reject",
        "task.spec_revise",
        "trace.get",
    }
    assert set(app.methods()) == expected


async def test_conversation_and_offline_run(app):
    conversation = (await app.conversation_create({}))["conversation"]
    response = await app.conversation_send({"conversation_id": conversation["id"], "content": "你好", "mode": "normal"})
    assert response["run"]["status"] == "completed"
    assert "模型尚未配置" in response["content"]
    detail = await app.conversation_get({"conversation_id": conversation["id"]})
    assert [message["role"] for message in detail["messages"]] == ["user", "assistant"]


async def test_first_message_sets_conversation_title_once(app):
    events = []

    async def capture(method, params):
        events.append((method, params))

    app.broadcast = capture
    conversation = (await app.conversation_create({}))["conversation"]
    cid = conversation["id"]
    assert conversation["title"] == "新对话"

    await app.conversation_send({"conversation_id": cid, "content": "  \n  帮我整理这个项目的运行方法和配置步骤  \n其他说明", "mode": "normal"})
    title = (await app.conversation_get({"conversation_id": cid}))["conversation"]["title"]
    assert title == "帮我整理这个项目的运行方法和配置步骤"
    assert ("conversation.updated", {"conversation_id": cid, "title": title}) in events

    await app.conversation_send({"conversation_id": cid, "content": "再补充测试命令", "mode": "normal"})
    assert (await app.conversation_get({"conversation_id": cid}))["conversation"]["title"] == title
    assert len([method for method, _ in events if method == "conversation.updated"]) == 1

    custom = (await app.conversation_create({"title": "我起的标题"}))["conversation"]
    await app.conversation_send({"conversation_id": custom["id"], "content": "不要覆盖标题", "mode": "normal"})
    assert (await app.conversation_get({"conversation_id": custom["id"]}))["conversation"]["title"] == "我起的标题"


async def test_session_search_finds_other_conversations_and_tracks_deletion(app):
    first = (await app.conversation_create({"title": "First"}))["conversation"]
    second = (await app.conversation_create({"title": "Second"}))["conversation"]
    await app._add_message(first["id"], {"role": "user", "content": "青色星球的季度报告"})
    await app._add_message(second["id"], {"role": "user", "content": "无关的消息"})
    result = await app.conversation_search({"query": "星球"})
    assert [(item["conversation_id"], item["title"]) for item in result["matches"]] == [(first["id"], "First")]
    assert len((await app.conversation_search({"query": "青色星球"}))["matches"]) == 1
    await app.conversation_delete({"conversation_id": first["id"]})
    assert (await app.conversation_search({"query": "星球"}))["matches"] == []


@pytest.mark.parametrize("provider", ["deepseek", "openai"])
async def test_model_requests_are_durable_and_tool_activation_survives_checkpoint(
    app, monkeypatch, provider
):
    async def config():
        return {"provider": provider}

    monkeypatch.setattr(app, "_active_model_config", config)

    conversation = (await app.conversation_create({}))["conversation"]
    await app._add_message(conversation["id"], {"role": "user", "content": "Find memory tools"})
    run = await app._new_run(conversation["id"], "Find memory tools", "normal")
    calls = []

    async def fake_complete(_self, messages, extra_tools, base_tools, **_kwargs):
        calls.append((deepcopy(messages), [*base_tools, *extra_tools]))
        if len(calls) == 1:
            return ModelReply(content="", reasoning="plan", tool_calls=[{
                "id": "find-tools", "name": "tool_catalog", "arguments": {"query": "memory"},
            }], usage={"input_tokens": 100, "output_tokens": 10, "total_tokens": 110})
        return ModelReply(content="Found tools", reasoning=None, tool_calls=[], usage={
            "input_tokens": 120, "output_tokens": 10, "total_tokens": 130,
        })

    async def no_post_run(*_args):
        return None

    monkeypatch.setattr("kore_next.application.ModelClient.complete", fake_complete)
    monkeypatch.setattr(app, "_post_run", no_post_run)
    await app._execute_run(run)
    checkpoint = await app.checkpoints.get(run["id"])
    reply = next(m for m in calls[1][0] if m.get("tool_calls"))
    if provider == "deepseek":
        assert reply.pop("reasoning_content") == "plan"
        history = await app.conversation_get({"conversation_id": conversation["id"]})
        app._restore_tool_reasoning(calls[1][0], history["messages"])
        assert reply["reasoning_content"] == "plan"
    else:
        assert "reasoning_content" not in reply
    assert "memory_read" in checkpoint["state"]["activated_tools"]
    assert "memory_read" in {tool["function"]["name"] for tool in calls[1][1]}
    trace = await app.trace_get({"run_id": run["id"], "include_model_requests": True})
    requests = [event for event in trace["events"] if event["type"] == "model_request"]
    assert len(requests) == 2
    assert requests[1]["request"]["messages"] == calls[1][0]


@pytest.mark.parametrize("provider", ["openai", "anthropic", "qwen", "deepseek"])
async def test_discover_models_without_working_default(app, monkeypatch, provider):
    async def get(self, url, *, headers, params):
        assert url == "https://example.invalid/v1/models"
        if provider == "anthropic":
            assert headers["x-api-key"] == "test-key"
        else:
            assert headers["Authorization"] == "Bearer test-key"
        page = {"data": [{"id": "b"}, {"id": "a"}, {"id": "b"}]}
        if provider == "anthropic":
            if params:
                assert params == {"after_id": "b"}
                page = {"data": [{"id": "c"}]}
            else:
                page.update(has_more=True, last_id="b")
        return httpx.Response(200, json=page, request=httpx.Request("GET", url))

    async def fail(*args):
        raise RuntimeError("unknown model")

    monkeypatch.setattr(httpx.AsyncClient, "get", get)
    monkeypatch.setattr("kore_next.application.ModelClient.complete", fail)
    result = await app.model_settings_test({
        "provider": provider, "model": "unknown", "api_key": "test-key",
        "base_url": "https://example.invalid/v1/",
    })
    assert not result["success"]
    assert result["models"] == (["a", "b", "c"] if provider == "anthropic" else ["a", "b"])


async def test_model_list_unavailable_keeps_completion_result(app, monkeypatch):
    async def get(*args, **kwargs):
        raise httpx.ReadTimeout("timeout")

    async def complete(*args):
        return None

    monkeypatch.setattr(httpx.AsyncClient, "get", get)
    monkeypatch.setattr("kore_next.application.ModelClient.complete", complete)
    result = await app.model_settings_test({
        "provider": "openai", "model": "custom", "api_key": "test-key",
        "base_url": "https://example.invalid/v1",
    })
    assert result["success"]
    assert result["models"] == []


async def test_model_test_never_sends_saved_key_to_custom_endpoint(app, monkeypatch):
    async def unexpected_complete(*_args, **_kwargs):
        pytest.fail("custom endpoint received saved key")
    monkeypatch.setattr("kore_next.application.ModelClient.complete", unexpected_complete)
    monkeypatch.setattr(app.secrets, "get", lambda provider: "saved-secret")
    blocked = await app.model_settings_test({
        "provider": "qwen", "model": "qwen-test", "base_url": "https://api.example.invalid/v1",
    })
    assert blocked["success"] is False
    assert "官方 HTTPS" in blocked["error"]
    blocked_http = await app.model_settings_test({
        "provider": "qwen", "model": "qwen-test", "base_url": "http://dashscope.aliyuncs.com/compatible-mode/v1",
    })
    assert blocked_http["success"] is False


async def test_skill_scopes_are_isolated_and_project_name_wins(app):
    user = (await app.skill_install({"name": "report", "scope": "user", "description": "User", "instructions": "User instructions"}))["skill"]
    project = (await app.skill_install({
        "name": "report", "scope": "project", "description": "Project", "instructions": "Project instructions",
    }))["skill"]
    assert user["location"].startswith(str(app.settings.user_skills_dir))
    assert project["location"].startswith(str(app.settings.data_dir))
    catalog = app._skill_catalog(await app._skills())
    assert "report (project): Project" in catalog
    assert "report (user)" not in catalog
    conversation = (await app.conversation_create({}))['conversation']
    run = await app._new_run(conversation['id'], "Read", "normal")
    result = await app.tool_call("skill_read", {"name": "report"}, run_id=run["id"], mode="normal")
    assert "Project instructions" in result["content"]


async def test_trace_reports_each_model_call_once_and_keeps_auxiliary_usage(app):
    conversation = (await app.conversation_create({}))["conversation"]
    run = await app._new_run(conversation["id"], "Inspect usage", "normal")
    await app._event(run, "assistant_message", step=1, message={"role": "assistant", "content": "one"}, usage={
        "input_tokens": 100, "output_tokens": 20, "total_tokens": 120,
        "cached_input_tokens": 60, "uncached_input_tokens": 40, "cache_read_input_tokens": 60,
    })
    await app._event(run, "assistant_message", step=2, message={"role": "assistant", "content": "two"}, usage={
        "input_tokens": 80, "output_tokens": 10, "total_tokens": 90,
    })
    await app._event(run, "agent_completed", usage={"input_tokens": 180, "output_tokens": 30, "total_tokens": 210})
    await app._event(run, "auxiliary_model_completed", role="memory_reflection", usage={
        "input_tokens": 30, "output_tokens": 5, "total_tokens": 35,
    })
    report = await app.trace_get({"run_id": run["id"]})
    assert report["trace"]["total_tokens"] == 210
    assert report["usage_summary"]["main_agent"]["model_calls"] == 2
    assert report["usage_summary"]["main_agent"]["cached_input_tokens"] is None
    assert report["usage_summary"]["memory_reflection"]["total_tokens"] == 35
    assert report["usage_summary"]["provider_total"]["total_tokens"] == 245


async def test_recovered_run_budget_includes_inherited_usage_without_double_counting_model_usage(app):
    conversation = (await app.conversation_create({}))["conversation"]
    run = await app._new_run(conversation["id"], "Resume", "normal")
    await app._event(run, "run_recovered", step=3, inherited_usage={
        "input_tokens": 500, "output_tokens": 100, "total_tokens": 600,
    }, inherited_model_calls=2)
    await app._event(run, "assistant_message", step=3, usage={
        "input_tokens": 50, "output_tokens": 20, "total_tokens": 70,
    })
    report = await app.trace_get({"run_id": run["id"]})
    assert report["usage_summary"]["main_agent"]["total_tokens"] == 70
    assert report["usage_summary"]["budget"]["run_budget_chargeable_tokens"] == 670
    assert report["usage_summary"]["budget"]["run_budget_model_calls"] == 3


async def test_artifact_list_filters_run_before_limit(app):
    target = {"id": "target", "run_id": "older-run", "conversation_id": "conversation", "title": "Wanted"}
    await app.db.execute("INSERT INTO artifacts VALUES(?,?,?)", (target["id"], dumps(target), "2020-01-01T00:00:00Z"))
    for index in range(3):
        item = {"id": f"other-{index}", "run_id": "newer-run", "title": "Other"}
        await app.db.execute("INSERT INTO artifacts VALUES(?,?,?)", (item["id"], dumps(item), now()))
    result = await app.artifact_list({"run_id": "older-run", "limit": 1})
    assert [item["id"] for item in result["artifacts"]] == ["target"]


async def test_data_is_created_only_under_new_namespace(app, tmp_path):
    await app.conversation_create({})
    assert app.settings.database.is_file()
    assert ".koreagent-next" not in str(tmp_path) or app.settings.data_dir == tmp_path / "data"
    assert not (tmp_path / ".vesta").exists()


async def test_automation_lifecycle(app):
    item = (await app.automation_create({"title": "Daily", "prompt": "Summarize", "kind": "interval", "interval_seconds": 3600}))["automation"]
    assert item["status"] == "active"
    assert (await app.automation_pause({"automation_id": item["id"]}))["automation"]["status"] == "paused"
    assert (await app.automation_resume({"automation_id": item["id"]}))["automation"]["status"] == "active"
    assert (await app.automation_cancel({"automation_id": item["id"]}))["automation"]["status"] == "cancelled"


async def test_automation_occurrence_is_atomic_and_unique(app):
    item = (await app.automation_create({
        "title": "Once", "prompt": "Run once", "kind": "once", "run_at": "2020-01-01T00:00:00Z",
    }))["automation"]
    first = await app._claim_automation_occurrence(item["id"])
    assert first is not None
    assert await app._claim_automation_occurrence(item["id"]) is None
    assert (await app.automation_get({"automation_id": item["id"]}))["automation"]["status"] == "completed"
    messages = await app.db.fetchall("SELECT * FROM messages WHERE conversation_id=?", (first["conversation_id"],))
    occurrences = await app.db.fetchall("SELECT * FROM automation_occurrences WHERE automation_id=?", (item["id"],))
    assert len(messages) == len(occurrences) == 1
    assert occurrences[0]["run_id"] == first["id"]
    with pytest.raises(RpcFault, match="Cannot change automation"):
        await app.automation_resume({"automation_id": item["id"]})


async def test_automation_transaction_rolls_back_before_run_creation(app, monkeypatch):
    item = (await app.automation_create({
        "title": "Repeat", "prompt": "Run", "kind": "interval", "interval_seconds": 60,
    }))["automation"]
    item["next_run_at"] = "2020-01-01T00:00:00Z"
    await app.db.execute(
        "UPDATE automations SET data_json=?,next_run_at=? WHERE id=?",
        (dumps(item), item["next_run_at"], item["id"]),
    )
    original = app._next_schedule
    monkeypatch.setattr(app, "_next_schedule", lambda *_: (_ for _ in ()).throw(RuntimeError("injected crash")))
    with pytest.raises(RuntimeError, match="injected crash"):
        await app._claim_automation_occurrence(item["id"])
    assert await app.db.fetchall("SELECT * FROM runs WHERE source_id=?", (item["id"],)) == []
    assert await app.db.fetchall("SELECT * FROM automation_occurrences WHERE automation_id=?", (item["id"],)) == []
    monkeypatch.setattr(app, "_next_schedule", original)
    assert await app._claim_automation_occurrence(item["id"]) is not None


async def test_automation_restart_resumes_claimed_run_without_duplicate_occurrence(app, monkeypatch):
    app.automation_task.cancel()
    await asyncio.gather(app.automation_task, return_exceptions=True)
    item = (await app.automation_create({
        "title": "Restart once", "prompt": "Resume after crash", "kind": "once",
        "run_at": "2020-01-01T00:00:00Z",
    }))["automation"]
    claimed = await app._claim_automation_occurrence(item["id"])
    assert claimed is not None

    restarted = Application(app.settings)
    await restarted.db.initialize()
    executed = []

    async def record_run(run):
        executed.append(run["id"])

    monkeypatch.setattr(restarted, "_execute_run", record_run)
    await restarted._restore_automation_runs()
    await asyncio.sleep(0)
    assert executed == [claimed["id"]]
    assert await restarted._claim_automation_occurrence(item["id"]) is None
    assert len(await restarted.db.fetchall(
        "SELECT * FROM automation_occurrences WHERE automation_id=?", (item["id"],)
    )) == 1


async def test_automation_restart_interrupts_started_run_without_replay(app, monkeypatch):
    app.automation_task.cancel()
    await asyncio.gather(app.automation_task, return_exceptions=True)
    item = (await app.automation_create({
        "title": "Started once", "prompt": "Do not replay", "kind": "once",
        "run_at": "2020-01-01T00:00:00Z",
    }))["automation"]
    claimed = await app._claim_automation_occurrence(item["id"])
    assert claimed is not None
    await app.db.execute("UPDATE runs SET status='running' WHERE id=?", (claimed["id"],))
    restarted = Application(app.settings)
    await restarted.db.initialize()
    executed = []

    async def record_run(run):
        executed.append(run["id"])

    monkeypatch.setattr(restarted, "_execute_run", record_run)
    await restarted._restore_automation_runs()
    assert executed == []
    row = await restarted.db.fetchone("SELECT status,stop_reason FROM runs WHERE id=?", (claimed["id"],))
    assert (row["status"], row["stop_reason"]) == ("interrupted", "host_restart")
    assert await restarted._claim_automation_occurrence(item["id"]) is None


async def test_approval_is_single_use(app):
    waiter = asyncio.create_task(app._request_approval("run", "call", {"command": "echo hi"}, "test"))
    approvals = []
    for _ in range(50):
        approvals = (await app.approval_list({"status": "pending"}))["approvals"]
        if approvals:
            break
        await asyncio.sleep(0.01)
    approval = approvals[0]
    await app.approval_approve({"approval_id": approval["id"]})
    assert await waiter is True
    with pytest.raises(RpcFault) as error:
        await app.approval_deny({"approval_id": approval["id"]})
    assert error.value.code == -32001


async def test_skill_and_mcp_management(app):
    skill = (
        await app.skill_install(
            {
                "name": "writer",
                "description": "Writes",
                "instructions": "Write clearly",
                "scope": "project",
            }
        )
    )["skill"]
    assert skill["enabled"] is True
    disabled = (await app.skill_set_enabled({"name": "writer", "scope": "project", "enabled": False}))["skill"]
    assert disabled["enabled"] is False
    mcp = await app.mcp_add({"name": "files", "command": "node", "args": ["server.js"], "env": {}, "enabled": True})
    assert mcp["restart_required"] is True
    overview = await app.extension_list({})
    assert overview["skills"][0]["name"] == "writer"
    assert overview["mcp"]["servers"][0]["name"] == "files"


async def test_reviewed_wiki_and_memory_are_the_only_new_context_entries(app):
    checks = {key: True for key in ("relevance", "source", "applicability", "sensitive_information", "prompt_injection")}
    wiki = (await app.wiki_propose({
        "title": "API convention", "summary": "Use JSON-RPC", "content": "Host operations use JSON-RPC.",
        "source_type": "manual", "source_ref": "maintainer note", "applicability": "Host API",
    }))["entry"]
    memory = (await app.memory_propose({
        "title": "Language", "summary": "Chinese replies", "content": "Reply in Chinese.",
        "source_ref": "user preference", "applicability": "user",
    }))["memory"]
    assert await app.wiki_service.index() == ""
    assert await app.memory_service.index() == ""
    conversation = (await app.conversation_create({}))["conversation"]
    run = await app._new_run(conversation["id"], "Review knowledge", "normal")
    with pytest.raises(ValueError, match="not active"):
        await app.tool_call("wiki_read", {"entry_id": wiki["id"]}, run_id=run["id"], mode="normal")
    await app.wiki_approve({"entry_id": wiki["id"], "checks": checks})
    await app.memory_approve({"memory_id": memory["id"], "checks": checks})
    assert "API convention" in await app.wiki_service.index()
    assert "Language" in await app.memory_service.index()
    await app.wiki_quarantine({"entry_id": wiki["id"], "reason": "Outdated"})
    await app.memory_quarantine({"memory_id": memory["id"], "reason": "Wrong preference"})
    assert await app.wiki_service.index() == ""
    assert await app.memory_service.index() == ""


async def test_run_injects_only_recalled_memory_cues(app, monkeypatch):
    checks = {key: True for key in ("relevance", "source", "applicability", "sensitive_information", "prompt_injection")}
    related = (await app.memory_propose({
        "title": "Python formatting", "summary": "Use Ruff", "content": "Full private formatting instructions",
        "source_ref": "test preference", "applicability": "user",
    }))["memory"]
    unrelated = (await app.memory_propose({
        "title": "Travel planning", "summary": "Visit the seaside", "content": "Full private travel details",
        "source_ref": "test preference", "applicability": "user",
    }))["memory"]
    await app.memory_approve({"memory_id": related["id"], "checks": checks})
    await app.memory_approve({"memory_id": unrelated["id"], "checks": checks})
    messages_seen = []

    async def fake_complete(_self, messages, extra_tools, base_tools, **_kwargs):
        messages_seen.extend(deepcopy(messages))
        return ModelReply(content="Done", reasoning=None, tool_calls=[], usage={})

    async def no_post_run(*_args):
        return None

    monkeypatch.setattr("kore_next.application.ModelClient.complete", fake_complete)
    monkeypatch.setattr(app, "_post_run", no_post_run)
    conversation = (await app.conversation_create({}))["conversation"]
    await app._add_message(conversation["id"], {"role": "user", "content": "Python formatting"})
    run = await app._new_run(conversation["id"], "Python formatting", "normal")
    await app._execute_run(run)
    context = "\n".join(str(message.get("content") or "") for message in messages_seen)
    assert related["id"] in context and unrelated["id"] not in context
    assert "Full private formatting instructions" not in context


async def test_skill_versions_can_restore(app):
    first = (await app.skill_install({
        "name": "writer", "scope": "project", "description": "Write", "instructions": "Draft then verify the output.",
    }))["skill"]
    second = (await app.skill_install({
        "name": "writer", "scope": "project", "description": "Write", "instructions": "Draft, revise, then verify.",
    }))["skill"]
    assert (first["version"], second["version"]) == (1, 2)
    assert [version["version"] for version in (await app.skill_history({"name": "writer", "scope": "project"}))["versions"]] == [2, 1]
    restored = (await app.skill_restore({"name": "writer", "scope": "project", "version": 1}))["skill"]
    assert restored["version"] == 3
    conversation = (await app.conversation_create({}))["conversation"]
    run = await app._new_run(conversation["id"], "Read skill", "normal")
    assert "Draft then verify" in (await app.tool_call("skill_read", {"name": "writer"}, run_id=run["id"], mode="normal"))["content"]


async def test_quarantining_promoted_skill_disables_it(app):
    item = (await app.skill_install({
        "name": "writer", "scope": "project", "description": "Write", "instructions": "Draft and verify.",
    }))["skill"]
    candidate = {"id": "candidate-1", "status": "promoted", "promoted_skill": "writer", "name": "writer"}
    await app.db.execute(
        "INSERT INTO skill_candidates(id,status,data_json,created_at,updated_at) VALUES(?,?,?,?,?)",
        (candidate["id"], "promoted", dumps(candidate), now(), now()),
    )
    skills = await app._skills()
    skills[0]["candidate_id"] = candidate["id"]
    await app.db.set_json("skills", skills)
    await app.skill_candidate_quarantine({"candidate_id": candidate["id"], "reason": "Faulty steps"})
    updated = next(skill for skill in await app._skills() if skill["name"] == item["name"])
    assert updated["enabled"] is False
    with pytest.raises(RpcFault, match="Quarantined Skill cannot be enabled"):
        await app.skill_set_enabled({"name": "writer", "scope": "project", "enabled": True})

@pytest.mark.parametrize(
    "provider,style",
    [("deepseek", "chat_completions"), ("openai", "responses"),
     ("anthropic", "anthropic_messages")],
)
async def test_stream_error_preserves_provider_detail(monkeypatch, provider, style):
    from kore_next.agent import ModelClient

    async def handler(request):
        return httpx.Response(400, stream=httpx.ByteStream(
            b'{"error":"missing reasoning_content"}'
        ))

    client = httpx.AsyncClient
    monkeypatch.setattr(
        httpx, "AsyncClient",
        lambda **kw: client(transport=httpx.MockTransport(handler), **kw),
    )
    model = ModelClient(Settings(), {
        "provider": provider, "api_style": style, "api_key": "test",
        "base_url": "https://example.invalid", "model": "test",
    })

    async def sink(delta):
        pytest.fail("错误响应不应产生增量")

    with pytest.raises(RuntimeError, match="HTTP 400.*missing reasoning_content"):
        await model.complete(
            [{"role": "user", "content": "test"}], base_tools=[], on_text_delta=sink
        )


async def test_empty_tool_output_remains_text(app, monkeypatch):
    conversation = (await app.conversation_create({}))["conversation"]
    cid = conversation["id"]
    await app._add_message(cid, {"role": "user", "content": "list"})
    run = await app._new_run(cid, "list", "normal")
    calls = []

    async def complete(self, messages, *args, **kwargs):
        calls.append(deepcopy(messages))
        if len(calls) == 1:
            return ModelReply("", None, [
                {"id": "ls", "name": "list_files", "arguments": {"path": "."}}
            ], {})
        return ModelReply("done", None, [], {})

    monkeypatch.setattr("kore_next.application.ModelClient.complete", complete)
    await app._execute_run(run)
    assert calls[1][-1]["role"] == "tool"
    assert calls[1][-1]["content"] == ""
