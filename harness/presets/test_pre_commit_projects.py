"""ProjectPresets: загрузка, выбор и слияние пресетов, запуск проверок через main."""

import importlib
import importlib.util
import json
import subprocess
from pathlib import Path
from typing import Any

import pre_commit_checks
import pytest
from presets_testkit import FakeRepo, json_tool, run_main

HERE = Path(__file__).parent
BAD_PY = "def f(a, b, c, d, e, g):\n    return a\n"
PULT = "plugins/harness-local/plugins/harness-pult"


def load(name):
    assert importlib.util.find_spec(name) is not None, f"нет модуля {name}"
    return importlib.import_module(name)


@pytest.fixture
def projects():
    return load("pre_commit_projects")


@pytest.fixture
def main():
    return load("pre_commit").main


def test_interface_present():
    assert callable(load("pre_commit_projects").load_project)


@pytest.mark.parametrize("path", sorted((HERE / "projects").glob("*.json")), ids=lambda path: path.stem)
def test_project_preset_loads(projects, path):
    preset = projects.load_project(name=path.stem, folder=path.parent)
    assert preset.name == path.stem
    assert preset.limits and preset.code_extensions and preset.test_patterns


@pytest.mark.parametrize(
    ("remote", "folder", "expected"),
    [
        ("ssh://git.example.invalid/my-user/ai-harness.git", "x", "harness"),
        ("https://GIT.EXAMPLE.INVALID/MY-USER/AI-HARNESS/", "x", "harness"),
        ("", "AI-Harness", "harness"),
        ("https://github.com/my-user/ai-harness.git", "zzz", "harness"),
        ("https://example.com/other.git", "unknown", "default"),
    ],
)
def test_project_match(projects, remote, folder, expected):
    assert projects.load_project(projects.RepoInfo(remote, folder)).name == expected


def test_first_match_by_name_wins(projects, tmp_path):
    (tmp_path / "default.json").write_text('{"lint": null}', encoding="utf-8")
    (tmp_path / "b.json").write_text('{"match": {"dirs": ["x"]}}', encoding="utf-8")
    (tmp_path / "a.json").write_text('{"match": {"dirs": ["x"]}}', encoding="utf-8")
    assert projects.load_project(projects.RepoInfo("", "x"), folder=tmp_path).name == "a"


def test_merge_harness(projects):
    preset = projects.load_project(projects.RepoInfo("", "ai-harness"))
    assert dict(preset.limits) == {"code_lines": 400, "test_lines": 600, "function_lines": 150}
    assert preset.exclude[0] == "**/node_modules/**" and "harness/staging/**" in preset.exclude
    assert len(preset.exclude) == len(set(preset.exclude))
    assert [lint.paths for lint in preset.lints] == [("**/*.py", "**/*.pyi"), (f"{PULT}/**",)]
    assert ".py" in preset.code_extensions


def test_merge_replaces_lists_and_default_has_no_lint(projects, tmp_path):
    (tmp_path / "default.json").write_text('{"test_patterns": ["old/**"]}', encoding="utf-8")
    (tmp_path / "my-app.json").write_text('{"test_patterns": ["tests/**"]}', encoding="utf-8")
    app = projects.load_project(name="my-app", folder=tmp_path)
    default = projects.load_project(name="default", folder=tmp_path)
    assert app.test_patterns == ("tests/**",)
    assert (default.name, default.lints) == ("default", ())


@pytest.mark.parametrize(
    ("files", "field"),
    [
        ({"default.json": "{bad"}, "default.json"),
        ({"default.json": '{"limits": []}'}, "limits"),
        ({"default.json": '{"lint": {"command": ["x"], "stdin_command": ["x"]}}'}, "lint"),
        ({"default.json": '{"exclude": [1]}'}, "exclude"),
        ({"default.json": '{"formatters": [{"stdin_command": ["fmt"]}]}'}, "formatters"),
        ({"default.json": '{"typecheck": [{"command": ["tsc"], "format": "mypy"}]}'}, "typecheck"),
        ({"default.json": '{"typecheck": {"command": ["tsc"]}}'}, "typecheck"),
        ({"default.json": "{}", "p.json": '{"match": {"dirs": ["x"]}, "lint": 5}'}, "p.json"),
        ({}, "default.json"),
    ],
)
def test_invalid_config_raises_with_name(projects, tmp_path, files, field):
    [(tmp_path / name).write_text(text, encoding="utf-8") for name, text in files.items()]
    with pytest.raises(ValueError, match=field.replace(".", r"\.")):
        projects.load_project(projects.RepoInfo("secret-remote", "x"), folder=tmp_path)


def test_target_env_defaults(projects, tmp_path):
    config = {"target_env": {"image": "python:3.12", "test_command": ["pytest", "tests/unit"]}}
    (tmp_path / "default.json").write_text(json.dumps(config), encoding="utf-8")
    target = projects.load_project(projects.RepoInfo("", "repo"), folder=tmp_path).target_env
    assert target == projects.TargetEnvSpec("python:3.12", "", "/work", (), ("pytest", "tests/unit"), {}, "bash")


@pytest.mark.parametrize(
    ("project_value", "mode"),
    [
        ({}, "inherit"),
        ({"target_env": None}, "disable"),
        ({"target_env": {"dockerfile": "ci/Dockerfile", "test_command": ["make"]}}, "replace"),
    ],
)
def test_target_env_merge(projects, tmp_path, project_value, mode):
    default = {
        "target_env": {"image": "node:24", "test_command": ["node", "--test"], "setup": ["npm ci"], "env": {"CI": "1"}}
    }
    project = {"match": {"dirs": ["repo"]}, **project_value}
    (tmp_path / "default.json").write_text(json.dumps(default), encoding="utf-8")
    (tmp_path / "selected.json").write_text(json.dumps(project), encoding="utf-8")
    target = projects.load_project(projects.RepoInfo("", "repo"), folder=tmp_path).target_env
    spec = projects.TargetEnvSpec
    expected = {
        "inherit": spec("node:24", "", "/work", ("npm ci",), ("node", "--test"), {"CI": "1"}, "bash"),
        "disable": None,
        "replace": spec("", "ci/Dockerfile", "/work", (), ("make",), {}, "bash"),
    }
    assert target == expected[mode]


@pytest.mark.parametrize(
    ("target", "field"),
    [
        ([], "target_env"),
        ({"image": "x", "unknown": "secret-value"}, "target_env"),
        ({}, "target_env"),
        ({"image": "x", "dockerfile": "Dockerfile"}, "target_env"),
        ({"image": " "}, "target_env.image"),
        ({"image": 1}, "target_env.image"),
        ({"dockerfile": "/secret-value"}, "target_env.dockerfile"),
        ({"dockerfile": "a/../secret-value"}, "target_env.dockerfile"),
        ({"dockerfile": "C:/secret-value"}, "target_env.dockerfile"),
        ({"dockerfile": "a\\secret-value"}, "target_env.dockerfile"),
        ({"image": "x", "workdir": ""}, "target_env.workdir"),
        ({"image": "x", "setup": "secret-value"}, "target_env.setup"),
        ({"image": "x", "setup": [" "]}, "target_env.setup"),
        ({"image": "x"}, "target_env.test_command"),
        ({"image": "x", "test_command": []}, "target_env.test_command"),
        ({"image": "x", "test_command": [""]}, "target_env.test_command"),
        ({"image": "x", "test_command": ["x"], "env": {"secret-value": {}}}, "target_env.env"),
        ({"image": "x", "test_command": ["x"], "shell": "secret-value"}, "target_env.shell"),
    ],
)
def test_invalid_target_env_hides_values(projects, tmp_path, target, field):
    (tmp_path / "default.json").write_text(json.dumps({"target_env": target}), encoding="utf-8")
    with pytest.raises(projects.ConfigError) as error:
        projects.load_project(projects.RepoInfo("", "repo"), folder=tmp_path)
    assert ("default.json" in str(error.value), field in str(error.value), "secret-value" in str(error.value)) == (
        True,
        True,
        False,
    )


@pytest.mark.parametrize(
    ("pattern", "path", "expected"),
    [
        ("**/*.py", "a.py", True),
        ("**/*.py", "x/y/a.py", True),
        ("*.py", "x/a.py", False),
        ("a/?.py", "a/b.py", True),
        ("a/?.py", "a/bc.py", False),
        ("**/*.PY", "a.py", False),
        (f"{PULT}/**", f"{PULT}/src/a.ts", True),
        ("tests/**", "src/tests/a.py", False),
    ],
)
def test_path_matches(projects, pattern, path, expected):
    assert projects.path_matches(pattern, path) is expected


@pytest.mark.parametrize(
    ("cwd", "paths", "rel", "expected"),
    [
        (".", (), "a/b.py", True),
        ("web", (), "web/a.ts", True),
        ("web", (), "api/a.ts", False),
        (".", ("**/*.py",), "a.ts", False),
        ("./web/", ("src/**",), "web/src/a.ts", False),
    ],
)
def test_covers(projects, cwd, paths, rel, expected):
    lint = projects.LintSpec(("x", "{files}"), ("x", "--stdin-filename", "{file}"), cwd, "harness-json", "", paths)
    assert projects.covers(lint, rel) is expected


def staged(tmp_path, folder, files, tools):
    repo = FakeRepo(tmp_path / folder)
    repo.root.mkdir()
    [repo.stage(path, source) for path, source in files.items()]
    repo.tools.update(tools)
    return repo


def checked(main, repo) -> tuple[int, Any, str]:
    code, out, err = run_main(main, ["check", "--cwd", str(repo.root)], repo)
    return code, (json.loads(out) if out else None), err


def echo_finding(argv, cwd, stdin):
    if argv[1:4] == ["-m", "ruff", "format"]:
        return 0, stdin
    return 1, json.dumps([{"path": argv[-1], "line": 0, "rule": "params", "message": "m\nmore"}]).encode()


def test_harness_python_lint_per_file_on_staged_bytes(main, tmp_path):
    repo = staged(tmp_path, "ai-harness", {"b.py": "X = 1\n", "a.py": BAD_PY}, {"python": echo_finding})
    code, result, _ = checked(main, repo)
    assert (code, result["checked"]) == (1, 2)
    assert result["violations"][0] == {"path": "a.py", "line": 1, "rule": "params", "message": "m"}
    assert repo.argvs("python")[1] == [
        "python",
        "-X",
        "utf8",
        "-B",
        "harness/presets/python/code_check.py",
        "--config",
        "harness/code_check.json",
        "--stdin-filename",
        "a.py",
    ]
    assert [stdin for argv, _, stdin in repo.calls if argv[:3] == ["python", "-X", "utf8"]] == [
        b"X = 1\n",
        BAD_PY.encode(),
    ]


def test_project_oxlint_batch_one_call(main, tmp_path):
    files = {f"{PULT}/a.js": "const a = 1;\n", f"{PULT}/b.jsx": "const b = 2;\n"}
    repo = staged(tmp_path, "ai-harness", files, {"node": json_tool([])})
    assert checked(main, repo)[:2] == (0, {"checked": 2, "violations": []})
    [(argv, _, stdin)] = [c for c in repo.calls if c[0][0] == "node"]
    assert argv[2:4] == ["--cwd", str(repo.root)]
    assert argv[4] == "--layout"
    assert [(item["dir"], item["preset"]) for item in json.loads(argv[5])] == [(PULT, "base")]
    assert [f["path"] for f in json.loads(stdin or b"")["files"]] == sorted(files)


@pytest.fixture
def adapters(tmp_path, monkeypatch, dependencies):
    home = tmp_path / "home"
    paths = {
        "local": tmp_path / "local" / "check.mjs",
        "installed": home / ".harness" / "presets" / "ts" / "check.mjs",
    }
    for adapter in paths.values():
        adapter.parent.mkdir(parents=True)
        adapter.touch()
    for name in dependencies:
        (paths[name].parent / "node_modules").mkdir()
    monkeypatch.setattr(Path, "home", lambda: home)
    monkeypatch.setattr(pre_commit_checks, "ADAPTER", paths["local"])
    return paths


@pytest.mark.parametrize("path", [f"{PULT}/a.js", "web/a.ts"], ids=["project-oxlint", "uncovered-ts"])
@pytest.mark.parametrize(
    ("dependencies", "expected"),
    [(("installed",), "installed"), (("local", "installed"), "local"), ((), "local")],
    ids=["installed", "both", "neither"],
)
def test_ts_adapter_selection(main, tmp_path, adapters, path, expected):
    repo = staged(tmp_path, "ai-harness", {path: "const a = 1;\n"}, {"node": json_tool([])})
    assert checked(main, repo)[:2] == (0, {"checked": 1, "violations": []})
    [argv] = repo.argvs("node")
    assert argv[1] == str(adapters[expected].resolve())


def _link_dir(link: Path, target: Path) -> None:
    try:
        link.symlink_to(target, target_is_directory=True)
    except OSError:
        subprocess.run(["cmd", "/c", "mklink", "/J", str(link), str(target)], check=True, capture_output=True)


def test_ts_adapter_fallback_resolves_harness_link(main, tmp_path, monkeypatch):
    real_harness = tmp_path / "checkout" / "harness"
    real_adapter = real_harness / "presets" / "ts" / "check.mjs"
    real_adapter.parent.mkdir(parents=True)
    real_adapter.touch()
    (real_adapter.parent / "node_modules").mkdir()
    home = tmp_path / "home"
    home.mkdir()
    _link_dir(home / ".harness", real_harness)
    local = tmp_path / "worktree" / "check.mjs"
    local.parent.mkdir(parents=True)
    local.touch()
    monkeypatch.setattr(Path, "home", lambda: home)
    monkeypatch.setattr(pre_commit_checks, "ADAPTER", local)
    repo = staged(tmp_path, "any", {"a.ts": "const a = 1;\n"}, {"node": json_tool([])})
    assert checked(main, repo)[:2] == (0, {"checked": 1, "violations": []})
    [argv] = repo.argvs("node")
    assert argv[1] == str(real_adapter.resolve())


def test_project_oxlint_and_fallback_are_separate(main, tmp_path):
    finding = [{"path": f"{PULT}/a.js", "line": 2, "rule": "harness/max-params", "message": "m"}]
    repo = staged(tmp_path, "ai-harness", {f"{PULT}/a.js": "x\n", "README.md": "x"}, {"node": json_tool(finding)})
    code, result, _ = checked(main, repo)
    assert (code, result["violations"]) == (1, finding)
    assert len(repo.argvs("node")) == 1 and "--layout" in repo.argvs("node")[0]


def test_project_lint_without_paths_covers_all_files(main, tmp_path, monkeypatch):
    folder = tmp_path / "presets"
    folder.mkdir()
    (folder / "default.json").write_text((HERE / "projects/default.json").read_text(encoding="utf-8"), encoding="utf-8")
    preset = json.loads((HERE / "projects/harness.json").read_text(encoding="utf-8"))
    preset["match"] = {"dirs": ["my-app"]}
    preset["lint"] = [{k: v for k, v in preset["lint"][0].items() if k != "paths"}]
    preset.pop("formatters")
    preset.pop("typecheck")
    (folder / "my-app.json").write_text(json.dumps(preset), encoding="utf-8")
    monkeypatch.setattr(load("pre_commit_projects"), "PROJECTS", folder)
    repo = staged(
        tmp_path,
        "my-app",
        {"src/a.py": BAD_PY, "tools/a.ts": "x\n"},
        {"python": json_tool([]), "node": json_tool([])},
    )
    assert checked(main, repo)[:2] == (0, {"checked": 2, "violations": []})
    assert [a[-1] for a in repo.argvs("python") if "--stdin-filename" in a] == ["src/a.py", "tools/a.ts"]
    assert repo.argvs("node") == []


def test_uncovered_files_get_fallback(main, tmp_path):
    repo = staged(tmp_path, "ai-harness", {"web/a.ts": "x\n"}, {"node": json_tool([])})
    assert checked(main, repo)[:2] == (0, {"checked": 1, "violations": []})
    assert "--layout" not in repo.argvs("node")[0]


def python_lint_only(argv, cwd, stdin):
    if "ruff" in argv:
        return 0, stdin
    return json_tool([])(argv, cwd, stdin)


def test_python_project_uses_its_stdin_command(main, tmp_path):
    tools = {"python": python_lint_only, "pyright": lambda *_: (0, b'{"generalDiagnostics": []}')}
    repo = staged(tmp_path, "ai-harness", {"a.py": "X = 1\n"}, tools)
    assert checked(main, repo)[0] == 0
    assert repo.argvs("python")[0][-2:] == ["--stdin-filename", "a.py"]


def test_excluded_files_not_read(main, tmp_path):
    repo = staged(
        tmp_path, "ai-harness", {"harness/ui/fixtures/generated.ts": "x", "harness/staging/scratch.py": "x"}, {}
    )
    assert checked(main, repo)[:2] == (0, {"checked": 0, "violations": []})
    assert [a for a in repo.argvs("git") if a[1] == "cat-file"] == []


@pytest.mark.parametrize(
    "tool",
    [
        json_tool([], code=2),
        json_tool([], code=3),
        lambda argv, cwd, stdin: (0, b"{"),
        json_tool([{"path": "../evil.py", "line": 1, "rule": "r", "message": "m"}]),
        json_tool([{"path": "other.py", "line": 1, "rule": "r", "message": "m"}]),
    ],
)
def test_project_lint_failure_exit_2(main, tmp_path, tool):
    repo = staged(tmp_path, "ai-harness", {"a.py": "X = 1\n"}, {"python": tool})
    code, result, err = checked(main, repo)
    assert (code, result) == (2, None)
    assert err.startswith("presets: ")


def test_missing_project_linter_not_masked(main, tmp_path):
    repo = staged(tmp_path, "ai-harness", {"a.py": BAD_PY}, {})
    assert checked(main, repo)[:2] == (2, None)


@pytest.mark.parametrize(
    "lint",
    [
        {"format": "oxlint-json"},
        {"format": "oxlint-json", "layout": []},
        {"format": "oxlint-json", "layout": [{"dir": "apps", "preset": "eslint"}]},
        {"format": "oxlint-json", "layout": [{"dir": "", "preset": "base"}]},
        {"format": "oxlint-json", "layout": [{"dir": "apps", "preset": "base", "extra": 1}]},
        {"format": "oxlint-json", "layout": [{"dir": "apps", "preset": "base", "ignores": "x"}]},
    ],
)
def test_bad_oxlint_layout_exit_2(main, tmp_path, monkeypatch, lint):
    folder = tmp_path / "projects"
    folder.mkdir()
    (folder / "default.json").write_text(json.dumps({"code_extensions": [".ts"], "lint": lint}), encoding="utf-8")
    monkeypatch.setattr(load("pre_commit_projects"), "PROJECTS", folder)
    repo = staged(tmp_path, "any", {"a.ts": "x"}, {"node": json_tool([])})
    assert checked(main, repo)[:2] == (2, None)
    assert repo.argvs("node") == []


def test_lint_cwd_outside_root_exit_2(main, tmp_path, monkeypatch):
    folder = tmp_path / "projects"
    folder.mkdir()
    (folder / "default.json").write_text(
        json.dumps(
            {
                "code_extensions": [".py"],
                "lint": {
                    "command": ["{python}", "l.py", "{files}"],
                    "cwd": "..",
                    "stdin_command": ["{python}", "l.py", "--stdin-filename", "{file}"],
                    "format": "harness-json",
                },
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setattr(load("pre_commit_projects"), "PROJECTS", folder)
    repo = staged(tmp_path, "any", {"a.py": "X = 1\n"}, {"python": json_tool([])})
    assert checked(main, repo)[:2] == (2, None)
