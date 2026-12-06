---
okf_version: "0.2"
id: 2026-12-05-kimi-turn-progress-and-failures
title: Kimi 2.9.0 failed turns / retry progress / live command output в bb
status: verified
created: 2026-12-05
verified:
  by: kimi-code
  at: "2026-12-05T21:20:00Z"
stale_after: "2027-03-05"
sources:
  - id: upstream-5357
    resource: https://github.com/MoonshotAI/kimi-code/pull/5357
    title: "fix(acp): failed turns reject session/prompt с JSON-RPC ошибкой вместо end_turn"
  - id: upstream-5417
    resource: https://github.com/MoonshotAI/kimi-code/pull/5417
    title: "fix(acp): retry progress как notice при session.notices, иначе agent_message_chunk fallback"
  - id: upstream-5525
    resource: https://github.com/MoonshotAI/kimi-code/pull/5525
    title: "fix(acp-server): live output бегущей команды status-less tool_call_update (50k cap, 250ms throttle)"
  - id: sdk-gap
    resource: node_modules/@get-bb/plugin-sdk/dist/provider-bridge-acp-next.js (0.6.138; идентично в npm 0.6.231)
    title: command.outputSnapshot требует status "in_progress" в самом update; status-less снапшоты подавляются mid-turn
  - id: wire-probe
    resource: fixtures/openai-model-double.ts + kimi-live.progress.test.ts (BB_KIMI_LIVE=1, BB_KIMI_COMMAND)
    title: Точные проводные формы сняты с живого 2.9.0 через локальный OpenAI-совместимый double
  - id: implementation
    resource: src/live-output-shim.ts, host.ts, live-output-shim.test.ts, kimi-progress.bridge.test.ts, fixtures/fake-kimi-acp.mjs
    title: Wire-шим status-less снапшотов и детерминированные regression через настоящий SDK bridge
  - id: replay-fixture
    resource: recordings/live-command-output.ndjson, fixtures-progress.test.ts
    title: Записанная live-сессия 2.9.0 (printf + sleep 5), replay через настоящий ассемблер
---

# Kimi 2.9.0: failed turns, retry progress и live command output в bb

## Проверенные версии

- kimi 2.9.0 = `/tmp/kimi-290/kimi` (изолированный бинарь, sha256 сверен в
  [br-xi4.3](2026-12-05-kimi-290-autonomous-turns-verified.md)); содержит
  #5357, #5417, #5525. Контраст — установленный 2.7.3 (`/usr/local/bin/kimi`).
- Плагин 0.2.20, SDK `@get-bb/plugin-sdk` 0.6.138 (пин сохранён; см. ниже —
  апгрейд не решает), node v22.23.1. Каждый live-прогон печатает версии.

## Проводные контракты (сняты с живого 2.9.0 через model double)

Прогон `kimi acp` против локального OpenAI-совместимого double
(`fixtures/openai-model-double.ts`; изолированный `KIMI_CODE_HOME` с
`type = "openai"` провайдером на 127.0.0.1, фейковый api_key — managed-аккаунт
и его секреты не используются):

- **#5357 failed turn**: после исчерпания попыток (`loop_control.
  max_attempts_per_step`, дефолт 10; renamed из `max_retries_per_step` в
  0.32.0 — старый ключ игнорируется) `session/prompt` отклоняется
  `{code: -32603, message: "<сообщение провайдера>", data: {code:
  "provider.api_error"}}`. Auth-ошибки — `-32000`; отфильтрованный ответ —
  `refusal`; сбой после cancel — `cancelled` (из дифа PR).
- **#5417 retry progress**: SDK НЕ advertise `clientCapabilities.
  session.notices` (фиксированный `acpClientCapabilities`, диалектного hook'а
  нет), поэтому Kimi шлёт fallback — обычный `agent_message_chunk`:
  `"\n\nModel request failed; retrying (attempt N) · in 1s · status · 503 ·
  <message>\n\n"`. В `notice`-форму (warning severity) ушёл бы только
  advertise'ящий клиент; для bb `notice` упал бы в `unhandledDeltas` →
  provider/unhandled, так что отсутствие capability — правильное состояние.
  Синтетические retry-статусы не пишутся в историю модели (проверено в PR).
- **#5525 live output**: при `clientCapabilities.terminal: false` (SDK так и
  advertise'ит) бегущая команда стримит cumulative output как
  `tool_call_update` БЕЗ поля status:
  `{sessionUpdate:"tool_call_update", toolCallId, content:[{type:"content",
  content:{type:"text", text:<cumulative>}}]}` — максимум 50k символов с
  префиксом `[…truncated]`, не чаще раза в 250 мс на call, ничего после
  tool result. Терминальный update несёт `status:"completed"`, финальный
  content и string `rawOutput`.

## Поведение SDK 0.6.138 (пин; 0.6.231 идентичен — апгрейд не нужен и не помог бы)

- Failed turn: ошибка prompt'а (не busy) → `emitSessionError` → дельта
  `provider.error {message:"Provider error", detail:<причина Kimi>,
  settlesTurn:true}` → ассемблер: `provider/error` (turn scope) +
  `turn/completed status=failed`. Путь WARNING'а «ended the turn without
  replying» не выполняется (runTurn выходит до него). Recovery-hint'ы на
  in-turn ошибках не ставятся (auth-recovery оборачивает только
  bridge-запросы). ⇒ продакшн-изменений не потребовалось, доказано тестами.
- Retry progress: fallback-чанк — обычный текст ассистента → `item.textDelta`
  → видимый «retrying» внутри turn'а до ответа. ⇒ без изменений.
- Live output: ветка `command.outputSnapshot` требует `event.status ===
  "in_progress"` в САМОМ update; status-less снапшоты проваливаются в generic
  progress path и подавляются mid-turn (`suppressedUnhandled`,
  `onlyIfNoTurn`). То же в 0.6.231 (проверено по dist npm-пакета). ⇒
  production gap, закрыт плагинным шимом.

## Fix (plugin-owned wire boundary)

`src/live-output-shim.ts` — self-contained `node -e` нормализатор на launch
spec (по прецеденту busy/fs-write шимов; роутинг — общий `src/launch-shim.ts`).
Переписывает ТОЛЬКО `session/update`-нотификации, где
`update.sessionUpdate === "tool_call_update"`, `status` отсутствует и есть
хотя бы один text content part: добавляет `status:"in_progress"`. Дальше
работает штатная машинерия SDK: диалектный command-normalizer по-прежнему
срезает argument echo, translator эмитит `command.outputSnapshot`, ассемблер
`diffCumulativeText` превращает cumulative-снапшоты в инкрементальные
`item/commandExecution/outputDelta` — финальный output не дублируется.
Остальные байты — verbatim (fast-path по подстроке, StringDecoder, сигналы,
exit-коды — как в busy-shim). Композиция: `node -e <busy> -- node -e
<fs-write> -- node -e <live-output> -- kimi acp` — провод агента проходит
live-output шим первым, затем fs-write, затем busy. Синтезированные
fs-write-шимом update'ы всегда несут status и не затрагиваются; replay при
session/load идёт мимо translator'а (`session.model.applySessionUpdate`).
Выключатель: `BB_KIMI_LIVE_OUTPUT_SHIM=0`.

> **Аддендум (2026-12-05, br-xi4.7):** три вложенных shim-процесса
> консолидированы в один self-contained нормализатор `src/wire-shim.ts`
> (порядок трансформаций на agent-строку: live-output → fs-write → busy;
> launch spec `node -e <program> -- <flags> kimi acp`). Описанная выше
> трёхпроцессная композиция — историческая; поведение и выключатели
> сохранены, stderr ребёнка теперь дренируется. См.
> [решение](../decisions/wire-shim-inner-spawn.md) и `knowledge/log.md`.

## Quota gate — сохранён (не redundant)

#5357 даёт видимый типизированный `provider/error`, но БЕЗ recovery hint:
ни `rateLimited`, ни времени сброса на проводе нет (проверено пробником:
`data.code: "provider.api_error"`, message — текст провайдера). Quota gate —
единственный источник типизированного `rateLimited` с reset-временем (до
отправки промпта). Текст-матчинг сообщений запрещён эпиком, поэтому gate
остаётся; его тесты зелёные.

## Проверка

- RED до шима: `kimi-progress.bridge.test.ts` (режим `live-output` фейкового
  агента, формы из живого пробника) — события `[turn/started,
  turn/input/accepted, item/started, item/completed(command), …]` БЕЗ
  `item/commandExecution/outputDelta`: output виден только после завершения.
  GREEN после шима: outputDelta приходит до `item/completed`, конкатенация
  дельт === финальному `aggregatedOutput` (без дубликатов).
- Детерминированные доказательства без изменений кода: `fail-turn` → ровно
  один `provider/error` (turn scope, с причиной Kimi) + `turn/completed
  failed`, без warning'а и без фабрикованного ответа; `retry-progress` →
  retry-статус в потоке до ответа, ровно один раз.
- Unit шима (22): точная форма, lookalike-pass-through (со status, без
  content, diff-content, `tool_call`, не-session/update, не-JSON), склейка
  строк/multibyte на границе чанков, flush хвоста, stdin/stderr-прокси,
  exit-коды/SIGTERM, spawn-ошибка; обёртка — методы, maintenance-скип,
  идемпотентность, killswitch.
- Live 2.9.0 (`kimi-live.progress.test.ts`, double, source И dist): retry —
  статус виден до «Recovered.», ровно 3 запроса к double; failure — typed
  `provider/error` + failed turn, без empty-success, ровно 3 запроса
  (max_attempts_per_step=3 в изолированном конфиге); live output — outputDelta
  пришёл, пока double видел только 1 запрос (команда ещё бежала, sleep 5),
  финальный output ровно один раз. Версии печатаются.
- Replay parity: `recordings/live-command-output.ndjson` (live-запись 2.9.0,
  redacted) + `fixtures-progress.test.ts` — 4/4 через настоящий ассемблер.
- Контраст 2.7.3 (те же тесты, 309 с): все три RED с сигнатурами дефектов —
  retry: turn завершается текстом «Recovered.» БЕЗ единого retry-статуса
  (движок 2.7.3 ретраит молча, #5417 отсутствует); failure: таймаут ожидания
  `provider/error` — 2.7.3 ответил bare `end_turn` (пустой успех, #5357
  отсутствует); live output: таймаут ожидания outputDelta (#5525 отсутствует).
  Это версионный gate для rollout (br-xi4.6), не регрессия плагина.
- `npm test` — см. log.md (два baseline-падения scoped-OAuth из PR #15 не
  затронуты), `tsc --noEmit` чист, `bb plugin build` чист, bridge-наборы
  (progress/busy/fs-write/autonomous) зелёные против `dist/host.js`.

## Границы

- Ретрай-политика (число попыток, backoff, `Retry-After`) принадлежит движку
  Kimi (`loop_control.max_attempts_per_step`, дефолт 10); плагин её не
  меняет — видимость статуса обеспечивает #5417 fallback.
- `[…truncated]`-снапшоты (>50k output) обрабатываются ассемблерным
  `diffCumulativeText` (reset-флаг); отдельного live-сценария на 50k нет —
  контракт покрыт unit-формой шима и SDK-машинерией.
- In-turn auth-сбой (`-32000`) доходит как `provider/error` с auth-сообщением,
  но без `authRequired` recovery hint (SDK не оборачивает in-turn ошибки);
  sign-in flow bb по-прежнему покрывается maintenance/handshake путями.
- 2.7.3: все три поведения отсутствуют upstream; rollout требует 2.9.0
  (br-xi4.6). Совместимость шима со старыми версиями: status-less update'ы
  2.7.3 (argument snapshots) получают `in_progress` — поведение SDK для них
  не меняется (echo срезается в обоих путях), покрыто composition-тестами.
- Upstream-кандидат (как busy hook и fs-write turn-attribution): SDK мог бы
  принимать status-less command output сам (или Kimi мог бы слать
  `status:"in_progress"` в live-снапшотах) — тогда шим удаляется.
