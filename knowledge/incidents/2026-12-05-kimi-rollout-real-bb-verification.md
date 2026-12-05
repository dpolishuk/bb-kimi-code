---
okf_version: "0.2"
id: 2026-12-05-kimi-rollout-real-bb-verification
title: Rollout v0.2.21 — проверка reliability-фиксов в реальном bb на Kimi 2.9.0
status: verified
created: 2026-12-05
verified:
  by: kimi-code
  at: "2026-12-05T22:30:00Z"
stale_after: "2027-03-05"
sources:
  - id: plugin-install
    resource: bb plugin source kimi-code (git branch install)
    title: Установленный плагин kimi-code@0.2.21 из git-ветки, резолв commit e511b92e374a
  - id: host-rollout
    resource: bb updates status + official install script --version 2.9.0
    title: Kimi Code 2.9.0 на обоих подключённых хостах (mycaller.xyz, Dmitry's Mac mini)
  - id: real-bb-threads
    resource: bb thread log thr_9qubc5i8kr / thr_ybdvxtfcyn / thr_bnxacif7gy / thr_vb2s9rqdtg / thr_fvgw9i7dqe / thr_88e28dvbs3 / thr_h4pa94xrv5
    title: Персистентные нативные bb-события сценариев rollout'а
  - id: engine-wire
    resource: /root/.kimi-code/sessions/*/agents/main/wire.jsonl
    title: Движковый журнал (origin turns, runInBackground, cron) — только как свидетельство, не для ассертов bb
  - id: live-suites
    resource: kimi-live.* на установленном /usr/local/bin/kimi 2.9.0, source и dist/host.js
    title: conformance/delegation/fs-write/progress/autonomous/busy на развёрнутом бинаре
  - id: dialect-fix
    resource: src/dialect.ts, dialect.test.ts (commit e511b92)
    title: Fix launch-title паттерна для background Agent + regression через настоящий ассемблер
---

# Rollout v0.2.21 — проверка reliability-фиксов в реальном bb на Kimi 2.9.0

Финальная задача epic `br-xi4`: выкатить проверенные фиксы и подтвердить их в
реальном bb (не только in-process bridge). Документ фиксирует развёртывание,
доказательства по сценариям, найденный и исправленный дефект, и оставшиеся
ограничения.

## Развёртывание

- **Плагин**: `kimi-code@0.2.21` установлен в живой bb из git-ветки
  `feature/reliable-kimi-background-and-turn-status` (стандартный путь для
  remote-сервера: `bb plugin install git:…@<branch>`; резолв commit
  `5915b60d07af`, затем `bb plugin update` → `e511b92e374a`). Source и dist
  согласованы — bb собирает артефакт из того же коммита. Маркетплейс-релиз
  (tag v0.2.21 на main) — после merge release PR; до тех пор установка
  отслеживает ветку.
- **Kimi CLI**: 2.9.0 на обоих подключённых хостах через официальный
  install-скрипт с пином версии
  (`curl … install.sh | bash -s -- --version 2.9.0`, checksum сверен скриптом;
  бинарь идентичен верифицированному `/tmp/kimi-290/kimi`, sha256
  `1ff0f4d4…`). Reversible: бэкапы `kimi-2.7.3.backup` (mycaller.xyz),
  `kimi-2.5.3.backup` (Mac mini) + автоматический `kimi.bak`. Креды не
  тронуты. `bb updates status` показывает 2.9.0 на обоих; на Mac mini версия
  дополнительно подтверждена `kimi --version` через `bb terminal`. Mac mini —
  server-хост: серверный код плагина (декларация, usage RPC из PR #15)
  выполняется там; end-to-end тред на нём не создать — у проекта bb-kimi-code
  нет source checkout на этом хосте (`HTTP 409 No project source configured`),
  поэтому bridge-треды проекта идут на mycaller.xyz. Host-артефакт моста
  доставляется content-addressed платформой при первом треде на хосте.
- **Baseline**: в ветку влит существующий PR #15 (scoped OAuth usage) без
  переписывания — два baseline-падения maintenance устранены, весь suite
  зелёный. Зависимость раскрыта в PR.

## Доказательства по сценариям (реальный bb, персистентные события)

Все сценарии — изолированные треды в `/tmp/bb-rollout/ws-*` на хосте
mycaller.xyz, permission full, bounded prompts; ассерты по `bb thread log`
(нативные события), файлам на диске и журналу движка (как свидетельство).

1. **Live command output** (`thr_9qubc5i8kr`): команда
   `for i in 1..6; echo tick-$i; sleep 3` — шесть инкрементальных
   `item/commandExecution/outputDelta` (tick-1..6, каждый ровно раз) с
   3-секундным каденсом ДО `item/completed`; финальный `aggregatedOutput` без
   дубликатов; `turn/completed completed`; 0 provider error/unhandled/warning.
2. **Background Agent + file** (`thr_ybdvxtfcyn`, `thr_vb2s9rqdtg`):
   фоновый субагент (`run_in_background: true`, wire: `runInBackground: true`)
   пишет файл — native fileChange с реальным diff, файл на диске, без
   provider/unhandled. Notification-turn стримится отдельным bb-turn'ом.
3. **No-turn file write** (`thr_bnxacif7gy`): запись субагента ПОСЛЕ конца
   launch-turn'а (sleep 45) пришла без открытого turn'а → fs-write shim
   обернул в bounded synthesized turn — ровно один fileChange с diff, 0
   provider/unhandled во всём треде (в `thr_n2k3j2q4y9` таких было 41).
4. **Retry progress** (`thr_fvgw9i7dqe`, model double): два 503 затем ответ —
   оба «Model request failed; retrying (attempt N) · in 1s · status · 503»
   видимы в turn'е ДО «Recovered after retries.»; ровно 3 запроса к double.
5. **Failed turn** (`thr_88e28dvbs3`, model double всегда 503): 9 retry-
   дельт, затем typed `provider/error` с причиной Kimi
   (`provider.api_error`), `turn/completed failed`, статус треда error; без
   фабрикованного ответа и пустого успеха.
6. **Busy** (`thr_h4pa94xrv5`): см. ограничение ниже — для cron-turn'ов.

## Найден и исправлен дефект: background launch title

Real-bb сценарий 2 на первом прогоне дал `background: false` при
`runInBackground: true` в журнале движка. Причина: launch-update для
background Agent несёт title `"Launching background <type> agent: …"`, а
dialect-паттерн принимал только `"Launching <type> agent: …"` (task-1 fix
покрывал foreground-форму; live-тест task 1 использовал foreground запуск).
RED: regression с реальной wire-формой 2.9.0 — classification undefined.
GREEN (commit `e511b92`): опциональный `(?:background )?` в паттерне;
open/launch/close + thread-scope `item/delegation/completed` через настоящий
ассемблер. Проверено в real bb (`thr_vb2s9rqdtg`): `background: true`,
thread scope, подписи Launching/Launched subagent. Подробности — в
[аддендуме background-инцидента](2026-12-05-kimi-background-agent-status.md).

## Ограничение: промпт во время cron-turn'а (upstream)

`bb tell --mode steer` во время cron-turn'а (`thr_h4pa94xrv5`): ACP-сервер
Kimi НЕ отклоняет промпт (`-32600` нет — busy-shim не срабатывает), а ставит
в очередь и удерживает ответ без дальнейших `session/update`. При recurring
cron промпт голодает (12+ минут; engine turns 3–7 прошли, probe не стал
`turn.prompt`); bb-turn открыт без ошибки и обновлений. В бинаре 2.9.0:
`if (rejectIfBusy && wouldQueue) throw TURN_AGENT_BUSY` и
`if (wouldQueue) return void 0` — на этом пути промпт queued, не rejected.
Отлично от reject-контракта #5447 для user/notification turn'ов (там shim
доставляет промпт ровно раз — проверено task 3). Recovery: остановить тред
или удалить cron. Follow-up `br-nut`; аддендум в
[busy-инциденте](2026-12-05-kimi-busy-turn-agent-busy.md). Не является
пустым успехом и не регрессией плагина (engine hold вне его границы).

## Наблюдение: сироты shim-процессов (не воспроизведено)

После ранних RED-прогонов task 5 остались ~20 осиротевших пар
fs-write-shim + fake-agent (15:48–15:50). Расследование: exit-путь shim по
stdin EOF и по смерти ребёнка работает (дважды воспроизведено: spawner
SIGKILL в idle и mid-conversation — shim выходит); у сирот stdin-peer мёртв,
но EOF не дошёл — точное interleaving не восстановлено (возможна гонка на
границе node/kernel). В production-цепочке (bridge worker → shim → kimi)
смерть bridge корректно гасит цепочку. Детерминированного RED нет — fix не
вносился (epic: no unverified claims); зафиксировано как открытый вопрос.

> **Аддендум (2026-12-05, br-xi4.7):** три вложенных shim-процесса заменены
> одним wire-нормализатором (`src/wire-shim.ts`) — production-цепочка теперь
> (bridge worker → wire shim → kimi), процессная поверхность для сирот
> сокращена. Поведение exit-путей (stdin EOF, смерть ребёнка, сигналы)
> сохранено и покрыто `wire-shim.test.ts`.

## Проверка (полный набор на deliverable)

- `npm test`: 174 passed, 0 failed (после merge PR #15); `tsc --noEmit`
  чист; `bb plugin build` чист.
- Live на установленном 2.9.0 (`/usr/local/bin/kimi`), source И
  `dist/host.js`: conformance 16/16, delegation, fs-write (in-turn и
  autonomous background write), progress (retry/failure/live-output) — все
  зелёные на обоих входах. Autonomous 5/5 (background completion,
  notification/Stop-hook/cron turns как одиночные нативные bb-turn'ы, без
  пустых успехов) и busy 2/2 (reject-контракт + shim-трансляция) на
  установленном бинаре.
- Record/replay: `fixtures.test.ts`, `fixtures-fs-write.test.ts`,
  `fixtures-progress.test.ts` — зелёные в `npm test`.
- Реальный bb: сценарии 1–5 выше на установленном артефакте.

## Границы

- Исторические события (`thr_n2k3j2q4y9` и др.) не переписывались; фиксы
  действуют на новые turn'ы.
- Два disconnected Mac-хоста не обновлялись (offline) — при появлении
  потребуется тот же pinned upgrade.
- Установка отслеживает git-ветку до merge + tag v0.2.21; затем — обратно на
  semver-канал маркетплейса.
- Cron-steer ограничение — upstream (`br-nut`); quiet-window может делить
  один длинный engine-turn на несколько bounded bb-turn'ов (без дубликатов
  контента).
