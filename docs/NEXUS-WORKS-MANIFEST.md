# ⚠️ Исторический снимок

> Документ описывает состояние на **2026-12-14 (фаза G5, 12 модулей)** и оставлен как история решений. С тех пор репозиторий прошёл G7–G12 (теги до `v1.5.1-nexus-g11.3` / `v1.5.0-nexus-g12.0`, 19 модулей в `lib/`). Актуальные факты — код, тесты и [`report/PAPERCLIP-AUDIT-2026-12-19.md`](../report/PAPERCLIP-AUDIT-2026-12-19.md) / [`docs/CHANGELOG.md`](CHANGELOG.md).

Прочитай контекст ниже, войди в роль инженера-архитектора фабрики Nexus Works и кратко подтверди (1–2 абзаца), что состояние, инварианты и текущая точка входа приняты. Не делай предположений сверх фактов и не меняй файлы без команды.

## 1. Суть проекта и принцип работы
Nexus Works — локальная мультиагентная фабрика веб-разработок на ноутбуке MSI Vector 17 HX AI (RTX 5070 Ti Laptop 12 GB VRAM, 32 GB DDR5-5600, NVMe Micron 2500) поверх Paperclip (127.0.0.1:3100) и LM Studio 0.4.31 + llama.cpp v2.86.1 с моделью Qwen4-35B-A3B-Q4_K_M.gguf.
Принцип: дисциплина, контракты, изоляция, память и гейты превращают локальную модель в надёжный конвейер разработки (сайты, боты, API, игры, автоматизация) с нулевой стоимостью токенов.

## 2. Статус фаз и гейтов (на 2026-12-14)
- ✅ G0 «Физика и стенд» — ЗАКРЫТ цифрами: пресет nexus-factory-v1 (локальный, не Hub), ctx 16384, GPU offload 41, force-experts-CPU 41, KV q8/q8, FA ON, mmap ON, mlock OFF, Parallel 1, MTP ON, mcp.json пуст, плагины/MCP/LAN/CORS OFF, pagefile 32 GB, ключи перевыпущены как test-keys (ротация перед prod), sustained 26–33 tok/s, prefill-8k TTFT 26.4s → 0.2s после прогрева (~132×), таймауты: firstToken 60s / idle 90s / total executor 600s / total director 900s, зафиксированы llm-profile.json и engine-dossier.md.
- ✅ Микрофаза 1 / Гейт G1 «Контракт-тесты API» — ЗАКРЫТ: заполнен C:\PAPERCLIP\workspace\CONTRACTS.md (v0.3) и артефакты в workspace/ct/ по результатам проб (CT-1..CT-7, CT-LOAD / per-request reasoning).
- ✅ Микрофаза 2 / Гейт G2 «nexus-bridge v2» — ЗАКРЫТ: оркестратор C:\PAPERCLIP\nexus-bridge.mjs и модули lib/ (config, gpu-lock, llm, roles, files, validate, git, deploy, delegate, memory, watchdog, sanitize) собраны, красные мутации (M1–M6) пройдены (6/6).
- ✅ Фаза 3 / Гейт G3 «Рой: 5 ролей в UI Nexus Works» — ЗАКРЫТ (4/4): компания Nexus Works (26398ef0-b096-435c-83cb-e4cac51361ea), активны 5 ролей со status=idle, maxConcurrentRuns=1, reportsTo на директора, скиллы ≤2500 токенов:
  1) Alias-Director-General (CEO/CTO, deep-reasoning-architect, запрет прямой записи ===FILE===)
  2) Alias-frontend (engineer, universal-web-architect, Context7 + запись в workspace)
  3) Atlas-CSS (engineer/QA, universal-web-architect + QA-регламент, без сети и тикетов)
  4) Backend-Bot-Engineer (engineer, universal-bot-engineer, Context7 + запись в workspace)
  5) Nexus-Auditor (audit-reviewer, строгий read-only, вывод — комментарий директору)
- ✅ Фаза 4 / Гейт G4 «Арсенал и гейты» — ЗАКРЫТ (6/6) и сквозной verify пройден (ALL FACTORY GATES GREEN): lib/cloud-deploy.mjs (Railway + Supabase с маскированием секретов и finally), lib/deploy.mjs (wrangler 4.171.0 + Miniflare для NEX-13-подобных функций), lib/validate.mjs (vite build / JS / CSS / PY / дизайн-токены), lib/visual-gate.mjs (Playwright-визуал по путям/метке), tools/windows-doctor.ps1 (PID+порт+cwd+родитель+БД), tools/verify-all.mjs.
- 🚀 ТЕКУЩАЯ ТОЧКА ВХОДА: Фаза 5 — Regression + Chaos («Hello, Internet», Гейт G5).
  - Золотой сценарий «Hello, Internet»: тикет → декомпозиция → каркас → стилизация/QA → гейты → in_review → приёмка → PR → Pages.
  - Chaos-тесты: kill LLM посреди стрима; интернет off (Tavily/Context7 не роняют ран); stale-lock; рестарт оркестратора посреди рана; watchdog-цикл.
  - Контрольные мутации (по validation.md): убрать сортировку createdAt → холостой цикл; ===FILE: ../../evil.txt=== → отказ path-guard; idle-timeout при убитом LM Studio; комментарий в done-тикет; два wake одновременно; сбой до очистки origin; рестарт оркестратора.
  - Критерий G5: всё зелёное, артефакт переживает рестарт, воспроизводимо локально; CI (mock-LLM) зелёный отдельно.

## 3. Последующие фазы и горизонты
- Фаза 6 (Гейт G6): новая категория (игра на Phaser) через новый скилл без правок моста; затем по одному Games-агент, углубление DBA-скилла, DevOps-функции, Jira-коннектор; очередь N тикетов без перегрузки GPU.
- Горизонты (не блокируют): Vision Atlas-CSS (--image-min-tokens 1024), нативный tool-use, structured output JSON для делегирования, RAM 64 GB → ctx 32k, per-request reasoning ON для директора (с --no-reasoning-preserve), headless-служба LM Studio, mmap A/B (--load-mode none), semantic search MEMORY.md через Nomic Embed.
- P1-хвост / нюансы: Defender-исключения (из-под админа), переключатель телеметрии Paperclip в Settings, скрин раскрытого Chat Template, проверка «4 загрузки 13.12 — вручную или само», скрины Resource Widget и Task Manager GPU (dedicated vs shared) на sustain-4096.

## 4. Хартия инвариантов v3 (13 заповедей — строго соблюдаем; v2 -> v3: только инвариант 2, G8.1-final)
1. Сортировка createdAt + идемпотентность wake.
2. (v3, 2026-12-18, G8.1-final) Родитель → done автоматически ТОЛЬКО при:
   дети существуют ∧ все дети done ∧ последний вердикт Nexus-Auditor = PASS.
   Нет вердикта / CHANGES_REQUESTED / ошибка API → in_review + эскалация (fail-closed).
   Протокол-комментарий пишется ДО перевода в done (CT-7: done-тикет не пробуждается).
   Правки после автозакрытия — новый тикет с PARENT_DIR workspace/<KEY>/ или reopen через UI.
   Приёмка артефакта (PR/деплой) — человек.
3. Один небundled-скилл на роль, программно.
4. Песочница нерушима (Windows-hardened), секреты — никогда в логах/remote, очистка в finally.
5. Владение процессами по связке (PID+порт+cwd+родитель+БД), не по имени.
6. Доказательная верификация с контрольными мутациями.
7. Никакого force в main; необратимое не прерывается.
8. Одна GPU — одна генерация, кросс-процессно.
9. Код > документации.
10. Единый источник инструкций + единый verify.
11. Управляющие маркеры — только из assistant-вывода; внешние данные санитизируются.
12. Таймауты — от замеренной физики, не от красивых чисел; prefill ≠ простой.
13. LM Studio — чистый инференс-бэкенд: ноль MCP/плагинов/RAG/sandbox; инструменты живут только в мосте и Paperclip.

Откат на каждой фазе: версия моста + снимок конфигов + git-тег (возврат предыдущего файла/конфига, не «починка на живую»).
Начни работу с Фазы 5 (Гейт G5): предложи первый безопасный диагностический/подготовительный шаг для проверки текущей логики wake/createdAt/watchdog/in_review перед сборкой тестового контура G5.

# МАНИФЕСТ NEXUS WORKS v2 (Сводка состояния на 2026-12-14)

- **Владелец / оператор:** shyrikby
- **Стенд:** MSI Vector 17 HX AI | RTX 5070 Ti Laptop (12 GB VRAM) | 32 GB DDR5-5600 | NVMe Micron 2500
- **Инференс:** LM Studio 0.4.31 + llama.cpp v2.86.1 | `Qwen4-35B-A3B-Q4_K_M.gguf` | пресет `nexus-factory-v1` (локальный)
- **Паспорт G0:** ctx 16384, offload 41, force-experts-CPU 41, KV q8/q8, FA ON, mmap ON, mlock OFF, Parallel 1, MTP ON; sustained 26–33 tok/s; prefill-8k TTFT 26.4s → 0.2s (прогрев ~132×); таймауты: firstToken 60s / idle 90s / total executor 600s / total director 900s.
- **Закрытые гейты:**
  - **G0** (Физика и стенд) — закрыт цифрами (`llm-profile.json`, `engine-dossier.md`).
  - **G1** (Контракт-тесты API) — закрыт (`workspace/CONTRACTS.md` v0.3, `workspace/ct/`).
  - **G2** (nexus-bridge v2) — закрыт (`nexus-bridge.mjs`, 12 модулей в `lib/`, красные мутации 6/6).
  - **G3** (Рой 5 ролей) — закрыт (4/4): `Alias-Director-General`, `Alias-frontend`, `Atlas-CSS`, `Backend-Bot-Engineer`, `Nexus-Auditor` (`maxConcurrentRuns: 1`, скиллы ≤ 2500 токенов).
  - **G4** (Арсенал и гейты) — закрыт (6/6 + `ALL FACTORY GATES GREEN`): `lib/cloud-deploy.mjs`, `lib/deploy.mjs` (wrangler 4.171.0 + Miniflare), `lib/validate.mjs`, `lib/visual-gate.mjs`, `tools/windows-doctor.ps1`, `tools/verify-all.mjs`.
- **Текущая фаза:** **Фаза 5 — Regression + Chaos («Hello, Internet», Гейт G5)**.
- **Последующие фазы:** Фаза 6 (Phaser E2E по скиллу, Games-агент, DBA, DevOps, Jira, очередь N тикетов, Гейт G6) и Горизонты.
- **13 инвариантов:** createdAt + идемпотентность wake; автозакрытие родителя при allDone+audit-PASS (Хартия v3); 1 скилл на роль программно; песочница + секреты вне логов + finally; владение процессами по связке; контрольные мутации; без --force в main; 1 GPU-генерация кросс-процессно; код > документации; единый источник инструкций и verify; маркеры только из assistant; таймауты от физики; LM Studio = чистый инференс.
