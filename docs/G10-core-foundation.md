# G10 — CI smoke pipeline и main ruleset

**Дата проверки:** 2026-12-21
**Статус:** CLOSED (hard)
**Файл-реконструкция:** этот файл восстановлен по запросу как
`docs/G10-core-foundation.md`. Отдельного описания G10 в исходном архиве
переписки не было.

> **Что уточнила проверка репозитория.** Предложенная мягкая реконструкция
> относила к G10 LM Studio endpoint, `config.mjs`, `lib/`, `gpu-lock.mjs` и
> `verify-all.mjs`. Эти компоненты существовали до G10 (G0–G8.2.x) и не
> входили в изменения G10. В `git` и GitHub найдены оригинальные артефакты
> G10: **PR #2**, коммиты `87a7730` и `3634a89`, аннотированный тег
> `v1.3.0-nexus-g10-ci` и зелёный CI. Поэтому фактический G10 — это
> **CI smoke pipeline и main ruleset**, и его статус — **hard**, а не soft.

## Фактический объём G10

G10 — базовый CI-контур для `main`. PR #2 (`feat/g10-ci-smoke`) добавил
ровно три файла:

- `.github/workflows/ci.yml` — workflow `CI Smoke`: `pull_request` и `push`
  в `main`, `ubuntu-latest`, Node 24.x, job `Smoke tests (no GPU)`,
  запуск `node tools/test-ci.mjs`.
- `tools/test-ci.mjs` — первая версия smoke-раннера: 4 hermetic suite
  (`sanitize`, `watchdog`, `delegate`, `autoclose`), 49 тестов.
- `docs/CI.md` — описание smoke pipeline и GitHub Ruleset для `main`
  (обязательный check, запрет force-push и удаления, PR before merge).

Deploy Docs job появился позже (G11.2a, PR #4) и в G10 не входил.

## Оригинальные артефакты (hard evidence)

| Артефакт | Значение |
| --- | --- |
| PR | [#2 «Feat/g10 ci smoke»](https://github.com/AlexanderCherepkin/Paperclip/pull/2), merged `2026-12-18T14:34:19Z`, merged_by `AlexanderCherepkin` |
| Коммиты PR | `87a7730` — `feat(G10): fix CI smoke workflow, add test-ci entrypoint and Rulesets docs`; `3634a89` — `ci(G10): add GitHub Actions CI smoke workflow` |
| Merge-коммит | `cbb157dae7b5e308cde6e09d83efa205253861a9` (base `a3bfb58`, head `3634a89`) |
| Изменённые файлы | `.github/workflows/ci.yml`, `docs/CI.md`, `tools/test-ci.mjs` — только они (`git diff --name-status a3bfb58..cbb157d`) |
| Тег | `v1.3.0-nexus-g10-ci` — annotated (`type tag`), tag-object `191780d076531082659afbcaec9a02491124c956`, target `cbb157d`; сообщение «G10: CI smoke pipeline and main ruleset» |
| CI на PR | [run 50315625812](https://github.com/AlexanderCherepkin/Paperclip/actions/runs/50315625812) — success, job `Smoke tests (no GPU)` [155204838233](https://github.com/AlexanderCherepkin/Paperclip/actions/runs/50315625812/job/155204838233) |
| CI на `main` | [run 50316707387](https://github.com/AlexanderCherepkin/Paperclip/actions/runs/50316707387) — success, job `Smoke tests (no GPU)` [155208564196](https://github.com/AlexanderCherepkin/Paperclip/actions/runs/50316707387/job/155208564196) |
| Ruleset | `main`, id `29908352`, enforcement `active`; GitHub API: created `2026-12-18T16:43:50+03:00`, updated `2026-12-18T17:32:55+03:00` |

Дополнительно на `cbb157d` стоит lightweight-тег
`v1.3.0-nexus-production-ready`. Это историческое имя; оно не доказывает
production-готовность и не заменяет G10-тег.

## Проверка содержания на `cbb157d`

- `git show --stat 87a7730` → `docs/CI.md` + `tools/test-ci.mjs`.
- `git show --stat 3634a89` → `.github/workflows/ci.yml`.
- `git show cbb157d:tools/test-ci.mjs` → `CI_SUITES` из 4 suites
  (10 + 10 + 15 + 14 = 49 тестов).
- `git show cbb157d:tools/verify-all.mjs` → 18 шагов; файл уже существовал
  до G10 и в PR #2 не менялся.
- `git show cbb157d:lib/config.mjs` → есть `LM_STUDIO_URL`
  (`http://127.0.0.1:1234`), `MODEL_NAME` (в коде дефолт `'my models'`),
  `CONTEXT_TOKENS = 16384`, `LOCK_FILE = 'inference.lock'`.
- `git show cbb157d:lib/gpu-lock.mjs` → есть `GpuLock` и
  `GpuLockBusyError`; `isHeld` в этой версии **отсутствует**.

## Поправки к мягкой реконструкции

| Утверждение мягкой реконструкции | Факт |
| --- | --- |
| G10 — «Nexus Works Core Foundation»: LM Studio endpoint, `config.mjs`, `lib/`, `gpu-lock.mjs`, `verify-all.mjs` | G10 — CI smoke pipeline и main ruleset. Перечисленные модули существовали до G10 и не менялись в PR #2. |
| `config.mjs` экспонирует `NEXUS_TAVILY_BASE_URL`, `NEXUS_WORKER_ID` | В `cbb157d` таких экспортов нет. Имена переменных окружения `NEXUS_TAVILY_BASE_URL` и `NEXUS_WORKER_ID` появились позже (G12.0/G15). |
| `gpu-lock.mjs` в G10 имеет sync `isHeld()` | В `cbb157d` `isHeld` отсутствует; он добавлен в G12.0 (`8146f69`). |
| Инвариант 4: `.env` пуст — подтверждено | Инвариант 4 — о песочнице, секретах и очистке в `finally`, не о пустом `.env`. Текущий `.env` содержит переменные; это не доказательство G10. |
| Оригинальные PR/commit/tag/CI не подтверждены | Найдены и подтверждены: PR #2, коммиты `87a7730`/`3634a89`, merge `cbb157d`, annotated tag `v1.3.0-nexus-g10-ci`, CI runs `50315625812` и `50316707387` — success. |

## Что это доказывает и чего не доказывает

- G10 закрыт **hard**: оригинальные PR, коммиты, тег, CI и ruleset
  подтверждены.
- G10 относится к инфраструктуре и не доказывает продуктовый контур
  «идея → вау → первый шаг → обратная связь → память». **H1 не опровергнута.**
- G10 не оценивает и не заменяет W1 (Stage 1).
- NEX-08 (Stage 0, PR #11, merge `c0390fa`) переопределил поведение
  `gpu-lock.mjs`: один `inference.lock` на хост, `NEXUS_WORKER_ID` — только
  метаданные payload.

## Ссылки

- [`config.mjs`](../lib/config.mjs) — текущая конфигурация.
- [`gpu-lock.mjs`](../lib/gpu-lock.mjs) — текущий host-wide GPU lock.
- [`verify-all.mjs`](../tools/verify-all.mjs) — fail-closed обёртка над
  `verify-runner.mjs`.
- [`tools/test-g6-scale.mjs`](../tools/test-g6-scale.mjs) — свидетельство
  существования G6 и более ранних гейтов.
- [`docs/CI.md`](CI.md) — актуальный CI-контур (21 suite на 2026-12-21).
- `report/STAGE0-CLOSURE-2026-12-21.md` — локальный отчёт о закрытии Stage 0
  и доказательствах (не входит в git).
