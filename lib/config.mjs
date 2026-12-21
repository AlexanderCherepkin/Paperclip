// lib/config.mjs — Unified configuration for nexus-bridge
// No hardcoded UUIDs, budgets or paths — only env + defaults

import path from 'node:path';

// ─── Paperclip connection ───────────────────────────────────────────────────
export const PAPERCLIP_BASE_URL =
  process.env.PAPERCLIP_BASE_URL || 'http://127.0.0.1:3100';

export const PAPERCLIP_TOKEN = process.env.PAPERCLIP_TOKEN || '';

export const PAPERCLIP_AGENT_ID =
  process.env.PAPERCLIP_AGENT_ID || 'atlas';

// ─── Worker identity (G12.0) ────────────────────────────────────────────────
// NEX-08 (invariant 8): workers share one GPU and one host-wide GPU lock.
// NEXUS_WORKER_ID is recorded as lock metadata only; it never isolates the lock.
export const WORKER_ID = (process.env.NEXUS_WORKER_ID || '').trim();
export const WORKER_LABEL = WORKER_ID || 'default';

// ─── LM Studio connection ───────────────────────────────────────────────────
export const LM_STUDIO_URL =
  process.env.LM_STUDIO_URL || 'http://127.0.0.1:1234';

export const MODEL_NAME =
  process.env.MODEL_NAME || 'my models';

// ─── Timeouts (from G0 benchmarks: prefill 0.2s, sustained 26-33 tok/s) ────
export const FIRST_TOKEN_TIMEOUT_MS = 60000;
export const FIRST_TOKEN_AUDITOR_MS = 240000;
export const CONTEXT_TOKENS = 16384; // синхронно с ctx модели в LM Studio
export const IDLE_TIMEOUT_MS = 90000;
export const TOTAL_TIMEOUT_EXECUTOR_MS = 600000;
export const TOTAL_TIMEOUT_DIRECTOR_MS = 900000;

// ─── Polling & concurrency ──────────────────────────────────────────────────
export const POLL_INTERVAL_MS = 15000;
export const MAX_CONCURRENT_RUNS = 1;

// ─── GPU lock (host-wide semaphore; invariant 8, NEX-08) ────────────────────
export const LOCK_LEASE_MS = 30000;
export const LOCK_RENEWAL_MS = 15000;

// Absolute so bridge and gpu-lock resolve the same path regardless of cwd.
export const LOCK_DIR = process.env.LOCK_DIR
  ? path.resolve(process.env.LOCK_DIR)
  : path.resolve(process.env.PAPERCLIP_ROOT || 'C:\\PAPERCLIP', '.locks');

// Одна GPU — одна генерация. Путь GPU-лока одинаков для всех воркеров;
// NEXUS_WORKER_ID попадает только в payload (workerId/workerLabel).
export const LOCK_FILE = 'inference.lock';

// Per-worker memory lock (one writer per worker, invariant 4).
export const MEMORY_LOCK_FILE = WORKER_ID
  ? `memory.${WORKER_ID}.lock`
  : 'memory.lock';

// ─── Workspace paths ────────────────────────────────────────────────────────
export const WORKSPACE_ROOT = process.env.WORKSPACE_ROOT || 'workspace';
export const MEMORY_FILE = process.env.MEMORY_FILE || 'workspace/MEMORY.md';

// ─── Token budgets ──────────────────────────────────────────────────────────
export const MAX_SKILL_TOKENS = 2500;
export const MAX_REASONING_TOKENS = 4096;
export const MAX_OUTPUT_TOKENS = 8192;

// ─── Git / deploy ───────────────────────────────────────────────────────────
export const WRANGLER_VERSION = '4.171.0';
export const GITHUB_ASKPASS = process.env.GITHUB_ASKPASS || '';
export const CLOUDFLARE_API_TOKEN = process.env.CLOUDFLARE_API_TOKEN || '';

// ─── Watchdog ───────────────────────────────────────────────────────────────
export const WATCHDOG_MAX_RETRIES = 2;
export const WATCHDOG_HEARTBEAT_MS = 30000;
export const WATCHDOG_STALE_MS = 90000;

// ─── Validate: self-correction ─────────────────────────────────────────────
export const VALIDATION_FIX_ATTEMPTS = 2;

// ─── Tavily (G15 placeholder; geo-blocked from BY) ──────────────────────────
export const TAVILY_BASE_URL =
  process.env.NEXUS_TAVILY_BASE_URL || 'https://api.tavily.com';
