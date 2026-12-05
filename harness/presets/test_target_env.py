"""Контракт CLI целевой среды через подменённые Git и Docker."""

import json
import subprocess

import pre_commit_projects
import pytest
import target_env
from presets_testkit import FakeRepo, run_main


class TargetRepo(FakeRepo):
    result = (0, b"", b"")
    git_dir = None

    def __call__(self, argv, cwd, stdin):
        if list(argv) == ["git", "rev-parse", "--path-format=absolute", "--git-dir"]:
            self.calls.append((list(argv), cwd, stdin))
            return self._text(self.git_dir or self.common)
        if argv[0] != "docker" and list(argv) != ["git", "rev-parse", "--short", "HEAD"]:
            return super().__call__(argv, cwd, stdin)
        self.calls.append((list(argv), cwd, stdin))
        if argv[0] == "git":
            return subprocess.CompletedProcess(argv, 0, b"abcdef0\n", b"")
        return subprocess.CompletedProcess(argv, *self.result)


@pytest.fixture
def repo(tmp_path, monkeypatch):
    root = tmp_path / "checkout with spaces"
    root.mkdir()
    presets = tmp_path / "presets"
    presets.mkdir()
    (presets / "default.json").write_text("{}", encoding="utf-8")
    monkeypatch.setattr(pre_commit_projects, "PROJECTS", presets)
    monkeypatch.setenv("CODEX_THREAD_ID", "session-1")
    monkeypatch.delenv("HARNESS_SESSION", raising=False)
    return TargetRepo(root, remote="https://example.invalid/example/target-repo.git")


def configure(**spec):
    data = {"match": {"remotes": ["example/target-repo"]}, "target_env": {"test_command": ["pytest"], **spec}}
    (pre_commit_projects.PROJECTS / "selected.json").write_text(json.dumps(data), encoding="utf-8")


def launch(repo, *args):
    return run_main(target_env.main, ["--cwd", str(repo.root), *args], repo)


def test_missing_session_stops_before_git_or_docker(repo, monkeypatch):
    monkeypatch.setenv("CODEX_THREAD_ID", " ")
    monkeypatch.setenv("HARNESS_SESSION", "")
    code, _, err = launch(repo)
    assert code == 2 and err.startswith("target_env: ")
    assert repo.calls == []


def test_missing_target_stops_before_docker(repo):
    code, _, err = launch(repo)
    assert code == 2 and "не задан target_env" in err
    assert repo.argvs("docker") == []


def test_run_image_with_setup_and_quoted_arguments(repo, monkeypatch):
    monkeypatch.setenv("HARNESS_SESSION", "priority-session")
    configure(
        image="python:3.12",
        workdir="/custom",
        setup=["prepare a", "prepare b"],
        test_command=["pytest", "a b;!"],
        env={"CI": "1 2"},
    )
    assert launch(repo) == (0, "", "")
    assert repo.argvs("docker") == [
        [
            "docker",
            "run",
            "--rm",
            "--label",
            "harness-session=priority-session",
            "--entrypoint",
            "bash",
            "-v",
            f"{repo.root}:/custom",
            "-w",
            "/custom",
            "-e",
            "GIT_CONFIG_COUNT=1",
            "-e",
            "GIT_CONFIG_KEY_0=safe.directory",
            "-e",
            "GIT_CONFIG_VALUE_0=*",
            "-e",
            "CI=1 2",
            "python:3.12",
            "-euo",
            "pipefail",
            "-c",
            "prepare a\nprepare b\npytest 'a b;!'",
        ]
    ]


def test_linked_worktree_mounts_gitfile_without_env_override(repo, tmp_path):
    common = tmp_path / "main-repo" / ".git"
    repo.common = common
    repo.git_dir = common / "worktrees" / "wt-1"
    captured = []

    def capture(argv, cwd, stdin):
        if argv[0] == "docker":
            mount = next(a for a in argv if a.endswith(":/work/.git:ro"))
            captured.append(mount.removesuffix(":/work/.git:ro"))
            with open(captured[-1], encoding="utf-8") as fh:
                captured.append(fh.read())
        return repo(argv, cwd, stdin)

    configure(image="python:3.12")
    assert run_main(target_env.main, ["--cwd", str(repo.root)], capture) == (0, "", "")
    [run] = repo.argvs("docker")
    assert f"{common}:/tmp/harness-git-common:ro" in run
    assert captured[1] == "gitdir: /tmp/harness-git-common/worktrees/wt-1\n"
    assert not any(a.startswith(("GIT_DIR=", "GIT_COMMON_DIR=", "GIT_WORK_TREE=")) for a in run)


def test_build_then_run(repo):
    configure(dockerfile="ci/Dockerfile")
    assert launch(repo)[0] == 0
    build, run = repo.argvs("docker")
    assert build == [
        "docker",
        "build",
        "--label",
        "harness-session=session-1",
        "-f",
        "ci/Dockerfile",
        "-t",
        "harness-target-selected:abcdef0",
        str(repo.root),
    ]
    assert run[1] == "run" and run[-5] == "harness-target-selected:abcdef0"


def test_explicit_project_override_and_no_setup(repo):
    repo.remote = ""
    configure(image="alpine:3", shell="sh", setup=["exit 9"])
    assert launch(repo, "--project", "selected", "--no-setup", "--", "printf", "%s", "a'b") == (0, "", "")
    [run] = repo.argvs("docker")
    assert run[5:7] == ["--entrypoint", "sh"]
    assert run[-4:] == ["-euo", "pipefail", "-c", "printf %s 'a'\"'\"'b'"]
    assert [argv for argv in repo.argvs("git") if argv[1] == "config"] == []


@pytest.mark.parametrize(
    ("stdout", "stderr"),
    [
        (b"==== 10 passed, 1 skipped in 0.15s ====\n", b""),
        (b"s [100%]\n", b""),
        (b"..s. [ 50%]\n", b""),
        (b"s [1/1]\n", b""),
        (b"..s. [ 3/10]\n", b""),
        (b".s\n", b""),
        (b"s\n", b""),
        (b"tests/a.py::test_x SKIPPED [100%]\n", b""),
        (b"tests/a.py::test_x SKIPPED\r\n", b""),
        (b"1..2\nok 1 example # skip feature missing\n", b""),
        (b"# tests 2\n# skipped 1\n", b""),
        (b"Tests: skipped 1\n", b""),
        (b"\x1b[33m2\x1b[39m skipped (2)\n", b""),
        (b"", b"    --- SKIP: TestSubtest (0.00s)\n"),
        (b"", b"OK (skipped=1)\n"),
        (b"1..0 # SKIP disabled\n", b""),
    ],
)
def test_skipped_fails_even_if_docker_passes(repo, stdout, stderr):
    configure(image="python:3.12")
    repo.result = (0, stdout, stderr)
    code, out, err = launch(repo)
    assert (code, out) == (1, stdout.decode())
    assert "target_env: " in err and "skipped" in err


def test_zero_skipped_passes(repo):
    configure(image="python:3.12")
    output = b".... [100%]\n# skipped 0\n# skip 0\n0 skipped\nOK (skipped=0)\n"
    repo.result = (0, output, b"")
    assert launch(repo) == (0, output.decode(), "")


@pytest.mark.parametrize("source", [{"image": "python:3.12"}, {"dockerfile": "Dockerfile"}])
def test_docker_error_exit_1(repo, source):
    configure(**source)
    repo.result = (125, b"", b"failure\n")
    code, _, err = launch(repo)
    assert code == 1 and "failure\n" in err and "125" in err
    assert len(repo.argvs("docker")) == 1


@pytest.mark.parametrize("error", [FileNotFoundError("docker"), subprocess.TimeoutExpired(["docker"], 1)])
def test_docker_missing_or_timeout_exit_2(repo, error):
    def fail_docker(argv, cwd, stdin):
        if argv[0] == "docker":
            raise error
        return repo(argv, cwd, stdin)

    configure(image="python:3.12")
    result = run_main(target_env.main, ["--cwd", str(repo.root), "--timeout", "1"], fail_docker)
    assert result[0] == 2 and result[2].startswith("target_env: ")
