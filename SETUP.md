# Установка на новую машину

Полный список того, что нужно поставить и настроить, чтобы сетап заработал
на второй машине без угадывания. Две дорожки — macOS и Windows; общая часть
одна для обеих.

## Общая часть

```bash
git clone https://github.com/DuchitskyDA/ai-harness ~/work/ai-harness
cd ~/work/ai-harness
```

На Windows:

```powershell
git clone https://github.com/DuchitskyDA/ai-harness $HOME\work\ai-harness
cd $HOME\work\ai-harness
```

Дальше по ОС:

* **macOS** — `./install.sh`
* **Windows** — `powershell -ExecutionPolicy Bypass -File .\install.ps1`

Оба скрипта делают один вызов `harness/install.py --apply`: своды, роли, скиллы,
слияние `claude/settings.example.json` с `~/.claude/settings.json`, ссылка
`~/.harness` и зависимости (Playwright). Без `--apply`
`install.py` только печатает план. Что именно ставится — см. [README.md](README.md) и [документацию оснастки](harness/README.md).

### Восстановление по бэкапу

Каждый запуск, который что-то заменил или снял, оставляет бэкап в
`~/.codex/backups/harness-install-<UTC>-<id>/` и печатает его путь (поле `backup` в
JSON итога, при ошибке — строка `install: backup: ...`). В `manifest.json` бэкапа
перечислены операции:

* `kind: file` или `dir` — прежнее содержимое лежит по пути `backup`; вернуть —
  скопировать его на место `path` (для каталога — удалить текущий и скопировать
  каталог целиком);
* `kind: link` — на месте `path` была ссылка на `target`; вернуть — удалить
  текущий объект и создать ссылку заново (`New-Item -ItemType SymbolicLink` на Windows,
  без Developer Mode — `-ItemType Junction`; `ln -s` на macOS);
* `kind: git-config` — `path` — клон, `values` — прежние значения локального
  `core.hooksPath`; вернуть — `git -C <клон> config --local core.hooksPath <значение>`.

Файлы, которых до запуска не было, в бэкап не попадают: вернуть — удалить их.

Автоматического отката нет. Повторный `install.py --apply` после сбоя доводит
установку без дублей.

## Плагины Claude Code

Ставятся неинтерактивно из терминала, без слэш-команд:

```bash
claude plugin marketplace add anthropics/claude-plugins-official
claude plugin marketplace add anthropics/claude-code
claude plugin install <имя>@<маркетплейс>
```

### Включённые (ставить и оставить включёнными)

| Плагин | Маркетплейс | Зачем |
|---|---|---|
| `context7` | `claude-plugins-official` | документация библиотек |
| `claude-security` | `claude-plugins-official` | глубокий скан безопасности |
| `duckdb-skills` | `claude-plugins-official` | аналитика по данным и логам |
| `exa` | `claude-plugins-official` | семантический поиск и первоисточники |
| `warp` | `claude-code-warp` (github warpdotdev/claude-code-warp) | интеграция с терминалом Warp |

`cc-plugin-you-should-know@builtin` встроен в Claude Code, ставить его не нужно — шаблон его только включает.

```bash
claude plugin install context7@claude-plugins-official
claude plugin install claude-security@claude-plugins-official
claude plugin install duckdb-skills@claude-plugins-official
claude plugin install exa@claude-plugins-official
claude plugin marketplace add warpdotdev/claude-code-warp
claude plugin install warp@claude-code-warp
```

### Выключенные

Ставить их не обязательно: шаблон держит их выключенными, `install.py --apply` пишет
`false` в `enabledPlugins`. Поставить, чтобы включать по необходимости, — так же
`claude plugin install <имя>@<маркетплейс>`.

| Плагин | Почему выключен |
|---|---|
| `firecrawl` | нужен ключ `FIRECRAWL_API_KEY`, до него бесполезен; ~1266 токенов на сессию впустую |
| `sentry` | нужна авторизация и проект в Sentry |
| `mcp-server-dev` | нужен только когда пишешь свой MCP; ~502 токена на сессию впустую |
| `typescript-lsp`, `pyright-lsp` | языковые серверы держали CPU и память в каждой живой сессии; прежний `pyright-quiet@harness-local` установка тоже выключает |
| `semgrep`, `security-guidance` | хуки на каждой правке; безопасность — `claude-security` по запросу |
| `superpowers` | прежний конвейер, заменён оснасткой |

Итоговый набор должен совпадать с `enabledPlugins` в `claude/settings.example.json`:
`install.py --apply` сливает эти значения в `~/.claude/settings.json`, поэтому
включать и выключать плагины из шаблона руками не придётся.

## Внешние инструменты

Плагины сами по себе ничего не делают без внешних бинарей.

### Уже должны быть в работе (без них харнесс не соберётся)

`node`, `python` ≥ 3.12, `uv`, `git`, `gh`, `glab`, `ripgrep` (`rg`). Для ролей Codex
(`~/.harness/codex.py`) — CLI `codex` на PATH и вход в него.

### Языковые серверы

Не нужны: LSP-плагины выключены. Если включаешь `typescript-lsp` для проекта — глобально
нужен `typescript-language-server` и `typescript@5` (TypeScript 7 без `lib/tsserver.js`
сервер не поднимает); для `pyright-lsp` — `pyright` и `pyrightconfig.json` с
`{"venvPath": ".", "venv": ".venv"}` в корне проекта. Сессию открывай в корне проекта:
сервер поднимается от каталога сессии.

### duckdb (для `duckdb-skills`)

* macOS: `brew install duckdb`
* Windows: `winget install --id DuckDB.cli`

### pytest (тесты оснастки и python-проектов)

* macOS: `uv tool install pytest` — системный python отдаёт
  `externally-managed-environment` (PEP 668) и `pip install` там не проходит.
* Windows: `pip install pytest`

Проверка: `pytest --version`.

## Переменные окружения

Обязательны на обеих ОС, но особенно критичны на Windows: без них вывод
python с кириллицей падает с `UnicodeEncodeError` в кодировке `cp1251`.

* `PYTHONUTF8=1`
* `PYTHONIOENCODING=utf-8`

### macOS

Добавить в `~/.zshrc`:

```bash
export PYTHONUTF8=1
export PYTHONIOENCODING=utf-8
```

Затем `source ~/.zshrc` или перезапустить терминал.

### Windows

```powershell
[Environment]::SetEnvironmentVariable('PYTHONUTF8', '1', 'User')
[Environment]::SetEnvironmentVariable('PYTHONIOENCODING', 'utf-8', 'User')
```

Применяется в новых терминалах/процессах; уже открытые — перезапустить.

### Ключ Google AI Studio для MCP

1. Создай API-ключ в [Google AI Studio](https://aistudio.google.com/apikey).
2. Сохрани ключ одной строкой в `~/.gemini/ai_studio_api_key`. На Windows путь начинается с `%USERPROFILE%`, на macOS — с домашнего каталога. Если среда запуска MCP уже передаёт переменную `GEMINI_API_KEY`, отдельный файл не нужен.
3. Примени установку оснастки и перезапусти клиент MCP. Вызови `ai_studio_list_models`, чтобы проверить доступ.

Сервер ищет ключ по порядку в `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `~/.gemini/ai_studio_api_key` и `~/.harness/secrets.env`. В `secrets.env` поддерживаются обе переменные. Храни ключ локально и ограничь доступ к файлу своей учётной записью.

## Особенности Windows

* **PATH для pip-скриптов.** Каталог `%APPDATA%\Python\Python3XX\Scripts` нужно
  добавить в PATH — иначе не находятся скрипты, поставленные `pip install --user`
  (например `pytest`).
* **Ссылки без прав администратора.** `~/.harness`, `~/.claude/skills` и
  `~/.gemini/config/skills` установщик создаёт как symlink. На Windows без права на symlink
  (нет Developer Mode) установщик создаёт junction. Файлы кладёт копиями. После обновления репозитория
  своды, роли и скиллы приезжают повторным `install.py --apply`.
* **Ловушка с `bash`.** `CreateProcess` ищет `bash` сначала в `System32`, где
  лежит обёртка WSL, а она падает при попытке что-то смонтировать. Поэтому в
  тестах путь к `bash` определяется проверкой реального запуска, а не через
  `shutil.which`.

## Codex

`install.py --apply` собирает `~/.codex/AGENTS.md` из `harness/core/` и роли
Codex в `~/.codex/agents/` из `harness/core/roles/`. В `~/.codex/config.toml`
`compact_prompt` заменяется телом раздела `## Compact Instructions` из `harness/core/core.md`.
Установщик также обновляет запись Playwright MCP проектов со стендами, правила памяти и доверие хукам.
`auto_review.policy` — штатная политика
судьи Codex (копия `harness/codex-guardian-policy-<версия>.md`) и за ней правила владельца
из `autoMode` шаблона; `memories.generate_memories` и `memories.use_memories` = `false`;
доверие хукам оснастки в `[hooks.state]`. В `~/.codex/hooks.json` ставятся хуки оснастки на
SessionStart, PostToolUse, UserPromptSubmit, Stop и SessionEnd, прежние снимаются, чужие хуки
остаются.

Для запуска ролей нужен CLI `codex` с выполненным входом. Порядок запуска описан в
`harness/POLICY.md`, «Роли и модели».

## Подключить модель

Для оркестратора Antigravity установщик собирает `~/.gemini/GEMINI.md` из ядра,
`runtime/antigravity.md` и `model/google.md`. Параметры провайдера T3 и запуск
дочерних ролей описаны в `harness/POLICY.md`, «Роли и модели».

Остальные модели вне Claude и OpenAI работают в T3 через провайдер OpenCode (`opencode`,
модели `opencode-go/<id>`). Провайдер и ключ OpenCode владелец подключает в T3 сам.
Правила оснастки OpenCode получает из глобального файла `~/.config/opencode/AGENTS.md`:
ядро, хвост `runtime/opencode.md` и хвосты моделей.

1. Хвосты моделей перечислены в `harness/core/ext.json`: `{"opencode": {"tails": [...]}}`.
   Для нового вендора создай хвост в `harness/core/model/` и добавь его имя.
2. После слияния запусти `python -X utf8 -B harness/install.py --apply` из корня
   репозитория (на macOS — `python3`, как в `install.sh`). Установщик перепишет
   `~/.config/opencode/AGENTS.md`; `opencode.jsonc` и плагины не трогает.
3. Защита OpenCode — `permissions` в `~/.config/opencode/opencode.jsonc` и правила ядра.

## Раскладка скиллов

Единственный источник скиллов — `~/.agents/skills`. Скиллы поставки лежат там
копиями (с ресурсами). `~/.claude/skills` и `~/.gemini/config/skills` ссылаются на этот каталог
(symlink, на Windows без права на symlink — junction). Чужие скиллы в
`~/.agents/skills` сохраняются; если `~/.claude/skills` — настоящий каталог,
его скиллы переносятся в канонический, а конфликт имён останавливает установку
до записи. Если на месте `~/.gemini/config/skills` уже есть каталог или ссылка
на другой каталог, установщик сохраняет их в бэкапе перед заменой.
`harness/validate_install.py` сверяет копии с репозиторием и обе ссылки.

## Рабочие проекты

Установщик пишет в пользовательские каталоги (`~/.claude`, `~/.codex`, `~/.gemini`,
`~/.config/opencode`, `~/.agents`, `~/.harness`) и в каталог зависимостей. В рабочие репозитории он ничего не раскатывает — их `CLAUDE.md`,
`AGENTS.md`, `.claude/` и git-хуки остаются под управлением самих проектов.

## Что обязан сделать человек руками

Ничего из этого не автоматизируется:

1. **Авторизация `exa`** — в сессии Claude Code выполнить `/mcp`, выбрать `exa`,
   пройти OAuth в браузере.
2. **Ключ Firecrawl** — получить `FIRECRAWL_API_KEY`, вписать в `~/.claude/settings.json`,
   при необходимости включить плагин обратно.
3. **Секреты в `settings.json`** — токены MCP и прочие локальные значения:
   установщик сливает только ключи шаблона и сохраняет остальное содержимое файла.
4. **Перезапустить Claude Code** — чтобы подхватились скиллы, плагины и MCP.

## Проверка, что всё встало

| Команда | Ожидаемый результат |
|---|---|
| `claude plugin list` | включённые плагины из списка выше; поставленные выключенные — `disabled` |
| `claude mcp list` | `context7`, `playwright` — `Connected`; `exa` — `Needs authentication` до шага авторизации |
| `claude auto-mode config` | `hard_deny` — одна заглушка шаблона, `soft_deny` — встроенные правила и правила владельца |
| `duckdb -c "select 42"` | `42` |
| `python -X utf8 -B harness/validate_install.py` | JSON с `"ok": true`, код 0 |
| `python -X utf8 -B harness/install.py --apply` повторно | `"status": "unchanged"` |
| `pytest --version` | версия |
| `codex --version` | версия (нужна для ролей Codex) |
| `python -c "import sys; print(sys.stdout.encoding)"` | `utf-8` |
