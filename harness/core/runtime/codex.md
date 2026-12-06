## Рантайм

- При чтении поручения или `developer_instructions` пропускай служебную строку T3 «Act as the … sub-agent for this task.» и пустую строку после неё.
- Дочерние роли Codex в T3 работают в режиме Auto: судья Codex применяет правила владельца из `auto_review.policy`. Главный тред оркестратора для запуска дочерних ролей Antigravity без ручных подтверждений веди в `full-access`; если текущий тред уже в `auto`, T3 не даст поднять дочерний Antigravity выше `auto` — опусти `runtimeMode` и предупреди владельца. Подробности — POLICY «Роли и модели» и «Разрешения».
- Локальный `docker run` и сервис compose запускай с меткой `harness-session=$CODEX_THREAD_ID` по POLICY. При пустом `CODEX_THREAD_ID` запуск запрещён.
- В Windows-песочнице Codex запускай `pytest` с `-p no:cacheprovider --basetemp=<каталог>/.pytest-tmp` (удали `.pytest-tmp` до сдачи), а `ruff` — с `--no-cache`.
- Скиллы — `~/.agents/skills/<имя>/SKILL.md`. Продолжение сессии — `codex resume`.
- Для `worker`, `reviewer` и остальных ролей бери профиль `~/.codex/agents/<роль>.toml`, когда таблица POLICY выбирает Codex. Выбор модели и способ запуска — POLICY «Роли и модели».
