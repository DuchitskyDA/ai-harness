# AI Harness

A cross-runtime agentic engineering harness for Claude Code, Codex CLI, Antigravity/Gemini, and OpenCode. It includes a delegation workflow for T3 Code, where the orchestrator selects the runtime, model, and effort for each role.

The bundled rules and skills are written in Russian. They are a starting point for your own team's engineering process.

## What it provides

- **Shared instructions and roles.** The source of truth is [harness/core](harness/core). [build_core.py](harness/build_core.py) combines common, runtime, and model instructions and generates role profiles from the same sources.
- **Workflow and review.** The bundled skills and policy use a decision tree to route work into `simple`, `ordinary`, or `complex` lanes. They define how an orchestrator hands off implementation, requests independent review from another model vendor, and checks acceptance.
- **Sociable Boundary TDD and local quality gates.** [Presets](harness/presets/README.md) check staged changes and configure Python and TypeScript linting, formatting, and type checks.
- **UI audit and visual verification.** The [UI CLI](harness/ui/cli.mjs) uses Playwright for DOM audits and screenshots. It can compare mockups with live screens and produce local HTML reports. Create a project configuration before running it against your application.
- **Session hooks and decision support.** The hooks provide session context and track parts of the review workflow. [metrics.py](harness/metrics.py) reports workflow outcomes and supported subscription quota data. [decision_gate.py](harness/decision_gate.py) offers optional Google AI Studio checks for triage, classification, PR descriptions, and screenshot review.
- **Repeatable installation.** The installer compares the desired state before writing and backs up replaced files with a manifest. Runtime authentication and project-specific setup are configured separately.

## Quick start

Clone this repository and start in the checkout root.

```sh
git clone https://github.com/DuchitskyDA/ai-harness
cd ai-harness
```

**macOS**

```sh
python3 -X utf8 -B harness/install.py
./install.sh
```

**Windows (PowerShell)**

```powershell
python -X utf8 -B harness/install.py
.\install.ps1
```

The Python command previews the plan. The shell scripts apply it. The installer writes rules, hooks, and skills into user configuration directories and points `~/.harness` at this checkout. See [SETUP.md](SETUP.md) for what gets written, runtime setup, and backup recovery.

## Architecture

| Location | Responsibility |
|---|---|
| [harness/core](harness/core) | Shared instructions, runtime and model fragments, and role definitions |
| [harness/POLICY.md](harness/POLICY.md), [claude/skills](claude/skills) | Engineering workflow, review gates, and complexity lanes |
| [harness/hooks](harness/hooks), [harness/hook_spec.py](harness/hook_spec.py) | Runtime hook handlers and configuration |
| [harness/presets](harness/presets), [harness/ui](harness/ui) | Staged-change checks and local UI verification |
| [harness-pult](plugins/harness-local/plugins/harness-pult) | Optional Claude Code terminal UI integration |

Claude Code, Codex, and Antigravity receive generated instructions and role profiles. OpenCode receives a generated global `AGENTS.md`. T3 Code is the orchestration layer described in the policy and runtime fragments.

## Extensibility / Adding a provider (e.g. xAI Grok)

1. Add model-specific instructions in `harness/core/model/<provider>.md`, following an existing fragment. Capture conventions and constraints that agents need when using that model family.
2. To use the provider through OpenCode, add the fragment's basename to `opencode.tails` in [harness/core/ext.json](harness/core/ext.json). This registry currently selects OpenCode model fragments. OpenCode's runtime instructions come from [harness/core/runtime/opencode.md](harness/core/runtime/opencode.md).
3. Configure the provider, credentials, and model ID in the runtime and T3 Code if you use it, then rerun the installer. To support a different runtime directly, add its fragment under `harness/core/runtime/` and wire it into the installer.

The extension registry configures prompt assembly. This repository ships no Grok connector or xAI API integration.

## Running tests

Run from the checkout root with Python 3.14, Node.js 24, Git, and `jq` available. On Windows, the statusline suite also needs Git for Windows' shell. On Linux, add `--with-deps` to the Chromium install command if browser system dependencies are missing.

```sh
python -m pip install pytest PyYAML
npm ci --prefix harness/presets/ts
npm ci --prefix harness/ui
npx --prefix harness/ui playwright-core install chromium

python -X utf8 -B -m pytest harness claude .github/workflows/tests -q --ignore=harness/runtime --ignore=harness/staging
node --test "harness/presets/ts/test/*.test.mjs"
npm test --prefix harness/ui
npm test --prefix plugins/harness-local/plugins/harness-pult
```

## Requirements and limitations

- For installation, have Python, Git, and Node.js/npm on `PATH`. If Claude Code is on `PATH`, the installer also calls `claude auto-mode defaults` and merges `~/.claude/settings.json`; otherwise it skips Claude settings and installs the other runtimes. Install and authenticate the agent runtimes you intend to use separately.
- For UI verification, provision Playwright Chromium and configure your own application's front-end and stands. The public checkout contains only synthetic project fixtures for tests.
- Optional decision gates need a Google AI Studio key. GitHub and GitLab operations need their respective authenticated CLIs. To use GitHub screenshot uploads, configure your own assets repository in `harness/pr_assets.py`.

## License

MIT — see [LICENSE](LICENSE).
