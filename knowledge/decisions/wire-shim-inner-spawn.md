---
type: Decision
title: Внутренний spawn провайдер-CLI в wire-шиме — узкое исключение из правила portable process
description: Почему self-contained node -e нормализатор провода запускает kimi через raw child_process.spawn, а не через experimental_spawnPortableProcess, и какие гарантии при этом сохранены.
status: stable
tags: [bb, kimi, wire-shim, process, decision, review-remediation]
generated: { by: kimi-code/k3, at: "2026-12-05T22:49:14Z" }
verified: { by: kimi-code/k3, at: "2026-12-05T22:49:14Z" }
sources:
  - id: sdk-acp-next-spawn
    resource: node_modules/@get-bb/plugin-sdk/dist/provider-bridge-acp-next.js (SDK 0.6.138), строки 20512 (createAcpAgentConnection → spawnManagedProcess), 5271-5277 (spawnManagedProcess → spawnPortablePipedProcess), 5093-5105 (spawnPortableProcess)
    title: SDK 0.6.138 — запуск ACP-сессии через portable-машинерию
    author: kimi-code/k3
  - id: wire-shim-source
    resource: src/wire-shim.ts (KIMI_WIRE_SHIM_PROGRAM)
    title: Консолидированный wire-нормализатор (br-xi4.7)
    author: kimi-code/k3
  - id: review-finding
    resource: br-xi4.7 (execute-ralph review, finding 5)
    title: Замечание ревью о deviation от AGENTS.md portable-process правила
    author: root
---

# Решение

Правило AGENTS.md «провайдер-CLI запускаем через `experimental_spawnPortableProcess`,
завершаем через `experimental_killPortableProcess`» сохраняется и действует для всех
запусков CLI из процесса bridge (пример: `src/kimi-runtime-auth.ts`). Для
**единственного** случая — внутреннего spawn провайдер-CLI внутри self-contained
`node -e` wire-нормализатора (`src/wire-shim.ts`, `KIMI_WIRE_SHIM_PROGRAM`) —
фиксируется узкое исключение: там используется raw `child_process.spawn`. Правило
не ослабляется и не переписывается; исключение зафиксировано рядом с ним в
AGENTS.md и здесь.[^review-finding]

# Почему restructure невозможен (почему SDK недоступен в ребёнке)

- Wire-нормализатор — self-contained CommonJS-программа, встроенная строкой в
  бандл host-артефакта и исполняемая как `node -e <program>`. Enrolled host
  получает только собранный бандл: на диске нет `node_modules/@get-bb/plugin-sdk`,
  а у голого `node -e` eval-контекста нет module resolution к пакету плагина.
  Импорт SDK внутри такой программы невозможен по построению.
- `experimental_spawnPortableProcess` — API **процесса bridge** (host-side). Он не
  может «породить собственного внука»: spawn ребёнка обязан произойти внутри
  процесса шима, потому что SDK владеет stdio-пайпами внешнего процесса.
- SDK не имеет хука «запусти агента за меня» или «вставь stdio-фильтр»: ACP-мост
  сам спавнит команду из launch spec и сам пайпит транспорт. Единственная точка
  перехвата провода, доступная плагину, — команда в launch spec. Поэтому
  нормализатор неизбежно является процессом-посредником, а его внутренний spawn —
  raw.

# Гарантии, сохранённые в исключении (проверено по коду SDK 0.6.138 и src/wire-shim.ts)

- **Внешний запуск — через portable-машинерию SDK.** Спека
  `node -e <program> -- <flags> kimi acp` спавнится ACP-мостом SDK:
  `createAcpAgentConnection` → `spawnManagedProcess` → `spawnPortablePipedProcess`
  → `spawnPortableProcess` (provider-bridge-acp-next.js:20512, 5271, 5093), с
  `detached` process group и tree cleanup (`stopProcessGroupLeaderFirst`,
  SIGTERM → SIGKILL с grace). Весь процессный лидер + потомки накрываются
  остановкой SDK.[^sdk-acp-next-spawn]
- **Статичный argv, без shell.** Внутренний spawn — `spawn(command, commandArgs,
  { stdio: ["pipe","pipe","pipe"], windowsHide: true })`: массив argv, опция
  `shell` отсутствует (never `shell: true`), command/args дословно из launch spec,
  которую собрал сам плагин (роутер в `src/launch-shim.ts`). Инъекции через
  shell-метасимволы исключены построением.
- **Без секретов.** Программа шима — статичная строка бандла: не читает env
  (kill-switch флаги приезжают статичным argv-токеном `busy=…,fs-write=…,live-output=…`),
  не пишет и не журналирует креденшелы; env ребёнка — неизменённое наследование
  env спеки, `spec.env` роутером не мутируется.
- **Явное владение сигналами/EOF.** SIGTERM/SIGINT/SIGHUP форвардятся ребёнку;
  конец stdin шима → `child.stdin.end()`; `close` ребёнка → выход шима с кодом
  ребёнка (по сигналу — переподнятие сигнала на себя после снятия слушателей);
  ошибка stdout шима → SIGTERM ребёнку + exit 1; stderr ребёнка дренируется и
  форвардится (до br-xi4.7 недренированный stderr fs-write шима мог дедлокнуть
  агента на полном 64 KiB pipe-буфере — регрессия покрыта тестом 256 KiB в
  `wire-shim.test.ts`). Tree cleanup всей группы дополнительно гарантирует SDK
  (пункт выше).[^wire-shim-source]

# Последствия

- Исключение действует только для self-contained wire-нормализаторов на launch
  spec. Любой другой запуск CLI из bridge — через portable API (как
  `src/kimi-runtime-auth.ts`).
- Сигнальные тесты (`wire-shim.test.ts`, exit 42 через readiness-маркер ребёнка)
  пинят форвардинг SIGTERM в каждой kill-switch конфигурации; мутационная проба
  (удаление блока форвардинга → смерть шима по SIGTERM вместо 42) подтвердила,
  что тест дискриминирует.
- Если SDK когда-либо даст хук stdio-фильтра или spawn-delegation, исключение
  пересматривается: нормализатор переезжает в bridge-процесс, а запуск CLI
  возвращается на portable API без остатка.

[^sdk-acp-next-spawn]: SDK 0.6.138 provider-bridge-acp-next.js — spawn ACP-сессии
[^wire-shim-source]: src/wire-shim.ts — консолидированный нормализатор
[^review-finding]: br-xi4.7, finding 5 execute-ralph review
