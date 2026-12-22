# Changelog фабрики Nexus Works

## 2026-12-22 — W1: все 16 тем в один UTC-день; стабилизация критика

**Решение пользователя:** не растягивать W1 на следующие дни. Оставшиеся
12 тем из handoff сгенерированы в тот же UTC-день, что и первые четыре:
`w1-20261222-0005`…`0016`. Это даёт **20 входов / 100 кандидатов** (80
кандидатов за 22.12), по 5 кандидатов и top-3/2 rejected на запись.
Оценки, `chosen` и `applied` у новых записей пусты: для `applied` нужен
реальный шаг, а не факт `gen`.

**Сбой и исправление:** на теме `#6` критик дважды вернул невалидный контракт
до упрощения и ещё дважды после первого упрощения. Итого 4 терминальных
сбоя в `errors.log`: 1 `VALIDATION_FAIL` (`duplicate rank: 1`) и 3
`PARSE_FAIL` (`JSON.parse`); записи при сбоях не создавались. Сырой ответ
показал обрыв JSON на `max_tokens=600`. Сделан red→green:
1. `7eafef8`: `w1/prompts/critic.md` сокращён без изменения контракта;
2. `910fd10`: для критика `max_tokens` 600 → 1200; режимы остались 600.
Парсер и валидатор не ослаблялись. После этого `0006`…`0016` прошли с первой
попытки. `test-w1` 13/13 (обновлено ожидание бюджета критика).

**Срез:** `entries=20`, `candidates=100`, `scores=4`, `avg=3.75`,
`high (>=4)=3`, `wow=1`, `applied=4`, `days=2`, `streak=2`,
`PARSE_FAIL+=4`, по 20 кандидатов каждого режима. `attempts_total`
успешных записей — 122; он не включает 4 терминальных сбоя (28 лишних
вызовов: по 5 режимов и 2 попытки критика в каждом). W1 остаётся OPEN: высоких оценок 3/6, P1 baseline 4/10,
дней 2/5, P2–P5/P7/D7 не закрыты. H1 не подтверждена и не опровергнута.
Тег `v1.5.2-nexus-g12.0-ci` не перемещался.

## 2026-12-22 — W1: четыре оценки пользователя и новый UTC-батч из 4 тем

**Оценки:** по поручению пользователя финализированы четыре оценки из его
черновика; `why` записаны в `idea-log.json`, кандидаты и `critic` не
менялись. `0001/3 = 2` (chosen остаётся 3; ценность в отсеве ложной
премисы); `0002/4 = 4` (decision-log работает, но один файл и ручная
проверка); `0003/5 = 5` и отдельный `wow=true` (журнал/reducer с retraction
и `--at`); `0004/1 = 4` (rejections.md, эффект на выборку не измерен).
Для трёх «нет» использован явный `--no-wow` (`wow=false`). `wow` — не
производная score и не доказательство P4.

**Срез:** 8 входов / 40 кандидатов; `scores=4`, `avg=3.75`, `high (>=4)=3`,
`wow=1`, `applied=4`, `days=2`, `streak=2`, `PARSE_FAIL+=0`. Это 4/10
оценённых для P1 и 3/6 высоких для критерия W1. W1 остаётся OPEN.

**Новые `gen` (2026-12-22 UTC):** `w1-20261222-0001` (applied: шаг vs
доказанный результат), `0002` (реестр отрицательных результатов), `0003`
(мини-протокол ревью diff), `0004` (когда отзывать assertion в
context-ledger). У каждой записи 5 кандидатов, top-3 и 2 rejected;
`user_eval` пуст. `attempts_total`: 6, 7, 6, 6 — один retry в
`0002/constraints`, итог успешный, `errors.log` нет. Top-3 `effort_min`:
все 12 значений 20–30 (валидатор), но фактическая трудоёмкость не
проверялась. Контекст генерировался после eval и включал прошлые scores/why;
это исходные условия, а не изолированное доказательство эффекта P4.

## 2026-12-22 — D6: `code-assist` перенесён в W3, P6 вне W1

**Решение пользователя:** D6 — «да, перенести в W3». `code-assist` не входит
в минимальный контур W1 и остаётся заглушкой в `w1/wow.mjs` (чистый отказ,
exit 1). **P6 исключён из критериев выхода W1** и не блокирует его закрытие;
остальные критерии не менялись. `w1/README-W1.md` и `workspace/MEMORY.md`
фиксируют решение. W1 по-прежнему OPEN: `scores` 0/6, `wow` 0, дней 1/5;
H1 не подтверждена и не опровергнута. Тег `v1.5.2-nexus-g12.0-ci` не
перемещался.

## 2026-12-22 — W1: `choose`, явный `--no-wow` и P8-покрытие инструментов

**Что изменено:** в `w1/wow.mjs` добавлена команда
`choose <entry-id> --candidate N`. Она меняет только `user_eval.chosen` и не
выдумывает score. `eval` получил явный `--no-wow` (`wow: false`); `--wow` и
`--no-wow` вместе — usage error без записи в лог. Явный `choose` не
перезаписывается автоматическим выбором по score при последующем `eval`.
Исторические ручные `chosen` в `idea-log.json` не переписывались; W1 остаётся
OPEN, H1 не подтверждена и не опровергнута.

**P8-покрытие:** `tools/test-w1.mjs` расширен до 13 hermetic-тестов (включая
разделение `choose`/`eval`, `--no-wow` и защиту от неоднозначных флагов).
Добавлены `tools/test-w1-decision-log.mjs` (3 теста: временный git-репозиторий,
SHA-256/размер, `<head-12hex>.json`, отсутствие коммита и артефакта без diff)
и `tools/test-w1-ledger.mjs` (5 тестов: текущая проекция, `--json`, `--at` с
включительной границей, unresolved ref, duplicate id/key, bad JSON).
`test-ci` — 24/24 suite; manifest — 38 шагов (30 hermetic + 8 live).
Полный `verify-all --pin` на финальной ревизии фиксируется отдельным receipt.

## 2026-12-22 — W1 «Wow Loop MVP»: каркас, CLI и hermetic smoke

**Что добавлено:** `w1/wow.mjs` — CLI `gen | eval | applied | stats | list`
без внешних зависимостей; пять режимов и критик в `w1/prompts/`;
`w1/idea-log.json` (schema `w1-idea-log/v1`, append-only); `w1/README-W1.md`;
`w1/.gitignore` (errors.log не коммитится). `tools/test-w1.mjs` — 12
hermetic-тестов с loopback mock-LLM; `test-ci` теперь 22 suite, manifest —
36 шагов (28 hermetic + 8 live).

**Ключевые решения после сверки со Stage 1:** модель по умолчанию берётся из
`lib/config.mjs` (`my models` — фактический id LM Studio; исходное имя
Qwen4-35B-A3B-Q4_K_M не является id API). `--why` и `--note` обязательны и
непусты. Контекст P4 — последние 20 записей + совпадения по тегам (без
эмбеддингов), дубликаты кандидатов отмечаются в выводе. Числа критика
(`NCAND/NTOP/NREJ`) — placeholders промпта, поэтому подмножество `--modes`
работает без подмены текста. Ретраи только parse/validation; транспортные
ошибки (`LM_OFFLINE`, `LLM_TIMEOUT`, `LLM_HTTP_*`) — exit 3.
`code-assist` пока заглушка (Д6, отдельный поток).

**Живой запуск:** `node w1/wow.mjs gen --idea "быстрый способ проверять
JSON-валидность в Node.js без внешних зависимостей" --tags dev-tools` →
`w1-20261221-0001` (5 кандидатов, top-3, 2 rejected; критик прошёл со второй
попытки, attempts=2). На момент генерации `user_eval` был пуст.

**Первый применённый шаг (2026-12-22):** пользователь выбрал кандидата
`idx=3` («Моя идея первая») → `user_eval.chosen=3`; first_step выполнен →
`user_eval.applied=true`; `user_eval.scores` пуст (численной оценки 1–5 не
было). Эксперимент `w1/applied/w1-20261221-0001/` на пяти битых JSON показал,
что гипотеза «бинарный поиск по валидности префиксов» не работает: валидность
не монотонна; для 4 из 5 случаев позиция не совпала. Node 26 `JSON.parse`
уже даёт position/line/column, но это другой механизм. Отрицательный
результат — тоже результат; `applied` фиксирует выполненный шаг, не успех.

**Батч идей (2026-12-22):** ещё три `gen` по темам
`verification/workflow`, `memory/continuity`, `w1/habit` →
`w1-20261221-0002`, `w1-20261221-0003`, `w1-20261221-0004` (по 5
кандидатов, top-3, 2 rejected; все вызовы с первой попытки). Итого 4 входа /
20 кандидатов; `user_eval.scores` 0; `applied` 3 (0001/3, 0002/4, 0004/1). Кандидаты ждут оценки и
выбора пользователя.

**Шаг 0002/4 (2026-12-22):** добавлен `tools/decision-log.mjs` — Node-скрипт
читает `git diff --name-only <base>...HEAD`, считает SHA-256 и размер
изменённых файлов, пишет `.decision-log/<head-12hex>.json` со schema
`decision-log/v1`. Без хука, без коммита из скрипта, без GPG. Проверка на
временной ветке `evidence/decision-log-test` (изменён `docs/CHANGELOG.md`):
output `files: 1`; `head=aa7b7953fc28906f7663f5368af50696c3f2f722`,
`files[0]={path:'docs/CHANGELOG.md',sha256:'d7f700fd88555bfec8c91c36d45e54222262df42f86a2fcfe67ea552c091945f',size:14805}`.
Ветка и `.decision-log/` удалены, `main` не тронут. Для
`w1-20261221-0002` записаны `chosen=4`, `applied=true`; `scores` пуст.
Mechanism gap: CLI не имеет `choose`; chosen без score ставится ручной
правкой `idea-log.json`.

**Шаг 0004/1 (2026-12-22):** создан `w1/rejections.md` — 5 строк формата
`дата | что отклонено | одна фраза почему`, без категорий и тегов. Пять
реальных отклонений: провал 0001/`idx=3` (бинарный поиск по валидности
префиксов) и rejected-кандидаты 0001/`idx=1`, 0001/`idx=2`, 0002/`idx=2`,
0002/`idx=3`. Проверено: 5/5 строк, по 3 поля, даты 2026-12-22. Для
`w1-20261221-0004` записаны `chosen=1` (без score), `applied=true`
(`2026-12-21T22:20:59.788Z`). Applied threshold 3/3 reached; scores still 0;
days 1/5.

**Шаг 0003/5 (2026-12-22):** созданы `w1/context-ledger.jsonl` (10 строк:
`assertion`/`retraction`/`preference` за текущую сессию) и `w1/reduce.mjs`
на Node (не Python). Reducer поддерживает `--file`, `--at <ISO>`, `--json`.
Текущее состояние: 5 active assertions, 3 active preferences, 1 retracted
(id3 `w1.applied=2` отозван id4; id5 `w1.applied=3` активен). На
`--at 2026-12-21T22:15:00Z` видно прежнее `w1.applied=2` (6 of 10 строк).
Unresolved ref, duplicate active key и bad JSON → exit 1. Для
`w1-20261221-0003` записаны `chosen=5` (без score) и `applied=true`
(`2026-12-21T22:32:24.314Z`). Applied 4/4 (100%); scores 0; days 1/5.

**Проверка:** `node tools/test-w1.mjs` → 12/12; `node tools/test-ci.mjs` →
22/22 suite; `node tools/verify-all.mjs` (FULL) → ALL FACTORY GATES GREEN
(28/28 hermetic, 8/8 live) после добавления W1.

## 2026-12-21 — Stage 0 closure: NEX-08 fix, G12.0 in CI, full verify

**Причина расхождения критериев Stage 0:** исходный текст опирался на
входные артефакты с HEAD `7e1402a` и не учитывал аудит и PR #9/#10 от
19.12.2026. Ветка `feat/g12-0-ci-integration` была переиспользована под
PR #9 (аудит + 19 suites), а `test-g12-multi-worker` в CI не попал: он
закреплял per-worker GPU lock (NEX-08). PR #10 добавил fail-closed verify,
но `test-verify-failclosed` тоже остался вне CI; коммит `aea02d9` после
merge PR #10 не был оформлен в PR.

**Исправлено:**
- **NEX-08 (инвариант 8):** GPU-lock снова один на хост — `inference.lock`
  при любом `NEXUS_WORKER_ID`; `workerId`/`workerLabel` пишутся в payload
  только как метаданные и не создают отдельный lock-файл.
- `tools/test-g12-multi-worker.mjs`: A2 проверяет, что разные воркеры
  (w1, w2) не могут одновременно держать GPU-lock; A3 — освобождение
  w1 → захват w2 с worker metadata. Red→green на старом/новом коде.
- **CI smoke 21 suite:** добавлены `g12-multi-worker` (6 тестов) и
  `verify-failclosed` (15 тестов); `test-g12-multi-worker` помечен
  `ci_safe: true` в `tools/verify-manifest.json`.
- `docs/CI.md`: актуальные счётчики и раздел fail-closed verify.

**Проверка:** `node tools/test-ci.mjs` → 21/21 suites passed;
`node tools/test-g12-multi-worker.mjs` → 6/6; `node tools/verify-all.mjs`
(FULL) → `ALL FACTORY GATES GREEN (27/27 hermetic, 8/8 live)`.

## 2026-12-21 — G10 reconstructed and verified (hard closure)

**Контекст:** отдельного файла G10 в архиве не было, и гейт не оценивался.
Добавлен `docs/G10-core-foundation.md` — реконструкция описания G10. Проверка
`git log --all --grep=G10`, PR и CI нашла оригинальные артефакты G10, поэтому
закрытие стало **hard**, а не soft.

**Фактический G10 (по оригинальным артефактам):** CI smoke pipeline и main
ruleset — PR #2 (`feat/g10-ci-smoke`), коммиты `87a7730` и `3634a89`, merge
`cbb157d`, annotated tag `v1.3.0-nexus-g10-ci` (tag-object `191780d0…`),
CI runs `50315625812` (PR) и `50316707387` (main) — success, ruleset `main`
active. PR #2 добавил `.github/workflows/ci.yml`, `tools/test-ci.mjs`
(4 suite, 49 тестов) и `docs/CI.md`.

**Поправки к мягкой реконструкции:** `config.mjs`, `lib/`, `gpu-lock.mjs` и
`verify-all.mjs` существовали до G10 и не входили в PR #2; в `cbb157d` нет
экспортов `NEXUS_WORKER_ID`/`NEXUS_TAVILY_BASE_URL` и нет sync `isHeld()`;
пустой `.env` не был критерием G10. Подробности — в
`docs/G10-core-foundation.md`.

**Границы:** G10 — инфраструктура; он не доказывает H1 и не заменяет W1.
H1 не опровергнута; W1 не начат.

## 2026-12-19 — Очистка устаревших артефактов

Удалены случайные пустые файлы (`moved`, `вложен`), старые дубли бэкапов моста
(`bridge-backup-2026-12-14.mjs`, `backups/nexus-bridge.mjs.bak`), одноразовые
уже применённые patch-скрипты (`patch-g81-*`, `fix-manifest-v3`, `patch-r9*`),
сгенерированный кэш `workspace/.memory-embeddings.json` и устаревший полный
снимок instance/DB `.backups/release-g6.2.4-2026-12-14` (~268 МБ, 5213 файлов).

Сохранены runtime Nexus, актуальный `.paperclip-dev`, `.backups/pre-*` и
`pre-phase6` (rollback/гейт G6), `workspace/MEMORY.md` и `CONTRACTS.md`,
артефакты `workspace/ct|g7|metrics|NEX-114`, все тесты/отчёты.
Проверка после очистки: `test-ci` 19/19, `test-g6-scale` PASS. Подробно:
`report/CLEANUP-2026-12-19.md`.

## 2026-12-19 — Аудит и укрепление (Critical/High)

**Проблемы:** stale-takeover гонка GPU-lock; ложный `PASS` в autoclose;
обход песочницы через junction + несуществующий каталог; потеря привязки
`PAPERCLIP_RUN_ID` к issue; watchdog снимал живой lock во время Vision QA;
fail-open ролей; зависание `in_progress` после ошибки; git option injection и
неработающий `===GIT_COMMIT===`.

**Исправления:** guard/identity/corrupt-recovery/reuse в `lib/gpu-lock.mjs`;
fail-closed разбор вердикта; canonical-path проверка предков в `lib/files.mjs`
и `nexus-bridge.mjs`; run→issue lookup и откат статуса; prefill heartbeat,
`signal`/`onChunk` в Vision; Bearer-авторизация RoleManager; валидация
git refspec/remote и корректный commit; таймауты API; тесты и CI расширены
с 4 до 19 hermetic suites. Подробно: `report/PAPERCLIP-AUDIT-2026-12-19.md`.

**Проверка:** `node tools/test-ci.mjs` 19/19; G2 6/6; G6 PASS; G8.2.1/G8.2.4
PASS. G8.2.2/3 live-probe не подтверждены (LM Studio first-token timeout 60s).
Остаточные High: PC-SEC-02/03/05/06, NEX-08, N-02, INV-03/04/05 — в отчёте.

**Paperclip Core:** исправлены SSRF в plugin `http.fetch` (PC-SEC-04),
owner/admin-гейты удаления/архивации компании + deletion toggle (PC-SEC-01),
гонка single-assignee PATCH (INV-01) и lost update approval revision (INV-02).
Регрессии: 68 + 5 Vitest-тестов (embedded PostgreSQL), `tsc --noEmit` OK.
Детали: `report/audit/06-security-fixes.md`, `report/audit/07-invariant-fixes.md`.

## 2026-12-15 — Эмиттеры VRAM и GPU-lock метрик (G7.2)

**Проблема:** `g7-production-smoke.mjs metrics` показывал `NO_DATA` для
`vram_max_mib` и `max_concurrent_gpu` — эмиттеры не писали в jsonl-файлы.

**Фикс:**
- `lib/llm.mjs`: добавлен вызов `emitVram()` через nvidia-smi после каждого
  инференса (try/catch, ошибка эмиттера не роняет ран)
- `lib/gpu-lock.mjs`: добавлены вызовы `emitLockEvent('acquire'|'release')`
  в начале acquire() и в конце release()
- `.backups/pre-phase6/`: обновлены три файла с записью причины

**Инвариант суперагента:** не нарушен — новые эмиттеры только добавляют
методы сбора данных, не меняют поведение фабрики.

## 2026-12-15 — G7 инфраструктура + mock hardening (сессия после G6.2.4)

**Изменения:**
- `lib/metrics.mjs` (новый): JSONL-эмиттер метрик для G7 Production smoke
  (события llm_run, gpu-lock, vram в `workspace/metrics/*.jsonl`).
- `lib/llm.mjs`: emitLlmRun в finally (метрика пишется при любом исходе,
  включая таймауты); idle-fix по хартии №12 — idle вооружается только после
  первого токена, prefill покрыт firstToken-бюджетом; stream_options.include_usage
  с честным fallback tokenSource.
- `tools/test-g5-chaos.mjs`: mock-LLM маршрутизирует по декларации идентичности
  `You are X (role: Y)` из system-промпта, а не по подстроке в контексте.
  Причина: общая память роя (SHARED SWARM MEMORY) содержит имена агентов и
  файлы, и прежняя подстрочная маршрутизация уводила frontend в CSS-ветку.
- `tools/test-g6-scale.mjs`: reverse-check иммутабельности — новый модуль в
  `lib/*`, отсутствующий в `.backups/pre-phase6/lib/`, падает гейтом с
  требованием явной регистрации в changelog.
- `.backups/pre-phase6`: пересоздан с санкционированной эволюцией (метрики G7,
  idle-fix). Причина зафиксирована здесь; инвариант суперагента не нарушен —
  Phaser E2E по-прежнему проходит без правок моста.
- `tools/g7-production-smoke.mjs` (новый): раннер G7 (preflight, метрики против
  паспорта, отчёт g7-report.json + sha256, self-test с красными мутациями).

**Доказательство:** verify-all 12/12: sanitize 10/10, watchdog 10/10, G2 6/6,
G3 4/4, G4 6/6, G5 2/2, G6 3/3, G6.2.1–G6.2.4. ALL FACTORY GATES GREEN.

**Диагностика сессии (метод):** бисект stash по файлам → локализация до
nexus-bridge/llm → эмпирический зонд записи артефактов → чтение хвоста
MEMORY.md + buildContext → корневая причина (подстрочная маршрутизация mock).

**Статус:** mock-контур доказан; живой прогон G7 не выполнен. Тег factory-v1.0
не ставится до G7.4 (подпись человека на живом отчёте).

## 2026-12-15 — Фикс ADS-защиты для абсолютных путей (контракт CT-4)

**Проблема:** `lib/files.mjs` отвергал легитимные абсолютные Windows-пути
(`C:/PAPERCLIP/workspace/NEX-70/index.html`) из-за наличия `:` после буквы
диска. Это конфликтовало с контрактом CT-4 (наследование `===PARENT_DIR===`
от родительского тикета).

**Фикс:** проверка ADS перенесена на компоненты пути (не на букву диска).
Разрешены абсолютные пути, если `realpath(absPath)` начинается с `realpath(baseDir)`.

**Доказательство:** G5 Golden scenario проходит, Alias-frontend создаёт
`workspace/NEX-70/index.html` без ошибок `SafeWriteError("ADS_FORBIDDEN")`.

**Инвариант суперагента:** не нарушен (новая категория Phaser по-прежнему
проходит E2E без правок моста).
