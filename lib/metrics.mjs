// lib/metrics.mjs — JSONL-эмиттер метрик для G7.
// Метрики никогда не роняют ран: все ошибки глушатся.
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.PAPERCLIP_ROOT ?? path.resolve(__dirname, '..');
const DIR = path.join(ROOT, 'workspace', 'metrics');

function append(file, obj) {
  try {
    fs.mkdirSync(DIR, { recursive: true });
    fs.appendFileSync(path.join(DIR, file), JSON.stringify(obj) + '\n');
  } catch { /* телеметрия не влияет на ран */ }
}

export function emitLlmRun(m) {
  // Записываем переданные метрики запуска LLM
  append('llm.jsonl', { ts: new Date().toISOString(), ...m });

  // Снимаем текущее потребление VRAM
  try {
    const nvidiaOut = execSync(
      'nvidia-smi --query-gpu=memory.used --format=csv,noheader,nounits',
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
    ).trim();
    const usedMiB = Number(nvidiaOut);
    if (!Number.isNaN(usedMiB)) {
      emitVram(usedMiB);
    }
  } catch { /* nvidia-smi недоступен или завершен с ошибкой */ }
}

export function emitLockEvent(event, runId) {
  append('gpu-lock.jsonl', { ts: new Date().toISOString(), event, runId, pid: process.pid });
}

export function emitVram(usedMiB) {
  append('vram.jsonl', { ts: new Date().toISOString(), event: 'vram', usedMiB });
}
