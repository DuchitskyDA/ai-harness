"""Shared lesson indexes and one-way migration of Claude's legacy memory."""

from __future__ import annotations

import argparse
import itertools
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

if __package__:
    from ._common import IS_WIN, read_utf8, state_dir
else:
    from _common import IS_WIN, read_utf8, state_dir

INDEX = "LESSONS.md"
TRUNCATED = "\n… Индекс сокращён."


def lessons_root() -> Path:
    return state_dir() / "lessons"


def _repo_name(cwd: object) -> str:
    if not isinstance(cwd, str) or not Path(cwd).is_absolute():
        return ""
    try:
        result = subprocess.run(
            ["git", "rev-parse", "--path-format=absolute", "--git-common-dir"],
            cwd=cwd,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            encoding="utf-8",
            timeout=2,
            check=True,
        )
    except (OSError, subprocess.SubprocessError, ValueError):
        return ""
    return Path(result.stdout.rstrip("\r\n")).parent.name


def _read_index(path: Path, limit: int) -> str:
    try:
        with path.open(encoding="utf-8-sig", errors="replace") as stream:
            return stream.read(limit).strip()
    except OSError:
        return ""


def lesson_index(cwd: object, limit: int) -> str:
    # Пути видны и без каталога: на чистой машине модель знает, куда записать первый урок.
    root = lessons_root()
    indexes = [("Общие уроки", root / INDEX)]
    project = _repo_name(cwd)
    if project:
        indexes.append(("Уроки проекта", root / "projects" / project / INDEX))

    headers = [f"{label}: {path}\n" for label, path in indexes]
    texts = [_read_index(path, limit) for _, path in indexes]
    budget = max(0, limit - sum(map(len, headers)) - 2 * (len(headers) - 1))
    sections = []
    for pos, (header, content) in enumerate(zip(headers, texts)):
        # Each index gets a share. A shorter index leaves the rest for the other.
        later = texts[pos + 1 :]
        available = max(budget // (1 + len(later)), budget - sum(map(len, later)))
        if len(content) > available:
            prefix = content[: max(0, available - len(TRUNCATED))].rstrip()
            content = prefix + TRUNCATED if available >= len(TRUNCATED) else prefix
        budget -= len(content)
        sections.append((header + content).rstrip())
    return "\n\n".join(sections)[:limit]


def _existing_project(parent: Path, encoded: str) -> Path | None:
    # Claude uses the same separator for path boundaries and punctuation.
    # Existing directories disambiguate names such as "project-name".
    try:
        children = list(parent.iterdir())
    except OSError:
        return None
    for child in children:
        component = re.sub(r"[^a-zA-Z0-9]", "-", child.name)
        if IS_WIN:
            component = component.lower()
        if encoded == component and child.is_dir():
            return child
        if encoded.startswith(component + "-") and child.is_dir():
            found = _existing_project(child, encoded[len(component) + 1 :])
            if found is not None:
                return found
    return None


def _legacy_project(encoded: str) -> str | None:
    windows_path = re.match(r"^[a-zA-Z]--", encoded) is not None
    if windows_path != IS_WIN:
        # Память другой ОС (второй машины) переносится на той машине.
        print(f"lessons: skip {encoded}: path of another OS", file=sys.stderr)
        return None
    found = None
    if windows_path:
        found = _existing_project(Path(f"{encoded[0]}:/"), encoded[3:].lower())
    elif encoded.startswith("-"):
        found = _existing_project(Path("/"), encoded[1:])
    if found is not None:
        # Тот же проект, что у SessionStart: имя основной копии для рабочих копий Git.
        return _repo_name(str(found)) or found.name
    name = encoded.rsplit("-", 1)[-1] or encoded
    print(f"lessons: cannot resolve {encoded}; using {name}", file=sys.stderr)
    return name


def _copy_lesson(source: Path, target: Path) -> Path:
    """Копия урока; при конфликте — рядом с суффиксом. Возвращает, где лежит текст источника."""
    content = source.read_bytes()
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=target.parent, prefix=".lesson-") as directory:
        staged = Path(directory) / "content"
        staged.write_bytes(content)
        for number in itertools.count():
            candidate = target if not number else target.with_name(f"{target.stem}.migrated-{number}{target.suffix}")
            try:
                # Publish a complete file without replacing a concurrent writer's file.
                os.link(staged, candidate)
            except FileExistsError:
                if not candidate.is_symlink() and candidate.is_file() and candidate.read_bytes() == content:
                    return candidate
            else:
                if number:
                    print(f"lessons: conflict at {target}; copied {source} to {candidate}", file=sys.stderr)
                return candidate
    raise AssertionError("unreachable")


def _merge_index(index: Path, text: str, origin: str) -> None:
    """SessionStart читает только LESSONS.md: индекс второго источника проекта дописывается в него."""
    current = read_utf8(index, errors="replace") if index.is_file() else None
    if current is not None and text.strip() in current:
        return
    merged = text if current is None else f"{current.rstrip()}\n\n<!-- перенесено из {origin} -->\n{text.strip()}\n"
    index.parent.mkdir(parents=True, exist_ok=True)
    staged = index.with_name(f".{index.name}.migrating")
    staged.write_bytes(merged.encode("utf-8"))
    os.replace(staged, index)


def _migrate_memory(memory: Path, project: Path) -> bool:
    """Переносит один каталог памяти; False — часть файлов не скопирована."""
    renamed: dict[str, str] = {}
    complete = True
    for source in sorted(memory.rglob("*")):
        relative = source.relative_to(memory)
        if not source.is_file() or relative == Path("MEMORY.md"):
            continue
        try:
            placed = _copy_lesson(source, project / relative)
        except OSError as error:
            print(f"lessons: cannot copy {source}: {error}", file=sys.stderr)
            complete = False
            continue
        if placed != project / relative:
            renamed[relative.as_posix()] = placed.relative_to(project).as_posix()
    index = memory / "MEMORY.md"
    if index.is_file():
        text = read_utf8(index, errors="replace")
        for old, new in renamed.items():
            text = text.replace(f"]({old})", f"]({new})")
        try:
            _merge_index(project / INDEX, text, memory.parent.name)
        except OSError as error:
            print(f"lessons: cannot merge {index}: {error}", file=sys.stderr)
            complete = False
    return complete


def migrate() -> int:
    legacy = Path.home() / ".claude" / "projects"
    projects = lessons_root() / "projects"
    failed = False
    for memory in sorted(legacy.glob("*/memory")):
        if not memory.is_dir():
            continue
        name = _legacy_project(memory.parent.name)
        if name is not None and not _migrate_memory(memory, projects / name):
            failed = True
    return int(failed)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["migrate"])
    parser.parse_args()
    return migrate()


if __name__ == "__main__":
    sys.exit(main())
