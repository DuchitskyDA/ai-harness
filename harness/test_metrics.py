"""Журнал метрик исполнителей: команды CLI и отчёт по JSONL."""

import json
import re
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

import metrics
import pytest


@pytest.fixture(autouse=True)
def journal(tmp_path, monkeypatch):
    path = tmp_path / "state" / "metrics" / "tickets.jsonl"
    monkeypatch.setenv("HARNESS_METRICS_FILE", str(path))
    monkeypatch.setenv("HARNESS_CODEX_SESSIONS_DIR", str(tmp_path / "codex"))
    monkeypatch.setenv("HARNESS_TRANSCRIPTS_DIR", str(tmp_path / "transcripts"))
    monkeypatch.delenv("HARNESS_SESSION", raising=False)
    monkeypatch.delenv("CODEX_THREAD_ID", raising=False)
    monkeypatch.setenv("HARNESS_ANTIGRAVITY_BRAIN_DIR", str(tmp_path / "antigravity"))
    return path


def events(path):
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]


def write(path, rows):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(json.dumps(row, ensure_ascii=False) + "\n" for row in rows), encoding="utf-8")


def ev(ts, event, ticket, project: object = "p", **fields):
    return {"ts": ts, "event": event, "project": project, "ticket": ticket, **fields}


def run(*argv):
    return metrics.main(list(argv))


def test_journal_path_override(journal):
    assert metrics.journal_path() == journal


def test_start_creates_directory_and_writes_event(journal):
    assert run("start", "--project", "p", "--ticket", "t1", "--lane", "ordinary", "--impl", "sonnet") == 0
    [row] = events(journal)
    assert {k: row[k] for k in ("event", "project", "ticket", "lane", "impl")} == {
        "event": "start",
        "project": "p",
        "ticket": "t1",
        "lane": "ordinary",
        "impl": "sonnet",
    }
    assert row["ts"].endswith(("Z", "+00:00"))


def test_phase_events_fields(journal):
    run("mark", "spec", "--project", "p", "--ticket", "t1")
    run("mark", "impl", "--project", "p", "--ticket", "t1")
    run("rework", "--reason", "review", "--project", "p", "--ticket", "t1")
    run("review", "--findings", "3", "--project", "p", "--ticket", "t1")
    run("finish", "--verdict", "clean", "--project", "p", "--ticket", "t1")
    rows = events(journal)
    assert [(r["event"], r.get("phase"), r.get("reason"), r.get("findings"), r.get("verdict")) for r in rows] == [
        ("mark", "spec", None, None, None),
        ("mark", "impl", None, None, None),
        ("rework", None, "review", None, None),
        ("review", None, None, 3, None),
        ("finish", None, None, None, "clean"),
    ]


FULL = [
    ev("2026-11-01T10:00:00Z", "start", "a", lane="ordinary", impl="opus-xhigh"),
    ev("2026-11-01T10:10:00Z", "mark", "a", phase="spec"),
    ev("2026-11-01T10:30:00Z", "mark", "a", phase="impl"),
    ev("2026-11-01T10:35:00Z", "rework", "a", reason="selfcheck"),
    ev("2026-11-01T10:40:00Z", "review", "a", findings=2),
    ev("2026-11-01T10:45:00Z", "rework", "a", reason="review"),
    ev("2026-11-01T10:50:00Z", "review", "a", findings=0),
    ev(
        "2026-11-01T11:00:00Z",
        "finish",
        "a",
        verdict="clean",
        files_changed=2,
        insertions=30,
        deletions=10,
        untracked=1,
    ),
    ev("2026-11-02T09:00:00Z", "start", "b", lane="ordinary", impl="opus-xhigh"),
    ev("2026-11-02T09:20:00Z", "mark", "b", phase="spec"),
    ev("2026-11-02T09:40:00Z", "mark", "b", phase="impl"),
    ev("2026-11-02T09:50:00Z", "review", "b", findings=4),
    ev(
        "2026-11-02T10:00:00Z",
        "finish",
        "b",
        verdict="returned",
        files_changed=1,
        insertions=50,
        deletions=10,
        untracked=0,
    ),
    ev("2026-11-02T09:00:00Z", "start", "unfinished", lane="ordinary", impl="opus-xhigh"),
    ev("2026-11-03T09:00:00Z", "start", "s", lane="ordinary", impl="sonnet"),
]


def test_summarize_averages(journal):
    write(journal, FULL)
    stats = metrics.summarize(metrics.load_events(journal))
    assert stats["opus-xhigh"] == {
        "tickets": 2,
        "total_min": 60.0,
        "spec_min": 15.0,
        "impl_min": 20.0,
        "review_min": 25.0,
        "rework_selfcheck": 0.5,
        "rework_review": 0.5,
        "review_rounds": 1.5,
        "findings": 3.0,
        "returned_share": 0.5,
        "diff_lines": 50.0,
        "cost_usd": None,
    }
    assert "sonnet" not in stats


def test_summarize_restart_drops_previous_run(journal):
    write(
        journal,
        [
            ev("2026-11-01T08:00:00Z", "start", "a", lane="ordinary", impl="sonnet"),
            ev("2026-11-01T08:30:00Z", "rework", "a", reason="selfcheck"),
            ev("2026-11-01T08:40:00Z", "review", "a", findings=7),
            *FULL[:8],
        ],
    )
    stats = metrics.summarize(metrics.load_events(journal))
    assert set(stats) == {"opus-xhigh"}
    assert stats["opus-xhigh"]["tickets"] == 1
    assert stats["opus-xhigh"]["total_min"] == 60.0
    assert stats["opus-xhigh"]["rework_selfcheck"] == 1.0
    assert stats["opus-xhigh"]["findings"] == 2.0


def test_summarize_missing_data_is_none(journal):
    write(
        journal,
        [
            ev("2026-11-01T10:00:00Z", "start", "a", lane="complex", impl="opus"),
            ev("2026-11-01T11:00:00Z", "finish", "a", verdict="open"),
        ],
    )
    row = metrics.summarize(metrics.load_events(journal))["opus"]
    assert (row["tickets"], row["total_min"], row["returned_share"]) == (1, 60.0, 0.0)
    assert [row[name] for name in ("spec_min", "impl_min", "review_min", "diff_lines")] == [None] * 4


def test_summarize_filters_by_lane_and_since(journal):
    write(
        journal,
        [
            *FULL,
            ev("2026-11-05T10:00:00Z", "start", "c", lane="complex", impl="opus"),
            ev("2026-11-05T11:00:00Z", "finish", "c", verdict="clean"),
        ],
    )
    rows = metrics.load_events(journal)
    assert set(metrics.summarize(rows, lane="complex")) == {"opus"}
    assert metrics.summarize(rows, since="2026-11-02")["opus-xhigh"]["tickets"] == 1
    assert set(metrics.summarize(rows, since="2026-11-06")) == set()


def git(repo, *args):
    subprocess.run(
        ["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", *args],
        cwd=repo,
        check=True,
        capture_output=True,
    )


@pytest.fixture
def isolated_git(tmp_path, monkeypatch):
    empty = tmp_path / "gitconfig"
    empty.write_text("", encoding="utf-8")
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", str(empty))
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    monkeypatch.setenv("GIT_CEILING_DIRECTORIES", str(tmp_path))


@pytest.mark.parametrize("explicit_cwd", [False, True], ids=["current-cwd", "explicit-cwd"])
def test_finish_base_counts_tracked_and_untracked(journal, tmp_path, monkeypatch, isolated_git, explicit_cwd):
    repo = tmp_path / "repo"
    repo.mkdir()
    git(repo, "init", "-q")
    (repo / "a.txt").write_bytes(b"one\ntwo\nthree\n")
    (repo / "b.txt").write_bytes(b"x\ny\n")
    git(repo, "add", ".")
    git(repo, "commit", "-q", "-m", "base")
    (repo / "a.txt").write_bytes(b"one\nTWO\nthree\nfour\n")
    (repo / "b.txt").write_bytes(b"")
    (repo / "new1.txt").write_bytes(b"n\n")
    (repo / "new2.txt").write_bytes(b"n\n")
    cwd_args = []
    if explicit_cwd:
        other_dir = tmp_path / "other"
        other_dir.mkdir()
        monkeypatch.chdir(other_dir)
        cwd_args = ["--cwd", str(repo)]
    else:
        monkeypatch.chdir(repo)
    assert run("finish", "--project", "p", "--ticket", "t", "--verdict", "clean", "--base", "HEAD", *cwd_args) == 0
    [row] = events(journal)
    assert {k: row[k] for k in ("verdict", "files_changed", "insertions", "deletions", "untracked")} == {
        "verdict": "clean",
        "files_changed": 2,
        "insertions": 2,
        "deletions": 3,
        "untracked": 2,
    }


def test_finish_base_without_git_repo(journal, tmp_path, monkeypatch, isolated_git):
    plain = tmp_path / "plain"
    plain.mkdir()
    monkeypatch.chdir(plain)
    assert run("finish", "--project", "p", "--ticket", "t", "--verdict", "open", "--base", "HEAD") == 0
    [row] = events(journal)
    assert row["verdict"] == "open"
    assert not {"files_changed", "insertions", "deletions", "untracked"} & set(row)


def test_finish_base_without_git_binary(journal, tmp_path, monkeypatch):
    monkeypatch.setenv("PATH", str(tmp_path / "nothing"))
    assert run("finish", "--project", "p", "--ticket", "t", "--verdict", "returned", "--base", "HEAD") == 0
    [row] = events(journal)
    assert row["verdict"] == "returned"
    assert "insertions" not in row


def test_review_records_causes_and_total(journal):
    assert run("review", "--project", "p", "--ticket", "t", "--spec", "1", "--code", "2") == 0
    [row] = events(journal)
    assert row["findings"] == 3
    assert row["causes"] == {"spec": 1, "tests": 0, "code": 2, "reviewer": 0}


def test_review_legacy_findings_has_no_causes(journal):
    assert run("review", "--project", "p", "--ticket", "t", "--findings", "2") == 0
    [row] = events(journal)
    assert (row["findings"], "causes" in row) == (2, False)


def test_review_rejects_missing_or_mismatched_counts(journal):
    with pytest.raises(SystemExit) as missing:
        run("review", "--project", "p", "--ticket", "t")
    with pytest.raises(SystemExit) as mismatched:
        run("review", "--project", "p", "--ticket", "t", "--findings", "5", "--code", "2")
    assert (missing.value.code, mismatched.value.code) == (2, 2)
    assert not journal.exists()


def test_start_records_session_when_set(journal, monkeypatch):
    monkeypatch.setenv("HARNESS_SESSION", "s-1")
    monkeypatch.setenv("CODEX_THREAD_ID", "codex-1")
    run("start", "--project", "p", "--ticket", "t1", "--lane", "ordinary", "--impl", "sonnet")
    monkeypatch.setenv("HARNESS_SESSION", "")
    run("start", "--project", "p", "--ticket", "t2", "--lane", "ordinary", "--impl", "sonnet")
    monkeypatch.delenv("CODEX_THREAD_ID")
    run("start", "--project", "p", "--ticket", "t3", "--lane", "ordinary", "--impl", "sonnet")
    assert [row.get("session") for row in events(journal)] == ["s-1", "codex-1", None]


def transcript(tmp_path, session, cost, models):
    path = tmp_path / "transcripts" / "C--work" / f"{session}.jsonl"
    path.parent.mkdir(parents=True, exist_ok=True)
    state = {"type": "cost-state", "totalCostUSD": cost, "modelUsage": {m: {"costUSD": c} for m, c in models.items()}}
    path.write_text(json.dumps(state) + "\n", encoding="utf-8")


def test_review_records_scores(journal):
    run("review", "--code", "2", "--scores", "3x4,2x5", "--project", "p", "--ticket", "t")
    assert events(journal)[0]["scores"] == [[3, 4], [2, 5]]


@pytest.mark.parametrize("scores", ["11x1", "3-4", "0x5", "3x"])
def test_review_rejects_bad_scores(journal, scores):
    with pytest.raises(SystemExit) as exc:
        run("review", "--code", "1", "--scores", scores, "--project", "p", "--ticket", "t")
    assert exc.value.code == 2


def test_finish_records_sessions(journal):
    run("finish", "--verdict", "clean", "--sessions", "a-1,b_2", "--project", "p", "--ticket", "t")
    assert events(journal)[0]["sessions"] == ["a-1", "b_2"]


@pytest.mark.parametrize("sessions", ["a b", "a,*", "a,,b", ""])
def test_finish_rejects_bad_sessions(journal, sessions):
    with pytest.raises(SystemExit) as exc:
        run("finish", "--verdict", "clean", "--sessions", sessions, "--project", "p", "--ticket", "t")
    assert exc.value.code == 2


def test_finish_clean_rejected_when_rework_after_last_review(journal, capsys):
    ticket = ("--project", "p", "--ticket", "t-rework")
    run("start", *ticket, "--lane", "ordinary", "--impl", "neon-medium")
    run("review", *ticket, "--code", "1", "--scores", "3x4")
    run("rework", *ticket, "--reason", "review")
    with pytest.raises(SystemExit) as exc:
        run("finish", *ticket, "--verdict", "clean")
    assert exc.value.code == 2
    assert "rework" in capsys.readouterr().err
    assert all(row["event"] != "finish" for row in events(journal))


def test_finish_open_allowed_after_rework_and_clean_allowed_after_next_review(journal):
    ticket = ("--project", "p", "--ticket", "t-open")
    run("start", *ticket, "--lane", "ordinary", "--impl", "neon-medium")
    run("review", *ticket, "--code", "1", "--scores", "3x4")
    run("rework", *ticket, "--reason", "review")
    assert run("finish", *ticket, "--verdict", "open") == 0
    run("review", *ticket, "--code", "0")
    assert run("finish", *ticket, "--verdict", "clean") == 0
    assert [row["verdict"] for row in events(journal) if row["event"] == "finish"] == ["open", "clean"]


def test_report_prices_antigravity_session(tmp_path, capsys, monkeypatch):
    session = "11111111-2222-3333-4444-555555555555"
    monkeypatch.setenv("HARNESS_CODEX_SESSIONS_DIR", str(tmp_path / "codex"))
    path = tmp_path / "antigravity" / session / ".system_generated" / "logs" / "transcript.jsonl"
    write(
        path,
        [
            {
                "type": "PLANNER_RESPONSE",
                "model": "gemini-4-neon-high",
                "input_tokens": 1_000_000,
                "cache_read_tokens": 0,
                "output_tokens": 10_000,
            }
        ],
    )
    ticket = ("--project", "p", "--ticket", "agy")
    assert run("start", *ticket, "--lane", "ordinary", "--impl", "neon-high") == 0
    assert run("finish", *ticket, "--verdict", "clean", "--sessions", session) == 0
    capsys.readouterr()

    assert run("report") == 0
    row = next(line for line in capsys.readouterr().out.splitlines() if line.startswith("neon-high"))
    assert row.split()[-1] == "3.15"


TICKET = ("--project", "p", "--ticket", "t")
ACTIVE_IMPLS = (
    "codex-sol-low",
    "codex-sol-medium",
    "codex-sol-high",
    "codex-sol-xhigh",
    "neon-low",
    "neon-medium",
    "neon-high",
    "neon-xhigh",
    "hydrogen-low",
    "hydrogen-medium",
    "hydrogen-high",
    "opus",
    "opus-xhigh",
    "sonnet",
    "haiku",
)


def test_default_journal_path(tmp_path, monkeypatch):
    monkeypatch.delenv("HARNESS_METRICS_FILE")
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path))
    monkeypatch.setenv("HOME", str(tmp_path))
    parent = tmp_path if sys.platform == "win32" else tmp_path / ".local" / "state"
    assert metrics.journal_path() == parent / "harness" / "metrics" / "tickets.jsonl"


@pytest.mark.parametrize("impl", ACTIVE_IMPLS)
def test_start_accepts_active_impl_and_report_scores_only_codex_and_antigravity(impl, journal, capsys):
    assert run("start", *TICKET, "--lane", "simple", "--impl", impl) == 0
    assert run("review", *TICKET, "--code", "2", "--scores", "3x4,2x5") == 0
    assert run("review", *TICKET, "--reviewer", "1") == 0
    assert run("finish", *TICKET, "--verdict", "clean") == 0
    assert events(journal)[0]["impl"] == impl
    assert report_row(capsys, impl, "--no-cost")["оценка"] == (
        "22" if impl.startswith(("codex-", "neon-", "hydrogen-")) else "—"
    )


@pytest.mark.parametrize(
    "argv",
    [
        ("start", *TICKET, "--lane", "bogus", "--impl", "sonnet"),
        ("start", *TICKET, "--lane", "ordinary", "--impl", "unknown"),
        ("start", "--lane", "ordinary", "--impl", "sonnet"),
        ("mark", "done", *TICKET),
        ("rework", *TICKET, "--reason", "bogus"),
        ("review", *TICKET, "--findings", "-3"),
        ("finish", *TICKET, "--verdict", "maybe"),
        ("report", "--since", "2026-02-31"),
        ("health", "--since", "2026-02-31"),
        ("health", "--window", "0"),
    ],
)
def test_bad_arguments_exit_2_without_writing(argv, journal):
    with pytest.raises(SystemExit) as exc:
        run(*argv)
    assert exc.value.code == 2
    assert not journal.exists()


def test_help_lists_active_commands(capsys):
    with pytest.raises(SystemExit) as exc:
        run("--help")
    assert exc.value.code == 0
    out = capsys.readouterr().out
    assert re.search(r"\{start,mark,rework,review,finish,report,health\}", out)
    assert "next" not in out
    assert "flow" not in out


def test_health_json_cli(journal):
    now = datetime.now(timezone.utc)
    write(
        journal,
        [
            ev((now - timedelta(minutes=12)).isoformat(), "start", "ticket", lane="simple"),
            ev(now.isoformat(), "finish", "ticket", sessions=[]),
        ],
    )
    write(
        journal.with_name("quota_snapshots.jsonl"),
        [
            {"ts": now.timestamp(), "used_percent": 20, "resets_at": int(now.timestamp()) + 3600},
        ],
    )
    result = subprocess.run(
        [sys.executable, "-X", "utf8", "-B", str(Path(metrics.__file__)), "health", "--window", "3", "--json"],
        capture_output=True,
        encoding="utf-8",
        check=True,
    )
    data = json.loads(result.stdout)
    assert (data["current"]["n"], data["previous"]["n"]) == (1, 0)
    assert data["quota"]["ultra"]["gemini_remaining_pct"] == 80


def report_row(capsys, impl, *argv):
    assert run("report", *argv) == 0
    header, *rows = capsys.readouterr().out.splitlines()
    row = next(line for line in rows if line.split()[:1] == [impl])
    return dict(zip(re.split(r" {2,}", header.strip()), re.split(r" {2,}", row.strip()), strict=True))


@pytest.mark.parametrize(
    "tail",
    [
        b"{not json",
        b'{"ts": "\xd0',
        b"[]",
        b"{}",
        b'{"ts":"bad","event":"start","project":"p","ticket":"x"}',
        b'{"ts":"2026-11-01","event":"start","project":[],"ticket":"x"}',
    ],
)
def test_append_and_report_survive_corrupt_journal_tail(journal, capsys, tail):
    write(journal, FULL[:8])
    with journal.open("ab") as fh:
        fh.write(tail)
    before = journal.read_bytes()
    key = ("--project", "p", "--ticket", "ю\u2028никод")
    assert run("start", *key, "--lane", "ordinary", "--impl", "haiku") == 0
    assert journal.read_bytes().startswith(before + b"\n")
    assert run("finish", *key, "--verdict", "open") == 0
    assert report_row(capsys, "haiku", "--no-cost")["тикетов"] == "1"
    assert metrics.load_events(journal)[-1]["ticket"] == key[-1]
    assert "пропущена битая строка" in capsys.readouterr().err


def test_empty_report(capsys):
    assert run("report") == 0
    assert capsys.readouterr().out.strip() == "нет данных"


def test_score_omits_ticket_with_unscored_findings(journal, capsys):
    for ticket, findings in [("scored", ("--code", "1", "--scores", "2x6")), ("unscored", ("--tests", "1"))]:
        key = ("--project", "p", "--ticket", ticket)
        assert run("start", *key, "--lane", "simple", "--impl", "codex-sol-low") == 0
        assert run("review", *key, *findings) == 0
        assert run("finish", *key, "--verdict", "clean") == 0
    row = report_row(capsys, "codex-sol-low", "--no-cost")
    assert (row["тикетов"], row["оценка"]) == ("2", "12")


def test_report_uses_latest_finish_and_keeps_recorded_spec_time(journal, capsys):
    write(journal, [FULL[0] | {"spec_min": 6}, *FULL[1:8]])
    assert run("finish", "--project", "p", "--ticket", "a", "--verdict", "returned") == 0
    row = report_row(capsys, "opus-xhigh", "--no-cost")
    assert (row["спека"], row["returned"], row["строки"]) == ("16", "1", "—")


def test_report_compares_only_complete_tickets_in_selected_lane(journal, capsys):
    write(
        journal,
        [
            *FULL,
            ev("2026-11-04T10:00:00Z", "start", "o", lane="ordinary", impl="haiku"),
            ev("2026-11-05T10:00:00Z", "start", "gap", lane="ordinary", impl="sonnet"),
            ev("2026-11-05T11:00:00Z", "finish", "gap", verdict="clean"),
        ],
    )
    assert run("report", "--lane", "ordinary", "--no-cost") == 0
    out = capsys.readouterr().out
    assert "Сравнение, полоса ordinary: opus-xhigh против sonnet" in out
    assert "зачётных тикетов: opus-xhigh 2, sonnet 0" in out
    assert "в работе 2, неполная запись 1, другой исполнитель 1" in out
    assert "Итог: данных мало — закрыто чисто" in out
    assert run("report", "--lane", "complex", "--no-cost") == 0
    assert capsys.readouterr().out.strip() == "нет данных"


def test_report_legacy_cost_and_no_cost(journal, tmp_path, capsys):
    transcript(tmp_path, "s-a", 3.0, {"claude-opus-5-5": 3.0})
    transcript(tmp_path, "s-b", 1.5, {"claude-opus-5-5": 1.5})
    write(journal, FULL)
    rows = events(journal)
    for row in rows:
        if row["event"] == "start" and row["ticket"] in {"a", "b"}:
            row["session"] = {"a": "s-a", "b": "s-b"}[row["ticket"]]
    write(journal, rows)
    cache = journal.parent / "costs.jsonl"
    assert "$" not in report_row(capsys, "opus-xhigh", "--no-cost")
    assert not cache.exists()
    assert run("report") == 0
    out = capsys.readouterr().out
    assert out.splitlines()[0].split()[-1] == "$"
    assert next(line for line in out.splitlines() if line.startswith("opus-xhigh")).split()[-1] == "2.25"
    assert "Цена по моделям, opus-xhigh: claude-opus-5-5 100% (2 тикетов)." in out
    assert cache.is_file()


@pytest.mark.parametrize(
    ("model", "expected_price"),
    [("gpt-6.2-sol", "3.58"), ("codex-auto-review", "3.00"), ("gpt-99-unknown", None)],
)
def test_report_prices_named_sessions_or_names_missing_price(model, expected_price, journal, tmp_path, capsys):
    transcript(tmp_path, "s-a", 3.0, {"claude-opus-5-5": 3.0})
    usage = {"input_tokens": 1_000_000, "cached_input_tokens": 800_000, "output_tokens": 10_000}
    write(
        tmp_path / "codex" / "2026" / "rollout-2026-11-18T10-00-00-cx-1.jsonl",
        [
            {"type": "turn_context", "payload": {"model": model}},
            {"type": "event_msg", "payload": {"type": "token_count", "info": {"last_token_usage": usage}}},
        ],
    )
    assert run("start", *TICKET, "--lane", "simple", "--impl", "codex-sol-low") == 0
    assert run("finish", *TICKET, "--verdict", "clean", "--sessions", "cx-1,s-a") == 0
    assert run("report") == 0
    out = capsys.readouterr().out
    if expected_price is not None:
        assert next(line for line in out.splitlines() if line.startswith("codex-sol-low")).split()[-1] == expected_price
    else:
        assert f"цена p/t: —, нет прайса для модели {model}" in out
    assert not (journal.parent / "costs.jsonl").exists()
