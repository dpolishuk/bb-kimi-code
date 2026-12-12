---
okf_version: "0.2"
id: 2026-12-12-kimi-electron-run-as-node
title: Wire-шим не запускался в bb desktop — process.execPath это Electron без ELECTRON_RUN_AS_NODE
status: draft
created: 2026-12-12
stale_after: "2027-03-12"
sources:
  - id: issue-18
    resource: https://github.com/dpolishuk/bb-kimi-code/issues/18
    title: Отчёты dronya, marriva, akm77 (bb desktop 0.51.0/0.52.0, macOS arm64, Kimi CLI 2.9.1)
  - id: implementation
    resource: src/launch-shim.ts, wire-shim.test.ts
    title: Фикс в rewriteLaunchSpec и unit-тесты с подменой process.versions.electron
---

# Wire-шим не запускался в bb desktop

## Симптом

В v0.2.21 любой Kimi-тред в desktop-приложении bb падал на старте:
`ACP agent "/Applications/bb.app/Contents/MacOS/bb" exited (code 0, signal null)`.
Каталог моделей при этом обновлялся нормально, поэтому провайдер выглядел здоровым.

## Причина

`rewriteLaunchSpec` запускает агент как `process.execPath -e <программа> -- ... kimi acp`.
В desktop-приложении `process.execPath` — лаунчер Electron, а не Node: без
`ELECTRON_RUN_AS_NODE=1` он игнорирует `-e` и стартует приложение, которое сразу
завершается с кодом 0 до ACP-handshake. Релиз v0.2.21 проверяли под обычным Node,
где `-e` работает, поэтому дефект не проявился.

## Исправление

Когда `process.versions.electron` определён, `rewriteLaunchSpec` добавляет
`ELECTRON_RUN_AS_NODE: "1"` в `spec.env`, сохраняя остальные ключи и не копируя
`process.env`. По наблюдению akm77 в #18, хост собирает окружение сессии как
`{ ...withoutBridgeRuntimeEnv(process.env), ...launchSpec.env, ...dialectEnv }`,
а `withoutBridgeRuntimeEnv` удаляет `ELECTRON_RUN_AS_NODE` из унаследованного
окружения, поэтому ключ нужно задавать именно в `spec.env`. Это наблюдение
сделано на сборке host-артефакта (SDK 0.6.216) и не перепроверено автором PR.
Вне Electron спека не меняется. Unit-тесты в `wire-shim.test.ts` подменяют
`process.versions.electron`; обычный Node-раннер сам этот дефект не воспроизводит.

## Не проверено

Живой запуск в bb desktop (Electron) не выполнялся; требуется проверка на машине
с bb desktop после релиза.
