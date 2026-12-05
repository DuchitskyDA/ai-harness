"""Запуск проектных тестов в контейнере целевой среды."""

from __future__ import annotations

import argparse
import os
import re
import shlex
import subprocess
import sys
import tempfile
from collections.abc import Sequence
from contextlib import ExitStack
from functools import partial
from pathlib import Path
from typing import NamedTuple, NoReturn, TextIO

from pre_commit_checks import Runner, git, git_path, repo_info, repo_paths
from pre_commit_projects import ConfigError, TargetEnvSpec, load_project

DEFAULT_TIMEOUT_S = 1800
ANSI_COLOR = re.compile(r"\x1b\[[0-9;:]*m")
SKIPPED = re.compile(
    r"\b[1-9][0-9]*[ \t]+skipped\b|\bskipped=[1-9][0-9]*\b"
    r"|(?:^[ \t]*|[:#ℹ][ \t]+)skipped[ \t]+[1-9][0-9]*\b"
    r"|^[ \t]*(?-i:[.FEfxXs]*s[.FEfxXs]*)(?:[ \t]+\[[ \t]*(?:[0-9]{1,3}%|[0-9]+/[0-9]+)[ \t]*\])?[ \t]*\r?$"
    r"|(?-i:\bSKIPPED\b)(?:[ \t]+\(|[ \t]+\[|[ \t]*\r?$)"
    r"|^[ \t]*--- SKIP:"
    r"|^[ \t]*(?:(?:not )?ok\b[^\r\n]*?|[0-9]+\.\.[0-9]+[ \t]*)?#[ \t]+skip\b(?![ \t]+0\b)",
    re.IGNORECASE | re.MULTILINE,
)


class Parser(argparse.ArgumentParser):
    def error(self, message: str) -> NoReturn:
        raise ValueError(message)


def _parse(argv: Sequence[str]) -> argparse.Namespace:
    parser = Parser(
        usage="%(prog)s --cwd <repo> [--project <name>] [--no-setup] [--timeout <sec>] [-- <command> ...]",
        allow_abbrev=False,
    )
    parser.add_argument("--cwd", type=Path, required=True)
    parser.add_argument("--project")
    parser.add_argument("--no-setup", action="store_true")
    parser.add_argument("--timeout", type=int, default=DEFAULT_TIMEOUT_S)
    args = list(argv)
    separator = args.index("--") if "--" in args else len(args)
    options = parser.parse_args(args[:separator])
    options.override = args[separator + 1 :]
    if separator < len(args) and (not options.override or not options.override[0].strip()):
        parser.error("после -- нужна команда")
    if options.timeout <= 0:
        parser.error("--timeout должен быть положительным числом секунд")
    return options


def _process(
    argv: Sequence[str], cwd: Path, stdin: bytes | None, *, timeout: int
) -> subprocess.CompletedProcess[bytes]:
    return subprocess.run(argv, cwd=cwd, input=stdin or b"", capture_output=True, timeout=timeout, check=False)


class GitCheckout(NamedTuple):
    root: Path
    common: Path
    git_dir: Path


def _docker(argv: list[str], root: Path, run: Runner) -> subprocess.CompletedProcess[bytes]:
    try:
        return run(argv, root, None)
    except FileNotFoundError as error:
        raise ValueError("Docker недоступен: команда docker не найдена") from error


def _build(
    root: Path, name: str, spec: TargetEnvSpec, label: str, run: Runner
) -> tuple[str, subprocess.CompletedProcess[bytes]]:
    short_hash = git(run, root, "rev-parse", "--short", "HEAD").decode("ascii").strip()
    image_name = re.sub(r"[^a-z0-9._-]+", "-", name.lower()).strip("-._")
    image = f"harness-target-{image_name}:{short_hash}"
    argv = ["docker", "build", "--label", label, "-f", spec.dockerfile, "-t", image, str(root)]
    return image, _docker(argv, root, run)


def _git_docker_args(checkout: GitCheckout, spec: TargetEnvSpec, stack: ExitStack) -> list[str]:
    args: list[str] = []
    if "GIT_CONFIG_COUNT" not in spec.env:
        args.extend(["-e", "GIT_CONFIG_COUNT=1", "-e", "GIT_CONFIG_KEY_0=safe.directory", "-e", "GIT_CONFIG_VALUE_0=*"])
    resolved_git, resolved_common = checkout.git_dir.resolve(), checkout.common.resolve()
    if resolved_git == (checkout.root / ".git").resolve():
        return args
    args.extend(["-v", f"{checkout.common}:/tmp/harness-git-common:ro"])
    try:
        rel = resolved_git.relative_to(resolved_common).as_posix()
        container_git_dir = "/tmp/harness-git-common" if rel == "." else f"/tmp/harness-git-common/{rel}"
    except ValueError:
        args.extend(["-v", f"{checkout.git_dir}:/tmp/harness-git-dir:ro"])
        container_git_dir = "/tmp/harness-git-dir"
    tmp_dir = Path(stack.enter_context(tempfile.TemporaryDirectory(prefix="harness-target-git-")))
    gitfile = tmp_dir / "gitfile"
    gitfile.write_text(f"gitdir: {container_git_dir}\n", encoding="utf-8", newline="\n")
    return [*args, "-v", f"{gitfile}:{spec.workdir.rstrip('/')}/.git:ro"]


def _report(result: subprocess.CompletedProcess[bytes], out: TextIO, err: TextIO, *, phase: str) -> int:
    stdout, stderr = (stream.decode("utf-8", "replace") for stream in (result.stdout, result.stderr))
    out.write(stdout)
    err.write(stderr)
    skipped = phase == "run" and SKIPPED.search(ANSI_COLOR.sub("", f"{stdout}\n{stderr}")) is not None
    failures = []
    if result.returncode:
        failures.append(f"docker {phase} завершился с кодом {result.returncode}")
    if skipped:
        failures.append("обнаружены пропущенные тесты (skipped)")
    if failures:
        if stderr and not stderr.endswith("\n"):
            err.write("\n")
        err.write(f"target_env: {', '.join(failures)}\n")
        return 1
    return 0


def _execute(options: argparse.Namespace, session: str, run: Runner, out: TextIO, err: TextIO) -> int:
    root, common = repo_paths(options.cwd.resolve(), run)
    git_dir = git_path(run, root, "--path-format=absolute", "--git-dir")
    checkout = GitCheckout(root, common, git_dir)
    preset = (
        load_project(name=options.project)
        if options.project is not None
        else load_project(repo_info(root, common, run))
    )
    spec = preset.target_env
    if spec is None:
        raise ConfigError(f"{preset.name}.json: не задан target_env")
    label = f"harness-session={session}"
    image = spec.image
    if spec.dockerfile:
        image, build = _build(checkout.root, preset.name, spec, label, run)
        code = _report(build, out, err, phase="build")
        if code:
            return code
    with ExitStack() as stack:
        argv = [
            "docker",
            "run",
            "--rm",
            "--label",
            label,
            "--entrypoint",
            spec.shell,
            "-v",
            f"{checkout.root}:{spec.workdir}",
            "-w",
            spec.workdir,
            *_git_docker_args(checkout, spec, stack),
        ]
        for name, value in spec.env.items():
            argv.extend(["-e", f"{name}={value}"])
        setup = () if options.no_setup else spec.setup
        script = "\n".join((*setup, shlex.join(options.override or spec.test_command)))
        test = _docker([*argv, image, "-euo", "pipefail", "-c", script], root, run)
    return _report(test, out, err, phase="run")


def main(
    argv: Sequence[str] | None = None,
    *,
    run: Runner | None = None,
    stdout: TextIO | None = None,
    stderr: TextIO | None = None,
) -> int:
    out, err = stdout or sys.stdout, stderr or sys.stderr
    try:
        options = _parse(sys.argv[1:] if argv is None else argv)
        session = os.environ.get("HARNESS_SESSION", "").strip() or os.environ.get("CODEX_THREAD_ID", "").strip()
        if not session:
            raise ValueError("задай HARNESS_SESSION или CODEX_THREAD_ID")
        return _execute(options, session, run or partial(_process, timeout=options.timeout), out, err)
    except subprocess.TimeoutExpired as error:
        err.write(f"target_env: внешний вызов превысил таймаут {error.timeout} с\n")
    except (ValueError, OSError) as error:
        err.write(f"target_env: {error}\n")
    return 2


if __name__ == "__main__":
    sys.exit(main())
