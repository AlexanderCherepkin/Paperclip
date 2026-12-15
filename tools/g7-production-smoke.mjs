#!/usr/bin/env node
// ═══════════════════════════════════════════════════════════════════════
//  NEXUS WORKS — tools/g7-production-smoke.mjs
//  Гейт G7 «Production smoke»: preflight + метрики против паспорта + отчёт.
//
//  Стадии:
//    preflight   — G7.0: стенд, lock, чистота LM Studio, Defender, pagefile
//    metrics     — G7.2: агрегация JSONL-метрик llm/gpu-lock/vram против паспорта
//    report      — генератор workspace/g7/g7-report.json (+ .sha256)
//    self-test   — офлайн-проверка коллектора: зелёный фикстур + красные мутации
//    all         — preflight → metrics → report (smoke/rotation — из evidence)
//
//  Флаги:
//    --runs N          сколько последних llm_run брать для медианы (default 3)
//    --accept "ФИО"    подпись человека (приёмка — человек, хартия №2)
//
//  Контракт метрик (JSONL, workspace/metrics/*.jsonl):
//    { ts, event:"llm_run", runId, issueKey, role:"executor"|"director",
//      warm, promptTokens, completionTokens, ttftMs, decodeTokS, wallMs,
//      firstTokenTimeout, idleTimeout, idleDuringPrefill }
//    { ts, event:"lock_acquire"|"lock_release", runId, pid }
//    { ts, event:"vram", usedMiB }
//  TODO(integration): эмиттеры добавить в lib/llm.mjs и lib/gpu-lock.mjs.
//
//  Evidence-файлы (полуавтоматические блоки G7.1/G7.3, раннер их НЕ фабрикует):
//    workspace/g7/smoke-evidence.json    — критерии живого E2E + Pages URL + хэш
//    workspace/g7/rotation-evidence.json — фазы A/B + M7.1..M7.3
// ═══════════════════════════════════════════════════════════════════════

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ── Конфиг: env без хардкода UUID, пинованные пути ──────────────────────
const ROOT = process.env.PAPERCLIP_ROOT ?? path.resolve(__dirname, '..');
const P = {
  locks:      path.join(ROOT, '.locks'),
  metricsDir: path.join(ROOT, 'workspace', 'metrics'),
  g7Dir:      path.join(ROOT, 'workspace', 'g7'),
  contracts:  path.join(ROOT, 'workspace', 'CONTRACTS.md'),
  llmProfile: process.env.LLM_PROFILE_PATH ?? path.join(ROOT, 'llm-profile.json'),
  bridge:     path.join(ROOT, 'nexus-bridge.mjs'),
  backup:     process.env.BRIDGE_BACKUP_PATH ?? path.join(ROOT, 'backups', 'nexus-bridge.mjs.bak'),
  mcpJson:    process.env.LMSTUDIO_MCP_JSON ?? path.join(process.env.USERPROFILE ?? '', '.lmstudio', 'mcp.json'),
  decisions:  path.join(ROOT, 'workspace', 'g7', 'decisions.json'),
};
const API = {
  paperclip: process.env.PAPERCLIP_API ?? 'http://127.0.0.1:3100',
  lmstudio:  process.env.LMSTUDIO_API  ?? 'http://127.0.0.1:1234',
};
const PORT = Number(process.env.PAPERCLIP_PORT ?? 3100);

// Паспорт G0. Значения по умолчанию — из паспорта; приоритет у llm-profile.json.
// Хартия №12: таймауты от замеренной физики. Никакого молчаливого re-baseline.
const PASSPORT_DEFAULT = {
  sustainedBand: [26, 33], warnBand: [22, 38],
  ttftWarmMaxMs: 500, firstTokenBudgetMs: 60_000,
  executorWallMaxMs: 600_000, directorWallMaxMs: 900_000,
  vramMaxMiB: 12_288, maxConcurrentGpu: 1,
};

// ── Утилиты ─────────────────────────────────────────────────────────────
const sha256 = (buf) => 'sha256:' + crypto.createHash('sha256').update(buf).digest('hex');
const sha256File = (p) => fs.existsSync(p) ? sha256(fs.readFileSync(p)) : null;
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

const readJson = (p, fb = null) => {
  try {
    const content = fs.readFileSync(p, 'utf8');
    // Убираем BOM и пробелы/переносы строк
    const cleaned = content.replace(/^\uFEFF/, '').trim();
    return JSON.parse(cleaned);
  } catch (err) {
    console.error(`readJson error for ${p}:`, err.message);
    return fb;
  }
};

// Секреты никогда в логах/отчётах (хартия №4): вырезаем значения, не имена.
const SECRET_PATTERNS = [
  /\bghp_[A-Za-z0-9]{20,}/g, /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\btvly-[A-Za-z0-9-]{16,}/g, /\bctx7[A-Za-z0-9-]{16,}/g,
  /\bsk-[A-Za-z0-9-]{16,}/g, /\bBearer\s+[A-Za-z0-9._-]{12,}/gi,
];
function redact(obj) {
  const s = JSON.stringify(obj);
  return JSON.parse(SECRET_PATTERNS.reduce((acc, re) => acc.replace(re, '[REDACTED]'), s));
}

function ps(script) {
  if (process.platform !== 'win32') return { ok: false, out: '', err: 'not-windows' };
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
    { encoding: 'utf8', timeout: 25_000 });
  return { ok: r.status === 0, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
}

async function httpJson(url, timeoutMs = 5000) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function git(...args) {
  const r = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8', timeout: 10_000 });
  return r.status === 0 ? (r.stdout ?? '').trim() : null;
}

const check = (id, title, status, evidence) => ({ id, title, status, evidence }); // PASS|FAIL|MANUAL
const banner = (t) => console.log(`\n╔${'═'.repeat(58)}╗\n║  ${t.padEnd(56)}║\n╚${'═'.repeat(58)}╝`);
const mark = (s) => s === 'PASS' ? '✅' : s === 'FAIL' ? '❌' : '🔶';

// ── G7.0 Preflight ──────────────────────────────────────────────────────
async function preflight() {
  const checks = [];

  console.log('P1: checking port owner...');
  {
    const q = ps(`$c = Get-NetTCPConnection -LocalPort ${PORT} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1;
      if (-not $c) { 'NO_LISTENER'; exit };
      $p = Get-CimInstance Win32_Process -Filter "ProcessId=$($c.OwningProcess)";
      $par = Get-CimInstance Win32_Process -Filter "ProcessId=$($p.ParentProcessId)";
      [pscustomobject]@{ pid=$p.ProcessId; parent=$p.ParentProcessId; cmd=$p.CommandLine; exe=$p.ExecutablePath; parentCmd=$par.CommandLine } | ConvertTo-Json -Compress`);
    console.log('P1: PowerShell result:', { ok: q.ok, out: q.out, err: q.err });
    if (!q.ok || q.out === 'NO_LISTENER' || !q.out) {
      checks.push(check('P1', `Порт ${PORT}: владелец-связка`, 'FAIL', { reason: 'no-listener-or-ps-error', err: q.err }));
    } else {
      const info = JSON.parse(q.out);
      checks.push(check('P1', `Порт ${PORT}: владелец-связка`, 'PASS', info));
    }
  }

  console.log('P2: checking GPU lock...');
  {
    const lockPath = path.join(P.locks, 'inference.lock');
    const lock = readJson(lockPath);
    console.log('P2: lock file:', lockPath, 'content:', lock);
    if (!lock) checks.push(check('P2', 'GPU lock свободен', 'PASS', { lock: null }));
    else {
      let alive = true;
      try { process.kill(lock.pid, 0); } catch (e) { alive = e.code === 'EPERM'; }
      const stale = Date.now() - (lock.ts ?? 0) > (lock.leaseMs ?? 90_000);
      checks.push(check('P2', 'GPU lock свободен', !alive || stale ? 'PASS' : 'FAIL',
        { pid: lock.pid, alive, stale, ts: lock.ts }));
    }
  }

     console.log('P3: checking LM Studio purity...');
  {
    console.log('P3: mcp.json path:', P.mcpJson);
    
    // Пробуем через readJson
    let mcp = readJson(P.mcpJson, undefined);
    console.log('P3: readJson result:', mcp);
    
    // Если readJson упал — пробуем вручную с детальным логом
    if (mcp == null) {
      try {
        const raw = fs.readFileSync(P.mcpJson, 'utf8');
        console.log('P3: raw content for manual parse:', raw);
        console.log('P3: content length:', raw.length);
        console.log('P3: first 10 chars:', JSON.stringify(raw.slice(0, 10)));
        mcp = JSON.parse(raw);
        console.log('P3: manual parse succeeded:', mcp);
      } catch (err) {
        console.log('P3: manual parse failed:', err.message);
        console.log('P3: error name:', err.name);
        console.log('P3: error position:', err.stack);
      }
    }
    
    let mcpEmpty = false;
    let mcpError = null;
    
    if (mcp == null) {
      mcpError = 'mcp.json unreadable or invalid JSON';
      mcpEmpty = false;
    } else if (typeof mcp !== 'object' || Array.isArray(mcp)) {
      mcpError = 'mcp.json is not an object';
      mcpEmpty = false;
    } else if (Object.keys(mcp).length === 0) {
      console.log('P3: mcp.json is empty object');
      mcpEmpty = true;
    } else if (mcp.mcpServers && Object.keys(mcp.mcpServers).length === 0 && Object.keys(mcp).every(k => k === 'mcpServers')) {
      console.log('P3: mcp.json has empty mcpServers');
      mcpEmpty = true;
    } else {
      console.log('P3: mcp.json has content:', JSON.stringify(mcp));
      mcpEmpty = false;
    }
    
    let models = null, apiOk = false;
    try { 
      models = await httpJson(`${API.lmstudio}/api/v1/models`); 
      apiOk = true; 
      console.log('P3: LM Studio API responded, models:', models?.data?.length ?? 'unknown');
    } catch (err) { 
      console.log('P3: LM Studio API failed:', err.message);
    }
    
    console.log('P3: decisions.json path:', P.decisions);
    const decisions = readJson(P.decisions, {});
    console.log('P3: decisions content:', decisions);
    const manual = decisions.lmstudioPurityConfirmed === true;
    
    const status = mcpError ? 'FAIL' : (mcpEmpty && apiOk && manual ? 'PASS' : (mcpEmpty && apiOk ? 'MANUAL' : 'FAIL'));
    checks.push(check('P3', 'LM Studio: mcp.json пуст + API жив + plugins/LAN/CORS OFF',
      status,
      { mcpEmpty, apiOk, mcpError, modelsLoaded: models?.data?.length ?? null, purityConfirmed: manual }));
  }

  console.log('P4: checking Defender exclusions...');
  {
    const q = ps(`Get-MpPreference | Select-Object ExclusionPath, ExclusionProcess | ConvertTo-Json -Compress`);
    console.log('P4: PowerShell result:', { ok: q.ok, out: q.out, err: q.err });
    const need = [ROOT, process.env.LMSTUDIO_MODEL_DIR, path.dirname(P.bridge)].filter(Boolean)
      .map(s => s.toLowerCase().replace(/\\+$/, ''));
    if (!q.ok) checks.push(check('P4', 'Defender exclusions', 'FAIL', { err: q.err }));
    else {
      const pref = JSON.parse(q.out);
      console.log('P4: parsed preferences:', pref);
      const paths = (pref.ExclusionPath ?? []).map(s => String(s).toLowerCase().replace(/\\+$/, ''));
      const missing = need.filter(n => !paths.includes(n));
      const procs = (pref.ExclusionProcess ?? []).join(' ').toLowerCase();
      const procOk = procs.includes('node') && (procs.includes('lm studio') || procs.includes('lmstudio'));
      checks.push(check('P4', 'Defender exclusions', missing.length === 0 && procOk ? 'PASS' : 'FAIL',
        { missing, procOk, excluded: paths }));
    }
  }

  console.log('P5: checking pagefile + backup...');
  {
    const q = ps(`(Get-CimInstance Win32_PageFileUsage | Measure-Object -Property AllocatedBaseSize -Sum).Sum`);
    const mb = Number(q.out);
    const backupOk = fs.existsSync(P.backup);
    console.log('P5: pagefile MB:', mb, 'backup exists:', backupOk);
    checks.push(check('P5', 'Pagefile ≥ 32 GB + бэкап моста',
      Number.isFinite(mb) && mb >= 32_768 && backupOk ? 'PASS' : 'FAIL',
      { pagefileMiB: mb, backup: P.backup, backupOk }));
  }

  console.log('P6: checking telemetry decision...');
  {
    const d = readJson(P.decisions, {});
    console.log('P6: decisions:', d);
    const ok = ['off', 'on-accepted'].includes(d.telemetry) && typeof d.signedBy === 'string' && d.signedBy.length > 0;
    checks.push(check('P6', 'Телеметрия Paperclip: решение закрыто', ok ? 'PASS' : 'MANUAL',
      { telemetry: d.telemetry ?? null, signedBy: d.signedBy ?? null }));
  }

  console.log('All checks done, returning...');
  return checks;
}

// ── G7.2 Коллектор метрик ───────────────────────────────────────────────
function loadEvents(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(f => f.endsWith('.jsonl'))
    .flatMap(f => fs.readFileSync(path.join(dir, f), 'utf8').split('\n'))
    .filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } })
    .filter(Boolean).sort((a, b) => String(a.ts).localeCompare(String(b.ts))); // createdAt-порядок, хартия №1
}

function aggregate(events, { runs = 3, passport = PASSPORT_DEFAULT } = {}) {
  const llm = events.filter(e => e.event === 'llm_run');
  const last = llm.slice(-runs);
  const verdicts = [];
  const v = (metric, measured, verdict, detail) => verdicts.push({ metric, measured, verdict, detail });

  // Sustained decode: медиана N прогонов. Зоны из спецификации G7.2.
  if (last.length < runs) v('sustained_tok_s', null, 'NO_DATA', { need: runs, have: last.length });
  else {
    const med = median(last.map(r => r.decodeTokS));
    const [lo, hi] = passport.sustainedBand, [wlo, whi] = passport.warnBand;
    const verdict = med >= lo && med <= hi ? 'PASS' : med >= wlo && med <= whi ? 'WARN' : 'FAIL';
    v('sustained_tok_s', med, verdict, { band: passport.sustainedBand, warn: passport.warnBand, runs: last.map(r => r.decodeTokS) });
  }

  // TTFT warm prefill-8k.
  const warm8k = llm.filter(r => r.warm && r.promptTokens >= 8000);
  if (!warm8k.length) v('ttft_warm_8k_ms', null, 'NO_DATA', {});
  else {
    const med = median(warm8k.map(r => r.ttftMs));
    v('ttft_warm_8k_ms', med, med <= passport.ttftWarmMaxMs ? 'PASS' : 'FAIL', { max: passport.ttftWarmMaxMs });
  }

  // Cold firstToken: бюджет не сработал.
  const cold = llm.filter(r => !r.warm);
  const ftFired = llm.some(r => r.firstTokenTimeout);
  const coldMax = cold.length ? Math.max(...cold.map(r => r.ttftMs)) : null;
  v('first_token_budget', { coldMaxMs: coldMax, fired: ftFired },
    ftFired ? 'FAIL' : coldMax === null ? 'NO_DATA' : coldMax < passport.firstTokenBudgetMs ? 'PASS' : 'FAIL',
    { budgetMs: passport.firstTokenBudgetMs });

  // Idle не сработал во время prefill (prefill ≠ простой, хартия №12).
  const idlePrefill = llm.filter(r => r.idleDuringPrefill).length;
  v('idle_during_prefill', idlePrefill, idlePrefill === 0 ? 'PASS' : 'FAIL', {});

  // Wall-clock по ролям.
  for (const [role, budget] of [['executor', passport.executorWallMaxMs], ['director', passport.directorWallMaxMs]]) {
    const rs = llm.filter(r => r.role === role);
    if (!rs.length) { v(`wall_${role}_ms`, null, 'NO_DATA', {}); continue; }
    const max = Math.max(...rs.map(r => r.wallMs));
    v(`wall_${role}_ms`, max, max <= budget ? 'PASS' : 'FAIL', { budgetMs: budget });
  }

  // VRAM.
  const vram = events.filter(e => e.event === 'vram');
  if (!vram.length) v('vram_max_mib', null, 'NO_DATA', {});
  else {
    const max = Math.max(...vram.map(e => e.usedMiB));
    v('vram_max_mib', max, max <= passport.vramMaxMiB ? 'PASS' : 'FAIL', { max: passport.vramMaxMiB });
  }

  // Конкурентность GPU: sweep по acquire/release (хартия №8).
  const lockEvents = events.filter(e => e.event === 'lock_acquire' || e.event === 'lock_release');
  let cur = 0, maxGpu = 0;
  for (const e of lockEvents) { cur += e.event === 'lock_acquire' ? 1 : -1; maxGpu = Math.max(maxGpu, cur); }
  v('max_concurrent_gpu', lockEvents.length ? maxGpu : null,
    !lockEvents.length ? 'NO_DATA' : maxGpu === passport.maxConcurrentGpu ? 'PASS' : 'FAIL', {});

  const status = verdicts.some(x => x.verdict === 'FAIL') ? 'FAIL'
    : verdicts.some(x => x.verdict === 'NO_DATA') ? 'AWAITING_DATA'
    : verdicts.some(x => x.verdict === 'WARN') ? 'WARN' : 'PASS';
  return { status, runsUsed: last.length, verdicts };
}

// ── Self-test: зелёный фикстур + красные мутации (хартия №6) ────────────
function selfTest() {
  banner('G7 self-test — коллектор метрик (offline, mock)');
  let pass = 0, fail = 0;
  const t = (name, cond) => { cond ? pass++ : fail++; console.log(`  ${cond ? '✅' : '❌'} ${name}`); };
  const run = (i, over = {}) => ({ ts: `2026-12-15T10:0${i}:00Z`, event: 'llm_run', runId: `r${i}`, role: 'executor', warm: true, promptTokens: 8192, ttftMs: 200, decodeTokS: 30, wallMs: 45_000, firstTokenTimeout: false, idleTimeout: false, idleDuringPrefill: false, ...over });
  const locks = (i) => [{ ts: `2026-12-15T10:0${i}:00Z`, event: 'lock_acquire', runId: `r${i}` }, { ts: `2026-12-15T10:0${i}:30Z`, event: 'lock_release', runId: `r${i}` }];

  const green = [run(0), run(1, { decodeTokS: 28 }), run(2, { decodeTokS: 32 }), run(3, { warm: false, ttftMs: 25_000, role: 'director', wallMs: 120_000 }),
    ...locks(0), ...locks(1), ...locks(2), ...locks(3), { ts: '2026-12-15T10:05:00Z', event: 'vram', usedMiB: 11_000 }];
  const g = aggregate(green);
  t('зелёный фикстур → PASS', g.status === 'PASS');
  t('медиана sustained = 30', g.verdicts.find(x => x.metric === 'sustained_tok_s').measured === 30);
  t('maxGPU = 1', g.verdicts.find(x => x.metric === 'max_concurrent_gpu').measured === 1);

  const red = aggregate([run(0, { decodeTokS: 15 }), run(1, { decodeTokS: 14 }), run(2, { decodeTokS: 16, idleDuringPrefill: true }),
    { ts: 'a', event: 'lock_acquire' }, { ts: 'b', event: 'lock_acquire' }, { ts: 'c', event: 'lock_release' }, { ts: 'd', event: 'lock_release' },
    { ts: 'e', event: 'vram', usedMiB: 13_000 }]);
  t('M: sustained 15 → FAIL', red.verdicts.find(x => x.metric === 'sustained_tok_s').verdict === 'FAIL');
  t('M: idle during prefill → FAIL', red.verdicts.find(x => x.metric === 'idle_during_prefill').verdict === 'FAIL');
  t('M: maxGPU 2 → FAIL', red.verdicts.find(x => x.metric === 'max_concurrent_gpu').verdict === 'FAIL');
  t('M: VRAM spill → FAIL', red.verdicts.find(x => x.metric === 'vram_max_mib').verdict === 'FAIL');
  t('недостаточно прогонов → NO_DATA, не PASS', aggregate([run(0)]).status === 'AWAITING_DATA');

  console.log(`\nG7 self-test: ${pass} passed, ${fail} failed`);
  return fail === 0;
}

// ── Генератор отчёта ────────────────────────────────────────────────────
function buildReport({ preflightChecks, metrics, runs, accept }) {
  const profile = readJson(P.llmProfile, {});
  const passport = { ...PASSPORT_DEFAULT, ...(profile.passport ?? {}) }; // приоритет у паспорта из llm-profile.json
  const smoke = readJson(path.join(P.g7Dir, 'smoke-evidence.json'), null);
  const rotation = readJson(path.join(P.g7Dir, 'rotation-evidence.json'), null);
  const decisions = readJson(P.decisions, {});

  const sections = {
    preflight: { status: preflightChecks.every(c => c.status === 'PASS') ? 'PASS' : 'FAIL', checks: preflightChecks },
    smoke: smoke ? { status: smoke.status ?? 'AWAITING_EVIDENCE', ...smoke } : { status: 'AWAITING_EVIDENCE' },
    metrics: metrics ?? { status: 'AWAITING_DATA' },
    rotation: rotation ? { status: rotation.status ?? 'AWAITING_EVIDENCE', ...rotation } : { status: 'AWAITING_EVIDENCE' },
  };
  const anyFail = Object.values(sections).some(s => s.status === 'FAIL');
  const allGreen = Object.values(sections).every(s => s.status === 'PASS' || s.status === 'WARN');
  const signOff = accept
    ? { acceptedBy: accept, acceptedAt: new Date().toISOString(), statement: 'Живой прогон, замеры, ротация и тег проверены. Приёмка — человек.' }
    : (decisions.signOff ?? null);

  const overall = anyFail ? 'FAIL'
    : !allGreen ? 'AWAITING_EVIDENCE'
    : signOff ? 'PRODUCTION_READY' : 'AWAITING_SIGNOFF';

  const report = {
    gate: 'G7', name: 'Production smoke', generatedAt: new Date().toISOString(),
    projectRoot: ROOT,
    git: { head: git('rev-parse', 'HEAD'), branch: git('rev-parse', '--abbrev-ref', 'HEAD'), dirty: (git('status', '--porcelain') ?? '') !== '' },
    configHashes: { 'llm-profile.json': sha256File(P.llmProfile), 'CONTRACTS.md': sha256File(P.contracts), 'nexus-bridge.mjs': sha256File(P.bridge) },
    passport, runsRequested: runs,
    ...sections, signOff, overall,
  };
  return redact(report); // хартия №4: значения секретов не попадают в отчёт
}

function writeReport(report) {
  fs.mkdirSync(P.g7Dir, { recursive: true });
  const file = path.join(P.g7Dir, 'g7-report.json');
  const body = JSON.stringify(report, null, 2);
  fs.writeFileSync(file, body);
  fs.writeFileSync(file + '.sha256', sha256(Buffer.from(body)) + '\n');
  return file;
}

// ── CLI ─────────────────────────────────────────────────────────────────
async function main() {
  const args = process.argv.slice(2);
  const stage = args.find(a => !a.startsWith('--')) ?? 'all';
  const runs = Number(args[args.indexOf('--runs') + 1] ?? 3) || 3;
  const acceptIdx = args.indexOf('--accept');
  const accept = acceptIdx >= 0 ? args[acceptIdx + 1] : null;

  console.log('════════════════════════════════════════════════════════');
  console.log('  NEXUS WORKS — G7 «Production smoke»');
  console.log('════════════════════════════════════════════════════════');

  if (stage === 'self-test') process.exit(selfTest() ? 0 : 1);

  let preflightChecks = [], metrics = null;

  if (stage === 'preflight' || stage === 'all' || stage === 'report') {
    banner('G7.0 — Preflight');
    preflightChecks = await preflight();
    for (const c of preflightChecks) console.log(`  ${mark(c.status)} ${c.id}: ${c.title} [${c.status}]`);
  }
  if (stage === 'metrics' || stage === 'all' || stage === 'report') {
    banner('G7.2 — Метрики против паспорта');
    const events = loadEvents(P.metricsDir);
    metrics = aggregate(events, { runs });
    for (const x of metrics.verdicts) console.log(`  ${mark(x.verdict === 'NO_DATA' ? 'MANUAL' : x.verdict)} ${x.metric} = ${JSON.stringify(x.measured)} [${x.verdict}]`);
    console.log(`\nMetrics: ${metrics.status}`);
  }
  if (stage === 'report' || stage === 'all') {
    banner('G7 — Отчёт');
    const report = buildReport({ preflightChecks, metrics, runs, accept });
    const file = writeReport(report);
    console.log(`  overall: ${report.overall}`);
    console.log(`  отчёт:   ${file}`);
    console.log(`  хэш:     ${file}.sha256`);
    if (report.overall === 'AWAITING_SIGNOFF') console.log('  → приёмка человека: --accept "ФИО"');
    process.exit(report.overall === 'FAIL' ? 1 : 0);
  }
  const pfFail = preflightChecks.some(c => c.status === 'FAIL');
  process.exit(pfFail ? 1 : 0);
}

main().catch(e => { console.error('G7 runner error:', e.message); process.exit(1); });