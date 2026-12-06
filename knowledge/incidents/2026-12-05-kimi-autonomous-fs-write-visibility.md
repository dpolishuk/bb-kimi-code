---
okf_version: "0.2"
id: 2026-12-05-kimi-autonomous-fs-write-visibility
title: Автономные fs/write_text_file без открытого turn'а терялись в provider/unhandled
status: verified
created: 2026-12-05
verified:
  by: kimi-code
  at: "2026-12-05T21:05:00Z"
stale_after: "2027-03-05"
sources:
  - id: bb-events
    resource: bb thread log thr_n2k3j2q4y9
    title: 41 thread-scoped acp/fs/write provider/unhandled на Kimi 2.7.3, файлы реально записаны
  - id: sdk-mechanism
    resource: node_modules/@get-bb/plugin-sdk/dist/provider-bridge-acp-next.js (0.6.138)
    title: handleFsWriteTextFile (23243) пишет файл и шлёт acp/fs/write, но не открывает agent turn; translator (15478) → item.close fileChange + noTurnFallback
  - id: assembler-fallback
    resource: node_modules/@get-bb/plugin-sdk/dist/provider-bridge-testing.js (0.6.138)
    title: pushNoTurnFallback (3630) — item.close без currentTurnId → provider/unhandled scope thread
  - id: live-290
    resource: kimi-live.fs-write.test.ts (BB_KIMI_LIVE=1, BB_KIMI_COMMAND)
    title: Живые сценарии in-turn edit и autonomous background write через реальный bridge/assembler на 2.9.0
  - id: implementation
    resource: src/fs-write-shim.ts, src/launch-shim.ts, kimi-fs-write.bridge.test.ts, fs-write-shim.test.ts
    title: Wire-шим конверта и детерминированная regression через настоящий SDK bridge
  - id: replay-fixture
    resource: recordings/autonomous-fs-write.ndjson, fixtures-fs-write.test.ts
    title: Записанная live-сессия 2.9.0 (фоновый субагент пишет файл), replay через настоящий ассемблер
---

# Автономные fs/write_text_file без открытого turn'а терялись в provider/unhandled

## Симптом

Kimi делегирует запись файлов клиенту через ACP `fs/write_text_file` (SDK
advertise `fs.writeTextFile: true` на live-сессиях). Когда такая запись
приходила без открытого turn'а — автономная работа фонового субагента на 2.9.0,
любая запись на 2.7.3 с отфильтрованными tool_call update'ами — bb показывал
только thread-scoped `provider/unhandled` (`rawType: "acp/fs/write"`), хотя файл
реально записывался. В треде `thr_n2k3j2q4y9` — 41 такое событие.

## Причина (SDK 0.6.138, запинен)

`handleFsWriteTextFile` (provider-bridge-acp-next.js:23243) выполняет запись и
эмитит `acp/fs/write`, но НЕ открывает agent turn: turn'ы открываются только
через `emitSessionUpdate → startsAgentWork` (session/update с agent-работой),
`session/request_permission` и `elicitation/create`. Translator (15478)
превращает `acp/fs/write` в `item.close` fileChange с `noTurnFallback`; без
`currentTurnId` ассемблер (provider-bridge-testing.js:3630) отправляет его в
`pushNoTurnFallback` → `provider/unhandled` на thread scope. Диалектный API
(classifyToolCall/normalize*/handleClientRequest) fs/write не перехватывает —
метод обрабатывается SDK напрямую, минуя `handleDialectRequest`.

## Почему Kimi 2.9.0 сам не чинит

Проверено живьём на изолированном 2.9.0 (sha256 сверен) до fix: in-turn edit
(native edit tool_call + fs/write на тот же путь) собирается ровно в один
fileChange через `mergeFsWriteIntoOpenToolCall` — дубликатов нет. Но запись
фонового субагента приходит БЕЗ открытого turn'а: стримится только
notification-turn о завершении (#5447/#5586), а собственные записи субагента
turn'ом не оборачиваются — RED-сигнатура `provider/unhandled` scope=thread
воспроизвелась и на 2.9.0. Production-нормализация нужна и после 2.9.0.

## Fix (v0.2.21, plugin-owned wire boundary)

Новый `src/fs-write-shim.ts` — self-contained `node -e` нормализатор на launch
spec (по прецеденту busy-shim; общий роутинг вынесен в `src/launch-shim.ts`,
busy-shim на него переведён без смены поведения). Композиция launch spec:
`node -e <busy> -- node -e <fs-write> -- kimi acp` (провод агента проходит
fs-write шим, затем busy шим). Шим следит за проводом: prompt'ы в полёте
(session/prompt запросы/ответы), открытые native edit tool_call'ы (kind
edit/delete или diff-контент, пути, cwd из session/new, replay при
session/load не трекается — как SDK), и для fs/write без turn'а:

- prompt в полёте → pass-through (запись ложится в prompt-turn);
- ровно один открытый native edit call с этим путём (или ровно один
  path-pending) → pass-through (SDK сам смержит — дубликатов нет);
- иначе → prepend синтезированного `tool_call` (kind "edit", реальный путь):
  SDK открывает bounded agent turn (quiet window 5 с), реальная запись
  мержится в этот call через штатный `mergeFsWriteIntoOpenToolCall` (реальные
  oldText/newText, без дубликата), а шим закрывает call исходом записи —
  completed при успехе, failed при ошибке клиента. Синтезированный turn
  закрывается quiet window — бесконечных synthetic turn'ов нет. Текст агента
  не фабрикуется: видимый item — сама запись.

`BB_KIMI_FS_WRITE_SHIM=0` выключает шим (тесты, записи).

> **Аддендум (2026-12-05, br-xi4.7):** `src/fs-write-shim.ts` консолидирован
> вместе с busy/live-output шимами в один self-contained нормализатор
> `src/wire-shim.ts` (один `node -e` процесс на сессию вместо трёх вложенных;
> порядок на agent-строку: live-output → fs-write → busy). Описанная выше
> двухпроцессная композиция — историческая; поведение, выключатель и
> merge-семантика сохранены, stderr ребёнка теперь дренируется (старый шим
> мог дедлокнуть агента на полном pipe-буфере). См.
> [решение](../decisions/wire-shim-inner-spawn.md) и `knowledge/log.md`.

## Проверка

- RED до fix: `kimi-fs-write.bridge.test.ts` (режимы `fs-write-merged` /
  `fs-write-unmatched` фейкового агента) — unmatched-кейс падал с
  `provider/unhandled` `acp/fs/write` scope=thread через реальный
  translator+assembler; файл при этом записан на диск.
- GREEN: 3/3 детерминированных (merged — ровно один fileChange без дубликата;
  unmatched — native fileChange с turn-атрибуцией, без provider/unhandled,
  turn'ы сбалансированы после quiet window; failed — ошибка -32000 агенту, без
  успешного fileChange, без висящего turn'а) на source и `dist/host.js`.
- Unit: 24 теста шима (`fs-write-shim.test.ts`) — конверт, merge-матчинг,
  prompt-in-flight, failed, cwd, session/load replay, byte-identical
  pass-through, graceful shutdown (stdin end → child), сигналы, wrapper.
- Live 2.9.0 (source и dist): in-turn edit — ровно один fileChange; фоновая
  запись субагента — native fileChange с turn-атрибуцией, без
  provider/unhandled; версии печатаются (kimi 2.9.0, plugin 0.2.20, SDK
  0.6.138). Контраст: те же два сценария зелёные и на 2.7.3 — шим делает
  видимыми даже записи скрытых turn'ов (остальные дефекты 2.7.3 остаются).
- Replay parity: `recordings/autonomous-fs-write.ndjson` (live-запись 2.9.0,
  redacted) + `fixtures-fs-write.test.ts` — 4/4 через настоящий ассемблер.
- `npm test` 130 passed (два baseline-падения scoped-OAuth из PR #15 не
  затронуты), `tsc --noEmit` чист, `bb plugin build` чист, conformance 16/16
  на 2.9.0/`dist/host.js` через оба шима. *(Пересчитано в br-xi4.9: фактически
  17/17 канонических правил на том же SDK 0.6.138 — записанное «16/16» было
  ошибкой подсчёта; см. `knowledge/log.md`.)*

## Границы

- Запись до первого prompt'а сессии (`awaitingFirstPrompt`) отбрасывается
  guard'ом SDK — остаётся provider/unhandled (как до fix; регрессии нет).
- Конкурентные записи в один путь без открытого turn'а до первого ответа могут
  дать лишний пустой fileChange и — в зависимости от чередования завершений
  (completion interleaving) — отдельное standalone duplicate content-событие.
  Это ограниченная presentation-гонка (файлы и turn'ы корректны): два
  overlapping turn-less `fs/write_text_file` для одного пути порождают
  отдельные синтезированные `bb-fswrite` call'ы, и SDK unique-path merge может
  эмитить standalone write плюс пустой синтезированный fileChange. Узкое
  условие: только concurrent same-path без turn'а до первого ответа (редко:
  агенты ждут ответ на каждую запись). Follow-up — br-4r3 (serialize
  same-path synthesized writes).
- Запись в busy-retry окне атрибутируется retry'ящемуся prompt-turn'у; фоновая
  запись во время чужого prompt-turn'а — тому turn'у (семантика currentTurnId
  SDK, вне scope).
- 2.7.3: шим делает скрытые записи видимыми, но остальные дефекты скрытых
  turn'ов (пустые успехи, фильтрация notification-turn'ов) остаются — rollout
  требует 2.9.0 (br-xi4.6).
- Два `node -e` процесса на агента (busy + fs-write шимы) — осознанная цена
  plugin-owned границы без апгрейда SDK.
- Upstream-кандидат (как и busy hook): SDK мог бы открывать agent turn для
  client-side fs/write сам — тогда шим удаляется.
