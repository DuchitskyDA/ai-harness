"""Снимки и видео описаний PR: загрузка в приватный репо снимков и проверка тела PR или MR.

python -X utf8 -B ~/.harness/pr_assets.py upload <проект> <номер PR> <файл>...
python -X utf8 -B ~/.harness/pr_assets.py check <ссылка на PR или MR>
upload кладёт файлы в настроенный репозиторий снимков по пути <проект>/<номер PR>/<имя файла>, повтор заменяет файл,
и печатает по строке на файл: картинка `![имя](ссылка)`, видео - ссылка (GitHub не встраивает видео из репозитория).
Страж: репо снимков больше LIMIT_KB - отказ, решает владелец. Для GitLab используй вложение MR через glab.
check печатает нарушения тела: нет снимков или таблицы «До | После» при правке файлов вида, нет разделов, ссылка мимо репо снимков,
raw.githubusercontent,
снимок не открывается; MR GitLab - снимки только вложениями /uploads/.
Коды: 0 готово или нарушений нет, 1 есть нарушения, 2 нет файла, 3 ошибка gh/glab, 4 репо снимков переполнен.
"""

from __future__ import annotations

import argparse
import base64
import json
import re
import subprocess
import sys
import tempfile
from collections.abc import Callable
from pathlib import Path
from urllib.parse import quote, unquote

REPO = "my-user/pr-assets"
BRANCH = "main"
# снимки PR #1 оснастки лежат в старой ветке; ссылки на неё остаются верными
ASSET_SOURCES = frozenset({(REPO, BRANCH)})
LIMIT_KB = 1_000_000
VIDEO = frozenset({".mp4", ".webm", ".mov"})
VIEW_SUFFIXES = (".tsx", ".jsx", ".vue", ".svelte", ".astro", ".css", ".scss", ".html")
MAIN_BRANCHES = frozenset({"main", "master", "develop"})
_TEST_VIEW = re.compile(r"(?:^|/)__tests__/|\.(?:test|spec|stories|test-kit)\.[^/]+$", re.IGNORECASE)
_TESTING_HELPER = re.compile(r"(?:^|/)testing/", re.IGNORECASE)
_PAGE_SLICE = re.compile(r"(?:^|/)(?:pages|routes)/([^/]+)/")
SECTIONS = ("Было", "Стало", "Почему", "Проверка", "Ревью")

_GITHUB_PR = re.compile(r"https://github\.com/(?P<repo>[^/\s]+/[^/\s]+)/pull/(?P<n>\d+)")
_GITLAB_MR = re.compile(r"https://(?P<host>[^/\s]+)/(?P<path>[^\s]+?)/-/merge_requests/(?P<n>\d+)")
_IMAGES = re.compile(r"!\[[^\]]*\]\((?P<md>[^)\s]+)[^)]*\)|<img[^>]*\ssrc=\"(?P<html>[^\"]+)\"")
_NOT_FOUND = re.compile(r"404|Not Found")
_BLOB = re.compile(r"https://github\.com/(?P<repo>[^/]+/[^/]+)/blob/(?P<ref>[^/]+)/(?P<path>[^?#]+)")
_FENCE = re.compile(r"^\s*(`{3,}|~{3,})")
_QUOTE_PREFIX = re.compile(r"^ {0,3}> ?")
_LIST_ITEM = re.compile(r"^( *)(?:[-+*]|\d{1,9}[.)])(?: +|$)")
_BLOCK_BREAK = re.compile(r"^ {0,3}(?:#{1,6}(?:[ \t]|$)|(?:\*[ \t]*){3,}$|(?:-[ \t]*){3,}$|(?:_[ \t]*){3,}$)")
_HTML_COMMENT = re.compile(r"<!--.*?-->", re.DOTALL)
_INLINE_CODE = re.compile(r"(`+).*?\1")
_TABLE_SEP_CELL = re.compile(r":?-{1,}:?")
_HEADER_WRAP = re.compile(r"[*_`]+")
_BEFORE_HEADER = re.compile(r"^(?:до|было|before)\b")
_AFTER_HEADER = re.compile(r"^(?:после|стало|after)\b")
_NEW_SCREEN = re.compile(
    r"^[\s\-–—/•(\[\"'«»:]*(?:нов(?:ый|ая)\s+(?:экран|страниц[ауы])|new\s+(?:screen|page))\b",
    re.IGNORECASE,
)
_MISSING_TABLE_MSG = "нет таблицы «До | После» со снимками (для нового экрана укажи «новый экран» в колонке «До»)"

Gh = Callable[..., str]
Glab = Callable[[str, str], str]


class GhError(RuntimeError):
    pass


def _run(cmd: list[str]) -> str:
    try:
        done = subprocess.run(
            cmd, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=600, check=False
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise GhError(str(exc)) from exc
    if done.returncode != 0:
        raise GhError((done.stderr or done.stdout).strip()[-500:])
    return done.stdout


def _gh(*args: str, body: dict | None = None) -> str:
    with tempfile.TemporaryDirectory() as tmp:
        cmd = ["gh", "api", *args]
        if body is not None:
            payload = Path(tmp) / "body.json"
            payload.write_text(json.dumps(body), encoding="utf-8")
            cmd += ["--input", str(payload)]
        return _run(cmd)


def _glab(host: str, endpoint: str) -> str:
    return _run(["glab", "api", "--hostname", host, endpoint])


def upload(gh: Gh, project: str, pr: int, file: Path) -> str:
    path = f"{project}/{pr}/{file.name}"
    endpoint = f"repos/{REPO}/contents/{quote(path)}"
    body = {
        "message": f"{project} #{pr}: {file.name}",
        "content": base64.b64encode(file.read_bytes()).decode("ascii"),
        "branch": BRANCH,
    }
    try:
        sha = json.loads(gh(f"{endpoint}?ref={BRANCH}"))["sha"]
    except GhError as exc:
        if not _NOT_FOUND.search(str(exc)):
            raise
    else:
        if sha:
            body["sha"] = sha
    gh("-X", "PUT", endpoint, body=body)
    url = f"https://github.com/{REPO}/blob/{BRANCH}/{path}?raw=true"
    return url if file.suffix.lower() in VIDEO else f"![{file.stem}]({url})"


def image_urls(body: str) -> list[str]:
    return [m.group("md") or m.group("html") for m in _IMAGES.finditer(body)]


def body_violations(body: str) -> list[str]:
    return [f"нет раздела «{name}»" for name in SECTIONS if name not in body]


def github_violations(body: str, gh: Gh) -> list[str]:
    found = body_violations(body)
    for url in image_urls(body):
        if "raw.githubusercontent.com" in url:
            found.append(f"raw.githubusercontent без токена не открывается: {url}")
            continue
        if url.startswith("https://github.com/user-attachments/"):
            continue
        blob = _BLOB.match(url)
        if blob is None or (blob["repo"], blob["ref"]) not in ASSET_SOURCES:
            found.append(f"снимок мимо репо снимков, грузи через pr_assets.py upload: {url}")
            continue
        try:
            gh(f"repos/{blob['repo']}/contents/{quote(unquote(blob['path']))}?ref={blob['ref']}")
        except GhError as exc:
            if not _NOT_FOUND.search(str(exc)):
                raise
            found.append(f"снимок не найден: {url}")
    return found


def gitlab_violations(body: str, host: str) -> list[str]:
    found = body_violations(body)
    for url in image_urls(body):
        if not (url.startswith("/uploads/") or (host in url and "/uploads/" in url)):
            found.append(f"снимок MR не вложением /uploads/, грузи через glab api .../uploads: {url}")
    return found


def _changes_json(raw: str) -> object:
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        return None


def _is_view_path(path: str) -> bool:
    norm = path.replace("\\", "/")
    if not norm.lower().endswith(VIEW_SUFFIXES) or _TEST_VIEW.search(norm):
        return False
    if _TESTING_HELPER.search(norm):
        match = _PAGE_SLICE.search(norm)
        if not (match and match.group(1).lower() == "testing"):
            return False
    return True


def _scan_views(changes: object, primary_key: str, fallback_key: str) -> tuple[bool, set[str]]:
    has_views = False
    pages: set[str] = set()
    if not isinstance(changes, list):
        return has_views, pages
    for change in changes:
        if not isinstance(change, dict):
            continue
        primary = change.get(primary_key)
        fallback = change.get(fallback_key)
        if isinstance(primary, str) and _is_view_path(primary):
            chosen = primary
        elif isinstance(fallback, str) and _is_view_path(fallback):
            chosen = fallback
        else:
            continue
        has_views = True
        match = _PAGE_SLICE.search(chosen.replace("\\", "/"))
        if match:
            pages.add(match.group(1))
    return has_views, pages


def _github_views(gh: Gh, endpoint: str) -> tuple[bool, set[str]]:
    pages_json = _changes_json(gh(f"{endpoint}/files", "--paginate", "--slurp"))
    if not isinstance(pages_json, list):
        return False, set()
    has_views = False
    ui_pages: set[str] = set()
    for page in pages_json:
        hv, ps = _scan_views(page, "filename", "previous_filename")
        has_views = has_views or hv
        ui_pages |= ps
    return has_views, ui_pages


def _gitlab_views(glab: Glab, host: str, endpoint: str) -> tuple[bool, set[str]]:
    changes_url = f"{endpoint}/changes"
    data = _changes_json(glab(host, changes_url))
    if not isinstance(data, dict):
        return False, set()
    has_views, ui_pages = _scan_views(data.get("changes"), "new_path", "old_path")
    if data.get("overflow") is True:
        raw = _changes_json(glab(host, f"{changes_url}?access_raw_diffs=true"))
        if isinstance(raw, dict):
            hv, ps = _scan_views(raw.get("changes"), "new_path", "old_path")
            has_views = has_views or hv
            ui_pages |= ps
    return has_views, ui_pages


def _strip_blockquote(line: str) -> tuple[int, str]:
    depth = 0
    rest = line
    while match := _QUOTE_PREFIX.match(rest):
        depth += 1
        rest = rest[match.end() :]
    return depth, rest


def _cell_images(cell: str) -> list[str]:
    return image_urls(_INLINE_CODE.sub("", cell))


def _ends_with_unescaped_pipe(text: str) -> bool:
    if not text.endswith("|"):
        return False
    prefix = text[:-1]
    return (len(prefix) - len(prefix.rstrip("\\"))) % 2 == 0


def _split_table_row(line: str) -> list[str]:
    stripped = line.strip().removeprefix("|")
    if _ends_with_unescaped_pipe(stripped):
        stripped = stripped[:-1]
    return [cell.strip() for cell in re.split(r"(?<!\\)\|", stripped)]


def _before_after_cols(header_line: str, sep_line: str) -> tuple[int, int] | None:
    if "|" not in header_line or "|" not in sep_line:
        return None
    headers = _split_table_row(header_line)
    seps = _split_table_row(sep_line)
    if len(headers) < 2 or len(headers) != len(seps) or not all(_TABLE_SEP_CELL.fullmatch(cell) for cell in seps):
        return None
    before_col: int | None = None
    after_col: int | None = None
    for idx, raw in enumerate(headers):
        norm = _HEADER_WRAP.sub("", raw).strip().lower()
        if before_col is None and _BEFORE_HEADER.match(norm):
            before_col = idx
        elif after_col is None and _AFTER_HEADER.match(norm):
            after_col = idx
    if before_col is None or after_col is None:
        return None
    return before_col, after_col


def _update_fence(line: str, fence: tuple[str, int] | None) -> tuple[tuple[str, int] | None, bool]:
    match = _FENCE.match(line)
    if match is None:
        return fence, False
    token = match.group(1)
    char, length = token[0], len(token)
    rest = line[match.end() :]
    if fence is None:
        if char == "`" and "`" in rest:
            return None, False
        return (char, length), True
    if char == fence[0] and length >= fence[1] and not rest.strip():
        return None, True
    return fence, False


def _update_list_stack(rest: str, stack: list[int]) -> tuple[list[int], bool]:
    if not rest.strip():
        return stack, False
    expanded = rest.expandtabs(4)
    indent = len(expanded) - len(expanded.lstrip(" "))
    trimmed = [lvl for lvl in stack if lvl <= indent]
    base = trimmed[-1] if trimmed else 0
    if indent - base >= 4:
        return trimmed, True
    match = _LIST_ITEM.match(expanded)
    if match is not None:
        return [*trimmed, len(match.group(0))], False
    return trimmed, False


def _prepare_lines(body: str) -> list[tuple[int, str, bool]]:
    prepared: list[tuple[int, str, bool]] = []
    fence: tuple[int, str, int] | None = None
    list_stack: list[int] = []
    prev_depth = 0
    body = _HTML_COMMENT.sub(lambda match: "\n" * match.group(0).count("\n"), body)
    for raw_line in body.splitlines():
        depth, rest = _strip_blockquote(raw_line)
        if depth != prev_depth:
            list_stack = []
            prev_depth = depth
        if fence is not None and depth > fence[0]:
            prepared.append((depth, rest, True))
            continue
        active = (fence[1], fence[2]) if fence is not None and depth == fence[0] else None
        if active is not None:
            next_active, _ = _update_fence(rest, active)
            fence = (depth, next_active[0], next_active[1]) if next_active is not None else None
            prepared.append((depth, rest, True))
            continue
        list_stack, is_indented_code = _update_list_stack(rest, list_stack)
        if is_indented_code:
            prepared.append((depth, rest, True))
            continue
        next_active, toggled = _update_fence(rest, None)
        fence = (depth, next_active[0], next_active[1]) if next_active is not None else None
        prepared.append((depth, rest, toggled or fence is not None))
    return prepared


def _classify_table_row(cells: list[str], before_col: int, after_col: int) -> str | None:
    before_cell = cells[before_col] if before_col < len(cells) else ""
    after_cell = cells[after_col] if after_col < len(cells) else ""
    before_imgs, after_imgs = _cell_images(before_cell), _cell_images(after_cell)
    if before_imgs and after_imgs:
        return "pairs"
    if after_imgs:
        new_screen = _NEW_SCREEN.match(_HEADER_WRAP.sub("", before_cell))
        return "new_screens" if new_screen else "missing_before"
    if before_imgs:
        return "missing_after"
    if any(_cell_images(cell) for idx, cell in enumerate(cells) if idx not in (before_col, after_col)):
        return "misplaced"
    return None


def _is_table_row(prepared: list[tuple[int, str, bool]], idx: int, depth: int) -> bool:
    row_depth, row_rest, row_code = prepared[idx]
    if row_code or row_depth != depth or not row_rest.strip():
        return False
    if "|" not in row_rest and (_BLOCK_BREAK.match(row_rest) or _LIST_ITEM.match(row_rest.expandtabs(4))):
        return False
    if idx + 1 >= len(prepared):
        return True
    next_depth, next_rest, next_code = prepared[idx + 1]
    if next_code or next_depth != depth:
        return True
    return _before_after_cols(row_rest, next_rest) is None


def _consume_table_rows(
    prepared: list[tuple[int, str, bool]], start: int, depth: int, cols: tuple[int, int], counts: dict[str, int]
) -> int:
    before_col, after_col = cols
    i = start
    while i < len(prepared) and _is_table_row(prepared, i, depth):
        kind = _classify_table_row(_split_table_row(prepared[i][1]), before_col, after_col)
        if kind is not None:
            counts[kind] += 1
        i += 1
    return i


def _scan_before_after_tables(body: str) -> dict[str, int]:
    prepared = _prepare_lines(body)
    counts: dict[str, int] = dict.fromkeys(
        ("tables", "pairs", "new_screens", "missing_before", "missing_after", "misplaced"), 0
    )
    i = 0
    while i < len(prepared):
        depth, rest, is_code = prepared[i]
        if not is_code and i + 1 < len(prepared):
            next_depth, next_rest, next_code = prepared[i + 1]
            if not next_code and next_depth == depth:
                cols = _before_after_cols(rest, next_rest)
                if cols is not None:
                    counts["tables"] += 1
                    i = _consume_table_rows(prepared, i + 2, depth, cols, counts)
                    continue
        i += 1
    return counts


def _image_coverage_violations(
    body: str, urls: list[str], has_views: bool, ui_pages: set[str], base_branch: str = ""
) -> list[str]:
    found: list[str] = []
    seen: set[str] = set()
    for url in urls:
        if url in seen:
            found.append(f"повторяющийся снимок в теле PR/MR: {url}")
        seen.add(url)
    if not has_views or (base_branch and base_branch not in MAIN_BRANCHES):
        return found
    if not urls:
        found.append("нет снимков")
        return found
    counts = _scan_before_after_tables(body)
    if counts["tables"] == 0:
        found.append(_MISSING_TABLE_MSG)
        return found
    missing_before, missing_after, misplaced = counts["missing_before"], counts["missing_after"], counts["misplaced"]
    if missing_before == 1:
        found.append(
            "в строке таблицы «До | После» нет снимка «До» (для нового экрана укажи «новый экран» в колонке «До»)"
        )
    elif missing_before > 1:
        found.append(
            f"в таблице «До | После» нет снимка «До» в {missing_before} стр. "
            "(для нового экрана укажи «новый экран» в колонке «До»)"
        )
    if missing_after == 1:
        found.append("в строке таблицы «До | После» нет снимка «После»")
    elif missing_after > 1:
        found.append(f"в таблице «До | После» нет снимка «После» в {missing_after} стр.")
    if misplaced == 1:
        found.append("в строке таблицы «До | После» снимок вне колонок «До» и «После»")
    elif misplaced > 1:
        found.append(f"в таблице «До | После» снимки вне колонок «До» и «После» в {misplaced} стр.")
    covered = counts["pairs"] + counts["new_screens"]
    min_rows = max(1, len(ui_pages))
    if covered < min_rows:
        if len(ui_pages) > 1:
            found.append(
                f"пар «До | После» ({covered}) меньше числа изменённых экранов ({min_rows}): "
                f"{', '.join(sorted(ui_pages))}"
            )
        elif not missing_before and not missing_after and not misplaced:
            found.append("в таблице «До | После» нет заполненных пар снимков")
    return found


def check(url: str, gh: Gh, glab: Glab) -> list[str]:
    pr = _GITHUB_PR.match(url)
    if pr:
        endpoint = f"repos/{pr['repo']}/pulls/{pr['n']}"
        meta = json.loads(gh(endpoint))
        body = meta.get("body") or ""
        base_branch = str((meta.get("base") or {}).get("ref") or "")
        urls = image_urls(body)
        found = github_violations(body, gh)
        has_views, ui_pages = _github_views(gh, endpoint)
        found.extend(_image_coverage_violations(body, urls, has_views, ui_pages, base_branch))
        return found
    mr = _GITLAB_MR.match(url)
    if mr:
        host = mr["host"]
        endpoint = f"projects/{quote(mr['path'], safe='')}/merge_requests/{mr['n']}"
        meta = json.loads(glab(host, endpoint))
        body = meta.get("description") or ""
        base_branch = str(meta.get("target_branch") or "")
        urls = image_urls(body)
        found = gitlab_violations(body, host)
        has_views, ui_pages = _gitlab_views(glab, host, endpoint)
        found.extend(_image_coverage_violations(body, urls, has_views, ui_pages, base_branch))
        return found
    raise GhError(f"не ссылка на PR GitHub или MR GitLab: {url}")


def main(argv: list[str] | None = None, gh: Gh = _gh, glab: Glab = _glab) -> int:
    parser = argparse.ArgumentParser(prog="pr_assets.py")
    sub = parser.add_subparsers(dest="cmd", required=True)
    up = sub.add_parser("upload")
    up.add_argument("project")
    up.add_argument("pr", type=int)
    up.add_argument("files", nargs="+", type=Path)
    sub.add_parser("check").add_argument("url")
    args = parser.parse_args(argv)
    try:
        if args.cmd == "check":
            found = check(args.url, gh, glab)
            print("\n".join(found) if found else f"PR без нарушений: {args.url}")
            return 1 if found else 0
        missing = [str(f) for f in args.files if not f.is_file()]
        if missing:
            print(f"нет файла: {', '.join(missing)}", file=sys.stderr)
            return 2
        size = int(gh(f"repos/{REPO}", "--jq", ".size"))
        if size > LIMIT_KB:
            print(f"репо снимков {REPO} занимает {size} КБ, предел {LIMIT_KB}: спроси владельца", file=sys.stderr)
            return 4
        for file in args.files:
            print(upload(gh, args.project, args.pr, file))
    except GhError as exc:
        print(f"gh: {exc}", file=sys.stderr)
        return 3
    return 0


if __name__ == "__main__":
    sys.exit(main())
