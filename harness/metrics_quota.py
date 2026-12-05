"""Локальные снимки квот и калибровка API-цены одного процента."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import NotRequired, TypedDict, Unpack

if __package__:
    from . import metrics_cost
    from ._common import state_dir
else:
    import metrics_cost
    from _common import state_dir

WEEK_SECONDS = 7 * 86400
CACHE_NAME = "quota_snapshots.jsonl"


class QuotaSnapshot(TypedDict):
    used_percent: float
    resets_at: int
    window_start_ts: int
    plan_type: NotRequired[str | None]
    ts: NotRequired[float]
    five_hour_remaining: NotRequired[float | None]
    third_party_remaining: NotRequired[float | None]


class _CalibrationClock(TypedDict, total=False):
    now: float | None


def _object(value: object) -> dict:
    return value if isinstance(value, dict) else {}


def _array(value: object) -> list:
    return value if isinstance(value, list) else []


def _timestamp(value: object) -> float | None:
    if metrics_cost._is_token_count(value) and -1e12 < value < 1e12:
        return float(value)
    if isinstance(value, str):
        try:
            stamp = datetime.fromisoformat(value)
            return (stamp if stamp.tzinfo else stamp.replace(tzinfo=timezone.utc)).timestamp()
        except (ValueError, OverflowError, OSError):
            pass
    return None


def _percent(value: object, scale: int = 100) -> float | None:
    if metrics_cost._is_token_count(value) and 0 <= value <= scale:
        return float(value)
    return None


def _snapshot(used: float, reset: int) -> QuotaSnapshot:
    return {"used_percent": used, "resets_at": reset, "window_start_ts": reset - WEEK_SECONDS}


def _codex_paths(root: Path):
    if (root / "sessions").is_dir() or (root / "archived_sessions").is_dir():
        root = root / "sessions"
    archive = root if root.name == "archived_sessions" else root.parent / "archived_sessions"
    directories = (root,) if root == archive else (root, archive)
    seen = set()
    for directory in directories:
        for path in directory.rglob("rollout-*.jsonl"):
            if path.name not in seen:
                seen.add(path.name)
                yield path


def _rate_limits(row: dict) -> dict:
    payload = _object(row.get("payload"))
    if row.get("type") == "event_msg" and payload.get("type") == "token_count":
        return _object(payload.get("rate_limits"))
    return {}


def _weekly_slot(limits: dict, resets_at: int | None = None) -> QuotaSnapshot | None:
    for name in ("primary", "secondary"):
        slot = _object(limits.get(name))
        used, reset = _percent(slot.get("used_percent")), slot.get("resets_at")
        if slot.get("window_minutes") not in (10079, 10080, 10081) or type(reset) is not int or reset <= 0:
            continue
        if used is not None and (resets_at is None or reset == resets_at):
            return _snapshot(used, reset)
    return None


def _mtime(path: Path) -> float:
    try:
        return path.stat().st_mtime
    except OSError:
        return float("-inf")


def load_codex_weekly(codex_root=None) -> QuotaSnapshot | None:
    root = Path(codex_root) if codex_root is not None else metrics_cost.codex_root()
    latest, latest_ts = {}, float("-inf")
    for path in _codex_paths(root):
        fallback_ts = _mtime(path)
        for row in metrics_cost._rows(path, b'"rate_limits"'):
            limits = _rate_limits(row)
            ts = _timestamp(row.get("timestamp", row.get("ts")))
            ts = fallback_ts if ts is None else ts
            if limits and ts >= latest_ts:
                latest, latest_ts = limits, ts
    snapshot = _weekly_slot(latest)
    if snapshot is not None:
        plan = latest.get("plan_type")
        snapshot["plan_type"] = plan if isinstance(plan, str) else None
    return snapshot


def _latest_ultra(cache_path: Path) -> QuotaSnapshot | None:
    latest = None
    for row in metrics_cost._rows(cache_path, b"{"):
        reset, ts = row.get("resets_at"), _timestamp(row.get("ts"))
        used = _percent(row.get("used_percent"))
        if used is None or type(reset) is not int or reset <= 0 or ts is None:
            continue
        latest = _snapshot(used, reset)
        latest.update(
            ts=ts,
            five_hour_remaining=_percent(row.get("five_hour_remaining")),
            third_party_remaining=_percent(row.get("third_party_remaining")),
        )
    return latest


def _buckets(report: object) -> dict:
    data = _object(_object(_object(report).get("command")).get("data"))
    buckets = {}
    for group in _array(data.get("groups")):
        for entry in _array(_object(group).get("buckets")):
            bucket = _object(entry)
            name = bucket.get("id")
            if isinstance(name, str):
                buckets[name] = bucket
    return buckets


def _remaining(bucket: dict) -> float | None:
    fraction = _percent(bucket.get("remaining_fraction"), 1)
    return fraction * 100 if fraction is not None else None


def _ultra_snapshot(report: object, now: float) -> QuotaSnapshot | None:
    buckets = _buckets(report)
    weekly = buckets.get("gemini-weekly", {})
    fraction = _percent(weekly.get("remaining_fraction"), 1)
    reset = _timestamp(weekly.get("reset_time"))
    if fraction is None or reset is None or reset < 1:
        return None
    third_party = buckets.get("3p-weekly", {})
    snapshot = _snapshot((1 - fraction) * 100, int(reset))
    snapshot.update(
        ts=now,
        five_hour_remaining=_remaining(buckets.get("gemini-5h", {})),
        third_party_remaining=100.0 if _timestamp(third_party.get("reset_time")) == 0 else _remaining(third_party),
    )
    return snapshot


def _run_ultra(runner, now: float) -> QuotaSnapshot | None:
    try:
        executable = shutil.which("agy")
        if executable is None and runner is None:
            return None
        run = subprocess.run if runner is None else runner
        proc = run([executable or "agy", "usage", "--json"], capture_output=True, text=True, timeout=15)
        return _ultra_snapshot(json.loads(proc.stdout), now) if proc.returncode == 0 else None
    except Exception:  # noqa: BLE001
        # Ошибка CLI или поданного адаптера не должна лишать отчёт последнего снимка.
        return None


def _append_snapshot(cache_path: Path, snapshot: QuotaSnapshot) -> None:
    try:
        cache_path.parent.mkdir(parents=True, exist_ok=True)
        with cache_path.open("a+b") as fh:
            fh.seek(0, os.SEEK_END)
            needs_newline = False
            if fh.tell():
                fh.seek(-1, os.SEEK_END)
                needs_newline = fh.read(1) != b"\n"
            prefix = "\n" if needs_newline else ""
            fh.write((prefix + json.dumps(snapshot) + "\n").encode("utf-8"))
    except OSError:
        pass


def load_ultra_quota(
    cache_path: Path, refresh: bool = False, max_age_s: int = 3600, runner=None, now: float | None = None
) -> QuotaSnapshot | None:
    now = time.time() if now is None else now
    cached = _latest_ultra(cache_path)
    if not refresh and cached is not None and "ts" in cached and now - cached["ts"] < max_age_s:
        return cached
    snapshot = _run_ultra(runner, now)
    if snapshot is None:
        return cached
    _append_snapshot(cache_path, snapshot)
    return snapshot


def _since(row: dict, start: int) -> bool:
    ts = _timestamp(row.get("timestamp", row.get("created_at", row.get("ts"))))
    return ts is not None and ts >= start


def _codex_window(root: Path, snapshot: QuotaSnapshot) -> float:
    def included(row: dict) -> bool:
        return (
            _since(row, snapshot["window_start_ts"])
            or _weekly_slot(_rate_limits(row), snapshot["resets_at"]) is not None
        )

    return _sum_costs(metrics_cost._codex_cost(path, include=included) for path in _codex_paths(root))


def _ultra_window(root: Path, snapshot: QuotaSnapshot) -> float:
    def included(row: dict) -> bool:
        model = row.get("model")
        return (
            _since(row, snapshot["window_start_ts"])
            and metrics_cost._antigravity_model(model) in metrics_cost.GEMINI_PRICES
        )

    transcript = "*/.system_generated/logs/transcript.jsonl"
    paths = {}
    for pattern in (transcript, f"*/antigravity-acp/brain/{transcript}"):
        for path in sorted(root.glob(pattern)):
            paths.setdefault(path.parents[2].name, path)
    return _sum_costs(metrics_cost._antigravity_cost(path, include=included) for path in paths.values())


def _sum_costs(costs) -> float:
    return sum((cost["cost_usd"] for cost in costs if isinstance(cost, dict)), 0.0)


def _estimate(snapshot: QuotaSnapshot | None, window_usd: float) -> dict:
    used = snapshot["used_percent"] if snapshot else None
    estimate = window_usd / used if used is not None and used >= 1 and window_usd > 0 else None
    return {
        "resets_at": None,
        "window_start_ts": None,
        "five_hour_remaining": None,
        "third_party_remaining": None,
        **(snapshot or {}),
        "used_percent": used,
        "remaining_percent": 100 - used if used is not None else None,
        "window_usd": window_usd,
        "usd_per_pct": estimate,
        "status": "нет оценки" if estimate is None else None,
    }


def _quota_cache() -> Path:
    journal = os.environ.get("HARNESS_METRICS_FILE")
    return (Path(journal).parent if journal else state_dir() / "metrics") / CACHE_NAME


def calibrate_quota(
    codex_root=None, agy_root=None, cache_path=None, refresh=False, runner=None, **clock: Unpack[_CalibrationClock]
) -> dict:
    """Калибровка двух недельных квот по API-цене событий в их окнах."""
    codex_dir = Path(codex_root) if codex_root is not None else metrics_cost.codex_root()
    agy_dir = Path(agy_root) if agy_root is not None else metrics_cost.antigravity_root()
    codex = load_codex_weekly(codex_dir)
    ultra = load_ultra_quota(
        Path(cache_path) if cache_path is not None else _quota_cache(), refresh, runner=runner, **clock
    )
    return {
        "codex": _estimate(codex, _codex_window(codex_dir, codex) if codex is not None else 0.0),
        "ultra": _estimate(ultra, _ultra_window(agy_dir, ultra) if ultra is not None else 0.0),
    }
