---
okf_version: "0.2"
id: 2026-12-05-kimi-busy-turn-agent-busy
title: Kimi busy-отказ (-32600 turn.agent_busy) убивал turn в bb мгновенно
status: verified
created: 2026-12-05
verified:
  by: kimi-code
  at: "2026-12-05T23:19:00Z"
stale_after: "2027-03-05"
sources:
  - id: sdk-busy-check
    resource: node_modules/@get-bb/plugin-sdk/dist/provider-bridge-acp-next.js (0.6.138, isSessionBusyError; идентично в npm 0.6.231)
    title: SDK ретраит prompt только на -32003 + data.reason="session_busy"
  - id: kimi-probe
    resource: kimi-live.busy.test.ts (BB_KIMI_LIVE=1, kimi 2.7.3)
    title: Живой пробник — конкурентный prompt отклонён -32600 + data.code="turn.agent_busy" за миллисекунды
  - id: implementation
    resource: src/wire-shim.ts, host.ts, wire-shim.test.ts, kimi-busy.bridge.test.ts, fixtures/fake-kimi-acp.mjs
    title: Wire-нормализатор на границе launch spec и regression-покрытие через настоящий SDK bridge
  - id: upstream-contract
    resource: https://github.com/MoonshotAI/kimi-code/pull/5447
    title: Kimi PR #5447 сохраняет контракт busy-отказа -32600/data.code
  - id: cron-reread
    resource: bb thread log thr_h4pa94xrv5 --json --all (1534 события) + engine wire.jsonl session_6e05de03
    title: Персистентные bb-события cron-steer'ов — reject + видимый failed за 8.4/10.3 с (br-xi4.9)
---

# Kimi busy-отказ (-32600 turn.agent_busy) убивал turn в bb мгновенно

## Симптом

Когда bb отправлял `turn/start`, пока у Kimi активна autonomous/background-работа
(фоновые Agent-задачи, скрытые notification-turns — см. границы в
[инциденте background-статуса](2026-12-05-kimi-background-agent-status.md)),
Kimi отклонял промпт ошибкой, и turn в bb умирал мгновенно: input помечался
accepted, ответа не было, пользователь видел голый provider.error и вынужден
был повторять промпт вручную, пока фоновая работа не завершится.

## Причина

Kimi 2.7.3 отвечает на `session/prompt` занятой сессии JSON-RPC ошибкой
`{code: -32600, message: "Invalid request: another turn is already in
progress", data: {code: "turn.agent_busy"}}` (живой пробник 2026-12-05:
отказ за ~4 мс, пока другой prompt выполнялся). Запиненный SDK 0.6.138
распознаёт как busy только `-32003` + `data.reason === "session_busy"`
(`isSessionBusyError`); идентичная проверка — вплоть до последнего
опубликованного SDK 0.6.231, hook'а классификации busy в `AcpDialect` нет ни
в одной опубликованной версии. Поэтому Kimi-форма падала в общий catch
runTurn → `emitSessionError` → дельта `provider.error` (settlesTurn) с сырым
сообщением, без ожидания и без ретрая.

Структурная форма ошибки существует только на проводе bridge↔kimi: наружу
bridge отдаёт лишь message-строку, так что распознавание на уровне
обёртки bridge потребовало бы запрещённого текст-матчинга. Плагин не может
опубликовать SDK (нет npm-креденшелов), а blanket-апгрейд SDK запрещён
эпиком (регрессия reasoning discovery на 0.6.157).

## Fix (плагинная граница, SDK 0.6.138)

`src/busy-shim.ts` — нормализатор ACP-провода на процессной границе launch
spec:

- Обёртка `routeKimiLaunchesThroughBusyShim` (innermost в композиции host.ts)
  переписывает `acpLaunchSpec` в `thread/start`, `thread/resume`,
  `thread/fork`, `turn/start`, `turn/steer`:
  `command: process.execPath`, `args: ["-e", PROGRAM, "--", исходные
  command+args]`. env/cwd сохраняются; spec'и с `modelCli`/`reasoningCli`/
  `permissionCli` пропускаются (там argv собирается вне `args` — обёртка
  переупорядочила бы его); maintenance-методы (`provider/health`,
  `provider/usage`, `provider/installation/*`) НЕ переписываются — SDK
  резолвит и версионирует `command` напрямую, иначе health показывал бы node
  вместо kimi. Выключатель: `BB_KIMI_BUSY_SHIM=0`.
- Шим (`node -e`, self-contained: на enrolled hosts доставляется только
  dist/host.js, поэтому никаких файловых путей) спавнит настоящий агент,
  проксирует stdin/stderr, построчно (StringDecoder, UTF-8-безопасно)
  переписывает ТОЛЬКО error-response с `code === -32600` и
  `data.code === "turn.agent_busy"` в `-32003` + `data.reason:
  "session_busy"` (message и исходные data-поля, включая `data.code`,
  сохраняются). Остальные байты — verbatim. Сигналы проксируются ребёнку,
  exit-коды пробрасываются, EOF stdin гасит агента.

Дальше работает существующая машинерия SDK: bounded wait/retry (до 3
ретраев с quiet-ожиданием 2 с), input принимается ровно один раз, ретрай
переотправляет только явно ОТКЛОНЁННЫЙ (не поставленный в очередь) промпт,
stop/cancel проверяются в цикле. Ambiguous-случай (голый `end_turn` без
update'ов — квота/тихие отказы) — это result, а не error: он не ретраится
никогда, quota-gate остаётся отдельным механизмом. Персистентный busy после
ретраев завершается видимым `provider.error` с реальной причиной Kimi —
не generic-предупреждением «ended the turn without replying».

> **Аддендум (2026-12-05, br-xi4.7):** `src/busy-shim.ts` консолидирован
> вместе с fs-write/live-output шимами в один self-contained нормализатор
> `src/wire-shim.ts` (один `node -e` процесс на сессию вместо трёх вложенных;
> busy — последняя трансформация на agent-строку). Описанная выше механика
> busy-переписи и выключатель сохранены без изменений. См.
> [решение](../decisions/wire-shim-inner-spawn.md) и `knowledge/log.md`.

## Проверка

- RED (до реализации): `kimi-busy.bridge.test.ts` — реальный SDK bridge +
  фейковый ACP-агент (`fixtures/fake-kimi-acp.mjs`) с точной формой ошибки
  Kimi: busy×2→успех давал дельты `[session.reset, turn.open,
  input.accepted, provider.error]` без turn.boundary и ровно 1 prompt у
  агента; always-busy — тоже 1 prompt вместо 4.
- GREEN: busy×2→успех завершается `turn.boundary completed` с текстом
  агента, ровно 3 prompt и один `input.accepted`; always-busy — ровно 4
  prompt (1+3 ретрая) и видимый `provider.error` с причиной Kimi; голый
  `end_turn` — ровно 1 prompt и прежний warning; `thread/stop` во время
  quiet-ожидания — settle, ни одного prompt после stop, сессия освобождена.
- Unit шима (22): точная трансляция формы, verbatim-пасsthrough похожих
  строк (другой `data.code`, `-32000` с тем же текстом, result с
  "turn.agent_busy" в payload, не-JSON), склейка строк и multibyte-символов
  на границе чанков, flush хвоста без `\n`, проброс exit-кода/SIGTERM,
  spawn-ошибка → stderr+exit 1; обёртка — методы, maintenance-скип,
  идемпотентность, killswitch.
- `npm test`: 97 passed, 14 skipped; два старых scoped-OAuth падения
  maintenance-тестов (baseline PR #15, не связаны). `npm run typecheck` и
  `npm run build` чистые. Тот же bridge-набор зелёный против
  `dist/host.js`.
- Живой kimi 2.7.3 (`BB_KIMI_LIVE=1 npx vitest run kimi-live.busy.test.ts`):
  сырой провод — отказ `-32600`/`turn.agent_busy` на конкурентный prompt
  (контракт-гард под PR #5447); через шим — тот же отказ приходит как
  `-32003`/`session_busy` с сохранёнными message и `data.code`, а идущий
  turn завершается `end_turn` без помех.

## Границы

- Ретрай-семантика целиком принадлежит SDK: 3 ретрая, quiet-окно 2 с
  (максимум ~10 мин ожидания на ретрай при активных update'ах). Плагин её
  не расширяет и не ослабляет.
- End-to-end сценарий «bb-turn ждёт настоящий autonomous turn Kimi»
  проверяется живым сценарием в br-xi4.3; здесь закреплены провод и
  механика ретрая.
- Шим добавляет один node-процесс на сессию (~40 мс спавн). Record/replay
  (`experimental_recordProviderChildIo`) записывает IO шима = ACP-строки
  после трансляции, записи остаются валидными.

## Upstream-кандидат

Владеющий SDK (`packages/provider-bridge-acp` в get-bb/bb): вынести
распознавание busy-отказа в dialect hook (например
`AcpDialect.isSessionBusyError`), оставив `-32003 session_busy` дефолтом, и
принимать форму Kimi `-32600` + `data.code="turn.agent_busy"` в
kimi-диалекте. После публикации SDK шим можно снять, оставив декларацию в
диалекте. Материал для PR в get-bb/bb; до тех пор шим — поддерживаемая
плагинная граница, не форк кода bb.

## Аддендум 2026-12-05 (br-xi4.6 rollout): cron-turn — другой путь

> **ОПРОВЕРГНУТО (br-xi4.9, 2026-12-05):** перечитанные персистентные события
> `thr_h4pa94xrv5` показывают обратное — оба steer'а были отклонены
> `-32600 turn.agent_busy`, транслированы шимом и видимо завершились failed за
> секунды; 12-минутного молчаливого удержания не было. См. опровергающий
> аддендум ниже; текст этого аддендума сохранён как история расследования.

Real-bb проверка (thread `thr_h4pa94xrv5`, kimi 2.9.0) показала, что промпт,
отправленный во время **cron-turn'а** (bb `tell --mode steer`), НЕ получает
`-32600`-отказ: ACP-сервер Kimi ставит его в очередь (`wouldQueue` → hold) и
удерживает ответ, не присылая дальнейших `session/update`. При recurring
cron (`* * * * *`) удержанный промпт голодает за следующими cron-turn'ами
(12+ минут, engine turns 3–7 прошли, probe так и не стал `turn.prompt` в
wire.jsonl); bb-turn остаётся открытым без ошибки и без обновлений. Шим не
срабатывает — отказа нет. Это upstream-поведение движка (отличное от
reject-контракта #5447 для user/notification turn'ов); recovery — остановить
тред или удалить cron-задачу. Зафиксировано как ограничение в
[rollout-инциденте](2026-12-05-kimi-rollout-real-bb-verification.md) и в
follow-up `br-nut`.

## Аддендум 2026-12-05 (br-xi4.9): cron-turn — тот же reject-контракт, видимый failed за секунды

Перечитка персистентных событий `thr_h4pa94xrv5` (`bb thread log --json
--all`, 1534 события) опровергает аддендум br-xi4.6 выше и закрывает `br-nut`
как недействительный:

- **Steer 1** (`creq_jb2xurmehx`, «BUSY-PROBE-OK»): `client/turn/requested`
  seq 206 (+157.0 с), `turn/input/accepted` seq 207 (+157.4 с) — cron-turn
  (открыт seq 202, +155.3 с) в этот момент ещё стримил (item-дельты seq
  208–211 идут ПОСЛЕ steer'а — «нет session/update трафика» неверно).
  Затем `provider/error` seq 212 (+165.4 с) с detail
  `Invalid request: another turn is already in progress:
  {"code":"turn.agent_busy","reason":"session_busy"}` — исходный
  `-32600`/`turn.agent_busy`, транслированный шимом (`reason:
  session_busy`), — и `turn/completed failed` seq 213 (+165.4 с). Видимый
  отказ через 8.4 с после запроса (10.1 с после открытия cron-turn'а).
- **Steer 2** (`creq_rgunsgpri8`, «Cancel probe»): requested seq 1009
  (+910.4 с), accepted seq 1021 (+910.9 с), `provider/error` seq 1031
  (+920.7 с), `turn/completed failed` seq 1032 (+920.7 с) — 10.3 с после
  запроса (19.6 с после открытия cron-turn'а, +901.1 с).
- **Никакого молчаливого открытого turn'а нет**: оба steer'а достигли
  терминального failed за секунды; cron-turn'ы продолжались (182 turn'а за
  74 минуты треда).
- Движковый wire.jsonl: ни один probe не стал `turn.prompt` — ожидаемо для
  ОТКЛОНЁННОГО промпта (rejected ≠ queued); 150 `cron_job` + 2 `user`
  origin-записи. Строки бинаря `throw TURN_AGENT_BUSY` / `return void 0`,
  процитированные в br-nut, соответствуют первой ветке (reject) — именно она
  и наблюдается.

Итог: на 2.9.0 промпт во время cron-turn'а отклоняется по тому же контракту
#5447, шим транслирует, bounded retry SDK (3 ретрая с quiet-ожиданием) при
recurring `* * * * *` не находит тихого окна, и turn завершается **видимым**
failed с реальной причиной Kimi. Практический совет сохраняется в исправленной
форме: не steer'ить в тред с частым cron — steer видимо упадёт (повторите
между cron-turn'ами); «застрявшего» промпта не существует, recovery через
stop/delete cron не требуется. Единственный нюанс: failed-статус получает
bb-turn, в который был свёрнут steer (открытый cron-turn), — честный сигнал,
что steer не доставлен.
