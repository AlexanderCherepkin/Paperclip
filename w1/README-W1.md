# W1 — Wow Loop MVP

**Статус:** W1 OPEN. Каркас и CLI реализованы 2026-12-22. H1 не опровергнута
и не подтверждена: продуктовый контур и критерии выхода ещё не закрыты.

**Текущий срез после UTC-батча 2026-12-22:** 8 входов / 40 кандидатов;
4 пользовательские оценки (avg 3.75), high (>=4) = 3, wow = 1 (только
`0003/5`), applied = 4, уникальных дней = 2, streak = 2, PARSE_FAIL+ = 0.
Для W1 ещё нужны 3 оценки 4–5, 12 идей и 3 дня; это не «4 оценки из 6»:
всего оценок 4, из них высоких 3. P1 baseline — 4 оценённые идеи из 10.

**Записи 2026-12-21:** первая `w1-20261221-0001` дала 5 кандидатов,
топ-3, 2 rejected; выбран `idx=3`, first_step выполнен (`applied: true`),
результат отрицательный: бинарный поиск по валидности префиксов не работает.
После eval: score 2, `chosen=3` сохранён, `wow=false` (chosen ≠ score).
Батч verification/workflow, memory/continuity и w1/habit добавил
`w1-20261221-0002`, `0003`, `0004`; у всех четырёх `applied=true`.
Их оценки: `0002/4 = 4`, `0003/5 = 5` + `wow=true` (отдельный флаг),
`0004/1 = 4`; у трёх остальных `wow=false`.

**Новый батч 2026-12-22 (4 реальные темы из handoff):**
`w1-20261222-0001` — applied: шаг vs доказанный результат;
`w1-20261222-0002` — реестр отрицательных результатов;
`w1-20261222-0003` — мини-протокол ревью diff;
`w1-20261222-0004` — когда отзывать assertion в context-ledger.
У каждой записи 5 кандидатов, top-3 и 2 rejected; `chosen=null`,
`scores=[]`, `wow=null`, `applied=false`. Сырые ответы модели сохранены
как есть; в них ещё встречаются иноязычные вставки и неровные формулировки.

**Шаг 0002/4 (2026-12-22):** добавлен `tools/decision-log.mjs` (Node; без хука,
без коммита из скрипта, без GPG). Он читает `git diff --name-only <base>...HEAD`,
считает SHA-256 и размер изменённых файлов и пишет
`.decision-log/<head-12hex>.json` (`decision-log/v1`). Прогон на временной
ветке `evidence/decision-log-test` с изменённым `docs/CHANGELOG.md`:
`head=aa7b7953fc28906f7663f5368af50696c3f2f722`, файл
`docs/CHANGELOG.md`, `sha256=d7f700fd88555bfec8c91c36d45e54222262df42f86a2fcfe67ea552c091945f`,
`size=14805`. Ветка и `.decision-log/` после проверки удалены, `main` не
изменялся. `user_eval.chosen=4` и `applied=true` для `w1-20261221-0002`
записаны.

**Шаг 0004/1 (2026-12-22):** создан `w1/rejections.md` — ровно 5 строк
формата `дата | что отклонено | одна фраза почему`, без категорий и тегов.
Взяты реальные отклонения: провал 0001/`idx=3` (бинарный поиск по
валидности префиксов) и rejected-кандидаты 0001/`idx=1`, 0001/`idx=2`,
0002/`idx=2`, 0002/`idx=3`. Проверено: 5/5 строк, по 3 поля, даты
2026-12-22. Для `w1-20261221-0004` записаны `chosen=1` (без score) и
`applied=true`.

**Шаг 0003/5 (2026-12-22):** созданы `w1/context-ledger.jsonl` (10 строк:
`assertion`/`retraction`/`preference` за текущую сессию) и `w1/reduce.mjs`
на Node (не Python). `reduce.mjs` поддерживает `--file`, `--at <ISO>`, `--json`.
На текущем журнале: 5 активных assertions, 3 активных preferences, 1
retracted (id3 `w1.applied=2` отозван id4, активен id5 `w1.applied=3`).
`--at 2026-12-21T22:15:00Z` до отмены показывает `w1.applied=2` (6 of 10).
Ошибки: unresolved ref, duplicate active key, bad JSON → exit 1. Для
`w1-20261221-0003` записаны `chosen=5` (без score) и `applied=true`.

**База:** на старте W1 `main` = `401887a`; PR #13 влит в `main`
(`1884a80`), PR #14 — evidence первого шага (`1f2f560`). Тег
`v1.5.2-nexus-g12.0-ci` остаётся на `c0390fa` и не перемещается.

W1 проверяет продуктовый контур:

**идея → 5 режимов → 5 кандидатов → критик → топ-3 + отсев → оценка 1–5
+ «почему» → выбранный кандидат → first_step_30min → отметка applied →
запись в `idea-log.json`.**

W1 — минимальный контур. Он не использует вектора, эмбеддинги, проактивность,
Telegram, Tavily, multi-GPU, кастомный домен или `PAPERCLIP_TOKEN`. Никаких
внешних npm-зависимостей: только Node.js и встроенный `fetch`. Внешний HTTP
разрешён только к LM Studio (`http://127.0.0.1:1234`).

## Файлы

```text
w1/
  wow.mjs                     # CLI: gen | choose | eval | applied | stats | list
  prompts/
    inversion.md
    analogy.md
    constraints.md
    future-back.md
    strange-combination.md
    critic.md
    code-assist.md            # перенесён в W3 (D6); в W1 не создаётся
  idea-log.json               # schema w1-idea-log/v1, append-only
  rejections.md               # 5 строк: дата | что отклонено | почему
  context-ledger.jsonl        # append-only журнал: assertion/retraction/preference
  reduce.mjs                 # Node-reducer: состояние на сейчас или на --at
  errors.log                  # локальный, в .gitignore; не коммитить
  .gitignore
  README-W1.md
```

`code-assist` — заглушка с чистым отказом (exit 1). Решением **D6 от
2026-12-22** поток перенесён в W3 и исключён из критериев W1: P6 больше не
входит в W1 и не блокирует его закрытие. Это отдельный поток и отдельный лог;
в W1 его не смешивать с wow-flow.

## Окружение

- `LM_STUDIO_URL` — база, по умолчанию из `lib/config.mjs`
  (`http://127.0.0.1:1234`).
- `LM_MODEL` — id модели. По умолчанию берётся `MODEL_NAME` из
  `lib/config.mjs`. Фактический OpenAI-совместимый id в LM Studio —
  `my models` (отображаемое имя лежит в основе Qwen4-35B-A3B-Q4_K_M).
- `LM_ENDPOINT` — полный URL; если не задан, собирается как
  `${LM_STUDIO_URL}/v1/chat/completions`.
- `W1_LM_TIMEOUT_MS` — таймаут одного вызова, по умолчанию 60000.
- `W1_DEBUG=1` — печатать сырой content модели в stderr.
- `W1_HOME` — переопределить каталог W1 (используется hermetic-тестом).

## CLI

```text
node w1/wow.mjs gen --idea "..." [--tags a,b] [--modes all|inversion,analogy]
node w1/wow.mjs choose <entry-id> --candidate <idx>
node w1/wow.mjs eval <entry-id> --candidate <idx> --score 1..5 --why "..." [--wow|--no-wow] [--chosen <idx>]
node w1/wow.mjs applied <entry-id> --note "что сделано"
node w1/wow.mjs stats [--since 7d]
node w1/wow.mjs list [--since 7d] [--applied] [--wow]
```

- `gen`: 5 режимов (или подмножество) → кандидаты → критик → запись в
  `idea-log.json`. Запись создаётся только после успешной валидации всех
  ответов. При ошибке запись не создаётся.
- `choose`: ставит только `chosen` и не меняет `scores`, `wow`, `applied`.
  Нужен, когда кандидат взят в работу до численной оценки. Повторный `choose`
  заменяет выбранного кандидата.
- `eval`: требует непустые `--score` и `--why`. Повторный `eval` того же
  кандидата заменяет его оценку. `--chosen` необязателен; если он не задан и
  `chosen` ещё пуст, выбирается кандидат с максимальным score (при равенстве —
  меньший `candidate_idx`). Явный `choose` не перезаписывается. `--wow` ставит
  `wow: true`, `--no-wow` — `wow: false`; вместе их передавать нельзя. Без
  флага значение `wow` не меняется.
- `applied`: требует непустые `--note` и уже выбранного `chosen`. Ставит
  `applied: true`, `applied_at`, `applied_note`. Ставить только после реально
  выполненного шага.
- `stats`: считает entries, candidates, scores, avg score, high (>=4), wow,
  applied, уникальные дни, `streak (max)`, `streak (cur)`, PARSE_FAIL+ и
  распределение по режимам. Не падает на пустом логе.
- `list`: таблица записей, фильтры `--since`, `--applied`, `--wow`.
- `--since`: поддерживаются `7d` и `24h`.

**Выбор без оценки:** `choose` отделён от `eval` и не выдумывает score.
Исторические `chosen` для `0001/idx=3`, `0002/idx=4`, `0003/idx=5`,
`0004/idx=1` были записаны ручной правкой до появления команды; их `scores`
остаются пустыми.

Коды выхода: `0` — успех, `1` — usage/файл/лог, `2` — invalid JSON или
невалидная схема ответа после ретрая, `3` — транспорт (LM_OFFLINE, LLM_TIMEOUT,
LLM_HTTP_*).

## Формат ответа модели

Режим возвращает один JSON-объект с непустыми строками:

```json
{"title":"...","one_liner":"...","why_non_obvious":"...","first_step_30min":"...","risk":"..."}
```

Критик возвращает:

```json
{"top3":[{"candidate_idx":2,"rank":1,"reason":"...","first_step_refined":"...","effort_min":25,"dependencies":[]}],"rejected":[{"candidate_idx":4,"reason":"..."}]}
```

Для `--modes all` критик обязан вернуть 3 top3 и 2 rejected. Для подмножества
из N кандидатов: `top3` длины `min(3,N)`, `rejected` длины `N-min(3,N)`.
Имя ключа `top3` сохраняется. Валидатор проверяет длины, диапазоны
`candidate_idx`, уникальность, полное распределение всех кандидатов,
`rank` 1..nTop, `effort_min` 1..30 и `dependencies` как массив строк.

Парсер защитный: берёт от первого `{` до последнего `}`. При ошибке парсинга
или валидации делает один ретрай с тем же промптом; после второй ошибки
пишет `PARSE_FAIL`/`VALIDATION_FAIL` в `errors.log`, запись не создаёт и
завершается кодом 2. Транспортные ошибки не ретраятся: `LM_OFFLINE`,
`LLM_TIMEOUT`, `LLM_HTTP_<code>` → код 3 и запись в `errors.log`.
При `PARSE_FAIL > 10%` упрощать промпты, а не усложнять парсер.

Температура: режимы 0.8, критик 0.3; `max_tokens` 600. Модель по умолчанию —
из конфигурации; переопределяется `LM_MODEL`.

## Контекст и память (P4)

Перед генерацией строится текстовый контекст (без эмбеддингов): последние 20
записей + записи, у которых пересекаются теги с `--tags`; дубликаты
объединяются, общий размер ограничен 4000 символов. В контексте есть id, теги,
исходная идея, оценки, «почему», флаги WOW/APPLIED и выбранный/первый кандидат.
Новые идеи должны учитывать прошлые «не вау».

Если два кандидата совпадают по `title` или `one_liner` (нормализованно),
`gen` печатает предупреждение `duplicate candidates`. Это сигнал для P2/Д3,
а не автоматический отказ.

## Схема `idea-log.json`

```json
{
  "schema": "w1-idea-log/v1",
  "created_at": "2026-12-21T21:17:59.933Z",
  "entries": []
}
```

Запись: `id` (`w1-YYYYMMDD-NNNN` по UTC), `ts`, `idea`, `tags`,
`candidates[]`, `critic{top3[],rejected[]}`, `user_eval{scores[],chosen,wow,
applied,applied_at,applied_note}`, `meta{model,latency_ms,tokens_in,tokens_out,
critic_latency_ms,attempts_total}`. Файл append-only: `gen` добавляет запись
один раз; `eval`/`applied` меняют только `user_eval`. `candidates` и `critic`
не переписываются. Запись сохраняется атомарно через временный файл и rename.

## Критерии выхода W1 (7 дней)

| Критерий | Порог |
| --- | --- |
| Идей сгенерировано | ≥ 20 |
| Кандидатов с оценкой 4–5 | ≥ 6 |
| applied: true | ≥ 3 |
| Дней подряд с отметкой | 5 |
| Работа без Tavily и без интернета | да |
| idea-log.json валиден | да |
| stats --since 7d не падает | да |
| W1 smoke в test-ci.mjs | да |
| verify-all.mjs включает W1 | да |
| PARSE_FAIL | ≤ 10% |

**D6 (2026-12-22):** `code-assist` перенесён в W3; **P6 исключён из критериев
выхода W1**. Остальные критерии не изменены. W1 остаётся OPEN до набора
пользовательских оценок, дней и остальных критериев.

Если критерий не выполнен — это фиксируется как «не подтверждено», а не как
«выполнено». Провал P5 → уменьшить минимум до 5 минут, не увеличивать
нагрузку. Слабые критерии «вау» → ужесточить критерии, не менять цель.

## Проверка

Hermetic-тест не требует LM Studio:

```sh
node tools/test-w1.mjs
```

Он поднимает локальный mock HTTP-сервер и проверяет CLI на временном
`W1_HOME`: help/usage, `stats` и `list` на пустом логе, успешный `gen` с пятью
режимами и критиком, `choose`, `eval`/`--no-wow`/`applied`/`stats`/`list`, теги и контекст,
подмножество режимов, дубликаты, ретрай парсинга, постоянный PARSE_FAIL,
невалидный критик, LM_OFFLINE, HTTP-ошибку и таймаут.

Регрессии механических инструментов также герметичны и входят в `test-ci`:

```sh
node tools/test-w1-decision-log.mjs   # временный git-репозиторий, без remote
node tools/test-w1-ledger.mjs         # reducer, --at, --json и fail-closed ошибки
```

Живой запуск (LM Studio должен отвечать на `http://127.0.0.1:1234`):

```sh
curl -s http://127.0.0.1:1234/v1/models
node w1/wow.mjs gen --idea "быстрый способ проверять JSON-валидность в Node.js" --tags dev-tools
node w1/wow.mjs eval <id> --candidate 2 --score 5 --why "неожиданно, шаг 30 мин, хочу попробовать" --wow
node w1/wow.mjs applied <id> --note "сделал шаг: ..."
node w1/wow.mjs stats --since 7d
node w1/wow.mjs list --since 7d
```

Оценки и `applied` — только реальные, пользовательские. Агент не должен
выдумывать оценки. `idea-log.json` коммитится: это артефакт доказательства
W1. `errors.log` не коммитится.

## Первый применённый шаг (2026-12-22)

Пользователь выбрал кандидата `idx=3` первого `gen` («Моя идея первая»).
`user_eval.chosen = 3`, `user_eval.applied = true`; `user_eval.scores` пока
пуст — численной оценки 1–5 не было.

Шаг выполнен как эксперимент
[w1/applied/w1-20261221-0001/validate-json-experiment.mjs](../w1/applied/w1-20261221-0001/validate-json-experiment.mjs)
на пяти битых JSON; вывод — в
[result.txt](../w1/applied/w1-20261221-0001/result.txt). Гипотеза
«бинарный поиск по валидности префиксов находит позицию ошибки» не работает:
предикат не монотонен (для `{"a": 1} extra` валидные префиксы длины 8 и 9,
затем снова невалидно; у остальных разобранных строк валидных префиксов нет).
Для 4 из 5 случаев результат поиска не совпал с позицией ошибки; в одном
совпал случайно. Node 26 `JSON.parse` уже даёт `position/line/column` в тексте
`SyntaxError`, но это не исходный механизм кандидата. Отрицательный результат
— тоже результат: `applied` означает выполненный шаг, а не доказанный успех.

## Порядок дней

Д1 — каркас и первый `gen`; Д2 — `eval`/`applied`/`stats`/`list`, P1 baseline;
Д3 — диверсификация режимов (P2); Д4 — критик и `first_step_30min` (P3);
Д5 — память и retrieval (P4); Д6 — scope-решение: `code-assist` перенесён в W3,
P6 вне W1 (сам поток в W1 не реализуется); Д7 — метрики, топ-3, вывод по H1,
W1 smoke в CI и verify-all (P5, P7, P8).
PR в `main` — только после явного подтверждения; тег — только после зелёного
CI и проверки `HEAD == tag^{commit}`. Опубликованный тег без отдельного
решения не перемещать.
