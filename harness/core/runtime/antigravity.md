## Рантайм

- `install.py` ставит `~/.gemini/config/hooks.json`. `SessionStart` автоматически добавляет в контекст `conversationId` и индексы `LESSONS.md`. Для строки `session:` и `metrics.py` бери `conversationId` из карточки старта.
- `PreToolUse` проверяет команды `run_command` по запретам владельца. Режимы прав T3 и правила ядра действуют для всех инструментов.
- Если в проекте нет `AGENTS.md` и `GEMINI.md`, прочитай `CLAUDE.md`, если он есть.
- Роли оснастки запускай только через T3 `delegate_task` по POLICY «Роли и модели» (не используй `invoke_subagent`, `swarm` и `run_workflow`), в том числе `researcher` (`gemini-4-hydrogen` `low`) и `auditor` (`gemini-4-hydrogen` `medium`) в `antigravity`. Для дочерних ролей Antigravity опускай `runtimeMode`, чтобы наследовался `full-access` оркестратора без запросов подтверждений на файлы вне workspace и команды.
- Локальный `docker run` и сервис compose делегируй Codex-исполнителю: для автоматической уборки контейнеров нужен `SessionEnd`. Antigravity пока не поддерживает это событие.
- После `git push` в репозиторий с GitHub Actions: если есть PR в T3 Code, следи за чеками через `watch_pull_request`; иначе запускай `python -X utf8 -B ~/.harness/ci_watch.py --cwd <репо>` с `IsDaemon: true`, чтобы T3 не держал ход открытым.
- Перед отдачей хода владельцу (вопрос или итог) проверь `manage_task` (`list`) и останови (`kill`) все ненужные или подвисшие фоновые `run_command`: любая активная команда без `IsDaemon: true` удерживает тред T3 в `Working` и блокирует ввод.
