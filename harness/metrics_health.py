"""KPI завершённых тикетов и локальный дайджест для карточки старта."""

from __future__ import annotations

import json
import os
import re
from collections import Counter, defaultdict
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from math import isfinite
from pathlib import Path
from typing import TypedDict, Unpack

if __package__:
    from ._common import state_dir
else:
    from _common import state_dir

BASELINE = datetime(2026, 11, 23, tzinfo=timezone.utc)
LANES = ("simple", "ordinary", "complex")
DEBT = re.compile(r"stage[0-4](?!\d)|wave[6-9](?!\d)|cleanup|prune|modularize|consolidate|boundary|refactor|w[12]-")
FIXES = re.compile(r"post-approval|remarks-|tails|fix-|fix_")
OVERHEAD = {"arch_debt", "fixes"}


class _HealthInputs(TypedDict, total=False):
    claude_root: str | Path | None
    codex_root: str | Path | None
    agy_root: str | Path | None
    cache_path: str | Path | None
    runner: Callable | None
    price_window: Callable | None
    price_session: Callable | None
    now: datetime | None


@dataclass
class _Ticket:
    project: str
    name: str
    finished: datetime
    minutes: float
    lane: str | None
    sessions: list[str]
    cost_sessions: list[str]
    kind: str

    @property
    def key(self) -> tuple[str, str]:
        return self.project, self.name


def _kind(name: str) -> str:
    if name.endswith("-arch") or name.startswith("arch-"):
        return "arch_gate"
    if DEBT.search(name):
        return "arch_debt"
    return "fixes" if FIXES.search(name) else "feature"


def _utc(stamp: datetime) -> datetime:
    return stamp.astimezone(timezone.utc) if stamp.tzinfo else stamp.replace(tzinfo=timezone.utc)


def _journal() -> Path:
    override = os.environ.get("HARNESS_METRICS_FILE")
    return Path(override) if override else state_dir() / "metrics" / "tickets.jsonl"


def _event(line: str) -> tuple[dict, datetime] | None:
    try:
        row = json.loads(line)
        if isinstance(row, dict) and all(isinstance(row.get(f), str) for f in ("ts", "event", "project", "ticket")):
            stamp = row["ts"]
            return row, _utc(datetime.fromisoformat(stamp[:-1] + "+00:00" if stamp.endswith(("z", "Z")) else stamp))
    except (ValueError, OverflowError):
        pass
    return None


def _read_events(path: Path) -> Iterator[tuple[dict, datetime]]:
    try:
        with path.open(encoding="utf-8", errors="replace") as stream:
            for line in stream:
                if (event := _event(line)) is not None:
                    yield event
    except OSError:
        return


def _ticket(start: dict, started: datetime, finish: dict, finished: datetime) -> _Ticket:
    raw_ids = finish.get("sessions")
    sessions = [sid for sid in raw_ids if isinstance(sid, str) and sid] if isinstance(raw_ids, list) else []
    legacy_id = start.get("session")
    cost_sessions = [legacy_id] if "sessions" not in finish and isinstance(legacy_id, str) and legacy_id else sessions
    extra = start.get("spec_min")
    spec_min = extra if isinstance(extra, (int, float)) and isfinite(extra) and extra > 0 else 0
    minutes = (finished - started).total_seconds() / 60 + spec_min
    return _Ticket(
        start["project"],
        start["ticket"],
        finished,
        minutes,
        start.get("lane"),
        sessions,
        cost_sessions,
        _kind(start["ticket"]),
    )


def _tickets(path: Path, now: datetime) -> list[_Ticket]:
    starts, finished = {}, {}
    for row, stamp in _read_events(path):
        if stamp > now:
            continue
        key = row["project"], row["ticket"]
        if row["event"] == "start":
            starts[key] = row, stamp
            finished.pop(key, None)
        elif row["event"] == "finish" and key in starts:
            start, started = starts[key]
            if stamp >= started:
                finished[key] = _ticket(start, started, row, stamp)
    return list(finished.values())


def _pct(number: float, total: float) -> float | None:
    return 100 * number / total if total else None


def _r1(reviewed: list[_Ticket]) -> float | None:
    return _pct(sum(len(ticket.sessions) == 2 for ticket in reviewed), len(reviewed))


def _time_stats(tickets: list[_Ticket]) -> dict:
    reviewed = [ticket for ticket in tickets if len(ticket.sessions) >= 2]
    by_project = defaultdict(list)
    for ticket in reviewed:
        by_project[ticket.project].append(ticket)
    total_minutes = sum(ticket.minutes for ticket in tickets)
    lanes = {}
    for lane in LANES:
        selected = [ticket for ticket in tickets if ticket.lane == lane]
        lanes[lane] = {
            "count_pct": _pct(len(selected), len(tickets)),
            "time_pct": _pct(sum(ticket.minutes for ticket in selected), total_minutes),
        }
    return {
        "n": len(tickets),
        "r1_pct": _r1(reviewed),
        "by_project": {name: _r1(rows) for name, rows in sorted(by_project.items()) if len(rows) >= 3},
        "long_45m_pct": _pct(sum(45 <= ticket.minutes < 600 for ticket in tickets), len(tickets)),
        "lanes_pct": lanes,
        "overhead_pct": {"time_pct": _pct(sum(t.minutes for t in tickets if t.kind in OVERHEAD), total_minutes)},
    }


def _subscription(usd: float | None, quota: dict) -> float | None:
    rate = quota["usd_per_pct"]
    return usd / rate if usd is not None and rate else None


def _price_stats(tickets: list[_Ticket], priced: dict, provider_cost: dict, quota: dict) -> dict:
    gate = [ticket.key for ticket in tickets if ticket.kind == "arch_gate"]
    overhead_usd = sum(priced.get(ticket.key, 0) for ticket in tickets if ticket.kind in OVERHEAD)
    total_usd = sum(priced.values())
    gate_prices = [priced[key] for key in gate if key in priced]
    gate_usd = sum(gate_prices) if gate_prices or not gate else None

    def provider_pct(provider: str, plan: str, keys, count: int) -> float | None:
        usd = (
            sum(provider_cost[key].get(provider, 0.0) for key in keys if key in provider_cost) / count
            if count
            else None
        )
        return _subscription(usd, quota[plan])

    return {
        "avg_cost_usd": total_usd / len(priced) if priced else None,
        "avg_codex_pct": provider_pct("codex", "codex", priced, len(priced)),
        "avg_ultra_pct": provider_pct("antigravity", "ultra", priced, len(priced)),
        "arch_gate": {
            "count": len(gate),
            "usd": gate_usd,
            "codex_pct": provider_pct("codex", "codex", gate, int(gate_usd is not None)),
            "ultra_pct": provider_pct("antigravity", "ultra", gate, int(gate_usd is not None)),
            "budget_pct": _pct(gate_usd, total_usd) if gate_usd is not None else None,
        },
        "overhead_budget_pct": _pct(overhead_usd, total_usd),
    }


def _window(tickets: list[_Ticket], roots: tuple, quota: dict, price_window: Callable, price_session: Callable) -> dict:
    sessions = {ticket.key: ticket.cost_sessions for ticket in tickets}
    costs = price_window(sessions, *roots)
    priced = {key: cost["cost_usd"] for key, cost in costs.items() if "cost_usd" in cost}
    appearances = None
    by_provider = {}
    # Имена моделей в cost-state не определяют, по какой подписке прошла сессия.
    for key in priced if any(plan["usd_per_pct"] for plan in quota.values()) else ():
        if isinstance(amounts := costs[key].get("by_provider"), dict):
            by_provider[key] = amounts
            continue
        if appearances is None:
            appearances = Counter(sid for ids in sessions.values() for sid in set(ids))
        amounts = Counter()
        for sid in dict.fromkeys(sessions[key]):
            if appearances[sid] == 1:
                usd, provider = price_session(sid, *roots)
                if usd is not None:
                    amounts[provider] += usd
        by_provider[key] = amounts
    result = _time_stats(tickets)
    prices = _price_stats(tickets, priced, by_provider, quota)
    result["overhead_pct"]["budget_pct"] = prices.pop("overhead_budget_pct")
    return result | prices


def _bounds(now: datetime, since: str | date | None, window_days: int) -> tuple[datetime, datetime]:
    if since is not None:
        day = date.fromisoformat(since) if isinstance(since, str) else since
        return datetime.combine(day, datetime.min.time(), timezone.utc), BASELINE
    if window_days < 1:
        raise ValueError("window_days должен быть положительным")
    duration = timedelta(days=window_days)
    return now - duration, now - 2 * duration


def compute_health(
    journal_path: str | Path,
    since: str | date | None = None,
    window_days: int = 7,
    refresh_quota: bool = False,
    **inputs: Unpack[_HealthInputs],
) -> dict:
    """Сравнить завершённые тикеты в двух окнах UTC и прочитать текущие квоты."""
    if __package__:
        from . import metrics_cost, metrics_quota
    else:
        import metrics_cost
        import metrics_quota

    now = _utc(inputs.get("now") or datetime.now(timezone.utc))
    start, previous_start = _bounds(now, since, window_days)
    journal = Path(journal_path)
    claude = Path(inputs.get("claude_root") or metrics_cost.transcripts_root())
    codex = Path(inputs.get("codex_root") or metrics_cost.codex_root())
    if (codex / "sessions").is_dir():
        codex = codex / "sessions"
    agy = Path(inputs.get("agy_root") or metrics_cost.antigravity_root())
    quota = metrics_quota.calibrate_quota(
        codex,
        agy,
        inputs.get("cache_path") or journal.parent / metrics_quota.CACHE_NAME,
        refresh=refresh_quota,
        runner=inputs.get("runner"),
        now=now.timestamp(),
    )
    ultra = quota["ultra"]
    ultra.update(
        gemini_remaining_pct=ultra["remaining_percent"],
        **{"5h_remaining_pct": ultra["five_hour_remaining"], "3p_remaining_pct": ultra["third_party_remaining"]},
    )
    tickets = _tickets(journal, now)
    result = {"quota": quota}
    for label, lower, upper in (("current", start, now), ("previous", previous_start, start)):
        selected = [t for t in tickets if lower <= t.finished <= upper and (label == "current" or t.finished < upper)]
        result[label] = _window(
            selected,
            (claude, codex, agy),
            quota,
            inputs.get("price_window") or metrics_cost.deduped_window_costs,
            inputs.get("price_session") or metrics_cost.session_usd,
        ) | {"start": lower.isoformat(), "end": upper.isoformat()}
    return result


def _number(value: float | None, unit: str, precision: int = 1) -> str:
    return "нет оценки" if value is None else f"{value:.{precision}f}{unit}"


def _compare(current, previous, unit="%", precision=1) -> str:
    left, right = _number(current, unit, precision), _number(previous, unit, precision)
    if current is None or previous is None:
        return f"{left} ← {right}"
    delta_unit = " п.п." if unit == "%" else unit
    return f"{left} ← {right} ({current - previous:+.{precision}f}{delta_unit})"


def format_health(data: dict) -> str:
    """Текущие и предыдущие значения и их разница."""
    current, previous, quota = data["current"], data["previous"], data["quota"]
    lines = [
        f"Здоровье за {current['start'][:10]}–{current['end'][:10]} (n={current['n']})",
        f"Сравнение с {previous['start'][:10]}–{previous['end'][:10]} (n={previous['n']})",
        f"R1 {_compare(current['r1_pct'], previous['r1_pct'])}",
    ]
    for name in sorted(current["by_project"].keys() | previous["by_project"].keys()):
        lines.append(f"  {name} {_compare(current['by_project'].get(name), previous['by_project'].get(name))}")
    lines.append(f"≥45м {_compare(current['long_45m_pct'], previous['long_45m_pct'])}")
    for key, label, unit in (
        ("avg_cost_usd", "Средняя цена", " $"),
        ("avg_ultra_pct", "% Ultra на тикет", "%"),
        ("avg_codex_pct", "% Codex на тикет", "%"),
    ):
        lines.append(f"{label} {_compare(current[key], previous[key], unit, precision=2)}")
    for lane in LANES:
        left, right = current["lanes_pct"][lane], previous["lanes_pct"][lane]
        lines.append(
            f"{lane} · тикеты {_compare(left['count_pct'], right['count_pct'])}, "
            f"время {_compare(left['time_pct'], right['time_pct'])}"
        )
    left, right = current["overhead_pct"], previous["overhead_pct"]
    lines.append(
        f"Доработки и техдолг · бюджет {_compare(left['budget_pct'], right['budget_pct'])}, "
        f"время {_compare(left['time_pct'], right['time_pct'])}"
    )
    left, right = current["arch_gate"], previous["arch_gate"]
    gate = [
        ("число", "count", "", 0),
        ("цена", "usd", " $", 2),
        ("% Codex", "codex_pct", "%", 2),
        ("% Ultra", "ultra_pct", "%", 2),
        ("доля бюджета", "budget_pct", "%", 1),
    ]
    lines.append(
        "Архитектурные проверки · "
        + ", ".join(
            f"{label} {_compare(left[key], right[key], unit, precision)}" for label, key, unit, precision in gate
        )
    )
    codex, ultra = quota["codex"], quota["ultra"]
    lines.append(
        f"Codex Pro $100 · расход {_number(codex['used_percent'], '%')}, 1% = {_number(codex['usd_per_pct'], ' $', 2)}"
    )
    lines.append(
        f"Antigravity Ultra $200 · остаток Gemini {_number(ultra['gemini_remaining_pct'], '%')}, "
        f"5ч {_number(ultra['5h_remaining_pct'], '%')}, 3p {_number(ultra['3p_remaining_pct'], '%')}, "
        f"1% = {_number(ultra['usd_per_pct'], ' $', 2)}"
    )
    return "\n".join(lines)


def session_digest(journal: str | Path | None = None, now: datetime | None = None) -> str | None:
    now = _utc(now or datetime.now(timezone.utc))
    start = now - timedelta(days=7)
    tickets = [
        ticket
        for ticket in _tickets(Path(journal) if journal is not None else _journal(), now)
        if ticket.finished >= start
    ]
    if len(tickets) < 5:
        return None
    stats = _time_stats(tickets)
    r1, long = stats["r1_pct"], stats["long_45m_pct"]
    simple = stats["lanes_pct"]["simple"]["count_pct"]
    warning = " ⚠ проверь metrics.py health" if long > 12 or (r1 is not None and r1 < 40) else ""
    return (
        f"Здоровье (7д): R1 {_number(r1, '%', 0)}, ≥45м {_number(long, '%', 0)}, "
        f"simple {_number(simple, '%', 0)} (n={len(tickets)}){warning}"
    )
