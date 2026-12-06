"""KPI и дайджест на границе локальных журналов."""

import json
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from test_metrics_cost import planner_response, tokens, turn

NOW = datetime(2026, 12, 5, 12, tzinfo=timezone.utc)


def jsonl(path, *rows):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        "".join((row if isinstance(row, str) else json.dumps(row)) + "\n" for row in rows), encoding="utf-8"
    )


def ticket(name, end, mins=20, sessions=(), **start_fields):
    common = {"project": start_fields.pop("project", "p"), "ticket": name}
    start = end - timedelta(minutes=mins)
    return (
        common | {"event": "start", "ts": start.isoformat(), "lane": "simple"} | start_fields,
        common | {"event": "finish", "ts": end.isoformat(), "sessions": list(sessions)},
    )


@pytest.fixture
def health(tmp_path):
    from metrics_health import compute_health

    def run(journal, **opts):
        opts = {"now": NOW, **opts}
        calls = []

        def agy_runner(argv, **kwargs):
            calls.append(argv)
            return subprocess.CompletedProcess(argv, 1)

        result = compute_health(
            journal,
            claude_root=tmp_path / "claude",
            codex_root=tmp_path / "codex" / "sessions",
            agy_root=tmp_path / "agy",
            runner=agy_runner,
            **opts,
        )
        assert bool(calls) is opts.get("refresh_quota", False)
        return result

    jsonl(
        tmp_path / "quota_snapshots.jsonl",
        {
            "ts": NOW.timestamp(),
            "used_percent": 20,
            "resets_at": int((NOW + timedelta(days=2)).timestamp()),
            "five_hour_remaining": 60,
            "third_party_remaining": 80,
        },
    )
    return run


def test_health_compares_kpis_by_finish_and_counts_recorded_spec_time(tmp_path, health):
    journal = tmp_path / "tickets.jsonl"
    first = NOW - timedelta(days=7)
    jsonl(
        journal,
        *ticket("old", first - timedelta(microseconds=1), sessions=("w", "r")),
        *ticket("new", first, mins=40, sessions=("w", "r"), spec_min=5),
        *ticket("cleanup-tail", NOW, mins=600, sessions=("w", "r", "r2"), lane="complex"),
        *ticket("fix-code", NOW, sessions=("w", "r"), lane="ordinary"),
        *ticket("arch-check", NOW, project="q"),
        *ticket("future", NOW + timedelta(seconds=1)),
        "{truncated",
    )
    result = health(journal)
    current = result["current"]
    assert (current["n"], result["previous"]["n"]) == (4, 1)
    assert (current["r1_pct"], current["by_project"]) == (pytest.approx(200 / 3), {"p": pytest.approx(200 / 3)})
    assert current["long_45m_pct"] == 25
    assert current["lanes_pct"]["simple"] == {"count_pct": 50, "time_pct": pytest.approx(100 * 65 / 685)}
    assert current["overhead_pct"] == {"time_pct": pytest.approx(100 * 620 / 685), "budget_pct": None}
    assert current["arch_gate"]["count"] == 1


def test_since_uses_november_23_baseline_and_latest_start(tmp_path, health):
    journal = tmp_path / "tickets.jsonl"
    baseline = datetime(2026, 11, 23, tzinfo=timezone.utc)
    since = datetime(2026, 11, 30, tzinfo=timezone.utc)
    old_attempt = ticket("retry", since)
    new_start = ticket("retry", NOW)[0]
    jsonl(
        journal,
        *ticket("too-early", baseline - timedelta(seconds=1)),
        *ticket("baseline", baseline),
        *ticket("new", since),
        *old_attempt,
        new_start,
    )
    result = health(journal, since="2026-11-30", window_days=2)
    assert (result["current"]["n"], result["previous"]["n"]) == (1, 1)


@pytest.mark.parametrize("legacy_window", [False, True])
def test_costs_use_provider_quota_and_exclude_shared_sessions(tmp_path, health, legacy_window):
    from metrics_cost import deduped_window_costs, session_usd
    from metrics_health import format_health

    journal = tmp_path / "tickets.jsonl"
    reset = int((NOW + timedelta(days=2)).timestamp())
    codex = tokens(1_000_000, 0, 0)
    codex["payload"]["rate_limits"] = {"primary": {"used_percent": 10, "window_minutes": 10080, "resets_at": reset}}
    jsonl(tmp_path / "codex/sessions/rollout-now-codex-id.jsonl", turn("gpt-6.2-sol"), codex)
    jsonl(
        tmp_path / "agy/agy-id/.system_generated/logs/transcript.jsonl",
        planner_response("gemini-4-neon", 1_000_000, 0, 0) | {"ts": NOW.isoformat()},
    )
    jsonl(tmp_path / "claude/p/shared.jsonl", {"type": "cost-state", "totalCostUSD": 99})
    jsonl(
        journal,
        *ticket("fix-stage2-arch", NOW, sessions=("codex-id", "codex-id", "shared")),
        *ticket("w2-prune", NOW, sessions=("agy-id", "shared")),
    )
    calls = []

    def price_session(sid, *roots):
        calls.append(sid)
        return session_usd(sid, *roots)

    def price_window(sessions, *roots):
        costs = deduped_window_costs(sessions, *roots)
        for cost in costs.values():
            cost.pop("by_provider", None)
        return costs

    inputs = {"price_window": price_window} if legacy_window else {}
    result = health(journal, refresh_quota=True, price_session=price_session, **inputs)
    assert calls == (["codex-id", "agy-id"] if legacy_window else [])
    assert result["current"]["avg_cost_usd"] == pytest.approx(2.5)
    assert result["current"]["avg_codex_pct"] == pytest.approx(5)
    assert result["current"]["avg_ultra_pct"] == pytest.approx(10)
    assert result["current"]["arch_gate"] == {"count": 1, "usd": 2, "codex_pct": 10, "ultra_pct": 0, "budget_pct": 40}
    assert result["current"]["overhead_pct"]["budget_pct"] == 60
    ultra = result["quota"]["ultra"]
    assert (ultra["gemini_remaining_pct"], ultra["5h_remaining_pct"], ultra["3p_remaining_pct"]) == (80, 60, 80)
    out = format_health(result)
    assert all(fragment in out for fragment in ("% Ultra", "% Codex", "нет оценки", "2026-11-28"))


@pytest.mark.parametrize(
    ("sessions", "minutes", "expected", "warns"),
    [
        (("w", "r"), 20, "R1 100%, ≥45м 0%", False),
        (("w", "r", "r2"), 20, "R1 0%, ≥45м 0%", True),
        (("w", "r"), 45, "R1 100%, ≥45м 20%", True),
        ((), 20, "R1 нет оценки, ≥45м 0%", False),
    ],
)
def test_digest_is_local_and_warns_only_at_threshold(tmp_path, sessions, minutes, expected, warns):
    journal = tmp_path / "tickets.jsonl"
    jsonl(journal, *(row for i in range(5) for row in ticket(str(i), NOW, minutes if i == 0 else 20, sessions)))
    code = (
        "import sys; from datetime import datetime; from metrics_health import session_digest; "
        "print(session_digest(now=datetime.fromisoformat(sys.argv[1]))); "
        "assert 'metrics_quota' not in sys.modules and 'metrics_cost' not in sys.modules"
    )
    result = subprocess.run(
        [sys.executable, "-X", "utf8", "-B", "-c", code, NOW.isoformat()],
        cwd=Path(__file__).parent,
        env={"HARNESS_METRICS_FILE": str(journal)},
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=True,
    )
    warning = " ⚠ проверь metrics.py health" if warns else ""
    assert result.stdout.strip() == f"Здоровье (7д): {expected}, simple 100% (n=5){warning}"


def test_digest_requires_five_recent_finishes(tmp_path):
    from metrics_health import session_digest

    journal = tmp_path / "tickets.jsonl"
    assert session_digest(journal, NOW) is None
    jsonl(journal, *(row for i in range(4) for row in ticket(str(i), NOW)), *ticket("old", NOW - timedelta(days=8)))
    assert session_digest(journal, NOW) is None
