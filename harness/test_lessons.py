"""Lessons migration on a temporary Claude home."""

from __future__ import annotations

import os
import re
import subprocess
import sys
from pathlib import Path

import pytest

SCRIPT = Path(__file__).with_name("lessons.py")
# Путь другой ОС: память второй машины, перенос — на ней.
FOREIGN = "-Users-someone-project" if os.name == "nt" else "C--Users-someone-project"
STATE = Path("local") if os.name == "nt" else Path(".local/state")


def _file(path: Path, text: str) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    return path


def _run(home: Path) -> str:
    env = {**os.environ, "HOME": str(home), "USERPROFILE": str(home), "LOCALAPPDATA": str(home / "local")}
    result = subprocess.run(
        [sys.executable, "-X", "utf8", "-B", str(SCRIPT), "migrate"],
        capture_output=True,
        encoding="utf-8",
        env=env,
        check=True,
    )
    return result.stderr


@pytest.fixture
def directories(tmp_path):
    home = tmp_path / "home"
    repo = home / "long-path" / "sample-project"
    repo.mkdir(parents=True)
    subprocess.run(["git", "init", "--quiet", str(repo)], check=True)
    state = home / STATE / "harness" / "lessons"
    return home, _memory(home, repo), state / "projects" / repo.name


def _files(path: Path) -> dict[str, bytes]:
    return {item.relative_to(path).as_posix(): item.read_bytes() for item in path.rglob("*") if item.is_file()}


def test_migrate_copies_claude_lessons_without_touching_sources(directories):
    home, memory, target = directories
    _file(memory / "MEMORY.md", "- [Урок](lesson.md)")
    _file(memory / "lesson.md", "урок")
    _file(memory / "sub" / "topic.md", "дополнение")
    codex = _file(home / ".codex" / "memories" / "review.md", "итог ревью")
    before = _files(memory)

    _run(home)

    assert _files(memory) == before
    assert _files(target) == {
        "LESSONS.md": before["MEMORY.md"],
        "lesson.md": before["lesson.md"],
        "sub/topic.md": before["sub/topic.md"],
    }
    assert codex.read_text(encoding="utf-8") == "итог ревью"
    assert not list(target.parent.rglob("review.md"))


def test_migrate_preserves_conflicts_without_repeating_copies(directories):
    home, memory, target = directories
    original = _file(memory / "lesson.md", "старый урок")
    current = _file(target / "lesson.md", "новый урок")

    first = _run(home)
    assert "conflict" in first and "lesson.md" in first
    assert _files(target) == {"lesson.md": "новый урок".encode(), "lesson.migrated-1.md": original.read_bytes()}
    assert current.read_text("utf-8") == "новый урок"

    _run(home)
    assert set(_files(target)) == {"lesson.md", "lesson.migrated-1.md"}


def test_migrate_skips_memory_of_another_os(directories):
    home, _, target = directories
    _file(home / ".claude" / "projects" / FOREIGN / "memory" / "MEMORY.md", "- чужая машина")

    stderr = _run(home)

    assert "another OS" in stderr
    assert not (target.parent / "project").exists() and not (target.parent / "someone").exists()


def _checkouts(home: Path) -> tuple[Path, Path]:
    """Основная копия Git и связанная рабочая копия того же репозитория."""
    main = home / "long-path" / "sample-project"
    worktree = home / "long-path" / "scratch-copy"
    main.mkdir(parents=True)
    worktree.mkdir()
    subprocess.run(["git", "init", "--quiet", str(main)], check=True)
    metadata = main / ".git" / "worktrees" / worktree.name
    metadata.mkdir(parents=True)
    (metadata / "HEAD").write_text("ref: refs/heads/scratch\n", encoding="utf-8")
    (metadata / "commondir").write_text("../..\n", encoding="utf-8")
    (worktree / ".git").write_text(f"gitdir: {metadata.as_posix()}\n", encoding="utf-8")
    return main, worktree


def _memory(home: Path, checkout: Path) -> Path:
    return home / ".claude" / "projects" / re.sub(r"[^a-zA-Z0-9]", "-", str(checkout)) / "memory"


def test_migrate_maps_linked_worktree_to_main_checkout(tmp_path):
    home = tmp_path / "home"
    main, worktree = _checkouts(home)
    _file(_memory(home, worktree) / "lesson.md", "урок копии")

    _run(home)

    state = home / STATE / "harness" / "lessons" / "projects"
    assert (state / main.name / "lesson.md").read_text(encoding="utf-8") == "урок копии"
    assert not (state / worktree.name).exists()


def test_migrate_merges_indexes_of_one_project(tmp_path):
    home = tmp_path / "home"
    main, worktree = _checkouts(home)
    _file(_memory(home, main) / "MEMORY.md", "- [Урок основной](lesson.md)")
    _file(_memory(home, main) / "lesson.md", "урок основной")
    _file(_memory(home, worktree) / "MEMORY.md", "- [Урок копии](lesson.md)")
    _file(_memory(home, worktree) / "lesson.md", "урок копии")
    project = home / STATE / "harness" / "lessons" / "projects" / main.name

    _run(home)
    merged = (project / "LESSONS.md").read_text(encoding="utf-8")
    _run(home)

    assert (project / "LESSONS.md").read_text(encoding="utf-8") == merged
    links = dict(re.findall(r"^- \[Урок (.+?)\]\((.+?)\)$", merged, re.MULTILINE))
    assert sorted(links.values()) == ["lesson.md", "lesson.migrated-1.md"]
    assert {label: (project / name).read_text(encoding="utf-8") for label, name in links.items()} == {
        "основной": "урок основной",
        "копии": "урок копии",
    }
