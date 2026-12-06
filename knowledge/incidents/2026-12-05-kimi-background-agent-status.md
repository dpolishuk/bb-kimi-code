---
okf_version: "0.2"
id: 2026-12-05-kimi-background-agent-status
title: Kimi background Agent запуски теряют background-семантику в bb
status: verified
created: 2026-12-05
verified:
  by: kimi-code
  at: "2026-12-05T19:19:19Z"
stale_after: "2027-03-05"
sources:
  - id: bb-events
    resource: bb thread log thr_n2k3j2q4y9
    title: Четыре Agent delegation с background=false при run_in_background=true в Kimi journal
  - id: kimi-journal
    resource: /root/.kimi-code/sessions/wd_gridbot_be38ce1483c1/session_b1193b20-33e3-4b3e-9fce-9c2d8b071670/agents/main/wire.jsonl
    title: Реальные Agent rawInput с run_in_background=true и background task lifecycle на Kimi 2.7.3
  - id: implementation
    resource: src/dialect.ts и dialect.test.ts
    title: Dialect classification и regression через настоящий bb delta assembler
  - id: upstream-background-turns
    resource: https://github.com/MoonshotAI/kimi-code/pull/5447
    title: Отдельный Kimi ACP дефект скрытых background-notification turns и преждевременного end_turn
---

# Kimi background Agent запуски теряют background-семантику в bb

## Симптом

Kimi передаёт `Agent.rawInput.run_in_background: true`, но bb сохраняет delegation
с `background: false` и показывает foreground-подписи `Running subagent` /
`Subagent finished`. В треде `thr_n2k3j2q4y9` это подтверждено для четырёх
фоновых Agent-запусков.

## Причина

`classifyKimiAgentToolCall` в `src/dialect.ts` безусловно задавал
`background: false`, хотя структурированный `rawInput` уже содержал флаг. Для bb
это не только презентационное поле: background delegation завершается на
thread scope по подтверждению запуска, тогда как foreground delegation остаётся
работой текущего turn.

Kimi может открыть `tool_call` ещё без `rawInput`. На этом раннем событии режим
неизвестен; после `in_progress` update SDK объединяет `rawInput`, и terminal
classification обязан сохранить полученный флаг.

## Fix

Dialect теперь строго сопоставляет `run_in_background === true` с
`delegation.background`. Фоновый запуск получает подписи `Launching subagent` /
`Launched subagent`; отсутствующий или `false` флаг сохраняет прежнее
foreground-поведение. Swarm classification не изменён.

Regression прогоняет classified item через настоящий SDK delta assembler и
проверяет не только поле, но и итоговое `item/delegation/completed` на thread
scope.

## Проверка

- RED: regression получал `background: false` и foreground-подписи.
- GREEN: focused regression 1/1; typecheck чист; `bb plugin build` успешен.
- Полный unit: 71 passed, 12 live skipped; два старых maintenance-теста падают
  на scoped OAuth состоянии этой машины (`readAccount() === null` и
  `status: unauthenticated`). Этот baseline относится к открытому PR #15 и не
  затронут данным fix.
- Реальный `kimi acp` 2.7.3: `kimi-live.delegation.test.ts` прошёл на собранном
  `dist/host.js` за 13.4 секунды.

## Границы

Этот fix не меняет уже сохранённые bb-события и не решает отдельные дефекты
Kimi 2.7.3: скрытые background/autonomous turns, преждевременный `end_turn` с
внутренней очередью prompt, busy-error mismatch и `acp/fs/write` без открытого
turn. Они tracked в epic `br-xi4`, tasks 2–5; busy-error mismatch закрыт в
[task 2](2026-12-05-kimi-busy-turn-agent-busy.md). Kimi #5447 содержит upstream
fix для background-notification turns, но совместимость с bb должна проверяться
отдельным live-сценарием до rollout.

## Аддендум 2026-12-05 (br-xi4.6 rollout)

Real-bb проверка на 2.9.0 (thread `thr_ybdvxtfcyn`) показала, что первичный fix
не покрывал реальный провод: launch-update для `run_in_background` Agent несёт
title `"Launching background <type> agent: <description>"` (префикс
`"Launching background"` при `args.run_in_background === true` — подтверждено
в бинарях 2.7.3 и 2.9.0), а паттерн принимал только foreground-форму
`"Launching <type> agent: …"`. Реальные фоновые запуски проваливались в generic
classifier → `background: false`. Live-тест task 1 использовал foreground
запуск, а regression — foreground title с background rawInput, поэтому дыра не
была поймана. Fix v0.2.21: опциональный инфикс `(?:background )?` в
launch-title паттерне + regression с реальной wire-формой 2.9.0 через
настоящий ассемблер. Проверено в real bb (thread `thr_vb2s9rqdtg`):
`item/delegation/completed` на thread scope с `background: true` и подписями
Launching/Launched subagent. Подробности — в
[rollout-инциденте](2026-12-05-kimi-rollout-real-bb-verification.md).
