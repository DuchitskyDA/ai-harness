# Глобальная оснастка

Каталог `harness/` этого репозитория разворачивается как `~/.harness` — не
копией, а ссылкой на клон (её создаёт установщик): через `~/.harness`
доступны хуки, политика и исходники сводов и ролей. Claude Code и Codex
используют общий процесс. Эпики хранятся в файлах `epic.md` в каталоге спек,
модели и effort для ролей описывает POLICY, «Роли и модели».

Состав: `install.py` — единственный установщик (бэкап с манифестом,
`install_files.py`, `install_dependencies.py`, `hook_spec.py`, `install_repo.py`),
`validate_install.py` — read-only сверка, `hooks/` — четыре скрипта на шести событиях
(SessionStart, Notification, Stop, UserPromptSubmit, SessionEnd), `core/` и
`build_core.py` — исходники и сборка сводов и ролей, `POLICY.md` — полная политика,
`presets/` — локальный pre-commit проектов (свой README), `ui/` — стенды и карта
продукта. Защита — штатный auto mode
Claude Code: правила владельца в `autoMode.soft_deny` шаблона, в `hard_deny` одна
заглушка, поэтому любой запрет снимается «да» владельца.

Ниже — установка на macOS. На Windows шаги те же; различия названы отдельно в
конце каждого раздела.

## 1. Предпосылки

| Что | Зачем | Проверка |
|---|---|---|
| git | worktree для исполнителя, локальные проверки Git | `git --version` |
| Python 3.11+ | `install.py` читает `tomllib`, он появился в 3.11 | `python3 --version` |
| Claude Code CLI | сам хост; установщик берёт из `claude auto-mode defaults` встроенные правила | `claude --version` |
| Node.js + npm | пакет `harness/ui`, Playwright MCP | `node --version` |
| pytest | тесты оснастки | `python3 -m pytest --version` |

Хуки прописываются под ОС: на Windows `python`, на
macOS `python3`, поэтому отдельный `python` на macOS не нужен.

## 2. Установка оснастки

Клон может лежать где угодно, в том числе вне домашнего каталога (не в
`~/.harness` — это ссылка, а не клон). Установка — один вызов из корня клона:

```bash
git clone <url-форка> ~/ai-harness
cd ~/ai-harness
python3 harness/install.py      # план: печатает, что будет сделано, ничего не пишет
./install.sh                    # то же, что python3 -X utf8 -B harness/install.py --apply
```

Первым шагом `--apply` проверяет всё, что может отказать (встроенные правила
`claude auto-mode defaults`, типы в `settings.json`, конфликты скиллов, цели
записи), и до этого ничего не пишет. Затем создаёт `~/.harness` как ссылку на
`harness/` клона (symlink; на Windows без права на symlink — junction, а
существующий junction при появлении права переводится в symlink); готовая ссылка — без изменений, чужой объект или висячая ссылка по этому пути — отказ с описанием,
чужое установщик не трогает.

Установщик собирает своды из `core/` в `~/.claude/CLAUDE.md` и `~/.codex/AGENTS.md`,
а роли в `~/.claude/agents` и `~/.codex/agents`. Прежние роли оснастки снимаются.
Установщик задаёт `compact_prompt` в `~/.codex/config.toml` и копирует скиллы
в `~/.agents/skills`, на который указывает `~/.claude/skills`. Он также добавляет свои хуки в `~/.claude/settings.json` и `~/.codex/hooks.json`, снимает прежние
хуки оснастки и локальный `core.hooksPath` клона, проверяет зависимости.

Перед записью всё сравнивается с желаемым; совпало — записи нет. Изменённое и
снятое кладётся в `~/.codex/backups/harness-install-<UTC>-<id>/` вместе с
`manifest.json`, путь печатается в JSON итога. Восстановление — `SETUP.md`,
«Восстановление по бэкапу».

Языковые серверы и semgrep выключены в шаблоне; прежний `pyright-quiet@harness-local`,
если он был, установка тоже выключает. Список плагинов — `SETUP.md`.

Мод `harness-pult` (plugins/harness-local/plugins/harness-pult)
рисует в терминале CLI: полосу над вводом с исполнителями,
codex и фоновыми задачами; тост и звук при конце исполнителя (`/pult mute`
выключает звук); значки в строках инструментов (`+новый`, `риск`); плашки `**Ждёт тебя:**`,
`**Риск:**`, `**Решил за тебя:**` в ответах. Ставить не нужно: `install.py --apply`
прописывает `CLAUDE_CODE_PLUGIN_DIRS` на каталог мода в клоне, мод грузится в
каждой новой сессии. Он только рисует и уведомляет, вызовы не решает
(`POLICY.md`, «Установка и интерфейс»). Проверки мода — из основной сессии:
`claude plugin validate <каталог мода>`, `claude plugin test <каталог мода>`;
исполнителям claude CLI закрыт, им — `node --test "<каталог мода>/**/*.spec.ts"`.
Проверка на macOS после `install.py --apply`: новая сессия `claude` в клоне,
`/plugin` показывает `harness-pult` среди модов, `/pult` отвечает.
API модов в раннем доступе и меняется между версиями CLI без предупреждения;
сломанный мод CLI не роняет, а молча рисует обычный вид. Поэтому после
обновления Claude Code прогоняй `claude plugin validate` и `claude plugin test`
на каталоге мода (мод написан под 2.1.296).

Проверка после установки:

```bash
python3 -X utf8 -B ~/.harness/validate_install.py   # JSON {"ok": true, ...}, код 0
./install.sh                                        # повтор: "status": "unchanged", "backup": null
```

`validate_install.py` только читает: сверяет установленное с текущим контрактом
`install.py`. Свежесть встроенных правил autoMode для другой версии CLI
показывает живой `claude auto-mode config`.

**Windows:** то же самое, но `python` вместо `python3` и `install.ps1` вместо
`install.sh`; путь — `C:\Users\<вы>\.harness`.

## 2a. Роли

Сборка для Claude даёт профили Markdown, для Codex — TOML. Тело роли берётся
из `core/roles/`, модель и effort — из поля соответствующего рантайма. Роль
с полем только для одного рантайма ставится в него. Запуск ролей — по `POLICY.md`,
«Роли и модели».

## 3. Обновление

```bash
cd ~/ai-harness && git pull
./install.sh                    # Windows: powershell -ExecutionPolicy Bypass -File .\install.ps1
python3 -X utf8 -B harness/validate_install.py
```

## 4. Границы

Туннели владельца неприкосновенны: ни установка, ни враппер не трогают сеть,
адаптеры, маршруты, DNS и VPN-клиенты. AUP Cognition запрещает подавать на
вход ключи и креденшелы — в постановку их не включают, а дерево агент читает
сам.
