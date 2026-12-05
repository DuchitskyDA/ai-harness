"""Сравнение пары исполнителей: показатели, 95% интервал разницы и вывод.

Вход — строки зачётных тикетов кандидата и эталона (поля `verdict`, `total_min`,
`rework_review`, `findings`, `causes`, `cost_usd`, `advisor_calls`, `by_model`, `diff_lines`). Интервал — бутстрап с фиксированным
зерном: один и тот же журнал даёт один и тот же отчёт.
"""

from __future__ import annotations

import random
from statistics import fmean, median

RESAMPLES = 2000
SEED = 20261113
MIN_VALUES = 10

BETTER, WORSE, EQUAL, UNKNOWN = "лучше", "хуже", "наравне", "данных мало"
OUTCOMES = (WORSE, BETTER, EQUAL, UNKNOWN)


def _clean(row: dict) -> float | None:
    return 1.0 if row.get("verdict") == "clean" else 0.0


def _clean_minutes(row: dict) -> float | None:
    return row.get("total_min") if row.get("verdict") == "clean" else None


def _code_findings(row: dict) -> float | None:
    causes = row.get("causes")
    return None if causes is None else causes.get("code", 0)


def _field(name: str):
    return lambda row: row.get(name)


# имя, значение тикета, статистика, знак «лучше» (+1 больше, -1 меньше, 0 — не оценка),
# допуск «наравне»: число или доля эталона, множитель и единица для печати
METRICS = (
    ("закрыто чисто", _clean, fmean, 1, 0.10, False, 100.0, "%"),
    ("время до чистого закрытия (мин)", _clean_minutes, median, -1, 0.20, True, 1.0, ""),
    ("доработок по ревью на тикет", _field("rework_review"), fmean, -1, 0.5, False, 1.0, ""),
    ("находок ревью на тикет", _field("findings"), fmean, -1, 1.0, False, 1.0, ""),
    ("находок по коду на тикет", _code_findings, fmean, -1, 0.5, False, 1.0, ""),
    ("цена Claude на тикет ($)", _field("cost_usd"), fmean, -1, 0.20, True, 1.0, ""),
    ("обращений к адвизору на тикет", _field("advisor_calls"), fmean, 0, 0.0, False, 1.0, ""),
    ("размер задач (строк диффа)", _field("diff_lines"), median, 0, 0.0, False, 1.0, ""),
)


def _values(rows: list[dict], value) -> list[float]:
    return [float(item) for item in map(value, rows) if item is not None]


def _interval(left: list[float], right: list[float], stat, rng: random.Random) -> tuple[float, float]:
    diffs = sorted(
        stat(rng.choices(left, k=len(left))) - stat(rng.choices(right, k=len(right))) for _ in range(RESAMPLES)
    )
    return diffs[int(RESAMPLES * 0.025)], diffs[int(RESAMPLES * 0.975) - 1]


def _outcome(low: float, high: float, sign: int, margin: float) -> str:
    if low > 0 or high < 0:
        if sign == 0:
            return WORSE
        return BETTER if (low > 0) == (sign > 0) else WORSE
    if sign == 0 or (-margin <= low and high <= margin):
        return EQUAL
    return UNKNOWN


def compare(candidate: list[dict], baseline: list[dict]) -> list[dict]:
    """Строка на показатель: значения сторон, разница, интервал и вывод."""
    rng = random.Random(SEED)
    results = []
    for title, value, stat, sign, margin, relative, scale, unit in METRICS:
        left, right = _values(candidate, value), _values(baseline, value)
        row = {
            "title": title,
            "scored": sign != 0,
            "scale": scale,
            "unit": unit,
            "n": (len(left), len(right)),
            "candidate": stat(left) if left else None,
            "baseline": stat(right) if right else None,
            "diff": None,
            "interval": None,
            "outcome": UNKNOWN,
        }
        if len(left) >= MIN_VALUES and len(right) >= MIN_VALUES:
            low, high = _interval(left, right, stat, rng)
            row["diff"] = row["candidate"] - row["baseline"]
            row["interval"] = (low, high)
            row["outcome"] = _outcome(low, high, sign, margin * abs(row["baseline"]) if relative else margin)
        results.append(row)
    return results


def _number(value: float | None, scale: float, unit: str, signed: bool = False) -> str:
    if value is None:
        return "—"
    text = f"{value * scale:+.1f}" if signed else f"{value * scale:.1f}"
    return text + unit


def _size_line(row: dict) -> str:
    if row["interval"] is None:
        return "Сопоставимость групп по размеру задач: данных мало."
    if row["outcome"] == EQUAL:
        return "Различие групп по размеру задач не обнаружено."
    return "Группы несопоставимы по размеру задач: выводы выше — с этой оговоркой."


CAUSE_TITLES = (("spec", "спека"), ("tests", "тесты"), ("code", "код"), ("reviewer", "ошибка ревьюера"))


def _causes_line(name: str, rows: list[dict]) -> str:
    marked = [row["causes"] for row in rows if row.get("causes") is not None]
    total = sum(sum(causes.values()) for causes in marked)
    if not total:
        return f"Причины находок, {name}: нет размеченных находок."
    shares = ", ".join(
        f"{title} {sum(causes.get(key, 0) for causes in marked) * 100 / total:.0f}%" for key, title in CAUSE_TITLES
    )
    return f"Причины находок, {name}: {shares} ({total} находок, {len(marked)} тикетов)."


def _models_line(name: str, rows: list[dict]) -> str:
    priced = [row["by_model"] for row in rows if row.get("cost_usd") is not None and row.get("by_model")]
    totals: dict[str, float] = {}
    for models in priced:
        for model, usd in models.items():
            totals[model] = totals.get(model, 0.0) + usd
    total = sum(totals.values())
    if not total:
        return f"Цена по моделям, {name}: нет тикетов с ценой."
    shares = ", ".join(
        f"{model} {usd * 100 / total:.0f}%" for model, usd in sorted(totals.items(), key=lambda item: -item[1])
    )
    return f"Цена по моделям, {name}: {shares} ({len(priced)} тикетов)."


def _summary(results: list[dict]) -> str:
    parts = []
    for outcome in OUTCOMES:
        titles = [row["title"] for row in results if row["scored"] and row["outcome"] == outcome]
        if titles:
            parts.append(f"{outcome} — {', '.join(titles)}")
    return "Итог: " + "; ".join(parts) + "."


def render(pair: dict) -> str:
    """Раздел отчёта для пары: шапка, таблица показателей, сопоставимость, итог."""
    candidate, baseline, results = pair["candidate"], pair["baseline"], pair["results"]
    skipped = pair["skipped"]
    lines = [
        f"{pair.get('title', 'Сравнение')}, полоса {pair['lane']}: {candidate} против {baseline}",
        (
            f"зачётных тикетов: {candidate} {pair['tickets'][0]}, {baseline} {pair['tickets'][1]}; "
            f"вне зачёта: в работе {skipped['unfinished']}, неполная запись {skipped['incomplete']}, "
            f"другой исполнитель {skipped['other']}"
        ),
        f"{'показатель':<32}  {candidate:>14}  {baseline:>14}  {'разница [95% интервал]':>30}  вывод",
    ]
    for row in results:
        scale, unit = row["scale"], row["unit"]
        delta = "—"
        if row["interval"] is not None:
            low, high = row["interval"]
            delta = (
                f"{_number(row['diff'], scale, ' п.п.' if unit == '%' else unit, True)} "
                f"[{_number(low, scale, '', True)}; {_number(high, scale, '', True)}]"
            )
        left = f"{_number(row['candidate'], scale, unit)} (n={row['n'][0]})"
        right = f"{_number(row['baseline'], scale, unit)} (n={row['n'][1]})"
        outcome = row["outcome"] if row["scored"] else ""
        lines.append(f"{row['title']:<32}  {left:>14}  {right:>14}  {delta:>30}  {outcome}".rstrip())
    rows = pair.get("rows", ([], []))
    lines.append(_causes_line(candidate, rows[0]))
    lines.append(_causes_line(baseline, rows[1]))
    lines.append(_models_line(candidate, rows[0]))
    lines.append(_models_line(baseline, rows[1]))
    lines.append(_size_line(results[-1]))
    lines.append(_summary(results))
    return "\n".join(lines)
