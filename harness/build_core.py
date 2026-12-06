"""Сборка сводов, профилей ролей и промпта сжатия из harness/core/."""

from __future__ import annotations

import json
import re
from collections.abc import Sequence
from pathlib import Path

CORE = Path(__file__).resolve().with_name("core")
ROLE_RUNTIMES = ("claude", "codex", "antigravity")
MODEL_HEADING = "## Модель"


def _model(core_dir: Path, tails: Sequence[str]) -> str:
    texts = [(core_dir / "model" / f"{tail}.md").read_text(encoding="utf-8") for tail in tails]
    bodies = [text.removeprefix(MODEL_HEADING).strip("\n") for text in texts]
    populated = [body for body in bodies if body.strip()]
    if not populated:
        return ""
    if len(texts) == 1:
        return texts[0]
    return "\n\n".join([MODEL_HEADING, *populated]) + "\n"


def digest(runtime: str, vendor: str | Sequence[str], *, core_dir: Path = CORE) -> str:
    tails = [vendor] if isinstance(vendor, str) else list(vendor)
    if not tails:
        raise ValueError("digest: expected at least one model tail")
    core = (core_dir / "core.md").read_text(encoding="utf-8")
    runtime_text = (core_dir / "runtime" / f"{runtime}.md").read_text(encoding="utf-8")
    base = "\n\n".join((core.rstrip("\n"), runtime_text.rstrip("\n"))) + "\n"
    model = _model(core_dir, tails)
    return f"{base}\n{model}" if model else base


def _read_role(path: Path) -> tuple[dict[str, str], str]:
    text = path.read_text(encoding="utf-8")
    if not text.startswith("---\n"):
        raise ValueError(f"{path}: missing role frontmatter")
    header, end, body = text.removeprefix("---\n").partition("\n---\n")
    if not end or not body.strip():
        raise ValueError(f"{path}: missing role frontmatter delimiter or body")
    fields = {}
    for line in header.splitlines():
        key, separator, value = line.partition(":")
        if not separator or key not in ("description", *ROLE_RUNTIMES) or key in fields or not value.strip():
            raise ValueError(f"{path}: invalid role frontmatter field {key!r}")
        fields[key] = value.strip()
    if "description" not in fields:
        raise ValueError(f"{path}: missing role description")
    return fields, body.removeprefix("\n")


def roles(runtime: str, *, core_dir: Path = CORE) -> dict[str, str]:
    if runtime not in ROLE_RUNTIMES:
        raise ValueError(f"unknown role runtime: {runtime}")
    profiles = {}
    for path in sorted((core_dir / "roles").glob("*.md")):
        fields, body = _read_role(path)
        if runtime not in fields:
            continue
        model_effort = fields[runtime].split()
        if len(model_effort) != 2:
            raise ValueError(f"{path}: expected {runtime}: <model> <effort>")
        model, effort = model_effort
        profile = {"name": path.stem, "description": fields["description"], "model": model}
        if runtime != "codex":
            effort_key = "thought_level" if runtime == "antigravity" else "effort"
            profile[effort_key] = effort
            frontmatter = "\n".join(f"{key}: {json.dumps(value, ensure_ascii=False)}" for key, value in profile.items())
            profiles[path.name] = f"---\n{frontmatter}\n---\n\n{body}"
        else:
            profile.update(model_reasoning_effort=effort, developer_instructions=body)
            profiles[f"{path.stem}.toml"] = "".join(
                f"{key} = {json.dumps(value, ensure_ascii=False)}\n" for key, value in profile.items()
            ).replace("\x7f", r"\u007f")
    return profiles


def compact(*, core_dir: Path = CORE) -> str:
    path = core_dir / "core.md"
    text = path.read_text(encoding="utf-8")
    section = re.search(r"^## Compact Instructions\n(.*?)(?=^## |\Z)", text, re.MULTILINE | re.DOTALL)
    if section is None or not section[1].strip():
        raise ValueError(f"{path}: missing or empty Compact Instructions section")
    return section[1].removeprefix("\n")
