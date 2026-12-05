"""Зависимости установки: Playwright (ui, браузеры, MCP) - все операции fake."""

import json
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import install_dependencies as deps
from install_files import InstallFiles

REPO = Path(__file__).resolve().parents[1]


class Calls:
    """subprocess.run с обработчиками по имени программы; неизвестная команда - ошибка теста."""

    def __init__(self, monkeypatch, which):
        self.calls, self.handlers = [], {}
        monkeypatch.setattr(subprocess, "run", self.run)
        monkeypatch.setattr(shutil, "which", lambda name: which.get(name))

    def run(self, argv, **kwargs):
        self.calls.append([str(a) for a in argv])
        handler = self.handlers.get(Path(argv[0]).name)
        if handler is None:
            raise AssertionError(f"unexpected command {argv}")
        rc, out = handler(argv, kwargs)
        return subprocess.CompletedProcess(argv, rc, out, "")


@pytest.fixture
def home(tmp_path):
    (tmp_path / "home").mkdir()
    return tmp_path / "home"


# --- состав ------------------------------------------------------------------------------


def test_dependencies_without_bd(ui, home):
    """bd снят из оснастки: ни установки, ни проверки; уже лежащий bd не трогается."""
    repo, package, browsers, calls = ui
    installed = home / "AppData" / "Local" / "Programs" / "bd"
    installed.mkdir(parents=True)
    (installed / "bd.exe").write_bytes(b"shim")
    _package(package)
    for name in ("chromium", "chromium_headless_shell"):
        directory = browsers / f"{name}-1"
        directory.mkdir(parents=True)
        (directory / "chrome.exe").touch()
    global_root = repo / "global"
    mcp = global_root / "@playwright/mcp"
    mcp.mkdir(parents=True)
    (mcp / "package.json").write_text(json.dumps({"version": deps.PLAYWRIGHT_MCP_VERSION}), encoding="utf-8")
    calls.handlers["npm"] = lambda argv, kwargs: (0, str(global_root))
    assert deps.ensure_dependencies(home, repo, InstallFiles(home, repo)) == {"playwright": "present"}
    assert deps.dependency_problems(home, repo) == []
    assert [p.name for p in installed.iterdir()] == ["bd.exe"]
    assert calls.calls == [["/bin/npm", "root", "-g"]] * 2


# --- Playwright ---------------------------------------------------------------------------


@pytest.fixture
def ui(tmp_path, home, monkeypatch):
    repo = tmp_path / "repo"
    ui_dir = repo / "harness" / "ui"
    ui_dir.mkdir(parents=True)
    shutil.copy2(REPO / "harness" / "ui" / "package-lock.json", ui_dir / "package-lock.json")
    package = ui_dir / "node_modules" / "playwright-core"
    package.mkdir(parents=True)
    (package / "browsers.json").write_text(
        json.dumps(
            {
                "browsers": [
                    {"name": "chromium", "revision": "1"},
                    {"name": "chromium-headless-shell", "revision": "1"},
                    {"name": "firefox", "revision": "9"},
                ]
            }
        ),
        encoding="utf-8",
    )
    browsers = tmp_path / "browsers"
    monkeypatch.setenv("PLAYWRIGHT_BROWSERS_PATH", str(browsers))
    calls = Calls(monkeypatch, {"npm": "/bin/npm", "node": "/bin/node"})
    return repo, package, browsers, calls


def _package(package, version="1.62.1"):
    (package / "package.json").write_text(json.dumps({"version": version}), encoding="utf-8")


def _browsers(browsers):
    for name, exe in (
        ("chromium-1", "chrome-win/chrome.exe"),
        ("chromium_headless_shell-1", "chrome-headless-shell-win64/chrome-headless-shell.exe"),
    ):
        (browsers / name / exe).parent.mkdir(parents=True, exist_ok=True)
        (browsers / name / exe).write_bytes(b"x")


def test_playwright_ready_is_noop(home, ui):
    repo, package, browsers, calls = ui
    _package(package)
    _browsers(browsers)
    assert deps.ensure_ui_package(home, repo) == "present"
    assert calls.calls == []


def test_playwright_stale_package_installs_once(home, ui):
    repo, package, browsers, calls = ui
    _package(package, "1.0.0")
    _browsers(browsers)
    calls.handlers["npm"] = lambda argv, kwargs: (_package(package), (0, ""))[1]
    assert deps.ensure_ui_package(home, repo) == "installed"
    assert calls.calls == [["/bin/npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund"]]


def test_playwright_missing_executable_installs_chromium(home, ui):
    repo, package, browsers, calls = ui
    _package(package)
    (browsers / "chromium-1").mkdir(parents=True)  # пустой каталог - не готовый браузер
    calls.handlers["node"] = lambda argv, kwargs: (_browsers(browsers), (0, ""))[1]
    assert deps.ensure_ui_package(home, repo) == "installed"
    assert calls.calls == [["/bin/node", str(package / "cli.js"), "install", "chromium"]]


def test_playwright_npm_failure_fails(home, ui):
    repo, _, _, calls = ui
    calls.handlers["npm"] = lambda argv, kwargs: (1, "")
    with pytest.raises(deps.DependencyError, match="npm ci exited 1"):
        deps.ensure_ui_package(home, repo)


INSTALL_MCP = [["/bin/npm", "i", "-g", "@playwright/mcp@0.0.81"]]


@pytest.mark.parametrize("version,expected,installs", [("0.0.81", "present", []), ("0.0.70", "installed", INSTALL_MCP)])
def test_playwright_mcp_pinned(tmp_path, monkeypatch, version, expected, installs):
    root = tmp_path / "global"
    package = root / "@playwright" / "mcp"
    package.mkdir(parents=True)
    (package / "cli.js").write_text("", encoding="utf-8")
    _package(package, version)
    calls = Calls(monkeypatch, {"npm": "/bin/npm"})

    def npm(argv, kwargs):
        if argv[1:] == ["root", "-g"]:
            return 0, str(root) + "\n"
        _package(package, "0.0.81")
        return 0, ""

    calls.handlers["npm"] = npm
    assert deps.ensure_playwright_mcp() == (package / "cli.js", expected)
    assert [c for c in calls.calls if c[1] == "i"] == installs


def _configure_mcp(home, repo, cli):
    files = InstallFiles(home, repo)
    deps.configure_claude_mcp(home, repo, cli, "node", files)
    deps.configure_codex_mcp(home, cli, "node", files)
    return files


CODEX = """model = "x"

[mcp_servers.playwright]
command = "npx"
args = ["-y", "@playwright/mcp@latest"]
startup_timeout_sec = 30

[mcp_servers.other]
command = "keep"
"""


@pytest.mark.parametrize("with_stand", [False, True])
def test_playwright_mcp_projects(tmp_path, home, monkeypatch, with_stand):
    work = tmp_path / "work"
    (work / "my-app").mkdir(parents=True)
    (work / "unrelated").mkdir()
    monkeypatch.setenv("HARNESS_WORK_ROOT", str(work))
    repo = tmp_path / "repo"
    stands = repo / "harness" / "ui" / "projects" / "my-app" / "project.json"
    if with_stand:
        stands.parent.mkdir(parents=True)
        stands.write_text(json.dumps({"stands": {"local": {"url": "x"}}}), encoding="utf-8")
    (home / ".claude.json").write_text(
        json.dumps({"mine": 1, "mcpServers": {"playwright": {}, "keep": {}}, "projects": {"/x/foreign": {"a": 1}}}),
        encoding="utf-8",
    )
    (home / ".codex").mkdir()
    (home / ".codex" / "config.toml").write_text(CODEX, encoding="utf-8")
    cli = tmp_path / "cli.js"
    _configure_mcp(home, repo, cli)
    files = _configure_mcp(home, repo, cli)  # второй прогон ничего не меняет
    data = json.loads((home / ".claude.json").read_text(encoding="utf-8"))
    args = {
        Path(k).name: v["mcpServers"]["playwright"]["args"] for k, v in data["projects"].items() if "mcpServers" in v
    }
    expected_args = [str(cli)]
    if with_stand:
        state = home / ".config" / "harness" / "my-app" / "browser-state.json"
        assert json.loads(state.read_text(encoding="utf-8")) == {"cookies": [], "origins": []}
        expected_args += ["--isolated", "--storage-state", str(state), "--headless"]
    assert args == {"my-app": expected_args}
    assert (data["mine"], data["mcpServers"], data["projects"]["/x/foreign"], files.changed) == (
        1,
        {"keep": {}},
        {"a": 1},
        0,
    )
    expected = CODEX.replace(
        'command = "npx"\nargs = ["-y", "@playwright/mcp@latest"]', f'command = "node"\nargs = {json.dumps([str(cli)])}'
    )
    assert (home / ".codex" / "config.toml").read_text(encoding="utf-8") == expected
