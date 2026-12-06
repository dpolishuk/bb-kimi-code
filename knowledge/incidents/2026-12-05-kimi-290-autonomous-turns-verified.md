---
okf_version: "0.2"
id: 2026-12-05-kimi-290-autonomous-turns-verified
title: Kimi 2.9.0 стримит autonomous turns в bb; 2.7.3 — скрытые turn'ы и пустые успехи
status: verified
created: 2026-12-05
verified:
  by: kimi-code
  at: "2026-12-05T20:25:00Z"
stale_after: "2027-03-05"
sources:
  - id: upstream-5447
    resource: https://github.com/MoonshotAI/kimi-code/pull/5447
    title: "fix(acp): stream background task turns to editors (merge 9c57872e91b33a5c0b01bb1458df7a6a675e64d5, 2026-11-25)"
  - id: upstream-5586
    resource: https://github.com/MoonshotAI/kimi-code/pull/5586
    title: "fix(acp): stream every turn the agent starts on its own to the editor (merge 64932bb0cd79c3005193c5866782cf60eef644c5, 2026-11-27)"
  - id: live-suite
    resource: kimi-live.autonomous.test.ts (BB_KIMI_LIVE=1, BB_KIMI_COMMAND)
    title: Пять живых сценариев через реальный plugin bridge и SDK assembler на 2.7.3 и 2.9.0
  - id: bridge-regression
    resource: kimi-autonomous.bridge.test.ts, fixtures/fake-kimi-acp.mjs (режим agent-turn)
    title: Детерминированная regression через настоящий SDK bridge в npm test
  - id: harness
    resource: kimi-live.harness.ts
    title: BB_KIMI_COMMAND выбирает бинарь; фактические версии печатаются в выводе
  - id: release-290
    resource: https://github.com/MoonshotAI/kimi-code/releases/tag/%40moonshot-ai/kimi-code%402.9.0
    title: "Релиз @moonshot-ai/kimi-code@2.9.0 (2026-12-03), linux-x64 sha256 ceded3b2…e10d92"
---

# Kimi 2.9.0 стримит autonomous turns в bb; 2.7.3 — скрытые turn'ы и пустые успехи

## Проверенные версии

- kimi 2.7.3 = `/usr/local/bin/kimi` (установленный; не тронут).
- kimi 2.9.0 = `/tmp/kimi-290/kimi` (изолированный бинарь из релиза
  `@moonshot-ai/kimi-code@2.9.0` от 2026-12-03; sha256 tarball'а
  `ceded3b294c2a7a7d2ae5d18e09020925286e96b3debb4ab3e70618261e10d92` сверен с
  релизным `.sha256`). 2.9.0 содержит оба upstream-fix: #5447 (merge 9c57872,
  2026-11-25) и #5586 (merge 64932bb, 2026-11-27).
- Плагин 0.2.20, SDK `@get-bb/plugin-sdk` 0.6.138 (пин сохранён), node v22.23.1.
  Каждый live-прогон печатает фактические версии (`autonomous live run: kimi
  <ver> at <path>, plugin <ver>, SDK <ver>`).

## Контракт upstream (из PR #5447/#5586)

- До fix: ACP фильтровал события по turn ID текущего `session/prompt`; turn'ы,
  запущенные движком (уведомление о фоновой задаче — origin `task`,
  continuation после блокирующего Stop-hook — `system_trigger`, расписания —
  `cron_job`/`cron_missed`), в редактор не попадали. Промпт, отправленный во
  время такого скрытого turn'а, получал преждевременный пустой `end_turn`, а
  сам молча вставал в очередь движка.
- После fix: все engine-started turn'ы стримятся через обычный
  `session/update`; промпт во время такого turn'а отклоняется `-32600` +
  `data.code="turn.agent_busy"` и НЕ ставится в очередь; клиент переотправляет
  после завершения turn'а.

## Поведение bb через плагин (проверено живьём на 2.9.0)

SDK 0.6.138 acp-next уже несёт машинерию agent-turns: update без prompt в
полёте с `initiator === "agent"` открывает bb-turn (`turn.open`), тихое окно
5 с (`AGENT_TURN_QUIET_MS`) закрывает его (`turn.boundary`), а `turn/start`
во время agent-turn'а сначала закрывает его (`finishAgentTurn`) и затем шлёт
промпт агенту. Поэтому на 2.9.0 промпт попадает в busy-окно движка, busy-shim
(см. [инцидент](2026-12-05-kimi-busy-turn-agent-busy.md)) переводит
`-32600 turn.agent_busy` в `-32003 session_busy`, и bounded retry SDK
доставляет промпт ровно один раз после окончания autonomous-turn'а. Пустого
успешного turn'а нет; скрытой очереди нет; дубликатов autonomous-turn'ов нет
(assert: ровно один `turn.open` на burst). Продакшн-код плагина не менялся —
проверка подтвердила, что существующая композиция (SDK agent-turns + shim +
dialect) корректно работает с fix'ами 2.9.0.

## Сценарии и доказательства (2.9.0 — GREEN, 2.7.3 — RED)

Все пять сценариев — `kimi-live.autonomous.test.ts`, ассерты только на
нативных bb-дельтах (`turn.open`, `item.textDelta`, `turn.boundary`) через
реальный bridge/assembler. Журнал kimi (`wire.jsonl`, `turn.prompt`
`origin.kind`) использован ТОЛЬКО как таймер для отправки промпта внутрь
движкового turn'а на 2.7.3 (который его не стримит); на ассерты журнал не
влияет. Прогон 2.9.0: 5/5 passed (183 с); прогон 2.7.3: 5/5 failed с
сигнатурами дефектов (550 с).

1. **Background completion** (Agent с `run_in_background: true`; после
   `end_turn` запускающего turn'а движок открывает notification-turn).
   2.9.0 (29 с): второй `turn.open`, текст уведомления, `turn.boundary
   completed`, ровно 2 turn'а, без provider.error. 2.7.3: RED — `turn.open`
   #2 не приходит за 180 с: уведомление отфильтровано (#5447).
2. **Промпт во время notification-turn'а**. 2.9.0 (26 с): probe-turn
   завершается реальным ответом (textDelta), `input.accepted` ×2, без
   provider.error. 2.7.3: RED — probe-turn
   `["turn.open","input.accepted","provider.warning","item.textClose",
   "item.textClose","turn.boundary"]`: пустой успех с warning «ended the turn
   without replying», промпт молча встал в очередь движка (#5447).
3. **Stop-hook continuation** (изолированный `KIMI_CODE_HOME`: config.toml
   скопирован verbatim, `credentials`/`oauth`/`region` — symlink; once-only
   блокирующий Stop-hook через marker-файл, JSON
   `hookSpecificOutput.permissionDecision:"deny"`). 2.9.0 (33 с):
   continuation-turn (`system_trigger/stop_hook`) стримится текстом, ровно 2
   turn'а. 2.7.3: RED — continuation не стримится (таймаут 120 с, #5586).
4. **Промпт во время continuation**. 2.9.0 (16 с): busy → shim → retry →
   ответ ровно один раз. 2.7.3: RED — та же пустая успешная сигнатура, что в
   (2); журнал при этом показал `turn.prompt origin.kind="system_trigger"` —
   движок 2.7.3 continuation ВЫПОЛНИЛ, а ACP его отфильтровал (корневая
   причина #5586, подтверждена на живом проводе).
5. **Scheduled cron_job** (модель вызывает `CronCreate` с `* * * * *`).
   2.9.0 (68 с): cron-turn стримится, собранный ответ содержит `cron-fired`,
   boundary completed. 2.7.3: RED — cron-turn не стримится (таймаут 200 с,
   #5586).

Детерминированное покрытие без живого kimi (входит в `npm test`):
`kimi-autonomous.bridge.test.ts` + режим `agent-turn` фейкового ACP-агента —
agent-started burst как ровно один bb-turn и busy-retry промпта через
настоящий SDK bridge + shim (2 теста, ~16 с).

## Команды воспроизведения

```
# 2.9.0 (изолированный бинарь)
BB_KIMI_LIVE=1 BB_KIMI_COMMAND=/tmp/kimi-290/kimi \
  npx vitest run kimi-live.autonomous.test.ts
# 2.7.3 (установленный) — те же тесты падают с дефект-доказательствами
BB_KIMI_LIVE=1 BB_KIMI_COMMAND=/usr/local/bin/kimi \
  npx vitest run kimi-live.autonomous.test.ts
# собранный артефакт
BB_KIMI_LIVE=1 BB_KIMI_COMMAND=/tmp/kimi-290/kimi \
  BB_KIMI_HOST_ENTRY=./dist/host.js npx vitest run kimi-live.autonomous.test.ts
```

## Границы

- Ретрай-семантика принадлежит SDK (3 ретрая, quiet-окно 2 с): autonomous-turn
  с тишиной дольше ретрай-бюджета завершит ожидание видимым `provider.error` с
  причиной Kimi — не пустым успехом.
- Stop-hook в тесте блокирует один раз (marker-файл); постоянно блокирующий
  hook — бесконечный continuation-цикл движка, вне scope.
- Cron-проверка использует `* * * * *` (минимальная гранулярность — минута);
  `cron_missed` отдельно не воспроизводился (тот же origin-фильтр, #5586).
- Enrolled hosts и установленный CLI не обновлялись: rollout — отдельная
  задача br-xi4.6 после этих проверок. Совместимость 2.9.0 с остальной
  live-матрицей (conformance/busy/delegation) зафиксирована в log.md; полный
  версионный baseline — scope br-76r.1.
