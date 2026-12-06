"""Optional local checks through the AI Studio Decisions API."""

import argparse
import json
import sys
from pathlib import Path

from google_ai_studio_api import ApiClient, ToolError, load_key

MODEL = "gemini-decision-1"
DEFAULT_CONFIDENCE = 0.75
MAX_TRIAGE_ITEMS = 50

SCREENSHOT_QUESTIONS = {
    "blank_or_error": "The screen is blank, shows an error such as 404/500, or is stuck on a loading spinner.",
    "clipped_or_overlap": "Text is clipped, elements overlap unintentionally, or the layout is visibly broken.",
    "raw_debug_or_secrets": "A stack trace, raw translation key, token, or password is visible.",
}
PR_QUESTIONS = {
    "has_code_jargon": "Before/After/Why lists file, component, function, hook, or migration names as outcomes.",
    "touches_risk_domain": "The change touches money, payments, authorization/RBAC, DB migrations, secrets, or production infrastructure.",
    "unclear_outcome": "A reader cannot tell what observable change Before/After describes.",
}
TRIAGE_QUESTIONS = {
    "risk_domain": PR_QUESTIONS["touches_risk_domain"],
    "multi_area_or_contract": "The work spans multiple areas or changes a contract between components.",
    "complex_ui_state": "The work requires implementing or changing complex interface states.",
    "simple_mechanical": "A ready example or decision makes this a straightforward mechanical edit.",
}
TICKET_CRITERIA = {
    "feature": "Add a capability or change expected behavior.",
    "fix": "Correct a defect in existing behavior.",
    "arch_debt": "Reduce existing architectural debt.",
    "arch_gate": "Resolve or enforce an architectural constraint or contract.",
}


def _client():
    return ApiClient(key) if (key := load_key()) else None


def text_block(text):
    return {"type": "text", "text": text}


def file_block(client, path, resolution):
    inline = client._inline(str(path))
    mime = inline["mimeType"]
    kind = "image" if mime.startswith("image/") else "document"
    return {"type": kind, "mime_type": mime, "data": inline["data"], "resolution": resolution}


def request_decision(client, input_blocks, questions, *, model=MODEL, timeout=20.0):
    return client.request(
        "/decisions", {"model": model, "input": input_blocks, "questions": questions}, timeout=timeout
    )


def decide(input_blocks, questions, *, client=None, timeout=20.0) -> dict | None:
    try:
        client = _client() if client is None else client
        if client is None:
            return None
        response = request_decision(client, input_blocks, questions, timeout=timeout)
    except (ToolError, OSError, json.JSONDecodeError, UnicodeError):
        return None
    if not isinstance(response, dict) or (response.get("prompt_feedback") or {}).get("block_reason"):
        return None
    return response


def _noul(claim, instructions):
    return {
        "type": "noul",
        "instructions": instructions,
        "criteria": {"true_description": claim, "false_description": f"The following does not apply: {claim}"},
    }


def _probability(value):
    if type(value) in (float, int) and 0 <= value <= 1:
        return float(value)
    return None


def _flag(answer):
    score = _probability(answer.get("noul"))
    if score is None:
        return None, 0.0
    return score >= 0.5, _probability(answer.get("confidence")) or 0.0


def _check(response, questions, confidence, *, expected_true=(), signals=()):
    if response is None:
        return None
    answers = response.get("answers") or {}
    warnings, uncertain = [], []
    for name in questions:
        flag, certainty = _flag(answers.get(name, {}))
        if flag is None or certainty < confidence:
            uncertain.append(name)
        elif name not in signals and flag != (name in expected_true):
            warnings.append(name)
    usage = response.get("usage") or {}
    tokens = sum(usage.get(key, 0) for key in ("total_input_tokens", "total_output_tokens"))
    return {"ok": not warnings, "warnings": warnings, "uncertain": uncertain, "answers": answers, "tokens": tokens}


def check_screenshot(
    image_path: Path, caption: str = "", *, client=None, confidence: float = DEFAULT_CONFIDENCE
) -> dict | None:
    try:
        client = _client() if client is None else client
        if client is None:
            return None
        blocks = [file_block(client, image_path, "medium")]
    except ToolError:
        return None
    claims = dict(SCREENSHOT_QUESTIONS)
    if caption.strip():
        blocks.insert(0, text_block(caption))
        claims["matches_caption"] = "The screenshot shows the element or state described by the caption."
    questions = {name: _noul(claim, "Judge only what is visible in the screenshot.") for name, claim in claims.items()}
    response = decide(blocks, questions, client=client)
    return _check(response, questions, confidence, expected_true=("matches_caption",))


def check_pr_body(
    body: str, diff_stat: str = "", *, client=None, confidence: float = DEFAULT_CONFIDENCE
) -> dict | None:
    text = f"PR or MR description:\n{body}"
    if diff_stat.strip():
        text += f"\n\nDiff summary:\n{diff_stat}"
    questions = {
        name: _noul(claim, "Judge the supplied PR or MR and optional diff summary.")
        for name, claim in PR_QUESTIONS.items()
    }
    response = decide([text_block(text)], questions, client=client)
    result = _check(response, questions, confidence, signals=("touches_risk_domain",))
    if result is not None:
        flag, certainty = _flag(result["answers"].get("touches_risk_domain", {}))
        result["risk_domain"] = flag is True and certainty >= confidence
    return result


def _indexed_block(items):
    rows = (f"{index}. {json.dumps(item, ensure_ascii=False)}" for index, item in enumerate(items, 1))
    return text_block("\n".join(rows))


def _route(evidence, threshold):
    risk, areas, ui, simple = (evidence[name] for name in TRIAGE_QUESTIONS)
    arch_positive = [certainty for flag, certainty in (risk, areas) if flag is True and certainty >= threshold]
    simple_confirmed = simple[0] is True and simple[1] >= threshold
    ui_confirmed = ui[0] is True and ui[1] >= threshold
    all_certainty = min(certainty for _, certainty in evidence.values())
    if simple_confirmed and (arch_positive or ui_confirmed):
        return "escalate_orchestrator", all_certainty
    if arch_positive:
        return "architect_node", max(arch_positive)
    if any(flag is None for flag, _ in evidence.values()) or all_certainty < threshold:
        return "escalate_orchestrator", all_certainty
    if ui_confirmed:
        return "ordinary_worker", all_certainty
    if simple_confirmed:
        return "simple_mechanical", all_certainty
    return "escalate_orchestrator", all_certainty


def triage_batch(items: list[str], *, client=None, confidence: float = DEFAULT_CONFIDENCE) -> list[dict] | None:
    if not items:
        return []
    if len(items) > MAX_TRIAGE_ITEMS:
        raise ValueError(f"Triage accepts at most {MAX_TRIAGE_ITEMS} items")
    questions = {
        f"{index}_{name}": _noul(claim, f"Judge only numbered item {index}.")
        for index in range(1, len(items) + 1)
        for name, claim in TRIAGE_QUESTIONS.items()
    }
    data = decide([_indexed_block(items)], questions, client=client)
    if data is None:
        return None
    answers, results = data.get("answers") or {}, []
    for index, item in enumerate(items, 1):
        evidence = {name: _flag(answers.get(f"{index}_{name}", {})) for name in TRIAGE_QUESTIONS}
        route, certainty = _route(evidence, confidence)
        flags = {name: flag for name, (flag, _) in evidence.items()}
        results.append({"item": item, "route": route, "confidence": certainty, "flags": flags})
    return results


def classify_tickets(names: list[str], *, client=None, confidence: float = DEFAULT_CONFIDENCE) -> dict[str, str] | None:
    if not names:
        return {}
    questions = {
        str(index): {
            "type": "choice",
            "instructions": f"Classify only numbered ticket {index}.",
            "criteria": TICKET_CRITERIA,
        }
        for index in range(1, len(names) + 1)
    }
    data = decide([_indexed_block(names)], questions, client=client)
    if data is None:
        return None
    labels = {}
    answers = data.get("answers") or {}
    for index, name in enumerate(names, 1):
        answer = answers.get(str(index), {})
        label = answer.get("choice")
        certainty = _probability(answer.get("confidence"))
        labels[name] = (
            label if label in TICKET_CRITERIA and certainty is not None and certainty >= confidence else "unknown"
        )
    return labels


def _parser():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    screenshot = commands.add_parser("screenshot")
    screenshot.add_argument("path", type=Path)
    screenshot.add_argument("--caption", default="")
    pr_body = commands.add_parser("pr-body")
    pr_body.add_argument("--file", type=Path)
    pr_body.add_argument("--diff-stat", type=Path)
    triage = commands.add_parser("triage")
    classify = commands.add_parser("classify")
    for batch in (triage, classify):
        batch.add_argument("items", nargs="*")
        batch.add_argument("--file", type=Path)
    for command in (screenshot, pr_body, triage, classify):
        command.add_argument("--json", action="store_true")
        command.add_argument("--optional", action="store_true")
    return parser


def _read(path):
    return path.read_text(encoding="utf-8-sig")


def _run(args, client):
    if args.command == "screenshot":
        if not args.path.is_file() or not args.path.stat().st_size:
            raise ValueError("A nonempty screenshot file is required")
        return check_screenshot(args.path, args.caption, client=client)
    if args.command == "pr-body":
        body = _read(args.file) if args.file is not None else sys.stdin.read()
        if not body.strip():
            raise ValueError("A PR or MR description is required")
        diff_stat = _read(args.diff_stat) if args.diff_stat is not None else ""
        return check_pr_body(body, diff_stat, client=client)
    from_file = _read(args.file).splitlines() if args.file is not None else []
    items = [item.strip() for item in [*args.items, *from_file] if item.strip()]
    if not items:
        raise ValueError("At least one item is required")
    batch = triage_batch if args.command == "triage" else classify_tickets
    return batch(items, client=client)


def main(argv=None, client=None) -> int:
    args = _parser().parse_args(argv)
    try:
        result = _run(args, client)
    except (OSError, ValueError) as error:
        print(str(error), file=sys.stderr)
        return 2
    if result is None:
        if args.json:
            print("null")
        print("Decisions API unavailable", file=sys.stderr)
        return 0 if args.optional else 3
    print(json.dumps(result, ensure_ascii=True, indent=None if args.json else 2))
    return int(isinstance(result, dict) and result.get("ok") is False)


if __name__ == "__main__":
    raise SystemExit(main())
