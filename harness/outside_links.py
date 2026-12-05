"""Ссылки (symlink, junction) в рабочей копии, которые ведут за её пределы.

python -X utf8 -B ~/.harness/outside_links.py --cwd <копия> --save <снимок.json>
python -X utf8 -B ~/.harness/outside_links.py --cwd <копия> [--since <снимок.json>] [--remove]

Печатает JSON-строку на ссылку: path, target. Считается прямая цель ссылки: внутренняя ссылка,
которая ведёт наружу только через другую, не попадает. --remove снимает только саму ссылку,
каталог-цель не трогает. Внутрь ссылок обход не заходит.
--save пишет текущие внешние ссылки в снимок и ничего не печатает; --since не считает ссылки
из снимка — так снимаются только появившиеся после него (на POSIX .venv/bin/python ведёт наружу законно).
Коды: 0 — таких ссылок нет, 1 — есть (с --remove — были и сняты), 2 — неверные аргументы.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

LONG_PREFIX = "\\\\?\\"  # \\?\ — Windows отдаёт так цель junction и symlink
UNC_PREFIX = LONG_PREFIX + "UNC\\"


def _is_link(entry: os.DirEntry) -> bool:
    return entry.is_symlink() or Path(entry.path).is_junction()


def _direct_target(link: Path) -> Path:
    """Цель самой ссылки, без раскрытия следующих: виновата первая ссылка цепочки."""
    raw = os.readlink(link)
    if raw.startswith(UNC_PREFIX):
        raw = "\\\\" + raw.removeprefix(UNC_PREFIX)  # \\?\UNC\server\share -> \\server\share
    raw = raw.removeprefix(LONG_PREFIX)
    return Path(os.path.normpath(link.parent / raw))


def _links(root: Path):
    """Все ссылки дерева; внутрь ссылок обход не заходит."""
    stack = [root]
    while stack:
        with os.scandir(stack.pop()) as entries:
            for entry in entries:
                if _is_link(entry):
                    yield Path(entry.path)
                elif entry.is_dir(follow_symlinks=False):
                    stack.append(Path(entry.path))


def _inside(target: Path, roots: tuple[str, ...]) -> bool:
    path = os.path.normcase(target)
    return any(path == root or path.startswith(root.rstrip(os.sep) + os.sep) for root in roots)


def outside_links(root: Path) -> list[tuple[Path, Path]]:
    """Корень сравнивается и как дан, и раскрытым: цель пишут в любом из двух видов (/tmp и /private/tmp)."""
    given = Path(os.path.abspath(root))
    roots = tuple({os.path.normcase(given), os.path.normcase(os.path.realpath(given))})
    pairs = ((link, _direct_target(link)) for link in _links(given))
    return sorted((link, target) for link, target in pairs if not _inside(target, roots))


def _unlink(path: Path) -> None:
    if path.is_junction() or (path.is_symlink() and os.name == "nt" and path.is_dir()):
        os.rmdir(path)  # снимает ссылку на каталог, цель остаётся
    else:
        path.unlink()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Ссылки рабочей копии, ведущие за её пределы.")
    parser.add_argument("--cwd", required=True, type=Path)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--save", type=Path)
    mode.add_argument("--remove", action="store_true")
    parser.add_argument("--since", type=Path)
    args = parser.parse_args(argv)
    if not args.cwd.is_dir():
        parser.error(f"нет каталога: {args.cwd}")
    if args.since is not None and not args.since.is_file():
        parser.error(f"нет снимка: {args.since}")
    links = outside_links(args.cwd)
    if args.save is not None:
        args.save.write_text(json.dumps([[str(path), str(target)] for path, target in links]), encoding="utf-8")
        return 0
    if args.since is not None:
        known = {tuple(pair) for pair in json.loads(args.since.read_text(encoding="utf-8"))}
        links = [(path, target) for path, target in links if (str(path), str(target)) not in known]
    for path, target in links:
        if args.remove:
            _unlink(path)
        print(json.dumps({"path": str(path), "target": str(target), "removed": args.remove}, ensure_ascii=False))
    return 1 if links else 0


if __name__ == "__main__":
    sys.exit(main())
