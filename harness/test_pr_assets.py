"""pr_assets: загрузка со стражем размера и замена файла, проверка тела PR и MR. gh и glab подменены записью вызовов."""

from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path

import pytest

_spec = importlib.util.spec_from_file_location("harness_pr_assets", Path(__file__).resolve().parent / "pr_assets.py")
assert _spec is not None and _spec.loader is not None
pa = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = pa
_spec.loader.exec_module(pa)

SECTIONS = "**Было:** x\n**Стало:** y\n**Почему:** z\n**Проверка:** w\n**Ревью:** v\n"
ASSET = f"https://github.com/{pa.REPO}/blob/{pa.BRANCH}"
PR_URL = "https://github.com/my-user/my-app/pull/15"
PR_FILES = "repos/my-user/my-app/pulls/15/files"
MR_HOST = "git.example.invalid"
MR_URL = f"https://{MR_HOST}/group/team/my-app/-/merge_requests/9"
MR_ENDPOINT = "projects/group%2Fteam%2Fmy-app/merge_requests/9"


class FakeGh:
    def __init__(self, replies: dict[str, str] | None = None, missing: set[str] | None = None, size: int = 10):
        self.replies = replies or {}
        self.missing = missing or set()
        self.size = size
        self.calls: list[tuple[tuple[str, ...], dict | None]] = []

    def __call__(self, *args: str, body: dict | None = None) -> str:
        self.calls.append((args, body))
        endpoint = next(a for a in args if a.startswith("repos/"))
        if endpoint in self.missing:
            raise pa.GhError("HTTP 404: Not Found")
        if endpoint == f"repos/{pa.REPO}":
            return str(self.size)
        return self.replies.get(endpoint, json.dumps({"sha": "s1"}))


def no_glab(host, endpoint):
    raise AssertionError("glab не нужен")


def pr_reply(body: str) -> dict[str, str]:
    return {"repos/my-user/my-app/pulls/15": json.dumps({"body": body})}


def mr_reply(body: str, changes: dict, raw_changes: dict | None = None):
    replies = {MR_ENDPOINT: {"description": body}, f"{MR_ENDPOINT}/changes": changes}
    if raw_changes is not None:
        replies[f"{MR_ENDPOINT}/changes?access_raw_diffs=true"] = raw_changes

    def glab(host, endpoint):
        assert host == MR_HOST
        return json.dumps(replies[endpoint])

    return glab


def test_upload_prints_image_and_video_and_new_file_has_no_sha(tmp_path, capsys):
    shot, clip = tmp_path / "after.png", tmp_path / "flow.mp4"
    shot.write_bytes(b"png")
    clip.write_bytes(b"mp4")
    gh = FakeGh(missing={f"repos/{pa.REPO}/contents/my-app/7/{n}?ref={pa.BRANCH}" for n in ("after.png", "flow.mp4")})

    assert pa.main(["upload", "my-app", "7", str(shot), str(clip)], gh=gh) == 0

    out = capsys.readouterr().out.splitlines()
    assert out == [f"![after]({ASSET}/my-app/7/after.png?raw=true)", f"{ASSET}/my-app/7/flow.mp4?raw=true"]
    puts = [b for a, b in gh.calls if "PUT" in a]
    assert len(puts) == 2 and all(b is not None and "sha" not in b and b["branch"] == pa.BRANCH for b in puts)


def test_reupload_passes_existing_sha(tmp_path):
    shot = tmp_path / "before.png"
    shot.write_bytes(b"png")
    gh = FakeGh()

    assert pa.main(["upload", "harness", "3", str(shot)], gh=gh) == 0

    put = next(b for a, b in gh.calls if "PUT" in a)
    assert put is not None and put["sha"] == "s1"


def test_full_assets_repo_refuses_upload(tmp_path):
    shot = tmp_path / "before.png"
    shot.write_bytes(b"png")
    gh = FakeGh(size=pa.LIMIT_KB + 1)

    assert pa.main(["upload", "harness", "3", str(shot)], gh=gh) == 4
    assert not [a for a, _ in gh.calls if "PUT" in a]


def test_missing_file_exits_2(tmp_path):
    assert pa.main(["upload", "harness", "3", str(tmp_path / "nope.png")], gh=FakeGh()) == 2


def test_check_clean_pr(capsys):
    body = SECTIONS + f"| ![до]({ASSET}/my-app/15/before.png?raw=true) |"
    gh = FakeGh(pr_reply(body))
    assert pa.main(["check", "https://github.com/my-user/my-app/pull/15"], gh=gh, glab=no_glab) == 0
    assert "без нарушений" in capsys.readouterr().out


def test_check_reports_hand_links_missing_asset_and_sections(capsys):
    lost = f"{ASSET}/my-app/15/lost.png"
    body = (
        "**Было:** x\n"
        "![a](https://raw.githubusercontent.com/my-user/my-app/feat/docs/a.png)\n"
        '<img src="https://github.com/my-user/my-app/blob/3fddded/docs/b.png?raw=true">\n'
        f"![c]({lost}?raw=true)\n"
    )
    gh = FakeGh(pr_reply(body), missing={f"repos/{pa.REPO}/contents/my-app/15/lost.png?ref={pa.BRANCH}"})

    assert pa.main(["check", "https://github.com/my-user/my-app/pull/15"], gh=gh, glab=no_glab) == 1

    out = capsys.readouterr().out
    assert "raw.githubusercontent" in out and "3fddded" in out and "lost.png" in out
    assert all(f"«{s}»" in out for s in ("Стало", "Почему", "Проверка", "Ревью")) and "«Было»" not in out


def test_check_gitlab_mr_wants_uploads(capsys):
    body = SECTIONS + "![ok](/uploads/abc/a.png)\n![bad](https://example.com/b.png)"
    assert pa.main(["check", MR_URL], gh=FakeGh(), glab=mr_reply(body, {"changes": []})) == 1
    out = capsys.readouterr().out
    assert "example.com/b.png" in out and "/uploads/abc" not in out


def test_check_github_reads_all_pages_of_changed_files():
    pages = [[{"filename": "src/server.py"}], [{"filename": "src/view.tsx"}]]
    gh = FakeGh({**pr_reply(SECTIONS), PR_FILES: json.dumps(pages)})
    assert pa.check(PR_URL, gh, no_glab) == ["нет снимков"]
    assert ((PR_FILES, "--paginate", "--slurp"), None) in gh.calls


@pytest.mark.parametrize(
    ("pages", "expected"),
    [
        ([[{"filename": "src/view.txt", "previous_filename": "src/view.JSX", "status": "renamed"}]], ["нет снимков"]),
        ([[{"filename": "src/server.py"}, {"filename": "docs/sample.html.md"}]], []),
    ],
)
def test_check_github_requires_image_for_view_files(pages, expected):
    gh = FakeGh({**pr_reply(SECTIONS), PR_FILES: json.dumps(pages)})
    assert pa.check(PR_URL, gh, no_glab) == expected


@pytest.mark.parametrize(
    ("changes", "raw_changes", "expected"),
    [
        ({"changes": [{"old_path": "src/style.scss", "new_path": "src/style.scss"}]}, None, ["нет снимков"]),
        ({"changes": [{"old_path": "src/server.py", "new_path": "src/server.py"}]}, None, []),
        ({"overflow": True, "changes": []}, {"changes": [{"new_path": "view.svelte"}]}, ["нет снимков"]),
        ({"changes": [{"old_path": "src/old.astro", "new_path": "src/old.txt"}]}, None, ["нет снимков"]),
        ({"changes": "не список"}, None, []),
    ],
)
def test_check_gitlab_requires_image_for_view_files(changes, raw_changes, expected):
    assert pa.check(MR_URL, FakeGh(), mr_reply(SECTIONS, changes, raw_changes)) == expected


@pytest.mark.parametrize("url", [PR_URL, MR_URL])
def test_check_view_diff_without_image_prints_violation(url, capsys):
    gh = FakeGh({**pr_reply(SECTIONS), PR_FILES: '[[{"filename":"src/styles.css"}]]'})
    glab = mr_reply(SECTIONS, {"changes": [{"new_path": "page.html"}]})
    assert pa.main(["check", url], gh=gh, glab=glab) == 1
    assert capsys.readouterr().out == "нет снимков\n"


def test_check_ignores_test_only_tsx_files():
    changes = {"changes": [{"new_path": "apps/web/src/pages/slangs/ui/slang-page.test.tsx"}]}
    assert pa.check(MR_URL, FakeGh(), mr_reply(SECTIONS, changes)) == []


def test_check_requires_before_after_pair_and_rejects_duplicate_images():
    one = SECTIONS + "![after](/uploads/abc/after.png)\n"
    dup = (
        SECTIONS + "| До | После |\n|---|---|\n| ![before](/uploads/abc/same.png) | ![after](/uploads/abc/same.png) |\n"
    )
    changes = {"changes": [{"new_path": "apps/web/src/pages/slangs/ui/slang-page.tsx"}]}
    assert pa.check(MR_URL, FakeGh(), mr_reply(one, changes)) == [
        "нет таблицы «До | После» со снимками (для нового экрана укажи «новый экран» в колонке «До»)"
    ]
    assert pa.check(MR_URL, FakeGh(), mr_reply(dup, changes)) == [
        "повторяющийся снимок в теле PR/MR: /uploads/abc/same.png"
    ]


def test_check_requires_shots_for_pages_testing_and_accepts_pair_for_single_page_with_widgets():
    stories = {"changes": [{"new_path": "apps/web/src/pages/stories/story-page.tsx"}]}
    testing = {"changes": [{"new_path": "apps/web/src/pages/testing/index.tsx"}]}
    assert pa.check(MR_URL, FakeGh(), mr_reply(SECTIONS, stories)) == ["нет снимков"]
    assert pa.check(MR_URL, FakeGh(), mr_reply(SECTIONS, testing)) == ["нет снимков"]

    body = SECTIONS + "| До | После |\n|---|---|\n| ![before](/uploads/abc/b1.png) | ![after](/uploads/abc/a1.png) |\n"
    single_page = {
        "changes": [
            {"new_path": "apps/web/src/pages/request-edit/ui/draft-item-row.tsx"},
            {"new_path": "apps/web/src/widgets/request-items-table/ui/chip.tsx"},
            {"new_path": "apps/web/src/shared/ui/badge.tsx"},
        ]
    }
    assert pa.check(MR_URL, FakeGh(), mr_reply(body, single_page)) == []

    two_pages = {
        "changes": [
            {"new_path": "apps/web/src/pages/request-edit/ui/draft-item-row.tsx"},
            {"new_path": "apps/web/src/pages/slangs/ui/slang-page.tsx"},
        ]
    }
    found = pa.check(MR_URL, FakeGh(), mr_reply(body, two_pages))
    assert len(found) == 1 and "request-edit" in found[0] and "slangs" in found[0]


def test_check_skips_shots_for_ticket_pr_into_epic_and_handles_rename_and_testing_helper():
    helper = {"changes": [{"new_path": "apps/web/src/entities/foo/testing/helper.tsx"}]}
    assert pa.check(MR_URL, FakeGh(), mr_reply(SECTIONS, helper)) == []

    renamed = {
        "changes": [{"old_path": "apps/web/src/pages/old/view.tsx", "new_path": "apps/web/src/pages/new/view.tsx"}]
    }
    body = SECTIONS + "| До | После |\n|---|---|\n| ![before](/uploads/abc/b1.png) | ![after](/uploads/abc/a1.png) |\n"
    assert pa.check(MR_URL, FakeGh(), mr_reply(body, renamed)) == []

    def epic_glab(host, endpoint):
        assert host == MR_HOST
        if endpoint == MR_ENDPOINT:
            return json.dumps({"description": SECTIONS, "target_branch": "feature/remarks-2111-3"})
        return json.dumps({"changes": [{"new_path": "apps/web/src/pages/slangs/ui/slang-page.tsx"}]})

    assert pa.check(MR_URL, FakeGh(), epic_glab) == []


def test_check_rejects_after_only_table_without_before_column():
    body = (
        SECTIONS
        + "| Экран | Результат |\n|---|---|\n"
        + "| Закупки 1 | ![a1](/uploads/abc/a1.png) |\n"
        + "| Закупки 2 | ![a2](/uploads/abc/a2.png) |\n"
        + "| Закупки 3 | ![a3](/uploads/abc/a3.png) |\n"
        + "| Закупки 4 | ![a4](/uploads/abc/a4.png) |\n"
    )
    changes = {
        "changes": [
            {"new_path": "apps/web/src/pages/purchases/index.tsx"},
            {"new_path": "apps/web/src/pages/slangs/index.tsx"},
        ]
    }
    found = pa.check(MR_URL, FakeGh(), mr_reply(body, changes))
    assert found == ["нет таблицы «До | После» со снимками (для нового экрана укажи «новый экран» в колонке «До»)"]


def test_check_rejects_bare_images_without_before_after_table():
    body = SECTIONS + "![before](/uploads/abc/b1.png)\n![after](/uploads/abc/a1.png)\n"
    changes = {"changes": [{"new_path": "apps/web/src/pages/slangs/ui/slang-page.tsx"}]}
    found = pa.check(MR_URL, FakeGh(), mr_reply(body, changes))
    assert found == ["нет таблицы «До | После» со снимками (для нового экрана укажи «новый экран» в колонке «До»)"]


def test_check_rejects_incomplete_before_after_rows():
    changes = {"changes": [{"new_path": "apps/web/src/pages/slangs/ui/slang-page.tsx"}]}
    no_before = SECTIONS + "| Что смотреть | До | После |\n|---|---|---|\n| Диалог | — | ![a](/uploads/abc/a1.png) |\n"
    no_after = SECTIONS + "| До | После |\n|---|---|\n| ![b](/uploads/abc/b1.png) | — |\n"
    assert pa.check(MR_URL, FakeGh(), mr_reply(no_before, changes)) == [
        "в строке таблицы «До | После» нет снимка «До» (для нового экрана укажи «новый экран» в колонке «До»)"
    ]
    assert pa.check(MR_URL, FakeGh(), mr_reply(no_after, changes)) == [
        "в строке таблицы «До | После» нет снимка «После»"
    ]


def test_check_accepts_new_screen_marker_in_before_column():
    one_page = {"changes": [{"new_path": "apps/web/src/pages/new-view/index.tsx"}]}
    two_pages = {
        "changes": [
            {"new_path": "apps/web/src/pages/purchases/index.tsx"},
            {"new_path": "apps/web/src/pages/new-view/index.tsx"},
        ]
    }
    single_new = (
        SECTIONS
        + "| Экран | До | После |\n|---|---|---|\n| Настройки | новый экран | ![after](/uploads/abc/a1.png) |\n"
    )
    mixed = (
        SECTIONS
        + "| Что смотреть | До | После |\n|---|---|---|\n"
        + "| Закупки | ![b](/uploads/abc/b1.png) | ![a](/uploads/abc/a1.png) |\n"
        + "| Настройки | — (новая страница) | ![a2](/uploads/abc/a2.png) |\n"
    )
    en_new = SECTIONS + "| Before | After |\n|---|---|\n| New screen | ![a](/uploads/abc/a1.png) |\n"
    assert pa.check(MR_URL, FakeGh(), mr_reply(single_new, one_page)) == []
    assert pa.check(MR_URL, FakeGh(), mr_reply(mixed, two_pages)) == []
    assert pa.check(MR_URL, FakeGh(), mr_reply(en_new, one_page)) == []


def test_check_rejects_new_screen_marker_only_in_prose_without_before_shot():
    changes = {"changes": [{"new_path": "apps/web/src/pages/purchases/index.tsx"}]}
    body = (
        SECTIONS
        + "Добавлен новый экран настроек.\n\n"
        + "| Что смотреть | До | После |\n|---|---|---|\n"
        + "| Новый экран | — | ![a](/uploads/abc/a1.png) |\n"
    )
    found = pa.check(MR_URL, FakeGh(), mr_reply(body, changes))
    assert found == [
        "в строке таблицы «До | После» нет снимка «До» (для нового экрана укажи «новый экран» в колонке «До»)"
    ]


def test_check_accepts_equivalent_headers_extra_columns_escaped_pipes_and_crlf():
    two_pages = {
        "changes": [
            {"new_path": "apps/web/src/pages/purchases/index.tsx"},
            {"new_path": "apps/web/src/pages/slangs/index.tsx"},
        ]
    }
    body = (
        SECTIONS.replace("\n", "\r\n")
        + "| Что смотреть | **До** (develop) | **После** (PR) |\r\n"
        + "| :--- | :---: | ---: |\r\n"
        + r"| Фильтр A \| B | ![b1](/uploads/abc/b1.png) | ![a1](/uploads/abc/a1.png) |"
        + "\r\n\r\n"
        + "Было | Стало\r\n"
        + "--- | ---\r\n"
        + "![b2](/uploads/abc/b2.png) | ![a2](/uploads/abc/a2.png)\r\n"
    )
    assert pa.check(MR_URL, FakeGh(), mr_reply(body, two_pages)) == []


def test_check_ignores_code_block_table_and_text_only_before_after_table():
    changes = {"changes": [{"new_path": "apps/web/src/pages/slangs/ui/slang-page.tsx"}]}
    in_code = (
        SECTIONS
        + "```markdown\n| До | После |\n|---|---|\n| ![b](/uploads/abc/b1.png) | ![a](/uploads/abc/a1.png) |\n```\n"
        + "![a2](/uploads/abc/a2.png)\n"
    )
    text_only = (
        SECTIONS
        + "| Параметр | Было | Стало |\n|---|---|---|\n| Лимит | 10 | 20 |\n\n"
        + "![a1](/uploads/abc/a1.png)\n![a2](/uploads/abc/a2.png)\n"
    )
    assert pa.check(MR_URL, FakeGh(), mr_reply(in_code, changes)) == [
        "нет таблицы «До | После» со снимками (для нового экрана укажи «новый экран» в колонке «До»)"
    ]
    assert pa.check(MR_URL, FakeGh(), mr_reply(text_only, changes)) == [
        "в таблице «До | После» нет заполненных пар снимков"
    ]


def test_check_github_pr_requires_before_after_table_for_view_diff():
    pages = [[{"filename": "src/pages/settings/view.tsx"}]]
    bad_body = (
        SECTIONS
        + f"| Результат |\n|---|\n| ![a1]({ASSET}/my-app/15/a1.png?raw=true) |\n"
        + f"| ![a2]({ASSET}/my-app/15/a2.png?raw=true) |\n"
    )
    good_body = (
        SECTIONS
        + "| До | После |\n|---|---|\n"
        + f"| ![b1]({ASSET}/my-app/15/b1.png?raw=true) | ![a1]({ASSET}/my-app/15/a1.png?raw=true) |\n"
    )
    bad_gh = FakeGh({**pr_reply(bad_body), PR_FILES: json.dumps(pages)})
    good_gh = FakeGh({**pr_reply(good_body), PR_FILES: json.dumps(pages)})
    assert pa.check(PR_URL, bad_gh, no_glab) == [
        "нет таблицы «До | После» со снимками (для нового экрана укажи «новый экран» в колонке «До»)"
    ]
    assert pa.check(PR_URL, good_gh, no_glab) == []


def test_check_rejects_images_in_inline_code_html_comment_and_indented_code():
    changes = {"changes": [{"new_path": "apps/web/src/pages/slangs/ui/slang-page.tsx"}]}
    inline_code = (
        SECTIONS + "| До | После |\n|---|---|\n" + "| `![b](/uploads/abc/b1.png)` | `![a](/uploads/abc/a1.png)` |\n"
    )
    commented = (
        SECTIONS + "<!--\n| До | После |\n|---|---|\n| ![b](/uploads/abc/b1.png) | ![a](/uploads/abc/a1.png) |\n-->\n"
    )
    indented = (
        SECTIONS
        + "\n    | До | После |\n    |---|---|\n    | ![b](/uploads/abc/b1.png) | ![a](/uploads/abc/a1.png) |\n"
    )
    assert pa.check(MR_URL, FakeGh(), mr_reply(inline_code, changes)) == [
        "в таблице «До | После» нет заполненных пар снимков"
    ]
    assert pa.check(MR_URL, FakeGh(), mr_reply(commented, changes)) == [
        "нет таблицы «До | После» со снимками (для нового экрана укажи «новый экран» в колонке «До»)"
    ]
    assert pa.check(MR_URL, FakeGh(), mr_reply(indented, changes)) == [
        "нет таблицы «До | После» со снимками (для нового экрана укажи «новый экран» в колонке «До»)"
    ]


def test_check_rejects_misplaced_image_in_extra_column_and_negated_new_screen():
    changes = {"changes": [{"new_path": "apps/web/src/pages/slangs/ui/slang-page.tsx"}]}
    misplaced = (
        SECTIONS
        + "| До | После | Что смотреть |\n|---|---|---|\n"
        + "| ![b](/uploads/abc/b1.png) | ![a](/uploads/abc/a1.png) | Диалог |\n"
        + "| — | — | Доп. вид ![d](/uploads/abc/d1.png) |\n"
    )
    negated_ru = (
        SECTIONS
        + "| До | После |\n|---|---|\n"
        + "| Это не новый экран, снимок не сняли | ![a](/uploads/abc/a1.png) |\n"
    )
    negated_en = SECTIONS + "| Before | After |\n|---|---|\n" + "| Not a new screen | ![a](/uploads/abc/a1.png) |\n"
    assert pa.check(MR_URL, FakeGh(), mr_reply(misplaced, changes)) == [
        "в строке таблицы «До | После» снимок вне колонок «До» и «После»"
    ]
    assert pa.check(MR_URL, FakeGh(), mr_reply(negated_ru, changes)) == [
        "в строке таблицы «До | После» нет снимка «До» (для нового экрана укажи «новый экран» в колонке «До»)"
    ]
    assert pa.check(MR_URL, FakeGh(), mr_reply(negated_en, changes)) == [
        "в строке таблицы «До | После» нет снимка «До» (для нового экрана укажи «новый экран» в колонке «До»)"
    ]


def test_check_accepts_before_after_table_inside_blockquote():
    changes = {"changes": [{"new_path": "apps/web/src/pages/slangs/ui/slang-page.tsx"}]}
    quoted = (
        SECTIONS
        + "\n> | До | После |\n"
        + "> |---|---|\n"
        + "> | ![b](/uploads/abc/b1.png) | ![a](/uploads/abc/a1.png) |\n"
    )
    assert pa.check(MR_URL, FakeGh(), mr_reply(quoted, changes)) == []


def test_check_rejects_quoted_negated_new_screen_marker():
    changes = {"changes": [{"new_path": "apps/web/src/pages/slangs/ui/slang-page.tsx"}]}
    quoted_neg = (
        SECTIONS
        + "| До | После |\n|---|---|\n"
        + "| Это не «новый экран», снимок не сняли | ![a](/uploads/abc/a1.png) |\n"
    )
    assert pa.check(MR_URL, FakeGh(), mr_reply(quoted_neg, changes)) == [
        "в строке таблицы «До | После» нет снимка «До» (для нового экрана укажи «новый экран» в колонке «До»)"
    ]


def test_check_accepts_table_in_nested_list_and_rejects_deeper_code_block():
    changes = {"changes": [{"new_path": "apps/web/src/pages/slangs/ui/slang-page.tsx"}]}
    in_nested_list = (
        SECTIONS
        + "\n- Настройки\n"
        + "  - Экран настроек\n\n"
        + "    | До | После |\n"
        + "    |---|---|\n"
        + "    | ![b](/uploads/abc/b1.png) | ![a](/uploads/abc/a1.png) |\n"
    )
    code_in_nested_list = (
        SECTIONS
        + "\n- Настройки\n"
        + "  - Экран настроек\n\n"
        + "        | До | После |\n"
        + "        |---|---|\n"
        + "        | ![b](/uploads/abc/b1.png) | ![a](/uploads/abc/a1.png) |\n"
    )
    assert pa.check(MR_URL, FakeGh(), mr_reply(in_nested_list, changes)) == []
    assert pa.check(MR_URL, FakeGh(), mr_reply(code_in_nested_list, changes)) == [
        "нет таблицы «До | После» со снимками (для нового экрана укажи «новый экран» в колонке «До»)"
    ]


def test_check_accepts_backticked_new_screen_and_rejects_single_cell_table_row():
    changes = {"changes": [{"new_path": "apps/web/src/pages/slangs/ui/slang-page.tsx"}]}
    backticked = SECTIONS + "| До | После |\n|---|---|\n| `новый экран` | ![a](/uploads/abc/a1.png) |\n"
    dangling_before = (
        SECTIONS
        + "| До | После |\n|---|---|\n"
        + "| ![b](/uploads/abc/b1.png) | ![a](/uploads/abc/a1.png) |\n"
        + "![b2](/uploads/abc/b2.png)\n"
    )
    assert pa.check(MR_URL, FakeGh(), mr_reply(backticked, changes)) == []
    assert pa.check(MR_URL, FakeGh(), mr_reply(dangling_before, changes)) == [
        "в строке таблицы «До | После» нет снимка «После»"
    ]
