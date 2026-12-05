"""Проверки контракта Antigravity без запуска рантайма."""

import ast
import importlib
import io
import json
import os
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

import pytest

SCRIPT = Path(__file__).with_name("antigravity_hooks.py")


@pytest.fixture(autouse=True)
def _isolate_metrics(monkeypatch, tmp_path):
    monkeypatch.setenv("HARNESS_METRICS_FILE", str(tmp_path / "no-metrics.jsonl"))


@pytest.fixture
def hook(monkeypatch):
    monkeypatch.syspath_prepend(str(SCRIPT.resolve().parents[2]))
    return importlib.import_module("harness.hooks.antigravity_hooks")


def test_imports_only_stdlib_and_lesson_index():
    nodes = list(ast.walk(ast.parse(SCRIPT.read_text(encoding="utf-8"))))
    imports = {alias.name.partition(".")[0] for node in nodes if isinstance(node, ast.Import) for alias in node.names}
    assert imports <= sys.stdlib_module_names
    from_modules = {node.module.partition(".")[0] for node in nodes if isinstance(node, ast.ImportFrom) and node.module}
    assert not ({"subprocess", "agy", "metrics_quota"} & (imports | from_modules))
    local = [
        (node.module, node.level, [alias.name for alias in node.names])
        for node in nodes
        if isinstance(node, ast.ImportFrom)
        and (node.level or (node.module or "").partition(".")[0] not in sys.stdlib_module_names)
    ]
    assert local == [
        ("harness.lessons", 0, ["lesson_index"]),
        ("harness.metrics_health", 0, ["session_digest"]),
    ]
    assert not any(
        isinstance(node, ast.ImportFrom)
        and (node.module == "harness.metrics_quota" or any(a.name == "metrics_quota" for a in node.names))
        for node in nodes
    )


@pytest.mark.parametrize(("session", "suffix"), [("thread-42", " Сессия: thread-42."), ("../other", ""), (None, "")])
def test_session_start_injects_card_and_lesson_index(hook, tmp_path, monkeypatch, session, suffix):
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path))
    monkeypatch.setenv("HOME", str(tmp_path))
    state = tmp_path if os.name == "nt" else tmp_path / ".local" / "state"
    root = state / "harness" / "lessons"
    project = root / "projects" / "project"
    project.mkdir(parents=True)
    (root / "LESSONS.md").write_text("Общий урок\n" + "я" * 10000, encoding="utf-8")
    (project / "LESSONS.md").write_text("Урок проекта", encoding="utf-8")
    cwd = tmp_path / "checkout"
    cwd.mkdir()

    def git(argv, **kwargs):
        assert argv == ["git", "rev-parse", "--path-format=absolute", "--git-common-dir"]
        assert kwargs["cwd"] == str(cwd)
        return subprocess.CompletedProcess(argv, 0, stdout=str(tmp_path / "project" / ".git") + "\n")

    monkeypatch.setattr(subprocess, "run", git)
    response = hook.handle({"hookEventName": "SessionStart", "conversationId": session, "cwd": str(cwd)})

    context = response["injectSteps"][0]["systemMessage"]["systemMessage"]
    card = "Оснастка harness активна. Правила: ~/.gemini/GEMINI.md и ~/.harness/POLICY.md."
    assert context.splitlines()[0] == card + suffix
    assert "Общий урок" in context and "Урок проекта" in context
    assert "LESSONS.md" in context and "Индекс сокращён" in context
    assert len(context) <= 9000


def test_session_card_respects_limit_with_oversized_id(hook):
    response = hook.handle({"hookEventName": "SessionStart", "conversationId": "a" * 10000})
    assert len(response["injectSteps"][0]["systemMessage"]["systemMessage"]) <= 9000


def _write_metrics(path, count, duration_min=10, sessions=("w1", "r1")):
    now = datetime.now(timezone.utc)
    lines = []
    for idx in range(count):
        finished = now - timedelta(hours=1, minutes=idx)
        started = finished - timedelta(minutes=duration_min)
        common = {"project": "app", "ticket": f"t-{idx}"}
        lines.append(json.dumps({**common, "event": "start", "ts": started.isoformat(), "lane": "simple"}))
        lines.append(json.dumps({**common, "event": "finish", "ts": finished.isoformat(), "sessions": list(sessions)}))
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")


def test_session_start_adds_digest_before_lessons(hook, tmp_path, monkeypatch):
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path))
    monkeypatch.setenv("HOME", str(tmp_path))
    metrics = tmp_path / "tickets.jsonl"
    _write_metrics(metrics, 5)
    monkeypatch.setenv("HARNESS_METRICS_FILE", str(metrics))
    state = tmp_path if os.name == "nt" else tmp_path / ".local" / "state"
    root = state / "harness" / "lessons"
    root.mkdir(parents=True)
    (root / "LESSONS.md").write_text("Урок\n" + "я" * 10000, encoding="utf-8")

    response = hook.handle({"hookEventName": "SessionStart", "conversationId": "thread-42", "cwd": str(tmp_path)})
    context = response["injectSteps"][0]["systemMessage"]["systemMessage"]
    lines = context.splitlines()
    assert lines[0] == f"{hook.CARD} Сессия: thread-42."
    assert lines[1] == "Здоровье (7д): R1 100%, ≥45м 0%, simple 100% (n=5)"
    assert lines[2] == ""
    assert lines[3].startswith("Общие уроки:")
    assert len(context) <= 9000


def test_session_start_skips_digest_below_five_tickets(hook, tmp_path, monkeypatch):
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path))
    monkeypatch.setenv("HOME", str(tmp_path))
    metrics = tmp_path / "tickets.jsonl"
    _write_metrics(metrics, 4)
    monkeypatch.setenv("HARNESS_METRICS_FILE", str(metrics))

    response = hook.handle({"hookEventName": "SessionStart", "conversationId": "thread-42"})
    context = response["injectSteps"][0]["systemMessage"]["systemMessage"]
    assert "Здоровье (7д):" not in context


@pytest.mark.parametrize(
    ("duration_min", "sessions"),
    [
        (50, ("w1", "r1")),
        (10, ("w1", "r1", "w2", "r2")),
    ],
)
def test_session_start_digest_shows_red_flag(hook, tmp_path, monkeypatch, duration_min, sessions):
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path))
    monkeypatch.setenv("HOME", str(tmp_path))
    metrics = tmp_path / "tickets.jsonl"
    _write_metrics(metrics, 5, duration_min=duration_min, sessions=sessions)
    monkeypatch.setenv("HARNESS_METRICS_FILE", str(metrics))

    response = hook.handle({"hookEventName": "SessionStart", "conversationId": "thread-42"})
    context = response["injectSteps"][0]["systemMessage"]["systemMessage"]
    assert "⚠ проверь metrics.py health" in context


def test_session_start_oversized_digest_and_errors_are_safe(hook, tmp_path, monkeypatch):
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path))
    monkeypatch.setenv("HOME", str(tmp_path))
    metrics = tmp_path / "tickets.jsonl"
    _write_metrics(metrics, 5)
    monkeypatch.setenv("HARNESS_METRICS_FILE", str(metrics))

    monkeypatch.setattr(hook, "CONTEXT_LIMIT", len(hook.CARD) + 30)
    response = hook.handle({"hookEventName": "SessionStart", "conversationId": "thread-42"})
    context = response["injectSteps"][0]["systemMessage"]["systemMessage"]
    assert len(context) <= hook.CONTEXT_LIMIT
    assert "Здоровье (7д):" not in context

    monkeypatch.undo()
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path))
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("HARNESS_METRICS_FILE", str(metrics))
    real_open = Path.open

    def broken_open(self, *args, **kwargs):
        if self == metrics:
            raise ValueError("bad")
        return real_open(self, *args, **kwargs)

    monkeypatch.setattr(Path, "open", broken_open)
    safe = hook.handle({"hookEventName": "SessionStart", "conversationId": "thread-42"})
    assert safe["injectSteps"][0]["systemMessage"]["systemMessage"].startswith(f"{hook.CARD} Сессия: thread-42.")


def pre_tool(command, tool="run_command"):
    return {"hookEventName": "PreToolUse", "toolCall": {"name": tool, "args": {"CommandLine": command}}}


@pytest.mark.parametrize(
    "command",
    [
        "taskkill /IM notepad.exe",
        "Stop-Process -Name notepad",
        "stop-process -ProcessName:notepad",
        "pkill notepad",
        "killall notepad",
    ],
)
def test_pre_tool_denies_owner_rules(hook, command):
    result = hook.handle(pre_tool(command))
    assert result["decision"] == "deny" and result["reason"]


@pytest.mark.parametrize("separator", [";", "&&", "||", "|", "&", "(", "\n"])
def test_pre_tool_checks_each_command(hook, separator):
    assert hook.handle(pre_tool(f"git status {separator} taskkill /im code.exe"))["decision"] == "deny"


@pytest.mark.parametrize(
    "command",
    [
        "pytest harness/hooks/test_antigravity_hooks.py",
        "git status",
        "git diff --cached",
        "python -X utf8 -B harness/install.py",
        "docker compose up",
        "Stop-Process -Id 1234",
        "taskkill /PID 1234",
        "echo 'check this; taskkill /im code.exe'",
        r'python -c "print(\"check this; taskkill /im code.exe\")"',
        "ssh host pkill code",
    ],
)
def test_pre_tool_allows_ordinary_commands(hook, command):
    assert hook.handle(pre_tool(command)) == {"decision": "allow"}


@pytest.mark.parametrize("payload", [pre_tool("pkill code", "grep"), {"hookEventName": "PreToolUse", "toolCall": []}])
def test_pre_tool_ignores_other_calls(hook, payload):
    assert hook.handle(payload) == {"decision": "allow"}


@pytest.mark.parametrize(
    ("data", "expected"),
    [
        (b"not json", {}),
        (b"\xff", {}),
        (b"null", {}),
        (b'{"hookEventName":"SessionEnd"}', {}),
        (b'\xef\xbb\xbf{"hookEventName":"PreToolUse"}', {"decision": "allow"}),
    ],
)
def test_stdio(hook, monkeypatch, data, expected):
    output = io.BytesIO()
    with monkeypatch.context() as streams:
        streams.setattr(sys, "stdin", SimpleNamespace(buffer=io.BytesIO(data)))
        streams.setattr(sys, "stdout", SimpleNamespace(buffer=output))
        assert hook.main() == 0
    assert output.getvalue() == json.dumps(expected).encode("utf-8") + b"\n"


SESSION = "thread-42"
CHECK = 'python -X utf8 -B "C:/Harness Tools/pr_assets.py" check https://example.com/pull/42'


@pytest.fixture
def marker(tmp_path, monkeypatch):
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path))
    monkeypatch.setenv("HOME", str(tmp_path))
    state = tmp_path if sys.platform == "win32" else tmp_path / ".local" / "state"
    return state / "harness" / "tmp" / "ag-pr-check" / f"{SESSION}.flag"


def post(command="", *, tool="run_command", **fields):
    return {**pre_tool(command, tool), "hookEventName": "PostToolUse", "conversationId": SESSION, **fields}


def stop(**fields):
    return {"hookEventName": "Stop", "conversationId": SESSION, "terminationReason": "NO_TOOL_CALL", **fields}


@pytest.mark.parametrize("command", ["gh pr create", "git status && gh pr edit", "glab mr create", "glab mr update"])
def test_post_marks_pr_commands(hook, marker, command):
    assert hook.handle(post(command)) == {}
    assert marker.is_file()


@pytest.mark.parametrize("tool", ["mcp_t3-code_pull_request_create", "mcp_t3-code_pull_request_update"])
def test_post_marks_pr_tools(hook, marker, tool):
    assert hook.handle(post(tool=tool)) == {}
    assert marker.is_file()


@pytest.mark.parametrize(
    "payload",
    [
        post('echo "glab mr create"'),
        post('rg "no match; gh pr create"'),
        post("glab mr create", error="failed"),
        post(tool="mcp_t3-code_pull_request_create", error="failed"),
        post("git status"),
        post("gh pr create", tool="other_tool"),
        post("gh pr create", conversationId="../outside"),
        post("gh pr create", conversationId=None),
        post("gh pr create", conversationId=42),
    ],
)
def test_post_ignores_unrelated_or_invalid_calls(hook, marker, payload):
    assert hook.handle(payload) == {}
    assert not marker.parent.exists()
    assert not (marker.parent.parent / "outside.flag").exists()


@pytest.mark.parametrize("command", [CHECK, "python3 ~/.harness/pr_assets.py check", "pr_assets.py check"])
def test_post_clears_marker_after_successful_check(hook, marker, command):
    hook.handle(post("glab mr create"))
    assert marker.is_file()
    assert hook.handle(post(command, error="")) == {}
    assert not marker.exists()
    assert hook.handle(stop()) == {}
    assert hook.handle(post(command)) == {}


@pytest.mark.parametrize(
    ("command", "fields"),
    [
        (CHECK, {"error": "failed"}),
        (f"echo '{CHECK}'", {}),
        ("python unrelated.py pr_assets.py check", {}),
        ("python -c code pr_assets.py check", {}),
        ("python pr_assets.py upload", {}),
        (CHECK, {"conversationId": "other-thread"}),
    ],
)
def test_post_keeps_marker_without_successful_check(hook, marker, command, fields):
    hook.handle(post("glab mr create"))
    assert hook.handle(post(command, **fields)) == {}
    assert marker.is_file()


def test_stop_continues_until_pr_check(hook, marker):
    hook.handle(post("gh pr create"))
    assert marker.is_file()
    assert hook.handle(stop()) == {
        "decision": "continue",
        "reason": "Создан или обновлён PR/MR, но не выполнен успешный pr_assets.py check. "
        "Выполни `python -X utf8 -B ~/.harness/pr_assets.py check <ссылка на PR/MR>`, исправь все нарушения "
        "(включая таблицу «До | После» со снимками при UI-правках) и убедись, "
        "что проверка завершилась с кодом 0, прежде чем отчитываться владельцу.",
    }


@pytest.mark.parametrize(
    "fields",
    [
        {"continuationActive": True},
        {"terminationReason": "USER_CANCELED"},
        {"terminationReason": "ERROR"},
        {"terminationReason": "MAX_INVOCATIONS"},
        {"terminationReason": None},
        {"conversationId": "other-thread"},
        {"conversationId": "../outside"},
    ],
)
def test_stop_respects_continuation_termination_and_conversation(hook, marker, fields):
    hook.handle(post("gh pr create"))
    assert hook.handle(stop(**fields)) == {}
    assert marker.is_file()
