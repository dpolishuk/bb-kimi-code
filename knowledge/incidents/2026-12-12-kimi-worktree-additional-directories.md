---
okf_version: "0.2"
id: 2026-12-12-kimi-worktree-additional-directories
title: Kimi-треды в managed worktree падали на workspace.additional_dir (.git/packed-refs)
status: draft
created: 2026-12-12
stale_after: "2027-03-12"
sources:
  - id: issue-19
    resource: https://github.com/dpolishuk/bb-kimi-code/issues/19
    title: Kimi thread.start падает на workspace.additional_dir must exist and be a directory
  - id: bb-fix
    resource: https://github.com/get-bb/bb/pull/8612
    title: Host-daemon отдаёт additionalDirectories отдельно от additionalWorkspaceWriteRoots (merged 2026-12-03, в desktop 0.52.0; 0.51.0 вышел 2026-12-02 без неё)
  - id: sdk-fallback
    resource: node_modules/@get-bb/plugin-sdk/dist/provider-bridge-acp-next.js (0.6.271, decodeAdditionalDirectories)
    title: SDK берёт additionalDirectories, а при его отсутствии откатывается на additionalWorkspaceWriteRoots
  - id: implementation
    resource: src/additional-directories.ts, additional-directories.test.ts, kimi-additional-directories.bridge.test.ts, host.ts
    title: Роутер и тесты, в том числе через настоящий SDK bridge
---

# Kimi-треды в managed worktree падали на additional_dir

## Симптом

`thread.start` в managed git-worktree падал с
`workspace.additional_dir must exist and be a directory: <repo>/.git/packed-refs`.

## Причина

Хост bb до 0.52.0 передаёт Git-метаданные worktree (в том числе файл
`packed-refs`) только в `additionalWorkspaceWriteRoots`. SDK без явного
`additionalDirectories` пересылает эти же пути как ACP `additionalDirectories`,
а Kimi требует, чтобы каждая запись была существующей директорией. Свежая версия
SDK одна проблему не решает: нужна ещё и новая сторона хоста (bb >= 0.52.0).

## Исправление

`src/additional-directories.ts`: если хост не прислал `additionalDirectories`,
плагин сам заполняет его существующими директориями из
`additionalWorkspaceWriteRoots`. Write roots не меняются, поэтому
`fs/write_text_file в `packed-refs` работает как раньше. Если хост (>= 0.52.0)
прислал `additionalDirectories`, поле не трогается. Проверено unit-тестами и
тестом через настоящий SDK bridge с fake ACP-агентом, который записывает
`session/new`.

## Не проверено

Живой запуск Kimi thread в worktree на bb 0.51.0 и 0.52.0. Директории Git-метаданных
(`objects`, `refs`, `logs`) по-прежнему попадают в `additionalDirectories` на
хосте до 0.52.0, как и до этого фикса; Kimi их принимает.
