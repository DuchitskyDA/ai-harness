"""Наборы установочных профилей из общего каталога ролей."""

import json

import build_core
import pytest
import tomllib

COMMON = {"architect", "auditor", "designer", "mechanical", "researcher", "reviewer", "validator", "worker"}


ANTIGRAVITY = {
    "architect": ("gemini-4-neon", "high"),
    "auditor": ("gemini-4-hydrogen", "medium"),
    "designer": ("gemini-4-neon", "medium"),
    "mechanical": ("gemini-4-hydrogen", "high"),
    "researcher": ("gemini-4-hydrogen", "low"),
    "reviewer": ("gemini-4-neon", "high"),
    "worker": ("gemini-4-hydrogen", "high"),
}


@pytest.mark.parametrize(
    "runtime,extension,names",
    [
        ("claude", "md", COMMON),
        ("codex", "toml", COMMON | {"ops", "secops"}),
        ("antigravity", "md", ANTIGRAVITY.keys()),
    ],
)
def test_role_set(runtime, extension, names):
    assert build_core.roles(runtime).keys() == {f"{name}.{extension}" for name in names}


@pytest.mark.parametrize("role", sorted(COMMON))
def test_dual_runtime_roles_share_the_body(role):
    claude = build_core.roles("claude")[f"{role}.md"]
    codex = tomllib.loads(build_core.roles("codex")[f"{role}.toml"])
    _, separator, body = claude.removeprefix("---\n").partition("\n---\n\n")
    assert separator
    assert body == codex["developer_instructions"]


@pytest.mark.parametrize("role,expected", ANTIGRAVITY.items())
def test_antigravity_role_uses_agreed_model_and_body(role, expected):
    profile = build_core.roles("antigravity")[f"{role}.md"]
    header, separator, body = profile.removeprefix("---\n").partition("\n---\n\n")
    fields = dict(line.split(": ", 1) for line in header.splitlines())
    assert separator
    assert (json.loads(fields["model"]), json.loads(fields["thought_level"])) == expected
    assert body == tomllib.loads(build_core.roles("codex")[f"{role}.toml"])["developer_instructions"]
