"""ProjectPresets: выбор и чтение проектного config из пакетного projects/ (default + первый совпавший).

Семантика прежняя: match.remotes - подстрока нормализованного remote, match.dirs - точное имя
основной копии без регистра; limits сливаются по ключу, exclude - объединение, прочие списки
заменяются, lint - объект, список или null. code_lines/test_lines - ориентир, не гейт коммита.
Невалидный config - ValueError с именем файла и поля, без содержимого.
"""

from __future__ import annotations

import dataclasses
import json
import posixpath
import re
from collections.abc import Mapping
from pathlib import Path
from typing import Any

PROJECTS = Path(__file__).resolve().parent / "projects"
FORMATS = ("harness-json", "oxlint-json")
LAYOUT_PRESETS = ("base", "reactFsd", "backend")
TYPE_FORMATS = ("pyright-json", "tsc")
LISTS = ("code_extensions", "test_patterns", "page_patterns", "dom_test_patterns", "protected_configs")


class ConfigError(ValueError):
    """Невалидный или отсутствующий пакетный config (main -> код 2)."""


@dataclasses.dataclass(frozen=True)
class RepoInfo:
    remote: str
    name: str


@dataclasses.dataclass(frozen=True)
class LintSpec:
    command: tuple[str, ...]
    stdin_command: tuple[str, ...]
    cwd: str
    format: str
    hints: str
    paths: tuple[str, ...]
    layout: str = ""


@dataclasses.dataclass(frozen=True)
class GateSpec:
    """formatters: stdin_command с {file}; typecheck: command по рабочей копии, format из TYPE_FORMATS."""

    command: tuple[str, ...]
    cwd: str
    paths: tuple[str, ...]
    format: str = ""


@dataclasses.dataclass(frozen=True)
class TargetEnvSpec:
    image: str
    dockerfile: str
    workdir: str
    setup: tuple[str, ...]
    test_command: tuple[str, ...]
    env: Mapping[str, str]
    shell: str


@dataclasses.dataclass(frozen=True)
class ProjectPreset:
    name: str
    limits: Mapping[str, int]
    code_extensions: tuple[str, ...]
    test_patterns: tuple[str, ...]
    exclude: tuple[str, ...]
    lints: tuple[LintSpec, ...]
    formatters: tuple[GateSpec, ...] = ()
    typecheck: tuple[GateSpec, ...] = ()
    target_env: TargetEnvSpec | None = None


def _glob(pattern: str) -> re.Pattern[str]:
    out, i = [], 0
    while i < len(pattern):
        if pattern.startswith("**/", i):
            out.append("(?:[^/]+/)*")
            i += 3
        elif pattern.startswith("**", i):
            out.append(".*")
            i += 2
        else:
            char = pattern[i]
            out.append("[^/]*" if char == "*" else "[^/]" if char == "?" else re.escape(char))
            i += 1
    return re.compile("".join(out) + r"\Z")


def path_matches(pattern: str, path: str) -> bool:
    """Glob от корня: * и ? не пересекают /, ** - любая глубина, **/ - ноль и больше каталогов."""
    return _glob(pattern.replace("\\", "/")).match(path.replace("\\", "/")) is not None


def lint_dir(lint: LintSpec | GateSpec) -> str:
    """lint.cwd как относительный posix-каталог ('' - корень); выход из корня - ValueError."""
    rel = posixpath.normpath(lint.cwd.replace("\\", "/"))
    if posixpath.isabs(rel) or rel == ".." or rel.startswith("../"):
        raise ConfigError(f"lint.cwd вне корня репозитория: {lint.cwd}")
    return "" if rel == "." else rel


def covers(lint: LintSpec | GateSpec, rel: str) -> bool:
    """Файл rel (от корня) лежит под lint.cwd и подходит под lint.paths (пусто - любой)."""
    folder = lint_dir(lint)
    under = not folder or rel.startswith(folder + "/")
    return under and (not lint.paths or any(path_matches(p, rel) for p in lint.paths))


def _strings(data: dict[str, Any], key: str, where: str, *, nonempty=False) -> tuple[str, ...] | None:
    value = data.get(key)
    if value is None and key not in data:
        return None
    if not isinstance(value, list):
        raise ConfigError(f"{where}: поле {key} - не список строк")
    ok = all(isinstance(v, str) and (v or not nonempty) for v in value)
    if not ok or (nonempty and not value):
        raise ConfigError(f"{where}: поле {key} - не список строк")
    return tuple(value)


def _target_string(data: dict[str, Any], key: str, where: str, default: str) -> str:
    value = data.get(key, default)
    if not isinstance(value, str) or (key in data and not value.strip()):
        raise ConfigError(f"{where}: поле target_env.{key} — нужна непустая строка")
    return value


def _target_list(data: dict[str, Any], key: str, where: str, *, required: bool = False) -> tuple[str, ...]:
    items = data.get(key, [])
    if not isinstance(items, list) or (required and not items):
        raise ConfigError(f"{where}: поле target_env.{key} — неверный список команд или аргументов")
    if not all(isinstance(item, str) and item.strip() for item in items):
        raise ConfigError(f"{where}: поле target_env.{key} — нужны непустые строки")
    return tuple(items)


def _target_env(value: Any, where: str) -> TargetEnvSpec | None:
    if value is None:
        return None
    allowed = {"image", "dockerfile", "workdir", "setup", "test_command", "env", "shell"}
    if not isinstance(value, dict) or value.keys() - allowed:
        raise ConfigError(f"{where}: поле target_env — нужен объект с допустимыми ключами")
    if ("image" in value) == ("dockerfile" in value):
        raise ConfigError(f"{where}: поле target_env — задай ровно одно из image и dockerfile")
    image = _target_string(value, "image", where, "")
    dockerfile = _target_string(value, "dockerfile", where, "")
    if (
        dockerfile.startswith("/")
        or ".." in dockerfile.split("/")
        or "\\" in dockerfile
        or re.match(r"^[a-zA-Z]:", dockerfile)
    ):
        raise ConfigError(f"{where}: поле target_env.dockerfile — нужен относительный POSIX-путь без ..")
    workdir = _target_string(value, "workdir", where, "/work")
    setup = _target_list(value, "setup", where)
    test_command = _target_list(value, "test_command", where, required=True)
    env = value.get("env", {})
    if not isinstance(env, dict) or not all(isinstance(k, str) and isinstance(v, str) for k, v in env.items()):
        raise ConfigError(f"{where}: поле target_env.env — нужен объект со строковыми ключами и значениями")
    shell = _target_string(value, "shell", where, "bash")
    if shell not in ("bash", "sh"):
        raise ConfigError(f"{where}: поле target_env.shell — допустимы bash и sh")
    return TargetEnvSpec(image, dockerfile, workdir, setup, test_command, env, shell)


def _layout(value: Any, where: str) -> str:
    """oxlint-json: раскладка [{dir, preset, options?, ignores?}] -> JSON для ts/check.mjs --layout."""
    ok = (
        isinstance(value, list)
        and value
        and all(
            isinstance(item, dict)
            and isinstance(item.get("dir"), str)
            and item["dir"]
            and item.get("preset") in LAYOUT_PRESETS
            and isinstance(item.get("options", {}), dict)
            and isinstance(item.get("ignores", []), list)
            and set(item) <= {"dir", "preset", "options", "ignores"}
            for item in value
        )
    )
    if not ok:
        raise ConfigError(f"{where}: поле lint.layout - не список {{dir, preset}}")
    return json.dumps(value, ensure_ascii=False)


def _lint(value: Any, where: str) -> LintSpec:
    if not isinstance(value, dict):
        raise ConfigError(f"{where}: поле lint - не объект")
    cwd, fmt, hints = value.get("cwd", "."), value.get("format", "harness-json"), value.get("hints", "")
    paths = _strings(value, "paths", where + " lint", nonempty=True) or ()
    if not (fmt in FORMATS and isinstance(cwd, str) and isinstance(hints, str)):
        raise ConfigError(f"{where}: поле lint - неверный шаблон команды")
    if fmt == "oxlint-json":
        return LintSpec((), (), cwd or ".", fmt, hints, paths, _layout(value.get("layout"), where))
    command = _strings(value, "command", where + " lint", nonempty=True) or ()
    stdin = _strings(value, "stdin_command", where + " lint", nonempty=True) or ()
    pair = any(stdin[i : i + 2] == ("--stdin-filename", "{file}") for i in range(len(stdin)))
    if not ("{files}" in command and pair):
        raise ConfigError(f"{where}: поле lint - неверный шаблон команды")
    return LintSpec(command, stdin, cwd or ".", fmt, hints, paths)


def _lints(value: Any, where: str) -> tuple[LintSpec, ...]:
    if value is None:
        return ()
    return tuple(_lint(item, where) for item in (value if isinstance(value, list) else [value]))


def _gates(data: dict[str, Any], key: str, where: str) -> tuple[GateSpec, ...] | None:
    if key not in data:
        return None
    items, out = data[key], []
    for item in items if isinstance(items, list) else [None]:
        if not isinstance(item, dict):
            raise ConfigError(f"{where}: поле {key} - не список объектов")
        name = "stdin_command" if key == "formatters" else "command"
        command = _strings(item, name, f"{where} {key}", nonempty=True) or ()
        cwd, fmt = item.get("cwd", "."), item.get("format", "")
        valid = isinstance(cwd, str) and (("{file}" in command) if key == "formatters" else fmt in TYPE_FORMATS)
        if not valid:
            raise ConfigError(f"{where}: поле {key} - неверный шаблон команды")
        out.append(GateSpec(command, cwd or ".", _strings(item, "paths", f"{where} {key}") or (), fmt))
    return tuple(out)


def _read(path: Path) -> dict[str, Any]:
    try:
        data = json.loads(path.read_text(encoding="utf-8-sig"))
    except FileNotFoundError as error:
        raise ConfigError(f"нет config {path.name}") from error
    except (OSError, ValueError) as error:
        raise ConfigError(f"config {path.name} не читается ({type(error).__name__})") from error
    if not isinstance(data, dict):
        raise ConfigError(f"config {path.name}: не объект")
    return data


def _pick(value: tuple[Any, ...] | None, fallback: tuple[Any, ...]) -> tuple[Any, ...]:
    return fallback if value is None else value


def _merge(preset: ProjectPreset, data: dict[str, Any], name: str, where: str) -> ProjectPreset:
    lists = {key: _strings(data, key, where) for key in LISTS}
    exclude = _strings(data, "exclude", where) or ()
    limits = data.get("limits", {})
    if not isinstance(limits, dict) or not all(isinstance(v, int) and not isinstance(v, bool) for v in limits.values()):
        raise ConfigError(f"{where}: поле limits - не объект целых")
    return dataclasses.replace(
        preset,
        name=name,
        limits={**preset.limits, **limits},
        code_extensions=_pick(lists["code_extensions"], preset.code_extensions),
        test_patterns=_pick(lists["test_patterns"], preset.test_patterns),
        exclude=tuple(dict.fromkeys((*preset.exclude, *exclude))),
        lints=_lints(data["lint"], where) if "lint" in data else preset.lints,
        formatters=_pick(_gates(data, "formatters", where), preset.formatters),
        typecheck=_pick(_gates(data, "typecheck", where), preset.typecheck),
        target_env=_target_env(data["target_env"], where) if "target_env" in data else preset.target_env,
    )


def _remote_key(value: str) -> str:
    key = value.strip().lower().replace("\\", "/").rstrip("/")
    return key.removesuffix(".git").rstrip("/")


def load_project(info: RepoInfo | None = None, *, folder: Path | None = None, name: str | None = None) -> ProjectPreset:
    """default.json и выбранный проект: по имени файла или по первому совпавшему match."""
    folder = PROJECTS if folder is None else folder
    empty = ProjectPreset("default", {}, (), (), (), ())
    preset = _merge(empty, _read(folder / "default.json"), "default", "default.json")
    if name is not None:
        if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]*", name):
            raise ConfigError("недопустимое имя проектного пресета")
        path = folder / f"{name}.json"
        return preset if name == "default" else _merge(preset, _read(path), name, path.name)
    if info is None:
        raise ConfigError("для выбора пресета нужен репозиторий или имя проекта")
    origin, repo_name = _remote_key(info.remote), info.name.lower()
    for path in sorted(folder.glob("*.json"), key=lambda p: p.name):
        if path.name.lower() == "default.json":
            continue
        data = _read(path)
        match = data.get("match")
        if match is None:
            continue
        if not isinstance(match, dict):
            raise ConfigError(f"{path.name}: поле match - не объект")
        remotes = _strings(match, "remotes", path.name) or ()
        dirs = _strings(match, "dirs", path.name) or ()
        if any(remote and remote in origin for remote in map(_remote_key, remotes)) or repo_name in map(
            str.lower, dirs
        ):
            return _merge(preset, data, path.stem, path.name)
    return preset
