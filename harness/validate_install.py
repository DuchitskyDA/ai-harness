"""Read-only проверка установки против текущего контракта install.py; без записей и моделей.

Коды выхода: 0 - контракт выполнен, 1 - расхождение, 2 - неверные аргументы.
Свежесть встроенных правил autoMode другой версии CLI здесь не утверждается:
её проверяет живой `claude auto-mode config` у оркестратора.
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import install
import install_dependencies
import tomllib
from _common import IS_WIN
from hook_spec import hook_text, is_stale_harness_hook, render_settings
from install_codex import check_mcp as check_google_mcp
from install_codex import managed_hooks
from install_files import InstallFiles, link_target, same_path, same_tree


def _check_claude(home: Path) -> bool:
    return os.path.lexists(home / ".claude" / "settings.json") or shutil.which("claude") is not None


def _settings(home: Path) -> dict:
    return install.read_json_object(home / ".claude" / "settings.json") or {}


def check_link(home: Path, repo: Path, sources: dict) -> list[str]:
    target = home / ".harness"
    ok = link_target(target) is not None and same_path(target, repo / "harness")
    return [] if ok else [f"{target} is not a link to {repo / 'harness'}"]


def check_files(home: Path, repo: Path, sources: dict) -> list[str]:
    problems = [
        f"{home / target} differs from harness/core"
        for target, content in sources["core_files"].items()
        if (target == install.GEMINI_DIGEST and link_target(home / target) is not None)
        or not (home / target).is_file()
        or (home / target).read_bytes() != content
    ]
    return problems + [
        f"retired role {home / path} present"
        for path in install.retired_roles(sources["core_files"])
        if os.path.lexists(home / path)
    ]


def check_skills(home: Path, repo: Path, sources: dict) -> list[str]:
    canonical = home / ".agents" / "skills"
    problems = [
        f"skill {name} differs from {source}"
        for name, source in sources["skills"].items()
        if not same_tree(source, canonical / name)
    ]
    for relative in install.SKILL_LINKS:
        link = home / relative
        if link_target(link) is None or not same_path(link, canonical):
            problems.append(f"{link} is not a link to {canonical}")
    codex = home / ".codex" / "skills"
    problems += [f"retired skill {p} present" for p in install.retired_skills(home, sources["skills"])]
    return problems + [f"duplicate skill {codex / n}" for n, s in sources["skills"].items() if same_tree(codex / n, s)]


def _check_codex_hooks(home: Path, expected: dict) -> list[str]:
    codex = install.read_json_object(home / ".codex" / "hooks.json") or {}
    hooks = codex.get("hooks") or {}
    managed = managed_hooks(home, expected)
    problems = []
    for event in dict.fromkeys((*hooks, *managed)):
        wanted = managed.get(event, [])
        actual = []
        for group in hooks.get(event, []):
            owned = [handler for handler in group.get("hooks", []) if is_stale_harness_hook(handler)]
            if owned:
                actual.append({**group, "hooks": owned})
        current_commands = {hook_text(handler) for group in wanted for handler in group["hooks"]}
        if any(hook_text(handler) not in current_commands for group in actual for handler in group["hooks"]):
            problems.append(f"codex hooks.json: legacy {event}")
        elif actual != wanted:
            problems.append(f"codex hooks.json: {event} differs from the expected hooks")
    return problems


def check_hooks(home: Path, repo: Path, sources: dict) -> list[str]:
    expected = render_settings(sources["template"], home=home, repo=repo, windows=IS_WIN)
    problems = _check_codex_hooks(home, expected)
    antigravity = install.read_json_object(home / install.ANTIGRAVITY_HOOKS) or {}
    if antigravity.get("harness") != install.antigravity_hooks(home):
        problems.append("antigravity hooks.json: harness differs from the expected hooks")
    if not _check_claude(home):
        return problems
    hooks = _settings(home).get("hooks") or {}
    for event in set(hooks) | set(expected["hooks"]):
        want = [h for e in expected["hooks"].get(event, []) for h in e["hooks"]]
        got = [h for e in hooks.get(event, []) for h in e.get("hooks", []) if is_stale_harness_hook(h)]
        if got != want:
            problems.append(f"{event}: own hooks {[hook_text(h) for h in got]} != {[hook_text(h) for h in want]}")
    return problems


def validate_ext(home: Path, repo: Path) -> list[str]:
    try:
        content = install.opencode_digest(repo / "harness" / "core")
        if content is None:
            return []
        path = InstallFiles(home, repo).check(home / install.OPENCODE_RULES)
        if link_target(path) is not None or path.read_bytes() != content:
            return [f"{path}: differs from the harness digest"]
    except FileNotFoundError as error:
        return [f"{error.filename}: {error.strerror}"]
    except (OSError, ValueError) as error:
        return [str(error)]
    return []


def _check_claude_settings(home: Path, sources: dict) -> list[str]:
    data = _settings(home)
    permissions, auto = data.get("permissions") or {}, data.get("autoMode") or {}
    owner_rules = [r for r in sources["template"]["autoMode"]["soft_deny"] if r != "$defaults"]
    facts = {
        "model opus": data.get("model") == "opus",
        "effortLevel medium": data.get("effortLevel") == "medium",
        "defaultMode auto": permissions.get("defaultMode") == "auto",
        "bypass disabled": permissions.get("disableBypassPermissionsMode") == "disable",
        "typescript-lsp off": (data.get("enabledPlugins") or {}).get("typescript-lsp@claude-plugins-official") is False,
        "no outputStyle harness": data.get("outputStyle") != "harness",
        "SessionEnd timeout env": (data.get("env") or {}).get("CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS") == "15000",
        "hard_deny only template stub": bool(auto.get("hard_deny"))
        and auto["hard_deny"] == sources["template"]["autoMode"]["hard_deny"],
        "soft_deny owner rules": (auto.get("soft_deny") or [None])[0] == "$defaults"
        and all(r in auto["soft_deny"] for r in owner_rules),
    }
    return [f"settings: {name}" for name, ok in facts.items() if not ok]


def check_settings(home: Path, repo: Path, sources: dict) -> list[str]:
    problems = _check_claude_settings(home, sources) if _check_claude(home) else []
    config_path = home / ".codex" / "config.toml"
    config = tomllib.loads(config_path.read_text(encoding="utf-8")) if config_path.is_file() else {}
    if config.get("compact_prompt") != sources["compact_prompt"]:
        problems.append("codex config.toml: compact_prompt differs from harness/core")
    return problems


def check_git(home: Path, repo: Path, sources: dict) -> list[str]:
    result = subprocess.run(
        ["git", "-C", str(repo), "config", "--local", "--get-all", "core.hooksPath"],
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=False,
    )
    if result.returncode == 1 and not result.stdout.strip():
        return []
    return [f"core.hooksPath still set ({result.returncode}): {result.stdout.strip()}"]


def check_dependencies(home: Path, repo: Path, sources: dict) -> list[str]:
    return install_dependencies.dependency_problems(home, repo)


def check_ext(home: Path, repo: Path, sources: dict) -> list[str]:
    return validate_ext(home, repo)


def check_mcp(home: Path, repo: Path, sources: dict) -> list[str]:
    return check_google_mcp(home, install.read_json_object)


CHECKS = (
    check_link,
    check_files,
    check_skills,
    check_hooks,
    check_settings,
    check_mcp,
    check_git,
    check_dependencies,
    check_ext,
)


def validate(home: Path, repo: Path) -> dict:
    sources = install.read_sources(repo)
    checks = {}
    for check in CHECKS:
        try:
            problems = check(home, repo, sources)
        except (OSError, ValueError, RuntimeError, LookupError, TypeError) as error:
            problems = [f"{type(error).__name__}: {error}"]
        checks[check.__name__.removeprefix("check_")] = problems or "ok"
    return {"ok": all(v == "ok" for v in checks.values()), "checks": checks}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="validate_install.py", description=(__doc__ or "").partition("\n")[0])
    parser.add_argument("--home", type=Path, default=Path.home())
    parser.add_argument("--repo", type=Path, default=Path(__file__).resolve().parents[1])
    try:
        args = parser.parse_args(argv)
    except SystemExit as exit_:
        return int(exit_.code or 0)
    result = validate(args.home.absolute(), args.repo.absolute())
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
