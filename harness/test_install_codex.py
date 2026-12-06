"""Проверки установки Codex через CLI установщика во временном home."""

import json
from pathlib import Path

import install
import install_codex
import pytest
import tomllib
from test_install import apply, put_json

import build_core

pytest_plugins = ("test_install",)


def test_plan_reports_codex_without_writes(home, repo, capsys):
    assert install.main([], home=home, repo=repo) == 0
    plan = capsys.readouterr().out
    assert "~/.codex/hooks.json" in plan
    assert "~/.codex/config.toml" in plan
    assert not list(home.iterdir())


@pytest.fixture
def installed_codex(home, repo, fake, capsys):
    assert apply(home, repo, capsys)[0] == 0
    hooks_path = home / ".codex" / "hooks.json"
    config = tomllib.loads(hooks_path.with_name("config.toml").read_text(encoding="utf-8"))
    hooks = json.loads(hooks_path.read_bytes())["hooks"]
    return hooks_path, hooks, config


@pytest.mark.parametrize(
    ("event", "count"),
    [("SessionStart", 1), ("PostToolUse", 2), ("UserPromptSubmit", 2), ("Stop", 1), ("SessionEnd", 1)],
)
def test_apply_registers_codex_events(installed_codex, event, count):
    _, hooks, _ = installed_codex
    assert set(hooks) == {"SessionStart", "PostToolUse", "UserPromptSubmit", "Stop", "SessionEnd"}
    assert sum(len(group["hooks"]) for group in hooks[event]) == count


@pytest.fixture(
    params=[
        ("SessionStart", "session_start", 0, "session_start.py", 30),
        ("PostToolUse", "post_tool_use", 0, "post_push.py", 30),
        ("PostToolUse", "post_tool_use", 1, "post_pr.py", 30),
        ("UserPromptSubmit", "user_prompt_submit", 0, "notification.py", 30),
        ("UserPromptSubmit", "user_prompt_submit", 1, "pr_merged.py", 30),
        ("Stop", "stop", 0, "notification.py", 30),
        ("SessionEnd", "session_end", 0, "session_end.py", 3),
    ],
)
def codex_handler(installed_codex, home, request):
    event, key, slot, script, max_timeout = request.param
    hooks_path, hooks, config = installed_codex
    handler = hooks[event][0]["hooks"][slot]
    state_key = f"{hooks_path}:{key}:0:{slot}"
    return handler, home / ".harness" / "hooks" / script, max_timeout, config["hooks"]["state"], state_key


def test_apply_registers_codex_handler(codex_handler):
    handler, script_path, max_timeout, _, _ = codex_handler
    command = handler["command"]
    assert handler["type"] == "command" and isinstance(command, str)
    assert "args" not in handler and "--dangerously-bypass-hook-trust" not in command
    assert script_path.as_posix() in command.replace("\\", "/")
    assert handler["timeout"] <= max_timeout


def test_apply_trusts_codex_handler(codex_handler):
    _, _, _, state, state_key = codex_handler
    assert state[state_key]["trusted_hash"].startswith("sha256:")


def test_apply_disables_codex_memory(installed_codex):
    _, _, config = installed_codex
    assert config["memories"] == {"generate_memories": False, "use_memories": False}


def test_apply_leaves_codex_writable_roots_unset(installed_codex):
    _, _, config = installed_codex
    assert "sandbox_workspace_write" not in config


@pytest.mark.parametrize("section", ("environment", "allow", "soft_deny"))
def test_apply_includes_owner_policy_rules(installed_codex, repo, section):
    _, _, config = installed_codex
    template = json.loads((repo / "claude" / "settings.example.json").read_bytes())
    rules = set(template["autoMode"][section]) - {"$defaults"}
    assert rules <= {line.removeprefix("- ") for line in config["auto_review"]["policy"].splitlines()}


def test_apply_expands_codex_default_policy(installed_codex):
    _, _, config = installed_codex
    defaults = Path(__file__).with_name("codex-guardian-policy-0.170.0.md").read_text(encoding="utf-8")
    policy = config["auto_review"]["policy"]
    assert policy.startswith(defaults + "\n## Environment\n")
    assert "$defaults" not in policy


def test_apply_is_idempotent_in_fresh_home(installed_codex, home, repo, capsys):
    code, summary = apply(home, repo, capsys)
    assert code == 0 and summary["changed"] == 0


@pytest.mark.parametrize(
    ("event", "matcher", "command", "timeout", "expected"),
    [
        (
            "post_tool_use",
            "Bash|PowerShell",
            'printf "проверка"',
            15,
            "sha256:557d32384a872241dbdb2a514613f958b2a951cb976c3b451801f90488c80ac5",
        ),
        (
            "stop",
            "^ignored$",
            "python -B stop_continue.py",
            10,
            "sha256:e10b9fa3b3632cd0b4a4312ca7ba72aef6e6c5df1db7f4b2f773157717d4105f",
        ),
    ],
)
def test_hook_hash_matches_codex_cli(event, matcher, command, timeout, expected):
    # currentHash из hooks/list Codex CLI 0.170.0 во временном CODEX_HOME.
    handler = {"type": "command", "command": command, "timeout": timeout}
    assert install_codex._identity(event, {"matcher": matcher}, handler) == expected


UNRELATED_TABLE = '[mcp_servers.mine]\ncommand = "mine" # keep comment\n'


@pytest.fixture
def migrated_codex(home, repo, fake, capsys):
    hooks_path = home / ".codex" / "hooks.json"
    config_path = hooks_path.with_name("config.toml")
    foreign = {"type": "command", "command": "my-command"}
    legacy = {"type": "command", "command": 'python "~/.harness/hooks/old.py"'}
    put_json(
        hooks_path,
        {
            "description": "foreign",
            "hooks": {"PostToolUse": [{"hooks": [legacy]}, {"matcher": "Bash", "hooks": [legacy, foreign]}]},
        },
    )
    old = json.dumps(f"{hooks_path}:post_tool_use:1:1")
    config_path.write_text(
        '''
model = "mine"
compact_prompt = """
[memories]
use_memories = true
"""
"auto_review".other = 7
"auto_review".policy = """
previous
"""
[ "memories" ] # settings
generate_memories = true # replaced
use_memories = true
other = "keep"
[hooks.state]
'''
        + f'[hooks.state.{old}]\nenabled = false\ntrusted_hash = "foreign-hash"\n\n'
        + UNRELATED_TABLE,
        encoding="utf-8",
    )
    assert apply(home, repo, capsys)[0] == 0
    document = json.loads(hooks_path.read_bytes())
    config_text = config_path.read_text(encoding="utf-8")
    return hooks_path, document, config_text, tomllib.loads(config_text)


def test_apply_preserves_foreign_hooks_and_removes_legacy_hooks(migrated_codex):
    _, document, _, _ = migrated_codex
    assert document["description"] == "foreign"
    groups = document["hooks"]["PostToolUse"]
    assert groups[0] == {"matcher": "Bash", "hooks": [{"type": "command", "command": "my-command"}]}
    assert "old.py" not in str(groups)


def test_apply_preserves_unrelated_codex_config(migrated_codex):
    _, _, config_text, config = migrated_codex
    assert config["model"] == "mine"
    assert UNRELATED_TABLE in config_text


def test_apply_replaces_legacy_compact_prompt(migrated_codex, repo):
    _, _, _, config = migrated_codex
    assert config["compact_prompt"] == build_core.compact(core_dir=repo / "harness" / "core")


def test_apply_replaces_policy_and_preserves_other_auto_review_fields(migrated_codex):
    _, _, _, config = migrated_codex
    assert config["auto_review"]["other"] == 7
    assert config["auto_review"]["policy"] != "previous\n"


def test_apply_disables_memory_and_preserves_other_memory_fields(migrated_codex):
    _, _, _, config = migrated_codex
    assert config["memories"] == {"generate_memories": False, "use_memories": False, "other": "keep"}


def test_apply_moves_foreign_hook_state_to_its_new_position(migrated_codex):
    hooks_path, _, _, config = migrated_codex
    state = config["hooks"]["state"]
    assert state[f"{hooks_path}:post_tool_use:0:0"] == {"enabled": False, "trusted_hash": "foreign-hash"}
    assert state.get(f"{hooks_path}:post_tool_use:1:1", {}).get("enabled") is None


def test_apply_is_idempotent_in_migrated_home(migrated_codex, home, repo, capsys):
    code, summary = apply(home, repo, capsys)
    assert code == 0 and summary["changed"] == 0


@pytest.mark.parametrize("invalid", ["[memories", "memories = false"])
def test_invalid_config_fails_before_any_other_writes(home, repo, fake, capsys, invalid):
    config_path = home / ".codex" / "config.toml"
    config_path.parent.mkdir()
    config_path.write_text(invalid, encoding="utf-8")
    assert apply(home, repo, capsys)[0] == 1
    assert sorted(path.relative_to(home).as_posix() for path in home.rglob("*")) == [".codex", ".codex/config.toml"]
    assert config_path.read_text(encoding="utf-8") == invalid
