// lib/metrics.mjs — JSONL-эмиттер метрик для G7.
// Метрики никогда не роняют ран: все ошибки глушатся.
import fs from 'node:fs';
import path from 'node:path';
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
  append('llm.jsonl', { ts: new Date().toISOString(), event: 'llm_run', ...m });
}

export function emitLockEvent(event, runId) {
  append('gpu-lock.jsonl', { ts: new Date().toISOString(), event, runId, pid: process.pid });
}

export function emitVram(usedMiB) {
  append('vram.jsonl', { ts: new Date().toISOString(), event: 'vram', usedMiB });
}
