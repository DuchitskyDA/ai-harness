"""Установка глобальных правил OpenCode на временном HOME."""

import json
import shutil
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))
from build_core import digest
from install import install_ext
from install_files import InstallFiles
from validate_install import validate_ext

RULES = Path(".config/opencode/AGENTS.md")
TAILS = ["deepseek", "glm", "kimi", "minimax", "qwen"]


@pytest.fixture
def env(tmp_path):
    home, repo = tmp_path / "test home", tmp_path / "repo"
    core = repo / "harness" / "core"
    (core / "runtime").mkdir(parents=True)
    (core / "model").mkdir()
    (core / "core.md").write_text("Ядро\n", encoding="utf-8")
    (core / "runtime" / "opencode.md").write_text("## Рантайм\n\nOpenCode\n", encoding="utf-8")
    (core / "model" / "glm.md").write_text("## Модель\n\nGLM\n", encoding="utf-8")
    (core / "model" / "kimi.md").write_text("## Модель\n\nKimi\n", encoding="utf-8")
    (core / "ext.json").write_text('{"opencode": {"tails": ["glm", "kimi"]}}', encoding="utf-8")
    return home, repo, core


def test_install_default_rules(tmp_path):
    home, repo = tmp_path / "home", tmp_path / "repo"
    core = repo / "harness" / "core"
    shutil.copytree(Path(__file__).with_name("core"), core)

    install_ext(home, repo, InstallFiles(home, repo))

    content = (home / RULES).read_text(encoding="utf-8")
    assert content == digest("opencode", TAILS, core_dir=core)
    assert content.startswith("# Рабочий свод\n")
    assert "## Рантайм\n" in content
    assert content.count("## Модель\n") == 1
    assert validate_ext(home, repo) == []


def test_install_leaves_opencode_settings_and_plugins_alone(env):
    home, repo, _ = env
    target = (home / RULES).parent
    plugins = target / "plugins"
    plugins.mkdir(parents=True)
    settings = target / "opencode.jsonc"
    settings.write_bytes(b'{"permissions": {}}')
    plugin = plugins / "user.js"
    plugin.write_bytes(b"// User plugin")

    install_ext(home, repo, InstallFiles(home, repo))

    assert settings.read_bytes() == b'{"permissions": {}}'
    assert list(plugins.iterdir()) == [plugin]
    assert plugin.read_bytes() == b"// User plugin"


def test_validate_reports_missing_rules(env):
    home, repo, _ = env

    assert str(home / RULES) in validate_ext(home, repo)[0]


def test_reinstall_repairs_drift_and_backs_up_only_changed_rules(env):
    home, repo, core = env
    rules = home / RULES
    rules.parent.mkdir(parents=True)
    rules.write_bytes(b"local rules")
    files = InstallFiles(home, repo)

    assert validate_ext(home, repo) == [f"{rules}: differs from the harness digest"]
    install_ext(home, repo, files)
    result = files.finish()

    assert result["changed"] == 1
    assert (Path(result["backup"]) / RULES).read_bytes() == b"local rules"
    assert rules.read_bytes() == digest("opencode", ["glm", "kimi"], core_dir=core).encode("utf-8")
    assert validate_ext(home, repo) == []


def test_reinstall_has_no_changes(env):
    home, repo, _ = env
    install_ext(home, repo, InstallFiles(home, repo))
    files = InstallFiles(home, repo)

    install_ext(home, repo, files)

    assert files.finish() == {"backup": None, "changed": 0}


def test_missing_registry_is_ignored(env):
    home, repo, core = env
    (core / "ext.json").unlink()
    files = InstallFiles(home, repo)

    install_ext(home, repo, files)

    assert files.changed == 0
    assert validate_ext(home, repo) == []


@pytest.mark.parametrize("registry", ["", "{}", " \n"])
def test_empty_registry_is_ignored(env, registry):
    home, repo, core = env
    (core / "ext.json").write_text(registry, encoding="utf-8")
    files = InstallFiles(home, repo)

    install_ext(home, repo, files)

    assert files.changed == 0
    assert not (home / ".config").exists()
    assert validate_ext(home, repo) == []


@pytest.mark.parametrize(
    "registry",
    [
        ["opencode"],
        {"glm": {"tails": ["glm"]}},
        {"opencode": {"tails": ["glm"]}, "glm": {}},
        {"opencode": []},
        {"opencode": {}},
        {"opencode": {"tails": []}},
        {"opencode": {"tails": "glm"}},
        {"opencode": {"tails": [1]}},
        {"opencode": {"tails": ["../glm"]}},
        {"opencode": {"tails": ["missing"]}},
    ],
)
def test_invalid_registry_is_rejected_before_writes(env, registry):
    home, repo, core = env
    (core / "ext.json").write_text(json.dumps(registry), encoding="utf-8")
    files = InstallFiles(home, repo)

    with pytest.raises(ValueError, match=r"ext\.json"):
        install_ext(home, repo, files)

    assert files.changed == 0
    assert not home.exists()
    assert "ext.json" in validate_ext(home, repo)[0]
