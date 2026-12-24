---
okf_version: "0.2"
type: Contract
title: Обновление Kimi OAuth-токена при чтении usage
description: Как плагин сам обновляет 15-минутный access_token Kimi Code для usage-пробы, совместимо с Kimi CLI (endpoint, lock, атомарная запись).
status: draft
stale_after: 2027-03-12
tags: [kimi, oauth, usage, credentials]
sources:
  - id: kimi-oauth-constants
    resource: https://github.com/MoonshotAI/kimi-code/blob/2c23a7cce15492b98874c4aa4d1d850dec0cfee1/packages/oauth/src/constants.ts
    title: OAuth host (KIMI_CODE_OAUTH_HOST / KIMI_OAUTH_HOST / https://auth.kimi.com) и client_id
    author: team:MoonshotAI
  - id: kimi-oauth-refresh
    resource: https://github.com/MoonshotAI/kimi-code/blob/2c23a7cce15492b98874c4aa4d1d850dec0cfee1/packages/oauth/src/oauth.ts
    title: refreshAccessToken — POST form на /api/oauth/token, классификация ошибок, tokenFromResponse
    author: team:MoonshotAI
  - id: kimi-oauth-manager
    resource: https://github.com/MoonshotAI/kimi-code/blob/2c23a7cce15492b98874c4aa4d1d850dec0cfee1/packages/oauth/src/oauth-manager.ts
    title: порог обновления, proper-lockfile lock, перечитывание после invalid_grant
    author: team:MoonshotAI
  - id: kimi-oauth-storage
    resource: https://github.com/MoonshotAI/kimi-code/blob/2c23a7cce15492b98874c4aa4d1d850dec0cfee1/packages/oauth/src/storage.ts
    title: FileTokenStorage.save — tmp 0600 + fsync + rename
    author: team:MoonshotAI
  - id: issue-11
    resource: https://github.com/dpolishuk/bb-kimi-code/issues/11
    title: Usage card shows "session expired" every 15 min
    author: n1ck-ctrl
generated: { by: grok-bot, at: "2026-12-12" }
---

# Проблема

Access token Kimi Code живёт 15 минут (`expires_in: 900`). Kimi CLI
обновляет его только пока сам работает, поэтому после 15 минут без
Kimi-тредов usage-проба получала 401 и карточка показывала ложное
«session expired» (issue #11).

# Контракт обновления (из исходников Kimi CLI)

- `POST {oauthHost}/api/oauth/token`, `application/x-www-form-urlencoded`,
  поля `client_id=17e5f671-d194-4dfb-9706-5516cb48c098`,
  `grant_type=refresh_token`, `refresh_token`.[^kimi-oauth-constants][^kimi-oauth-refresh]
- `oauthHost`: `oauth.oauthHost` managed-провайдера из
  `kimi provider list --json`, иначе `KIMI_CODE_OAUTH_HOST` →
  `KIMI_OAUTH_HOST` → `https://auth.kimi.com`.
- Ответ 200 обязан содержать `access_token`, `refresh_token` (ротация) и
  положительный `expires_in`; `expires_at` считается локально.
- 401/403 или `invalid_grant` — refresh-токен недействителен; прочее —
  временный сбой.
- Порог: обновлять, когда осталось меньше `max(300s, expires_in * 0.5)`.[^kimi-oauth-manager]
- Сериализация: `proper-lockfile` на `<kimi home>/oauth/<credential name>`
  (`stale: 5000`, `realpath: false`); на Windows и при
  `KIMI_DISABLE_OAUTH_LOCK=1` lock не берётся.
- Запись: tmp рядом с файлом, mode 0600, fsync, chmod 0600, rename.[^kimi-oauth-storage]

# Поведение плагина (`src/kimi-oauth-refresh.ts`, `src/kimi-usage.ts`)

1. Токен в пороге и есть `refresh_token` → превентивный refresh. При
   временном сбое, пока старый токен ещё не истёк, проба идёт со старым.
2. Usage ответил 401/403 → один принудительный refresh и **один** повтор;
   повторный 401/403 → `expired`.
3. Под lock credentials перечитываются: если CLI уже ротировал токен,
   используется его токен без сетевого запроса. После `invalid_grant` через
   100 мс файл перечитывается ещё раз; если `refresh_token` сменился,
   берётся новый токен.
4. Нет `refresh_token` или `invalid_grant` без восстановления →
   `expired`; прочие сбои при уже истёкшем токене → `error` с HTTP-статусом
   без тел ответов и токенов.
5. Обновлённый набор мержится в существующий JSON (неизвестные поля
   сохраняются) — в отличие от CLI, который пишет только wire-поля.
6. Lock ждётся ограниченно (~10 с), затем `error` «refresh is busy».

7. **API-ключ** (`apiKey` управляемого провайдера из `kimi provider list --json`,
   иначе `api_key` из `config.toml`): используется как статический Bearer для
   `GET <baseUrl>/usages` только когда нет OAuth `access_token`. OAuth refresh с ним
   не выполняется; 401/403 → `error` «Kimi API key was rejected (HTTP …)», сам ключ
   не попадает в сообщения. Ни OAuth, ни ключа → `unauthenticated`.

`kimi-account.ts` не менялся: наличие `refresh_token` уже считается
валидной авторизацией.

# Проверка

Unit-тесты `kimi-usage-refresh.test.ts` (реальная ФС во временном
каталоге и реальный proper-lockfile, сеть — double на границе fetch) и
`kimi-runtime-auth.test.ts`. **Живой refresh против auth.kimi.com не
проверялся** — документ остаётся черновиком до проверки на реальном
аккаунте. Identity-заголовки, которые CLI добавляет к OAuth-запросам при
наличии identity, плагин не отправляет; их необходимость не проверена.

[^kimi-oauth-constants]: MoonshotAI/kimi-code `2c23a7cce15492b98874c4aa4d1d850dec0cfee1`, constants.ts.
[^kimi-oauth-refresh]: MoonshotAI/kimi-code `2c23a7cce15492b98874c4aa4d1d850dec0cfee1`, oauth.ts.
[^kimi-oauth-manager]: MoonshotAI/kimi-code `2c23a7cce15492b98874c4aa4d1d850dec0cfee1`, oauth-manager.ts.
[^kimi-oauth-storage]: MoonshotAI/kimi-code `2c23a7cce15492b98874c4aa4d1d850dec0cfee1`, storage.ts.
