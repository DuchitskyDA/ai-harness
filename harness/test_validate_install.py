"""validate_install: read-only сверка установки с текущим контрактом; внешние операции fake."""

import json
import shutil
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import install
import install_files
import validate_install
from test_install import apply, snapshot

pytest_plugins = ["test_install"]  # фикстуры home, repo, fake


@pytest.fixture
def installed(home, repo, fake):
    assert install.main(["--apply"], home=home, repo=repo) == 0
    return home, repo


def run(target: Path, checkout: Path, capsys):
    before = snapshot(target)
    code = validate_install.main(["--home", str(target), "--repo", str(checkout)])
    report = json.loads(capsys.readouterr().out)
    assert snapshot(target) == before, "validator changed the installation"
    return code, report


def test_validate_current_contract(installed, capsys):
    target, checkout = installed
    code, report = run(target, checkout, capsys)
    assert (code, report["ok"]) == (0, True), report
    assert report["checks"]["ext"] == "ok"


def test_validate_codex_only_without_claude_settings(installed, capsys, monkeypatch):
    target, checkout = installed
    monkeypatch.setattr(shutil, "which", lambda name: name if name in {"git", "npm", "node"} else None)
    (target / ".claude" / "settings.json").unlink()
    code, report = run(target, checkout, capsys)
    assert (code, report["ok"]) == (0, True), report

    (target / ".codex" / "config.toml").write_text("", encoding="utf-8")
    code, report = run(target, checkout, capsys)
    assert code == 1
    assert report["checks"]["settings"] == ["codex config.toml: compact_prompt differs from harness/core"]


@pytest.fixture
def antigravity_hooks_without_claude(installed, capsys, monkeypatch):
    home, checkout = installed
    monkeypatch.setattr(shutil, "which", lambda name: name if name in {"git", "npm", "node"} else None)
    (home / ".claude" / "settings.json").unlink()
    capsys.readouterr()
    return home, checkout, home / ".gemini" / "config" / "hooks.json"


ANTIGRAVITY_HOOKS_MISMATCH = ["antigravity hooks.json: harness differs from the expected hooks"]


def test_validate_missing_antigravity_hooks(antigravity_hooks_without_claude, capsys):
    home, checkout, path = antigravity_hooks_without_claude
    path.unlink()
    code, report = run(home, checkout, capsys)
    assert (code, report["checks"]["hooks"]) == (1, ANTIGRAVITY_HOOKS_MISMATCH)


def test_validate_stale_antigravity_hooks(antigravity_hooks_without_claude, capsys):
    home, checkout, path = antigravity_hooks_without_claude
    data = json.loads(path.read_bytes())
    data["harness"]["PreToolUse"][0]["matcher"] = "*"
    path.write_text(json.dumps(data), encoding="utf-8")
    code, report = run(home, checkout, capsys)
    assert (code, report["checks"]["hooks"]) == (1, ANTIGRAVITY_HOOKS_MISMATCH)


def test_validate_foreign_antigravity_hooks(antigravity_hooks_without_claude, capsys):
    home, checkout, path = antigravity_hooks_without_claude
    data = json.loads(path.read_bytes())
    data["foreign"] = {"SessionStart": []}
    path.write_text(json.dumps(data), encoding="utf-8")
    code, report = run(home, checkout, capsys)
    assert (code, report["checks"]["hooks"]) == (0, "ok")


def test_validate_checks_existing_claude_settings_without_cli(installed, capsys, monkeypatch):
    target, checkout = installed
    monkeypatch.setattr(shutil, "which", lambda name: name if name in {"git", "npm", "node"} else None)
    (target / ".claude" / "settings.json").write_text("{}", encoding="utf-8")

    code, report = run(target, checkout, capsys)

    assert code == 1
    assert "settings: model opus" in report["checks"]["settings"]
    assert report["checks"]["hooks"] != "ok"


def test_validate_requires_claude_settings_when_cli_is_available(installed, capsys):
    target, checkout = installed
    (target / ".claude" / "settings.json").unlink()

    code, report = run(target, checkout, capsys)

    assert code == 1
    assert "settings: model opus" in report["checks"]["settings"]
    assert report["checks"]["hooks"] != "ok"


def test_validate_external_discrepancy(installed, capsys):
    target, checkout = installed
    rules = target / ".config/opencode/AGENTS.md"
    rules.write_text("owner edits", encoding="utf-8")
    problem = f"{rules}: differs from the harness digest"
    code, report = run(target, checkout, capsys)
    assert (code, report["ok"], report["checks"]["ext"]) == (1, False, [problem])


def test_validate_missing_role(installed, capsys):
    target, checkout = installed
    (target / ".claude" / "agents" / "worker.md").unlink()
    code, report = run(target, checkout, capsys)
    assert code == 1 and report["checks"]["files"] != "ok"


def test_validate_and_repair_changed_antigravity_digest(installed, capsys):
    home, repo = installed
    digest = home / ".gemini" / "GEMINI.md"
    expected = digest.read_bytes()
    digest.write_bytes(b"owner")

    code, report = run(home, repo, capsys)
    assert (code, report["checks"]["files"]) == (1, [f"{digest} differs from harness/core"])
    code, result = apply(home, repo, capsys)
    assert (code, digest.read_bytes()) == (0, expected)
    assert (Path(result["backup"]) / ".gemini" / "GEMINI.md").read_bytes() == b"owner"


@pytest.fixture
def antigravity_digest_link(installed, tmp_path):
    home, _ = installed
    digest = home / ".gemini" / "GEMINI.md"
    outside = tmp_path / "owner.md"
    outside.write_bytes(digest.read_bytes())
    digest.unlink()
    try:
        digest.symlink_to(outside)
    except OSError as error:
        if getattr(error, "winerror", None) != 1314:
            raise
        pytest.skip("file symlinks need Developer Mode on Windows")
    return digest, outside


def test_validate_and_repair_antigravity_digest_link(installed, antigravity_digest_link, capsys):
    home, repo = installed
    digest, outside = antigravity_digest_link
    expected = outside.read_bytes()

    code, report = run(home, repo, capsys)
    assert (code, report["checks"]["files"]) == (1, [f"{digest} differs from harness/core"])
    code, result = apply(home, repo, capsys)
    assert (code, install_files.link_target(digest), digest.read_bytes()) == (0, None, expected)
    manifest = json.loads((Path(result["backup"]) / "manifest.json").read_bytes())
    assert manifest["operations"] == [{"path": str(digest), "kind": "link", "target": str(outside)}]
    assert outside.read_bytes() == expected


@pytest.fixture
def missing_antigravity_skills(installed):
    home, _ = installed
    skills = home / ".gemini" / "config" / "skills"
    install_files._remove(skills)
    return skills


def repair_antigravity_skills(installed, skills, capsys):
    home, repo = installed
    canonical = home / ".agents" / "skills"

    code, report = run(home, repo, capsys)
    assert (code, report["checks"]["skills"]) == (1, [f"{skills} is not a link to {canonical}"])
    code, result = apply(home, repo, capsys)
    assert (code, result["changed"]) == (0, 1)
    assert install_files.link_target(skills) is not None and install_files.same_path(skills, canonical)
    return result["backup"]


def test_validate_and_repair_missing_antigravity_skills(installed, missing_antigravity_skills, capsys):
    assert repair_antigravity_skills(installed, missing_antigravity_skills, capsys) is None


def test_validate_and_repair_real_antigravity_skills(installed, missing_antigravity_skills, capsys):
    skills = missing_antigravity_skills
    (skills / "owner").mkdir(parents=True)
    (skills / "owner" / "SKILL.md").write_bytes(b"owner")

    backup = repair_antigravity_skills(installed, skills, capsys)

    saved = Path(backup) / ".gemini" / "config" / "skills" / "owner" / "SKILL.md"
    assert saved.read_bytes() == b"owner"


def test_validate_and_repair_foreign_antigravity_skills(installed, missing_antigravity_skills, tmp_path, capsys):
    skills = missing_antigravity_skills
    other = tmp_path / "other"
    other.mkdir()
    (other / "owner.txt").write_bytes(b"owner")
    install_files.make_link(skills, other)

    backup = repair_antigravity_skills(installed, skills, capsys)

    manifest = json.loads((Path(backup) / "manifest.json").read_bytes())
    assert manifest["operations"] == [{"path": str(skills), "kind": "link", "target": str(other)}]
    assert (other / "owner.txt").read_bytes() == b"owner"


def test_validate_changed_compact_prompt(installed, capsys):
    target, checkout = installed
    path = target / ".codex" / "config.toml"
    path.write_text('compact_prompt = "foreign"\n', encoding="utf-8")
    code, report = run(target, checkout, capsys)
    assert code == 1
    assert report["checks"]["settings"] == ["codex config.toml: compact_prompt differs from harness/core"]


def test_validate_retired_skill(installed, capsys):
    target, checkout = installed
    (target / ".agents" / "skills" / "beads").mkdir()
    code, report = run(target, checkout, capsys)
    assert code == 1 and report["checks"]["skills"] != "ok"


def test_validate_broken_hook(installed, capsys):
    target, checkout = installed
    path = target / ".claude" / "settings.json"
    data = json.loads(path.read_text(encoding="utf-8"))
    data["hooks"]["SessionEnd"][0]["hooks"][0]["timeout"] = 99
    path.write_text(json.dumps(data), encoding="utf-8")
    code, report = run(target, checkout, capsys)
    assert code == 1 and report["checks"]["hooks"] != "ok"


def test_validate_broken_codex_matcher(installed, capsys):
    target, checkout = installed
    path = target / ".codex" / "hooks.json"
    data = json.loads(path.read_bytes())
    data["hooks"]["PostToolUse"][0]["matcher"] = "unexpected"
    path.write_text(json.dumps(data), encoding="utf-8")
    code, report = run(target, checkout, capsys)
    assert code == 1
    assert report["checks"]["hooks"] == ["codex hooks.json: PostToolUse differs from the expected hooks"]


def test_validate_retired_codex_hook(installed, capsys):
    target, checkout = installed
    path = target / ".codex" / "hooks.json"
    data = json.loads(path.read_bytes())
    data["hooks"]["PreCompact"] = [{"hooks": [{"type": "command", "command": "bd codex-hook PreCompact"}]}]
    path.write_text(json.dumps(data), encoding="utf-8")
    code, report = run(target, checkout, capsys)
    assert code == 1
    assert report["checks"]["hooks"] == ["codex hooks.json: legacy PreCompact"]


def test_validate_foreign_codex_hook(installed, capsys):
    target, checkout = installed
    path = target / ".codex" / "hooks.json"
    data = json.loads(path.read_bytes())
    data["hooks"]["Stop"][0]["hooks"].insert(0, {"type": "command", "command": "my-command"})
    path.write_text(json.dumps(data), encoding="utf-8")
    code, report = run(target, checkout, capsys)
    assert (code, report["checks"]["hooks"]) == (0, "ok")


def test_validate_local_hooks_path(installed, fake, capsys):
    fake.hooks_path = ["harness/git-hooks"]
    target, checkout = installed
    code, report = run(target, checkout, capsys)
    assert code == 1 and report["checks"]["git"] != "ok"


def test_validate_bad_arguments():
    assert validate_install.main(["--nope"]) == 2
