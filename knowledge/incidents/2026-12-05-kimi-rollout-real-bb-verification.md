---
okf_version: "0.2"
id: 2026-12-05-kimi-rollout-real-bb-verification
title: Rollout v0.2.21 — проверка reliability-фиксов в реальном bb на Kimi 2.9.0
status: verified
created: 2026-12-05
verified:
  by: kimi-code
  at: "2026-12-05T23:19:00Z"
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
  - id: cron-reread
    resource: bb thread log thr_h4pa94xrv5 --json --all (1534 события, перечитка br-xi4.9)
    title: Cron-steer'ы — reject -32600 через шим, видимый failed за 8.4/10.3 с; «12+ мин удержания» опровергнуто
  - id: engine-wire
    resource: /root/.kimi-code/sessions/*/agents/main/wire.jsonl
    title: Движковый журнал (origin turns, runInBackground, cron) — только как свидетельство, не для ассертов bb
  - id: live-suites
    resource: kimi-live.* на установленном /usr/local/bin/kimi 2.9.0, source и dist/host.js
    title: conformance 17/17 (перепроверено br-xi4.9)/delegation/fs-write/progress/autonomous/busy на развёрнутом бинаре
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
6. **Busy** (`thr_h4pa94xrv5`): steer'ы во время cron-turn'ов отклонены
   `-32600 turn.agent_busy`, транслированы шимом и видимо завершились failed
   за секунды — см. раздел про cron-turn'ы ниже (первичная трактовка
   «удержания» была опровергнута перечиткой событий в br-xi4.9).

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

## Промпт во время cron-turn'а: reject + видимый failed (исправлено в br-xi4.9)

> **Исправление (br-xi4.9, 2026-12-05):** первичная редакция этого раздела
> утверждала, что steer во время cron-turn'а НЕ отклоняется, а удерживается
> движком молча 12+ минут (без `-32600`, без ответа, без `session/update`),
> и ссылалась на follow-up `br-nut`. Перечитка персистентных событий
> `thr_h4pa94xrv5` (`bb thread log --json --all`) это опровергла; `br-nut`
> закрыт как недействительный. Ниже — подтверждённое поведение; опровергнутая
> формулировка сохранена в
> [busy-инциденте](2026-12-05-kimi-busy-turn-agent-busy.md) с пометкой.

`bb tell --mode steer` во время cron-turn'а (`thr_h4pa94xrv5`, kimi 2.9.0):
движок отклоняет промпт по тому же контракту #5447 — `-32600`
`turn.agent_busy`; wire-шим транслирует в `session_busy`, bounded retry SDK
(3 ретрая с quiet-ожиданием 2 с) при recurring `* * * * *` не находит тихого
окна, и bb-turn завершается **видимым** `provider/error` с реальной причиной
Kimi и статусом failed. Персистентные события: steer 1 — requested +157.0 с →
accepted +157.4 с → `provider/error` + `turn/completed failed` +165.4 с
(8.4 с; cron-turn при этом продолжал стримить после steer'а); steer 2 —
requested +910.4 с → failed +920.7 с (10.3 с). Молчаливого открытого turn'а
нет; «застрявший» промпт не существует — steer просто не доставлен, повторите
между cron-turn'ами. Единственный нюанс: failed-статус получает открытый
bb-turn, в который свёрнут steer. Это не пустой успех и не регрессия плагина —
честный видимый отказ по upstream-контракту.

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
  `dist/host.js`: conformance, delegation, fs-write (in-turn и
  autonomous background write), progress (retry/failure/live-output) — все
  зелёные на обоих входах. Autonomous 5/5 (background completion,
  notification/Stop-hook/cron turns как одиночные нативные bb-turn'ы, без
  пустых успехов) и busy 2/2 (reject-контракт + shim-трансляция) на
  установленном бинаре. Канонический conformance-набор — **17/17**
  (перепроверено прогоном в br-xi4.9 на том же SDK 0.6.138 и той же
  декларации: rpc×4, handshake, skills, commands, session
  start/resume/fork identity, turn lifecycle, events schema, item ordering,
  stop/release; записанное ранее «16/16» было ошибкой подсчёта строк
  отчёта, а не другим набором правил).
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
- Cron-steer: промпт во время cron-turn'а отклоняется и видимо падает после
  bounded retry (см. раздел выше) — steer'ить лучше между cron-turn'ами;
  quiet-window может делить один длинный engine-turn на несколько bounded
  bb-turn'ов (без дубликатов контента).
