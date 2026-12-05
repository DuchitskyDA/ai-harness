"""MCP registration and validation in a temporary home."""

import json
import sys
from pathlib import Path

import pytest
import tomllib
import validate_install
from test_install import apply

pytest_plugins = ("test_install",)

NAME = "google_ai_studio"
GEMINI = ".gemini/config/mcp_config.json"
CODEX = ".codex/config.toml"
CLAUDE = ".claude.json"
T3 = ".t3/userdata/providers/antigravity/instance/config/mcp_config.json"
FOREIGN = {"command": "existing-server"}


def write(path: Path, text: str):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def expected(home):
    return {
        "command": sys.executable,
        "args": ["-X", "utf8", "-B", str(home / ".harness/google_ai_studio_mcp.py")],
    }


def read_servers(path):
    return json.loads(path.read_text(encoding="utf-8"))["mcpServers"]


@pytest.mark.parametrize("relative", [GEMINI, CLAUDE, T3])
def test_install_merges_json_servers(home, repo, fake, relative, monkeypatch):
    path = home / relative
    write(path, json.dumps({"mcpServers": {"foreign": FOREIGN}, "custom": True}))
    monkeypatch.setenv("GEMINI_API_KEY", "synthetic-gemini-secret")
    assert apply(home, repo)[0] == 0
    assert read_servers(path) == {"foreign": FOREIGN, NAME: expected(home)}
    assert json.loads(path.read_text(encoding="utf-8"))["custom"] is True
    assert "synthetic-gemini-secret" not in path.read_text(encoding="utf-8")


@pytest.mark.parametrize(
    "foreign",
    [
        '[mcp_servers.foreign]\ncommand = "existing-server"',
        'mcp_servers = { foreign = { command = "existing-server" } }',
    ],
)
def test_codex_merges_existing_servers(home, repo, fake, foreign):
    path = home / CODEX
    write(path, f"# keep comment\n{foreign}\n")
    assert apply(home, repo)[0] == 0
    text = path.read_text(encoding="utf-8")
    servers = tomllib.loads(text)["mcp_servers"]
    assert servers == {
        "foreign": FOREIGN,
        NAME: expected(home),
        "playwright": {
            "command": "node",
            "args": [str(fake.npm_root / "@playwright/mcp/cli.js")],
        },
    }
    assert "# keep comment" in text


def test_codex_removes_pasted_key_from_managed_registration(home, repo, fake):
    path = home / CODEX
    write(path, '[mcp_servers.google_ai_studio.env]\nGEMINI_API_KEY = "fixture-secret"\nKEEP = "value"\n')
    assert apply(home, repo)[0] == 0
    data = tomllib.loads(path.read_text(encoding="utf-8"))
    assert data["mcp_servers"][NAME] == {**expected(home), "env": {"KEEP": "value"}}
    assert validate_install.check_mcp(home, repo, {}) == []


def test_first_apply_creates_managed_codex_and_claude_registration(home, repo, fake, capsys):
    assert apply(home, repo, capsys)[0] == 0
    assert tomllib.loads((home / CODEX).read_text(encoding="utf-8"))["mcp_servers"][NAME] == expected(home)
    assert read_servers(home / CLAUDE)[NAME] == expected(home)
    assert apply(home, repo, capsys)[1]["status"] == "unchanged"


def test_no_claude_creation_without_cli(home, repo, without_claude):
    assert apply(home, repo)[0] == 0
    assert not (home / CLAUDE).exists()


def test_register_existing_claude_without_cli(home, repo, without_claude):
    write(home / CLAUDE, json.dumps({"mcpServers": {"foreign": FOREIGN}}))
    assert apply(home, repo)[0] == 0
    assert read_servers(home / CLAUDE) == {"foreign": FOREIGN, NAME: expected(home)}


@pytest.mark.parametrize("invalid", ["{", '{"mcpServers": []}'])
def test_preflight_invalid_mcp_config_stops_before_writes(home, repo, fake, capsys, invalid):
    path = home / T3
    write(path, invalid)
    assert apply(home, repo)[0] == 1
    assert "preflight" in capsys.readouterr().err
    assert path.read_text(encoding="utf-8") == invalid
    assert not (home / CODEX).exists()


def test_validate_reports_changed_registration(home, repo, fake):
    assert apply(home, repo)[0] == 0
    assert validate_install.check_mcp(home, repo, {}) == []
    write(home / GEMINI, json.dumps({"mcpServers": {NAME: FOREIGN}}))
    problems = validate_install.check_mcp(home, repo, {})
    assert len(problems) == 1
    assert str(home / GEMINI) in problems[0]
