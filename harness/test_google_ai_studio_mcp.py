"""MCP tool calls and HTTP boundary with synthetic responses."""

import base64
import io
import json
import wave
from email.message import Message
from pathlib import Path
from urllib import request as http
from urllib.error import HTTPError, URLError
from urllib.request import Request

import google_ai_studio_api as transport
import google_ai_studio_mcp as mcp
import pytest

KEY = "synthetic-gemini-secret"


@pytest.fixture
def api(monkeypatch, tmp_path):
    calls = []
    responses = []

    class Opener:
        def open(self, request, timeout):
            url = request.full_url.removeprefix(transport.API_BASE)
            body = json.loads(request.data) if request.data is not None else None
            calls.append((url, body))
            response = responses.pop(0)
            return io.BytesIO(response if isinstance(response, bytes) else json.dumps(response).encode())

    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("GEMINI_API_KEY", KEY)
    monkeypatch.setattr(http, "build_opener", lambda *args: Opener())
    return calls, responses


def call(name, **arguments):
    response = mcp.handle(
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {"name": f"ai_studio_{name}", "arguments": arguments},
        }
    )
    assert response is not None
    return response["result"]


def result(name, **arguments):
    response = call(name, **arguments)
    assert "isError" not in response, response
    return json.loads(response["content"][0]["text"])


def candidate(*parts):
    return {"candidates": [{"content": {"parts": parts}}], "usageMetadata": {"totalTokenCount": 13}}


def test_stdio_round_trip_without_key(monkeypatch, capsys, tmp_path):
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.delenv("GOOGLE_API_KEY", raising=False)
    requests = [
        {"id": 0, "method": "initialize"},
        {"method": "notifications/initialized"},
        {"id": 1, "method": "tools/list"},
    ]
    stream = io.BytesIO("\n".join(json.dumps({"jsonrpc": "2.0", **item}) for item in requests).encode())
    monkeypatch.setattr(mcp.sys, "stdin", io.TextIOWrapper(stream))
    mcp.main()
    init, listing = map(json.loads, capsys.readouterr().out.splitlines())
    assert init["result"]["protocolVersion"] == "2024-11-05"
    assert len(listing["result"]["tools"]) == 7
    assert listing["result"]["tools"][1]["inputSchema"]["required"] == ["prompt"]
    decision = listing["result"]["tools"][-1]
    assert decision["name"] == "ai_studio_create_decision"
    assert decision["inputSchema"]["required"] == ["questions"]
    assert decision["inputSchema"]["properties"]["questions"]["type"] == "object"


@pytest.mark.parametrize(
    ("env_keys", "file_key", "expected"),
    [
        ((KEY, "google"), "local", KEY),
        (("", "google"), "local", "google"),
        (("", ""), "local", "local"),
        (("", ""), "", "fallback"),
    ],
)
def test_key_precedence(monkeypatch, tmp_path, env_keys, file_key, expected):
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    monkeypatch.setenv("GEMINI_API_KEY", env_keys[0])
    monkeypatch.setenv("GOOGLE_API_KEY", env_keys[1])
    (tmp_path / ".gemini").mkdir()
    (tmp_path / ".gemini/ai_studio_api_key").write_text(f"# comment\n\n{file_key}\n", encoding="utf-8")
    (tmp_path / ".harness").mkdir()
    (tmp_path / ".harness/secrets.env").write_text('GOOGLE_API_KEY="fallback"\n', encoding="utf-8")
    assert mcp.load_key() == expected


def test_list_models_paginates_and_filters(api):
    calls, responses = api
    responses.extend(
        [
            {"models": [{"name": "models/gemini-text"}], "nextPageToken": "+/="},
            {"models": [{"name": "models/imagen", "displayName": "Fast", "supportedGenerationMethods": ["predict"]}]},
        ]
    )
    data = result("list_models", kind="image", query="FAST")
    assert [path for path, _ in calls] == ["/models?pageSize=200", "/models?pageSize=200&pageToken=%2B%2F%3D"]
    assert data == {
        "count": 1,
        "models": [{"name": "imagen", "display_name": "Fast", "methods": ["predict"], "description": ""}],
    }


def test_list_video_models_includes_omni(api):
    _, responses = api
    responses.append({"models": [{"name": "models/gemini-omni-1.2-flash"}, {"name": "models/gemini-3.8-flash"}]})
    data = result("list_models", kind="video")
    assert [model["name"] for model in data["models"]] == ["gemini-omni-1.2-flash"]


def test_imagen_saves_samples(api, tmp_path):
    calls, responses = api
    responses.append({"predictions": [{"bytesBase64Encoded": "aW1hZ2U="}, {"bytesBase64Encoded": "c2Vjb25k"}]})
    data = result("generate_image", prompt="Draw", model="models/imagen-4", aspect_ratio="1:1", sample_count=2)
    assert calls == [
        (
            "/models/imagen-4:predict",
            {"instances": [{"prompt": "Draw"}], "parameters": {"sampleCount": 2, "aspectRatio": "1:1"}},
        )
    ]
    assert len(data["files"]) == 2
    assert Path(data["files"][0]).parent == tmp_path / "ai_studio_outputs"
    assert Path(data["files"][1]).read_bytes() == b"second"


def test_gemini_image_accepts_reference_and_returns_text(api, tmp_path):
    calls, responses = api
    reference = tmp_path / "input.png"
    reference.write_bytes(b"in")
    responses.append(candidate({"text": "Result"}, {"inlineData": {"mimeType": "image/png", "data": "b3V0"}}))
    data = result("generate_image", prompt="Draw", reference_images=[str(reference)], output_path="result.png")
    assert calls[0][0] == "/models/gemini-3.1-flash-image:generateContent"
    assert calls[0][1]["contents"][0]["parts"][1] == {"inlineData": {"mimeType": "image/png", "data": "aW4="}}
    assert data["text"] == "Result"
    assert (tmp_path / "result.png").read_bytes() == b"out"


def test_tts_wraps_pcm_with_the_reported_sample_rate(api):
    calls, responses = api
    frames = b"\x01\x00\x02\x00"
    responses.append(
        candidate({"inlineData": {"mimeType": "audio/L16;rate=16000", "data": base64.b64encode(frames).decode()}})
    )
    data = result("generate_audio", prompt="Hello", voice="Puck")
    assert calls[0][1]["generationConfig"]["speechConfig"] == {
        "voiceConfig": {"prebuiltVoiceConfig": {"voiceName": "Puck"}}
    }
    assert data["mime_types"] == ["audio/L16;rate=16000"]
    with wave.open(data["files"][0]) as audio:
        assert (audio.getframerate(), audio.getnchannels(), audio.getsampwidth()) == (16000, 1, 2)
        assert audio.readframes(2) == frames


def test_lyria_saves_encoded_audio_without_speech_config(api):
    calls, responses = api
    responses.append(candidate({"inlineData": {"mimeType": "audio/mpeg", "data": "bXAz"}}))
    data = result("generate_audio", prompt="Music", model="lyria-3")
    assert calls[0][1]["generationConfig"] == {"responseModalities": ["AUDIO"]}
    assert Path(data["files"][0]).suffix == ".mp3"
    assert Path(data["files"][0]).read_bytes() == b"mp3"


def test_start_veo_returns_operation_and_passes_options(api, tmp_path):
    calls, responses = api
    image = tmp_path / "seed.png"
    image.write_bytes(b"seed")
    responses.append({"name": "models/veo/operations/123"})
    data = result(
        "generate_video",
        prompt="Video",
        model="veo-3.1-fast-generate-preview",
        image_path=str(image),
        resolution="1080p",
        negative_prompt="fog",
    )
    assert data == {
        "status": "running",
        "operation_name": "models/veo/operations/123",
        "model": "veo-3.1-fast-generate-preview",
    }
    assert calls[0][1]["instances"] == [
        {"prompt": "Video", "image": {"mimeType": "image/png", "bytesBase64Encoded": "c2VlZA=="}}
    ]
    assert calls[0][1]["parameters"] == {"aspectRatio": "16:9", "resolution": "1080p", "negativePrompt": "fog"}
    assert calls[0][0] == "/models/veo-3.1-fast-generate-preview:predictLongRunning"


def test_start_video_defaults_to_background_omni(api):
    calls, responses = api
    responses.append({"id": "v1_current", "status": "in_progress"})
    data = result("generate_video", prompt="Video")
    assert calls == [
        (
            "/interactions",
            {
                "model": "gemini-omni-1.2-flash",
                "input": "Video",
                "background": True,
                "response_format": {"type": "video", "aspect_ratio": "16:9"},
            },
        )
    ]
    assert data == {
        "status": "running",
        "operation_name": "interactions/v1_current",
        "interaction_id": "v1_current",
        "model": "gemini-omni-1.2-flash",
    }


def test_omni_passes_image_video_options_and_previous_id(api, tmp_path):
    calls, responses = api
    image = tmp_path / "seed.png"
    image.write_bytes(b"seed")
    responses.append({"id": "v1_current"})
    result(
        "generate_video",
        prompt="Video",
        image_path=str(image),
        resolution="1080p",
        duration="5s",
        aspect_ratio="9:16",
        previous_interaction_id="v1_previous",
    )
    body = calls[0][1]
    assert body["input"] == [
        {"type": "image", "data": "c2VlZA==", "mime_type": "image/png"},
        {"type": "text", "text": "Video"},
    ]
    assert body["response_format"] == {"type": "video", "aspect_ratio": "9:16", "resolution": "1080p", "duration": "5s"}
    assert body["previous_interaction_id"] == "v1_previous"


def test_wait_video_times_out_with_running_operation(api, monkeypatch):
    calls, responses = api
    responses.extend([{"name": "operations/123"}, {"done": False}])
    clock = iter([10, 10, 10, 11])
    monkeypatch.setattr(mcp.time, "monotonic", lambda: next(clock))
    monkeypatch.setattr(mcp.time, "sleep", lambda seconds: None)
    data = result("generate_video", prompt="Video", model="veo-3.1-fast-generate-preview", wait=True, timeout_seconds=1)
    assert data["timed_out"] is True
    assert data["status"] == "running"
    assert calls[1] == ("/operations/123", None)


def test_wait_omni_polls_until_completed_and_saves_video(api, monkeypatch):
    calls, responses = api
    responses.extend(
        [
            {"id": "v1_current", "status": "in_progress"},
            {"id": "v1_current", "status": "requires_action"},
            {
                "id": "v1_current",
                "status": "completed",
                "steps": [{"content": [{"type": "text", "text": "ignored"}, {"type": "video", "data": "dmlkZW8="}]}],
            },
        ]
    )
    monkeypatch.setattr(mcp.time, "sleep", lambda seconds: None)
    data = result("generate_video", prompt="Video", wait=True)
    assert [path for path, _ in calls] == ["/interactions", "/interactions/v1_current", "/interactions/v1_current"]
    assert data["status"] == "done"
    assert data["interaction_id"] == "v1_current"
    assert Path(data["files"][0]).read_bytes() == b"video"


@pytest.mark.parametrize(
    ("provider_status", "status"),
    [
        ("in_progress", "running"),
        ("requires_action", "running"),
        ("failed", "failed"),
        ("cancelled", "failed"),
    ],
)
def test_omni_status_accepts_bare_id(api, provider_status, status):
    calls, responses = api
    responses.append({"id": "v1_current", "status": provider_status})
    data = result("video_status", operation_name="v1_current")
    assert calls == [("/interactions/v1_current", None)]
    assert data == {"status": status, "operation_name": "interactions/v1_current", "interaction_id": "v1_current"}


VIDEO_URI = "https://storage.googleapis.com/video"


@pytest.mark.parametrize(
    "outputs",
    [
        {"steps": [{"content": [{"type": "video", "uri": VIDEO_URI}]}]},
        {"outputs": [{"type": "video", "uri": VIDEO_URI}]},
        {"output_video": {"uri": VIDEO_URI}},
    ],
)
def test_omni_status_downloads_video_from_supported_response_shapes(api, outputs):
    calls, responses = api
    responses.extend([{"status": "completed", **outputs}, b"video"])
    data = result("video_status", operation_name="interactions/v1_current")
    assert calls == [("/interactions/v1_current", None), (VIDEO_URI, None)]
    assert data["status"] == "done"
    assert Path(data["files"][0]).read_bytes() == b"video"


def test_video_status_saves_inline_and_downloaded_samples(api):
    calls, responses = api
    uri = "https://generativelanguage.googleapis.com/download/v1beta/files/123:download?alt=media"
    responses.append(
        {
            "done": True,
            "response": {
                "generateVideoResponse": {
                    "generatedSamples": [{"video": {"uri": uri}}, {"video": {"bytesBase64Encoded": "bXAz"}}]
                }
            },
        }
    )
    responses.append(b"downloaded")
    data = result("video_status", operation_name="operations/123")
    assert data["status"] == "done"
    assert calls == [("/operations/123", None), (uri, None)]
    assert Path(data["files"][0]).read_bytes() == b"downloaded"
    assert Path(data["files"][1]).suffix == ".mp4"


@pytest.mark.parametrize(
    "operation", ["https://example.com", "//example.com", "a/../b", "/a", "a/%2e%2e/b", "a\\b", "a/./b", "a?b"]
)
def test_video_operation_rejects_unsafe_paths(api, operation):
    calls, _ = api
    assert call("video_status", operation_name=operation)["isError"] is True
    assert calls == []


@pytest.mark.parametrize(
    "url", ["http://generativelanguage.googleapis.com/file", "file:///secret", "ftp://example.com/file"]
)
def test_video_download_rejects_non_https(api, url):
    calls, _ = api
    with pytest.raises(mcp.ToolError, match="HTTPS"):
        mcp.Client(KEY).download(url)
    assert calls == []


@pytest.mark.parametrize(
    ("url", "expected"),
    [
        ("https://storage.googleapis.com/file", KEY),
        ("https://googleapis.com.example.com/file", None),
        ("https://example.com/file", None),
    ],
)
def test_video_redirect_only_retains_key_for_google_hosts(url, expected):
    original = Request(transport.API_BASE)
    original.add_unredirected_header("X-goog-api-key", KEY)
    redirected = transport.GoogleRedirect(KEY).redirect_request(original, None, 302, "", {}, url)
    assert redirected is not None
    assert redirected.get_header("X-goog-api-key") == expected


def test_video_download_rejects_downgrade_redirect():
    original = Request(transport.API_BASE)
    original.add_unredirected_header("X-goog-api-key", KEY)
    with pytest.raises(mcp.ToolError, match="HTTPS"):
        transport.GoogleRedirect(KEY).redirect_request(
            original, None, 302, "", {}, "http://storage.googleapis.com/file"
        )


@pytest.mark.parametrize(
    ("url", "expected_url", "expected_key"),
    [
        ("https://storage.googleapis.com/file", "https://storage.googleapis.com/file", KEY),
        ("https://example.com/file", "https://example.com/file", None),
        (
            f"{transport.API_BASE}/files/video123",
            "https://generativelanguage.googleapis.com/download/v1beta/files/video123:download?alt=media",
            KEY,
        ),
    ],
)
def test_download_attaches_key_only_to_google(monkeypatch, url, expected_url, expected_key):
    requests = []

    class Opener:
        def open(self, request, timeout):
            requests.append(request)
            return io.BytesIO(b"video")

    monkeypatch.setattr(http, "build_opener", lambda *args: Opener())
    assert mcp.Client(KEY).download(url) == b"video"
    assert requests[0].full_url == expected_url
    assert requests[0].get_header("X-goog-api-key") == expected_key


def test_video_status_redacts_api_credential_in_error(api):
    _, responses = api
    responses.append({"done": True, "error": {"code": 7, "message": f"Invalid credential: {KEY}"}})
    data = result("video_status", operation_name="operations/123")
    assert data["status"] == "failed"
    assert data["error"]["code"] == 7
    assert KEY not in str(data)


@pytest.mark.parametrize(
    "error", [HTTPError(transport.API_BASE, 403, KEY, Message(), None), URLError(KEY), RuntimeError(KEY)]
)
def test_transport_errors_cannot_echo_key(monkeypatch, capsys, error):
    class Opener:
        def open(self, request, timeout):
            raise error

    monkeypatch.setenv("GEMINI_API_KEY", KEY)
    monkeypatch.setattr(http, "build_opener", lambda *args: Opener())
    data = call("list_models")
    assert data["isError"] is True
    assert KEY not in str(data)
    assert capsys.readouterr().err == ""


def test_content_passes_options_and_collects_text(api, tmp_path):
    calls, responses = api
    source = tmp_path / "input.txt"
    source.write_text("test", encoding="utf-8")
    responses.append(candidate({"text": "one"}, {"text": "two"}))
    data = result(
        "generate_content",
        prompt="Read",
        system_instruction="System",
        file_paths=[str(source)],
        response_mime_type="application/json",
        temperature=0,
    )
    body = calls[0][1]
    assert body["contents"][0]["parts"][1] == {"inlineData": {"mimeType": "text/plain", "data": "dGVzdA=="}}
    assert body["systemInstruction"] == {"parts": [{"text": "System"}]}
    assert body["generationConfig"] == {"responseMimeType": "application/json", "temperature": 0}
    assert data == {"model": "gemini-3.8-flash", "text": "one\ntwo", "usage": {"totalTokenCount": 13}}


@pytest.mark.parametrize("content", ["oversized", "credential"])
def test_content_rejects_unsafe_file_before_api(api, tmp_path, content):
    calls, _ = api
    source = tmp_path / "input.txt"
    if content == "oversized":
        with source.open("wb") as file:
            file.truncate(20 * 1024 * 1024 + 1)
    else:
        source.write_text(f"API_KEY={KEY}", encoding="utf-8")
    assert call("generate_content", prompt="Read", file_paths=[str(source)])["isError"] is True
    assert calls == []


def test_create_decision_sends_text_images_and_documents(api, tmp_path):
    calls, responses = api
    image, pdf = tmp_path / "input.png", tmp_path / "input.pdf"
    image.write_bytes(b"image")
    pdf.write_bytes(b"pdf")
    questions = {"q1": {"type": "choice", "instructions": "Pick", "criteria": {"fix": "Fix", "feature": "Feature"}}}
    answers = {"q1": {"type": "choice", "choice": "fix", "confidence": 0.9}}
    usage = {"total_input_tokens": 199}
    responses.append({"answers": answers, "usage": usage})
    data = result("create_decision", questions=questions, input_text="Read", file_paths=[str(image), str(pdf)])
    assert data == {"model": "gemini-decision-1", "answers": answers, "usage": usage}
    assert calls == [
        (
            "/decisions",
            {
                "model": "gemini-decision-1",
                "questions": questions,
                "input": [
                    {"type": "text", "text": "Read"},
                    {"type": "image", "mime_type": "image/png", "data": "aW1hZ2U=", "resolution": "medium"},
                    {"type": "document", "mime_type": "application/pdf", "data": "cGRm", "resolution": "medium"},
                ],
            },
        )
    ]


def test_create_decision_validates_questions_and_preserves_feedback(api):
    calls, responses = api
    feedback = {"block_reason": "SAFETY"}
    assert call("create_decision", questions="wrong type")["isError"] is True
    assert calls == []
    responses.append({"prompt_feedback": feedback})
    assert result("create_decision", questions={}, model="models/gemini-decision-1") == {
        "model": "gemini-decision-1",
        "answers": {},
        "usage": {},
        "prompt_feedback": feedback,
    }
