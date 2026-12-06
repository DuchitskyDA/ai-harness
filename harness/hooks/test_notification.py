"""Notification/Stop/UserPromptSubmit: вход, политика показа и баннер macOS."""

from __future__ import annotations

import io
import json
import subprocess
import sys
from unittest.mock import MagicMock, call

import notification
import pytest


def _event(name="Stop", sid: object = "sess-1", **extra):
    return {"session_id": sid, "hook_event_name": name, "cwd": "C:\\work\\app", **extra}


@pytest.fixture
def terminal_environment(monkeypatch):
    monkeypatch.delenv("CLAUDE_CODE_ENTRYPOINT", raising=False)
    monkeypatch.delenv("CLAUDE_AGENT_SDK_VERSION", raising=False)
    monkeypatch.delenv("T3CODE_THREAD_ID", raising=False)
    monkeypatch.delenv("CODEX_INTERNAL_ORIGINATOR_OVERRIDE", raising=False)


@pytest.fixture
def banner(monkeypatch, terminal_environment):
    run = MagicMock()
    monkeypatch.setattr(subprocess, "run", run)
    return run


def _main(monkeypatch, capsys, raw):
    with monkeypatch.context() as streams:
        streams.setattr(sys, "stdin", io.TextIOWrapper(io.BytesIO(raw), encoding="utf-8"))
        streams.setattr(sys, "platform", "darwin")
        code = notification.main()
    out, err = capsys.readouterr()
    return code, out, err


def _raw(payload, bom=False):
    return (b"\xef\xbb\xbf" if bom else b"") + json.dumps(payload, ensure_ascii=False).encode("utf-8")


# --- вход и решение -----------------------------------------------------------------


@pytest.mark.parametrize(
    "raw",
    [
        _raw(_event(last_assistant_message="Готово")),
        _raw(_event(last_assistant_message="Готово"), bom=True),
        _raw(_event(last_assistant_message="Готово", stop_hook_active=True, permission_mode="auto", x={"y": 1})),
    ],
)
def test_input_transport(monkeypatch, capsys, banner, raw):
    code, out, _err = _main(monkeypatch, capsys, raw)
    assert (code, out) == (0, "")
    banner.assert_called_once()
    assert banner.call_args.args[0] == [
        "osascript",
        "-e",
        'display notification "Готово" with title "app: ход закончен"',
    ]


@pytest.mark.parametrize(
    "raw",
    [
        b"\xff\xfe{",
        b'{"session_id"',
        b"[]",
        b"null",
        _raw({"hook_event_name": "Stop"}),
        _raw(_event(sid=5)),
        _raw(_event(sid="")),
        _raw(_event(sid="sess.1")),
        _raw(_event(sid="sess_1")),
        _raw(_event(sid='a"b')),
        _raw(_event(sid="a\nb")),
        _raw(_event(sid="$(id)")),
        _raw(_event(name="SessionStart")),
        _raw(_event(name="SubagentStop")),
    ],
)
def test_invalid_input_no_effect(monkeypatch, capsys, banner, raw):
    code, out, err = _main(monkeypatch, capsys, raw)
    assert (code, out) == (0, "")
    banner.assert_not_called()
    assert err.strip() == "harness hooks: invalid input"


@pytest.mark.parametrize(
    "payload",
    [
        _event("PreToolUse", tool_name="AskUserQuestion", tool_input={"questions": [{"question": "Какой путь?"}]}),
        _event("PreToolUse", tool_name="ExitPlanMode", tool_input={"plan": "План"}),
        _event("SubagentStop", last_assistant_message="Готово"),
    ],
)
def test_old_pretooluse_event_is_ignored(payload):
    assert notification.decide(payload, False) is None


@pytest.mark.parametrize(
    ("cwd", "label"),
    [
        ("C:\\work\\app\\", "app"),
        ("/home/u/proj", "proj"),
        ("/", "Claude"),
        ("", "Claude"),
        (None, "Claude"),
    ],
)
def test_decide_label_from_cwd(cwd, label):
    result = notification.decide({**_event("Notification", message="x"), "cwd": cwd})
    assert result is not None
    title, _body = result
    assert title == f"{label}: нужно действие"


@pytest.mark.parametrize(
    ("message", "body"),
    [
        (None, "Ждёт действия"),
        ("", "Ждёт действия"),
        (42, "Ждёт действия"),
        (["x"], "Ждёт действия"),
        ("\n  \n Нужно разрешение\nвторая", "Нужно разрешение"),
        ("a\x1b[31mb\x07c", "a[31mbc"),
        ("я" * 140, "я" * 140),
        ("я" * 141, "я" * 139 + "…"),
    ],
)
def test_decide_text_boundaries(message, body):
    assert notification.decide(_event("Notification", message=message)) == ("app: нужно действие", body)


@pytest.mark.parametrize(
    ("message", "tasks", "body"),
    [
        (None, None, "Ждёт ввода"),
        ("", [], "Ждёт ввода"),
        ("Итог\nдальше", None, "Итог"),
        ("x" * 200, None, "x" * 139 + "…"),
        ("Готово", [{"type": "shell"}, {"type": "monitor"}, {"type": "other"}, {}], "Готово"),
    ],
)
def test_stop_notification(message, tasks, body):
    payload = _event(last_assistant_message=message, background_tasks=tasks)
    assert notification.decide(payload) == ("app: ход закончен", body)


@pytest.mark.parametrize(
    ("tasks", "silent"),
    [
        ([{"type": "subagent"}], True),
        ([{"type": "Workflow"}], True),
        ([{"type": "shell"}, {"type": "SUBAGENT"}], True),
        ({"type": "subagent"}, False),
        ("subagent", False),
        (["subagent", 7, None], False),
    ],
)
def test_stop_waking_tasks(tasks, silent):
    result = notification.decide(_event(last_assistant_message="Готово", background_tasks=tasks))
    assert (result is None) is silent


@pytest.mark.parametrize(
    "environ",
    [
        {"CLAUDE_CODE_ENTRYPOINT": "sdk-cli"},
        {"CLAUDE_CODE_ENTRYPOINT": "sdk-py"},
        {"CLAUDE_CODE_ENTRYPOINT": "sdk"},
        {"CLAUDE_CODE_ENTRYPOINT": "t3-code", "CLAUDE_AGENT_SDK_VERSION": "0.3.284"},
        {"CLAUDE_CODE_ENTRYPOINT": "t3-code"},
        {"CLAUDE_CODE_ENTRYPOINT": "t3-other"},
        {"CLAUDE_AGENT_SDK_VERSION": "0.3.284"},
        {"CLAUDE_AGENT_SDK_VERSION": "1.0.0"},
    ],
)
def test_sdk_host_detected(environ):
    assert notification.hosted(environ) is True


@pytest.mark.parametrize(
    "environ",
    [
        {},
        {"CLAUDE_CODE_ENTRYPOINT": "cli"},
        {"T3CODE_THREAD_ID": ""},
        {"CODEX_INTERNAL_ORIGINATOR_OVERRIDE": "codex_cli_rs"},
    ],
)
def test_terminal_is_not_host(environ):
    assert notification.hosted(environ) is False


@pytest.mark.parametrize("name", ["Notification", "Stop", "UserPromptSubmit"])
def test_host_is_silent(name):
    assert notification.decide(_event(name, message="m"), in_host=True) is None
    assert notification.decide(_event(name, message="m"), in_host=False) is not None


@pytest.mark.parametrize("name", ["Notification", "Stop", "UserPromptSubmit"])
@pytest.mark.parametrize(
    "host_marker",
    [
        ("CLAUDE_CODE_ENTRYPOINT", "t3-code"),
        ("T3CODE_THREAD_ID", "t3-test"),
        ("CODEX_INTERNAL_ORIGINATOR_OVERRIDE", "T3 Code"),
    ],
    ids=["claude", "codex-shell", "codex-app-server"],
)
def test_t3_session_shows_no_window(monkeypatch, capsys, banner, name, host_marker):
    key, value = host_marker
    monkeypatch.setenv(key, value)
    code, out, _err = _main(monkeypatch, capsys, _raw(_event(name, message="m", last_assistant_message="Готово")))
    assert (code, out) == (0, "")
    banner.assert_not_called()


# --- macOS-баннер и прочие ОС --------------------------------------------------------


@pytest.mark.parametrize(
    ("title", "body", "script"),
    [
        ("app: вопрос", 'Путь "C:\\x"', 'display notification "Путь \\"C:\\\\x\\"" with title "app: вопрос"'),
        ('a"b', "кириллица", 'display notification "кириллица" with title "a\\"b"'),
    ],
)
def test_macos_notification_adapter(monkeypatch, title, body, script):
    run = MagicMock()
    monkeypatch.setattr(notification.subprocess, "run", run)
    with monkeypatch.context() as system:
        system.setattr(sys, "platform", "darwin")
        notification.show(title, body, "sess-1")
        notification.close_session("sess-1")
    assert run.call_args_list == [
        call(["osascript", "-e", script], timeout=10, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
    ]


@pytest.mark.usefixtures("terminal_environment")
@pytest.mark.parametrize("error", [OSError("fixture"), subprocess.TimeoutExpired("osascript", 10)])
def test_macos_failure_is_quiet(monkeypatch, capsys, error):
    monkeypatch.setattr(notification.subprocess, "run", MagicMock(side_effect=error))
    code, out, err = _main(monkeypatch, capsys, _raw(_event("Notification", message="m")))
    assert (code, out, err.strip()) == (0, "", "harness hooks: notification unavailable")


def test_other_platform_makes_no_calls(monkeypatch):
    run, popen = MagicMock(), MagicMock()
    monkeypatch.setattr(notification.subprocess, "run", run)
    monkeypatch.setattr(notification.subprocess, "Popen", popen)
    with monkeypatch.context() as system:
        system.setattr(sys, "platform", "linux")
        notification.show("t", "b", "sess-1")
        notification.close_session("sess-1")
    assert (run.call_count, popen.call_count) == (0, 0)
