---
okf_version: "0.2"
---

# База знаний bb-kimi-code

Инженерные знания для разработки bb provider plugin (агент-харнесс) в этом репозитории. Правила использования корпуса — в корневом [AGENTS.md](../AGENTS.md), раздел «Использование базы знаний».

# Состояние проекта

* [Состояние репозитория bb-kimi-code](project-state.md) — что реально лежит в репозитории: provider plugin `bb-plugin-kimi-code` v0.2.21, статус проверок, открытые вопросы.

# Решения

* [ACP вместо собственного bridge](decisions/acp-over-custom-bridge.md) — Kimi Code подключается через готовый ACP-кит bb; основания из живого handshake `kimi acp`.
* [K3.2 Flash для API-key логинов — плагин дописывает модель в config.toml Kimi](decisions/k32-flash-api-key-model-config.md) — почему плагин добавляет `kimi-code/k3.2-flash` в config.toml Kimi перед model/list и запуском сессий, отвергнутые альтернативы, гарантии записи и выключатель `BB_KIMI_MODEL_CONFIG=0` (draft).
* [Внутренний spawn CLI в wire-шиме — исключение из portable-process правила](decisions/wire-shim-inner-spawn.md) — self-contained `node -e` нормализатор не может импортировать SDK; raw spawn с сохранёнными гарантиями (внешний запуск через portable-машинерию SDK, статичный argv без shell, явные сигналы/EOF, без секретов).
* [Upstream PR-план: расширение Kimi Code](roadmap/2026-10-24-kimi-code-upstream-prs.md) — семь аккуратных PR в MoonshotAI/kimi-code (typed occupancy, usage --json, plan-шаги, swarm-прогресс, secondary model, video, fork handoff) с файлами, размерами и порядком; карта исходников acp-server/agent-core-v2.

# Архитектура

* [Поверхности bb-плагина](architecture/bb-plugin-surfaces.md) — из чего состоит плагин (server/host/app/skills), где выполняется каждая часть, модель доверия и доставки.

# Контракты

* [Поддержка возможностей Kimi Code CLI](contracts/kimi-code-feature-support.md) — снимок матрицы для CLI 2.5.0–2.7.3 и plugin 0.2.20 (Kimi 2.8–2.10 и plugin 0.2.21 отдельно не перепроверялись): live-подтверждённые функции, прозрачные Kimi-side изменения, ограничения и непроверенные области.
* [Декларация провайдера](contracts/provider-declaration.md) — контракт `bb.providers.register`: capabilities, модели, env, extension kinds.
* [Протокол provider bridge](contracts/provider-bridge-protocol.md) — инварианты JSON-RPC моста: грамматика дельт v3, жизненный цикл turn/item, recovery hints.
* [Provider usage panel](contracts/provider-usage-panel.md) — отличие `provider/usage` от федеративного `provider-usage.v1`, поток через enrolled hosts и lifecycle кэша.
* [Обновление Kimi OAuth-токена для usage](contracts/kimi-oauth-refresh.md) — draft: endpoint/client_id/lock/атомарная запись по исходникам Kimi CLI, превентивный refresh и один retry после 401/403 (issue #11).

# Ранбуки

* [Проверка изменений плагина](runbooks/verify-plugin-change.md) — как проверять изменения: TDD-цикл, conformance kit, record/replay, команды `bb plugin`.

# Инциденты

* [Kimi-треды в managed worktree падали на workspace.additional_dir (.git/packed-refs)](incidents/2026-12-12-kimi-worktree-additional-directories.md) — #19: хост до bb 0.52.0 присылает Git-метаданные только как write roots, SDK пересылает их как additionalDirectories; плагин заполняет additionalDirectories существующими директориями; живая проверка не выполнена (draft).

* [Wire-шим не запускался в bb desktop: process.execPath — Electron без ELECTRON_RUN_AS_NODE](incidents/2026-12-12-kimi-electron-run-as-node.md) — v0.2.21: агент падал с «exited (code 0)» до ACP-handshake (#18); fix: ELECTRON_RUN_AS_NODE=1 в spec.env под Electron; живая проверка в desktop ещё не выполнена (draft).

* [Rollout v0.2.21 — reliability-фиксы проверены в реальном bb на Kimi 2.9.0](incidents/2026-12-05-kimi-rollout-real-bb-verification.md) — установка из git-ветки на оба хоста (2.9.0, reversible), real-bb сценарии (live output, background/file, no-turn write, retry, failed turn) зелёные; найден и исправлен background launch-title дефект; cron-steer отклоняется `-32600 turn.agent_busy` и видимо падает failed за секунды (первичный «hold» нарратив опровергнут в br-xi4.9, br-nut закрыт).

* [Kimi 2.9.0 failed turns / retry progress / live command output в bb](incidents/2026-12-05-kimi-turn-progress-and-failures.md) — #5357/#5417 работают через существующий SDK-путь (typed provider/error + failed turn; retry-статус текстом до ответа), #5525 потребовал live-output wire-шим (status-less tool_call_update → in_progress); live 2.9.0 source+dist против локального model double, replay fixture; quota gate сохранён (typed ошибки без recovery hints).

* [Автономные fs/write без открытого turn'а терялись в provider/unhandled](incidents/2026-12-05-kimi-autonomous-fs-write-visibility.md) — SDK пишет файл, но не открывает agent turn для fs/write; fix v0.2.21: fs-write wire-шим оборачивает turn-less запись в синтезированный edit tool_call, SDK мержит её в native fileChange в bounded turn'е; live 2.9.0 + replay fixture.

* [Kimi 2.9.0 стримит autonomous turns в bb; 2.7.3 — скрытые turn'ы и пустые успехи](incidents/2026-12-05-kimi-290-autonomous-turns-verified.md) — живая проверка #5447/#5586 через плагин: notification/Stop-hook/cron turn'ы приходят как одиночные нативные bb-turn'ы, промпт во время них busy-ретраится и отвечается ровно раз; на 2.7.3 те же сценарии дают фильтрацию и пустые успехи со скрытой очередью.

* [Kimi busy-отказ (-32600 turn.agent_busy) убивал turn в bb мгновенно](incidents/2026-12-05-kimi-busy-turn-agent-busy.md) — SDK ретраит только `-32003 session_busy`; fix v0.2.21: wire-шим на launch spec переводит точную форму Kimi в session_busy, bounded wait/retry SDK сохраняет turn живым, ambiguous end_turn не переотправляется.

* [Kimi background Agent запуски теряют background-семантику](incidents/2026-12-05-kimi-background-agent-status.md) — dialect игнорировал `run_in_background`; fix сохраняет флаг и thread-scoped delegation completion, не смешивая его с отдельным Kimi autonomous-turn дефектом.
* [Kimi Glob/Grep строки показывают имя инструмента или каталог вместо паттерна (#6)](incidents/2026-12-12-kimi-glob-grep-presentation.md) — kimi шлёт Glob/Grep как kind read с locations = корень поиска; SDK 0.6.271 обновляет строку, но показывает имя каталога; dialect классифицирует их как search с паттерном в title (черновик).

* [Scoped Kimi OAuth ломают health и usage](incidents/2026-11-28-kimi-scoped-oauth-usage.md) — Kimi environment-scoped credential filename против legacy hardcoded path; shared resolver читает managed `oauth.key` и configured base URL, health/usage live GREEN.

* [Kimi ACP fallback-тайтлы подхватывают system instructions bb](incidents/2026-11-24-kimi-acp-harness-titles.md) — Kimi режет prefix объединённого ACP prompt в replaceable title; outermost bridge-фильтр подавляет только harness-derived agent titles, оставляя bb title/fallback и genuine Kimi titles.

* [Shadowing бинаря kimi: «Thinking On» вместо уровней](incidents/2026-10-20-shadowed-kimi-binary.md) — bb daemon запускал старый kimi-cli 0.23.5 из Homebrew вместо Kimi Code 2.x; диагностика через bb.db и пробы.
* [kimi 2.3.0 сломал fork: session lock запрещает кросс-процессный fork живой сессии](incidents/2026-10-22-kimi-23-session-lock-breaks-fork.md) — эксклюзивный лок сессии на процесс против модели fork'а bb новым процессом; декларация сужена до `fork: "none"`, исход правила запинован в live-тесте. С 2.3.1 есть выключатель `KIMI_CODE_SESSION_LOCK=0` (fork с ним работает) — оставлен выключенным из-за риска torn-копии, см. аддендум.
* [Permission mode auto отклоняется ACP-мостом](incidents/2026-10-23-acp-bridge-rejects-auto-mode.md) — SDK acp-next бросает на bb-режиме `auto`, а декларация его обещала; сужено до `["accept-edits", "full"]` по прецеденту встроенных ACP-провайдеров bb.
* [Исчерпание квоты Kimi — пустые turn'ы](incidents/2026-11-01-kimi-quota-silent-turns.md) — acp-server отвечает на 429 пустым `end_turn` без update'ов, bb показывает бессмысленный warning; fix v0.2.15: quota gate на turn/start с типизированным `rateLimited` и временем сброса.
