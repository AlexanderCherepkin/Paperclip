# Changelog фабрики Nexus Works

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