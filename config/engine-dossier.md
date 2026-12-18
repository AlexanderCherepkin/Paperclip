# Nexus Works — Engine Dossier (2026-12-18)

Стенд: **MSI Vector 17 HX AI** — RTX 5070 Ti Laptop (12 227 MiB VRAM), 31.42 GB RAM DDR5-5600, NVMe `C:` (`459.77 GB` свободно).  
Оркестратор: Paperclip (`http://127.0.0.1:3100`, компания `26398ef0-b096-435c-83cb-e4cac51361ea`, 6 ролей `idle`, `maxConcurrentRuns=1`: `Alias-Director-General`, `Alias-frontend`, `Atlas-CSS`, `Backend-Bot-Engineer`, `Nexus-Auditor`, `Games-Engineer`).  
Теги на диске (проверено `git tag -l` 2026-12-18): `v1.0.0-nexus-g6.2.4`, `v1.1.0-nexus-g8.1`, `v1.2.0-nexus-g8.2.1`, `v1.2.1-nexus-g8.2.2`, `v1.2.2-nexus-g8.2.3`, `v1.2.3-nexus-g8.2.4`.

## 1. Фактическая конфигурация инференса (LM Studio 0.4.31+1)

Секреты и одноразовый `--api-key` экземпляра `llama-server` в документ не вносятся.

- **Бинарник:** `C:\Users\shyri\.lmstudio\extensions\backends\llama.cpp-win-x86_64-nvidia-cuda13-avx2-2.87.1\llama-server.exe` (обновился с G0 `v2.86.1`).
- **Модель:** `Qwen4-35B-A3B-Q4_K_M.gguf` (`34.44 GiB` / `36.98 GB` в `lms ps`) + `mmproj-Qwen4-35B-A3B-BF16.gguf` (Vision QA, G8.2.1).
- **Эмбеддер (on-demand):** `text-embedding-nomic-embed-text-v1.5` (`80.21 MiB`, ctx `2048`, `n_threads=24`; в срезе `lms ps` от 2026-12-18 после A/B не загружен).
- **Ключевые флаги LM Studio:** `--ctx-size 16384 --n-gpu-layers 999999 --n-cpu-moe 52 --main-gpu 0 --split-mode layer --tensor-split 0 --ctx-checkpoints 32 --batch-size 2048 --ubatch-size 512 --threads 12 --parallel 1 --cache-type-k q8_0 --cache-type-v q8_0 --flash-attn on --kv-offload --kv-unified --load-mode mmap --lazy-mode auto --spec-type draft-mtp --spec-draft-n-max 2 --spec-draft-n-min 0 --spec-draft-p-min 0.5 --jinja`.
- **Расхождение с G0 (2026-12-14):** `engine_version` `v2.86.1 -> v2.87.1` (CUDA 13 AVX2), `force_experts_cpu_layers` `41 -> 52` (`--n-cpu-moe 52`, ratio `1`), `gpu_offload_requested` `41 -> 999999` (`offloadRatio: 1`), явные `--load-mode mmap --lazy-mode auto`.
- **Важно про LM Studio 0.4.31:** в `Qwen4-35B-A3B-Q4_K_M.gguf.json` нет ключа `mmap`/`loadMode` (только `"llm.load.lazyMode": "auto"`), сервер всегда передаёт `--load-mode mmap`.

## 2. Эмпирическая производительность (2026-12-18, `bench-llm.mjs`)

Поправка к методике: тест `prefill-8k` в `tools/bench-llm.mjs` фактически отправляет **2820 токенов** (2819 в Variant B), а на Run 2–4 попадает в KV-кэш (4 токена). Реальный замер ~6.2k токенов — `tools/bench-warm-8k.mjs` (`6249 tok` по логам от 2026-12-15).

### Baseline A (`cuda13-avx2-2.87.1`, `--load-mode mmap`, PID 9340, `nomic` загружен)

| Прогон | prefill-8k* | decode-1024 (tok/s) | MTP decode (acc / len) | sustain-4096 (tok/s) | MTP sustain (acc / len) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| G0 (14.12, v2.86.1) | холод 26.4s / тёплый 0.2–0.4s | 26.3 / 33.0 / 30.2 | — | 30.6 / 30.4 / 26.4 | — |
| Холодный фон (task 0) | 67 tok / 33.59s (1.99 tok/s) | 30 tok / 9.34 | 0.76190 / 2.45 | — | — |
| Холодный фон (task 17) | 275 tok / 13.69s (20.08 tok/s) | 216 tok / 33.68 | 0.78667 / 2.42 | — | — |
| Run 1 (09:08) | 2820 tok / 10.95s (257.54 tok/s) | 37.67 | 0.84218 / 2.56 | 47.47 (4073 tok) | 0.82698 / 2.44 |
| Run 2 (09:10) | 4 tok / 172 ms (KV-hit) | 52.86 | 0.84218 / 2.56 | 50.38 (4096 tok) | 0.83375 / 2.42 |
| Run 3 (09:17) | 4 tok / 90 ms (KV-hit) | 55.12 | 0.85794 / 2.56 | 52.05 (4096 tok) | 0.84624 / 2.45 |
| Run 4 (09:18) | 4 tok / 86 ms (KV-hit) | 57.39 | 0.86231 / 2.59 | 54.03 (4096 tok) | 0.86812 / 2.52 |

* **Прирост прогрева RAM (чистый):** Run 1 -> Run 2 на `decode-1024` при идентичном MTP (`619/735`, `mean len = 2.56`) дал **+40.3%** (`37.67 -> 52.86 tok/s`).
* **К пику G0:** Run 4 дал `+73.9%` на `decode-1024` и `+76.6%` на `sustain-4096` (это сравнение всего профиля, а не изолированного компилятора CUDA 13).
* **Таймауты (`60s / 90s / 600s / 900s`) не снижаются**, т. к. холодный пол остаётся `9.34–33.68 tok/s`.

## 3. A/B-эксперимент: Variant B (`--load-mode none`, порт 1235, PID 28072)

Решение: **ОТКЛОНЕНО — оставляем `--load-mode mmap` в LM Studio.**

| Метрика | Baseline A Run 2 / Run 4 (`mmap`) | Variant B Run 1 / Run 2 (`none`) |
| :--- | :--- | :--- |
| Холодный prefill (~2820 tok) | 10.95s (257.54 tok/s) | 7.50s (376.05 tok/s, **+46.0%**) |
| decode-1024 (tok/s, MTP len) | 52.86 (2.56) / 57.39 (2.59) | 48.83 (2.40) / 48.93 (2.34) |
| sustain (tok/s, MTP len) | 50.38 (2.42) / 54.03 (2.52) | 49.25 (2.35, 2935 tok*) / 50.34 (2.42, 3011 tok*) |
| VRAM used / free (MiB) | 5119 / 6826 | 8553 / 3392 (**+3434 MiB**) |
| `llama-server` WS / Private (GB) | 19.73 / 9.43 | 18.88 / **26.88 (×2.85)** |
| `RamFreeGB` / `CommitFreeGB` | 0.51 / 30.70 | 0.94 / **7.39** |
| `C:\pagefile.sys` cur / peak (MB) | 2938 / 2999 | 2865 / 4213 (**+40.5%**) |

*\*Оба автономных прогона `sustain-4096` остановились ровно на `~60.1s` (`truncated = 0`, `graph reallocs = 64 / 0`, `graphs reused = 1878`, `tg_3s = 41.29–57.35 tok/s`; причина 60s-потолка относится к запуску в обход LM Studio).*

- После нормализации на `mean len` MTP скорость одного шага верификации совпала (`decode-1024` Run 2: `20.91` vs `20.65` шагов/с; `sustain` Run 2 при равном `mean len = 2.42`: `50.34` vs `50.38 tok/s`).
- Своп-трэша во время генерации не было, но `PrivateGB 26.88 GB`, просадка `CommitFreeGB` до `7.39 GB` и необъяснённое увеличение VRAM на `+3434 MiB` (буферы не логируются при `--verbosity 3`) делают `--load-mode none` невыгодным.

## 4. Память, диски и открытые хвосты

- `C:\pagefile.sys`: `32768–49152 MB` (`AutomaticManaged = False`). Запись `Z:\pagefile.sys` (USB Netac MobileDataStar 931.5 GB) удалена и подтверждена после полной перезагрузки Windows 2026-12-18 (`LastBootUpTime: 11:24:21`, `C:\pagefile.sys` `32768 MB`, `PeakUsage: 10 MB`, `Z:\pagefile.sys` отсутствует).
- LM Studio переведён на headless `lms daemon` (`llmster`, PID 17756, `v0.4.31+1`, 2026-12-18): 5 процессов, `457.4 MB` Private / `591.3 MB` WS (против `855.9–907.8 MB` Private в свежем GUI и `~2.01 GB` Private в длинной сессии); `CommitFreeGB` вырос `34.02 -> 34.80 GB`, холодная загрузка `my models` `22.13s`, ping `200 OK` (`3332 ms`). В `~/.lmstudio/settings.json` выключены `autoLoadBundledLLM`, `allowDevelopmentPlugins`, `unloadPreviousJITModelOnLoad` (бэкап в `.backups/`).
- Paperclip `~/.paperclip/instances/default/config.json`: `telemetry: {"enabled": false}`.
- `workspace/.memory-embeddings.json` (`2 442 586` байт): подтверждено исключение правилом `.gitignore:10:workspace/`.
- По желанию выполнить контрольный `tools/bench-warm-8k.mjs` (~6.2k токенов) на `v2.87.1`.
