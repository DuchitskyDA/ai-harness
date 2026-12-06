"""Установка глобальных хуков, политики Codex и регистрация Google AI Studio MCP."""

from __future__ import annotations

import hashlib
import json
import os
import re
import shlex
import shutil
import sys
from collections.abc import Callable, Iterator
from datetime import date, time
from pathlib import Path

import tomllib
from _common import IS_WIN
from hook_spec import is_stale_harness_hook, strip_owned_hooks
from install_files import InstallFiles

EVENTS = ("SessionStart", "PostToolUse", "UserPromptSubmit", "Stop", "SessionEnd")
# https://github.com/openai/codex/blob/rust-v0.170.0/codex-rs/prompts/templates/guardian/policy.md
DEFAULT_POLICY = Path(__file__).with_name("codex-guardian-policy-0.170.0.md")
REMOVE = object()
TOML_KEY = r"""(?:[\w-]+|"(?:[^"\\]|\\.)*"|'[^']*')"""
ASSIGNMENT = re.compile(rf"^(\s*({TOML_KEY}(?:\s*\.\s*{TOML_KEY})*)\s*=\s*)")


def hook_command(script: Path) -> str:
    if IS_WIN:
        return f'python -X utf8 -B "{script}"'
    return f"python3 -X utf8 -B {shlex.quote(str(script))}"


def managed_hooks(home: Path, fragment: dict) -> dict:
    managed = {}
    for event in EVENTS:
        groups = []
        for group in fragment["hooks"].get(event, []):
            handlers = []
            for hook in group["hooks"]:
                command = hook_command(Path(hook["args"][-1])) if "args" in hook else hook["command"]
                timeout = min(hook["timeout"], 3) if event == "SessionEnd" else hook["timeout"]
                handlers.append({"type": "command", "command": command, "timeout": timeout})
            groups.append({**group, "hooks": handlers})
        managed[event] = groups
    return managed


def _identity(event: str, group: dict, handler: dict) -> str:
    # Codex discovery.rs + config/fingerprint.rs: SHA-256 of sorted, normalized JSON.
    data = {"event_name": event, "hooks": [{"async": False, **handler}]}
    if event not in ("stop", "user_prompt_submit") and "matcher" in group:
        data["matcher"] = group["matcher"]
    encoded = json.dumps(data, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return "sha256:" + hashlib.sha256(encoded).hexdigest()


def _merge_hooks(path: Path, existing: dict, managed: dict, states: dict) -> tuple[dict, dict]:
    source = existing.get("hooks", {})
    for event, groups in source.items():
        if not isinstance(groups, list) or any(
            not isinstance(group, dict) or not isinstance(group.get("hooks", []), list) for group in groups
        ):
            raise TypeError(f"Codex hooks: {event} must contain matcher groups with hook lists")
    hooks = strip_owned_hooks(source)
    updated = states.copy()
    spellings = tuple(dict.fromkeys((str(path), path.as_posix())))
    for event in dict.fromkeys((*source, *managed)):
        label = re.sub(r"(?<!^)(?=[A-Z])", "_", event).lower()
        groups = hooks.get(event, [])
        prior_managed, pending = _move_hook_states(label, source.get(event, []), spellings, states, updated)
        for key, prefix, group, handler in _managed_slots(label, managed.get(event, []), len(groups), spellings):
            updated.pop(key, None)
            previous = prior_managed.get((prefix, group.get("matcher"), str(handler)))
            if prefix == str(path) or previous is not None:
                pending[key] = {**(previous or {}), "trusted_hash": _identity(label, group, handler)}
        updated.update(pending)
        if event in managed:
            hooks[event] = [*groups, *managed[event]]
    return {**existing, "hooks": hooks}, updated


def _move_hook_states(
    label: str, groups: list, spellings: tuple[str, ...], states: dict, updated: dict
) -> tuple[dict, dict]:
    prior_managed = {}
    pending = {}
    group_index = 0
    for old_group_index, group in enumerate(groups):
        handler_index = 0
        handlers = group.get("hooks", [])
        for old_handler_index, handler in enumerate(handlers):
            owned = is_stale_harness_hook(handler)
            for prefix in spellings:
                original = f"{prefix}:{label}:{old_group_index}:{old_handler_index}"
                if original not in states:
                    continue
                updated.pop(original, None)
                if owned:
                    name = (prefix, group.get("matcher"), str(handler))
                    prior_managed[name] = states[original]
                else:
                    target = f"{prefix}:{label}:{group_index}:{handler_index}"
                    pending[target] = states[original]
            handler_index += not owned
        group_index += bool(handler_index or not handlers)
    return prior_managed, pending


def _managed_slots(
    label: str, groups: list, start: int, spellings: tuple[str, ...]
) -> Iterator[tuple[str, str, dict, dict]]:
    for index, group in enumerate(groups, start=start):
        for slot, handler in enumerate(group["hooks"]):
            for prefix in spellings:
                yield f"{prefix}:{label}:{index}:{slot}", prefix, group, handler


def _table_path(table: dict) -> tuple[str, ...]:
    """Decode quoted and dotted TOML keys using the same parser as the full config."""
    path = []
    while table:
        key, table = next(iter(table.items()))
        path.append(key)
    return tuple(path)


def _set_path(table: dict, path: tuple[str, ...], value: object) -> None:
    for key in path[:-1]:
        table = table.setdefault(key, {})
        if not isinstance(table, dict):
            raise TypeError(f"Codex config: {'.'.join(path[:-1])} must be a TOML table")
    if value is REMOVE:
        table.pop(path[-1], None)
    else:
        table[path[-1]] = value


def _toml_value(value: object) -> str:
    # Only changed assignments are emitted. For inline tables, keep their other values.
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=False).replace("\x7f", r"\u007f")
    if isinstance(value, bool):
        return str(value).lower()
    if isinstance(value, dict):
        return "{ " + ", ".join(f"{_toml_value(k)} = {_toml_value(v)}" for k, v in value.items()) + " }"
    if isinstance(value, list):
        return "[" + ", ".join(map(_toml_value, value)) + "]"
    if isinstance(value, (date, time)):
        return value.isoformat()
    return str(value)


def _read_assignment(lines: list[str], start: int) -> tuple[dict, int]:
    end = start + 1
    statement = lines[start]
    while True:
        try:
            return tomllib.loads(statement), end
        except tomllib.TOMLDecodeError:
            statement += lines[end]
            end += 1


def _replace_assignment(
    match: re.Match[str], parsed: dict, section: tuple[str, ...], remaining: dict, newline: str
) -> list[str] | None:
    relative = _table_path(tomllib.loads(f"[{match[2]}]"))
    path = section + relative
    value = parsed
    for key in relative:
        value = value[key]
    updates = [key for key in remaining if key[: len(path)] == path]
    if not updates:
        return None
    for key in updates:
        replacement = remaining.pop(key)
        if key == path:
            value = replacement
        else:
            _set_path(value, key[len(path) :], replacement)
    return [] if value is REMOVE else [match[1] + _toml_value(value) + newline]


def patch_toml(content: str, changes: dict) -> str:
    """Replace only assignments covering managed paths, including dotted/inline tables."""
    lines = content.splitlines(keepends=True)
    newline = "\r\n" if "\r\n" in content else "\n"
    sections: dict[tuple[str, ...], int] = {(): 0}
    section = ()
    edits = []
    remaining = changes.copy()
    start = 0
    while start < len(lines):
        first = lines[start].lstrip()
        if first.startswith("["):
            # Arrays of tables are unrelated to the managed tables.
            section = None if first.startswith("[[") else _table_path(tomllib.loads(first))
            if section is not None:
                sections[section] = start + 1
        elif match := ASSIGNMENT.match(lines[start]):
            parsed, end = _read_assignment(lines, start)
            if section is not None:
                text = _replace_assignment(match, parsed, section, remaining, newline)
                if text is not None:
                    edits.append((start, end, text))
            start = end
            continue
        start += 1

    inserts = {}
    for key, value in remaining.items():
        if value is REMOVE:
            raise ValueError(f"Codex config: could not find {'.'.join(key)}")
        parent = max((p for p in sections if key[: len(p)] == p and p != key), key=len)
        suffix = ".".join(_toml_value(part) for part in key[len(parent) :])
        inserts.setdefault(sections[parent], []).append(f"{suffix} = {_toml_value(value)}{newline}")
    edits.extend((index, index, text) for index, text in inserts.items())
    for start, end, text in sorted(edits, key=lambda edit: edit[:2], reverse=True):
        if start == end and start and not lines[start - 1].endswith("\n"):
            text = [newline, *text]
        lines[start:end] = text
    return "".join(lines)


def _table(config: dict, key: str) -> dict:
    value = config.get(key, {})
    if not isinstance(value, dict):
        raise TypeError(f"Codex config: {key} must be a TOML table")
    return value


def prepare_codex(home: Path, hooks: dict, template: dict, fragment: dict, compact_prompt: str) -> tuple[dict, bytes]:
    """Preflight обоих файлов. Их запись начинается только после валидации TOML."""
    codex_dir = home / ".codex"
    config_path = codex_dir / "config.toml"
    content = config_path.read_bytes().decode("utf-8") if config_path.is_file() else ""
    config = tomllib.loads(content)
    _table(config, "auto_review")
    _table(config, "memories")
    states = _table(_table(config, "hooks"), "state")
    rendered = managed_hooks(home, fragment)
    hooks, updated = _merge_hooks(codex_dir / "hooks.json", hooks, rendered, states)
    mode = template["autoMode"]
    sections = ("Environment", "Allowed actions", "Restrictions")
    owner_policy = "\n\n".join(
        "\n".join([f"## {heading}", *(f"- {rule}" for rule in mode[key] if rule != "$defaults")])
        for key, heading in zip(("environment", "allow", "soft_deny"), sections, strict=True)
    )
    policy = DEFAULT_POLICY.read_text(encoding="utf-8") + "\n" + owner_policy
    paths: dict[tuple[str, ...], tuple[object, object]] = {
        ("compact_prompt",): (config.get("compact_prompt"), compact_prompt),
        ("auto_review", "policy"): (config.get("auto_review", {}).get("policy"), policy),
        ("memories", "generate_memories"): (config.get("memories", {}).get("generate_memories"), False),
        ("memories", "use_memories"): (config.get("memories", {}).get("use_memories"), False),
    }
    for key in states.keys() | updated.keys():
        before, after = _table(states, key), _table(updated, key)
        for field in before.keys() | after.keys():
            paths["hooks", "state", key, field] = (before.get(field, REMOVE), after.get(field, REMOVE))
    changes = {path: new for path, (old, new) in paths.items() if type(old) is not type(new) or old != new}
    result = patch_toml(content, dict(sorted(changes.items()))) if changes else content
    tomllib.loads(result)
    return hooks, result.encode("utf-8")


def install_codex(home: Path, repo: Path, files: InstallFiles, sources: dict) -> None:
    hooks, config = sources["codex_settings"]
    files.write_json(home / ".codex" / "hooks.json", hooks)
    files.write(home / ".codex" / "config.toml", config)


# Google AI Studio MCP in Codex and the JSON-based runtimes.
MCP_NAME = "google_ai_studio"
GEMINI_MCP = Path(".gemini/config/mcp_config.json")
CLAUDE_MCP = Path(".claude.json")
CODEX_CONFIG = Path(".codex/config.toml")
MCP_KEY_NAMES = ("GEMINI_API_KEY", "GOOGLE_API_KEY")
Reader = Callable[[Path], dict | None]


def _mcp_entry(home: Path) -> dict:
    return {"command": sys.executable, "args": ["-X", "utf8", "-B", str(home / ".harness/google_ai_studio_mcp.py")]}


def _json_paths(home: Path, claude_available: bool) -> list[Path]:
    t3 = home / ".t3/userdata/providers/antigravity"
    targets = [home / GEMINI_MCP]
    targets.extend(sorted(path for path in t3.glob("*/config/mcp_config.json") if path.is_file()))
    if claude_available or os.path.lexists(home / CLAUDE_MCP):
        targets.append(home / CLAUDE_MCP)
    return targets


def _mcp_table(config: dict, key: str, path: Path) -> dict:
    data = config.get(key, {})
    if not isinstance(data, dict):
        raise TypeError(f"{path}: {key}: expected a table or object")
    return data


def prepare_mcp_json(home: Path, files: InstallFiles, claude_available: bool, read_json: Reader) -> dict[Path, dict]:
    configs = {}
    for path in _json_paths(home, claude_available):
        files.check(path)
        if path.is_dir():
            raise TypeError(f"{path}: expected a file")
        data = read_json(path) or {}
        servers = _mcp_table(data, "mcpServers", path)
        configs[path] = {**data, "mcpServers": {**servers, MCP_NAME: _mcp_entry(home)}}
    return configs


def _codex_servers(content: str, path: Path) -> dict:
    try:
        return _mcp_table(tomllib.loads(content), "mcp_servers", path)
    except tomllib.TOMLDecodeError:
        raise ValueError(f"{path}: invalid TOML in Codex MCP configuration") from None


def _codex_changes(current: dict, entry: dict, path: Path) -> dict:
    prefix = ("mcp_servers", MCP_NAME)
    changes: dict[tuple[str, ...], object] = {
        (*prefix, key): value for key, value in entry.items() if current.get(key) != value
    }
    env = _mcp_table(current, "env", path)
    for key in MCP_KEY_NAMES:
        if key in env:
            changes[(*prefix, "env", key)] = REMOVE
    return changes


def prepare_mcp_codex(home: Path, config: bytes) -> bytes:
    path, content, entry = home / CODEX_CONFIG, config.decode("utf-8"), _mcp_entry(home)
    servers = _codex_servers(content, path)
    if MCP_NAME not in servers:
        newline = "\r\n" if "\r\n" in content else "\n"
        section = newline.join(
            [f"[mcp_servers.{MCP_NAME}]", *(f"{key} = {_toml_value(value)}" for key, value in entry.items())]
        )
        candidate = content + newline * 2 + section + newline
        try:
            _codex_servers(candidate, path)
        except ValueError:
            # An inline table cannot be reopened as a new section.
            content = patch_toml(content, {("mcp_servers", MCP_NAME): entry})
        else:
            content = candidate
    else:
        current = _mcp_table(servers, MCP_NAME, path)
        changes = _codex_changes(current, entry, path)
        if changes:
            content = patch_toml(content, changes)
    _codex_servers(content, path)
    return content.encode("utf-8")


def install_mcp(files: InstallFiles, configs: dict[Path, dict]) -> None:
    for path, data in configs.items():
        files.write_json(path, data)


def check_mcp(home: Path, read_json: Reader) -> list[str]:
    problems = []
    entry = _mcp_entry(home)
    for path in _json_paths(home, shutil.which("claude") is not None):
        servers = _mcp_table(read_json(path) or {}, "mcpServers", path)
        if servers.get(MCP_NAME) != entry:
            problems.append(f"{path}: {MCP_NAME} registration differs")
    path = home / CODEX_CONFIG
    if path.is_file():
        servers = _codex_servers(path.read_text(encoding="utf-8"), path)
        if MCP_NAME not in servers or _codex_changes(_mcp_table(servers, MCP_NAME, path), entry, path):
            problems.append(f"{path}: {MCP_NAME} registration differs")
    return problems
