"""Проверки квот по локальным транскриптам и ответам CLI."""

import json
import subprocess
from datetime import datetime, timezone

import metrics_quota
import pytest

RESET_ISO = "2026-12-07T08:00:00Z"
RESET = int(datetime.fromisoformat(RESET_ISO).timestamp())
START = RESET - 7 * 86400


def jsonl(path, *rows):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join((r if isinstance(r, str) else json.dumps(r)) + "\n" for r in rows), encoding="utf-8")


def quota(ts, used, *, reset=RESET, slot="secondary", minutes=10080):
    return {
        "type": "event_msg",
        "timestamp": datetime.fromtimestamp(ts, timezone.utc).isoformat(),
        "payload": {
            "type": "token_count",
            "rate_limits": {
                "plan_type": "prolite",
                "primary": {"window_minutes": 300},
                slot: {"window_minutes": minutes, "used_percent": used, "resets_at": reset},
            },
        },
    }


def usage(*, weekly=0.75):
    return {
        "command": {
            "data": {
                "groups": [
                    {"buckets": [{"id": "gemini-weekly", "remaining_fraction": weekly, "reset_time": RESET_ISO}]},
                    {
                        "buckets": [
                            {"id": "gemini-5h", "remaining_fraction": 0.5},
                            {"id": "3p-weekly", "remaining_fraction": 0, "reset_time": "1970-01-01T00:00:00Z"},
                        ]
                    },
                ]
            }
        }
    }


def test_codex_reads_latest_event_in_active_and_archived_sessions(tmp_path, monkeypatch):
    monkeypatch.setenv("CODEX_HOME", str(tmp_path))
    monkeypatch.delenv("HARNESS_CODEX_SESSIONS_DIR", raising=False)
    jsonl(tmp_path / "sessions/2026/12/rollout-active.jsonl", quota(START + 1, 7), "{broken")
    jsonl(tmp_path / "archived_sessions/rollout-done.jsonl", quota(START + 2, 20, slot="primary", minutes=10081))
    jsonl(tmp_path / "sessions/rollout-opaque.jsonl.zst", quota(START + 3, 60))
    assert metrics_quota.load_codex_weekly() == {
        "used_percent": 20.0,
        "resets_at": RESET,
        "window_start_ts": START,
        "plan_type": "prolite",
    }


def test_codex_override_and_latest_event_without_weekly_slot(tmp_path, monkeypatch):
    override = tmp_path / "elsewhere" / "sessions"
    monkeypatch.setenv("CODEX_HOME", str(tmp_path))
    monkeypatch.setenv("HARNESS_CODEX_SESSIONS_DIR", str(override))
    jsonl(tmp_path / "sessions/rollout-home.jsonl", quota(START + 3, 25))
    jsonl(override / "rollout-custom.jsonl", quota(START, 17), quota(START + 1, 50, minutes=300))
    assert metrics_quota.load_codex_weekly() is None


def test_ultra_caches_refreshes_and_falls_back(tmp_path):
    cache = tmp_path / "metrics" / "quota.jsonl"
    calls = []

    def run(args, **opts):
        calls.append((args, opts))
        if len(calls) == 3:
            raise subprocess.TimeoutExpired(args, 15)
        return subprocess.CompletedProcess(args, 0, json.dumps(usage(weekly=0.75 if len(calls) == 1 else 0.5)))

    first = metrics_quota.load_ultra_quota(cache, runner=run, now=START)
    assert first == {
        "ts": START,
        "used_percent": 25.0,
        "resets_at": RESET,
        "window_start_ts": START,
        "five_hour_remaining": 50.0,
        "third_party_remaining": 100.0,
    }
    with cache.open("a", encoding="utf-8") as fh:
        fh.write("{broken")
    assert metrics_quota.load_ultra_quota(cache, runner=run, now=START + 1) == first
    refreshed = metrics_quota.load_ultra_quota(cache, refresh=True, runner=run, now=START + 2)
    assert refreshed is not None
    assert refreshed["used_percent"] == 50
    assert metrics_quota.load_ultra_quota(cache, runner=run, now=START + 3602) == refreshed
    assert len(calls) == 3
    assert calls[0][0][1:] == ["usage", "--json"]
    assert calls[0][1] == {"capture_output": True, "text": True, "timeout": 15}


@pytest.mark.parametrize("returncode, stdout", [(1, "{}"), (0, "{"), (0, "[]"), (0, '{"command":null}')])
def test_ultra_with_no_cache_returns_none_on_failed_cli(tmp_path, returncode, stdout):
    def run(args, **_):
        return subprocess.CompletedProcess(args, returncode, stdout)

    cache = tmp_path / "missing.jsonl"
    assert metrics_quota.load_ultra_quota(cache, runner=run, now=START) is None
    assert not cache.exists()


def priced_count(row, inp):
    row["payload"]["info"] = {
        "last_token_usage": {"input_tokens": inp, "output_tokens": 0},
        "total_token_usage": {"input_tokens": inp},
    }
    return row


def planner(ts):
    return {
        "type": "PLANNER_RESPONSE",
        "created_at": datetime.fromtimestamp(ts, timezone.utc).isoformat(),
        "model": "gemini-4-neon-high",
        "input_tokens": 1_000_000,
        "output_tokens": 0,
    }


def test_calibration_prices_only_the_current_windows(tmp_path):
    sessions, agy, cache = (tmp_path / name for name in ("sessions", "agy", "quota.jsonl"))
    jsonl(
        sessions / "rollout-demo.jsonl",
        {"type": "turn_context", "payload": {"model": "gpt-6.2-sol"}},
        priced_count(quota(START - 2, 90, reset=START), 500_000),
        priced_count(quota(START - 1, 5), 1_000_000),
        priced_count(quota(START + 1, 10, reset=START), 2_000_000),
        quota(START + 2, 20),
    )
    jsonl(
        agy / "profile/antigravity-acp/brain/s/.system_generated/logs/transcript.jsonl",
        planner(START - 1),
        planner(START),
    )

    def run(args, **_):
        return subprocess.CompletedProcess(args, 0, json.dumps(usage()))

    data = metrics_quota.calibrate_quota(sessions, agy, cache, runner=run, now=START + 2)
    assert data["codex"]["window_usd"] == pytest.approx(6.0)
    assert data["codex"]["usd_per_pct"] == pytest.approx(0.3)
    assert data["codex"]["remaining_percent"] == 80
    assert data["ultra"]["usd_per_pct"] == pytest.approx(0.12)
    assert data["ultra"]["third_party_remaining"] == 100


def test_calibration_with_no_measured_usage_has_no_estimate(tmp_path):
    sessions = tmp_path / "sessions"
    jsonl(
        sessions / "rollout-demo.jsonl",
        {"type": "turn_context", "payload": {"model": "gpt-6.2-sol"}},
        priced_count(quota(START, 0.5), 1_000_000),
    )

    def run(args, **_):
        return subprocess.CompletedProcess(args, 0, json.dumps(usage()))

    data = metrics_quota.calibrate_quota(sessions, tmp_path / "agy", tmp_path / "cache", runner=run, now=START)
    assert data["codex"]["window_usd"] == 2.0
    assert data["codex"]["usd_per_pct"] is None
    assert data["ultra"]["usd_per_pct"] is None
    assert data["codex"]["status"] == data["ultra"]["status"] == "нет оценки"
