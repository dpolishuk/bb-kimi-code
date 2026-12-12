---
type: Decision
title: Kimi Code подключается через готовый ACP-кит, а не через собственный bridge
description: Почему провайдер Kimi Code — это реэкспорт bb ACP bridge с launch spec, а не самостоятельная реализация протокола.
status: stable
tags: [bb, kimi, acp, decision]
generated: { by: kimi-code/k3, at: "2026-10-20T19:36:38Z" }
verified: { by: kimi-code, at: "2026-12-05T23:19:00Z" }
sources:
  - id: kimi-readme
    resource: https://github.com/MoonshotAI/kimi-code
    title: MoonshotAI/kimi-code README — Editor & IDE integration (ACP)
    author: team:moonshotai
  - id: kimi-acp-probe
    resource: Локальный пробник `kimi acp` (initialize + session/new), CLI 2.2.0, 2026-10-20
    title: Эмпирический handshake kimi acp
    author: kimi-code/k3
  - id: acp-kit
    resource: https://github.com/get-bb/bb/blob/e0f6fda5a02332bd4eb44183542a57f34f3263d7/docs/provider-plugin-api.md
    title: Provider plugin API — ACP bridge kit
    author: team:get-bb
  - id: audit-23
    resource: Свежие пробы handshake/session/new против kimi acp 2.3.0 и сверка с релиз-нотами, 2026-10-22
    title: Аудит-дельта покрытия kimi 2.3.0
    author: zcode
  - id: incident-23
    resource: knowledge/incidents/2026-10-22-kimi-23-session-lock-breaks-fork.md
    title: Инцидент session lock kimi 2.3.0 (fork живой сессии)
    author: zcode
  - id: swarm-dump
    resource: Live-дамп bb/provider-commands и bb/session-options через bridge против kimi acp 2.3.0 (thread/start без промпта), 2026-10-22; сверка с llms-full.txt moonshotai.github.io/kimi-code
    title: Полный список публикуемых команд и опций kimi acp 2.3.0
    author: zcode
---

# Решение

Плагин `bb-plugin-kimi-code` не реализует provider bridge сам: `host.ts`
реэкспортирует `experimental_acpProviderBridge` из
`@get-bb/plugin-sdk/provider-bridge/acp`, а `server.ts` передаёт
`acpLaunchSpec { command: "kimi", args: ["acp"] }` через
`experimental_bridgeOptions`.

# Основания (проверены эмпирически 2026-10-20)

- Kimi Code CLI имеет ACP-сервер: `kimi acp` (подтверждено README и
  `kimi acp --help`).[^kimi-readme]
- Пробник `initialize` к живому `kimi acp` (CLI 2.2.0) вернул:
  `loadSession: true`, `promptCapabilities: { image: true, audio: false,
  embeddedContext: true }`, `sessionCapabilities: { list, resume, close,
  delete, fork, additionalDirectories }`, authMethods: terminal login через
  `kimi login`.[^kimi-acp-probe]
- Пробник `session/new` вернул `configOptions`: `model` (kimi-code/k3,
  k3-256k, kimi-for-coding, kimi-for-coding-highspeed), `thinking`
  (category `thought_level`: low/high/max) и `mode` (default/plan/auto/yolo).
  bb ACP bridge читает модели из `configOptions` (`category === "model"`) и
  уровни рассуждения из `category === "thought_level"` — отдельный `modelCli`
  и `reasoningCli` в launch spec не нужны (проверено по коду
  `parseAcpConfigOptions` / `findAcpThoughtLevelConfigOption` в
  `@get-bb/plugin-sdk` 0.6.49–0.6.54).
- Handshake generic ACP bridge: `fork: "tip"`, `approvalEnforcedBy: "runtime"`,
  `grammarVersions: [3, 3]`, `skills.configure: true` — поэтому декларация
  заявляла `fork: "tip"` и все три permission modes. С 2026-10-22 fork сужен
  до `none`: kimi 2.3.0 ввёл session lock, ломающий кросс-процессный fork
  живой сессии — см. [инцидент](../incidents/2026-10-22-kimi-23-session-lock-breaks-fork.md);
  handshake моста при этом сужен до `none` обёрткой в `host.ts` (SDK хардкодит `"tip"`).
  С 2026-10-23 permission modes сужены до `["accept-edits", "full"]`: SDK-мост
  бросает на bb-режиме `auto` — см.
  [инцидент](../incidents/2026-10-23-acp-bridge-rejects-auto-mode.md).

# Последствия

- Совместимость с удалёнными машинами даёт сам bb: host-артефакт с bridge
  доставляется на enrolled-хосты контент-адресуемо, `kimi` должен быть
  установлен и залогинен на хосте.[^acp-kit]

# Аудит покрытия возможностей kimi (финал 2026-10-20, SDK 0.6.49)

Плагин использует entrypoint `provider-bridge/acp-next` (не `/acp`): в
опубликованных SDK 0.6.49 и 0.6.54 только acp-next публикует
`bb/provider-commands` и `bb/session-options` (`publishSessionSnapshot`) и
поддерживает регистрацию диалектов (`experimental_registerAcpDialect`).
acp-next помечен в документации bb как deprecated alias — риск при апгрейде
SDK зафиксирован в `host.ts`.

Поддержано и live-проверено против `kimi acp` 2.2.0:

- треды/turn'ы, resume, fork — conformance 17/17;
- каталог моделей и уровни thinking из `configOptions`; лестница декларации
  включает `medium` (дефолт bb при создании треда), который bridge не мапит
  на значение kimi — kimi остаётся на своём текущем уровне (дефолт high),
  в пикере он подписан «Medium (Kimi default)»;
- slash-команды kimi (`/compact`, `/status`, `/usage`, skill-команды) —
  публикуются как `bb/provider-commands` (live-тест
  `kimi-live.session-state.test.ts`);
- селектор mode (default/plan/auto/yolo) — публикуется как
  `bb/session-options` с `category: "mode"` (composer footer); plan mode
  доступен через него. С 2026-10-30 заявлен `composerActions: ["plan"]`:
  `mapPlanPromptMode` переводит `promptMode: "plan"` на `turn/start` в
  `sessionOptions.mode = "plan"`, а acp-next применяет его до `runTurn` через
  `session/set_mode`. Live-тест `kimi-live.plan-mode.test.ts` против CLI 2.3.3
  подтверждает `bb/session-options → mode.value === "plan"`;
- `/compact` — маппится на `session/prompt` "/compact";
- **tool-pайплайн**: live-проверен turn с реальным Write-инструментом
  (`kimi-live.tools.test.ts`): `item.open`/`item.close` с shape
  fileChange/command/tool доезжают, turn оседает. Важно: `turn/start` требует
  `providerThreadId` и `clientRequestId` формата `creq_` + 10 символов
  base32 — найдено отладкой по wire-дампу;
- маппинг инструментов kimi (Read/Write/Edit/Bash/WebFetch/Think →
  read/edit/execute/fetch/think) покрыт generic-классификацией — по коду
  `packages/acp-server/src/events-map.ts` в MoonshotAI/kimi-code;
- **субагенты** (инструменты `Agent`, `AgentSwarm`, kind `other`) — `Agent`
  классифицируется в delegation-строки, а `AgentSwarm` с 2026-10-28 (v0.2.12)
  отображается как **workflow** (`backgroundTask` с `WorkflowProgressSnapshot`:
  фаза `Swarm`, по задаче на каждый элемент `rawInput.items`, состояния
  `queued` → `done`/`failed`). `childRef` = toolCallId, label из
  `rawInput.description`; `AgentSwarm`: detail = число задач. Wire-шейпы
  запинены в `dialect.test.ts` по записям `BB_PROVIDER_BRIDGE_RECORD_DIR`,
  end-to-end — live-тесты `kimi-live.delegation.test.ts` и
  `kimi-live.swarm.test.ts`;
- **AskUserQuestion** мапится kimi в ACP `session/request_permission` →
  approval с вариантами ответа в bb (по коду `acp-server/src/question.ts`);
  поэтому `supportsNativeUserQuestion: false` — вопросы работают, но не как
  нативные карточки;
- установка из bb: диалект `kimi` отдаёт install-план официального скрипта
  (live: `provider/installation/status` для отсутствующего бинаря);
- sign-in статус: OAuth-файл или api_key в config.toml → health `ready`
  (live); JWT kimi не содержит email — email всегда null;
- image-ввод, embedded context; approvals внутри turn'а enforce'ит runtime
  (режимы `accept-edits`/`full`; `auto` мост отклоняет — см. инцидент 2026-10-23).

Не поддерживается (вердикт с основаниями):

- **Video-ввод** — невозможно через ACP: в `promptCapabilities` есть только
  image/audio (kimi: image true, audio false), контент-блока видео в
  протоколе нет. Это ограничение протокола, не плагина.
- **Usage/quota аккаунта** — с 2026-10-28 (v0.2.11) поддерживается напрямую:
  `readUsage` читает OAuth-токен из `~/.kimi-code/credentials/kimi-code.json`
  и запрашивает `GET https://api.kimi.com/coding/v1/usages` (read-only).
  Маппинг: `used_ratio` → `usedPercent`, `reset_time` → `resetsAt`, booster
  wallet → `cost {limitUsdCents, usedUsdCents}`. `maintenance.usage: true`.
  Токены сессии остаются доступны через `/usage` в треде.
- **Quota guard на turn/start** — с 2026-11-01 (v0.2.16): при исчерпанном окне
  (used_ratio ≥ 1 и reset в будущем) обёртка `gateQuotaExhaustedTurns` в
  host.ts отклоняет turn/start типизированной ошибкой `rateLimited` с меткой
  окна и временем сброса, не отправляя промпт в kimi. Причина: acp-server
  отвечает на 429 пустым `end_turn` без update'ов (см. инцидент
  2026-11-01-kimi-quota-silent-turns). Fail-open: эндпоинт недоступен,
  статус не ok, reset прошёл или отсутствует, таймаут 2.5 c. Отключение:
  `BB_KIMI_QUOTA_GATE=0` (в тестах — vitest.setup.ts).
- **Профили агентов** (`--agent/--agent-file`), `kimi vis`, `export` —
  CLI-фичи вне ACP.
- **MCP** — работает через собственную конфигурацию kimi (`/mcp-config`,
  config.toml), bb им не управляет.

# Аудит-дельта против kimi 2.3.0 (2026-10-22)

Свежий handshake и `session/new` против живого 2.3.0; релиз-нот новых
ACP-инструментов не содержат. Что изменилось против матрицы выше:

- handshake: `sessionCapabilities` пополнились `additionalDirectories`
  (соответствует CLI `--add-dir`), заявлены `mcpCapabilities {http, sse}` и
  `auth: {logout}`; `configOptions` не изменились (model ×4, thinking
  low/high/max, mode ×4).[^audit-23]
- **fork** — см. [инцидент 2026-10-22](../incidents/2026-10-22-kimi-23-session-lock-breaks-fork.md):
  multi-client session occupancy в 2.3.0 и есть тот лок; декларация и (с
  2026-10-22, обёртка в `host.ts`) handshake — `none`.
- **`additionalDirectories`** — gap SDK-моста: bb→bridge протокол имеет
  `additionalWorkspaceWriteRoots`, но мост шлёт агенту в `session/new` только
  `cwd`+`mcpServers` и корни не пробрасывает. Плагином не чинится (нет хука в
  setup сессии); практическое влияние не проверялось (нужен live multi-root
  turn). Кандидат в upstream-issue к get-bb/plugin-sdk.[^audit-23]
- **`auth.logout`** — kimi объявляет, SDK-клиент имеет request spec, но ни
  мост, ни bb не имеют поверхности вызова: выйти из аккаунта kimi через bb
  нельзя, только локально.[^audit-23]
- **ACP `plan/update`** — мост мапит в bb plan-steps, но kimi их не эмитит
  (в бинаре упоминаний нет): Plan-режим работает как mode, живого план-таймлайна
  от kimi в bb нет — ограничение провайдера.[^audit-23]
- **Сессии монопольны**: один kimi-session нельзя держать открытым
  одновременно в живом bb-треде и в интерактивном kimi (`-S`/`--continue`) —
  второй клиент получит occupancy-ошибку.[^incident-23]

## Дельта по swarm и secondary model (2026-10-22, live-дамп команд)

Живой дамп `bb/provider-commands` и `bb/session-options` против kimi acp
2.3.0 через наш bridge (thread/start без промпта):[^swarm-dump]

- команды: `compact`, `status`, `usage`, `mcp`, `tasks`, `help`,
  `check-kimi-code-docs`, `import-from-cc-codex`, `mcp-config`, `sub-skill`,
  `sub-skill.consolidate`, `sub-skill.review`, `update-config`, `write-goal`,
  плюс `skill:*` — против трёх (`compact`/`status`/`usage`) в аудите 2.2.0;
- session-options: только `mode` (default/plan/auto/yolo).

Вердикты:

- **Swarm-режим** (мод сессии + команда `/swarm` + прогресс-панель) — TUI/web
  -only, через ACP не экспонируется: ни mode-значения, ни `/swarm` в дампе
  команд.[^swarm-dump] При этом тул `AgentSwarm` — обычный инструмент агента:
  модель может вызвать его и в ACP-сессии (вне swarm-мода в manual — с
  approval; approval enforce'ит runtime bb); на таймлайне выглядит generic
  tool-строкой, как `Agent`. Живой turn с `AgentSwarm` не проверялся —
  вывод из документации и кода kimi-code (llms-full.txt, тул-спека).
  Delegation-отображение роя — то же возможное улучшение диалекта, что и для
  `Agent`.
- **Secondary model** (`[secondary_model]` / пул `[secondary_model.models]`,
  stable с 2.2.x) — конфигурация config.toml kimi, через ACP не управляется
  (`/secondary-model` в дампе команд отсутствует). Работает прозрачно
  kimi-стороны: пул даёт тулам `Agent`/`AgentSwarm` параметр `model`;
  настроить из bb-треда можно командой `update-config` (публикуется) или
  правкой `~/.kimi-code/config.toml`. bb-настройки плагина для пула нет —
  и не нужно: bb не владеет конфигом kimi.

## Дельта по display-name и применению reasoning (2026-10-23, live-пробы)

Ответ на вопрос «все ли опции kimi видны в bb» (пикер моделей пользователя):
полное совпадение 1:1. Проверено тремя независимыми способами против kimi
2.3.0: live `model/list` через bridge, `bb provider models kimi-code --json`
(кэш bb-core) и скриншот пикера bb.

- **Display-name дрейф kimi-стороны**: `kimi-for-coding` теперь отдаётся как
  «K2.8 Preview» (id прежний); остальные — «K2.7 Code Highspeed», «K3»
  (дефолт), «K3-256k». Имена приезжают из configOptions kimi, плагин их не
  хардкодит — переименования подхватываются пробой автоматически.
- **Per-model лестницы thinking**: K3-класс (kimi-for-coding, k3, k3-256k) —
  low/high/max; `kimi-for-coding-highspeed` — тумблер on/high («Thinking On»).
  Пикер bb рендерит probed-значения выбранной модели, поэтому у K3 видны
  ровно Low/High/Max.
- **Цепочка применения уровня**: bb принимает provider-specific id уровня
  (`bb thread spawn --reasoning-level`: «id the model lists ... or a
  provider-specific id»; `reasoningLevelSchema` — открытая строка). Мост
  (`selectAcpNativeReasoning` в acp-next) шлёт `session/set_config_option`
  со значением verbatim, если kimi сам его перечисляет
  (`acpNativeReasoningLevelToValue`), и молча опускает неизвестное (так
  «medium» остаётся no-op — kimi бежит на своём дефолте high).
- **Mode-селектор** (default/plan/auto/yolo) живёт не в пикере моделей, а в
  composer footer как session-option — тоже виден в `bb provider models`.
- **Ошибки kimi на проводе** (пробы 2026-10-23, `/tmp/probe-occupancy.mjs`,
  `/tmp/probe-auth.mjs`): auth — `-32000 "Authentication required"`,
  стандартный ACP-шейп, SDK мапит в typed recovery `authRequired` с подсказкой
  `kimi login` (`isAcpAuthRequiredResponse` + `withAcpSignInGuidance`) —
  покрыто без нас. Occupancy — `-32603 Internal error` с человеческим текстом
  в `data.details` («This session is in use by another Kimi Code process...»):
  типизированного сигнала нет, текст-матчинг запрещён правилами — typed hint
  невозможен без поддержки kimi; при этом SDK доносит `data.details` до
  пользователя (`formatAgentError`), так что причина видна как есть.
  Rate limit живьём не форсировали.

## Аудит-дельта против kimi 2.4.1 (2026-11-02, live-проба поверхности)

Сводка аудита покрытия после релизов 2.3.1–2.4.1 (чейнджлоги GitHub +
живая проба initialize/session/new на 2.4.1, без промптов).

- **ACP-поверхность не изменилась**: agentCapabilities идентичны аудиту
  2.3.x (loadSession; image true / audio false / embeddedContext true;
  session list/resume/close/delete/fork/additionalDirectories; mcp
  http/sse; auth logout). Новой функциональности, требующей диалекта, нет.
- **Модельный каталог**: + `kimi-code/k3.1-pro`,
  + `kimi-code/k3.1-pro-highspeed` (итог: kimi-for-coding «K2.8 Preview»,
  kimi-for-coding-highspeed «K2.7», k3, k3-256k, k3.1-pro,
  k3.1-pro-highspeed). Пикер плагина data-driven от configOptions/model/list —
  поддержки не требуется; per-model thinking подтверждён live-тестом моделей
  на 2.4.1 (зелёный).
- **Команды** (available_commands_update): новые встроенные
  `check-kimi-code-docs`, `import-from-cc-codex` (= /import-sessions из
  2.4.0), `mcp-config`, `sub-skill`, `sub-skill.consolidate`,
  `sub-skill.review`, `update-config`, `write-goal` — автоматически
  публикуются в composer bb, изменений плагина не нужно.
- **2.4.0, влияющее на поведение**: сессии выгружаются из памяти после 30 мин
  простоя и прозрачно резюмятся — объясняет респавн kimi-процесса на каждый
  turn в живых тредах; для плагина прозрачно (session/load). «Агент больше не
  может сам входить в Plan mode» — наш /plan клиентский (session/set_mode до
  turn), не влияет; live-тест plan-mode зелёный на 2.3.3, перепроверить на
  2.4.1 после сброса квоты.
- **2.4.x, не влияющее**: read-cap 100k символов (внутреннее агента, настройка
  config.toml `[read] max_chars`); Ctrl-O/OSC 7501//import-sessions/TUI —
  вне ACP; tower concurrency — внутреннее.
- **Fork**: 2.3.1 добавил `KIMI_CODE_SESSION_LOCK=0`; live-проба 2026-11-02
  подтверждает, что кросс-процессный `session/fork` живой сессии с ним
  работает (даже выставленный только форкающему процессу). Решение
  `fork: "none"` остаётся — причины и условия возврата в
  [аддендуме инцидента](../incidents/2026-10-22-kimi-23-session-lock-breaks-fork.md).
- **Канарейка 2.5.0** (следить): #4541 «queue ACP requests until startup
  completes» — вероятный фикс режима мгновенного пустого ответа (см.
  [квота-инцидент](../incidents/2026-11-01-kimi-quota-silent-turns.md));
  remote environments SSH/Docker (phase 1), merge skills across workspace
  directories — пока без ACP-поверхности.

## Матрица поддержки CLI 2.5.0–2.7.3 (снимок 2026-11-24)

Поддержка стабильных CLI 2.5.0–2.7.3 вынесена в отдельный документ:
[Поддержка возможностей Kimi Code CLI](../contracts/kimi-code-feature-support.md).
Там зафиксированы live-проверенные модели/режимы/сессии/команды, прозрачные
Kimi-side изменения, ограничения fork/Tower/SSH/predictions и непроверенный
Bedrock. Этот decision ниже сохраняет историю первоначальных аудитов.

## Erratum: generic progress Agent содержал JSON аргументов (2026-11-06)

Аудит 2.4.1 выше проверял handshake, модели и команды, но не покрывал generic
`tool_call_update`. В треде `thr_jpqnmhht9f` (события 447–449) delegation Agent
получал `item/toolCall/progress` с кумулятивным JSON `{description, prompt,
subagent_type, ...}`. В SDK 0.6.90 `extractAcpToolCallOutputText` отправлял этот
текст в `item.progress`, а диалектный фильтр существовал только для command.

Для generic progress добавлен upstream-хук в
[get-bb/bb#6769](https://github.com/get-bb/bb/pull/6769), доступный в SDK
0.6.116. Плагин обновлён с 0.6.90 до 0.6.116 и регистрирует
`normalizeKimiToolCallEvent`: неполные снапшоты до `rawInput` и точный
`JSON.stringify(call.rawInput)` подавляются; реальные progress и terminal
JSON-result проходят. Используется `mergedCall` из SDK, отдельного глобального
state для Agent нет. RED: 2 теста падали на пропущенном JSON; GREEN:
`dialect.test.ts` 31/31. Live на отдельном бинаре **kimi 2.4.1** подтверждает
отсутствие argument JSON в исходящих bb deltas. Полный набор **78/78**
(19 файлов, включая unit и все live) зелёный отдельно на **2.4.1** и **2.5.0**.
Собранный `dist/host.js` отдельно прошёл delegation live на 2.5.0. Старые
сохранённые события в таймлайне не переписываются; исправление действует на
новые вызовы. `bb plugin build` предлагает `bb plugin types` для downgrade на
SDK 0.6.104: не выполнять его, пока bundled SDK не включает #6769 (0.6.116+),
иначе normalization-хук исчезнет.

[^swarm-dump]: Live-дамп provider-commands/session-options против kimi acp 2.3.0 (in-process bridge, thread/start без промпта), 2026-10-22; сверка с llms-full.txt moonshotai.github.io/kimi-code

[^audit-23]: Свежие пробы handshake/session/new против kimi 2.3.0 и сверка с релиз-нотами, 2026-10-22
[^incident-23]: Инцидент session lock, 2026-10-22

[^kimi-readme]: MoonshotAI/kimi-code README
[^kimi-acp-probe]: Локальный пробник kimi acp, 2026-10-20
[^acp-kit]: Provider plugin API — ACP bridge kit
