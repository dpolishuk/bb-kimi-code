# AGENTS.md

Правила разработки bb-плагинов (agent harness / provider plugins) для [bb](https://github.com/get-bb/bb) — agentic IDE.

## Стиль работы

Мы работаем в **XP (Extreme Programming)** стиле:

- **TDD всегда.** Цикл RED → GREEN → REFACTOR обязателен: сначала падающий тест, потом минимальная реализация, потом рефакторинг. Код без предшествующего падающего теста не пишется. Исключений нет.
- **Маленькие шаги.** Каждое изменение — минимальный инкремент, который проходит тесты. Между шагами прогоняем тесты.
- **Простейшее работающее решение (YAGNI).** Не добавляем абстракции «на будущее» — только то, что требует текущий тест.
- **Постоянный рефакторинг.** После GREEN обязательно приводим код в порядок, пока тесты зелёные.
- **Частая верификация.** Перед утверждением «готово» — запуск проверок и предъявление их вывода. Никаких «должно работать» без доказательства.

## Принципы кода — SOLID

- **SRP** — один модуль/функция отвечает за одно. Bridge, декларация провайдера, парсинг и презентация — разные единицы.
- **OCP** — расширяем через декларации и схемы (extension kinds, capabilities), а не через правки существующих веток кода.
- **LSP** — реализации контрактов SDK (`defineProviderBridge`, RPC-контракты) соблюдают их сигнатуры точно, без «расширенных» отклонений.
- **ISP** — не реализуем capability-методы, которые провайдер не поддерживает: неизвестный метод отвечает `METHOD_NOT_FOUND (-32601)`, а не заглушкой.
- **DIP** — зависим от абстракций SDK (`@get-bb/plugin-sdk`), а не от внутренностей bb: никаких приватных `@bb/*` пакетов нигде, включая тесты.

## Структура плагина

Плагин — TypeScript-пакет, манифест — `package.json` с блоком `bb`:

```json
{
  "name": "bb-plugin-<name>",
  "type": "module",
  "bb": {
    "name": "<Human Name>",
    "description": "...",
    "branding": { "icon": "./icons/icon.svg" },
    "server": "./server.ts",
    "host": "./host.ts",
    "app": "./app.tsx",
    "skills": ["skills"]
  },
  "engines": { "bbPluginSdk": "<range>" }
}
```

- `bb.server` (обязательно) — бэкенд: `bb.providers.register(...)` для provider-плагинов, настройки (`bb.settings.define`), CLI-команды, agent tools.
- `bb.host` (опционально) — full-trust Node 22 ESM артефакт для host-демона; здесь живёт provider bridge.
- `bb.app` (опционально) — фронтенд (`definePluginApp`): UI-слоты, renderer'ы, иконки провайдера. Headless-плагину не нужен — удалить вместе с frontend-файлами скаффолда.
- `bb.skills` — `skills/<name>/SKILL.md` подмешиваются в треды агентов; документируем команды, настройки и ограничения плагина там.
- Plugin id = финальный компонент имени пакета минус префикс `bb-plugin-`. Id неймспейсит роуты, storage, настройки и CLI.

## Жёсткие правила импортов

- Разрешено: `@get-bb/plugin-sdk` (и его опубликованные subpaths `/provider-bridge`, `/host`, `/app`, `/testing`, `/provider-bridge/testing`), npm-пакеты, node builtins, свои файлы.
- **Запрещено**: любые `@bb/*` workspace-пакеты — marketplace-плагин их не резолвит. Тест, проверяющий это правило, обязателен.
- Runtime-зависимости (zod и т.п.) — в `dependencies`; типы и тулинг — в `devDependencies`. Пакеты, которые bb шимит в рантайме (react и др.), — только type-only devDependencies, никогда в `dependencies`.
- Bridge компилируется только против `@get-bb/plugin-sdk/provider-bridge` — SDK в `dependencies`, не только в devDependencies.

## Provider plugin (свой агент-харнесс)

Контракт: `docs/provider-plugin-api.md` и `docs/provider-bridge-protocol.md` в репозитории bb. Референс-пример: `examples/plugins/echo-provider`; большой рабочий пример: `plugins/provider-codex`.

**Декларация** (`bb.providers.register` в server):

- Объявляем только реально реализованное: capabilities, permission modes, fork, archive/rename, maintenance (health/usage/installation). Декларация и bridge не должны расходиться.
- Настройки провайдера — через `bb.settings.define`, передаём в bridge через `deriveProviderOptions(ctx)`. `experimental_bridgeOptions` — только для неизменяемых launch-фактов.
- Свои виды таймлайна — `extensionKinds` с zod-схемами (`<pluginId>/<name>`); свои иконки — `bb.branding.experimental_icons`.
- `env.passthrough` — только явно названные переменные демона.

**Bridge** (`experimental_providerBridge` в `bb.host`):

- Импорт модуля ничего не запускает — процессом владеет бутстрап демона.
- Транспорт: line-delimited JSON-RPC 2.0 по stdio. Невалидный запрос → `INVALID_PARAMS (-32602)`; неизвестный метод → `METHOD_NOT_FOUND (-32601)`; stdout охраняем от посторонних записей. Упавший молча запрос — недебажный 30-секундный таймаут, так не делаем.
- Handshake `initialize`: `grammarVersions: [3, 3]`, capability-факты только сужают декларацию, не расширяют.
- Bridge шлёт семантические дельты `thread/delta` (`item.open`, `item.textDelta`, `usage`, `turn.boundary`...) — **id mint'ит ассемблер рантайма**, bridge передаёт только provider-native ключи.
- Каждый принятый `turn/start` / `turn/steer` завершается ровно одним терминальным состоянием; промпт без работы всё равно даёт `turn.open` + `turn.boundary`.
- `thread/stop`: все owed-дельты на проводе **до** ответа; ресурсы треда освобождены.
- Ошибки — типизированные recovery hints (`authRequired`, `rateLimited`, `sessionArchived`, `staleTurn`, `restartRecommended`), никогда не текстовый матчинг.
- Провайдер-CLI запускаем через `experimental_spawnPortableProcess`, завершаем через `experimental_killPortableProcess`; своя env не протекает в дочерние процессы.
  - **Узкое исключение — внутренний spawn в wire-шиме** (`src/wire-shim.ts`, решение: [knowledge/decisions/wire-shim-inner-spawn.md](knowledge/decisions/wire-shim-inner-spawn.md)). Self-contained `node -e` программа шима не может импортировать `@get-bb/plugin-sdk`: enrolled host получает только собранный host-бандл, у голого `node -e` нет резолва к node_modules, а portable-process API — API процесса bridge, который не может породить собственного внука. Поэтому внутренний запуск CLI внутри шима — raw `child_process.spawn`, при соблюдении всех гарантий: внешний запуск спеки (`node -e <шим> -- kimi acp`) выполняет сам SDK через свою portable-машинерию (`createAcpAgentConnection` → `spawnManagedProcess` → `spawnPortablePipedProcess`, с process-group tree cleanup); argv статичен (массив, без `shell`, command/args дословно из спеки, собранной плагином); программа шима — статичная строка бандла, без чтения env и без секретов; владение сигналами/EOF явное (SIGTERM/SIGINT/SIGHUP форвардятся ребёнку, конец stdin форвардится, `close` ребёнка → выход с его кодом/сигналом, ошибка stdout → SIGTERM ребёнку). Исключение действует только для самодостаточных wire-нормализаторов на launch spec; любой другой запуск CLI — через portable API.
- Для ACP-агентов используем готовый кит `@get-bb/plugin-sdk/provider-bridge/acp` (диалекты `acp`, `cursor`, `grok`, `omp`, `opencode`).

## Тестирование (часть TDD-цикла)

- **Conformance**: `experimental_runBridgeConformance` из `@get-bb/plugin-sdk/provider-bridge/testing` гоняет канонический набор правил по bridge in-process. Все применимые правила зелёные.
- **Stream-тесты**: прогон дельт через реальный ассемблер кита, ассерты на канонических событиях.
- **Record/replay**: запись реальной сессии (`BB_PROVIDER_BRIDGE_RECORD_DIR`), коммит редacted-записей, паритет через `experimental_replayRecording` + `experimental_compareParity`.
- **Server-тесты**: загрузка плагина в fake host (`@get-bb/plugin-sdk/testing`).
- Тесты не импортируют app/workspace-код и не ассертят поведение хоста — только контракты плагина.
- Тестируем поведение, а не моки; моки — только на границах (процессы, сеть, файловая система).

## Команды разработки

```
bb plugin new <name>       # скаффолд
bb plugin install .        # установка из пути (--yes без промпта)
bb plugin dev              # пересборка + reload на каждом сохранении
bb plugin build            # обязательно перед install/release/marketplace
bb plugin types            # при дрейфе версий деклараций SDK
bb plugin reload <id>      # после правок установленного плагина
```

## Контрактная дисциплина

- Парсим свободный ввод на границе (zod), внутри — типизированные значения.
- В `package.json` объявляем только те поля манифеста и настройки, которые реально реализованы.
- Секретные настройки живут только на сервере; параметры фронтенда и персистентные значения — недоверенный ввод.
- CLI и agent tools возвращают ограниченный по размеру вывод (`PLUGIN_CLI_OUTPUT_MAX_BYTES`).
- Каждый сервис, расписание, слушатель, content script и ресурс — с dispose.
- Используем актуальные имена API; experimental-имена не переименовываем самовольно. Совместимые алиасы могут истекать после одного релиза.

## Верификация перед завершением

Перед «готово» обязательно:

1. Все тесты зелёные (conformance, stream, parity, unit).
2. `bb plugin build` проходит без ошибок.
3. Затронутые контракты (бэкенд, фронтенд, манифест, сгенерированный бандл) проверены; при необходимости — живой прогон (`bb plugin dev`).
4. Вывод проверок предъявлен — утверждения без доказательств не принимаются.
5. База знаний обновлена по правилам ниже, либо в отчёте отмечено, что обновление не требовалось.

## Использование базы знаний

В репозитории действует корпус знаний `knowledge/` в формате [OKF v0.2](https://github.com/GoogleCloudPlatform/open-knowledge-format/blob/main/SPEC.md). Инструкции harness (этот файл) живут вне bundle.

### Перед существенной задачей

- Прочитать `knowledge/index.md`.
- Выбрать относящиеся к задаче документы; при необходимости искать по `knowledge/` через `rg` и переходить по ссылкам. Не загружать весь корпус без необходимости.
- Проверять `status`, `stale_after` и основания `verified`. Просроченные сведения перепроверять по источникам, `deprecated` учитывать как историю.

### Во время работы

- Сверять критичные утверждения с текущими источниками (код, тесты, конфигурация, запиннённые ссылки в `sources`).
- При расхождении знаний и кода установить, что устарело или нарушено; не выбирать версию автоматически.
- Отделять подтверждённые факты от гипотез; непроверенное оставлять черновиком (`status: draft`).

### Перед завершением задачи

- Оценить, появились ли устойчивые знания: решение, инвариант, ограничение, причина ошибки или проверенная процедура.
- Обновить существующий документ либо создать новый со ссылками на основания (`sources`; для GitHub — по возможности с commit SHA).
- При изменении поведения обновить связанные знания в том же PR; поддерживать `index.md` и внутренние ссылки; значимые изменения фиксировать в `knowledge/log.md`.
- После существенной правки пересмотреть прежние `verified`; неподтверждённые сведения оставить черновиком. `verified` заполнять только после фактической проверки, с реальным проверяющим и временем.
- Не сохранять рутинный пересказ сессии и дубликаты.
- В отчёте указать обновлённые документы либо отметить, что обновление знаний не требовалось.
