"""Контракты сборки на независимых исходниках."""

import json

import build_core
import pytest
import tomllib


@pytest.fixture
def core(tmp_path):
    (tmp_path / "core.md").write_text("# Ядро\n\n", encoding="utf-8")
    (tmp_path / "runtime").mkdir()
    (tmp_path / "runtime" / "runtime.md").write_text("## Рантайм\n\nтекст\n", encoding="utf-8")
    (tmp_path / "model").mkdir()
    (tmp_path / "model" / "vendor.md").write_text("## Модель\n\nтекст\n", encoding="utf-8")
    (tmp_path / "roles").mkdir()
    return tmp_path


def test_digest_joins_the_selected_sources(core):
    assert (
        build_core.digest("runtime", "vendor", core_dir=core) == "# Ядро\n\n## Рантайм\n\nтекст\n\n## Модель\n\nтекст\n"
    )


def test_compact_preserves_the_body_up_to_next_section(core):
    body = 'Сожми историю.\n\n### Детали\n\n  Сохрани: "кавычки" и C:\\work.  \n\n'
    (core / "core.md").write_text(f"# Ядро\n\n## Compact Instructions\n\n{body}## Дальше\n", encoding="utf-8")
    assert build_core.compact(core_dir=core) == body


def test_compact_requires_a_section(core):
    with pytest.raises(ValueError, match="Compact Instructions"):
        build_core.compact(core_dir=core)


def test_role_formats_preserve_description_and_body(core):
    body = 'Начало\n  """C:\\work"""\n'
    description = 'Роль: "описание" # пример'
    (core / "roles" / "worker.md").write_text(
        f"---\ndescription: {description}\nclaude: a high\ncodex: b xhigh\nantigravity: c medium\n---\n\n{body}",
        encoding="utf-8",
    )
    claude = build_core.roles("claude", core_dir=core)
    header, _, actual_body = claude["worker.md"].removeprefix("---\n").partition("\n---\n\n")
    fields = dict(line.split(": ", 1) for line in header.splitlines())
    assert {name: json.loads(value) for name, value in fields.items()} == {
        "name": "worker",
        "description": description,
        "model": "a",
        "effort": "high",
    }
    assert actual_body == body
    codex = build_core.roles("codex", core_dir=core)
    assert tomllib.loads(codex["worker.toml"]) == {
        "name": "worker",
        "description": description,
        "model": "b",
        "model_reasoning_effort": "xhigh",
        "developer_instructions": body,
    }

    antigravity = build_core.roles("antigravity", core_dir=core)
    header, _, actual_body = antigravity["worker.md"].removeprefix("---\n").partition("\n---\n\n")
    fields = dict(line.split(": ", 1) for line in header.splitlines())
    assert {name: json.loads(value) for name, value in fields.items()} == {
        "name": "worker",
        "description": description,
        "model": "c",
        "thought_level": "medium",
    }
    assert actual_body == body


@pytest.mark.parametrize(
    "source",
    [
        "description: d\ncodex: b xhigh\n",
        "---\ndescription: d\ndescription: d\ncodex: b xhigh\n---\nbody\n",
        "---\ncodex: b xhigh\n---\nbody\n",
        "---\ndescription: d\ncodex: b\n---\nbody\n",
    ],
)
def test_role_rejects_invalid_frontmatter(core, source):
    (core / "roles" / "worker.md").write_text(source, encoding="utf-8")
    with pytest.raises(ValueError, match="worker.md"):
        build_core.roles("codex", core_dir=core)


def test_digest_joins_several_tails_under_one_heading(core):
    (core / "model" / "empty.md").write_text("## Модель\n", encoding="utf-8")
    (core / "model" / "other.md").write_text("## Модель\n\nдругое\n", encoding="utf-8")

    result = build_core.digest("runtime", ["vendor", "empty", "other"], core_dir=core)

    assert result == "# Ядро\n\n## Рантайм\n\nтекст\n\n## Модель\n\nтекст\n\nдругое\n"


def test_digest_omits_the_heading_when_all_tails_are_empty(core):
    (core / "model" / "empty.md").write_text("## Модель\n", encoding="utf-8")
    (core / "model" / "whitespace.md").write_text("## Модель\n \n", encoding="utf-8")

    assert build_core.digest("runtime", ["empty", "whitespace"], core_dir=core) == "# Ядро\n\n## Рантайм\n\nтекст\n"


def test_digest_requires_a_tail(core):
    with pytest.raises(ValueError, match="tail"):
        build_core.digest("runtime", [], core_dir=core)
