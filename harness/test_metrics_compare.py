"""Сравнение пары исполнителей: вывод по показателю и печать раздела."""

import metrics_compare


def ticket(verdict="clean", minutes=30.0, rework=0, findings=0, lines=100):
    return {
        "verdict": verdict,
        "total_min": minutes,
        "rework_review": rework,
        "findings": findings,
        "diff_lines": lines,
    }


def outcomes(candidate, baseline):
    return {row["title"]: row["outcome"] for row in metrics_compare.compare(candidate, baseline)}


def test_identical_groups_are_equal():
    rows = [ticket() | {"causes": {"code": 1}, "cost_usd": 2.0, "advisor_calls": 1} for _ in range(12)]
    assert set(outcomes(rows, rows).values()) == {metrics_compare.EQUAL}


def test_candidate_worse_on_every_scored_metric():
    candidate = [ticket("clean", 90.0, 3, 6) for _ in range(10)] + [ticket("open", 90.0, 3, 6) for _ in range(10)]
    baseline = [ticket("clean", 30.0, 0, 1) for _ in range(20)]
    result = outcomes(candidate, baseline)
    assert [result[name] for name in list(result)[:4]] == [metrics_compare.WORSE] * 4


def test_candidate_better_when_faster_and_cleaner():
    candidate = [ticket("clean", 10.0) for _ in range(20)]
    baseline = [ticket("clean", 60.0) for _ in range(10)] + [ticket("open", 60.0) for _ in range(10)]
    result = outcomes(candidate, baseline)
    assert result["закрыто чисто"] == metrics_compare.BETTER
    assert result["время до чистого закрытия (мин)"] == metrics_compare.BETTER


def test_few_values_give_no_verdict():
    rows = [ticket() for _ in range(9)]
    result = metrics_compare.compare(rows, rows)
    assert {row["outcome"] for row in result} == {metrics_compare.UNKNOWN}
    assert result[0]["interval"] is None


def test_wide_interval_gives_no_verdict():
    candidate = [ticket(findings=value) for value in (0, 9) * 5]
    baseline = [ticket(findings=value) for value in (1, 8) * 5]
    assert outcomes(candidate, baseline)["находок ревью на тикет"] == metrics_compare.UNKNOWN


def test_time_counts_clean_tickets_only():
    candidate = [ticket("clean", 20.0) for _ in range(10)] + [ticket("open", 500.0) for _ in range(10)]
    row = metrics_compare.compare(candidate, candidate)[1]
    assert (row["n"], row["candidate"]) == ((10, 10), 20.0)


def test_compare_is_reproducible():
    candidate = [ticket(findings=value) for value in range(12)]
    baseline = [ticket(findings=value) for value in range(3, 15)]
    assert metrics_compare.compare(candidate, baseline) == metrics_compare.compare(candidate, baseline)


def test_render_prints_summary_and_size_note():
    candidate = [ticket("open", lines=900) for _ in range(12)]
    baseline = [ticket("clean", lines=100) for _ in range(12)]
    text = metrics_compare.render(
        {
            "lane": "ordinary",
            "candidate": "opus-xhigh",
            "baseline": "sonnet",
            "tickets": (12, 12),
            "skipped": {"unfinished": 1, "incomplete": 2, "other": 3},
            "results": metrics_compare.compare(candidate, baseline),
        }
    )
    assert "opus-xhigh против sonnet" in text
    assert "в работе 1, неполная запись 2, другой исполнитель 3" in text
    assert "Итог: хуже — закрыто чисто" in text
    assert "несопоставимы по размеру" in text


def test_small_difference_inside_margin_is_equal():
    rows = [ticket(rework=value) for value in (0, 1) * 10]
    row = metrics_compare.compare(rows, rows)[2]
    low, high = row["interval"]
    assert low < 0 < high
    assert row["outcome"] == metrics_compare.EQUAL


def test_compare_reports_central_95_percent_interval():
    candidate = [ticket(findings=value) for value in range(10)]
    baseline = [ticket(findings=0) for _ in range(10)]
    row = next(row for row in metrics_compare.compare(candidate, baseline) if row["title"] == "находок ревью на тикет")
    assert row["diff"] == 4.5
    assert row["interval"] == (2.7, 6.2)


def test_code_findings_use_marked_tickets_only():
    marked = [ticket() | {"causes": {"spec": 3, "code": 1}} for _ in range(10)]
    row = metrics_compare.compare([*marked, ticket()], marked)[4]
    assert (row["title"], row["n"], row["candidate"]) == ("находок по коду на тикет", (10, 10), 1.0)


def test_render_prints_cause_shares():
    marked = [ticket() | {"causes": {"spec": 1, "tests": 0, "code": 3, "reviewer": 0}} for _ in range(2)]
    text = metrics_compare.render(
        {
            "lane": "ordinary",
            "candidate": "opus-xhigh",
            "baseline": "sonnet",
            "tickets": (2, 1),
            "skipped": {"unfinished": 0, "incomplete": 0, "other": 0},
            "rows": (marked, [ticket()]),
            "results": metrics_compare.compare(marked, [ticket()]),
        }
    )
    assert "opus-xhigh: спека 25%, тесты 0%, код 75%, ошибка ревьюера 0% (8 находок, 2 тикетов)" in text
    assert "sonnet: нет размеченных находок" in text


def test_cost_is_scored_lower_better_and_advisor_is_not():
    cheap = [ticket() | {"cost_usd": 1.0, "advisor_calls": 2} for _ in range(10)]
    dear = [ticket() | {"cost_usd": 5.0, "advisor_calls": 0} for _ in range(10)]
    rows = {row["title"]: row for row in metrics_compare.compare(cheap, dear)}
    assert rows["цена Claude на тикет ($)"]["outcome"] == metrics_compare.BETTER
    assert rows["обращений к адвизору на тикет"]["scored"] is False
    assert list(rows)[-1] == "размер задач (строк диффа)"


def test_cost_within_fifth_of_baseline_is_equal():
    candidate = [ticket() | {"cost_usd": value} for value in (9.0, 11.0) * 10]
    baseline = [ticket() | {"cost_usd": 10.0} for _ in range(20)]
    row = next(row for row in metrics_compare.compare(candidate, baseline) if row["title"].startswith("цена"))
    assert row["outcome"] == metrics_compare.EQUAL


def test_render_prints_model_shares():
    rows = [ticket() | {"cost_usd": 4.0, "by_model": {"claude-opus-5-5": 3.0, "claude-haiku-4-5": 1.0}}, ticket()]
    text = metrics_compare.render(
        {
            "lane": "complex",
            "candidate": "opus-xhigh",
            "baseline": "opus",
            "tickets": (0, 2),
            "skipped": {"unfinished": 0, "incomplete": 0, "other": 0},
            "rows": ([], rows),
            "results": metrics_compare.compare([], rows),
        }
    )
    assert "Цена по моделям, opus: claude-opus-5-5 75%, claude-haiku-4-5 25% (1 тикетов)." in text
    assert "Цена по моделям, opus-xhigh: нет тикетов с ценой." in text
