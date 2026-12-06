"""SessionStart: карточка, экспорт HARNESS_SESSION в CLAUDE_ENV_FILE, безопасный разбор входа.

Файл среды, уроки и репозитории живут в tmp_path.
"""

from __future__ import annotations

import ast
import importlib.util
import io
import json
import os
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location("harness_hooks_session_start", HERE / "session_start.py")
assert _spec is not None and _spec.loader is not None
start = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(start)


@pytest.fixture(autouse=True)
def _isolate_lessons(monkeypatch, tmp_path):
    monkeypatch.setenv("HARNESS_METRICS_FILE", str(tmp_path / "no-metrics.jsonl"))
    _temp_lessons(monkeypatch, tmp_path)


def _temp_lessons(monkeypatch, tmp_path):
    home = tmp_path / "home"
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))
    monkeypatch.setenv("LOCALAPPDATA", str(home / "local"))
    return home / ("local" if os.name == "nt" else ".local/state") / "harness" / "lessons"


def _card(tmp_path) -> str:
    """Карточка без уроков: путь общего индекса виден и без каталога."""
    root = tmp_path / "home" / ("local" if os.name == "nt" else ".local/state") / "harness" / "lessons"
    return f"{start.CARD}\n\nОбщие уроки: {root / 'LESSONS.md'}"


def _event(sid: object = "sess-1", source="startup", **extra):
    return {"session_id": sid, "hook_event_name": "SessionStart", "source": source, "cwd": "/w/app", **extra}


def _run(monkeypatch, capsysbinary, raw, env_file=None):
    if env_file is None:
        monkeypatch.delenv("CLAUDE_ENV_FILE", raising=False)
    else:
        monkeypatch.setenv("CLAUDE_ENV_FILE", str(env_file))
    monkeypatch.setattr(sys, "stdin", io.TextIOWrapper(io.BytesIO(raw), encoding="utf-8"))
    code = start.main()
    out, err = capsysbinary.readouterr()
    return code, out, err.decode("utf-8")


def _raw(payload, bom=False):
    return (b"\xef\xbb\xbf" if bom else b"") + json.dumps(payload, ensure_ascii=False).encode("utf-8")


@pytest.mark.parametrize("raw", [_raw(_event()), _raw(_event(), bom=True), _raw(_event(model="x", extra={"a": 1}))])
def test_input_transport(monkeypatch, capsysbinary, tmp_path, raw):
    code, out, _err = _run(monkeypatch, capsysbinary, raw, tmp_path / "env")
    assert code == 0
    assert out.endswith(b"}\n") and out.count(b"\n") == 1
    assert json.loads(out) == {
        "hookSpecificOutput": {"hookEventName": "SessionStart", "additionalContext": _card(tmp_path)}
    }


@pytest.mark.parametrize(
    "raw",
    [
        b"\xff\xfe{",
        b'{"session_id": ',
        b"[]",
        b"null",
        b'"sess-1"',
        _raw({"hook_event_name": "SessionStart"}),
        _raw(_event(sid=7)),
        _raw(_event(sid="")),
        _raw({**_event(), "hook_event_name": "SessionEnd"}),
        _raw({**_event(), "hook_event_name": "PreToolUse"}),
    ],
)
def test_invalid_input_no_effect(monkeypatch, capsysbinary, tmp_path, raw):
    env_file = tmp_path / "env"
    code, out, err = _run(monkeypatch, capsysbinary, raw, env_file)
    assert (code, out) == (0, b"")
    assert not env_file.exists()
    assert err.strip() == "harness hooks: invalid input"


def test_start_has_no_runtime_dependencies():
    tree = ast.parse((HERE / "session_start.py").read_text(encoding="utf-8"))
    imported = {
        alias.name.split(".")[0] for node in ast.walk(tree) if isinstance(node, ast.Import) for alias in node.names
    }
    imported |= {
        node.module.split(".")[0] for node in ast.walk(tree) if isinstance(node, ast.ImportFrom) and node.module
    }
    assert imported <= {"__future__", "harness", "json", "os", "pathlib", "re", "sys"}


def test_card_points_to_rules_only():
    # beads снят из оснастки 30.10: карточка не отсылает к бидам
    assert start.CARD == "Оснастка harness активна. Правила: ~/.claude/CLAUDE.md и ~/.harness/POLICY.md."


@pytest.mark.parametrize("source", ["startup", "resume", "clear", "compact", "fork", "unknown"])
def test_handle_is_card_for_any_source(tmp_path, source):
    assert start.handle(_event(source=source)) == {
        "hookSpecificOutput": {"hookEventName": "SessionStart", "additionalContext": _card(tmp_path)}
    }


def test_session_export_lifecycle(monkeypatch, capsysbinary, tmp_path):
    env_file = tmp_path / "env"
    _run(monkeypatch, capsysbinary, _raw(_event(sid="sess-A", source="startup")), env_file)
    _run(monkeypatch, capsysbinary, _raw(_event(sid="sess-A", source="compact")), env_file)
    _run(monkeypatch, capsysbinary, _raw(_event(sid="sess-A", source="resume")), env_file)
    _run(monkeypatch, capsysbinary, _raw(_event(sid="sess-B", source="clear")), env_file)
    lines = [line for line in env_file.read_text(encoding="utf-8").splitlines() if line]
    assert lines == ["export HARNESS_SESSION=sess-A"] * 3 + ["export HARNESS_SESSION=sess-B"]


def test_codex_session_start_emits_codex_card_without_export(monkeypatch, capsysbinary, tmp_path):
    sid = "01900000-0000-7000-8000-000000000001"
    payload = _event(sid=sid, model="gpt-6.2-sol", permission_mode="default", transcript_path=None)
    code, out, err = _run(monkeypatch, capsysbinary, _raw(payload))
    assert (code, err) == (0, "")
    card = _card(tmp_path).replace("~/.claude/CLAUDE.md", "~/.codex/AGENTS.md")
    assert json.loads(out)["hookSpecificOutput"]["additionalContext"] == card


def test_session_export_preserves_content(monkeypatch, capsysbinary, tmp_path):
    env_file = tmp_path / "env"
    env_file.write_bytes(b'export OTHER="a b"\nPATH_EXTRA=1')  # чужая последняя строка без LF
    code, out, _err = _run(monkeypatch, capsysbinary, _raw(_event()), env_file)
    assert code == 0 and out
    assert env_file.read_bytes() == b'export OTHER="a b"\nPATH_EXTRA=1\nexport HARNESS_SESSION=sess-1\n'


@pytest.mark.parametrize("target", ["unset", "empty", "directory", "missing-parent"])
def test_session_export_unavailable(monkeypatch, capsysbinary, tmp_path, target):
    env_file = {"unset": None, "empty": "", "directory": tmp_path, "missing-parent": tmp_path / "no" / "env"}[target]
    code, out, err = _run(monkeypatch, capsysbinary, _raw(_event()), env_file)
    assert code == 0
    assert json.loads(out)["hookSpecificOutput"]["additionalContext"] == _card(tmp_path)
    assert err.strip() == "harness hooks: session export unavailable"
    assert not (tmp_path / "no").exists()


@pytest.mark.parametrize("sid", ["sess.1", "sess_1", "sess 1", '"sess"', "s'1", "sess\n1", "s$(id)", "s;x", "s/1", ""])
def test_session_id_boundaries_rejected(monkeypatch, capsysbinary, tmp_path, sid):
    env_file = tmp_path / "env"
    code, out, _err = _run(monkeypatch, capsysbinary, _raw(_event(sid=sid)), env_file)
    assert (code, out) == (0, b"")
    assert not env_file.exists()
    assert start.persist_session(sid, str(env_file)) is False


def test_session_id_boundaries_accepted(tmp_path):
    env_file = tmp_path / "env"
    assert start.persist_session("Ab-09-ffff", str(env_file)) is True
    assert env_file.read_bytes() == b"\nexport HARNESS_SESSION=Ab-09-ffff\n"


def _write_index(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


@pytest.mark.parametrize(
    ("extra", "rules_path"),
    [
        ({}, "~/.claude/CLAUDE.md"),
        ({"model": "gpt-6.2-sol", "permission_mode": "default"}, "~/.codex/AGENTS.md"),
    ],
)
def test_session_start_reads_both_indexes_from_event_cwd(monkeypatch, tmp_path, extra, rules_path):
    main = tmp_path / "sample-project"
    worktree = tmp_path / "scratch"
    main.mkdir()
    worktree.mkdir()
    subprocess.run(["git", "init", "--quiet", str(main)], check=True)
    # A linked checkout points Git at a per-worktree directory with a common-dir pointer.
    metadata = main / ".git" / "worktrees" / worktree.name
    metadata.mkdir(parents=True)
    (metadata / "HEAD").write_text("ref: refs/heads/scratch\n", encoding="utf-8")
    (metadata / "commondir").write_text("../..\n", encoding="utf-8")
    (worktree / ".git").write_text(f"gitdir: {metadata.as_posix()}\n", encoding="utf-8")
    root = _temp_lessons(monkeypatch, tmp_path)
    shared = root / "LESSONS.md"
    project = root / "projects" / main.name / "LESSONS.md"
    _write_index(shared, "- Общий урок")
    _write_index(project, "- Урок проекта")
    _write_index(root / "projects" / worktree.name / "LESSONS.md", "- Урок чужой рабочей копии")
    result = start.handle({**_event(**extra), "cwd": str(worktree)})
    assert result is not None
    context = result["hookSpecificOutput"]["additionalContext"]
    assert rules_path in context.splitlines()[0]
    assert "- Общий урок" in context and "- Урок проекта" in context
    assert str(shared) in context and str(project) in context
    assert "- Урок чужой рабочей копии" not in context


def test_session_start_caps_context_and_keeps_both_paths(monkeypatch, tmp_path):
    root = _temp_lessons(monkeypatch, tmp_path)
    repo = tmp_path / "app"
    subprocess.run(["git", "init", "--quiet", str(repo)], check=True)
    shared = root / "LESSONS.md"
    project = root / "projects" / repo.name / "LESSONS.md"
    _write_index(shared, "Начало общего индекса\n" + "я" * 9000 + "\nКонец общего индекса")
    _write_index(project, "Начало индекса проекта\n" + "я" * 9000 + "\nКонец индекса проекта")

    result = start.handle({**_event(), "cwd": str(repo)})
    assert result is not None
    context = result["hookSpecificOutput"]["additionalContext"]
    assert len(context) <= 9000
    assert "Начало общего индекса" in context and "Начало индекса проекта" in context
    assert str(shared) in context and str(project) in context
    assert "Конец общего индекса" not in context and "Конец индекса проекта" not in context


def test_session_start_outside_git_still_reads_shared_index(monkeypatch, tmp_path):
    root = _temp_lessons(monkeypatch, tmp_path)
    _write_index(root / "LESSONS.md", "Общий урок")
    result = start.handle({**_event(), "cwd": str(tmp_path)})
    assert result is not None and "Общий урок" in result["hookSpecificOutput"]["additionalContext"]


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


@pytest.mark.parametrize(
    ("extra", "expected_card"),
    [
        ({}, start.CARD),
        ({"model": "gpt-6.2-sol", "permission_mode": "default"}, start.CODEX_CARD),
    ],
)
def test_session_start_adds_digest_between_card_and_lessons(monkeypatch, tmp_path, extra, expected_card):
    metrics = tmp_path / "tickets.jsonl"
    _write_metrics(metrics, 5)
    monkeypatch.setenv("HARNESS_METRICS_FILE", str(metrics))
    root = _temp_lessons(monkeypatch, tmp_path)
    _write_index(root / "LESSONS.md", "- Урок")

    result = start.handle({**_event(**extra), "cwd": str(tmp_path)})
    assert result is not None
    lines = result["hookSpecificOutput"]["additionalContext"].splitlines()
    assert lines[0] == expected_card
    assert lines[1] == "Здоровье (7д): R1 100%, ≥45м 0%, simple 100% (n=5)"
    assert lines[2] == ""
    assert lines[3].startswith("Общие уроки:")


def test_session_start_skips_digest_below_five_tickets(monkeypatch, tmp_path):
    metrics = tmp_path / "tickets.jsonl"
    _write_metrics(metrics, 4)
    monkeypatch.setenv("HARNESS_METRICS_FILE", str(metrics))

    result = start.handle(_event())
    assert result is not None
    assert "Здоровье (7д):" not in result["hookSpecificOutput"]["additionalContext"]


@pytest.mark.parametrize(
    ("duration_min", "sessions"),
    [
        (50, ("w1", "r1")),
        (10, ("w1", "r1", "w2", "r2")),
    ],
)
def test_session_start_digest_shows_red_flag(monkeypatch, tmp_path, duration_min, sessions):
    metrics = tmp_path / "tickets.jsonl"
    _write_metrics(metrics, 5, duration_min=duration_min, sessions=sessions)
    monkeypatch.setenv("HARNESS_METRICS_FILE", str(metrics))

    result = start.handle(_event())
    assert result is not None
    assert "⚠ проверь metrics.py health" in result["hookSpecificOutput"]["additionalContext"]


def test_session_start_digest_respects_context_limit(monkeypatch, tmp_path):
    metrics = tmp_path / "tickets.jsonl"
    _write_metrics(metrics, 5)
    monkeypatch.setenv("HARNESS_METRICS_FILE", str(metrics))
    root = _temp_lessons(monkeypatch, tmp_path)
    _write_index(root / "LESSONS.md", "Урок\n" + "я" * 10000)

    result = start.handle({**_event(), "cwd": str(tmp_path)})
    assert result is not None
    context = result["hookSpecificOutput"]["additionalContext"]
    assert len(context) <= start.CONTEXT_LIMIT
    assert "Здоровье (7д): R1 100%, ≥45м 0%, simple 100% (n=5)" in context

    monkeypatch.setattr(start, "CONTEXT_LIMIT", len(start.CARD) + 20)
    oversized = start.handle({**_event(), "cwd": str(tmp_path)})
    assert oversized is not None
    oversized_context = oversized["hookSpecificOutput"]["additionalContext"]
    assert len(oversized_context) <= start.CONTEXT_LIMIT
    assert "Здоровье (7д):" not in oversized_context


def test_session_start_ignores_digest_errors(monkeypatch, tmp_path):
    metrics = tmp_path / "tickets.jsonl"
    metrics.write_text("", encoding="utf-8")
    monkeypatch.setenv("HARNESS_METRICS_FILE", str(metrics))
    real_open = Path.open

    def broken_open(self, *args, **kwargs):
        if self == metrics:
            raise ValueError("bad")
        return real_open(self, *args, **kwargs)

    monkeypatch.setattr(Path, "open", broken_open)
    result = start.handle(_event())
    assert result == {"hookSpecificOutput": {"hookEventName": "SessionStart", "additionalContext": _card(tmp_path)}}
