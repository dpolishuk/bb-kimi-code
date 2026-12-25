---
okf_version: "0.2"
id: 2026-11-28-kimi-scoped-oauth-usage
title: Scoped Kimi OAuth credentials ломают health и usage в bb
status: verified
created: 2026-11-28
verified:
  by: kimi-code
  at: "2026-12-05T23:07:35Z"
stale_after: "2027-02-28"
sources:
  - id: kimi-auth-source
    resource: https://github.com/MoonshotAI/kimi-code/blob/a8f643ad2e7f197d6ec4409b7cdad8a544afad86/packages/oauth/src/managed-kimi-code.ts
    title: Kimi 2.7.3 resolveKimiCodeOAuthKey создаёт environment-scoped credential keys
  - id: kimi-token-wire
    resource: https://github.com/MoonshotAI/kimi-code/blob/a8f643ad2e7f197d6ec4409b7cdad8a544afad86/packages/oauth/src/types.ts
    title: TokenInfoWire сохраняет access_token в прежнем JSON-формате
  - id: live-verification
    resource: kimi-runtime-auth.test.ts, kimi-live.maintenance.test.ts и direct provider/health/provider/usage probe, 2026-11-28
    title: Scoped OAuth health/usage RED→GREEN и реальные live окна
  - id: discovery-bounds-verification
    resource: kimi-runtime-auth.test.ts (process-boundary doubles), dialect.test.ts (hermetic maintenance), kimi-live.maintenance/quota-gate/autonomous на Kimi 2.9.0, 2026-12-05
    title: Bounded discovery (deadline+SIGKILL), TTL-кэш и герметичные тесты — br-xi4.8
---

# Scoped Kimi OAuth credentials ломают health и usage в bb

## Симптом

При рабочем Kimi CLI provider health и Provider usage в bb показывают
`unauthenticated`. Панель обнаруживает host resources, но `getResource` тоже
возвращает `unauthenticated`, поэтому проблема не в discovery/UI.

## Причина

Kimi вычисляет OAuth key из oauth host и base URL. Для scoped environment это
`oauth/kimi-code-env-<hash>`, а файл — `~/.kimi-code/credentials/kimi-code-env-
<hash>.json`. Плагин читал только legacy `~/.kimi-code/credentials/kimi-code.json`.

На воспроизведённом host `kimi provider list --json` сообщал
`oauth.key = "oauth/kimi-code-env-0e4f99c69cc27850"` и
`baseUrl = "https://api.kimi.ai/coding/v1"`; legacy файла не было, scoped файл
существовал. Формат токена остался прежним (`access_token`). Отдельный
hardcoded `api.kimi.com/coding/v1/usages` также не учитывал configured base URL.

## Fix

`src/kimi-runtime-auth.ts` разрешает managed provider через bounded
`kimi provider list --json` и использует его `oauth.key`/`baseUrl`:

- file storage + безопасный basename внутри `~/.kimi-code/credentials`;
- scoped или legacy `oauth/kimi-code` filename;
- usage URL = configured base URL + `/usages`, trailing slash нормализуется;
- отказ discovery, malformed payload, keyring и path traversal возвращаются к
  legacy path/default URL, не к содержимому чужих файлов;
- stdout процесса ограничен и нигде не логируется, timeout завершает процесс;
- `readKimiAccountFromDisk` и `readKimiUsage` используют один resolver.

Provider Usage federation (`provider-usage.v1`) не меняется.

## Проверка

- RED: отсутствовал resolver; после первой реализации live probe дополнительно
  поймал отсутствующий JSON.parse текста provider process.
- GREEN: 8 focused tests покрывают scoped/legacy paths, JSON text, discovery
  failure, unsafe keyring/path traversal, trailing slash и обоих consumers.
- Полный unit: 80 passed / 12 live skipped; `tsc --noEmit` чист;
  `bb plugin build` успешен.
- Существующий `kimi-live.maintenance.test.ts` прошёл. Реальный provider health
  стал `ready`, usage — `ok` с `5h limit` и `Weekly limit` на scoped account.
- Значения credentials не читались в тестовых отчётах и не выводились.

## Ограничение

Изменение проверено на scoped file-based OAuth. Keyring storage по-прежнему
использует legacy fallback и не получает собственного читателя в этом fix.

## Аддендум 2026-12-05 (br-xi4.8): bounded discovery и TTL-кэш

Ревью remediation-эпика выявило два дефекта первой реализации resolver'а;
оба закрыты без изменения scoped-OAuth семантики:

- **Неограниченный timeout.** `readKimiProviderList` слал SIGTERM по
  дедлайну, но promise завершался только по `close`/`error`: процесс,
  игнорирующий SIGTERM, вешал discovery навсегда (RED-проба: тест упал по
  15-секундному таймауту). Теперь promise отклоняется ровно в дедлайн
  (default 5 s), SIGKILL следует через короткий grace period (default
  250 ms, тот же путь и на output-cap 1 000 000 UTF-16 code units — проверка
  `output.length` идёт до добавления каждого chunk, поэтому последний chunk
  может превысить лимит), поздний `close(0)` с валидным payload
  игнорируется, listener'ы и таймеры освобождаются.
- **Spawn на каждый вызов.** Каждый turn/start (quota gate), provider/usage
  и provider/health запускал `kimi provider list --json` заново. Теперь
  `createKimiRuntimeAuthResolver` кэширует сырой payload discovery на TTL
  5 минут: конкурентные вызовы делят один in-flight процесс, смена
  `PATH`/`HOME`/`KIMI_CODE_HOME` инвалидирует немедленно (fingerprint),
  неудачный discovery не кэшируется (следующий вызов повторяет попытку, как
  до кэша); неудачным считается и выход с кодом 0, но невалидным JSON —
  payload парсится внутри кэшированного promise, поэтому parse-ошибка
  отклоняет его и вытесняет именно эту запись (br-xi4.10). Кэшируется только
  provider discovery — результаты usage API по-
  прежнему запрашиваются на каждый вызов. Per-call seam `readProviderList`
  (исходный контракт PR #15) обходит кэш полностью.

Попутно герметизированы тесты: maintenance-тесты dialect раньше читали
реальные `~/.kimi-code` credentials и запускали настоящий kimi (SDK
`HostToolchain` подмешивает `/usr/local/bin` и shell-PATH в PATH ребёнка,
поэтому пустой stub PATH не изолирует — изолирует fake `kimi` первым в
PATH); live Stop-hook тест копировал реальный `config.toml` verbatim,
хотя тот содержит `api_key` — теперь копия проходит через
`sanitizeKimiConfigToml` (fixtures/kimi-config.ts), вырезающий строки с
secret-ключами; credential-хранилища по-прежнему только symlink'ятся.

Проверка аддендума: RED-пробы (hang по SIGTERM-ignore, credential-less
падения dialect) → GREEN; 17/17 runtime-auth, 33/33 dialect, полный
`npm test` 165 passed / 0 failed идентично на host и с пустым `HOME`;
`npm run typecheck` и `bb plugin build` чистые; live на Kimi 2.9.0:
maintenance (health ready + usage окна scoped-аккаунта), quota-gate
(typed `rateLimited`) и Stop-hook autonomous turn на санитизированном
конфиге — зелёные.

## Аддендум 2026-12-24: таймаут discovery не должен выглядеть как выход (#29)

Внешний отчёт #29: при scoped OAuth-входе без legacy-файла холодный
`kimi provider list --json` на нагруженном macOS занимал 13–26 с, дедлайн 5 с
истекал, `catch` возвращал legacy-путь, и usage/health показывали
`unauthenticated`, хотя CLI видел квоты.

- Вызывающий ждёт discovery не дольше 20 с (`PROVIDER_LIST_WAIT_MS`); bb 0.52.0
  ограничивает host-команды `provider.usage` и `provider.health`
  `COMMAND_TIMEOUT_MS = 30 s`, остаток ~10 с — на запрос usage и refresh токена.
- Процесс discovery не убивается по истечении ожидания: он работает до жёсткого
  дедлайна 60 с (`PROVIDER_LIST_TIMEOUT_MS`) с прежней очисткой SIGTERM → SIGKILL,
  а результат попадает в TTL-кэш и last-good, поэтому следующий refresh его видит.
- После сбоя или истечения ожидания берётся последний успешный payload того же
  fingerprint, если совпадает подпись SHA-256 `config.toml` (снятая до старта
  discovery) и файл учётных данных этого mapping ещё существует либо mapping
  содержит API-ключ. Результат
  discovery, во время которого `config.toml` изменился, не запоминается.
- Без mapping resolver берёт `api_key` из `config.toml`, если он там есть; иначе
  legacy-путь помечается как догадка (WeakSet). Если в legacy-файле есть
  пригодные учётные данные, usage и health работают по нему. Только если их нет,
  usage отдаёт `error` («retry»), а health через исключение из
  `readKimiAccountFromDisk` — `unknown`. Если discovery отработал и входа нет,
  остаётся `unauthenticated`.
- Ограничение: если аккаунт сменился, а окружение и `config.toml` не
  изменились, и старый файл учётных данных остался на диске, last-good может
  указать на прежний файл до следующего успешного discovery.
