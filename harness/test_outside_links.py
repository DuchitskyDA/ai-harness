import json
import os
import subprocess

import outside_links
import pytest


def link_dir(link, target):
    try:
        os.symlink(target, link, target_is_directory=True)
    except OSError:
        if os.name != "nt":
            raise
        subprocess.run(["cmd", "/c", "mklink", "/J", str(link), str(target)], check=True, capture_output=True)


@pytest.fixture
def tree(tmp_path):
    outside = tmp_path / "рабочий checkout" / "node_modules"
    (outside / "eslint").mkdir(parents=True)
    (outside / "eslint" / "package.json").write_text("{}", encoding="utf-8")
    copy = tmp_path / "копия"
    (copy / "src").mkdir(parents=True)
    (copy / "packages" / "api").mkdir(parents=True)
    link_dir(copy / "node_modules", outside)
    link_dir(copy / "packages" / "api" / "src-link", copy / "src")
    link_dir(copy / "packages" / "api" / "deps", copy / "node_modules")  # цепочка: виновата только первая ссылка
    return copy, outside


def run(capsys, *argv):
    code = outside_links.main(list(argv))
    return code, [json.loads(line) for line in capsys.readouterr().out.splitlines()]


def test_reports_only_links_leading_outside(tree, capsys):
    copy, outside = tree
    code, rows = run(capsys, "--cwd", str(copy))
    assert code == 1
    assert [(row["path"], row["target"], row["removed"]) for row in rows] == [
        (str(copy / "node_modules"), str(outside.resolve()), False)
    ]
    assert (copy / "node_modules").exists()


def test_remove_drops_link_and_keeps_target(tree, capsys):
    copy, outside = tree
    code, rows = run(capsys, "--cwd", str(copy), "--remove")
    assert (code, len(rows), rows[0]["removed"]) == (1, 1, True)
    assert not os.path.lexists(copy / "node_modules")
    assert (outside / "eslint" / "package.json").is_file()
    assert run(capsys, "--cwd", str(copy)) == (0, [])


def test_missing_dir_is_usage_error(tmp_path):
    with pytest.raises(SystemExit) as exit_info:
        outside_links.main(["--cwd", str(tmp_path / "нет")])
    assert exit_info.value.code == 2


def test_root_given_through_alias_keeps_inner_links(tree, tmp_path, capsys):
    copy, _outside = tree
    alias = tmp_path / "псевдоним"
    link_dir(alias, copy)
    code, rows = run(capsys, "--cwd", str(alias), "--remove")
    assert (code, [row["path"] for row in rows]) == (1, [str(alias / "node_modules")])
    assert (copy / "packages" / "api" / "src-link").exists()
    assert os.path.lexists(copy / "packages" / "api" / "deps")


@pytest.mark.skipif(os.name != "nt", reason="расширенный UNC-путь — только Windows")
def test_unc_target_is_outside(monkeypatch, tmp_path):
    monkeypatch.setattr(outside_links.os, "readlink", lambda path: r"\\?\UNC\server\share\deps")
    assert str(outside_links._direct_target(tmp_path / "deps")) == r"\\server\share\deps"


def test_since_snapshot_removes_only_new_links(tree, tmp_path, capsys):
    copy, _outside = tree
    snapshot = tmp_path / "до вызова.json"
    assert run(capsys, "--cwd", str(copy), "--save", str(snapshot)) == (0, [])
    new = tmp_path / "ещё checkout"
    new.mkdir()
    link_dir(copy / "src" / "deps", new)
    code, rows = run(capsys, "--cwd", str(copy), "--since", str(snapshot), "--remove")
    assert (code, [row["path"] for row in rows]) == (1, [str(copy / "src" / "deps")])
    assert os.path.lexists(copy / "node_modules")
    assert run(capsys, "--cwd", str(copy), "--since", str(snapshot)) == (0, [])
