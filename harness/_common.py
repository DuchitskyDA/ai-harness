"""Platform and file conventions shared by harness entry points."""

import json
import os
import sys
from pathlib import Path

IS_WIN = sys.platform == "win32"


def local_app_data(home: Path) -> Path:
    return Path(os.environ.get("LOCALAPPDATA") or home / "AppData" / "Local")


def state_dir(*, windows: bool = IS_WIN) -> Path:
    home = Path.home()
    base = local_app_data(home) if windows else home / ".local" / "state"
    return base / "harness"


def read_utf8(path: Path, *, errors: str = "strict") -> str:
    return path.read_bytes().decode("utf-8-sig", errors=errors)


def read_json(path: Path):
    return json.loads(read_utf8(path))
