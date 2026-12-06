"""Statusline shell and transcript contracts."""

import shlex
import subprocess
import time
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

from statusline_testkit import (
    GREEN,
    RED,
    SCRIPT_PATH,
    SH,
    YELLOW,
    StatuslineCase,
    iso_ts,
    sh_env,
)


class StatuslineShellTest(StatuslineCase):
    requires_jq = False

    def test_shell_syntax(self):
        proc = subprocess.run([SH, "-n", SCRIPT_PATH], capture_output=True, timeout=10, env=sh_env(), check=False)
        self.assertEqual(proc.returncode, 0, proc.stderr)

    def test_broken_layout_shows_reason(self):
        shims = Path(self.work_dir) / "shims"
        self.write_shim(shims, "jq", "echo 'boom: jq broke' >&2\nexit 3\n")
        rc, _, _, clean = self.run_statusline({}, extra_path=shims)
        self.assertEqual(rc, 0)
        self.assertIn("статуслайн не собрался", clean)
        self.assertIn("boom: jq broke", clean)


class StatuslineTest(StatuslineCase):
    def test_turn_count_and_color(self):
        def user(**fields):
            return {"type": "user", **fields}

        cases = (
            ([user(timestamp="garbage")], 1, GREEN),
            ([user()] * 7 + [user(toolUseResult={}), user(isMeta=True), {"type": "assistant"}], 7, GREEN),
            ([user()] * 60, 60, YELLOW),
            ([user()] * 120, 120, RED),
        )
        for records, turns, color in cases:
            with self.subTest(turns=turns):
                out, lines = self.render({"transcript_path": self.make_transcript(records)})
                self.assertIn(f"ход {turns}", lines[1])
                self.assertIn(f"{color}{turns}", out.splitlines()[1])

    def test_missing_transcript_and_empty_payload(self):
        missing = str(Path(self.work_dir) / "missing.jsonl")
        for payload in ({}, {"transcript_path": missing, "cost": {"total_api_duration_ms": 60000}}):
            with self.subTest(payload=payload):
                _, lines = self.render(payload)
                model, limits, session = lines[1:]
                self.assertIn("~", lines[0])
                self.assertIn("ctx —", model)
                self.assertIn("ход —", model)
                self.assertNotIn("tok/s", model)
                for field in ("5h —", "7d —", "сутки —"):
                    self.assertIn(field, limits)
                self.assertIn("кэш —", session)
                self.assertNotIn("$", session)
                self.assertNotIn("PR", lines[0])
        self.assertIn("работа —", self.render({})[1][1])

    def test_tok_s_counts_last_turn_without_tool_time(self):
        base = datetime(2026, 10, 16, 6, 0, 0, tzinfo=timezone.utc)

        def at(seconds):
            return iso_ts(base + timedelta(seconds=seconds))

        def reply(seconds, message_id, tokens):
            return {
                "type": "assistant",
                "timestamp": at(seconds),
                "message": {"id": message_id, "usage": {"output_tokens": tokens}},
            }

        records = [
            {"type": "user", "timestamp": at(0)},
            {"type": "api-request", "timestamp": at(1), "querySource": "repl_main_thread"},
            reply(3, "a", 100),
            reply(5, "a", 100),  # окно 1..5, блоки одного ответа
            {"type": "user", "timestamp": at(8), "toolUseResult": {}},
            {"type": "api-request", "timestamp": at(9), "querySource": "repl_main_thread"},
            {"type": "api-request", "timestamp": at(10), "querySource": "agent:custom"},
            reply(11, "b", 60),  # окно 9..11, инструмент 5..8 не в счёт
            {"type": "user", "timestamp": at(20)},  # новый ход без ответа - виден прошлый
            {"type": "api-request", "timestamp": at(21), "querySource": "repl_main_thread"},
        ]
        for transcript, rate in ((records, 27), ([*records, reply(23, "c", 40)], 20)):
            _, lines = self.render({"transcript_path": self.make_transcript(transcript)})
            self.assertIn(f"{rate} tok/s", lines[1])

    def test_cache_hit_and_miss(self):
        cases = (
            ({"hit_ratio": 0.8712, "misses": 4}, "кэш 87% ✗4", ""),
            ({"hit_ratio": 0, "misses": 9}, "кэш 0% ✗9", f"{RED}0%"),
            ({"hit_ratio": 0.995, "misses": 0}, "кэш 100%", f"{GREEN}100%"),
            ({"hit_ratio": None}, "кэш —", ""),
        )
        for cache, label, colored in cases:
            with self.subTest(cache=cache):
                out, lines = self.render({"prompt_cache": cache})
                self.assertIn(label, lines[3])
                if colored:
                    self.assertIn(colored, out.splitlines()[3])
                if cache.get("misses") == 0:
                    self.assertNotIn("✗", lines[3])

    def test_weekday_fallback_uses_platform_date(self):
        cases = (
            ("Darwin", "-v0H -v0M -v0S +%s %u"),
            ("MINGW64_NT-10.0-22631", "-d today +%s %u"),
            ("Linux", "-d today +%s %u"),
        )
        shims = Path(self.work_dir) / "shims"
        for os_name, arguments in cases:
            with self.subTest(os_name=os_name):
                self.write_shim(shims, "uname", f"echo {os_name}\n")
                # The actual shell must reach the right date form to obtain weekday 4.
                self.write_shim(shims, "date", f'[ "$*" = {shlex.quote(arguments)} ] || exit 1\nprintf "0 4\\n"\n')
                payload = {"rate_limits": {"seven_day": {"used_percentage": 17}}}
                _, lines = self.render(payload, extra_path=shims)
                self.assertIn("сутки 17/57%", lines[2])

    def test_cumulative_day_allowance_and_color(self):
        now = int(time.time())
        for used, delta, allowance, color in (
            (10, 5 * 86400 + 9 * 3600, 29, GREEN),
            (24, 5 * 86400 + 9 * 3600, 29, YELLOW),
            (35, 5 * 86400 + 9 * 3600, 29, RED),
            (5, 6 * 86400 + 3600, 14, GREEN),
        ):
            with self.subTest(used=used, allowance=allowance):
                out, lines = self.render(
                    {"rate_limits": {"seven_day": {"used_percentage": used, "resets_at": now + delta}}}
                )
                self.assertIn(f"сутки {used}/{allowance}%", lines[2])
                self.assertIn(f"{color}{used}/{allowance}%", out.splitlines()[2])
        self.assertFalse((Path(self.home_dir) / ".claude" / "usage_log.json").exists())


if __name__ == "__main__":
    unittest.main()
