"""Зависимости оснастки: Playwright (пакет ui, браузеры, MCP).

Перенос механизмов прежнего install.py. Каждая функция возвращает статус
present|installed; сбой - DependencyError (install печатает его и выходит с кодом 1),
успех вместо сбоя не печатается. Сетевые и пакетные операции - только когда
нужного нет; готовое состояние ничего не запускает.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path, PurePosixPath
from typing import TYPE_CHECKING

import tomllib
from _common import IS_WIN, local_app_data, read_json
from install_codex import patch_toml

if TYPE_CHECKING:
    from install_files import InstallFiles

PLAYWRIGHT_MCP_VERSION = "0.0.81"
# Проекты с Playwright MCP: только проектные записи, глобальной нет (harness-00x).
PLAYWRIGHT_MCP_PROJECTS = ("my-app",)
WORK_ROOT_PARTS = (("Documents", "work"), ("Desktop", "Work"))
UI_BROWSERS = ("chromium", "chromium-headless-shell")
_BROWSER_EXECUTABLES = frozenset(
    {
        "chrome",
        "chrome.exe",
        "Chromium",
        "chrome-headless-shell",
        "chrome-headless-shell.exe",
        "headless_shell",
        "headless_shell.exe",
        "Google Chrome for Testing",
    }
)


class DependencyError(RuntimeError):
    pass


def _run(args: list[str], **kwargs) -> subprocess.CompletedProcess:
    try:
        return subprocess.run(args, check=False, **kwargs)
    except (OSError, subprocess.SubprocessError, ValueError) as error:
        raise DependencyError(f"{Path(args[0]).name}: {type(error).__name__}: {error}") from None


def _which(name: str) -> str:
    found = shutil.which(name)
    if found is None:
        raise DependencyError(f"{name} not found on PATH")
    return found


def read_json_object(path: Path) -> dict | None:
    """JSON-объект из файла; None - файла нет; битый - отказ, чужие ключи не теряем."""
    if not path.is_file():
        return None
    try:
        data = read_json(path)
    except ValueError as error:
        raise DependencyError(f"Broken JSON, refusing to rewrite: {path}") from error
    if not isinstance(data, dict):
        raise DependencyError(f"JSON is not an object, refusing to rewrite: {path}")
    return data


# --- Playwright: пакет ui и браузеры -------------------------------------------------------


def playwright_browsers_dir(package_root: Path, home: Path) -> Path:
    """Каталог браузеров Playwright - правило lib/coreBundle.js, PLAYWRIGHT_BROWSERS_PATH."""
    configured = os.environ.get("PLAYWRIGHT_BROWSERS_PATH")
    if configured == "0":
        result = package_root / ".local-browsers"
    elif configured:
        result = Path(configured)
    else:
        if IS_WIN:
            cache = local_app_data(home)
        elif sys.platform == "darwin":
            cache = home / "Library" / "Caches"
        else:
            cache = Path(os.environ.get("XDG_CACHE_HOME") or home / ".cache")
        result = cache / "ms-playwright"
    if not result.is_absolute():
        result = Path(os.environ.get("INIT_CWD") or os.getcwd()) / result
    return result


def _version(path: Path, *keys: str) -> str | None:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        for key in keys:
            data = data[key]
    except (OSError, ValueError, LookupError, TypeError):
        return None
    return data if isinstance(data, str) and data else None


def _browser_dir_names(package_root: Path) -> list[str]:
    try:
        entries = json.loads((package_root / "browsers.json").read_text(encoding="utf-8"))["browsers"]
        revisions = {e["name"]: e["revision"] for e in entries if isinstance(e, dict) and e.get("name") in UI_BROWSERS}
    except (OSError, ValueError, LookupError, TypeError):
        revisions = {}
    if set(revisions) != set(UI_BROWSERS):
        raise DependencyError(f"ui: {package_root / 'browsers.json'} without chromium entries")
    return [f"{name.replace('-', '_')}-{revisions[name]}" for name in UI_BROWSERS]


def _has_executable(directory: Path) -> bool:
    return directory.is_dir() and any(p.name in _BROWSER_EXECUTABLES and p.is_file() for p in directory.rglob("*"))


def missing_browsers(package_root: Path, home: Path) -> list[str]:
    root = playwright_browsers_dir(package_root, home)
    return [name for name in _browser_dir_names(package_root) if not _has_executable(root / name)]


def ensure_ui_package(home: Path, repo: Path) -> str:
    """playwright-core по package-lock.json пакета ui и недостающие Chromium."""
    ui_dir = repo / "harness" / "ui"
    expected = _version(ui_dir / "package-lock.json", "packages", "node_modules/playwright-core", "version")
    if expected is None:
        raise DependencyError(f"ui: {ui_dir / 'package-lock.json'} without playwright-core")
    package_root = ui_dir / "node_modules" / "playwright-core"
    status = "present"
    if _version(package_root / "package.json", "version") != expected:
        result = _run(
            [_which("npm"), "ci", "--ignore-scripts", "--no-audit", "--no-fund"],
            cwd=str(ui_dir),
            timeout=300,
            env={**os.environ, "PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD": "1"},
        )
        found = _version(package_root / "package.json", "version")
        if result.returncode != 0 or found != expected:
            raise DependencyError(
                f"ui: npm ci exited {result.returncode}, playwright-core {found or 'absent'}, expected {expected}"
            )
        status = "installed"
    if missing_browsers(package_root, home):
        result = _run(
            [_which("node"), str(package_root / "cli.js"), "install", "chromium"], cwd=str(ui_dir), timeout=300
        )
        still = missing_browsers(package_root, home)
        if result.returncode != 0 or still:
            raise DependencyError(
                f"ui: playwright install chromium exited {result.returncode}, missing {', '.join(still) or 'none'}"
            )
        status = "installed"
    return status


# --- Playwright MCP ------------------------------------------------------------------------


def npm_global_modules() -> Path:
    result = _run([_which("npm"), "root", "-g"], capture_output=True, text=True, timeout=30)
    root = (result.stdout or "").strip()
    if result.returncode != 0 or not root:
        raise DependencyError(f"npm root -g exited {result.returncode}")
    return Path(root)


def ensure_playwright_mcp() -> tuple[Path, str]:
    """cli.js глобального @playwright/mcp закреплённой версии; другая версия - переустановка."""
    package = npm_global_modules() / "@playwright" / "mcp"
    if _version(package / "package.json", "version") == PLAYWRIGHT_MCP_VERSION:
        return package / "cli.js", "present"
    spec = f"@playwright/mcp@{PLAYWRIGHT_MCP_VERSION}"
    result = _run([_which("npm"), "i", "-g", spec], timeout=300)
    found = _version(package / "package.json", "version")
    if result.returncode != 0 or found != PLAYWRIGHT_MCP_VERSION or not (package / "cli.js").is_file():
        raise DependencyError(f"npm i -g {spec} exited {result.returncode}, found {found}")
    return package / "cli.js", "installed"


def work_root(home: Path) -> Path:
    """Корень личных чекаутов: HARNESS_WORK_ROOT, иначе первый существующий кандидат."""
    override = os.environ.get("HARNESS_WORK_ROOT")
    if override:
        return Path(override).expanduser()
    candidates = [home.joinpath(*parts) for parts in WORK_ROOT_PARTS]
    return next((c for c in candidates if c.is_dir()), candidates[0])


def _has_stands(repo: Path, name: str) -> bool:
    path = repo / "harness" / "ui" / "projects" / name / "project.json"
    try:
        data = read_json(path)
    except (OSError, ValueError):
        return False
    stands = data.get("stands") if isinstance(data, dict) else None
    return isinstance(stands, dict) and any(stands.get(s) is not None for s in ("local", "develop"))


def _same_path_text(left, right) -> bool:
    return os.path.normcase(os.path.normpath(str(left))) == os.path.normcase(os.path.normpath(str(right)))


def _mcp_signature(entry) -> tuple:
    if not isinstance(entry, dict):
        return ()
    args = entry.get("args")
    return (
        entry.get("type"),
        os.path.normcase(str(entry.get("command"))),
        tuple(os.path.normcase(str(a)) for a in args) if isinstance(args, list) else args,
        entry.get("env"),
    )


def _set_project_playwright(projects: dict, directory: Path, playwright: dict) -> None:
    """Один каталог может быть записан дважды в разных формах слэшей: пишем туда, где
    playwright уже есть, иначе в форму as_posix; чужой дубль не трогаем."""
    matching = [key for key in projects if _same_path_text(key, directory)]
    posix = directory.as_posix()
    key = next(
        (
            k
            for k in matching
            if isinstance(projects.get(k), dict) and "playwright" in (projects[k].get("mcpServers") or {})
        ),
        posix if posix in matching else (matching[0] if matching else posix),
    )
    entry = projects.setdefault(key, {})
    if not isinstance(entry, dict):
        print(f"{key}: projects entry is not an object; playwright MCP skipped")
        return
    servers = entry.get("mcpServers")
    if not isinstance(servers, dict):
        servers = entry["mcpServers"] = {}
    if _mcp_signature(servers.get("playwright")) != _mcp_signature(playwright):
        servers["playwright"] = playwright


def _browser_state(home: Path, name: str, files: InstallFiles) -> Path:
    """Файл сессии стенда; нет - пустой, существующий не трогаем."""
    state = home / ".config" / "harness" / name / "browser-state.json"
    if not state.exists():
        files.write(state, json.dumps({"cookies": [], "origins": []}).encode("utf-8"))
    return state


def configure_claude_mcp(home: Path, repo: Path, cli: Path, node: str, files: InstallFiles) -> None:
    """~/.claude.json: playwright только в проектах PLAYWRIGHT_MCP_PROJECTS, node + cli.js."""
    path = home / ".claude.json"
    original = read_json_object(path)
    data = json.loads(json.dumps(original or {}))
    servers = data.get("mcpServers")
    if isinstance(servers, dict):
        servers.pop("playwright", None)
    projects = data.get("projects")
    if projects is not None and not isinstance(projects, dict):
        raise DependencyError(f"projects in {path} is not an object; refusing to rewrite")
    work = work_root(home)
    for name in PLAYWRIGHT_MCP_PROJECTS:
        keys = [k for k in (projects or {}) if PurePosixPath(k.replace("\\", "/")).name == name]
        directory = work / name if (work / name).is_dir() else next((Path(k) for k in keys if Path(k).is_dir()), None)
        if directory is None:
            print(f"{name}: no project checkout; playwright MCP skipped")
            continue
        args = [str(cli)]
        if _has_stands(repo, name):
            args += ["--isolated", "--storage-state", str(_browser_state(home, name, files)), "--headless"]
        projects = data.setdefault("projects", {})
        _set_project_playwright(projects, directory, {"type": "stdio", "command": node, "args": args, "env": {}})
    if data != (original or {}):
        files.write_json(path, data)


def configure_codex_mcp(home: Path, cli: Path, node: str, files: InstallFiles) -> None:
    """~/.codex/config.toml при наличии: playwright = node + cli.js, прочие ключи целы."""
    path = home / ".codex" / "config.toml"
    if not path.is_file():
        return
    content = path.read_text(encoding="utf-8")
    servers = tomllib.loads(content).get("mcp_servers")
    existing = (servers.get("playwright") if isinstance(servers, dict) else None) or {}
    existing = existing if isinstance(existing, dict) else {}
    args = existing.get("args")
    if (
        os.path.normcase(str(existing.get("command"))) == os.path.normcase(node)
        and isinstance(args, list)
        and len(args) == 1
        and os.path.normcase(str(args[0])) == os.path.normcase(str(cli))
    ):
        return
    lines = f"command = {json.dumps(node)}\nargs = {json.dumps([str(cli)])}\n"
    header = r'\[mcp_servers\.(?:playwright|"playwright"|\'playwright\')\]'
    block = re.search(r"(?ms)^" + header + r"\s*\n(.*?)(?=^\[|\Z)", content)
    if block:
        body = block.group(1)
        trailing = body[len(body.rstrip("\n")) :]  # пустые строки между таблицами сохраняются
        kept = re.sub(r"(?m)^(command|args)\s*=.*\n?", "", body).strip("\n")
        middle = kept + trailing if kept else trailing[1:]
        content = content[: block.start(1)] + lines + middle + content[block.end() :]
    else:
        candidate = content.rstrip() + "\n\n[mcp_servers.playwright]\n" + lines
        try:
            tomllib.loads(candidate)
        except tomllib.TOMLDecodeError:
            # TOML inline tables cannot be extended by declaring a new section.
            content = patch_toml(content, {("mcp_servers", "playwright"): {"command": node, "args": [str(cli)]}})
        else:
            content = candidate
    tomllib.loads(content)
    files.write(path, content.encode("utf-8"))


def ensure_playwright(home: Path, repo: Path, files: InstallFiles) -> str:
    ui = ensure_ui_package(home, repo)
    cli, mcp = ensure_playwright_mcp()
    node = _which("node")
    configure_claude_mcp(home, repo, cli, node, files)
    configure_codex_mcp(home, cli, node, files)
    return "installed" if "installed" in (ui, mcp) else "present"


def _playwright_problems(home: Path, repo: Path) -> list[str]:
    ui_dir = repo / "harness" / "ui"
    package_root = ui_dir / "node_modules" / "playwright-core"
    expected = _version(ui_dir / "package-lock.json", "packages", "node_modules/playwright-core", "version")
    if _version(package_root / "package.json", "version") != expected:
        return [f"ui: playwright-core in {package_root} is not {expected}"]
    problems = [f"ui: browser {name} has no executable" for name in missing_browsers(package_root, home)]
    package = npm_global_modules() / "@playwright" / "mcp"
    if _version(package / "package.json", "version") != PLAYWRIGHT_MCP_VERSION:
        problems.append(f"@playwright/mcp in {package} is not {PLAYWRIGHT_MCP_VERSION}")
    return problems


def dependency_problems(home: Path, repo: Path) -> list[str]:
    """Только чтение: пакет ui и браузеры, @playwright/mcp."""
    try:
        return _playwright_problems(home, repo)
    except DependencyError as error:
        return [str(error)]


def ensure_dependencies(home: Path, repo: Path, files: InstallFiles) -> dict[str, str]:
    """Playwright (ui, браузеры, MCP проектов). bd оснастка не ставит: уже лежащий bd остаётся проектам."""
    return {"playwright": ensure_playwright(home, repo, files)}
