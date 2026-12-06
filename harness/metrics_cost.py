"""Цена сессий Claude, Codex и Antigravity и кэш цен тикетов из транскриптов worker."""

from __future__ import annotations

import json
import os
import re
import sys
import time
from collections import Counter, defaultdict
from collections.abc import Callable
from datetime import datetime, timezone
from functools import cache
from itertools import chain
from pathlib import Path
from typing import TypeGuard

CODEX_IGNORED_PREFIXES = ("codex-auto-",)
CODEX_PRICES = {  # API на 2026-11-18, $ за 1M входных, кэшированных и выходных токенов
    "gpt-6.2-astra": (8, 0.40, 40),
    "gpt-6.2-sol": (2, 0.10, 10),
    "gpt-6.1-terra": (1, 0.05, 5),
}
ANTIGRAVITY_PRICES = {  # Standard API на 2026-11, $ за 1M входных, кэшированных и выходных токенов
    "gemini-4-neon": (3.0, 0.15, 15.0),
    "gemini-4-hydrogen": (1.5, 0.075, 7.5),
}
GEMINI_PRICES = ANTIGRAVITY_PRICES
CACHE_NAME = "costs.jsonl"
CLOSED_AFTER_SECONDS = 24 * 3600
SHELL_TOOLS = ("Bash", "PowerShell")
SESSION_RE = re.compile(r"[\w-]+")
START_RE = re.compile(r"metrics\.py[\"']?\s+start\b")
TICKET_RE = re.compile(r"--ticket[= ]+[\"']?([\w.\-]+)")
PROJECT_RE = re.compile(r"--project[= ]+[\"']?([\w.\-]+)")
AGY_TRANSCRIPT = ".system_generated/logs/transcript.jsonl"
AGY_PROFILES = "*/antigravity-acp/brain"


def transcripts_root() -> Path:
    override = os.environ.get("HARNESS_TRANSCRIPTS_DIR")
    return Path(override) if override else Path.home() / ".claude" / "projects"


def codex_root() -> Path:
    override = os.environ.get("HARNESS_CODEX_SESSIONS_DIR")
    home = os.environ.get("CODEX_HOME")
    return Path(override) if override else (Path(home) if home else Path.home() / ".codex") / "sessions"


def antigravity_root() -> Path:
    override = os.environ.get("HARNESS_ANTIGRAVITY_BRAIN_DIR")
    return Path(override) if override else Path.home() / ".t3" / "userdata" / "providers" / "antigravity"


def _rows(path: Path, *markers: bytes, open_file=open):
    try:
        with open_file(path, "rb") as fh:
            for line in (line for line in fh if any(marker in line for marker in markers)):
                try:
                    row = json.loads(line.decode("utf-8", errors="replace"))
                except json.JSONDecodeError:
                    continue
                if isinstance(row, dict):
                    yield row
    except OSError:
        return


def _advisor_calls(row: dict) -> tuple[str, int] | None:
    message = row.get("message")
    if row.get("type") != "assistant" or not isinstance(message, dict):
        return None
    usage = message.get("usage")
    if not isinstance(usage, dict) or not isinstance(iterations := usage.get("iterations"), list):
        return None
    calls = sum(1 for item in iterations if isinstance(item, dict) and item.get("type") == "advisor_message")
    return str(message.get("id") or row.get("uuid")), calls


def session_cost(path) -> dict | None:
    """Цена сессии по последней `cost-state`; None — записи нет."""
    state = None
    advisor: dict[str, int] = {}
    for row in _rows(Path(path), b'"cost-state"', b'"advisor_message"'):
        if row.get("type") == "cost-state":
            state = row
        elif found := _advisor_calls(row):
            advisor[found[0]] = found[1]
    if state is None or not isinstance(state.get("totalCostUSD"), (int, float)):
        return None
    if not isinstance(usage := state.get("modelUsage"), dict):
        usage = {}
    by_model = {
        model: float(item["costUSD"])
        for model, item in usage.items()
        if isinstance(item, dict) and isinstance(item.get("costUSD"), (int, float))
    }
    return {"cost_usd": float(state["totalCostUSD"]), "by_model": by_model, "advisor_calls": sum(advisor.values())}


def find_session(projects_root, session_id: str) -> Path | None:
    if not SESSION_RE.fullmatch(session_id):
        return None
    return next(iter(sorted(Path(projects_root).glob(f"*/{session_id}.jsonl"))), None)


def _is_token_count(value: object) -> TypeGuard[int | float]:
    return type(value) in (int, float)


def _codex_model_prices(model: object) -> tuple[float, float, float] | str | None:
    if isinstance(model, str):
        if model.startswith(CODEX_IGNORED_PREFIXES):
            return None
        if model in CODEX_PRICES:
            return CODEX_PRICES[model]
    return f"нет прайса для модели {model or 'без имени'}"


def _codex_cost(path: Path, *, include: Callable[[dict], bool] | None = None) -> dict | str:
    by_model = defaultdict(float)
    model = None
    previous_total_usage = None
    open_file = open
    if path.suffix == ".zst":
        try:
            from compression import zstd
        except ImportError:
            return "нужен Python 3.14 для .zst"
        open_file = zstd.open
    for row in _rows(path, b'"turn_context"', b'"token_count"', open_file=open_file):
        if not isinstance(payload := row.get("payload"), dict):
            continue
        if row.get("type") == "turn_context":
            model = payload.get("model")
        elif row.get("type") == "event_msg" and payload.get("type") == "token_count":
            if not isinstance(info := payload.get("info"), dict):
                continue
            if (total_usage := info.get("total_token_usage")) is not None and total_usage == previous_total_usage:
                continue
            if not isinstance(usage := info.get("last_token_usage"), dict):
                continue
            input_tokens, output_tokens = usage.get("input_tokens"), usage.get("output_tokens")
            cached = usage.get("cached_input_tokens", 0)
            if not (_is_token_count(input_tokens) and _is_token_count(output_tokens) and _is_token_count(cached)):
                continue
            previous_total_usage = total_usage
            if include is not None and not include(row):
                continue
            prices = _codex_model_prices(model)
            if prices is None:
                continue
            if isinstance(prices, str):
                return prices
            input_price, cache_price, output_price = prices
            input_cost = (input_tokens - cached) * input_price + cached * cache_price
            by_model[model] += (input_cost + output_tokens * output_price) / 1_000_000
    return {"cost_usd": sum(by_model.values()), "by_model": dict(by_model), "advisor_calls": 0}


def _find_antigravity_session(root: Path, session: str) -> Path | None:
    transcript = f"{session}/{AGY_TRANSCRIPT}"
    if (direct := root / transcript).is_file():
        return direct
    paths = sorted(root.glob(f"{AGY_PROFILES}/{transcript}"))
    return next((path for path in paths if path.is_file()), None)


def _antigravity_model(model: object) -> str:
    return re.sub(r"-(low|medium|high|xhigh)$", "", model) if isinstance(model, str) else ""


def _antigravity_cost(path: Path, *, include: Callable[[dict], bool] | None = None) -> dict | str:
    by_model = defaultdict(float)
    for row in _rows(path, b'"PLANNER_RESPONSE"'):
        if row.get("type") != "PLANNER_RESPONSE" or (include is not None and not include(row)):
            continue
        model = _antigravity_model(row.get("model"))
        if model not in GEMINI_PRICES:
            return f"нет прайса для модели {model or 'без имени'}"
        input_tokens, output_tokens = row.get("input_tokens"), row.get("output_tokens")
        cached = row.get("cache_read_tokens", 0)
        if not (_is_token_count(input_tokens) and _is_token_count(output_tokens) and _is_token_count(cached)):
            continue
        input_price, cache_price, output_price = GEMINI_PRICES[model]
        # Antigravity записывает некэшированный вход и чтение кэша отдельными счётчиками.
        input_cost = input_tokens * input_price + cached * cache_price
        by_model[model] += (input_cost + output_tokens * output_price) / 1_000_000
    return {"cost_usd": sum(by_model.values()), "by_model": dict(by_model), "advisor_calls": 0}


def _find_codex_session(root: Path, session: str) -> Path | None:
    archive = root.parent / "archived_sessions"
    for extension in (".jsonl", ".jsonl.zst"):
        pattern = f"rollout-*-{session}{extension}"
        if path := next(root.rglob(pattern), None) or next(archive.glob(pattern), None):
            return path
    return None


def _session_price(
    session: str, claude_root: Path, codex_root: Path, agy_root: Path | None, *, index: dict | None = None
) -> tuple[dict | str, str]:
    if not isinstance(session, str) or not SESSION_RE.fullmatch(session):
        return f"некорректный id сессии {session!r}", "missing"
    if index is not None:
        provider, path = index.get(os.path.normcase(session), ("missing", None))
    else:
        for provider, root, find in (
            ("claude", claude_root, find_session),
            ("codex", codex_root, _find_codex_session),
            ("antigravity", agy_root, _find_antigravity_session),
        ):
            if root is not None and (path := find(root, session)) is not None:
                break
        else:
            path = None
    if path is None:
        return f"сессия {session} не найдена", "missing"
    cost = {"claude": session_cost, "codex": _codex_cost, "antigravity": _antigravity_cost}[provider](path)
    return cost if cost is not None else f"нет cost-state для {session}", provider


def session_usd(sid: str, claude_root: Path, codex_root: Path, agy_root: Path | None) -> tuple[float | None, str]:
    """Цена и провайдер найденной сессии. У сессии без цены сохраняется провайдер."""
    cost, provider = _session_price(sid, claude_root, codex_root, agy_root)
    return (None if isinstance(cost, str) else cost["cost_usd"]), provider


def sessions_cost(ids: list[str], claude_root: Path, codex_root: Path, agy_root: Path | None = None) -> dict:
    return _sum_sessions(ids, lambda sid: _session_price(sid, claude_root, codex_root, agy_root))


def _sum_sessions(ids, price: Callable, *, include_provider: bool = False) -> dict:
    total, advisor_calls, by_model, by_provider = 0.0, 0, Counter(), Counter()
    seen = set()
    for session in ids:
        if isinstance(session, str) and session in seen:
            continue
        cost, provider = price(session)
        if isinstance(cost, str):
            return {"missing": cost}
        seen.add(session)
        total += cost["cost_usd"]
        by_provider[provider] += cost["cost_usd"]
        by_model.update(cost["by_model"])
        advisor_calls += cost["advisor_calls"]
    cost = {"cost_usd": total, "by_model": dict(by_model), "advisor_calls": advisor_calls}
    return cost | {"by_provider": dict(by_provider)} if include_provider else cost


def _session_index(wanted: set[str], claude: Path, codex: Path, agy: Path | None) -> dict[str, tuple[str, Path]]:
    index = {}
    for path in sorted(claude.glob("*/*.jsonl")):
        index.setdefault(os.path.normcase(path.stem), ("claude", path))
    plain, compressed = {}, {}
    for path in chain(codex.rglob("rollout-*"), (codex.parent / "archived_sessions").glob("rollout-*")):
        name, ext, tail = os.path.normcase(path.name).rpartition(".jsonl")
        if not ext or tail not in ("", ".zst"):
            continue
        # A rollout prefix and a session ID can both contain hyphens.
        _, _, sid = name.removeprefix("rollout-").partition("-")
        while sid:
            if sid in wanted:
                (compressed if tail else plain).setdefault(sid, ("codex", path))
            _, _, sid = sid.partition("-")
    index = compressed | plain | index
    if agy is not None:
        paths = sorted(agy.glob(f"*/{AGY_TRANSCRIPT}")) + sorted(agy.glob(f"{AGY_PROFILES}/*/{AGY_TRANSCRIPT}"))
        for path in filter(Path.is_file, paths):
            index.setdefault(os.path.normcase(path.parents[2].name), ("antigravity", path))
    return index


def deduped_window_costs(
    ticket_sessions: dict[tuple[str, str], list[str]], claude_root: Path, codex_root: Path, agy_root: Path | None
) -> dict[tuple[str, str], dict]:
    ticket_counts = Counter(session for ids in ticket_sessions.values() for session in set(ids))
    exclusive_ids = {sid for sid, count in ticket_counts.items() if count == 1}
    wanted = {os.path.normcase(sid) for sid in exclusive_ids if isinstance(sid, str) and SESSION_RE.fullmatch(sid)}
    index = _session_index(wanted, Path(claude_root), codex_root, agy_root) if wanted else {}

    @cache
    def price(sid):
        return _session_price(sid, claude_root, codex_root, agy_root, index=index)

    result = {}
    for ticket, ids in ticket_sessions.items():
        exclusive = dict.fromkeys(session for session in ids if session in exclusive_ids)
        cost = _sum_sessions(exclusive, price, include_provider=True) if exclusive else {}
        result[ticket] = {**cost, "shared_sessions_excluded": len(set(ids)) - len(exclusive)}
    return result


def _started(path: Path) -> set[tuple[str, str]]:
    tickets = set()
    for row in _rows(path, b"metrics.py"):
        message = row.get("message")
        content = message.get("content") if isinstance(message, dict) else None
        if row.get("type") != "assistant" or not isinstance(content, list):
            continue
        for item in content:
            if not isinstance(item, dict) or item.get("type") != "tool_use" or item.get("name") not in SHELL_TOOLS:
                continue
            command = (item.get("input") or {}).get("command") if isinstance(item.get("input"), dict) else None
            if not isinstance(command, str) or not START_RE.search(command):
                continue
            project, ticket = PROJECT_RE.search(command), TICKET_RE.search(command)
            if project and ticket:
                tickets.add((project.group(1), ticket.group(1)))
    return tickets


def find_by_start(projects_root) -> dict[tuple[str, str], list[Path]]:
    """Сессии, стартовавшие тикет: один проход по транскриптам и субагентам."""
    root = Path(projects_root)
    found: dict[tuple[str, str], list[Path]] = {}
    for path in sorted([*root.glob("*/*.jsonl"), *root.glob("*/*/subagents/*.jsonl")]):
        for key in _started(path):
            found.setdefault(key, []).append(path)
    return found


def _append(path: Path, rows: list[dict]) -> None:
    if not rows:
        return
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("a", encoding="utf-8", newline="\n") as fh:
            fh.writelines(json.dumps(row, ensure_ascii=False) + "\n" for row in rows)
    except OSError as exc:
        print(f"metrics: кэш цены не записан ({path}): {exc}", file=sys.stderr)


def _age_seconds(start: dict, paths: list[Path]) -> float:
    try:
        if paths:
            return time.time() - max(path.stat().st_mtime for path in paths)
        text = str(start.get("ts"))
        stamp = datetime.fromisoformat(text[:-1] + "+00:00" if text.endswith(("Z", "z")) else text)
        stamp = stamp if stamp.tzinfo else stamp.replace(tzinfo=timezone.utc)
        return (datetime.now(timezone.utc) - stamp).total_seconds()
    except (OSError, ValueError):
        return 0.0


def _resolve(start: dict, paths: list[Path], ambiguous: bool) -> dict | None:
    row = {"project": start.get("project"), "ticket": start.get("ticket"), "start_ts": start.get("ts")}
    if ambiguous:
        return row | {"unpriced": "ambiguous"}
    if paths and (cost := session_cost(paths[0])) is not None:
        return row | {"session": paths[0].stem} | cost
    if _age_seconds(start, paths) < CLOSED_AFTER_SECONDS:
        return None
    if not paths:
        return row | {"unpriced": "no-transcript"}
    return row | {"unpriced": "no-cost-state", "path": str(paths[0]), "mtime": _mtime(paths[0])}


def _mtime(path: Path) -> float | None:
    try:
        return path.stat().st_mtime
    except OSError:
        return None


def _reopened(row: dict) -> list[Path] | None:
    if row.get("unpriced") == "no-cost-state" and isinstance(name := row.get("path"), str):
        path = Path(name)
        if (mtime := _mtime(path)) is not None and mtime != row.get("mtime"):
            return [path]
    return None


def prices(starts: list[dict], cache_path, projects_root) -> dict[tuple, dict]:
    """Цена тикетов по их start: из кэша, иначе из транскриптов с дописью в кэш."""
    cache_path, root = Path(cache_path), Path(projects_root)
    cache = {(row.get("project"), row.get("ticket"), row.get("start_ts")): row for row in _rows(cache_path, b"{")}
    result: dict[tuple, dict] = {}
    pending: list[tuple[dict, list[Path] | None]] = []
    for start in starts:
        row = cache.get((start.get("project"), start.get("ticket"), start.get("ts")))
        if row is None:
            pending.append((start, None))
        elif row.get("cost_usd") is not None:
            result[(row["project"], row["ticket"])] = row
        elif (reopened := _reopened(row)) is not None:
            pending.append((start, reopened))
    scan = None
    new_rows = []
    for start, known in pending:
        session = start.get("session")
        if known is None and not (isinstance(session, str) and session):
            if scan is None:
                print(f"metrics: цена тикетов — читаю транскрипты {root}", file=sys.stderr)
                scanned = find_by_start(root)
                scan = scanned, Counter(chain.from_iterable(scanned.values()))
            paths = scan[0].get((start.get("project"), start.get("ticket")), [])
            ambiguous = len(paths) > 1 or any(scan[1][path] > 1 for path in paths)
        else:
            path = known[0] if known else find_session(root, str(session))
            if path is None:
                continue  # файл сессии ищется заново на каждом report: это один glob, не проход
            paths, ambiguous = [path], len(_started(path)) > 1
        row = _resolve(start, paths, ambiguous)
        if row is None:
            continue
        new_rows.append(row)
        if row.get("cost_usd") is not None:
            result[(row["project"], row["ticket"])] = row
    _append(cache_path, new_rows)
    return result
