"""Decisions API consumers tested with an in-process transport fake."""

import decision_gate as gate
import pytest
from google_ai_studio_api import ApiClient, ToolError


class FakeClient(ApiClient):
    def __init__(self, response):
        super().__init__("test-credential")
        self.response = response
        self.calls = []

    def request(self, path, body=None, timeout=60):
        self.calls.append((path, body, timeout))
        if isinstance(self.response, Exception):
            raise self.response
        return self.response


def noul(value, confidence=0.95):
    return {"type": "noul", "noul": value, "confidence": confidence}


def test_screenshot_flags_and_caption(tmp_path):
    image = tmp_path / "shot.png"
    image.write_bytes(b"fixture")
    answers = {
        "blank_or_error": noul(0.5, 0.75),
        "clipped_or_overlap": noul(1, 0.74),
        "raw_debug_or_secrets": noul(0),
        "matches_caption": noul(0.1),
    }
    client = FakeClient({"answers": answers, "usage": {"total_input_tokens": 19, "total_output_tokens": 2}})
    assert gate.check_screenshot(image, "Есть кнопка", client=client) == {
        "ok": False,
        "warnings": ["blank_or_error", "matches_caption"],
        "uncertain": ["clipped_or_overlap"],
        "answers": answers,
        "tokens": 21,
    }
    [(path, body, timeout)] = client.calls
    assert (path, body["model"], timeout) == ("/decisions", "gemini-decision-1", 20.0)
    assert {"type": "text", "text": "Есть кнопка"} in body["input"]
    assert {"type": "image", "mime_type": "image/png", "data": "Zml4dHVyZQ==", "resolution": "medium"} in body["input"]
    assert body["questions"].keys() == answers.keys()
    assert body["questions"]["matches_caption"]["type"] == "noul"
    gate.check_screenshot(image, client=client)
    assert "matches_caption" not in client.calls[1][1]["questions"]


def test_pr_body_risk_signal_and_uncertain_writing():
    client = FakeClient(
        {"answers": {"has_code_jargon": noul(1, 0.7), "touches_risk_domain": noul(1), "unclear_outcome": noul(0)}}
    )
    data = gate.check_pr_body("Стало проще подтверждать оплату", "billing.md | 1 +", client=client)
    assert data is not None
    assert (data["ok"], data["warnings"], data["risk_domain"], data["uncertain"]) == (
        True,
        [],
        True,
        ["has_code_jargon"],
    )
    [(_, body, _)] = client.calls
    assert "billing.md | 1 +" in body["input"][0]["text"]
    assert len(body["questions"]) == 3


@pytest.mark.parametrize(
    ("risk", "areas", "ui", "simple", "route"),
    [
        (noul(1), noul(0), noul(0), noul(0), "architect_node"),
        (noul(0), noul(1), noul(0), noul(0), "architect_node"),
        (noul(0), noul(0), noul(1), noul(0), "ordinary_worker"),
        (noul(0), noul(0), noul(0), noul(1), "simple_mechanical"),
        (noul(0, 0.6), noul(0), noul(0), noul(1), "escalate_orchestrator"),
        (noul(0), noul(0), noul(0), noul(0), "escalate_orchestrator"),
        (noul(0), noul(0), noul(1), noul(1), "escalate_orchestrator"),
    ],
)
def test_triage_routes_in_one_request(risk, areas, ui, simple, route):
    flags = {"risk_domain": risk, "multi_area_or_contract": areas, "complex_ui_state": ui, "simple_mechanical": simple}
    answers = {f"{index}_{flag}": value for index in (1, 2) for flag, value in flags.items()}
    client = FakeClient({"answers": answers})
    result = gate.triage_batch(["Первый", "Второй"], client=client)
    assert result is not None
    assert [row["item"] for row in result] == ["Первый", "Второй"]
    assert [row["route"] for row in result] == [route, route]
    assert result[0]["flags"]["simple_mechanical"] is (simple["noul"] >= 0.5)
    [(_, body, _)] = client.calls
    assert body["questions"].keys() == answers.keys()


def test_classification_filters_low_confidence_and_unexpected_choices():
    client = FakeClient(
        {
            "answers": {
                "1": {"type": "choice", "choice": "fix", "confidence": 0.75},
                "2": {"type": "choice", "choice": "feature", "confidence": 0.74},
                "3": {"type": "choice", "choice": "other", "confidence": 1},
            }
        }
    )
    assert gate.classify_tickets(["Баг", "Кнопка", "Разное"], client=client) == {
        "Баг": "fix",
        "Кнопка": "unknown",
        "Разное": "unknown",
    }
    [(_, body, _)] = client.calls
    assert body["questions"]["2"]["type"] == "choice"
    assert set(body["questions"]["2"]["criteria"]) == {"feature", "fix", "arch_debt", "arch_gate"}


@pytest.mark.parametrize("failure", [ToolError("failure"), TimeoutError(), {"prompt_feedback": {"block_reason": "X"}}])
def test_unavailable_api_is_soft(failure, capsys):
    client = FakeClient(failure)
    assert gate.check_pr_body("Описание", client=client) is None
    assert gate.main(["classify", "Задача"], client=client) == 3
    assert gate.main(["triage", "Задача", "--optional", "--json"], client=client) == 0
    assert capsys.readouterr().out == "null\n"


def test_missing_key_degrades(monkeypatch, tmp_path):
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.delenv("GOOGLE_API_KEY", raising=False)
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("USERPROFILE", str(tmp_path))
    assert gate.decide([], {}) is None
    assert gate.main(["triage", "Задача", "--optional"]) == 0
    assert gate.main(["triage", "Задача"]) == 3


def test_cli_checks_exit_status(tmp_path, capsys):
    body = tmp_path / "body.md"
    body.write_text("Описание", encoding="utf-8")
    client = FakeClient({"answers": {"unclear_outcome": noul(1)}})
    assert gate.main(["pr-body", "--file", str(body), "--optional"], client=client) == 1
    client.response = {"answers": {"unclear_outcome": noul(0)}}
    assert gate.main(["pr-body", "--file", str(body), "--json"], client=client) == 0
    assert '"ok": true' in capsys.readouterr().out
    assert gate.main(["screenshot", str(tmp_path / "missing.png")], client=client) == 2
    assert gate.main(["triage"], client=client) == 2
    assert gate.main(["triage", *(["Задача"] * 51)], client=client) == 2
