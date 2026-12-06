"""Снимок индекса, сравнение lint с HEAD и полные проверки форматирования и типов."""

from __future__ import annotations

import dataclasses
import importlib.util
import json
import os
import posixpath
import re
import subprocess
import sys
from collections import Counter
from collections.abc import Callable, Sequence
from pathlib import Path
from types import ModuleType
from typing import Any

from pre_commit_projects import (
    GateSpec,
    LintSpec,
    ProjectPreset,
    RepoInfo,
    covers,
    lint_dir,
    path_matches,
)

Runner = Callable[[Sequence[str], Path, bytes | None], subprocess.CompletedProcess[bytes]]

ENTRIES = ("ls-files", "--stage", "-z")
REGULAR = ("100644", "100755")
PY_SUFFIXES = (".py", ".pyi")
TS_SUFFIXES = (".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts")
CODE_CHECK = Path(__file__).resolve().parent / "python" / "code_check.py"
MODULE = "harness_presets_code_check"
ADAPTER = Path(__file__).resolve().parent / "ts" / "check.mjs"
TSC_LINE = re.compile(r"^(?P<path>[^\s(][^(]*)\((?P<line>\d+),\d+\): error (?P<rule>TS\d+): (?P<message>.*)$")


@dataclasses.dataclass(frozen=True)
class StagedFile:
    path: str
    source: str


@dataclasses.dataclass(frozen=True)
class IndexSnapshot:
    files: tuple[StagedFile, ...]
    selection: bytes
    entries: bytes


def git(run: Runner, root: Path, *args: str) -> bytes:
    done = run(["git", *args], root, None)
    if done.returncode != 0:
        raise ValueError(f"git {' '.join(args[:2])} завершился с кодом {done.returncode}")
    return done.stdout


def git_path(run: Runner, cwd: Path, *args: str) -> Path:
    """Путь из вывода git rev-parse (одна строка, UTF-8)."""
    text = git(run, cwd, "rev-parse", *args).decode("utf-8").rstrip("\n")
    if not text:
        raise ValueError(f"git rev-parse {args[-1]}: пустой ответ")
    return Path(text)


def repo_paths(cwd: Path, run: Runner) -> tuple[Path, Path]:
    """(корень worktree, общий git-dir); не-Git и bare - ValueError."""
    root = git_path(run, cwd, "--show-toplevel")
    return root, git_path(run, root, "--path-format=absolute", "--git-common-dir")


def repo_info(root: Path, common: Path, run: Runner) -> RepoInfo:
    """remote origin (только для match) и имя основной копии по git-common-dir."""
    done = run(["git", "config", "--get", "remote.origin.url"], root, None)
    if done.returncode not in (0, 1):
        raise ValueError(f"git config завершился с кодом {done.returncode}")
    remote = done.stdout.decode("utf-8", "replace").strip() if done.returncode == 0 else ""
    name = common.parent.name if common.name == ".git" else root.name
    return RepoInfo(remote, name)


def _stage0(entries: bytes) -> dict[str, tuple[str, str]]:
    """path -> (mode, oid) записей индекса; конфликт (stage != 0) - ValueError."""
    found = {}
    for record in filter(None, entries.split(b"\0")):
        meta, _, raw = record.partition(b"\t")
        mode, oid, stage = meta.decode("ascii").split(" ")
        if stage != "0":
            raise ValueError("в индексе неразрешённый конфликт слияния")
        found[_decode_path(raw)] = (mode, oid)
    return found


def _decode_path(raw: bytes) -> str:
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError as error:
        raise ValueError("путь в индексе не в UTF-8") from error


def _eligible(path: str, preset: ProjectPreset) -> bool:
    """Проверяется ли файл: не исключён, язык проекта, есть проектный lint или fallback."""
    if any(path_matches(p, path) for p in preset.exclude):
        return False
    lower = path.lower()
    if not lower.endswith(tuple(e.lower() for e in preset.code_extensions)):
        return False
    return any(covers(lint, path) for lint in preset.lints) or lower.endswith(PY_SUFFIXES + TS_SUFFIXES)


def _selection(run: Runner, root: Path, diff_filter: str = "ACMT") -> bytes:
    return git(run, root, "diff", "--cached", "--name-only", "--no-renames", f"--diff-filter={diff_filter}", "-z", "--")


def read_snapshot(root: Path, run: Runner, *, preset: ProjectPreset) -> IndexSnapshot:
    selection = _selection(run, root)
    entries = git(run, root, *ENTRIES)
    stage0 = _stage0(entries)
    files = []
    for path in dict.fromkeys(_decode_path(raw) for raw in filter(None, selection.split(b"\0"))):
        mode, oid = stage0.get(path, ("", ""))
        if mode not in REGULAR or not _eligible(path, preset):
            continue
        data = git(run, root, "cat-file", "blob", oid)
        try:
            source = data.decode("utf-8-sig")
        except UnicodeDecodeError as error:
            raise ValueError(f"{path}: staged текст не в UTF-8") from error
        files.append(StagedFile(path, source))
    return IndexSnapshot(tuple(files), selection, entries)


def _head_blob(run: Runner, root: Path, path: str) -> bytes | None:
    done = run(["git", "cat-file", "blob", f"HEAD:{path}"], root, None)
    if done.returncode == 0:
        return done.stdout
    # При замене gitlink на файл у того же пути в HEAD нет blob.
    entry = git(run, root, "ls-tree", "-z", "HEAD", "--", f":(literal){path}")
    if entry.startswith(b"160000 commit "):
        return None
    raise ValueError(f"{path}: git cat-file для HEAD завершился с кодом {done.returncode}")


def read_head_sources(files: Sequence[StagedFile], root: Path, run: Runner) -> list[StagedFile]:
    if not files:
        return []
    # Добавленные пути отсутствуют в HEAD. До первого коммита добавлены все пути.
    added = set(_selection(run, root, "A").split(b"\0"))
    head = []
    for file in files:
        if file.path.encode("utf-8") in added:
            continue
        data = _head_blob(run, root, file.path)
        if data is None:
            continue
        try:
            source = data.decode("utf-8-sig")
        except UnicodeDecodeError:
            continue
        head.append(dataclasses.replace(file, source=source))
    return head


def assert_unchanged(root: Path, snapshot: IndexSnapshot, run: Runner) -> None:
    if (_selection(run, root), git(run, root, *ENTRIES)) != (snapshot.selection, snapshot.entries):
        raise ValueError("индекс изменился во время проверки; повтори проверку")


def resolve_adapter() -> Path:
    if (ADAPTER.parent / "node_modules").is_dir():
        return ADAPTER
    installed = Path.home() / ".harness" / "presets" / "ts" / "check.mjs"
    if installed.is_file() and (installed.parent / "node_modules").is_dir():
        return installed.resolve()
    return ADAPTER


def _cwd(root: Path, spec: LintSpec | GateSpec) -> tuple[Path, str]:
    folder = lint_dir(spec)
    path = root / folder
    # Проектные линтеры проверяют и физический путь после раскрытия ссылок.
    if isinstance(spec, LintSpec):
        path = path.resolve()
        if not path.is_relative_to(root.resolve()):
            raise ValueError(f"lint.cwd вне корня репозитория: {spec.cwd}")
    return path, folder


def _rel(folder: str, path: str) -> str:
    return path[len(folder) + 1 :] if folder else path


def _parse_lint_output(out: bytes, name: str) -> list[dict[str, Any]]:
    try:
        data = json.loads(out.decode("utf-8"))
        if not isinstance(data, list):
            raise TypeError("не массив")
        return [
            {
                "path": str(v["path"]),
                "line": max(1, int(v.get("line") or 1)),
                "rule": str(v.get("rule") or "parse-error"),
                "message": str(v.get("message", "")).strip().split("\n")[0],
            }
            for v in data
        ]
    except (ValueError, KeyError, TypeError, AttributeError) as error:
        raise ValueError(f"{name}: вывод линтера не читается ({type(error).__name__})") from error


def _back(found: list[dict[str, Any]], folder: str, allowed: set[str], label: str) -> list[dict[str, Any]]:
    """Пути от lint.cwd -> от корня; каждый должен быть из переданной группы."""
    for item in found:
        path = posixpath.normpath(posixpath.join(folder, item["path"].replace("\\", "/")))
        if path not in allowed:
            raise ValueError(f"{label}: линтер вернул путь вне проверяемых файлов")
        item["path"] = path
    return found


def _harness_json(lint: LintSpec, group: list[StagedFile], root: Path, run: Runner) -> list[dict[str, Any]]:
    cwd, folder = _cwd(root, lint)
    found = []
    for file in group:
        rel = _rel(folder, file.path)
        argv = [{"{python}": "python", "{file}": rel}.get(a, a) for a in lint.stdin_command]
        done = run(argv, cwd, file.source.encode("utf-8"))
        label = f"{file.path}: {argv[0]}"
        if done.returncode not in (0, 1):
            raise ValueError(f"{label} завершился с кодом {done.returncode}")
        found += _back(_parse_lint_output(done.stdout, label), folder, {file.path}, file.path)
    return found


def _run_ts(
    files: list[StagedFile], cwd: Path, run: Runner, *, folder: str = "", layout: str = ""
) -> list[dict[str, Any]]:
    argv = ["node", str(resolve_adapter()), "--cwd", str(cwd)]
    if layout:
        argv.extend(("--layout", layout))
    payload = {"files": [{"path": _rel(folder, f.path), "source": f.source} for f in files]}
    done = run(argv, cwd, json.dumps(payload, ensure_ascii=False).encode("utf-8"))
    allowed = {f.path for f in files}
    if done.returncode not in (0, 1):
        label = "oxlint: node" if layout else "node ts/check.mjs"
        raise ValueError(f"{label} завершился с кодом {done.returncode}")
    if layout:
        return _back(_parse_lint_output(done.stdout, "oxlint: node"), folder, allowed, "oxlint")
    try:
        found = json.loads(done.stdout.decode("utf-8"))
        if not isinstance(found, list) or any(v["path"] not in allowed for v in found):
            raise TypeError("не массив нарушений переданных файлов")
        return found
    except (ValueError, KeyError, TypeError) as error:
        raise ValueError(f"node ts/check.mjs: вывод не читается ({type(error).__name__})") from error


def _project_lint(
    files: Sequence[StagedFile], root: Path, preset: ProjectPreset, run: Runner
) -> tuple[set[str], list[dict[str, Any]]]:
    """Все покрывающие LintSpec по порядку; (проверенные проектом пути, нарушения)."""
    checked: set[str] = set()
    found: list[dict[str, Any]] = []
    for lint in preset.lints:
        group = [f for f in files if covers(lint, f.path)]
        if not group:
            continue
        if lint.format == "oxlint-json":
            cwd, folder = _cwd(root, lint)
            found += _run_ts(group, cwd, run, folder=folder, layout=lint.layout)
        else:
            found += _harness_json(lint, group, root, run)
        checked.update(f.path for f in group)
    return checked, found


def _format(spec: GateSpec, group: list[StagedFile], root: Path, run: Runner) -> list[dict[str, Any]]:
    cwd, folder = _cwd(root, spec)
    found = []
    for file in group:
        rel = _rel(folder, file.path)
        argv = [{"{python}": "python", "{file}": rel}.get(a, a) for a in spec.command]
        done = run(argv, cwd, file.source.encode("utf-8"))
        if done.returncode != 0:
            raise ValueError(f"{file.path}: {argv[0]} завершился с кодом {done.returncode}")
        out = done.stdout.decode("utf-8")
        if out != file.source:
            before, after = file.source.splitlines(), out.splitlines()
            line = next(
                (i for i, (old, new) in enumerate(zip(before, after), start=1) if old != new),
                min(len(before), len(after)) + 1,
            )
            found.append(
                {
                    "path": file.path,
                    "line": line,
                    "rule": "format",
                    "message": f"не отформатирован: {argv[0]}",
                }
            )
    return found


def _pyright(out: str) -> list[tuple[str, int, str, str]]:
    return [
        (d["file"], int(d["range"]["start"]["line"]) + 1, str(d.get("rule") or "pyright"), str(d["message"]))
        for d in json.loads(out)["generalDiagnostics"]
        if d["severity"] == "error"
    ]


def _tsc(out: str, cwd: Path) -> list[tuple[str, int, str, str]]:
    hits = [TSC_LINE.match(line.strip()) for line in out.splitlines()]
    return [(str(cwd / m["path"]), int(m["line"]), m["rule"], m["message"]) for m in hits if m]


def _typecheck(spec: GateSpec, group: list[StagedFile], root: Path, run: Runner) -> list[dict[str, Any]]:
    for file in group:
        disk = root / file.path  # CRLF рабочей копии (autocrlf) - не частичный stage
        text = file.source.encode("utf-8").replace(b"\r\n", b"\n")
        if not disk.is_file() or disk.read_bytes().replace(b"\r\n", b"\n") != text:
            raise ValueError(f"{file.path}: частичный stage, typecheck идёт по рабочей копии")
    cwd, _ = _cwd(root, spec)
    command = [{"{python}": "python"}.get(a, a) for a in spec.command]
    done = run(command, cwd, None)
    try:
        output = done.stdout.decode("utf-8")
        hits = _pyright(output) if spec.format == "pyright-json" else _tsc(output, cwd)
    except (ValueError, KeyError, TypeError) as error:
        raise ValueError(f"{command[0]}: вывод не читается ({type(error).__name__})") from error
    if done.returncode not in (0, 1, 2) or (done.returncode and not hits):
        raise ValueError(f"{command[0]} завершился с кодом {done.returncode}")
    staged = {f.path for f in group}
    found = []
    for path, line, rule, message in hits:
        rel = posixpath.normpath(os.path.relpath(path, root).replace("\\", "/"))
        if rel in staged:
            found.append({"path": rel, "line": line, "rule": rule, "message": message.strip().split("\n")[0]})
    return found


def _code_check() -> ModuleType:
    """code_check.py этого пакета по пути, не одноимённый модуль из sys.path."""
    loaded = sys.modules.get(MODULE)
    if loaded is not None:
        return loaded
    spec = importlib.util.spec_from_file_location(MODULE, CODE_CHECK)
    if spec is None or spec.loader is None:
        raise OSError(f"нет {CODE_CHECK}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[MODULE] = module  # dataclass ищет свой модуль в sys.modules при exec
    spec.loader.exec_module(module)
    return module


def _lint(files: Sequence[StagedFile], root: Path, run: Runner, preset: ProjectPreset) -> list[dict[str, Any]]:
    covered, found = _project_lint(files, root, preset, run)
    rest = [f for f in files if f.path not in covered]
    python = [f for f in rest if f.path.lower().endswith(PY_SUFFIXES)]
    if python:
        module = _code_check()
        found += [v for f in python for v in module.check_source(f.path, f.source, module.Config())]
    ts = [f for f in rest if f.path.lower().endswith(TS_SUFFIXES)]
    if ts:
        found += _run_ts(ts, root, run)
    return found


def _lint_key(item: dict[str, Any]) -> tuple[str, str, str]:
    return item["path"], item["rule"], re.sub(r"\d+", "#", str(item.get("message", "")))


def check_sources(
    files: Sequence[StagedFile],
    head: Sequence[StagedFile],
    root: Path,
    run: Runner,
    *,
    preset: ProjectPreset,
) -> tuple[list[dict[str, Any]], int]:
    staged = _lint(files, root, run, preset)
    baseline = Counter(map(_lint_key, _lint(head, root, run, preset)))
    found = []
    old = 0
    for item in sorted(staged, key=lambda v: v["line"]):
        key = _lint_key(item)
        if baseline[key]:
            baseline[key] -= 1
            old += 1
        else:
            found.append(item)
    for specs, handler in ((preset.formatters, _format), (preset.typecheck, _typecheck)):
        for spec in specs:
            group = [f for f in files if covers(spec, f.path)]
            if group:
                found += handler(spec, group, root, run)
    return found, old
