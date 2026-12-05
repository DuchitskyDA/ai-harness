"""Установка оснастки в ~/.claude, ~/.codex, ~/.gemini и ~/.agents из этого checkout.

Без аргументов - план без записей и команд; --apply - установка. Своды и роли
собираются из harness/core, скиллы копируются, ~/.harness - ссылка на
<checkout>/harness, settings.json сливается с фрагментом claude/settings.example.json.
Повтор с теми же входами ничего не меняет. Последняя строка stdout - JSON итога.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

import build_core
import install_codex
import install_dependencies
from _common import IS_WIN, read_json, read_utf8
from hook_spec import merge_settings, render_settings
from install_files import (
    InstallFiles,
    UnsafePath,
    ensure_harness_root,
    link_target,
    remove_git_hooks,
    same_path,
    same_tree,
)

# Прежние роли оснастки, отсутствующие в новой сборке, снимаются с бэкапом.
LEGACY_ROLES = (
    "worker",
    "mechanical",
    "researcher",
    "auditor",
    "spec",
    "plan-reviewer",
    "complex",
    "ops",
    "ops-lite",
    "reviewer",
    "adversarial",
    "codex-worker",
    "implementer",
    "validator",
)
# Снятые из поставки скиллы (beads - 30.10): копия, ссылка и дубль Codex снимаются с бэкапом.
LEGACY_SKILLS = ("beads",)
BUILTIN_DENY = Path(".claude") / "harness-builtin-deny.json"
GEMINI_DIGEST = Path(".gemini/GEMINI.md")
GEMINI_SKILLS = Path(".gemini/config/skills")
SKILL_LINKS = (Path(".claude/skills"), GEMINI_SKILLS)
PAYLOAD = "/harness/snapshots/releases/"


ANTIGRAVITY_HOOKS = Path(".gemini/config/hooks.json")


def antigravity_hooks(home: Path) -> dict:
    command = install_codex.hook_command(home / ".harness" / "hooks" / "antigravity_hooks.py")
    handler = {"type": "command", "command": command, "timeout": 10}
    return {
        "SessionStart": [handler],
        "PreToolUse": [{"matcher": "run_command", "hooks": [handler]}],
        "PostToolUse": [
            {
                "matcher": "run_command|mcp_t3-code_pull_request_create|mcp_t3-code_pull_request_update",
                "hooks": [handler],
            }
        ],
        "Stop": [handler],
    }


OPENCODE_RULES = Path(".config/opencode/AGENTS.md")
TAIL_NAME = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_-]*")


def opencode_digest(core: Path) -> bytes | None:
    path = core / "ext.json"
    try:
        registry = json.loads(read_utf8(path).strip() or "{}")
    except FileNotFoundError:
        return None
    except ValueError:
        raise ValueError(f"{path}: invalid JSON") from None

    if not isinstance(registry, dict) or registry.keys() - {"opencode"}:
        raise ValueError(f"{path}: expected an object with only the opencode key")
    if not registry:
        return None

    entry = registry["opencode"]
    tails = entry.get("tails") if isinstance(entry, dict) else None
    if (
        not isinstance(tails, list)
        or not tails
        or not all(isinstance(tail, str) and TAIL_NAME.fullmatch(tail) for tail in tails)
    ):
        raise ValueError(f"{path}: opencode: expected tails as a non-empty list of safe names")
    missing = [tail for tail in tails if not (core / "model" / f"{tail}.md").is_file()]
    if missing:
        raise ValueError(f"{path}: opencode: no model tail for {', '.join(missing)}")
    return build_core.digest("opencode", tails, core_dir=core).encode("utf-8")


def install_ext(home: Path, repo: Path, files: InstallFiles) -> None:
    content = opencode_digest(repo / "harness" / "core")
    if content is not None:
        files.write(home / OPENCODE_RULES, content)


class StepError(Exception):
    def __init__(self, step: str, reason: str) -> None:
        super().__init__(reason)
        self.step = step


# --- входы ----------------------------------------------------------------------------------


def read_json_object(path: Path) -> dict | None:
    if not path.is_file():
        return None
    try:
        data = read_json(path)
    except ValueError as error:
        raise ValueError(f"{path}: invalid JSON ({error.__class__.__name__})") from None
    if not isinstance(data, dict):
        raise TypeError(f"{path}: expected JSON object")
    return data


def claude_defaults(claude: str) -> list[str]:
    """Встроенные hard_deny из `claude auto-mode defaults`; любой сбой - отказ до записи."""
    try:
        result = subprocess.run(
            [claude, "auto-mode", "defaults"],
            shell=False,
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=30,
            check=False,
        )
    except (OSError, subprocess.SubprocessError) as error:
        raise ValueError(f"claude auto-mode defaults: {type(error).__name__}") from None
    if result.returncode != 0:
        raise ValueError(f"claude auto-mode defaults exited {result.returncode}")
    try:
        data = json.loads(result.stdout)
    except ValueError:
        raise ValueError("claude auto-mode defaults: stdout is not JSON") from None
    hard = data.get("hard_deny") if isinstance(data, dict) else None
    if (
        not isinstance(hard, list)
        or not hard
        or not all(isinstance(rule, str) and rule.strip() and rule != "$defaults" for rule in hard)
    ):
        raise ValueError("claude auto-mode defaults: hard_deny is not a non-empty list of rules")
    return hard


def read_sources(repo: Path) -> dict:
    core_dir = repo / "harness" / "core"
    claude_roles = build_core.roles("claude", core_dir=core_dir)
    codex_roles = build_core.roles("codex", core_dir=core_dir)
    core_files = {
        Path(".claude/CLAUDE.md"): build_core.digest("claude", "anthropic", core_dir=core_dir),
        Path(".codex/AGENTS.md"): build_core.digest("codex", "openai", core_dir=core_dir),
        GEMINI_DIGEST: build_core.digest("antigravity", "google", core_dir=core_dir),
    }
    core_files.update((Path(".claude/agents") / name, text) for name, text in claude_roles.items())
    core_files.update((Path(".codex/agents") / name, text) for name, text in codex_roles.items())
    skills = {d.name: d for d in sorted((repo / "claude" / "skills").iterdir()) if (d / "SKILL.md").is_file()}
    template = read_json_object(repo / "claude" / "settings.example.json")
    if not claude_roles or not codex_roles or not skills or template is None:
        raise ValueError(f"{repo}: ready roles, skills or settings template missing")
    return {
        "core_files": {path: text.encode("utf-8") for path, text in core_files.items()},
        "compact_prompt": build_core.compact(core_dir=core_dir),
        "skills": skills,
        "template": template,
    }


# --- скиллы ---------------------------------------------------------------------------------


def _own_skill_link(entry: Path, name: str, repo: Path) -> bool:
    """Ссылка на поставку: repo/claude/skills/<name> или payload снимка релиза."""
    target = link_target(entry)
    if target is None:
        return False
    text = target.replace("\\", "/").rstrip("/").lower()
    if not text.endswith(f"/claude/skills/{name.lower()}"):
        return False
    return (PAYLOAD in text and "/payload/" in text) or same_path(
        entry.parent / target, repo / "claude" / "skills" / name
    )


def legacy_claude_skills(home: Path, managed: dict) -> dict[str, Path]:
    """Пользовательские скиллы реального ~/.claude/skills, которых нет в canonical."""
    root, canonical = home / ".claude" / "skills", home / ".agents" / "skills"
    if link_target(root) is not None or not root.is_dir():
        return {}
    add = {}
    for entry in sorted(root.iterdir()):
        if entry.name in managed or entry.name in LEGACY_SKILLS or entry.name.startswith("."):
            continue
        if not (entry / "SKILL.md").is_file():
            continue
        existing = canonical / entry.name
        if not os.path.lexists(existing):
            add[entry.name] = entry
        elif not same_tree(entry, existing):
            raise ValueError(f"skill {entry.name}: {root} and {canonical} hold different versions")
    return add


def codex_duplicates(home: Path, repo: Path, managed: dict) -> list[Path]:
    """Дубли поставки в ~/.codex/skills: Codex видит ~/.agents/skills сам. Прочее - сохранить."""
    root = home / ".codex" / "skills"
    if link_target(root) is not None or not root.is_dir():
        return []
    found = []
    for entry in sorted(root.iterdir()):
        if entry.name not in managed:
            continue
        if _own_skill_link(entry, entry.name, repo) or same_tree(entry, managed[entry.name]):
            found.append(entry)
        else:
            print(f"skills: {entry} differs from the managed {entry.name}; left in place")
    return found


def retired_skills(home: Path, managed: dict) -> list[Path]:
    """Снятые скиллы поставки в ~/.agents/skills и в реальном ~/.codex/skills (ссылку на каталог не обходим)."""
    roots = [home / ".agents" / "skills"]
    if link_target(home / ".codex" / "skills") is None:
        roots.append(home / ".codex" / "skills")
    return [
        root / name for name in LEGACY_SKILLS if name not in managed for root in roots if os.path.lexists(root / name)
    ]


# --- шаги -----------------------------------------------------------------------------------


def check_gemini_skills(home: Path, files: InstallFiles) -> None:
    link = home / GEMINI_SKILLS
    destination = files.check(link)
    canonical = home / ".agents" / "skills"
    codex = home / ".codex" / "skills"
    for reserved in (canonical, codex, Path(os.path.realpath(canonical)), Path(os.path.realpath(codex))):
        if destination == reserved or (
            destination.name == reserved.name
            and destination.parent.is_dir()
            and reserved.parent.is_dir()
            and destination.parent.samefile(reserved.parent)
        ):
            raise UnsafePath(f"unsafe target {link} -> {destination}: aliases {reserved}")


def preflight(home: Path, repo: Path, files: InstallFiles) -> dict:
    """Всё чтение и проверки до первой записи: исходники, текущие settings, defaults."""
    sources = read_sources(repo)
    ensure_harness_root(home, repo)
    claude = shutil.which("claude")
    targets = [
        home / ".claude" / "CLAUDE.md",
        home / ".codex" / "AGENTS.md",
        home / GEMINI_DIGEST,
        home / ".claude" / "agents" / "x",
        home / ".codex" / "agents" / "x",
        home / ".agents" / "skills" / "x",
        home / ".claude" / "skills",
        home / ".codex" / "hooks.json",
        home / ".codex" / "config.toml",
        home / ANTIGRAVITY_HOOKS,
    ]
    if claude is not None:
        targets.extend([home / ".claude" / "settings.json", home / BUILTIN_DENY])
    for target in targets:
        files.check(target)
    sources["mcp"] = install_codex.prepare_mcp_json(home, files, claude is not None, read_json_object)
    check_gemini_skills(home, files)
    sources["legacy_skills"] = legacy_claude_skills(home, sources["skills"])
    sources["codex_dups"] = codex_duplicates(home, repo, sources["skills"])
    sources["retired_skills"] = retired_skills(home, sources["skills"])
    for path in sources["retired_skills"]:
        files.check(path)
    codex_hooks = read_json_object(home / ".codex" / "hooks.json")
    if codex_hooks is not None and not isinstance(codex_hooks.get("hooks", {}), dict):
        raise ValueError(f"{home / '.codex' / 'hooks.json'}: hooks: expected object")
    current_antigravity = read_json_object(home / ANTIGRAVITY_HOOKS) or {}
    sources["antigravity_hooks"] = {**current_antigravity, "harness": antigravity_hooks(home)}
    fragment = render_settings(sources["template"], home=home, repo=repo, windows=IS_WIN)
    if claude is not None:
        current = read_json_object(home / ".claude" / "settings.json") or {}
        previous = read_json_object_list(home / BUILTIN_DENY)
        builtins = claude_defaults(claude)
        sources["settings"] = merge_settings(current, fragment, builtins, previous)
        sources["builtins"] = builtins
    hooks, config = install_codex.prepare_codex(
        home, codex_hooks or {}, sources["template"], fragment, sources["compact_prompt"]
    )
    sources["codex_settings"] = hooks, install_codex.prepare_mcp_codex(home, config)
    return sources


def read_json_object_list(path: Path) -> list[str]:
    if not path.is_file():
        return []
    try:
        data = read_json(path)
    except ValueError:
        raise ValueError(f"{path}: invalid JSON") from None
    if not isinstance(data, list) or not all(isinstance(item, str) for item in data):
        raise ValueError(f"{path}: expected list of strings")
    return data


def retired_roles(core_files: dict[Path, bytes]) -> list[Path]:
    legacy = [
        Path(runtime) / "agents" / f"{name}{extension}"
        for runtime, extension in ((".claude", ".md"), (".codex", ".toml"))
        for name in LEGACY_ROLES
    ]
    return [path for path in legacy if path not in core_files]


def install_files_step(home: Path, files: InstallFiles, sources: dict) -> None:
    for target, content in sources["core_files"].items():
        files.write(home / target, content)
    for path in retired_roles(sources["core_files"]):
        files.remove(home / path)


def install_skills(home: Path, files: InstallFiles, sources: dict) -> None:
    canonical = home / ".agents" / "skills"
    for name, source in {**sources["skills"], **sources["legacy_skills"]}.items():
        files.copy(source, canonical / name)
    for link in SKILL_LINKS:
        files.link_directory(home / link, canonical)
    for stale in sources["codex_dups"] + sources["retired_skills"]:
        files.remove(stale)


def install_settings(home: Path, repo: Path, files: InstallFiles, sources: dict) -> None:
    if "settings" in sources:
        files.write_json(home / ".claude" / "settings.json", sources["settings"])
        files.write_json(home / BUILTIN_DENY, sources["builtins"])
    install_codex.install_codex(home, repo, files, sources)
    files.write_json(home / ANTIGRAVITY_HOOKS, sources["antigravity_hooks"])


def run_apply(home: Path, repo: Path, files: InstallFiles, done: list[str]) -> tuple[dict, bool]:
    step = "preflight"
    try:
        sources = preflight(home, repo, files)

        steps = [
            (
                "harness link",
                lambda: ensure_harness_root(home, repo, files=files),
            ),
            ("policy and roles", lambda: install_files_step(home, files, sources)),
            ("skills", lambda: install_skills(home, files, sources)),
            ("settings", lambda: install_settings(home, repo, files, sources)),
            ("mcp", lambda: install_codex.install_mcp(files, sources["mcp"])),
            ("external runtimes", lambda: install_ext(home, repo, files)),
            ("git hooksPath", lambda: remove_git_hooks(repo, files)),
        ]
        for step, action in steps:
            action()
            done.append(step)
        step = "dependencies"
        dependencies = install_dependencies.ensure_dependencies(home, repo, files)
        done.append(step)
    except (OSError, ValueError, TypeError, RuntimeError, subprocess.SubprocessError) as error:
        raise StepError(step, str(error)) from None
    return dependencies, "settings" in sources


def plan(home: Path, repo: Path) -> None:
    print(f"install plan: {repo} -> {home}")
    for line in (
        "~/.harness -> <checkout>/harness (symlink; junction on Windows without symlink privilege)",
        "harness/core -> ~/.claude/CLAUDE.md, ~/.codex/AGENTS.md, ~/.gemini/GEMINI.md and roles for Claude and Codex",
        "skills in ~/.agents/skills, ~/.claude/skills -> ~/.agents/skills",
        "~/.gemini/config/skills -> ~/.agents/skills",
        "~/.gemini/config/hooks.json merged with the harness hook group",
        "~/.claude/settings.json merged with claude/settings.example.json if the Claude CLI is available",
        "~/.codex/hooks.json merged; ~/.codex/config.toml updated with trust, Auto-review, memories and compact_prompt",
        "google_ai_studio MCP registered in Antigravity, existing T3 Antigravity instances, Codex and available Claude Code",
        "harness/core/ext.json -> ~/.config/opencode/AGENTS.md (OpenCode rules)",
        "core.hooksPath of the checkout removed; Playwright checked",
        "nothing written; run with --apply",
    ):
        print("  " + line)


def main(argv: list[str] | None = None, *, home: Path | None = None, repo: Path | None = None) -> int:
    parser = argparse.ArgumentParser(prog="install.py", description=(__doc__ or "").partition("\n")[0])
    parser.add_argument("--apply", action="store_true", help="install (default: show the plan)")
    try:
        args = parser.parse_args(argv)
    except SystemExit as exit_:
        return int(exit_.code or 0)
    home = Path(home or Path.home()).absolute()
    repo = Path(repo or Path(__file__).resolve().parents[1]).absolute()
    if not args.apply:
        plan(home, repo)
        return 0
    files, done = InstallFiles(home, repo), []
    try:
        dependencies, claude_settings_enabled = run_apply(home, repo, files, done)
    except (StepError, KeyboardInterrupt) as error:
        summary = files.finish()
        if isinstance(error, KeyboardInterrupt):
            print("install: interrupted", file=sys.stderr)
        else:
            print(f"install: {error.step}: {error}", file=sys.stderr)
        if summary["backup"] or done:
            print(f"install: backup: {summary['backup']}; done: {', '.join(done) or 'none'}", file=sys.stderr)
        return 130 if isinstance(error, KeyboardInterrupt) else 1
    summary = files.finish()
    changed = summary["changed"] + sum(status != "present" for status in dependencies.values())
    result = {
        "status": "installed" if changed else "unchanged",
        "changed": changed,
        "backup": summary["backup"],
        "dependencies": dependencies,
    }
    if not claude_settings_enabled:
        result["claude_settings"] = "skipped (claude CLI not found)"
        print(f"install: Claude settings {result['claude_settings']}", file=sys.stderr)
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
