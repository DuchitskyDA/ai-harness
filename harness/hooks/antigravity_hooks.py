"""Нативные хуки Antigravity."""

from __future__ import annotations

import json
import os
import re
import sys
from collections.abc import Iterator
from pathlib import Path

# ~/.harness points to the checkout's harness directory.
sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from harness.lessons import lesson_index
from harness.metrics_health import session_digest

CARD = "Оснастка harness активна. Правила: ~/.gemini/GEMINI.md и ~/.harness/POLICY.md."
CONTEXT_LIMIT = 9000
SHELL_PARTS = re.compile(r"""(?P<separator>[;&|()\n]+)|(?:'[^']*'|"(?:[\\\x60].|[^"\\\x60])*"|[^\s;&|()'"])+""")


def _commands(line: str) -> Iterator[list[str]]:
    # Quoted search patterns and shell arguments may contain literal separators.
    words = []
    for part in SHELL_PARTS.finditer(line):
        if part.group("separator"):
            if words:
                yield words
                words = []
        else:
            words.append(part.group().strip("\"'"))
    if words:
        yield words


def _command_name(word: str) -> str:
    return re.split(r"[\\/]", word)[-1].lower().removesuffix(".exe")


def _deny_reason(line: str) -> str:
    for command, *args in _commands(line):
        name = _command_name(command)
        words = [arg.lower() for arg in args]
        flags = {word.partition(":")[0] for word in words}
        if (
            name in {"pkill", "killall"}
            or (name == "taskkill" and "/im" in flags)
            or (name == "stop-process" and flags & {"-name", "-processname"})
        ):
            return "На локальной машине запрещено завершать процессы по имени образа."
    return ""


def _conversation_id(payload: dict) -> str:
    value = payload.get("conversationId")
    return value if isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9-]+", value) else ""


def _state_dir() -> Path:
    if sys.platform == "win32":
        local_app_data = os.environ.get("LOCALAPPDATA")
        state = Path(local_app_data) if local_app_data else Path.home() / "AppData" / "Local"
    else:
        state = Path.home() / ".local" / "state"
    return state / "harness" / "tmp" / "ag-pr-check"


def _command_line(tool: dict) -> str:
    args = tool.get("args")
    line = args.get("CommandLine") if isinstance(args, dict) else None
    return line if isinstance(line, str) else ""


def _is_pr_check(name: str, args: list[str]) -> bool:
    if name == "pr_assets.py":
        return args[:1] == ["check"]
    if not re.fullmatch(r"python(?:3(?:\.\d+)?)?", name):
        return False
    # Only the script operand counts. Python -c, -m and informational options run no script.
    remaining = iter(args)
    for arg in remaining:
        if arg in {"-X", "-W"}:
            next(remaining, None)
        elif not re.fullmatch(r"-(?:[bBdEIOPqRsSuv]+|[XW].+)", arg):
            return _command_name(arg) == "pr_assets.py" and next(remaining, None) == "check"
    return False


def _pr_check_pending(tool: dict) -> bool | None:
    name = tool.get("name")
    if name in ("mcp_t3-code_pull_request_create", "mcp_t3-code_pull_request_update"):
        return True
    if name != "run_command":
        return None
    pending = None
    for command, *args in _commands(_command_line(tool)):
        name = _command_name(command)
        if (name, *args[:2]) in {
            ("gh", "pr", "create"),
            ("gh", "pr", "edit"),
            ("glab", "mr", "create"),
            ("glab", "mr", "update"),
        }:
            pending = True
        elif _is_pr_check(name, args):
            pending = False
    return pending


def _post_tool_use(payload: dict) -> dict:
    if payload.get("error") or not (sid := _conversation_id(payload)):
        return {}
    tool = payload.get("toolCall")
    if isinstance(tool, dict) and (pending := _pr_check_pending(tool)) is not None:
        marker = _state_dir() / f"{sid}.flag"
        if pending:
            marker.parent.mkdir(parents=True, exist_ok=True)
            marker.touch()
        else:
            marker.unlink(missing_ok=True)
    return {}


def _stop(payload: dict) -> dict:
    if payload.get("continuationActive") or payload.get("terminationReason") != "NO_TOOL_CALL":
        return {}
    sid = _conversation_id(payload)
    if not sid or not (_state_dir() / f"{sid}.flag").is_file():
        return {}
    return {
        "decision": "continue",
        "reason": "Создан или обновлён PR/MR, но не выполнен успешный pr_assets.py check. "
        "Выполни `python -X utf8 -B ~/.harness/pr_assets.py check <ссылка на PR/MR>`, исправь все нарушения "
        "(включая таблицу «До | После» со снимками при UI-правках) и убедись, "
        "что проверка завершилась с кодом 0, прежде чем отчитываться владельцу.",
    }


def _append_digest(card: str) -> str:
    try:
        digest = session_digest()
    except (OSError, ValueError):
        return card
    if digest and len(card) + 1 + len(digest) <= CONTEXT_LIMIT:
        return f"{card}\n{digest}"
    return card


def _session_start(payload: dict) -> dict:
    card = CARD
    if sid := _conversation_id(payload):
        suffix = f" Сессия: {sid}."
        if len(card) + len(suffix) + 2 <= CONTEXT_LIMIT:
            card += suffix
    head = _append_digest(card)
    indexes = lesson_index(payload.get("cwd"), max(0, CONTEXT_LIMIT - len(head) - 2))
    context = f"{head}\n\n{indexes}" if indexes else head
    return {"injectSteps": [{"systemMessage": {"systemMessage": context}}]}


def handle(payload: object) -> dict:
    if not isinstance(payload, dict):
        return {}
    match payload.get("hookEventName"):
        case "SessionStart":
            return _session_start(payload)
        case "PreToolUse":
            tool = payload.get("toolCall")
            if (
                isinstance(tool, dict)
                and tool.get("name") == "run_command"
                and (reason := _deny_reason(_command_line(tool)))
            ):
                return {"decision": "deny", "reason": reason}
            return {"decision": "allow"}
        case "PostToolUse":
            return _post_tool_use(payload)
        case "Stop":
            return _stop(payload)
        case _:
            return {}


def main() -> int:
    try:
        response = handle(json.loads(sys.stdin.buffer.read().decode("utf-8-sig")))
    except (OSError, ValueError, RuntimeError):
        response = {}
    sys.stdout.buffer.write((json.dumps(response, ensure_ascii=False) + "\n").encode("utf-8"))
    return 0


if __name__ == "__main__":
    sys.exit(main())
