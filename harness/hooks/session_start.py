"""SessionStart: карточка одной строкой JSON на stdout, export HARNESS_SESSION дописывается в CLAUDE_ENV_FILE."""

from __future__ import annotations

import json
import os
import re
import sys
from pathlib import Path

# The installed ~/.harness directory links to the checkout's harness directory.
sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from harness.lessons import lesson_index
from harness.metrics_health import session_digest

CARD = "Оснастка harness активна. Правила: ~/.claude/CLAUDE.md и ~/.harness/POLICY.md."
CODEX_CARD = "Оснастка harness активна. Правила: ~/.codex/AGENTS.md и ~/.harness/POLICY.md."
SESSION_ID_PATTERN = "[A-Za-z0-9-]+"
CONTEXT_LIMIT = 9000


def _is_codex(payload: dict) -> bool:
    return isinstance(payload.get("model"), str) and isinstance(payload.get("permission_mode"), str)


def _append_digest(card: str) -> str:
    try:
        digest = session_digest()
    except (OSError, ValueError):
        return card
    if digest and len(card) + 1 + len(digest) <= CONTEXT_LIMIT:
        return f"{card}\n{digest}"
    return card


def handle(payload: dict) -> dict | None:
    sid = payload.get("session_id")
    ok = (
        payload.get("hook_event_name") == "SessionStart"
        and isinstance(sid, str)
        and re.fullmatch(SESSION_ID_PATTERN, sid)
    )
    if not ok:
        return None
    card = CODEX_CARD if _is_codex(payload) else CARD
    head = _append_digest(card)
    indexes = lesson_index(payload.get("cwd"), max(0, CONTEXT_LIMIT - len(head) - 2))
    context = f"{head}\n\n{indexes}" if indexes else head
    return {"hookSpecificOutput": {"hookEventName": "SessionStart", "additionalContext": context}}


def persist_session(session_id: str, env_file: str | None) -> bool:
    if not env_file or not re.fullmatch(SESSION_ID_PATTERN, session_id):
        return False
    try:
        # ведущий LF отделяет запись от чужой последней строки без перевода строки
        with open(env_file, "a", encoding="utf-8", newline="\n") as handle_:
            handle_.write(f"\nexport HARNESS_SESSION={session_id}\n")
    except OSError:
        return False
    return True


def main() -> int:
    try:
        payload = json.loads(sys.stdin.buffer.read().decode("utf-8-sig"))
    except (ValueError, RecursionError):
        payload = None
    card = handle(payload) if isinstance(payload, dict) else None
    if card is None or not isinstance(payload, dict):
        print("harness hooks: invalid input", file=sys.stderr)
        return 0
    env_file = os.environ.get("CLAUDE_ENV_FILE")
    # Codex передаёт режим и модель в SessionStart, а id для команд задаёт сам.
    codex = env_file is None and _is_codex(payload)
    if not codex and not persist_session(payload["session_id"], env_file):
        print("harness hooks: session export unavailable", file=sys.stderr)
    sys.stdout.buffer.write((json.dumps(card, ensure_ascii=False) + "\n").encode("utf-8"))  # LF и на Windows
    return 0


if __name__ == "__main__":
    sys.exit(main())
