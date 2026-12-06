"""Gemini API credential loading, inline files and HTTPS transport."""

import json
import mimetypes
import os
import re
from base64 import b64encode
from pathlib import Path
from typing import Any
from urllib import request as http
from urllib.error import HTTPError, URLError
from urllib.parse import unquote, urlsplit
from urllib.request import HTTPRedirectHandler, Request

API_BASE = "https://generativelanguage.googleapis.com/v1beta"
KEY_NAMES = ("GEMINI_API_KEY", "GOOGLE_API_KEY")
KEY_HEADER = "X-goog-api-key"
MAX_INPUT = 20 * 1024 * 1024


class ToolError(Exception):
    """A message safe to report after redacting the key."""


def _lines(path: Path) -> list[str]:
    try:
        return path.read_text(encoding="utf-8-sig").splitlines()
    except (OSError, UnicodeError):
        return []


def load_key() -> str | None:
    for name in KEY_NAMES:
        if key := os.environ.get(name, "").strip():
            return key
    for line in _lines(Path.home() / ".gemini/ai_studio_api_key"):
        if (key := line.strip()) and not key.startswith("#"):
            return key
    for line in _lines(Path.home() / ".harness/secrets.env"):
        name, _, value = line.partition("=")
        if name.strip() in KEY_NAMES and (key := value.strip().strip("\"'")):
            return key
    return None


def _https_host(url: str, key: str) -> str:
    parts = urlsplit(url)
    if parts.scheme != "https" or not parts.hostname or parts.username is not None:
        raise ToolError("Expected an HTTPS URL without user info")
    if key in unquote(url):
        raise ToolError("URL contains an API credential")
    return parts.hostname


class GoogleRedirect(HTTPRedirectHandler):
    def __init__(self, key: str) -> None:
        self.key = key

    def redirect_request(self, req: Request, *response: Any, **named: Any) -> Request | None:
        new_url = named["newurl"] if "newurl" in named else response[-1]
        host = _https_host(new_url, self.key)
        redirected = super().redirect_request(req, *response, **named)
        if redirected is not None and req.has_header(KEY_HEADER) and host.endswith(".googleapis.com"):
            redirected.add_unredirected_header(KEY_HEADER, self.key)
        return redirected


class ApiClient:
    def __init__(self, key: str) -> None:
        self.key = key

    def _read(self, url: str, data: bytes | None, timeout: float) -> bytes:
        host = _https_host(url, self.key)
        request = Request(url, data=data, headers={"Content-Type": "application/json"} if data is not None else {})
        if host.endswith(".googleapis.com"):
            request.add_unredirected_header(KEY_HEADER, self.key)
        try:
            with http.build_opener(GoogleRedirect(self.key)).open(request, timeout=timeout) as response:
                return response.read()
        except HTTPError as error:
            error.close()
            raise ToolError(f"Gemini API returned HTTP {error.code}") from None
        except URLError as error:
            if isinstance(error.reason, TimeoutError):
                raise TimeoutError from None
            raise ToolError("Gemini API connection failed") from None

    def request(self, path: str, body: dict | None = None, timeout: float = 60) -> dict:
        data = json.dumps(body, allow_nan=False, ensure_ascii=False).encode() if body is not None else None
        if data and self.key.encode() in data:
            raise ToolError("Request body contains an API credential")
        return json.loads(self._read(API_BASE + path, data, timeout))

    def download(self, url: str) -> bytes:
        # A Files resource URI returns metadata. Use its media endpoint for the bytes.
        if match := re.fullmatch(re.escape(API_BASE) + r"/files/([a-zA-Z0-9_-]+)", url):
            origin, version = API_BASE.rsplit("/", 1)
            url = f"{origin}/download/{version}/files/{match[1]}:download?alt=media"
        return self._read(url, None, 60)

    def _inline(self, path: str) -> dict:
        with Path(path).expanduser().open("rb") as file:
            data = file.read(MAX_INPUT + 1)
        if len(data) > MAX_INPUT:
            raise ToolError("An input file exceeds the 20 MiB limit")
        if self.key.encode() in data:
            raise ToolError("An input file contains an API credential")
        mime = mimetypes.guess_type(path)[0] or "application/octet-stream"
        return {"mimeType": mime, "data": b64encode(data).decode()}
