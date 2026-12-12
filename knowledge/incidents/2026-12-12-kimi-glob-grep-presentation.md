---
okf_version: "0.2"
id: 2026-12-12-kimi-glob-grep-presentation
title: Kimi Glob/Grep строки показывают имя инструмента или каталог вместо паттерна (#6)
status: draft
created: 2026-12-12
stale_after: "2027-03-12"
sources:
  - id: issue
    resource: https://github.com/dpolishuk/bb-kimi-code/issues/6
    title: "Kimi file/search tool rows show the tool name instead of the path"
  - id: live-probe
    resource: kimi 2.10.0 через локальный OpenAI-совместимый model double, bridge JSON-RPC harness
    title: ACP tool_call/tool_call_update для Read, Glob, Grep, Bash и дельты bb на SDK 0.6.138 и 0.6.271
  - id: implementation
    resource: src/dialect.ts и dialect.test.ts
    title: classifyKimiSearchToolCall и unit-тесты
---

# Наблюдение (kimi 2.10.0, 2026-12-12)

- Kimi открывает Read, Glob и Grep как ACP `kind: "read"` с title = имя инструмента
  (`Read`, `Glob`, `Grep`), без `rawInput` и `locations`. Строка bb: `Read file Glob`.
- `in_progress` update несёт `rawInput` (`{ path }`, `{ pattern, path? }`),
  `locations: [{ path: <файл или корень поиска> }]` и описательный title:
  `Reading <path>`, `Searching <pattern>`, `Searching for '<pattern>' in <path>`.
- SDK 0.6.271 (PR #21) добавляет `toolItemRefreshNeeded`: строка обновляется, когда
  аргументы приходят. Read становится `fileRead` с именем файла, Bash — командой.
- Для Glob/Grep SDK видит `locations` = корень поиска и классифицирует вызов как
  `fileRead` этого каталога: строка `Read file <имя каталога>`, паттерн теряется.
  Значит, SDK 0.6.271 закрывает #6 только для Read (и Bash), но не для Glob/Grep.
- На SDK 0.6.138 обновления во время выполнения нет: строка остаётся `Read file Glob`
  до `item.close`, где Glob/Grep тоже закрываются как `fileRead` каталога.

# Решение

`classifyToolCall` диалекта после классификации Agent/AgentSwarm распознаёт
Glob/Grep по title (`Glob`/`Grep` или `Searching …`/`Searching for '…'`) и при
наличии `rawInput.pattern` возвращает item `search` (mode `path` для Glob,
`content` для Grep) с presentation, где title = паттерн, detail = path/glob.
До прихода аргументов и для Read диалект возвращает `undefined` (поведение SDK).
