"""Layout and local-state contracts for the real statusline."""

import json
import re
import time
from pathlib import Path

from statusline_testkit import (
    DIM,
    GREEN,
    RED,
    RESET,
    SCRIPT_PATH,
    YELLOW,
    StatuslineCase,
    full_payload,
)


class StatuslineLayoutTest(StatuslineCase):
    def setUp(self):
        super().setUp()
        self.now = int(time.time())
        self.payload = full_payload(self.now, cwd=self.work_dir)

    def layout(self, columns=160, *, count=4):
        return self.render(self.payload, columns=columns, count=count)

    def test_full_payload_all_details(self):
        _, lines = self.layout(columns=160)
        self.assertEqual(
            lines,
            [
                f"место  {Path(self.work_dir).name}   PR #41 ✓ одобрен",
                "модель Opus 5.5 · high · think ●                 ctx ▰▰▰▰▱▱▱▱▱▱ 37%              ход —          работа 13м",
                "claude 5h ▰▰▰▰▰▰▱▱▱▱ 62% ▲темп сброс 2ч30м       7d ▰▰▰▰▱▱▱▱▱▱ 41% сброс 3д11ч   сутки 41/57%",
                "сессия кэш 93% ✗2 · тёплый 41м (tools_changed)   $4.12                           +214 −37",
            ],
        )

    def test_width_budget_and_drop_priority(self):
        for width in (160, 120, 100, 90, 80, 70):
            with self.subTest(width=width):
                _, lines = self.layout(width)
                self.assertLessEqual(max(map(len, lines)), width - 1)
                labels = ("место", "модель", "claude", "сессия")
                self.assertEqual([line.startswith(label) for label, line in zip(labels, lines)], [width >= 80] * 4)
                for row, chain in (
                    (2, ("сутки", "сброс", "claude")),
                    (3, ("(tools_changed)", "$", "+214", "сессия")),
                ):
                    shown = [marker in lines[row] for marker in chain]
                    self.assertEqual(shown, sorted(shown))
                if width == 100:
                    for detail in ("(tools_changed)", "сутки 41/57%", "$4.12"):
                        self.assertIn(detail, "\n".join(lines))
        self.payload["context_window"]["used_percentage"] = 95
        out, lines = self.layout(70)
        self.assertIn("▲темп", lines[2])
        self.assertIn(f"{RED}95%", out)

    def test_session_line_sheds_cause_then_cost_then_lines(self):
        self.payload = {k: self.payload[k] for k in ("cost", "prompt_cache")}
        session = [self.layout(columns=width)[1][3] for width in (61, 46, 36)]
        self.assertEqual(session[0], "сессия кэш 93% ✗2 · тёплый 41м   $4.12   +214 −37")
        self.assertEqual(session[1], "сессия кэш 93% ✗2 · тёплый 41м   +214 −37")
        self.assertEqual(session[2], "сессия кэш 93% ✗2 · тёплый 41м")

    def test_limits_line_sheds_day_then_resets_then_labels(self):
        self.payload = {"rate_limits": self.payload["rate_limits"]}
        limits = [self.layout(columns=width)[1][2] for width in (80, 56, 49)]
        self.assertEqual(limits[0], "claude 5h ▰▰▰▰▰▰▱▱▱▱ 62% ▲темп сброс 2ч30м   7d ▰▰▰▰▱▱▱▱▱▱ 41% сброс 3д11ч")
        self.assertEqual(limits[1], "claude 5h ▰▰▰▰▰▰▱▱▱▱ 62% ▲темп   7d ▰▰▰▰▱▱▱▱▱▱ 41%")
        self.assertEqual(limits[2], "5h ▰▰▰▰▰▰▱▱▱▱ 62% ▲темп   7d ▰▰▰▰▱▱▱▱▱▱ 41%")

    def test_red_day_budget_survives_the_cut(self):
        self.payload = {"rate_limits": self.payload["rate_limits"]}
        self.payload["rate_limits"]["seven_day"] = {"used_percentage": 90, "resets_at": self.now + 5 * 86400 + 9 * 3600}
        out, lines = self.layout(columns=71)
        self.assertEqual(lines[2], "claude 5h ▰▰▰▰▰▰▱▱▱▱ 62% ▲темп   7d ▰▰▰▰▰▰▰▰▰▱ 90%   сутки 90/29%")
        self.assertIn(f"{RED}90/29%", out)

    def test_tail_is_cut_with_ellipsis_on_tiny_width(self):
        out, lines = self.layout(columns=30)
        self.assertEqual(lines[1], "Opus 5.5 · high · think ●   …")
        self.assertLessEqual(max(len(line) for line in lines), 29)
        self.assertTrue(out.split("\n")[1].endswith(RESET + "…"))

    def test_missing_new_fields_keep_output(self):
        del self.payload["cost"], self.payload["pr"]
        self.payload["prompt_cache"] = {"hit_ratio": 0.93, "misses": 2}
        _, lines = self.layout(columns=160)
        text = "\n".join(lines)
        for omitted in ("$", "PR", "тёплый", "остыл", "("):
            self.assertNotIn(omitted, text)
        for detail in ("кэш 93% ✗2", "работа —", "ctx ▰▰▰▰▱▱▱▱▱▱ 37%"):
            self.assertIn(detail, text)

    def test_fields_of_unexpected_type_only_lose_their_element(self):
        cache = self.payload["prompt_cache"]
        cases = (
            (
                {"prompt_cache": cache | {"last_miss_cause": "tools_changed"}},
                ("кэш 93%", "сутки 41/57%"),
                ("tools_changed",),
            ),
            (
                {"prompt_cache": cache | {"last_miss_cause": {"reason": "tools_changed"}}},
                ("кэш 93%", "сутки 41/57%"),
                ("tools_changed",),
            ),
            ({"pr": 41}, ("кэш 93%", "сутки 41/57%"), ("PR", "MR")),
            (
                {"rate_limits": 5, "model": "opus", "cost": "free"},
                (Path(self.work_dir).name, "5h —", "кэш 93%"),
                ("opus", "$"),
            ),
        )
        for patch, kept, omitted in cases:
            with self.subTest(patch=patch):
                self.payload = full_payload(self.now, self.work_dir) | patch
                text = "\n".join(self.layout()[1])
                for detail in kept:
                    self.assertIn(detail, text)
                for detail in omitted:
                    self.assertNotIn(detail, text)

    def test_five_hour_pace_marker(self):
        ahead = "\n".join(self.layout(columns=160)[1])  # 62% used, 50% of the window gone
        self.payload["rate_limits"]["five_hour"]["resets_at"] = self.now + 3600  # 80% gone
        behind = "\n".join(self.layout(columns=160)[1])
        self.assertIn("62% ▲темп", ahead)
        self.assertNotIn("▲", behind)

    def test_pr_states(self):
        for patch, label in (
            ({"review_state": "approved"}, f"{GREEN}PR #41 ✓ одобрен"),
            ({"review_state": "pending"}, f"{YELLOW}PR #41 ждёт ревью"),
            ({"review_state": "changes_requested"}, f"{RED}PR #41 ✗ правки"),
            ({"review_state": "draft"}, f"{DIM}PR #41 черновик"),
            ({}, "PR #41"),
            ({"kind": "mr"}, "MR !41"),
        ):
            with self.subTest(patch=patch):
                self.payload["pr"] = {"number": 41, **patch}
                out, _ = self.layout()
                self.assertTrue(out.splitlines()[0].endswith(label + RESET))

    def test_cache_warmth(self):
        for warm, seconds, label in (
            (False, 120, f"{YELLOW}остыл"),
            (True, 120, f"{YELLOW}тёплый 2м"),
            (True, 300, f"{YELLOW}тёплый 5м"),
            (True, 360, f"{GREEN}тёплый 6м"),
        ):
            with self.subTest(warm=warm, seconds=seconds):
                self.payload["prompt_cache"].update(warm=warm, expires_at=self.now + seconds)
                out, lines = self.layout()
                self.assertIn(label, out.splitlines()[3])
                if not warm:
                    self.assertNotIn("тёплый", lines[3])

    def test_bad_columns_means_no_trim(self):
        sessions = [self.layout(columns=value)[1][3] for value in ("abc", "0")]
        self.assertEqual(sessions, ["сессия кэш 93% ✗2 · тёплый 41м (tools_changed)   $4.12   +214 −37"] * 2)

    def test_legacy_state_does_not_change_output(self):
        script = Path(self.work_dir) / "clone" / "claude" / SCRIPT_PATH.name
        script.parent.mkdir(parents=True)
        for original in (SCRIPT_PATH, SCRIPT_PATH.with_name("statusline-turns.jq")):
            (script.parent / original.name).write_bytes(original.read_bytes())
        self.payload["session_id"] = "sess-1"
        state = script.parents[1] / "harness" / "runtime" / "state" / "sess-1"
        state.mkdir(parents=True)
        binding = {"cwd": self.work_dir, "bead_id": "oby-tqpi", "stage": "agreed-design"}
        for width, files in (
            (160, {}),
            (160, {"a": json.dumps(binding), "b": json.dumps(binding | {"bead_closed": True})}),
            (100, {"a": "{not json"}),
            (70, {"a": json.dumps(binding | {"bead": {"notes": "x" * 40000}})}),
        ):
            with self.subTest(width=width):
                for name, value in files.items():
                    (state / f"{name}.json").write_text(value, encoding="utf-8")
                _, lines = self.render(self.payload, columns=width, script=script)
                self.assertEqual(lines, self.layout(width)[1])

    def test_grid_alignment_keeps_empty_group_column(self):
        _, lines = self.layout()
        starts = [[m.start() for m in re.finditer(r"(?<= {3})\S", line)] for line in lines[1:]]
        self.assertEqual([row[:2] for row in starts], [starts[0][:2]] * 3)
        self.payload["cost"].pop("total_cost_usd")
        _, lines = self.layout()
        self.assertEqual(lines[3].index("+214"), lines[2].index("сутки"))

    def test_git_status_is_cached_between_redraws(self):
        work = Path(self.work_dir)
        shims, calls = work / "shims", work / "git-calls"
        self.write_shim(
            shims,
            "git",
            f"echo x >> '{calls.as_posix()}'\nprintf '# branch.head cached-br\n1 .M N... a b\n'\n",
        )
        self.assertIn("cached-br", self.render(self.payload, extra_path=shims)[1][0])
        self.assertIn("cached-br", self.render(self.payload, extra_path=shims)[1][0])
        self.assertEqual(calls.read_text(encoding="utf-8").splitlines(), ["x"])

    def write_rollout(self, *snapshots, day_offset=0):
        day = time.strftime("%Y/%m/%d", time.localtime(self.now - day_offset * 86400))
        path = Path(self.home_dir) / ".codex" / "sessions" / day / "rollout-a.jsonl"
        path.parent.mkdir(parents=True, exist_ok=True)
        events = (
            {"type": "event_msg", "payload": {"type": "token_count", "rate_limits": limits}} for limits in snapshots
        )
        path.write_text("".join(json.dumps(event) + "\n" for event in events), encoding="utf-8")

    def codex_limits(self, primary_used=52.0, primary_reset=9000):
        return {
            "limit_id": "codex",
            "primary": {"used_percent": primary_used, "window_minutes": 300, "resets_at": self.now + primary_reset},
            "secondary": {"used_percent": 8.0, "window_minutes": 10080, "resets_at": self.now + 300600},
        }

    def test_codex_row_shows_both_windows(self):
        self.write_rollout(self.codex_limits())
        _, lines = self.layout(count=5)
        self.assertTrue(lines[3].startswith("codex  "), lines)
        self.assertIn("5h ▰▰▰▰▰▱▱▱▱▱ 52% ▲темп сброс 2ч30м", lines[3])
        self.assertIn("7d ▰▱▱▱▱▱▱▱▱▱ 8% сброс 3д11ч", lines[3])

    def test_codex_exhausted_limit_keeps_full_bar_over_null_snapshot(self):
        empty = {"limit_id": "premium", "primary": None, "secondary": None}
        self.write_rollout(self.codex_limits(primary_used=100.0), empty)
        _, lines = self.layout(count=5)
        for detail in ("5h ▰▰▰▰▰▰▰▰▰▰ 100%", "сброс 2ч30м", "7d ▰▱▱▱▱▱▱▱▱▱ 8%"):
            self.assertIn(detail, lines[3])

    def test_codex_window_past_reset_reads_zero(self):
        self.write_rollout(self.codex_limits(primary_used=90.0, primary_reset=-60), day_offset=1)
        _, lines = self.layout(count=5)
        self.assertIn("5h ▱▱▱▱▱▱▱▱▱▱ 0%", lines[3])

    def test_codex_weekly_only_window_has_no_pace_marker(self):
        # Окна 5h у Codex больше нет: primary - недельное; темп, как у Claude, только у окон до суток.
        self.write_rollout(
            {
                "primary": {"used_percent": 1.0, "window_minutes": 10080, "resets_at": self.now + 604000},
                "secondary": None,
            }
        )
        _, lines = self.layout(count=5)
        self.assertIn("7d ▱▱▱▱▱▱▱▱▱▱ 1% сброс 6д23ч", lines[3])
