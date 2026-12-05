"""Журнал метрик исполнителей: кто пишет код, сколько идёт тикет и фазы.

python -X utf8 -B ~/.harness/metrics.py start --project P --ticket T --lane ordinary --impl codex-sol-medium
python -X utf8 -B ~/.harness/metrics.py mark spec --project P --ticket T
python -X utf8 -B ~/.harness/metrics.py rework --reason selfcheck --project P --ticket T
python -X utf8 -B ~/.harness/metrics.py review --spec 1 --tests 0 --code 2 --reviewer 0 --project P --ticket T
python -X utf8 -B ~/.harness/metrics.py finish --verdict clean --base HEAD --cwd <worktree> --project P --ticket T
python -X utf8 -B ~/.harness/metrics.py report [--since YYYY-MM-DD] [--lane ...] [--no-cost]

Журнал — append-only JSONL: %LOCALAPPDATA%/harness/metrics/tickets.jsonl на Windows,
~/.local/state/harness/metrics/tickets.jsonl на других ОС; HARNESS_METRICS_FILE
переопределяет путь. Ключ тикета — (project, ticket), считается последний start.
Коды: 0 — успех, 2 — неверные аргументы (argparse).

report печатает средние по исполнителям и сравнения Opus xhigh с Sonnet или Opus
по зачётным тикетам. Правила сравнения — metrics_compare.py.
Колонка $ — цена сессий из finish --sessions или цена по транскрипту worker.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from datetime import date, datetime, timezone
from pathlib import Path

if __package__:
    from . import metrics_compare, metrics_cost
    from ._common import state_dir
else:
    import metrics_compare
    import metrics_cost
    from _common import state_dir

LANES = ("ordinary", "complex", "simple")
KEY_FIELDS = ("event", "project", "ticket")
CODEX_IMPLS = ("codex-sol-low", "codex-sol-medium", "codex-sol-high", "codex-sol-xhigh")
NEON_IMPLS = ("neon-low", "neon-medium", "neon-high", "neon-xhigh")
ANTIGRAVITY_IMPLS = NEON_IMPLS + ("hydrogen-low", "hydrogen-medium", "hydrogen-high")
SCORED_IMPLS = CODEX_IMPLS + ANTIGRAVITY_IMPLS
IMPLS = ("sonnet", "opus", "haiku", "opus-xhigh") + SCORED_IMPLS
PHASES = ("spec", "impl")
REASONS = ("selfcheck", "review")
CAUSES = ("spec", "tests", "code", "reviewer")
VERDICTS = ("clean", "open", "returned")

REPORT_PAIRS = {"ordinary": ("opus-xhigh", "sonnet"), "complex": ("opus-xhigh", "opus")}

FILES_RE = re.compile(r"(\d+) files? changed")
INSERTIONS_RE = re.compile(r"(\d+) insertions?\(\+\)")
DELETIONS_RE = re.compile(r"(\d+) deletions?\(-\)")
DASH = "—"


def journal_path() -> Path:
    override = os.environ.get("HARNESS_METRICS_FILE")
    if override:
        return Path(override)
    return state_dir() / "metrics" / "tickets.jsonl"


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _ends_without_newline(path: Path) -> bool:
    try:
        if path.stat().st_size == 0:
            return False
        with path.open("rb") as fh:
            fh.seek(-1, os.SEEK_END)
            return fh.read(1) != b"\n"
    except OSError:
        return False


def _append(path: Path, event: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    line = json.dumps(event, ensure_ascii=False)
    with path.open("a", encoding="utf-8", newline="\n") as fh:
        if _ends_without_newline(path):
            fh.write("\n")
        fh.write(line + "\n")


def load_events(path) -> list[dict]:
    path = Path(path)
    if not path.exists():
        return []
    try:
        text = path.read_bytes().decode("utf-8", errors="replace")
    except OSError as exc:
        print(f"metrics: журнал не прочитан ({path}): {exc}", file=sys.stderr)
        return []
    events: list[dict] = []
    for number, line in enumerate(text.split("\n"), 1):
        if not line.strip():
            continue
        try:
            row = json.loads(line)
        except json.JSONDecodeError:
            print(
                f"metrics: пропущена битая строка журнала {number}: не JSON",
                file=sys.stderr,
            )
            continue
        if not isinstance(row, dict):
            print(
                f"metrics: пропущена битая строка журнала {number}: не объект",
                file=sys.stderr,
            )
            continue
        if not isinstance(row.get("ts"), str):
            print(
                f"metrics: пропущена битая строка журнала {number}: нет времени",
                file=sys.stderr,
            )
            continue
        if not all(isinstance(row.get(name), str) for name in KEY_FIELDS):
            print(
                f"metrics: пропущена битая строка журнала {number}: ключ не строка",
                file=sys.stderr,
            )
            continue
        try:
            _parse_ts(row["ts"])
        except ValueError:
            print(
                f"metrics: пропущена битая строка журнала {number}: неверное время",
                file=sys.stderr,
            )
            continue
        events.append(row)
    return events


def _key(event: dict) -> tuple:
    return (event.get("project"), event.get("ticket"))


def _parse_ts(value) -> datetime:
    text = str(value)
    if text.endswith(("Z", "z")):
        text = text[:-1] + "+00:00"
    stamp = datetime.fromisoformat(text)
    if stamp.tzinfo is None:
        stamp = stamp.replace(tzinfo=timezone.utc)
    return stamp


def _minutes(start: datetime, end: datetime) -> float:
    return (end - start).total_seconds() / 60.0


def _last_starts(events: list[dict]) -> dict[tuple, int]:
    starts: dict[tuple, int] = {}
    for index, event in enumerate(events):
        if event.get("event") == "start":
            starts[_key(event)] = index
    return starts


def _runs(events: list[dict]) -> list[tuple[dict, list[dict]]]:
    """Пары (start, события тикета от этого start до конца журнала)."""
    runs = []
    for key, index in _last_starts(events).items():
        start = events[index]
        rows = [row for row in events[index:] if _key(row) == key]
        runs.append((start, rows))
    return runs


def _mean(values: list[float]) -> float | None:
    if not values:
        return None
    return sum(values) / len(values)


def _first(run: list[dict], event: str, phase: str | None = None) -> dict | None:
    for row in run:
        if row.get("event") == event and (phase is None or row.get("phase") == phase):
            return row
    return None


def _last(run: list[dict], event: str) -> dict | None:
    return next((row for row in reversed(run) if row.get("event") == event), None)


def _occurrences(run: list[dict], event: str, reason: str | None = None) -> int:
    return sum(1 for row in run if row.get("event") == event and (reason is None or row.get("reason") == reason))


def _span(start: dict | None, end: dict | None, extra: float = 0.0) -> float | None:
    if start is None or end is None:
        return None
    return _minutes(_parse_ts(start.get("ts")), _parse_ts(end.get("ts"))) + extra


def _diff_lines(finish: dict) -> int | None:
    if "insertions" not in finish and "deletions" not in finish:
        return None
    return int(finish.get("insertions") or 0) + int(finish.get("deletions") or 0)


def _causes(run: list[dict]) -> dict[str, int] | None:
    """Находки тикета по причинам; None — хотя бы один раунд без разметки."""
    reviews = [row for row in run if row.get("event") == "review"]
    if not reviews or not all(isinstance(row.get("causes"), dict) for row in reviews):
        return None
    return {name: sum(int(row["causes"].get(name) or 0) for row in reviews) for name in CAUSES}


def _review_score(start: dict, run: list[dict]) -> int | None:
    if start.get("impl") not in SCORED_IMPLS:
        return None
    score = 0
    for row in run:
        if row.get("event") != "review":
            continue
        causes = row.get("causes")
        rejected = int(causes.get("reviewer") or 0) if isinstance(causes, dict) else 0
        if int(row.get("findings") or 0) <= rejected:
            continue
        pairs = row.get("scores")
        if pairs is None:
            return None
        score += sum(frequency * harm for frequency, harm in pairs)
    return score


def _ticket(start: dict, run: list[dict], finish: dict, costs: dict | None = None) -> dict:
    mark_spec, mark_impl = _first(run, "mark", "spec"), _first(run, "mark", "impl")
    cost = (costs or {}).get(_key(start), {})
    # Уже записанные минуты подготовки входят в длительность спеки и тикета.
    recorded = start.get("spec_min")
    spec_extra = float(recorded) if isinstance(recorded, (int, float)) else 0.0
    return {
        "total_min": _span(start, finish, spec_extra),
        "spec_min": _span(start, mark_spec, spec_extra),
        "impl_min": _span(mark_spec, mark_impl),
        "review_min": _span(mark_impl, finish),
        "rework_selfcheck": _occurrences(run, "rework", "selfcheck"),
        "rework_review": _occurrences(run, "rework", "review"),
        "review_rounds": _occurrences(run, "review"),
        "findings": sum(int(row.get("findings") or 0) for row in run if row.get("event") == "review"),
        "causes": _causes(run),
        "score": _review_score(start, run),
        "returned": 1 if finish.get("verdict") == "returned" else 0,
        "verdict": finish.get("verdict"),
        "complete": mark_spec is not None
        and mark_impl is not None
        and (finish.get("verdict") == "returned" or _first(run, "review") is not None),
        "diff_lines": _diff_lines(finish),
        "cost_usd": cost.get("cost_usd"),
        "by_model": cost.get("by_model"),
        "advisor_calls": cost.get("advisor_calls"),
    }


def _selected(start: dict, since: str | None, lane: str | None) -> bool:
    if not start.get("impl") or (lane is not None and start.get("lane") != lane):
        return False
    return since is None or _parse_ts(start.get("ts")).date().isoformat() >= since


AVERAGED = ("total_min", "spec_min", "impl_min", "review_min", "diff_lines", "cost_usd")
PER_TICKET = ("rework_selfcheck", "rework_review", "review_rounds", "findings")


def _aggregate(rows: list[dict]) -> dict:
    tickets = len(rows)
    stats: dict = {"tickets": tickets}
    for name in AVERAGED:
        stats[name] = _mean([row[name] for row in rows if row[name] is not None])
    if scores := [row["score"] for row in rows if row["score"] is not None]:
        stats["score"] = _mean(scores)
    for name in PER_TICKET:
        stats[name] = sum(row[name] for row in rows) / tickets
    stats["returned_share"] = sum(row["returned"] for row in rows) / tickets
    return stats


def summarize(events: list[dict], since: str | None = None, lane: str | None = None, costs: dict | None = None) -> dict:
    buckets: dict[str, list[dict]] = {}
    for start, run in _runs(events):
        finish = _last(run, "finish")
        if finish is None or not _selected(start, since, lane):
            continue
        buckets.setdefault(start["impl"], []).append(_ticket(start, run, finish, costs))
    return {impl: _aggregate(rows) for impl, rows in buckets.items()}


def _pair(
    lane: str,
    names: tuple[str, str],
    runs: list[tuple[dict, list[dict]]],
    costs: dict | None,
) -> dict:
    """Сравнение двух исполнителей по зачётным тикетам полосы."""
    candidate, baseline = names
    rows: dict[str, list[dict]] = {candidate: [], baseline: []}
    skipped = {"unfinished": 0, "incomplete": 0, "other": 0}
    for start, run in runs:
        finish = _last(run, "finish")
        ticket = _ticket(start, run, finish, costs) if finish is not None else None
        side = start["impl"]
        if side not in rows:
            skipped["other"] += 1
        elif ticket is None:
            skipped["unfinished"] += 1
        elif not ticket["complete"]:
            skipped["incomplete"] += 1
        else:
            rows[side].append(ticket)
    return {
        "lane": lane,
        "candidate": candidate,
        "baseline": baseline,
        "tickets": (len(rows[candidate]), len(rows[baseline])),
        "skipped": skipped,
        "rows": (rows[candidate], rows[baseline]),
        "results": metrics_compare.compare(rows[candidate], rows[baseline]),
    }


def comparisons(
    events: list[dict], since: str | None = None, lane: str | None = None, costs: dict | None = None
) -> list[dict]:
    """Пары полос, в которых кандидат начинал тикеты."""
    pairs = []
    runs = _runs(events)
    for name, members in REPORT_PAIRS.items():
        if lane is not None and lane != name:
            continue
        selected = [(start, run) for start, run in runs if _selected(start, since, name)]
        if any(start["impl"] == members[0] for start, _run in selected):
            pairs.append(_pair(name, members, selected, costs))
    return pairs


def _cell(value) -> str:
    if value is None:
        return DASH
    if isinstance(value, float):
        if value.is_integer():
            return str(int(value))
        return f"{value:.1f}"
    return str(value)


REPORT_COLUMNS = (
    ("impl", "impl", 16, "<"),
    ("tickets", "тикетов", 8, ">"),
    ("total_min", "всего", 7, ">"),
    ("spec_min", "спека", 7, ">"),
    ("impl_min", "код", 6, ">"),
    ("review_min", "ревью", 7, ">"),
    ("rework_selfcheck", "rework self", 12, ">"),
    ("rework_review", "rework review", 13, ">"),
    ("review_rounds", "раунды", 8, ">"),
    ("findings", "находки", 9, ">"),
    ("returned_share", "returned", 9, ">"),
    ("score", "оценка", 8, ">"),
    ("diff_lines", "строки", 8, ">"),
)
COST_COLUMN = ("cost_usd", "$", 9, ">")


def _report(stats: dict, cost: bool = True) -> str:
    columns = (*REPORT_COLUMNS, COST_COLUMN) if cost else REPORT_COLUMNS
    header = "  ".join(f"{title:{align}{width}}" for _name, title, width, align in columns)
    lines = [header]
    for impl in sorted(stats):
        row = stats[impl]
        cells = [f"{impl:<16}"]
        for name, _title, width, align in columns[1:]:
            value = row.get(name)
            text = f"{value:.2f}" if name == "cost_usd" and value is not None else _cell(value)
            cells.append(f"{text:{align}{width}}")
        lines.append("  ".join(cells))
    return "\n".join(lines)


def _git_size(base: str, cwd: str | Path | None = None) -> dict[str, int] | None:
    try:
        diff = subprocess.run(
            ["git", "diff", "--shortstat", base],
            cwd=cwd,
            env={**os.environ, "LC_ALL": "C"},  # итог --shortstat разбирается по-английски
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            check=True,
        )
        untracked = subprocess.run(
            ["git", "ls-files", "--others", "--exclude-standard"],
            cwd=cwd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            check=True,
        )
    except (OSError, subprocess.SubprocessError, ValueError):
        return None

    def number(pattern: re.Pattern[str], text: str) -> int:
        match = pattern.search(text)
        return int(match.group(1)) if match else 0

    files = [line for line in untracked.stdout.splitlines() if line.strip()]
    return {
        "files_changed": number(FILES_RE, diff.stdout),
        "insertions": number(INSERTIONS_RE, diff.stdout),
        "deletions": number(DELETIONS_RE, diff.stdout),
        "untracked": len(files),
    }


def _date(value: str) -> str:
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", value):
        raise argparse.ArgumentTypeError(f"ожидается дата YYYY-MM-DD: {value}")
    try:
        return date.fromisoformat(value).isoformat()
    except ValueError as exc:
        raise argparse.ArgumentTypeError(f"ожидается дата YYYY-MM-DD: {value}") from exc


def _count(value: str) -> int:
    try:
        number = int(value)
    except ValueError as exc:
        raise argparse.ArgumentTypeError(f"ожидается целое >= 0: {value}") from exc
    if number < 0:
        raise argparse.ArgumentTypeError(f"ожидается целое >= 0: {value}")
    return number


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="metrics.py")
    sub = parser.add_subparsers(dest="command", required=True)

    def with_ticket(name: str, text: str) -> argparse.ArgumentParser:
        command = sub.add_parser(name, help=text)
        command.add_argument("--project", required=True)
        command.add_argument("--ticket", required=True)
        return command

    start_cmd = with_ticket("start", "начало тикета")
    start_cmd.add_argument("--lane", required=True, choices=LANES)
    start_cmd.add_argument("--impl", required=True, choices=IMPLS)

    mark_cmd = with_ticket("mark", "конец фазы тикета")
    mark_cmd.add_argument("phase", choices=PHASES)

    rework_cmd = with_ticket("rework", "ещё один заход в код")
    rework_cmd.add_argument("--reason", required=True, choices=REASONS)

    review_cmd = with_ticket("review", "завершённый раунд ревью")
    review_cmd.add_argument("--findings", type=_count)
    review_cmd.add_argument("--scores")
    for cause in CAUSES:
        review_cmd.add_argument(f"--{cause}", type=_count)

    finish_cmd = with_ticket("finish", "конец тикета")
    finish_cmd.add_argument("--verdict", required=True, choices=VERDICTS)
    finish_cmd.add_argument("--base")
    finish_cmd.add_argument("--cwd", help="рабочая копия для подсчёта размера диффа по --base")
    finish_cmd.add_argument("--sessions")

    report_cmd = sub.add_parser("report", help="средние по исполнителям")
    report_cmd.add_argument("--since", type=_date)
    report_cmd.add_argument("--lane", choices=LANES)
    report_cmd.add_argument("--no-cost", action="store_true", help="без цены тикетов и поиска транскриптов")

    health_cmd = sub.add_parser("health", help="сравнение показателей тикетов и текущие квоты")
    health_cmd.add_argument("--since", type=_date)
    health_cmd.add_argument("--window", type=_count, default=7)
    health_cmd.add_argument("--refresh-quota", action="store_true")
    health_cmd.add_argument("--json", action="store_true")

    return parser


def _usage(message: str) -> None:
    print(f"metrics.py {message}", file=sys.stderr)
    raise SystemExit(2)


def _start_fields(args: argparse.Namespace) -> dict:
    fields = {"lane": args.lane, "impl": args.impl}
    if session := os.environ.get("HARNESS_SESSION") or os.environ.get("CODEX_THREAD_ID"):
        fields["session"] = session
    return fields


def _review_fields(args: argparse.Namespace) -> dict:
    given = {name: getattr(args, name) for name in CAUSES if getattr(args, name) is not None}
    fields = {"findings": args.findings}
    if given:
        causes = {name: given.get(name, 0) for name in CAUSES}
        total = sum(causes.values())
        if args.findings is not None and args.findings != total:
            _usage(f"review: --findings {args.findings} не равно сумме причин {total}")
        fields.update(findings=total, causes=causes)
    elif args.findings is None:
        _usage("review: нужны причины (--spec --tests --code --reviewer) или --findings")
    if args.scores is not None:
        pairs = args.scores.split(",")
        if not all(re.fullmatch(r"(?:[1-9]|10)x(?:[1-9]|10)", pair) for pair in pairs):
            _usage("review: --scores ожидает пары оценок 1–10 в виде 3x4,2x5")
        fields["scores"] = [[int(score) for score in pair.split("x")] for pair in pairs]
    return fields


def _has_unreviewed_rework(events: list[dict], project: str, ticket: str) -> bool:
    key = (project, ticket)
    rows = [row for row in events if _key(row) == key]
    for index in range(len(rows) - 1, -1, -1):
        if rows[index].get("event") == "start":
            rows = rows[index:]
            break
    seen_rework = False
    for row in rows:
        if row.get("event") == "rework":
            seen_rework = True
        elif row.get("event") == "review":
            seen_rework = False
    return seen_rework


def _finish_fields(args: argparse.Namespace) -> dict:
    fields = {"verdict": args.verdict}
    if args.sessions is not None:
        sessions = args.sessions.split(",")
        if not all(metrics_cost.SESSION_RE.fullmatch(session) for session in sessions):
            _usage("finish: --sessions ожидает id сессий через запятую")
        fields["sessions"] = sessions
    if args.base and (size := _git_size(args.base, cwd=args.cwd)) is not None:
        fields.update(size)
    return fields


def _report_costs(events: list[dict], directory: Path, since: str | None, lane: str | None) -> dict:
    claude_root, codex_root = metrics_cost.transcripts_root(), metrics_cost.codex_root()
    agy_root = metrics_cost.antigravity_root()
    costs, legacy = {}, []
    for start, run in _runs(events):
        if not start.get("impl") or (finish := _last(run, "finish")) is None:
            continue
        if "sessions" not in finish:
            legacy.append(start)
        elif _selected(start, since, lane):
            costs[_key(start)] = metrics_cost.sessions_cost(finish["sessions"], claude_root, codex_root, agy_root)
    if legacy:
        costs.update(metrics_cost.prices(legacy, directory / metrics_cost.CACHE_NAME, claude_root))
    return costs


def main(argv: list[str]) -> int:
    parser = _parser()
    args = parser.parse_args(argv)
    path = journal_path()

    if args.command == "health":
        if not args.window:
            parser.error("--window должен быть положительным")
        if __package__:
            from . import metrics_health
        else:
            import metrics_health
        data = metrics_health.compute_health(path, args.since, args.window, args.refresh_quota)
        print(json.dumps(data, ensure_ascii=False) if args.json else metrics_health.format_health(data))
        return 0

    if args.command == "report":
        events = load_events(path)
        costs = {} if args.no_cost else _report_costs(events, path.parent, args.since, args.lane)
        stats = summarize(events, since=args.since, lane=args.lane, costs=costs)
        print(_report(stats, cost=not args.no_cost) if stats else "нет данных")
        for (project, ticket), cost in costs.items():
            if "missing" in cost:
                print(f"цена {project}/{ticket}: {DASH}, {cost['missing']}")
        for pair in comparisons(events, since=args.since, lane=args.lane, costs=costs):
            print()
            print(metrics_compare.render(pair))
        return 0

    event = {
        "ts": _now(),
        "event": args.command,
        "project": args.project,
        "ticket": args.ticket,
    }
    if args.command == "start":
        event.update(_start_fields(args))
    elif args.command == "mark":
        event["phase"] = args.phase
    elif args.command == "rework":
        event["reason"] = args.reason
    elif args.command == "review":
        event.update(_review_fields(args))
    elif args.command == "finish":
        if args.verdict == "clean" and _has_unreviewed_rework(load_events(path), args.project, args.ticket):
            _usage("finish: --verdict clean запрещён после rework без нового review (укажи --verdict open)")
        event.update(_finish_fields(args))

    _append(path, event)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
