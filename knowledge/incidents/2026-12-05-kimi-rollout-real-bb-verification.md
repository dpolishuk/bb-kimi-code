---
okf_version: "0.2"
id: 2026-12-05-kimi-rollout-real-bb-verification
title: Rollout v0.2.21 — проверка reliability-фиксов в реальном bb на Kimi 2.9.0
status: verified
created: 2026-12-05
verified:
  by: kimi-code
  at: "2026-12-06T05:12:30Z"
stale_after: "2027-03-05"
sources:
  - id: plugin-install
    resource: bb plugin source kimi-code (git branch install)
    title: Установленный плагин kimi-code@0.2.21 из git-ветки, резолв commit e511b92e374a
  - id: release-channel
    resource: git tag v0.2.21 + bb plugin source kimi-code --json
    title: Публикация 2026-12-06 — tag/merge 9ccf50580e15; установленный range ^0.2.0 резолвит v0.2.21
  - id: release-smoke
    resource: bb thread log thr_fy285cxpmi
    title: Real-bb turn на release-tag установке — KIMI-0.2.21-RELEASE-OK
  - id: host-rollout
    resource: bb updates status + official install script --version 2.9.0
    title: Kimi Code 2.9.0 на обоих подключённых хостах (mycaller.xyz, Dmitry's Mac mini)
  - id: real-bb-threads
    resource: bb thread log thr_9qubc5i8kr / thr_ybdvxtfcyn / thr_bnxacif7gy / thr_vb2s9rqdtg / thr_fvgw9i7dqe / thr_88e28dvbs3 / thr_h4pa94xrv5
    title: Персистентные нативные bb-события сценариев rollout'а
  - id: cron-reread
    resource: bb thread log thr_h4pa94xrv5 --json --all (1534 события, перечитка br-xi4.9)
    title: Cron-steer'ы — reject -32600 через шим, видимый failed за 8.4/10.3 с; «12+ мин удержания» опровергнуто
  - id: xi49-smoke
    resource: bb thread log thr_dms6ekx78y / thr_6hegp6396c / thr_btmd6rvdnp / thr_gv44ssmxp7 / thr_5w8ntatqyp / thr_antsp663ry / thr_xznve7629h
    title: Повторный real-bb smoke на финальном коммите b42120b (br-xi4.9) — все сценарии зелёные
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
   `for i in 1..6; echo tick-$i; sleep 3` — `item/commandExecution/outputDelta`
   с tick-1 пришёл через ~0.5 с после старта команды, за ~18 с до её конца
   (вывод виден, пока команда бежит), финальный `aggregatedOutput` содержит
   каждый tick ровно один раз без дубликатов; `turn/completed completed`;
   0 provider error/unhandled/warning. *(Уточнение br-xi4.9: персистентные
   события показывают один инкрементальный outputDelta + полный финальный
   вывод — каденс снапшотов принадлежит движку; первичная формулировка «шесть
   инкрементальных дельт с 3-секундным каденсом» была преувеличением.
   Повторный smoke на финальном артефакте `thr_dms6ekx78y` дал идентичную
   форму.)*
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

## Повторный smoke на финальном артефакте (br-xi4.9, commit `b42120b`)

После ремедиации ревью плагин переустановлен из ветки на финальном коммите
(`b42120b08b15`, `bb plugin update`; Kimi 2.9.0 на обоих подключённых
хостах), сценарии повторены в изолированных тредах `/tmp/bb-smoke-xi49/ws-*`
(ассерты по персистентным нативным событиям; все треды остановлены и
заархивированы после снятия доказательств):

1. **Live output** (`thr_dms6ekx78y`): outputDelta с tick-1 через ~0.5 с
   после старта команды (за ~18 с до конца), финальный `aggregatedOutput`
   без дубликатов, `turn/completed completed`, 0 provider error/unhandled —
   форма идентична rollout-треду.
2. **Background Agent + file** (`thr_6hegp6396c`): `item/delegation/completed`
   с `background: true` на thread scope; fileChange с реальным diff (add);
   notification-turn отдельным bb-turn'ом; файл на диске; 0 unhandled.
3. **No-turn write** (`thr_btmd6rvdnp`): запись субагента через 48 с ПОСЛЕ
   конца launch-turn'а → ровно один fileChange с diff в bounded turn'е,
   0 provider/unhandled; файл на диске.
4. **Busy visible** (`thr_5w8ntatqyp`): steer во время cron-turn'а
   (длинный poem-turn) → `provider/error`
   `{"code":"turn.agent_busy","reason":"session_busy"}` и
   `turn/completed failed` через **7.2 с** после steer'а; cron-turn'ы
   продолжились. Контрольный steer в паузу между короткими cron-turn'ами
   (`thr_gv44ssmxp7`) доставлен и отвечен ровно раз — обе ветви busy-пути
   подтверждены.
5. **Retry progress** (`thr_antsp663ry`, model double): персистентный item
   несёт «retrying (attempt 2)» → «retrying (attempt 3)» → «Recovered after
   retries.» в этом порядке; ровно 3 запроса к double; `turn/completed
   completed`, 0 provider/error.
6. **Failed turn** (`thr_xznve7629h`, double всегда 503): typed
   `provider/error` (`provider.api_error` с причиной double) и
   `turn/completed failed` — без пустого успеха.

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

## Публикация release tag (2026-12-06)

PR #17 влит merge-коммитом `9ccf50580e158192d04a41df7c4061f1aa184212`.
Merged `main` совпал по дереву с reviewed `ba0611a`; повторные gates на merge:
166 passed / 24 live-gated skipped, typecheck и build зелёные. Создан и запушен
immutable tag `v0.2.21` на `9ccf505`. Каталог с `range: ^0.2.0` подхватывает
его без правки `marketplace.json`.

Установка bb переведена с feature-ветки на
`git:https://github.com/dpolishuk/bb-kimi-code.git@^0.2.0`; `bb plugin source`
подтверждает `resolvedTag: v0.2.21`, commit `9ccf50580e15`, plugin 0.2.21
running и `outcome: current`. Release smoke в настоящем bb
(`thr_fy285cxpmi`) завершился ответом `KIMI-0.2.21-RELEASE-OK`; smoke-тред
заархивирован.

Оба connected host'а сообщают Kimi CLI 2.9.0, provider `available: true` и
одинаковый каталог из 6 моделей с low/medium/high/max thinking. Usage на
mycaller.xyz `ok`; на Dmitry's Mac mini обычный и `--refresh` запросы возвращают
`expired`. Это оставшаяся host-local authentication задача (`kimi login` на Mac
mini), а не скрытый зелёный статус; credentials в rollout не изменялись.
Disconnected Mac-хосты оставались offline.

## Границы

- Исторические события (`thr_n2k3j2q4y9` и др.) не переписывались; фиксы
  действуют на новые turn'ы.
- Два disconnected Mac-хоста не обновлялись (offline) — при появлении
  потребуется тот же pinned upgrade.
- С 2026-12-06 установка отслеживает semver range `^0.2.0` и резолвит
  immutable `v0.2.21` на merge `9ccf505`; feature-ветка больше не является
  release-каналом. Историческая branch-установка описана выше как этап rollout.
- Cron-steer: промпт во время cron-turn'а отклоняется и видимо падает после
  bounded retry (см. раздел выше) — steer'ить лучше между cron-turn'ами;
  quiet-window может делить один длинный engine-turn на несколько bounded
  bb-turn'ов (без дубликатов контента).
