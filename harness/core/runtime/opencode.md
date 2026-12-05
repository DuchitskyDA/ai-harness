## Рантайм

- Защита — разрешения в `~/.config/opencode/opencode.jsonc` и правила ядра. Хуков и судьи нет.
- В начале работы прочитай `<state>/lessons/LESSONS.md` и `<state>/lessons/projects/<проект>/LESSONS.md`. Путь `<state>` — `%LOCALAPPDATA%/harness` на Windows и `~/.local/state/harness` на macOS и Linux. Для `<проект>` возьми имя родительского каталога пути из `git rev-parse --path-format=absolute --git-common-dir`.
- Docker требует метку `harness-session=$HARNESS_SESSION` по POLICY. В OpenCode переменной `HARNESS_SESSION` нет. Не запускай локальный `docker run` и сервис compose.
- Роли и дочерние запуски — по POLICY «Роли и модели».
