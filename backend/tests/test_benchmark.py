from __future__ import annotations

import subprocess
from dataclasses import replace

import pytest

from kore_next.agent import ToolExecutor
from kore_next.benchmark import docker_command
from kore_next.benchmark_worker import collect_patch, prepare_featurebench, task_prompt
from kore_next.config import Settings


def benchmark_executor(tmp_path, *, benchmark=True):
    settings = replace(Settings(), workspace_dir=tmp_path, benchmark_container=benchmark)
    return ToolExecutor(settings, None, None, None, None, None)


def test_benchmark_tools_cannot_be_reactivated_by_catalog_or_checkpoint(tmp_path):
    executor = benchmark_executor(tmp_path)
    executor.activated_tools.update({"web_search", "http_request", "mcp__server__search", "computer_observe"})
    assert executor.activate_tools("web search HTTP MCP", "normal")["activated"] == []
    base, extra = executor.tool_definitions("normal")
    assert {item["function"]["name"] for item in base} == {"list_files", "read_file", "write_file", "shell"}
    assert extra == []


@pytest.mark.parametrize("tool", ["web_search", "http_request", "tool_catalog", "mcp__server__search"])
async def test_benchmark_rejects_hidden_tools_at_execution(tmp_path, tool):
    executor = benchmark_executor(tmp_path)
    with pytest.raises(PermissionError, match="disabled during benchmark"):
        await executor.execute("run", tool, {"query": "public solution"}, "call")


async def test_benchmark_can_inspect_local_repository(tmp_path):
    (tmp_path / "source.py").write_text("answer = 42\n", encoding="utf-8")
    executor = benchmark_executor(tmp_path)
    assert "source.py" in await executor.execute("run", "list_files", {"path": "."}, "list")
    assert "answer = 42" in await executor.execute("run", "read_file", {"path": "source.py"}, "read")


def test_benchmark_prompt_targets_local_code_without_hidden_solution(tmp_path):
    prompt = task_prompt("Fix the Symbol regression", tmp_path)
    assert str(tmp_path) in prompt and "Fix the Symbol regression" in prompt
    assert "git diff" in prompt and "Run relevant available tests" in prompt
    assert "Do not search the web" in prompt


async def test_empty_patch_is_not_reported_as_success(tmp_path, monkeypatch):
    import kore_next.benchmark_worker as worker

    class FakeApplication:
        def __init__(self, settings):
            pass

        async def start(self):
            pass

        async def close(self):
            pass

        async def conversation_create(self, params):
            return {"conversation": {"id": "test"}}

        async def conversation_send(self, params):
            return {"result": {"stop_reason": "completed"}}

    monkeypatch.setenv("KORENEXT_WORKSPACE_DIR", str(tmp_path))
    monkeypatch.setattr(worker, "Application", FakeApplication)
    monkeypatch.setattr(worker, "prepare", lambda *args: None)
    monkeypatch.setattr(worker, "collect_patch", lambda *args: "")
    result = await worker.run({"instance_id": "test", "problem_statement": "Fix a bug"}, "featurebench")
    assert result["success"] is False
    assert result["error"].startswith("empty_patch:")


def test_collect_patch_includes_tracked_and_new_files(tmp_path):
    subprocess.run(["git", "init", "-q"], cwd=tmp_path, check=True)
    (tmp_path / "old.txt").write_text("before\n", encoding="utf-8")
    subprocess.run(["git", "add", "old.txt"], cwd=tmp_path, check=True)
    subprocess.run(["git", "-c", "user.name=Test", "-c", "user.email=test@localhost",
                    "commit", "-qm", "base"], cwd=tmp_path, check=True)
    (tmp_path / "old.txt").write_text("after\n", encoding="utf-8")
    (tmp_path / "new.txt").write_text("new\n", encoding="utf-8")
    patch = collect_patch(tmp_path)
    assert "diff --git a/old.txt b/old.txt" in patch
    assert "diff --git a/new.txt b/new.txt" in patch


def test_featurebench_uses_official_task_image(monkeypatch):
    monkeypatch.setenv("KORENEXT_API_KEY", "secret")
    command = docker_command("featurebench", {"image_name": "official/task:1"}, "unused")
    assert "official/task:1" in command
    assert "unused" not in command
    assert "secret" not in command
    assert "KORENEXT_BENCHMARK_CONTAINER=true" in command


def test_featurebench_level_two_starts_from_clean_workspace(tmp_path):
    (tmp_path / "leaked.py").write_text("gold code", encoding="utf-8")
    prepare_featurebench({"level": 2}, tmp_path)
    assert not (tmp_path / "leaked.py").exists()
    assert (tmp_path / "README.md").read_text(encoding="utf-8") == "put all codes in this folder\n"
    assert collect_patch(tmp_path) == ""
