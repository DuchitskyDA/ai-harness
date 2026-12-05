"""Stdio MCP server for the Google AI Studio Gemini API."""

import io
import json
import mimetypes
import re
import sys
import time
import wave
from base64 import b64decode
from pathlib import Path
from typing import Any
from urllib.parse import urlencode
from uuid import uuid4

from decision_gate import MODEL as DECISION_MODEL
from decision_gate import file_block, request_decision, text_block
from google_ai_studio_api import ApiClient, ToolError, load_key

PROTOCOL_VERSION = "2024-11-05"
KINDS = {"image": ("image", "banana"), "video": ("veo", "omni"), "audio": ("tts", "audio"), "music": ("lyria",)}
EXTENSIONS = {"image/jpeg": ".jpg", "audio/mpeg": ".mp3", "audio/ogg": ".ogg", "audio/wav": ".wav"}


class Client(ApiClient):
    def list_models(self, args: dict) -> dict:
        models, seen, token = [], set(), ""
        while True:
            params = {"pageSize": 200, **({"pageToken": token} if token else {})}
            page = self.request("/models?" + urlencode(params))
            models.extend(_matching_models(page.get("models", []), args))
            token = page.get("nextPageToken")
            if not token:
                return {"count": len(models), "models": models}
            if token in seen:
                raise ToolError("Gemini API repeated a model page token")
            seen.add(token)

    def _content(self, args: dict, paths: list[str], config: dict) -> dict:
        parts = [{"text": args["prompt"]}, *({"inlineData": self._inline(path)} for path in paths)]
        body: dict[str, Any] = {"contents": [{"parts": parts}]}
        if config:
            body["generationConfig"] = config
        if args.get("system_instruction") is not None:
            body["systemInstruction"] = {"parts": [{"text": args["system_instruction"]}]}
        return self.request("/models/" + args["model"] + ":generateContent", body)

    def generate_image(self, args: dict) -> dict:
        model, output = args["model"], args["output_path"]
        ratio = _present(args, {"aspect_ratio": "aspectRatio"})
        if model.startswith("imagen"):
            parameters = {"sampleCount": args["sample_count"], **ratio}
            body = {"instances": [{"prompt": args["prompt"]}], "parameters": parameters}
            data = self.request(f"/models/{model}:predict", body)
            predictions = data.get("predictions", [])
            encoded = [item["bytesBase64Encoded"] for item in predictions if item.get("bytesBase64Encoded")]
            files = [_save(output, "image/png", b64decode(item)) for item in encoded]
            return {"model": model, "files": files, "text": ""}
        config = {"responseModalities": ["TEXT", "IMAGE"], **({"imageConfig": ratio} if ratio else {})}
        parts = _parts(self._content(args, args["reference_images"] or [], config))
        media = [part["inlineData"] for part in parts if "inlineData" in part]
        files = [_save(output, item["mimeType"], b64decode(item["data"])) for item in media]
        return {"model": model, "files": files, "text": _text(parts)}

    def generate_audio(self, args: dict) -> dict:
        model = args["model"]
        config: dict[str, Any] = {"responseModalities": ["AUDIO"]}
        if not model.startswith("lyria"):
            config["speechConfig"] = {"voiceConfig": {"prebuiltVoiceConfig": {"voiceName": args["voice"]}}}
        parts = _parts(self._content(args, [], config))
        media = [part["inlineData"] for part in parts if "inlineData" in part]
        files = [_save(args["output_path"], *_audio(item)) for item in media]
        mime_types = [item["mimeType"] for item in media]
        return {"model": model, "files": files, "mime_types": mime_types, "text": _text(parts)}

    def _video_result(self, operation: dict, output: str | None, name: str) -> dict:
        status = _video_state(operation, name)
        result = {**_video_receipt(name), "status": status}
        if status == "failed" and operation.get("error"):
            result["error"] = operation["error"]
        if status != "done":
            return result
        files = []
        for video in _video_samples(operation, name):
            if uri := video.get("uri"):
                files.append(_save(output, "video/mp4", self.download(uri)))
            elif encoded := video.get("data") or video.get("bytesBase64Encoded"):
                files.append(_save(output, "video/mp4", b64decode(encoded)))
        return {**result, "files": files}

    def video_status(self, args: dict) -> dict:
        name = _operation_name(args["operation_name"])
        return self._video_result(self.request("/" + name), args["output_path"], name)

    def _wait_video(self, operation: dict, name: str, args: dict) -> dict:
        deadline = time.monotonic() + args["timeout_seconds"]
        while _video_state(operation, name) == "running":
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return {**_video_receipt(name), "timed_out": True}
            try:
                operation = self.request("/" + name, timeout=min(remaining, 60))
            except TimeoutError:
                continue
            if _video_state(operation, name) == "running":
                time.sleep(max(0, min(5, deadline - time.monotonic())))
        return self._video_result(operation, args["output_path"], name)

    def _start_veo(self, args: dict) -> dict:
        model = args["model"]
        instance = {"prompt": args["prompt"]}
        if args["image_path"]:
            image = self._inline(args["image_path"])
            instance["image"] = {"bytesBase64Encoded": image["data"], "mimeType": image["mimeType"]}
        fields = {"aspect_ratio": "aspectRatio", "resolution": "resolution", "negative_prompt": "negativePrompt"}
        body = {"instances": [instance], "parameters": _present(args, fields)}
        return self.request(f"/models/{model}:predictLongRunning", body)

    def _start_interaction(self, args: dict) -> dict:
        prompt: str = args["prompt"]
        input_value: str | list[dict] = prompt
        if args["image_path"]:
            image = self._inline(args["image_path"])
            input_value = [
                {"type": "image", "data": image["data"], "mime_type": image["mimeType"]},
                {"type": "text", "text": prompt},
            ]
        fields = {"aspect_ratio": "aspect_ratio", "resolution": "resolution", "duration": "duration"}
        response_format = {"type": "video", **_present(args, fields)}
        body = {"model": args["model"], "input": input_value, "background": True, "response_format": response_format}
        if previous_id := args["previous_interaction_id"]:
            body["previous_interaction_id"] = previous_id
        return self.request("/interactions", body)

    def generate_video(self, args: dict) -> dict:
        model = args["model"]
        if model.startswith("veo"):
            operation = self._start_veo(args)
            name = _operation_name(operation["name"])
        else:
            operation = self._start_interaction(args)
            name = _operation_name("interactions/" + operation["id"])
        running = _video_receipt(name)
        status = self._wait_video(operation, name, args) if args["wait"] else running
        return {**status, "model": model}

    def generate_content(self, args: dict) -> dict:
        config = _present(args, {"response_mime_type": "responseMimeType", "temperature": "temperature"})
        data = self._content(args, args["file_paths"] or [], config)
        return {"model": args["model"], "text": _text(_parts(data)), "usage": data.get("usageMetadata", {})}

    def create_decision(self, args: dict) -> dict:
        model = args["model"]
        blocks = [text_block(args["input_text"])] if args["input_text"] else []
        blocks.extend(file_block(self, path, args["resolution"]) for path in args["file_paths"] or [])
        data = request_decision(self, blocks, args["questions"], model=model)
        result = {"model": model, "answers": data.get("answers", {}), "usage": data.get("usage", {})}
        if "prompt_feedback" in data:
            result["prompt_feedback"] = data["prompt_feedback"]
        return result


def _matching_models(items: list[dict], args: dict):
    for item in items:
        name, display, description = (item.get(field, "") for field in ("name", "displayName", "description"))
        kind = next((k for k, terms in KINDS.items() if any(term in name.lower() for term in terms)), "text")
        search_text = f"{name} {display} {description}".casefold()
        if args["kind"] not in ("all", kind) or args["query"].casefold() not in search_text:
            continue
        methods = item.get("supportedGenerationMethods", [])
        model = name.removeprefix("models/")
        yield {"name": model, "display_name": display, "methods": methods, "description": description}


def _present(args: dict, fields: dict[str, str]) -> dict:
    return {api_name: args[name] for name, api_name in fields.items() if args[name] is not None}


def _parts(data: dict) -> list[dict]:
    return [part for item in data.get("candidates", []) for part in item.get("content", {}).get("parts", [])]


def _text(parts: list[dict]) -> str:
    return "\n".join(part["text"] for part in parts if "text" in part)


def _save(output: str | None, mime: str, data: bytes) -> str:
    mime = mime.partition(";")[0].strip().lower()
    suffix = EXTENSIONS.get(mime) or mimetypes.guess_extension(mime) or ".bin"
    target = Path(output).expanduser() if output else Path.cwd() / "ai_studio_outputs"
    if target.is_dir() or not target.suffix:
        target /= uuid4().hex + suffix
    elif target.exists():
        target = target.with_name(f"{target.stem}-{uuid4().hex}{target.suffix}")
    target.parent.mkdir(parents=True, exist_ok=True)
    with target.open("xb") as file:
        file.write(data)
    return str(target.absolute())


def _audio(item: dict) -> tuple[str, bytes]:
    mime, data = item["mimeType"], b64decode(item["data"])
    if mime.partition(";")[0].strip().lower() not in ("audio/l16", "audio/pcm"):
        return mime, data
    rate = re.search(r";\s*rate\s*=\s*(\d+)", mime, re.IGNORECASE)
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as file:
        file.setparams((1, 2, int(rate[1]) if rate else 24000, 0, "NONE", "not compressed"))
        file.writeframes(data)
    return "audio/wav", buffer.getvalue()


def _operation_name(name: str) -> str:
    parts = name.split("/")
    if not re.fullmatch(r"[A-Za-z0-9._/-]+", name) or ".." in name or any(p in ("", ".") for p in parts):
        raise ToolError("Invalid operation_name: expected a safe relative path")
    if len(parts) == 1:
        return "interactions/" + name
    if len(parts) == 2 and parts[0] in ("interactions", "operations"):
        return name
    if len(parts) == 4 and parts[0] == "models" and parts[2] == "operations":
        return name
    raise ToolError("Invalid operation_name: expected an interaction ID or a Veo operation")


def _video_receipt(name: str) -> dict:
    result = {"status": "running", "operation_name": name}
    if name.startswith("interactions/"):
        result["interaction_id"] = name.removeprefix("interactions/")
    return result


def _video_state(operation: dict, name: str) -> str:
    if name.startswith("interactions/"):
        states = {"completed": "done", "failed": "failed", "cancelled": "failed"}
        return states.get(operation.get("status", ""), "running")
    if operation.get("error"):
        return "failed"
    return "done" if operation.get("done") else "running"


def _video_outputs(parts: list[dict]) -> list[dict]:
    return [part for part in parts if part.get("type") == "video" and (part.get("data") or part.get("uri"))]


def _video_samples(operation: dict, name: str) -> list[dict]:
    if not name.startswith("interactions/"):
        response = operation.get("response", {}).get("generateVideoResponse", {})
        return [sample.get("video", {}) for sample in response.get("generatedSamples", [])]
    contents = [part for step in (operation.get("steps") or []) for part in (step.get("content") or [])]
    samples = _video_outputs(contents) or _video_outputs(operation.get("outputs") or [])
    direct = operation.get("output_video")
    return samples or ([direct] if direct else [])


VALUE_TYPES = {"string": str, "boolean": bool, "integer": int, "number": (int, float), "array": list, "object": dict}
FIELD_TYPES = {bool: "boolean", int: "integer"}
TYPED_OPTIONS = {"reference_images": "array", "file_paths": "array", "temperature": "number", "questions": "object"}


def _tool(handler, required: str = "", optional: tuple[str, ...] = (), **defaults: Any) -> tuple:
    defaults = {**dict.fromkeys(optional), **defaults}
    properties = {}
    for name, default in defaults.items():
        kind = TYPED_OPTIONS.get(name, FIELD_TYPES.get(type(default), "string"))
        field = {"type": [kind, "null"] if default is None else kind, "default": default}
        if kind == "array":
            field["items"] = {"type": "string"}
        properties[name] = field
    if required:
        properties[required] = {"type": TYPED_OPTIONS.get(required, "string")}
    if "kind" in properties:
        properties["kind"]["enum"] = ["all", *KINDS, "text"]
    schema = {"type": "object", "properties": properties, "required": [required] if required else []}
    return handler, defaults, schema


IMAGE_OPTIONS = ("output_path", "reference_images", "aspect_ratio")
VIDEO_OPTIONS = ("output_path", "image_path", "resolution", "duration", "negative_prompt", "previous_interaction_id")
VIDEO_DEFAULTS = {
    "model": "gemini-omni-1.2-flash",
    "aspect_ratio": "16:9",
    "wait": False,
    "timeout_seconds": 300,
}
CONTENT_OPTIONS = ("system_instruction", "file_paths", "response_mime_type", "temperature")
TOOL_SPECS = [
    _tool(Client.list_models, kind="all", query=""),
    _tool(Client.generate_image, "prompt", IMAGE_OPTIONS, model="gemini-3.1-flash-image", sample_count=1),
    _tool(Client.generate_audio, "prompt", model="gemini-3.8-flash-tts", voice="Kore", output_path=None),
    _tool(Client.generate_video, "prompt", VIDEO_OPTIONS, **VIDEO_DEFAULTS),
    _tool(Client.video_status, "operation_name", output_path=None),
    _tool(Client.generate_content, "prompt", CONTENT_OPTIONS, model="gemini-3.8-flash"),
    _tool(Client.create_decision, "questions", ("input_text", "file_paths"), model=DECISION_MODEL, resolution="medium"),
]
TOOLS = {"ai_studio_" + spec[0].__name__: spec for spec in TOOL_SPECS}
SERVER_INFO = {"name": "google_ai_studio", "version": "1.0.0"}
INITIALIZED = {"protocolVersion": PROTOCOL_VERSION, "capabilities": {"tools": {}}, "serverInfo": SERVER_INFO}


def _valid(value: Any, field: dict) -> bool:
    expected = field["type"]
    if isinstance(expected, list) and value is None:
        return True
    kind = expected[0] if isinstance(expected, list) else expected
    return (
        isinstance(value, VALUE_TYPES[kind])
        and (type(value) is not bool or kind == "boolean")
        and ("enum" not in field or value in field["enum"])
        and (kind != "array" or (isinstance(value, list) and all(isinstance(item, str) for item in value)))
    )


def _call(params: dict) -> dict:
    key, failed = None, False
    try:
        key = load_key()
        name, args = params.get("name"), params.get("arguments", {})
        if not isinstance(name, str) or name not in TOOLS:
            raise ToolError("Unknown tool")
        handler, defaults, schema = TOOLS[name]
        fields = schema["properties"]
        if (
            not isinstance(args, dict)
            or set(schema["required"]) - args.keys()
            or any(name not in fields or not _valid(value, fields[name]) for name, value in args.items())
        ):
            raise ToolError("Invalid tool arguments")
        if not key:
            raise ToolError("Set GEMINI_API_KEY or add ~/.gemini/ai_studio_api_key")
        options = {**defaults, **args}
        if "model" in options:
            model = options["model"].removeprefix("models/")
            if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._-]*", model):
                raise ToolError("Invalid model name")
            options["model"] = model
        text = json.dumps(handler(Client(key), options), ensure_ascii=False)
    except Exception as error:  # noqa: BLE001 - Never expose transport or file details to the client.
        failed = True
        text = str(error) if isinstance(error, ToolError) else f"AI Studio call failed ({type(error).__name__})"
    if key:
        text = text.replace(key, "[REDACTED]").replace(json.dumps(key, ensure_ascii=False)[1:-1], "[REDACTED]")
    return {"content": [{"type": "text", "text": text}], **({"isError": True} if failed else {})}


def _error(request_id: Any, code: int, message: str) -> dict:
    return {"jsonrpc": "2.0", "id": request_id, "error": {"code": code, "message": message}}


def handle(request: Any) -> dict | None:
    if not isinstance(request, dict) or request.get("jsonrpc") != "2.0" or not isinstance(request.get("method"), str):
        return _error(None, -32600, "Invalid Request")
    if "id" not in request:
        return None
    request_id, method = request["id"], request["method"]
    params = request.get("params", {})
    if not isinstance(params, dict):
        return _error(request_id, -32602, "Invalid params")
    if method in ("initialize", "ping"):
        result = INITIALIZED if method == "initialize" else {}
    elif method == "tools/list":
        result = {"tools": [{"name": name, "inputSchema": spec[2]} for name, spec in TOOLS.items()]}
    elif method == "tools/call":
        result = _call(params)
    else:
        return _error(request_id, -32601, "Method not found")
    return {"jsonrpc": "2.0", "id": request_id, "result": result}


def main() -> None:
    for stream in (sys.stdin, sys.stdout):
        if isinstance(stream, io.TextIOWrapper):
            stream.reconfigure(encoding="utf-8", newline="\n")
    for line in (line for line in sys.stdin if line.strip()):
        try:
            response = handle(json.loads(line))
        except ValueError:
            response = _error(None, -32700, "Parse error")
        if response is not None:
            print(json.dumps(response, ensure_ascii=True), flush=True)


if __name__ == "__main__":
    main()
