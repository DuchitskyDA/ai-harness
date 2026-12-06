"""Цена тикета из транскрипта сессии: разбор, поиск сессии, кэш."""

import json
import os
import time
from datetime import datetime, timezone

import metrics_cost
import pytest

OLD_TS = "2026-11-01T10:00:00+00:00"
SESSION = "11111111-2222-3333-4444-555555555555"


def jsonl(path, rows):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        "".join((row if isinstance(row, str) else json.dumps(row, ensure_ascii=False)) + "\n" for row in rows),
        encoding="utf-8",
    )
    return path


def cost_state(total, **models):
    return {"type": "cost-state", "totalCostUSD": total, "modelUsage": {m: {"costUSD": c} for m, c in models.items()}}


def advisor(message_id, calls=1):
    iterations = [{"type": "message"}] + [{"type": "advisor_message", "model": "claude-opus-5-5"}] * calls
    return {"type": "assistant", "message": {"id": message_id, "usage": {"iterations": iterations}}}


def tool(command, name="Bash"):
    content = [{"type": "tool_use", "name": name, "input": {"command": command}}]
    return {"type": "assistant", "message": {"id": command, "content": content}}


def start_cmd(project, ticket):
    return f"python -X utf8 -B ~/.harness/metrics.py start --project {project} --ticket {ticket} --lane ordinary --impl opus"


def make_old(path):
    stamp = time.time() - 3 * 24 * 3600
    os.utime(path, (stamp, stamp))


def make_all_old(root):
    for path in root.rglob("*.jsonl"):
        make_old(path)


def start(ticket, ts=OLD_TS, project="p", **fields):
    return {"ts": ts, "event": "start", "project": project, "ticket": ticket, **fields}


def cache_rows(path):
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()] if path.exists() else []


def test_session_cost_takes_last_state_and_unique_advisor_calls(tmp_path):
    path = jsonl(
        tmp_path / "s.jsonl",
        [
            cost_state(1.0, **{"claude-sonnet-5-5": 1.0}),
            "{broken",
            advisor("m1", 2),
            advisor("m1", 2),
            advisor("m2"),
            cost_state(3.5, **{"claude-sonnet-5-5": 2.5, "claude-opus-5-5": 1.0}),
        ],
    )
    assert metrics_cost.session_cost(path) == {
        "cost_usd": 3.5,
        "by_model": {"claude-sonnet-5-5": 2.5, "claude-opus-5-5": 1.0},
        "advisor_calls": 3,
    }


def test_session_cost_without_state_is_none(tmp_path):
    assert metrics_cost.session_cost(jsonl(tmp_path / "s.jsonl", [advisor("m1")])) is None
    assert metrics_cost.session_cost(tmp_path / "missing.jsonl") is None


def test_find_session_looks_in_project_dirs(tmp_path):
    path = jsonl(tmp_path / "C--work" / f"{SESSION}.jsonl", [])
    assert metrics_cost.find_session(tmp_path, SESSION) == path
    assert metrics_cost.find_session(tmp_path, "00000000-0000-0000-0000-000000000000") is None
    assert metrics_cost.find_session(tmp_path, "*") is None


def test_find_by_start_reads_tool_commands_only(tmp_path):
    main = jsonl(tmp_path / "C--a" / "s1.jsonl", [tool(start_cmd("p", "t1"))])
    side = jsonl(tmp_path / "C--a" / "s1" / "subagents" / "agent-x.jsonl", [tool(start_cmd("p", "t2"), "PowerShell")])
    echoed = {"type": "user", "message": {"content": [{"type": "tool_result", "content": start_cmd("p", "t3")}]}}
    jsonl(
        tmp_path / "C--b" / "s2.jsonl",
        [echoed, tool("python harness/metrics.py report"), tool(start_cmd("p", "t3"), "Read")],
    )
    assert metrics_cost.find_by_start(tmp_path) == {("p", "t1"): [main], ("p", "t2"): [side]}


def test_prices_reads_session_field_and_caches(tmp_path):
    path = jsonl(tmp_path / "C--a" / f"{SESSION}.jsonl", [cost_state(2.0, **{"claude-opus-5-5": 2.0})])
    cache = tmp_path / "metrics" / "costs.jsonl"
    prices = metrics_cost.prices([start("t1", session=SESSION)], cache, tmp_path)
    assert prices[("p", "t1")]["cost_usd"] == 2.0
    [row] = cache_rows(cache)
    assert row == {
        "project": "p",
        "ticket": "t1",
        "start_ts": OLD_TS,
        "session": SESSION,
        "cost_usd": 2.0,
        "by_model": {"claude-opus-5-5": 2.0},
        "advisor_calls": 0,
    }
    path.unlink()
    assert metrics_cost.prices([start("t1", session=SESSION)], cache, tmp_path)[("p", "t1")]["cost_usd"] == 2.0
    assert len(cache_rows(cache)) == 1


def test_prices_find_by_start_and_cache_ambiguous(tmp_path):
    jsonl(tmp_path / "C--a" / "s1.jsonl", [tool(start_cmd("p", "single")), cost_state(1.5)])
    jsonl(
        tmp_path / "C--a" / "s2.jsonl", [tool(start_cmd("p", "shared")), tool(start_cmd("p", "other")), cost_state(9.0)]
    )
    jsonl(tmp_path / "C--a" / "s3.jsonl", [tool(start_cmd("p", "twice")), cost_state(1.0)])
    jsonl(tmp_path / "C--b" / "s4.jsonl", [tool(start_cmd("p", "twice")), cost_state(1.0)])
    make_all_old(tmp_path)
    cache = tmp_path / "metrics" / "costs.jsonl"
    starts = [start("single"), start("shared"), start("twice")]
    prices = metrics_cost.prices(starts, cache, tmp_path)
    assert {key: row["cost_usd"] for key, row in prices.items()} == {("p", "single"): 1.5}
    assert [row.get("unpriced") for row in cache_rows(cache)] == [None, "ambiguous", "ambiguous"]
    for path in tmp_path.glob("C--*/*.jsonl"):
        path.unlink()
    assert metrics_cost.prices(starts, cache, tmp_path) == prices
    assert len(cache_rows(cache)) == 3


def test_prices_do_not_cache_live_session_without_cost(tmp_path):
    path = jsonl(tmp_path / "C--a" / "s1.jsonl", [tool(start_cmd("p", "live"))])
    cache = tmp_path / "metrics" / "costs.jsonl"
    fresh = datetime.now(timezone.utc).isoformat(timespec="seconds")
    assert metrics_cost.prices([start("live", ts=fresh)], cache, tmp_path) == {}
    assert cache_rows(cache) == []
    make_old(path)
    assert metrics_cost.prices([start("live", ts=fresh)], cache, tmp_path) == {}
    assert [row.get("cost_usd") for row in cache_rows(cache)] == [None]


def test_prices_new_start_is_searched_again(tmp_path):
    jsonl(tmp_path / "C--a" / f"{SESSION}.jsonl", [cost_state(2.0)])
    cache = tmp_path / "metrics" / "costs.jsonl"
    metrics_cost.prices([start("t1", session=SESSION)], cache, tmp_path)
    jsonl(tmp_path / "C--a" / f"{SESSION}.jsonl", [cost_state(5.0)])
    restarted = start("t1", ts="2026-11-02T10:00:00+00:00", session=SESSION)
    assert metrics_cost.prices([restarted], cache, tmp_path)[("p", "t1")]["cost_usd"] == 5.0


def test_transcripts_root_override(tmp_path, monkeypatch):
    monkeypatch.setenv("HARNESS_TRANSCRIPTS_DIR", str(tmp_path))
    assert metrics_cost.transcripts_root() == tmp_path
    monkeypatch.delenv("HARNESS_TRANSCRIPTS_DIR")
    assert metrics_cost.transcripts_root().parts[-2:] == (".claude", "projects")


def test_prices_skip_session_field_shared_by_tickets(tmp_path):
    path = tmp_path / "C--a" / f"{SESSION}.jsonl"
    jsonl(path, [tool(start_cmd("p", "t1")), tool(start_cmd("p", "t2")), cost_state(9.0)])
    cache = tmp_path / "metrics" / "costs.jsonl"
    starts = [start("t1", session=SESSION), start("t2", session=SESSION)]
    assert metrics_cost.prices(starts, cache, tmp_path) == {}
    assert [row.get("unpriced") for row in cache_rows(cache)] == ["ambiguous", "ambiguous"]


def test_prices_recheck_session_that_got_cost_later(tmp_path):
    path = jsonl(tmp_path / "C--a" / "s1.jsonl", [tool(start_cmd("p", "late"))])
    make_old(path)
    cache = tmp_path / "metrics" / "costs.jsonl"
    assert metrics_cost.prices([start("late")], cache, tmp_path) == {}
    [original] = cache_rows(cache)
    assert original["unpriced"] == "no-cost-state"
    jsonl(path, [tool(start_cmd("p", "late")), cost_state(4.0)])
    assert metrics_cost.prices([start("late")], cache, tmp_path)[("p", "late")]["cost_usd"] == 4.0
    rejected, priced = cache_rows(cache)
    assert rejected == original
    assert priced["cost_usd"] == 4.0


def test_prices_keep_looking_for_missing_session_file(tmp_path):
    cache = tmp_path / "metrics" / "costs.jsonl"
    assert metrics_cost.prices([start("t1", session=SESSION)], cache, tmp_path) == {}
    assert cache_rows(cache) == []
    jsonl(tmp_path / "C--a" / f"{SESSION}.jsonl", [cost_state(3.0)])
    assert metrics_cost.prices([start("t1", session=SESSION)], cache, tmp_path)[("p", "t1")]["cost_usd"] == 3.0


CODEX_ID = "01a1eda0-f660-7360-b5ec-55795d73f704"


def turn(model):
    return {"type": "turn_context", "payload": {"model": model}}


def tokens(inp, cached, out, total=None):
    last = {"input_tokens": inp, "cached_input_tokens": cached, "output_tokens": out}
    info = {"last_token_usage": last, "total_token_usage": total or last}
    return {"type": "event_msg", "payload": {"type": "token_count", "info": info}}


def rollout(root, session, rows):
    return jsonl(root / "2026" / "11" / "18" / f"rollout-2026-11-18T10-00-00-{session}.jsonl", rows)


def two_model_rollout(root):
    # sol: 0,2M × 2 + 0,8M × 0,1 + 0,01M × 10 = 0,58; terra: 1M × 1 + 1M × 0,05 + 0,1M × 5 = 1,55
    total = {"input_tokens": 3_000_000, "cached_input_tokens": 1_800_000, "output_tokens": 110_000}
    null_info = {"type": "event_msg", "payload": {"type": "token_count", "info": None}}
    rows = [turn("gpt-6.2-sol"), tokens(1_000_000, 800_000, 10_000), null_info]
    return rollout(root, CODEX_ID, [*rows, turn("gpt-6.1-terra"), tokens(2_000_000, 1_000_000, 100_000, total)])


def test_sessions_cost_sums_claude_and_codex_by_turn_model(tmp_path):
    jsonl(tmp_path / "claude" / "C--a" / f"{SESSION}.jsonl", [cost_state(3.0, **{"claude-opus-5-5": 3.0})])
    two_model_rollout(tmp_path / "codex")
    cost = metrics_cost.sessions_cost([CODEX_ID, SESSION], tmp_path / "claude", tmp_path / "codex")
    assert cost["cost_usd"] == pytest.approx(5.13)
    assert cost["by_model"] == pytest.approx({"claude-opus-5-5": 3.0, "gpt-6.2-sol": 0.58, "gpt-6.1-terra": 1.55})


def test_sessions_cost_unknown_model_is_missing_with_name(tmp_path):
    two_model_rollout(tmp_path / "codex")
    rollout(tmp_path / "codex", "other-id", [turn("gpt-99-unknown"), tokens(10, 0, 1)])
    cost = metrics_cost.sessions_cost([CODEX_ID, "other-id"], tmp_path / "claude", tmp_path / "codex")
    assert cost == {"missing": "нет прайса для модели gpt-99-unknown"}


def test_sessions_cost_service_only_rollout_is_free(tmp_path):
    rollout(tmp_path / "codex", CODEX_ID, [turn("codex-auto-review"), tokens(10, 0, 1)])
    assert metrics_cost.sessions_cost([CODEX_ID], tmp_path / "claude", tmp_path / "codex") == {
        "cost_usd": 0.0,
        "by_model": {},
        "advisor_calls": 0,
    }


def test_sessions_cost_only_charges_billable_model_in_mixed_rollout(tmp_path):
    rollout(
        tmp_path / "codex",
        CODEX_ID,
        [turn("gpt-6.2-sol"), tokens(1_000_000, 800_000, 10_000), turn("codex-auto-other"), tokens(10, 0, 1)],
    )
    cost = metrics_cost.sessions_cost([CODEX_ID], tmp_path / "claude", tmp_path / "codex")
    assert cost["cost_usd"] == pytest.approx(0.58)
    assert cost["by_model"] == pytest.approx({"gpt-6.2-sol": 0.58})


def test_sessions_cost_unknown_or_bad_id_is_missing_with_id(tmp_path):
    two_model_rollout(tmp_path / "codex")
    assert "no-such-id" in metrics_cost.sessions_cost(["no-such-id"], tmp_path, tmp_path / "codex")["missing"]
    assert metrics_cost.sessions_cost(["*"], tmp_path, tmp_path / "codex").get("cost_usd") is None


def test_sessions_cost_claude_without_state_is_missing(tmp_path):
    jsonl(tmp_path / "claude" / "C--a" / f"{SESSION}.jsonl", [advisor("m1")])
    assert SESSION in metrics_cost.sessions_cost([SESSION], tmp_path / "claude", tmp_path / "codex")["missing"]


def test_codex_root_override(tmp_path, monkeypatch):
    monkeypatch.setenv("HARNESS_CODEX_SESSIONS_DIR", str(tmp_path))
    assert metrics_cost.codex_root() == tmp_path


def test_sessions_cost_finds_archived_rollout(tmp_path):
    jsonl(
        tmp_path / "archived_sessions" / f"rollout-2026-11-18T10-00-00-{CODEX_ID}.jsonl",
        [turn("gpt-6.2-sol"), tokens(1_000_000, 800_000, 10_000)],
    )
    cost = metrics_cost.sessions_cost([CODEX_ID], tmp_path / "claude", tmp_path / "sessions")
    assert cost["cost_usd"] == pytest.approx(0.58)


def test_sessions_cost_skips_repeated_token_count(tmp_path):
    row = tokens(1_000_000, 800_000, 10_000)
    rollout(tmp_path / "codex", CODEX_ID, [turn("gpt-6.2-sol"), row, row])
    cost = metrics_cost.sessions_cost([CODEX_ID], tmp_path / "claude", tmp_path / "codex")
    assert cost["cost_usd"] == pytest.approx(0.58)


def test_sessions_cost_reads_zst_rollout(tmp_path):
    zstd = pytest.importorskip("compression.zstd")
    plain = rollout(tmp_path / "codex", CODEX_ID, [turn("gpt-6.2-sol"), tokens(1_000_000, 800_000, 10_000)])
    plain.with_name(plain.name + ".zst").write_bytes(zstd.compress(plain.read_bytes()))
    plain.unlink()
    cost = metrics_cost.sessions_cost([CODEX_ID], tmp_path / "claude", tmp_path / "codex")
    assert cost["cost_usd"] == pytest.approx(0.58)


def planner_response(model, inp, cached, out):
    return {
        "type": "PLANNER_RESPONSE",
        "model": model,
        "input_tokens": inp,
        "cache_read_tokens": cached,
        "output_tokens": out,
    }


def test_sessions_cost_finds_antigravity_in_acp_profile(tmp_path):
    agy_root = tmp_path / "antigravity"
    path = agy_root / "profile" / "antigravity-acp" / "brain" / SESSION
    jsonl(
        path / ".system_generated" / "logs" / "transcript.jsonl",
        [
            planner_response("gemini-4-neon-high", 1_000_000, 0, 10_000),
            planner_response("gemini-4-hydrogen-low", 1_000_000, 2_000_000, 20_000),
            planner_response("ignored", 1_000_000, 0, 0) | {"type": "USER_INPUT"},
        ],
    )

    cost = metrics_cost.sessions_cost([SESSION], tmp_path / "claude", tmp_path / "codex", agy_root)
    assert cost["cost_usd"] == pytest.approx(4.95)
    assert cost["by_model"] == pytest.approx({"gemini-4-neon": 3.15, "gemini-4-hydrogen": 1.8})
    assert cost["advisor_calls"] == 0


def test_sessions_cost_finds_unknown_antigravity_model_in_direct_root(tmp_path):
    agy_root = tmp_path / "antigravity"
    path = agy_root / SESSION / ".system_generated" / "logs" / "transcript.jsonl"
    jsonl(path, [planner_response("gemini-4-unknown-xhigh", 1, 0, 1)])

    cost = metrics_cost.sessions_cost([SESSION], tmp_path / "claude", tmp_path / "codex", agy_root)
    assert cost == {"missing": "нет прайса для модели gemini-4-unknown"}


def test_sessions_cost_does_not_look_up_antigravity_without_root(tmp_path, monkeypatch):
    agy_root = tmp_path / "antigravity"
    monkeypatch.setenv("HARNESS_ANTIGRAVITY_BRAIN_DIR", str(agy_root))
    path = agy_root / SESSION / ".system_generated" / "logs" / "transcript.jsonl"
    jsonl(path, [planner_response("gemini-4-neon", 1, 0, 1)])

    cost = metrics_cost.sessions_cost([SESSION], tmp_path / "claude", tmp_path / "codex")
    assert cost == {"missing": f"сессия {SESSION} не найдена"}


def test_antigravity_root_override(tmp_path, monkeypatch):
    monkeypatch.setenv("HARNESS_ANTIGRAVITY_BRAIN_DIR", str(tmp_path))
    assert metrics_cost.antigravity_root() == tmp_path
    monkeypatch.delenv("HARNESS_ANTIGRAVITY_BRAIN_DIR")
    assert metrics_cost.antigravity_root().parts[-4:] == (".t3", "userdata", "providers", "antigravity")


def test_sessions_cost_counts_repeated_id_once(tmp_path):
    claude = tmp_path / "claude"
    jsonl(claude / "C--a" / f"{SESSION}.jsonl", [advisor("m1"), cost_state(2.0, opus=2.0)])
    assert metrics_cost.sessions_cost([SESSION, SESSION], claude, tmp_path / "codex") == {
        "cost_usd": 2.0,
        "by_model": {"opus": 2.0},
        "advisor_calls": 1,
    }


def test_session_usd_identifies_provider(tmp_path):
    claude, codex, agy = (tmp_path / name for name in ("claude", "codex", "agy"))
    jsonl(claude / "C--a" / f"{SESSION}.jsonl", [cost_state(2.0)])
    two_model_rollout(codex)
    jsonl(agy / "agy-id/.system_generated/logs/transcript.jsonl", [planner_response("gemini-4-neon", 1_000_000, 0, 0)])

    assert metrics_cost.session_usd(SESSION, claude, codex, agy) == (2.0, "claude")
    usd, provider = metrics_cost.session_usd(CODEX_ID, claude, codex, agy)
    assert (usd, provider) == (pytest.approx(2.13), "codex")
    assert metrics_cost.session_usd("agy-id", claude, codex, agy) == (3.0, "antigravity")
    assert metrics_cost.session_usd("absent", claude, codex, agy) == (None, "missing")


def test_window_costs_exclude_shared_sessions_across_tickets(tmp_path):
    claude, codex, agy = (tmp_path / name for name in ("claude", "codex", "agy"))
    jsonl(claude / "C--a" / f"{SESSION}.jsonl", [cost_state(20.0)])
    two_model_rollout(codex)
    jsonl(
        agy / "profile/antigravity-acp/brain/agy-id/.system_generated/logs/transcript.jsonl",
        [planner_response("gemini-4-neon", 1_000_000, 0, 0)],
    )
    tickets = {("p", "one"): [SESSION, SESSION, CODEX_ID, CODEX_ID, "agy-id"], ("q", "two"): [SESSION]}
    costs = metrics_cost.deduped_window_costs(tickets, claude, codex, agy)

    assert costs[("p", "one")]["cost_usd"] == pytest.approx(5.13)
    assert costs[("p", "one")]["by_provider"] == pytest.approx({"codex": 2.13, "antigravity": 3.0})
    assert costs[("p", "one")]["shared_sessions_excluded"] == 1
    assert costs[("q", "two")] == {"shared_sessions_excluded": 1}


def test_window_costs_preserve_provider_and_rollout_priority(tmp_path):
    claude, codex, agy = (tmp_path / name for name in ("claude", "sessions", "agy"))
    active = two_model_rollout(codex)
    jsonl(
        tmp_path / "archived_sessions" / active.name,
        [turn("gpt-6.2-sol"), tokens(1_000_000, 0, 0)],
    )
    active.with_name(active.name + ".zst").write_bytes(b"")
    jsonl(
        agy / CODEX_ID / ".system_generated/logs/transcript.jsonl",
        [planner_response("gemini-4-neon", 1_000_000, 0, 0)],
    )
    key = ("p", "one")

    def price():
        return metrics_cost.deduped_window_costs({key: [CODEX_ID]}, claude, codex, agy)[key]["by_provider"]

    assert price() == pytest.approx({"codex": 2.13})
    active.unlink()
    assert price() == {"codex": 2.0}
    jsonl(claude / "project" / f"{CODEX_ID}.jsonl", [cost_state(4.0)])
    assert price() == {"claude": 4.0}
