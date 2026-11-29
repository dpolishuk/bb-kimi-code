---
okf_version: "0.2"
id: 2026-11-28-kimi-scoped-oauth-usage
title: Scoped Kimi OAuth credentials ломают health и usage в bb
status: verified
created: 2026-11-28
verified:
  by: kimi-code
  at: "2026-11-28T15:17:27Z"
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
