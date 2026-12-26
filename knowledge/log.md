# Directory Update Log

## 2026-12-26

* **Release v0.2.23**: версия в `package.json` и `package-lock.json` поднята 0.2.22 → 0.2.23;
  README Compatibility обновлён: релиз 0.2.23. Состав с `v0.2.22`: PR #28
  (исправляет #27 — заголовки тредов из секции `Task:` шаблона метаданных bb),
  #31 (Kimi K3.2 Flash в bb для входа по API-ключу), #30 (не сообщать, что Kimi
  разлогинен, когда discovery провайдера истекает по таймауту, #29), #24
  (provider/usage с API-ключом без OAuth-логина), #32 (оставшиеся замечания
  CodeRabbit к #30: привязка OAuth bearer к endpoint, quota gate только по
  привязанному usage, fallback после смены `config.toml`). Ранее подготовленная
  ветка `release/v0.2.23` (только #28) не публиковалась и устарела.

* **PR #32, ревью CodeRabbit на `02a0071`**: (1) если discovery упал, пока `config.toml` ещё совпадал с подписью на начало вызова, а `config.toml` изменился позже, уже внутри пути `catch` (например, пока last-good mapping читал legacy-файл учётных данных), возвращаемый fallback (config API-key или legacy-догадка) теперь тоже помечается `isKimiResolvedAfterConfigChange`: подпись сверяется с начальной после чтения last-good и перед возвратом fallback. (2) Тест catch-path при изменении конфига во время неудачного discovery больше не использует таймер 800 мс: дочерний процесс ждёт marker-файл release, который тест пишет после смены `config.toml` и в `finally`, где также дожидается завершения вызова.

* **PR #32, ревью CodeRabbit на `092ed50`**: (1) если discovery падает или не укладывается в ожидание, а `config.toml` изменился, пока discovery шёл, путь `catch` (last-good, config API-key fallback, legacy-догадка) теперь сравнивает подпись `config.toml` с подписью на момент начала вызова и помечает результат `isKimiResolvedAfterConfigChange`, поэтому quota gate не останавливает ход по usage ключа-преемника. (2) Тест конкурентного retry всегда освобождает дочерний процесс A в `finally` и дожидается завершения обоих вызовов до удаления временных каталогов. (3) Два trivial-замечания не менялись: gate намеренно не использует usage не привязанного legacy fallback, потому что этот файл может принадлежать другому локальному аккаунту; более поздние maintenance-чтения сохраняют признак unbound у закэшированного результата rediscovery, иначе legacy-токен снова мог бы обновляться.

* **PR #32, ревью CodeRabbit на `8badc9f`**: (1) если у managed-провайдера есть API-ключ и scoped OAuth-ссылка с непригодным именем файла, mapping теперь идёт по ветке API-key провайдера и сохраняет `apiKeyUsageUrl` из `baseUrl` провайдера, поэтому ключ не уходит на дефолтный usage endpoint. (2) Результат, который resolve вернул после того, как отбросил discovery из-за изменения `config.toml` во время discovery (новый scoped OAuth-файл, API-ключ текущего конфига, last-good или fallback), помечается `isKimiResolvedAfterConfigChange`. Quota gate для такого результата сразу возвращает повторяемую ошибку: не обновляет учётные данные и не останавливает ход по его usage. Обычное чтение `provider/usage` не меняется, а следующий вызов, начатый уже под новым конфигом, этой пометки не получает. (3) На границе discovery JSON описан типизированной zod-схемой; поля остаются `unknown`, лишние ключи сохраняются, поэтому прежняя снисходительная обработка не изменилась. (4) Тест конкурентного retry синхронизирован marker-файлами вместо ожиданий 400 мс и 1,5 с. (5) Уточнена запись Fix #29: для просроченного не привязанного legacy-токена health по-прежнему считает аккаунт найденным, а usage возвращает повторяемую ошибку без обновления.

## 2026-12-25

* **PR #32, ревью CodeRabbit на `05a3098`**: (1) если повторная попытка discovery после изменения `config.toml` присоединяется к discovery, которую другой вызывающий запустил как свою первую попытку, legacy fallback теперь тоже помечается как не привязанный к аккаунту: условие учитывает и собственную повторную попытку вызова (`attempt > 0`), и признак rediscovery у результата. Если такой вызов после изменения конфига уходит на last-good, last-good без scoped OAuth-файла тоже считается не привязанным. (2) Запись выше уточнена: при настроенном API-ключе возвращается usage ключа, повторяемая ошибка — только без ключа. (3) JSON discovery разбирается один раз на границе (`parseDiscoveryPayload`), а проверка scoped OAuth-ссылки вынесена в общий `scopedOAuthReference`, который используют и маппинг, и проверка не привязанного fallback.

* **PR #32, ревью CodeRabbit на `b84ba20`**: (1) признак «не привязан к аккаунту» (`isKimiUnboundFallback`) теперь хранится вместе с результатом discovery: payload помнит, что получен повторным discovery после изменения `config.toml`. Поэтому при повторном использовании из TTL-кэша (маппинг на попытке 0) и из last-good legacy-файл не теряет пометку и не обновляется. (2) Если legacy-токен не привязанного fallback просрочен или отклонён endpoint'ом, а API-ключ настроен, `readKimiUsage` сначала пробует API-ключ на его собственном endpoint'е: если запрос с API-ключом выполнен, возвращается usage этого ключа (в том числе ошибка, если ключ отклонён или endpoint недоступен), а повторяемая ошибка fallback возвращается, только если API-ключ не настроен; legacy-файл не меняется. (3) Quota gate сравнивает каталоги профилей по каноническому пути (`realpathSync`, для несуществующего пути — `resolve`), поэтому symlink на профиль хоста считается тем же профилем. (4) Из повторно перечисленных архитектурных замечаний: повторный discovery, выбравший управляемый API-key провайдер при существующем legacy OAuth-файле, теперь тоже помечает legacy-файл как не привязанный (закрыто тем же механизмом, что и (1)); quota gate больше не останавливает ход по usage не привязанного legacy fallback (`ignoreUnboundFallbackUsage`: такой legacy OAuth usage для gate даёт ошибку, gate пропускает ход; usage API-ключа используется как раньше), а обычное чтение `provider/usage` по-прежнему показывает эти окна. Замечание maintenance-чтения про last-good с пустым списком провайдеров закрыто пунктом (1). Тривиальное замечание про отдельный каталог конфига с тем же аккаунтом не менялось: чтобы понять, что разные каталоги используют один аккаунт, нужно сравнивать их конфигурацию и хранилище учётных данных, а пропуск проверки лишь теряет подсказку, но не обходит квоту провайдера.

* **PR #32, ревью CodeRabbit на `cf8924a`**: (1) если после изменения `config.toml` во время discovery повторный discovery успешен, но не содержит управляемого провайдера, legacy-файл по умолчанию (или config api_key fallback на нём) помечается как не привязанный к аккаунту (`isKimiUnboundFallback`). Первый успешный discovery без управляемого провайдера по-прежнему считается обычным legacy-входом. (2) Не привязанный fallback больше не обновляется ни при каком чтении usage, включая фоновое чтение maintenance `provider/usage`: в запросе `provider/usage` нет признака, который отличал бы явный запрос пользователя от фонового, поэтому обновление таких fallback отключено всегда. Просроченный или отклонённый токен даёт повторяемую ошибку, файл не меняется. (3) Quota gate не проверяет ход, launch-опции которого задают другой профиль Kimi (`KIMI_CODE_HOME`/`HOME`), и пропускает его: usage резолвится из окружения host-процесса, и после смены host-конфига повторный discovery мог бы указать gate на другой scoped-аккаунт. (4) На пути сбоя discovery подпись `config.toml` перепроверяется после чтения config api_key fallback; при изменении возвращается legacy-догадка. (5) API-ключ не отправляется на `http:` endpoint, кроме loopback (`localhost`, `127.0.0.1`, `::1`); иначе нужен `https:`. (6) Тест про обновление просроченного legacy-токена догадки переписан: теперь он проверяет, что запросов нет и файл не изменился.

* **PR #32, ревью CodeRabbit на `4378910`**: (1) endpoint API-ключа хранится отдельно (`apiKeyUsageUrl`) независимо от наличия OAuth-токена в legacy-файле; `readKimiUsage` отправляет API-ключ только на него, поэтому если OAuth-токен исчез после резолва, ключ не уходит на дефолтный OAuth endpoint. OAuth-токен по-прежнему не отправляется на endpoint API-ключа (`apiKeyEndpoint`). (2) Результаты fallback после сбоя discovery (config api_key fallback и legacy-догадка) помечаются как не привязанные к аккаунту сессии (`isKimiUnboundFallback`); quota gate вызывает `readKimiUsage` с `skipUnboundFallbackRefresh` и для таких результатов не обновляет и не ротирует legacy-учётные данные: просроченный или отклонённый токен даёт повторяемую ошибку, gate пропускает ход. Обычный `provider/usage` обновляет как раньше.

* **Follow-up к #30: оставшиеся minor-замечания CodeRabbit**:
  (1) если discovery упал и legacy-файл догадки содержит просроченный
  `access_token` без `refresh_token`, `readKimiUsage` больше не ходит с ним на
  endpoint (и не отвечает `expired` или `ok`), а возвращает повторяемую ошибку
  discovery — то же правило пригодности `hasValidCredential`, что и у health,
  который в этом случае даёт `unknown`; пригодный legacy-токен по-прежнему
  используется. (2) Фикстура issue #29 в `kimi-runtime-auth.test.ts` явно
  задаёт `KIMI_CODE_HOME` на временный home. (3) Запись Fix #29 в этом журнале и
  аддендум инцидента уточнены: last-good требует совпадения подписи
  `config.toml`, результат discovery с изменившимся конфигом не запоминается,
  а ошибка/unknown наступают только когда legacy-учётные данные непригодны.
  (4) Пробел TTL-кэша закрыт в `f693220` (подпись в записи кэша), но оставался
  путь успешного результата: вызывающий, дождавшийся discovery, во время
  которой изменился `config.toml`, получал payload старого конфига. Теперь
  payload несёт подпись, снятую до старта discovery, и при несовпадении с
  текущей не маппится: discovery запускается ещё раз для нового конфига, а
  если конфиг снова изменился — это считается сбоем discovery. Повторный
  discovery получает только остаток общего ожидания `waitMs` одного вызова
  (замечание Codex к `815de86`), поэтому вызов не ждёт дольше 20 с. Замечание
  CodeRabbit о работе quota gate после его дедлайна 2,5 с не менялось: оно
  требует отмены работы конкретного запроса и выходит за рамки этого PR.

## 2026-12-24

* **Кэш discovery учитывает `config.toml` (ревью Codex на merge #30 в #24)**: TTL-кэш
  результата `kimi provider list --json` проверял только отпечаток окружения
  (PATH/HOME/KIMI_CODE_HOME), поэтому после смены или ротации `api_key` в том же
  профиле usage до 5 минут отправлял прежний ключ. Теперь запись кэша хранит
  SHA-256 `config.toml`, и при несовпадении discovery запускается заново.
  Тест: `respawns discovery within the TTL after config.toml changes`.

* **Merge main (с #30) в PR #24 (usage по API-ключу)**: конфликты в
  `src/kimi-runtime-auth.ts`, `src/kimi-usage.ts` и `kimi-runtime-auth.test.ts`
  разрешены с сохранением обоих поведений. Из #30: ожидание discovery до 20 с при
  жёстком дедлайне 60 с, last-good mapping с подписью SHA-256 `config.toml`,
  снятой до старта discovery, и пометка legacy-догадки
  (`isKimiDiscoveryGuess`), из-за которой сбой discovery не выглядит выходом из
  аккаунта. Из #24: `apiKey` управляемого провайдера в результате resolver'а,
  fallback на `api_key` из `config.toml` через `readTomlDocument` и zod-проверка
  записей квот. Порядок при сбое discovery: last-good mapping (в том числе
  API-key mapping, которому не нужен файл учётных данных), затем `api_key` из
  `config.toml`, и только если ключа нет — legacy-догадка. В `readKimiUsage`
  API-ключ проверяется раньше пометки догадки. Тесты обоих PR сохранены.

* **K3.2 Flash для входа по API-ключу**: Kimi CLI 2.11.0 добавляет
  `kimi-code/k3.2-flash` в `config.toml` только после OAuth-входа, поэтому bb не
  показывал K3.2 пользователям с API-ключом. Плагин перед `model/list` и
  запусками сессий дописывает недостающую таблицу модели в config.toml Kimi
  (только добавление, идемпотентно, конфиги с inline/dotted-определением моделей
  не трогаются, выключатель `BB_KIMI_MODEL_CONFIG=0`). Решение:
  [decisions/k32-flash-api-key-model-config.md](decisions/k32-flash-api-key-model-config.md).

* **Fix #29: медленный `kimi provider list --json` больше не выглядит как выход из аккаунта**:
  при managed scoped OAuth-входе (файл `kimi-code-env-<hash>.json`, без legacy
  `kimi-code.json`) discovery с дедлайном 5 с падал по таймауту, resolver молча
  возвращал legacy-путь, и `readKimiUsage` отдавал `unauthenticated`, а provider
  health — `unauthenticated`. Теперь вызывающий ждёт discovery не дольше 20 с
  (бюджет host-команд `provider.usage`/`provider.health` в bb 0.52.0 —
  `COMMAND_TIMEOUT_MS = 30 s`), а сам процесс discovery продолжает работать в фоне
  до жёсткого дедлайна 60 с и заполняет кэш и last-good. При сбое или истечении
  ожидания используется последний успешный mapping того же окружения
  (PATH/HOME/KIMI_CODE_HOME), если совпадает подпись SHA-256 `config.toml` и его
  файл учётных данных ещё существует либо mapping содержит API-ключ (результат
  discovery, во время которого
  `config.toml` изменился, не запоминается); иначе resolver берёт `api_key` из
  `config.toml`, а если ключа нет — legacy-путь как догадку. Если в legacy-файле
  есть пригодные учётные данные, health считает аккаунт найденным. Usage работает
  по этому файлу, только если `access_token` не просрочен или настроен API-ключ.
  Для не привязанного fallback с просроченным `access_token` usage возвращает
  повторяемый `error` без обновления токена, даже если есть `refresh_token`; если
  настроен API-ключ, usage сначала использует его. Только если пригодных учётных
  данных нет, usage возвращает `error` с сообщением о повторе, а
  `readKimiAccountFromDisk` бросает `KimiDiscoveryUnavailableError`, что bridge
  показывает как health `unknown`. Настоящий выход из аккаунта (discovery отработал) по-прежнему
  `unauthenticated`. Очистка процессов (SIGTERM → SIGKILL) и дедлайн quota gate
  2,5 с не менялись. Аддендум в
  [2026-11-28-kimi-scoped-oauth-usage](incidents/2026-11-28-kimi-scoped-oauth-usage.md).
  Живая проверка на нагруженном macOS-хосте не выполнялась.

## 2026-12-15

* **Fix #27: заголовки тредов из шаблона bb**: bb (0.46.1–0.52.0) шлёт в AI-сервис
  `kimi-code` не текст задачи, а отрендеренный шаблон `generateThreadMetadata`
  («You create concise titles for coding tasks.…Task:…»). `generateKimiTitle()`
  возвращал весь промпт, и после #22 (`status()` стал ready) все треды получали
  заголовок «You create concise titles for coding tasks». Теперь шаблон
  распознаётся: заголовок берётся из секции `Task:` (до секций follow-ups /
  agent replies / current title или финальной языковой инструкции); при
  регенерации сохраняется текущий заголовок. Прочие промпты обрабатываются как
  раньше. Фикстуры с текстом шаблона из bb-app 0.52.0 и 0.46.1:
  `fixtures/bb-thread-title-prompts.ts`. Живая проверка в bb desktop не выполнялась.

## 2026-12-14

* **Release v0.2.22 подготовлен (ветка `release/v0.2.22`, не опубликован)**:
  версия в `package.json` и `package-lock.json` поднята 0.2.21 → 0.2.22;
  README Compatibility обновлён: релиз 0.2.22, закреплённый SDK 0.6.271.
  Состав с `v0.2.21`: PR #21 (ELECTRON_RUN_AS_NODE для wire-шима в bb desktop,
  #18; SDK 0.6.271 и фильтр не-директорий в `additionalDirectories` для
  managed worktree, #19), #10 (статус и установка обновлений Kimi CLI, #3),
  #13 (матрица поддержки Kimi Code 2.5.0–2.7.3, только документация),
  #22 (обновление Kimi OAuth-токена для usage, #11), #23 (Glob/Grep как
  search с паттерном, #6). Повод — запрос релиза в #25. Тег и релиз не
  создавались; PR #24 в релиз не входит.

## 2026-12-12

* **Fix (usage по API-ключу)**: `provider/usage` возвращал `unauthenticated`, когда Kimi
  настроен на `api_key`, а не на OAuth, хотя `GET <baseUrl>/usages` с этим ключом отвечает
  200. `resolveKimiRuntimeAuth` теперь отдаёт `apiKey` управляемого провайдера
  (`kimi provider list --json` → `apiKey`, при сбое discovery — `api_key` из
  `config.toml`, секция `[providers."managed:kimi-code"]`, с учётом `KIMI_CODE_HOME`), а
  `readKimiUsage` использует его как Bearer, только если нет OAuth `access_token` (OAuth и
  refresh из #22 имеют приоритет и не менялись). С ключом OAuth refresh не вызывается;
  401/403 → `error` «Kimi API key was rejected», ключ в сообщения не попадает. RED→GREEN:
  `kimi-usage-api-key.test.ts` + 5 тестов в `kimi-runtime-auth.test.ts`. Живьём (kimi 2.10.0,
  изолированный HOME только с `api_key`): `dist/host.js` `provider/usage` → `ok`
  (5h + Weekly), без ключа → `unauthenticated`; `kimi-live.maintenance.test.ts` passed.
  Контракт: [kimi-oauth-refresh](contracts/kimi-oauth-refresh.md).

* **Fix #18 (draft)**: `rewriteLaunchSpec` добавляет `ELECTRON_RUN_AS_NODE=1` в
  `spec.env`, когда плагин работает под Electron (bb desktop), иначе
  `process.execPath -e` стартует приложение вместо шима. Добавлен инцидент
  [2026-12-12-kimi-electron-run-as-node](incidents/2026-12-12-kimi-electron-run-as-node.md);
  живая проверка в bb desktop не выполнялась.
* **SDK 0.6.138 → 0.6.271** (#19, на основе PR #20): в dialect.test.ts передаётся
  обязательный контекст в maintenance hooks, `presentation` стал optional;
  `tsc --noEmit`, vitest и `bb plugin build` зелёные. Версия плагина не менялась.
* **Worktree roots (#19, CodeRabbit на PR #21)**: bump SDK один не чинит хосты bb < 0.52.0 —
  они шлют `.git/packed-refs` только в `additionalWorkspaceWriteRoots`, а SDK 0.6.271 откатывается на них
  для ACP `additionalDirectories`. `src/additional-directories.ts` заполняет `additionalDirectories`
  существующими директориями, если хост его не прислал. Инцидент
  [2026-12-12-kimi-worktree-additional-directories](incidents/2026-12-12-kimi-worktree-additional-directories.md);
  живая проверка не выполнялась.
* **Fix (#10, merge с `main`)**: ветка влита с `origin/main` (merge, без
  rebase/force-push); `host.ts` без удалённого `handshake-fork`:
  `withKimiInstallation` обёрнут вокруг `routeKimiLaunchesThroughWireShim`
  внутри `mapPlanPromptMode` (shim правит только session-launch запросы).
  CodeRabbit: статус installation теперь выбирает executable и читает его
  версию под `acpLaunchSpec.env.PATH` (а не PATH bridge); тест
  `officialKimiExecutablePath` ожидает `kimi.exe` на win32.
  Проверки: typecheck, 180 passed/24 skipped, `bb plugin build`.
* **Usage сам обновляет Kimi OAuth-токен (issue #11)**: новый
  `src/kimi-oauth-refresh.ts` повторяет refresh-контракт Kimi CLI
  (`MoonshotAI/kimi-code@2c23a7c`): превентивный refresh в пороге
  `max(300s, expires_in*0.5)`, один refresh+retry после 401/403, общий с CLI
  proper-lockfile lock, атомарная 0600-запись с сохранением неизвестных полей,
  восстановление после конкурентной ротации. Новый контракт
  [kimi-oauth-refresh](contracts/kimi-oauth-refresh.md) (draft: живой refresh
  не проверен). Вероятно, объясняет `expired` на Mac mini из записи 2026-12-06.
* **#6 Glob/Grep presentation**: live-проверка на kimi 2.10.0 показала, что SDK 0.6.271 обновляет строки Read/Bash, но Glob/Grep закрывает как fileRead корня поиска; dialect теперь показывает Glob/Grep как search с паттерном. См. [инцидент](incidents/2026-12-12-kimi-glob-grep-presentation.md) (черновик).

## 2026-12-06

* **Release v0.2.21 опубликован и переведён на semver-канал**: PR #17 влит в
  `main` merge `9ccf505`; merged tree совпал с reviewed `ba0611a` и прошёл
  166 unit tests / 24 live-gated skipped, typecheck и `bb plugin build`.
  Immutable tag `v0.2.21` запушен на `9ccf505`; catalog range `^0.2.0`
  редактировать не потребовалось. Установка переключена с feature-ветки на
  `git:https://github.com/dpolishuk/bb-kimi-code.git@^0.2.0`; `bb plugin
  source` резолвит `v0.2.21 (9ccf50580e15)`, plugin 0.2.21 running,
  `bb plugin outdated` — current. Real-bb release smoke
  `thr_fy285cxpmi` вернул `KIMI-0.2.21-RELEASE-OK` (тред заархивирован).
  На обоих connected hosts Kimi CLI 2.9.0, provider available и все 6 моделей
  доступны. Usage на mycaller.xyz `ok`; на Dmitry's Mac mini свежий
  `--refresh` остаётся `expired` — требуется host-local `kimi login`,
  credentials не изменялись. Offline-хосты не трогали. Nonblocking
  presentation-race остаётся отдельным `br-4r3`.

## 2026-12-05

* **Cleanup (br-xi4.11, финал merge record + deferral неблокирующей гонки)**:
  документационная уборка после dual final gate, без смены production
  behavior. `docs/architecture.md`: канонический conformance count 16→17
  (пересчёт br-xi4.9 на том же SDK 0.6.138). Инцидент autonomous-fs-write:
  историческая запись 16/16 аннотирована пересчётом в фактические 17/17;
  ограничение concurrent same-path заострено — гонка может дать лишний пустой
  fileChange и, в зависимости от чередования завершений (completion
  interleaving), standalone duplicate content-событие; добавлена ссылка на
  follow-up br-4r3. `knowledge/index.md`: project-state summary обновлён со
  stale v0.1.0 на актуальный plugin v0.2.21. PR #17 body: unit verification
  обновлено до 166 passed / 24 live-gated skipped, final/installed commit,
  br-4r3 упомянут как nonblocking follow-up. Ответ на Codex P2
  discussion_r4814106814 (`src/wire-shim.ts:269`): гонка подтверждена как
  узкая presentation-only; thread resolved.

  Deferral br-4r3 (P2, nonblocking): два overlapping turn-less
  `fs/write_text_file` для одного пути порождают отдельные синтезированные
  `bb-fswrite` call'ы; SDK unique-path merge может эмитить standalone write
  плюс пустой синтезированный fileChange. Доказательства, что гонка —
  presentation-only: файлы реально записаны и корректны, turn'ы сбалансированы
  (bounded), нет `provider/unhandled` и нет зависшего turn'а; узкое
  precondition — только concurrent same-path без открытого turn'а до первого
  ответа. Уже bounded/задокументировано в br-xi4; fix (serialize same-path
  synthesized writes / `pendingWrites` в `nativeEditCallWouldMerge`) отложен
  в br-4r3 как post-epic polish, не acceptance failure br-xi4.

* **Remediation (br-xi4.10, финальные находки ревью PR #17)**: закрыты три
  поздние находки CodeRabbit. (1) `wire-shim.test.ts`: каждый spawn'нутый
  шим трекается (`trackShim` в `startShim` и в двух прямых spawn-тестах),
  top-level `afterEach` терминирует и дожидается оставшихся (SIGTERM →
  grace 1 s → SIGKILL, resolve по `close`), поэтому упавший или
  затаймаутивший тест больше не оставляет шим и fake-агента жить;
  close-based ассерты и readiness-handshake'и сохранены. Failure-mutation
  проверка (временные PROBE-тесты, не закоммичены): принудительное падение
  сразу после spawn — с фиксом /proc-скан не находит ни шима, ни агента
  (5/5 прогонов), с заглушенным трекингом находит ровно оба процесса.
  (2) `kimi-runtime-auth`: кэш discovery больше не удерживает malformed
  JSON — payload парсится внутри кэшированного promise, parse-ошибка
  отклоняет его и вытесняет именно эту запись (guard `cache === entry`),
  in-flight sharing для валидных результатов, TTL/fingerprint-инвалидация
  и failure-семантика неизменны; RED-тест (zero-exit с невалидным JSON →
  после «починки» CLI следующий вызов respawn'ит discovery: counter «xx»,
  scoped-результат) падал на старом коде ровно на reuse из кэша;
  timeout/SIGKILL-путь не тронут (18/18 runtime-auth). (3) Аддендум
  scoped-OAuth инцидента: output-cap описан как 1 000 000 UTF-16 code units
  с проверкой `output.length` до добавления каждого chunk, поэтому
  последний chunk может превысить лимит — соответствует коду и тестам.
  Верификация: `npm test` 166 passed / 24 skipped (live-gated) на обычном
  и на пустом HOME, typecheck и `bb plugin build` чистые, live maintenance
  на Kimi 2.9.0 зелёный (health ready, реальный semver, usage).
* **Remediation (br-xi4.9, коррекция свидетельств релиза)**: перечитка
  персистентных событий `thr_h4pa94xrv5` (`bb thread log --json --all`, 1534
  события) **опровергла** нарратив «cron-turn удерживает steer молча 12+
  минут»: оба steer'а отклонены `-32600 turn.agent_busy`, транслированы шимом
  (`reason: session_busy` в detail `provider/error`) и видимо завершились
  `turn/completed failed` за 8.4 с (steer 1: requested +157.0 с → failed
  +165.4 с) и 10.3 с (steer 2: +910.4 с → +920.7 с); cron-turn стримил
  item-дельты ПОСЛЕ steer'а; движковый wire.jsonl не содержит probe
  `turn.prompt` — ожидаемо для rejected, не queued. `br-nut` закрыт как
  недействительный; нарратив исправлен в rollout/busy инцидентах (старые
  формулировки сохранены с пометками), SKILL.md и теле PR #17. Живой
  conformance-прогон на том же SDK 0.6.138 подтвердил **17/17** канонических
  правил — записанное «16/16» было ошибкой подсчёта; исправлено в README
  badge, banner, решении acp-over-custom-bridge и rollout-инциденте.
  Review-находки PR #17: `provider.error` → `provider/error` в ассертах
  собранных событий (4 места, ранее вакуумные) + статус turn'а в direct-write
  live-тесте; wire-shim тесты — `close` вместо `exit` и readiness-handshake
  чанков вместо фиксированной задержки; contention-тесты autonomous теперь
  требуют доказательства busy-окна из собранных нативных bb-событий
  (turn/input/accepted probe'а между завершением launch-turn'а и завершением
  автономного turn'а — промах окна падает громко, а не проходит вакуумно) и
  ответа probe'а отдельным agentMessage-item'ом (ассемблер минтит item id на
  сообщение; у сырых дельт ключ per-channel, идентичность сообщений есть
  только в собранных событиях);
  runbook пинит 2.7.3 бинарь (`/root/.kimi-code/bin/kimi-2.7.3.backup`) для
  сравнения; списки покрытия `BB_KIMI_COMMAND` дополнены fs-write/progress.
  package-lock синхронизирован с 0.2.21. Плагин переустановлен на финальном
  коммите `b42120b` (bb plugin update из git-ветки; Kimi 2.9.0 на обоих
  хостах); повторный real-bb smoke в изолированных тредах (все остановлены и
  заархивированы): live output (форма идентична rollout'у — уточнён
  пересчёт дельт в сценарии 1), background+file (`background: true`, thread
  scope, diff), no-turn write через 48 с после launch-turn'а (0
  unhandled), busy-visible (steer в poem-cron-turn → provider/error
  `turn.agent_busy`/`session_busy` + failed через 7.2 с; контрольный steer
  в паузу доставлен ровно раз), retry progress (attempt 2 → 3 → ответ,
  3 запроса к double), failed turn (typed `provider.api_error`, failed).
  Треды: `thr_dms6ekx78y`, `thr_6hegp6396c`, `thr_btmd6rvdnp`,
  `thr_gv44ssmxp7`, `thr_5w8ntatqyp`, `thr_antsp663ry`, `thr_xznve7629h`.

* **Remediation (br-xi4.8, bounded discovery + герметичные тесты)**:
  `readKimiProviderList` больше не висит на процессе, игнорирующем SIGTERM, —
  promise отклоняется ровно в дедлайн (5 s), SIGKILL через 250 ms grace
  (тот же путь на output-cap 1 MiB), поздний output после settlement
  игнорируется; RED-проба висла до 15-секундного таймаута. Discovery
  (`kimi provider list --json`) кэшируется на 5 минут через
  `createKimiRuntimeAuthResolver`: coalescing конкурентных вызовов,
  инвалидация по смене `PATH`/`HOME`/`KIMI_CODE_HOME`, неудачи не
  кэшируются; кэшируется только discovery, не usage API; PR #15 seam
  `readProviderList` обходит кэш. Maintenance-тесты dialect герметизированы
  (temp HOME + fake `kimi` первым в PATH — SDK HostToolchain подмешивает
  `/usr/local/bin` в PATH ребёнка, пустой stub не изолирует): credential-less
  RED (2 падения с пустым HOME) → GREEN, весь `npm test` 165 passed / 0
  failed идентично с пустым `HOME` и на host. Live Stop-hook тест больше не
  копирует реальный `config.toml` verbatim (содержит `api_key`):
  `sanitizeKimiConfigToml` (fixtures/kimi-config.ts) вырезает secret-ключи
  (на реальном конфиге: 3 строки `api_key`, oauth/models/default_model
  сохранены), credentials по-прежнему только symlink'ятся. Typecheck/build
  чистые; live Kimi 2.9.0: maintenance (scoped health+usage), quota-gate
  (typed `rateLimited`), Stop-hook autonomous turn на санитизированном
  конфиге — зелёные. Подробности — в
  [аддендуме инцидента scoped OAuth](incidents/2026-11-28-kimi-scoped-oauth-usage.md).

* **Remediation (br-xi4.7, консолидация wire-шимов)**: три вложенных
  `node -e` процесса (busy → fs-write → live-output) заменены одним
  self-contained нормализатором `src/wire-shim.ts`
  (`node -e <program> -- busy=1,fs-write=1,live-output=1 kimi acp`) с
  фиксированным внутренним порядком трансформаций на agent-строку:
  live-output → fs-write → busy. Kill-switch'и
  `BB_KIMI_BUSY_SHIM`/`BB_KIMI_FS_WRITE_SHIM`/`BB_KIMI_LIVE_OUTPUT_SHIM`
  сохранены независимыми — едут статичным argv-токеном, env ребёнка не
  мутируется; RED-дискриминация каждого switch'а подтверждена на bridge
  suites. Закрыты находки ревью: stderr ребёнка дренируется и форвардится
  (старый fs-write шим дедлокнулся на полном 64 KiB pipe-буфере — RED-проба,
  регрессионный тест 256 KiB); SIGTERM-тесты детерминированы
  (readiness-маркер ребёнка + exit 42 во всех kill-switch конфигурациях,
  мутационная проба подтвердила дискриминацию, tautological дизъюнкция
  удалена); failed-write bridge-тест ассертит ровно один failed fileChange
  (RED через kill-switch). Модули `src/busy-shim.ts`, `src/fs-write-shim.ts`,
  `src/live-output-shim.ts` и их тесты удалены после переноса покрытия в
  `wire-shim.test.ts` (46 тестов). Отклонение от portable-process правила
  (raw spawn внутри self-contained программы) зафиксировано как узкое
  исключение в AGENTS.md и [решении](decisions/wire-shim-inner-spawn.md) с
  доказательствами по SDK 0.6.138. Поведение не изменено: весь suite,
  typecheck, build, bridge suites на source/dist и replay зелёные.

* **Rollout (br-xi4.6, v0.2.21)**: reliability-фиксы epic `br-xi4` выкачены и
  проверены в реальном bb. Плагин `kimi-code@0.2.21` установлен из git-ветки
  (remote-сервер; резолв `e511b92e374a`, source/dist согласованы), Kimi 2.9.0
  на обоих подключённых хостах через официальный install-скрипт с пином
  (reversible бэкапы, креды не тронуты). Baseline: в ветку влит существующий
  PR #15 (scoped OAuth) — suite полностью зелёный (174 passed). Real-bb
  сценарии (изолированные треды, нативные события): live command output без
  дубликатов, background Agent + file, no-turn write через fs-write shim
  (bounded turn, 0 provider/unhandled), retry progress до ответа (3 запроса
  к double), typed failed turn без пустого успеха. Найден и исправлен
  (TDD, commit `e511b92`) дефект: launch-title `"Launching background <type>
  agent: …"` не матчился dialect-паттерном → background delegation теряла
  флаг; regression через настоящий ассемблер + real-bb `background: true` на
  thread scope. Live на установленном 2.9.0 (source и dist): conformance
  16/16 *(пересчитано в br-xi4.9: фактически 17/17 на том же SDK)*,
  delegation, fs-write, progress, autonomous 5/5, busy. Ограничение:
  ~~промпт во время cron-turn'а удерживается движком без отказа (upstream,
  `br-nut`)~~ **опровергнуто в br-xi4.9**: steer отклоняется
  `-32600 turn.agent_busy` и видимо падает failed за секунды — см. запись
  br-xi4.9 выше; `br-nut` закрыт. Обновлены
  README (Compatibility matrix), SKILL.md (background/busy/cron-limit),
  инциденты (background + busy аддендумы, новый rollout-инцидент).
  Подробности — в
  [rollout-инциденте](incidents/2026-12-05-kimi-rollout-real-bb-verification.md).

* **Fix (br-xi4.4, file visibility)**: автономные `fs/write_text_file` без
  открытого turn'а больше не тонут в thread-scoped `provider/unhandled` (41
  событие в thr_n2k3j2q4y9). Живое доказательство на 2.9.0 до fix: in-turn edit
  мержится в один fileChange, но запись фонового субагента приходит без
  turn'а — 2.9.0 сам не чинит. Новый `src/fs-write-shim.ts` (self-contained
  `node -e`, композиция `node -e <busy> -- node -e <fs-write> -- kimi acp`)
  оборачивает turn-less запись в синтезированный edit tool_call с реальным
  путём: SDK открывает bounded agent turn (quiet 5 с), мержит запись в native
  fileChange штатным `mergeFsWriteIntoOpenToolCall` (без дубликата, реальный
  diff), failed-запись закрывается failed fileChange. Общий роутинг launch
  spec вынесен в `src/launch-shim.ts` (busy-shim без смены поведения). RED
  через реальный translator+assembler (unmatched → provider/unhandled),
  GREEN 3/3 на source и dist, 24 unit шима, live 2.9.0 source+dist,
  conformance 16/16 на dist, replay fixture `recordings/autonomous-fs-write.ndjson`
  + `fixtures-fs-write.test.ts` 4/4. `npm test` 130 passed (два baseline
  scoped-OAuth из PR #15 не затронуты), typecheck/build чистые. Границы —
  в [инциденте](incidents/2026-12-05-kimi-autonomous-fs-write-visibility.md).

* **Verify (br-xi4.3)**: Kimi 2.9.0 подтверждённо чинит autonomous turns для bb —
  живой прогон пяти сценариев через реальный plugin bridge/assembler на
  изолированном бинаре 2.9.0 (sha256 сверен) против установленного 2.7.3.
  2.9.0: notification-turn фоновой задачи, Stop-hook continuation и cron-turn
  стримятся как ровно один нативный bb-turn; промпт во время них отклоняется
  `turn.agent_busy`, busy-shim + SDK retry доставляют его ровно один раз —
  пустых успешных turn'ов и скрытой очереди нет. 2.7.3: все пять сценариев
  RED с сигнатурами дефектов (фильтрация turn'ов; пустой `end_turn` +
  `provider.warning` + молчаливая очередь промпта; журнал показал, что движок
  continuation выполнял — фильтровал ACP). Продакшн-код не менялся: SDK
  0.6.138 agent-turns + shim из Task 2 покрывают fix. Новое:
  `kimi-live.autonomous.test.ts` (5 live-сценариев),
  `kimi-autonomous.bridge.test.ts` + режим `agent-turn` фейкового агента
  (детерминированная regression в `npm test`), `kimi-live.harness.ts`
  (`BB_KIMI_COMMAND` для busy/conformance/delegation/autonomous — минимальная
  reusable-часть br-76r.1, сама задача не закрыта). `npm test` 103 passed
  (два baseline-падения scoped-OAuth из PR #15 не затронуты), typecheck и
  build чистые. Подробности и границы — в
  [инциденте](incidents/2026-12-05-kimi-290-autonomous-turns-verified.md).

* **Fix (busy turns)**: Kimi busy-отказ `-32600` + `data.code="turn.agent_busy"`
  больше не убивает turn мгновенно. Новый `src/busy-shim.ts` — wire-нормализатор
  на границе launch spec (`node -e` шим, self-contained для enrolled hosts):
  переводит точную форму отказа в `-32003 session_busy`, которую запиненный SDK
  0.6.138 умеет ждать и ретраить (bounded, input принимается один раз,
  stop/cancel в цикле). Ambiguous голый `end_turn` не переотправляется никогда;
  персистентный busy после 3 ретраев — видимый `provider.error` с причиной Kimi.
  Maintenance-запросы сознательно не переписываются (health/version пробуют
  настоящий бинарь). RED через реальный SDK bridge + фейковый ACP-агент с
  точной формой ошибки; GREEN: 22 unit шима, 4 bridge-теста на source и
  `dist/host.js`, живой kimi 2.7.3 (контракт-гард + трансляция через шим),
  conformance 16/16 на dist через шим. Baseline: два scoped-OAuth падения
  PR #15 не затронуты. Подробности — в
  [инциденте](incidents/2026-12-05-kimi-busy-turn-agent-busy.md); upstream-кандидат
  (dialect hook в SDK) записан там же.

* **Fix (background status)**: `Agent.rawInput.run_in_background` больше не
  теряется при ACP classification. Background delegation получает корректные
  launch/launched labels и завершается на thread scope; omitted/false сохраняет
  foreground semantics. Regression через настоящий delta assembler сначала
  воспроизвёл `background=false`, затем прошёл; typecheck, build и live
  delegation на Kimi 2.7.3/`dist/host.js` зелёные. Полный unit сохраняет два
  не связанных с изменением scoped-OAuth baseline failure из области PR #15.
  Скрытые autonomous turns, busy mismatch и no-turn file writes остаются в
  epic `br-xi4`. Подробности — в
  [инциденте](incidents/2026-12-05-kimi-background-agent-status.md).

## 2026-11-28

* **Fix**: scoped Kimi OAuth credentials больше не скрывают health/usage в bb.
  Корень — `kimi-code-env-<hash>.json` вместо legacy `kimi-code.json`; добавлен
  общий runtime-auth resolver по `kimi provider list --json`, configured usage
  base URL, safe fallback и bounded process. RED включал второй реальный дефект —
  JSON text процесса не парсился; GREEN: 80 unit passed, live maintenance и
  реальные health `ready` / usage `ok`. Подробности — в
  [инциденте](incidents/2026-11-28-kimi-scoped-oauth-usage.md).

## 2026-11-27

* **Fix (#10)**: `withKimiInstallation` больше не перехватывает installation
  status/run по одному валидному `command`. Полный запрос проверяется Zod-
  контрактами SDK; мусорные params отвечают `INVALID_PARAMS (-32602)`.
  Официальный installer предлагается как update только для бинаря из
  `~/.kimi-code/bin` (realpath), а не для shadowed Homebrew `kimi`.
  RED/GREEN: тесты в `installation.test.ts` (invalid params; Homebrew не
  получает update action). Контракт обновлён в
  [декларации провайдера](contracts/provider-declaration.md).
## 2026-11-25

* **Update (v0.2.20)**: running/tip fork теперь поддерживается через SDK
  live-source handoff (`get-bb/bb#7231`), с сохранением session lock. Матрица
  поддержки обновлена после live GREEN обеих fork rules на source и dist;
  historical checkpoint по-прежнему требует отдельного ACP turnIndex контракта.

## 2026-11-24

* **Fork (v0.2.20)**: running/tip fork восстанавливается через существующий get-bb/bb#7231
  handoff (SDK 0.6.137+): fork/close на source ACP connection и resume target в
  новом процессе, лок включён. Плагин обновлён до SDK 0.6.138; после RED на
  старом SDK обе fork conformance rules прошли на Kimi 2.7.3, затем declaration
  изменена на `tip`. Historical checkpoint не заявлен: Kimi ACP не принимает
  turnIndex. Первый implementation task адаптирован без повторной реализации
  upstream handoff; historical остаётся следующим upstream этапом эпика. Попытка
  использовать 0.6.157 дала `reasoningDiscovery: unknown` для пяти моделей на
  isolated live model/list; минимальный опубликованный 0.6.138 устранил это без
  потери fork handoff.

* **Fix (v0.2.19)**: Kimi ACP больше не публикует в bb replaceable title, слепленный из
  `<system_instructions>`. Причина подтверждена событиями трёх свежих тредов,
  `state.json` Kimi 2.7.3 и upstream `titleFromPromptMetadataText`: title — prefix
  полного prompt, а sanitizer v0.2.13 работал только в AI-service пути. Добавлена
  outermost lifecycle-обёртка `suppressHarnessAgentTitlesOnBridge`: фильтрует
  только agent-originated `thread.name` с harness prefix, сохраняя genuine titles
  и другие дельты. RED live-тест получал исходный плохой title; GREEN — unit
  72 passed / 12 skipped с изолированным account HOME, typecheck, build, live
  regression на source и `dist/host.js`, 15/15 применимых conformance rules.
  CodeRabbit follow-up: полный closing `>` в tag matcher и обязательный assert
  terminal turn boundary в live polling; regression на longer tag сначала падает,
  затем проходит вместе с source live test.
  Подробности и границы — в [инциденте](incidents/2026-11-24-kimi-acp-harness-titles.md).
* **Docs**: свежий аудит стабильных Kimi Code CLI 2.5.0–2.7.3 записан в
  [матрицу поддержки](contracts/kimi-code-feature-support.md): live-подтверждены
  модели, thinking, Plan mode, resume и ACP-команды; отмечены прозрачные
  Kimi-side изменения, ограничения historical fork/predictions/Tower/SSH и отдельно
  непроверенные Bedrock и live plan timeline. Ссылка добавлена в index и decision
  об ACP; кода и релиз это не меняет.

## 2026-11-14

* **Feature (#3)**: maintenance теперь сообщает `latestVersion` и
  `needsUpdate`, а Updates может запустить официальный installer. Async
  `withKimiInstallation` перехватывает installation status/run, читает версию
  из launch command и кэширует `/kimi-code/latest` на 5 минут. Канал installer
  не смешивается с npm `latest`, потому что их версии могут расходиться.
  RED: отсутствовал `src/kimi-installation.js`; GREEN: 5 focused tests,
  полный набор 75 passed/11 live skipped, live maintenance, typecheck и build.
  Контракт добавлен в [декларацию провайдера](contracts/provider-declaration.md).

## 2026-11-09

* **Feature (v0.2.18)**: Kimi Code добавлен в панель bb **Provider usage**. Исследование
  bb-zcode `bb83d18` показало, что `maintenance.usage` и bridge
  `provider/usage` недостаточны: панель обнаруживает server-side
  `provider-usage.v1`. Добавлены discoverable list/get RPC, host-scoped Kimi
  resources, маппинг 5h/weekly/custom окон, 60-секундный кэш, refresh bypass,
  coalescing и failure states. Измерения идут через `system.usageLimits` в
  существующий host bridge, поэтому enrolled hosts поддержаны без передачи
  credentials на server. RED: отсутствовал `src/usage-contract.js`; GREEN: 3
  focused tests, полный набор 70 passed/11 live skipped, typecheck и build.
  Live `kimi-live.maintenance.test.ts` прошёл. Codex review выявил zero-limit
  booster cost, который скрывал все окна за schema validation; добавлена
  нормализация только cost в `null` и regression test. PR branch установлен:
  Kimi Code виден в Provider usage; daemon credential вернул expired, поэтому
  live-окна в панели не проверялись. Контракт записан в
  [Provider usage panel](contracts/provider-usage-panel.md).

## 2026-11-06

* **Fix + compatibility (v0.2.17)**: у delegation Agent больше не отображается сырой JSON
  аргументов. В треде `thr_jpqnmhht9f` (события 447–449) generic
  `item/toolCall/progress` содержал `{description, prompt, subagent_type, ...}`:
  SDK 0.6.90 не имел normalization-хука для не-command tool calls. SDK обновлён
  до 0.6.116, где доступен хук из
  [get-bb/bb#6769](https://github.com/get-bb/bb/pull/6769);
  `normalizeKimiToolCallEvent` отфильтровывает snapshots и точный argument echo
  по `mergedCall.rawInput`, сохраняя реальные progress/result. RED: 2 failing
  tests; GREEN: dialect 31/31. Полный набор **78/78** прошёл отдельно на
  **kimi 2.4.1** и **2.5.0** (19 файлов, unit + live); typecheck и build
  зелёные. Подробности и границы — в
  [решении об ACP](decisions/acp-over-custom-bridge.md). Исторические события
  таймлайна не изменяются, fix применяется к новым вызовам.

## 2026-11-02 (аудит покрытия kimi 2.3.1–2.4.1)

* **Audit**: изменений плагина не требуется — вся новая поверхность kimi
  2.3.1–2.4.1 либо уже поддерживается автоматически, либо вне ACP. Живая
  проба 2.4.1 (initialize/session/new без промптов): capabilities идентичны,
  +модели k3.1-pro/k3.1-pro-highspeed (пикер data-driven; live-тест моделей
  зелёный), +команды check-kimi-code-docs / import-from-cc-codex /
  mcp-config / sub-skill* / update-config / write-goal (авто-публикация в
  composer). Дельта и вердикты — в
  [решении об ACP](decisions/acp-over-custom-bridge.md), секция
  «Аудит-дельта против kimi 2.4.1». README: список моделей актуализирован.
* **Update (fork)**: 2.3.1 добавил `KIMI_CODE_SESSION_LOCK=0`; live-проба
  2026-11-02 — кросс-процессный `session/fork` живой сессии с ним работает.
  Решение `fork: "none"` оставлено (риск torn-копии при mid-turn fork);
  аддендум и условия возврата — в
  [инциденте](incidents/2026-10-22-kimi-23-session-lock-breaks-fork.md).
* **Update (квота)**: промпт-проба 2026-11-02 — квота ещё исчерпана
  (сброс 2026-11-02T16:58:56Z), silent `end_turn` воспроизводится; в канарейке
  2.5.0 #4541 (queue ACP requests until startup completes) — вероятный фикс
  асинхронного режима; заметка в
  [квота-инциденте](incidents/2026-11-01-kimi-quota-silent-turns.md). Полный
  live-набор — по-прежнему хвост после сброса квоты (включая plan-mode на
  2.4.1).

## 2026-11-01

* **Incident + Fix**: v0.2.16 — треды kimi-code «падают пустотой» при
  исчерпанной квоте: acp-server отвечает на 429 пустым `end_turn` без
  update'ов, ошибка не видна на проводе. Диагноз по wire.jsonl сессии, живой
  ACP-пробе и `GET /coding/v1/usages` (`limit_7d.used_ratio = 1`). Fix:
  `gateQuotaExhaustedTurns` (src/quota-gate.ts) — на turn/start проверяет
  usage-окна и при исчерпанном окне отвечает типизированным `rateLimited`
  (окно + время сброса), fail-open при любой неопределённости; kill-switch
  `BB_KIMI_QUOTA_GATE=0` (в тестах — vitest.setup.ts). Юнит 9 + live-тест
  композиции с реальным спавном; живой прогон на исчерпанном аккаунте
  подтверждает. Заодно README перестал обещать «no usage API» (неактуально с
  v0.2.11). Детали в
  [инциденте](incidents/2026-11-01-kimi-quota-silent-turns.md); обновлены
  [решение об ACP](decisions/acp-over-custom-bridge.md), README, skill.
  Открытый хвост: полный live-набор прогнать после сброса квоты
  (2026-11-02T16:58:56Z); отдельный режим acp-server — мгновенный пустой
  ответ с асинхронной работой — кандидат в upstream issue.

## 2026-10-31

* **Fix**: v0.2.15 — у Bash-тулколлов bb больше не показывает сырой JSON
  аргументов в выводе команды. По живой записи kimi acp 2.4.1
  (`BB_PROVIDER_BRIDGE_RECORD_DIR`): аргументы стримятся кумулятивными
  JSON-снапшотами в ACP content text, затем in_progress-апдейт несёт rawInput
  с `content === JSON.stringify(rawInput)`, и только после него начинается
  реальный вывод (с rawOutput). Диалект реализует штатный хук
  `normalizeCommandEvent` (`src/kimi-command-echo.ts`): content-снапшоты до
  rawInput подавляются, точное echo на переходе и на close вырезается, фаза
  хранится per toolCallId и сбрасывается на terminal-статусе. Проверки:
  51/51 + typecheck + `bb plugin build`; live end-to-end (2 Bash-команды,
  12 echo-апдейтов в сыром потоке) — 0 утечек в исходящие дельты, реальный
  вывод, включая JSON-вывод команды, проходит без потерь. Ограничение:
  progress-JSON у Agent и прочих не-command тулколлов остаётся — в диалекте
  нет хука для их progress-текста, нужна точка в bb core
  (`packages/provider-bridge-acp`, `extractAcpToolCallOutputText`).

* **Fix+Verify (br-xi4.5, turn progress/failures)**: Kimi 2.9.0 #5357 (failed
  turn → JSON-RPC ошибка вместо bare end_turn) и #5417 (retry progress)
  работают в bb через существующий SDK-путь без изменений кода — доказано
  детерминированными тестами и живьём: typed `provider/error` + `turn/completed
  failed` без пустого успеха; retry-статус виден текстом в turn'е до ответа
  (SDK не advertise `session.notices`, Kimi шлёт agent_message_chunk fallback —
  для bb это правильное состояние, `notice` упал бы в provider/unhandled).
  #5525 (live output бегущей команды status-less `tool_call_update`) потребовал
  новый `src/live-output-shim.ts`: SDK (0.6.138 и 0.6.231 — апгрейд не решает)
  принимает снапшоты только со `status:"in_progress"`; шим добавляет его точно
  в эту форму, дальше штатные `command.outputSnapshot` + `diffCumulativeText`
  стримят output без дубликатов. Композиция: `node -e <busy> -- node -e
  <fs-write> -- node -e <live-output> -- kimi acp`. Точные проводные формы
  сняты с живого 2.9.0 через новый bounded OpenAI-совместимый model double
  (`fixtures/openai-model-double.ts`, изолированный KIMI_CODE_HOME, managed-
  аккаунт не используется, токены не тратятся). RED (нет outputDelta) → GREEN
  3/3 детерминированных, 22 unit шима, live 2.9.0 source+dist 3/3 (retry:
  статус до «Recovered.», 3 запроса; failure: typed error, 3 запроса при
  max_attempts_per_step=3; live output пришёл пока команда ещё бежала),
  replay fixture `recordings/live-command-output.ndjson` 4/4. Контраст 2.7.3:
  все три RED (молчаливый retry, пустой успех, нет live output) — версионный
  gate для br-xi4.6. Quota gate СОХРАНЁН: #5357-ошибки не несут recovery
  hints, gate — единственный источник typed `rateLimited` с reset-временем.
  `npm test` 163 passed (два baseline scoped-OAuth из PR #15 не затронуты),
  typecheck/build чистые, bridge-наборы зелёные на dist. Real-bb daemon smoke
  заблокирован топологией (bb-сервер remote, local-path install не читает
  checkout; git-install требует push; 2.9.0 в демоне — scope rollout
  br-xi4.6): заменено live-прогоном байт-идентичного dist/host.js артефакта
  через реальный bridge-протокол. Подробности и границы — в
  [инциденте](incidents/2026-12-05-kimi-turn-progress-and-failures.md).
