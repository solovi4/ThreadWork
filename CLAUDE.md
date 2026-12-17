# ThreadWork — заметки для Claude

Electron + React приложение: Jira Cloud (netevia.atlassian.net, доска «Netevia» id 5, проект NHQ) + GitLab (git.netevia.dev через `glab`) + агенты Claude Code + Tempo. Репозиторий: личный форк https://github.com/solovi4/ThreadWork (`origin`), ветка `main`, папка `D:\work\ThreadWorkSolo`. Основной репозиторий — https://github.com/anna933/ThreadWork (`upstream`): изменения оттуда — `git fetch upstream` и `git merge upstream/main`, только по просьбе пользователя; в `upstream` ничего не пушить.

Перед работой прочитай:
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — модули, опрос, статусы MR, запуски Claude.
- [docs/DECISIONS.md](docs/DECISIONS.md) — правила поведения, о которых договорились с пользователем, и почему. Там же журнал изменений.
- [docs/USER_GUIDE.md](docs/USER_GUIDE.md) — что видит пользователь.

## Команды (Windows, PowerShell)

PowerShell блокирует `npm.ps1` — всегда `npm.cmd`.

| Что | Команда |
|---|---|
| Тесты | `npm.cmd test` (node:test, `test/logic.test.cjs`) |
| Сборка интерфейса | `npx.cmd vite build` |
| Установщик | `npm.cmd run dist` → `release\ThreadWork Setup <версия>.exe` |
| Установка (дать пользователю одной строкой) | `Start-Process "D:\work\ThreadWorkSolo\release\ThreadWork Setup 0.1.31.exe"` |

Данные приложения: `%APPDATA%\ThreadWork\` (`settings.json`, `runs.json` — запуски и их логи, `claudeTime.json` — время Claude для Tempo, `secrets.json` — **не читать**).

## Порядок работы

- Коммиты прямо в `main`. Пушить (только в `origin`) только после явного «Да, запушь». Никогда не force-push, не трогать теги.
- Сообщение коммита: заголовок + список «Fixed: …» / «Added: …» с причиной. В конце строка `Co-Authored-By`.
- Меняется видимая функция — в том же коммите обновить `README.md` (список возможностей) и `docs/USER_GUIDE.md`; меняется правило поведения — `docs/DECISIONS.md`.
- Новая чистая логика — в `electron/logic.cjs` или `electron/prompt.cjs` с тестом в `test/logic.test.cjs`.
- После каждой сборки установщика удалять старые `release\ThreadWork Setup *.exe` и давать команду установки одной строкой в блоке `powershell`.
- Независимые задачи — параллельно (субагенты/сессии), чтобы не раздувать контекст.
- «Сделай как в X» по виду — только палитра, не новая раскладка.
- Пользователь пишет по-русски; отвечать по-русски. Про пользователя — нейтрально (они/их), пол не выводить из имени.

## Безопасность и данные пользователя

- Токены Jira/Tempo/Claude хранит приложение (safeStorage/DPAPI). Не читать их и не использовать напрямую; входы делает пользователь.
- Самому не запускать на данных пользователя реальные ревью, push, апрувы, записи в Tempo и Jira. Проверки — только read-only `glab api` / Jira, либо моки.
- Апрув MR — только после явного «Да» пользователя. Любому MR нужен хотя бы один апрув, даже если правила GitLab его не требуют.
- Разрешения агентов = разрешения Claude Code пользователя (`~/.claude/settings.json`, 17.12.2026): по умолчанию приложение не передаёт `--permission-mode` и ничего не запрещает; свои списки (`JIRA_READ_TOOLS`, `PLAN_TOOLS`, `REVIEW_TOOLS`) только добавляют. Публикацию плана и компонентов в Jira по-прежнему делает приложение — промпты просят агента в Jira не писать, чтобы не было дублей.
- Slack из приложения удалён — не возвращать.

## Подводные камни окружения

- `python` — заглушка Microsoft Store, молча ничего не делает. Скрипты правок — на node.
- Git Bash превращает аргумент `/usage` в путь `C:/Program Files/Git/usage` → запрос уходит в модель и тратит лимит. `claude -p "/usage"` запускать через `cmd /c` или PowerShell.
- Вывод `glab api` в PowerShell начинается с BOM — перед `JSON.parse` срезать `\uFEFF`.
- Часовой пояс машины GMT+2 (Europe/Kyiv); время из GitLab сравнивать через `utc()`.
- Claude Code CLI установлен через npm (`npm.cmd install -g @anthropic-ai/claude-code@latest`). Новые модели требуют свежей версии (Opus 5.5 — от 2.1.280).
- `~/.claude/settings.json`: `model: opus[1m]`, `effortLevel: high`, `autoCompactWindow: 200000` у всех моделей (снижено с 1 млн 15.12.2026 — длинные контексты съедали лимиты; копия `settings.json.bak-autocompact`).
