"""Isolated subprocess runner for the real statusline shell and jq modules."""

import json
import os
import re
import shutil
import subprocess
import tempfile
import unittest
from functools import cache
from pathlib import Path

SCRIPT_PATH = Path(__file__).with_name("statusline-command.sh").resolve()
ANSI_RE = re.compile(r"\x1b\[[0-9;]*m")
GREEN = "\x1b[0;38;5;115m"
YELLOW = "\x1b[0;38;5;222m"
RED = "\x1b[0;38;5;210m"
DIM = "\x1b[0;38;5;152m"
RESET = "\x1b[0m"


def _find_sh():
    if sh := shutil.which("sh"):
        return sh
    if git := shutil.which("git"):
        for root in Path(git).parents[:2]:
            sh = root / "usr" / "bin" / "sh.exe"
            if sh.is_file():
                return str(sh)
    return None


SH = _find_sh()


def sh_env():
    env = os.environ.copy()
    env["PATH"] = os.pathsep.join((env.get("PATH", ""), str(Path(SH).parent)))
    return env


@cache
def has_jq(path, localappdata):
    probe = r"""
command -v jq >/dev/null 2>&1 && exit 0
case "$(uname -s)" in
  Darwin) PATH="$PATH:/opt/homebrew/bin:/usr/local/bin" ;;
  MINGW*|MSYS*|CYGWIN*) PATH="$PATH:${LOCALAPPDATA//\\//}/Microsoft/WinGet/Links" ;;
esac
command -v jq >/dev/null 2>&1
"""
    env = sh_env() | {"PATH": path, "LOCALAPPDATA": localappdata}
    return subprocess.run([SH, "-c", probe], env=env, timeout=10, check=False).returncode == 0


def iso_ts(dt):
    return dt.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def full_payload(now, cwd):
    return {
        "workspace": {"current_dir": cwd},
        "model": {"display_name": "Opus 5.5"},
        "effort": {"level": "high"},
        "thinking": {"enabled": True},
        "context_window": {"used_percentage": 37},
        "rate_limits": {
            "five_hour": {"used_percentage": 62, "resets_at": now + 9000},
            "seven_day": {"used_percentage": 41, "resets_at": now + 300600},
        },
        "cost": {
            "total_api_duration_ms": 780000,
            "total_cost_usd": 4.12,
            "total_lines_added": 214,
            "total_lines_removed": 37,
        },
        "pr": {"number": 41, "review_state": "approved"},
        "prompt_cache": {
            "hit_ratio": 0.93,
            "misses": 2,
            "warm": True,
            "expires_at": now + 2430,
            "last_miss_cause": {"causes": ["tools_changed"]},
        },
    }


@unittest.skipIf(SH is None, "sh not found on PATH or in Git for Windows usr/bin")
class StatuslineCase(unittest.TestCase):
    requires_jq = True

    def setUp(self):
        env = sh_env()
        if self.requires_jq and not has_jq(env["PATH"], env.get("LOCALAPPDATA", "")):
            self.skipTest("jq unavailable to sh")
        tmp = tempfile.TemporaryDirectory(prefix="statusline_")
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.home_dir, self.work_dir = str(root / "home"), str(root / "work")
        (root / "home" / ".claude").mkdir(parents=True)
        (root / "work").mkdir()

    def run_statusline(self, payload, extra_path=None, columns=None, script=SCRIPT_PATH):
        env = sh_env()
        env.update(HOME=self.home_dir, XDG_CACHE_HOME=str(Path(self.home_dir) / ".cache"))
        env.pop("COLUMNS", None)
        if columns is not None:
            env["COLUMNS"] = str(columns)
        if extra_path:
            env["PATH"] = os.pathsep.join((str(extra_path), env["PATH"]))
        proc = subprocess.run(
            [SH, script], input=json.dumps(payload).encode(), capture_output=True, timeout=30, env=env, check=False
        )
        out, err = (data.decode("utf-8", "replace") for data in (proc.stdout, proc.stderr))
        return proc.returncode, out, err, ANSI_RE.sub("", out)

    def render(self, payload, *, count=4, **options):
        rc, out, err, clean = self.run_statusline(payload, **options)
        self.assertEqual((rc, err), (0, ""), out)
        self.assertNotIn("\r", out)
        lines = clean.split("\n")
        self.assertEqual(len(lines), count, out)
        return out, lines

    def write_shim(self, directory, name, content):
        path = Path(directory) / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("#!/bin/sh\n" + content, encoding="utf-8", newline="\n")
        path.chmod(0o755)

    def make_transcript(self, records):
        path = Path(self.work_dir) / "transcript.jsonl"
        path.write_text("".join(json.dumps(row) + "\n" for row in records), encoding="utf-8")
        return str(path)
