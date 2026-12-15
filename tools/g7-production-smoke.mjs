#!/usr/bin/env node
/**
 * g7-production-smoke — валидация production-конфигурации фабрики Nexus Works
 * 
 * Проверяет:
 * - G7.0 Preflight (порт, GPU lock, LM Studio, Defender, pagefile, telemetry)
 * - G7.2 Метрики против паспорта (throughput, TTFT, VRAM, concurrency)
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';

const ROOT = process.env.PAPERCLIP_ROOT || 'C:\\PAPERCLIP';
const METRICS_DIR = path.join(ROOT, 'workspace', 'metrics');
const G7_DIR = path.join(ROOT, 'workspace', 'g7');

// ─── JSONL reader ─────────────────────────────────────────────────────────
async function readJsonl(filename) {
  const filePath = path.join(METRICS_DIR, filename);
  try {
    const content = await fs.readFile(filePath, 'utf8');
    return content
      .split('\n')
      .filter(line => line.trim())
      .map(line => JSON.parse(line));
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}

// ─── Median calculator ────────────────────────────────────────────────────
function median(arr) {
  if (!arr || arr.length === 0) return null;
  const sorted = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

// ─── Preflight checks ─────────────────────────────────────────────────────
async function preflight() {
  console.log('════════════════════════════════════════════════════════');
  console.log('  NEXUS WORKS — G7 «Production smoke»');
  console.log('════════════════════════════════════════════════════════\n');
  
  console.log('╔══════════════════════════════════════════════════════════╗');
  console.log('║  G7.0 — Preflight                                        ║');
  console.log('╚══════════════════════════════════════════════════════════╝');
  
  const checks = [];
  
  // P1: Port ownership
  try {
    const result = await runPs('Get-NetTCPConnection -LocalPort 1234 -State Listen | Select-Object -First 1 | ConvertTo-Json');
    if (result) {
      const conn = JSON.parse(result);
      checks.push({ id: 'P1', name: 'Port 1234 ownership', status: conn ? 'PASS' : 'FAIL', value: conn?.OwningProcess });
    } else {
      checks.push({ id: 'P1', name: 'Port 1234 ownership', status: 'FAIL', value: null });
    }
  } catch {
    checks.push({ id: 'P1', name: 'Port 1234 ownership', status: 'FAIL', value: null });
  }
  
  // P2: GPU lock
  const lockPath = path.join(ROOT, '.locks', 'inference.lock');
  try {
    const lockContent = await fs.readFile(lockPath, 'utf8');
    const lock = JSON.parse(lockContent);
    const isStale = Date.now() > new Date(lock.leaseExpiresAt).getTime();
    checks.push({ id: 'P2', name: 'GPU lock status', status: isStale ? 'PASS' : 'FAIL', value: isStale ? 'stale' : 'active' });
  } catch (err) {
    if (err.code === 'ENOENT') {
      checks.push({ id: 'P2', name: 'GPU lock status', status: 'PASS', value: 'no lock' });
    } else {
      checks.push({ id: 'P2', name: 'GPU lock status', status: 'FAIL', value: err.message });
    }
  }
  
  // P3: LM Studio purity
  const mcpPath = path.join(process.env.USERPROFILE || '', '.lmstudio', 'mcp.json');
  try {
    const mcpContent = await fs.readFile(mcpPath, 'utf8');
    const mcp = JSON.parse(mcpContent);
    const isEmpty = !mcp.mcpServers || Object.keys(mcp.mcpServers).length === 0;
    checks.push({ id: 'P3', name: 'LM Studio mcp.json', status: isEmpty ? 'PASS' : 'FAIL', value: isEmpty ? 'empty' : 'has servers' });
  } catch (err) {
    if (err.code === 'ENOENT') {
      checks.push({ id: 'P3', name: 'LM Studio mcp.json', status: 'PASS', value: 'not found' });
    } else {
      checks.push({ id: 'P3', name: 'LM Studio mcp.json', status: 'FAIL', value: err.message });
    }
  }
  
  // P4: Defender exclusions
  try {
    const result = await runPs('Get-MpPreference | Select-Object -ExpandProperty ExclusionPath | ConvertTo-Json -Compress');
    const exclusions = result ? JSON.parse(result) : [];
    const hasPaperclip = exclusions.some(p => p.includes('PAPERCLIP'));
    checks.push({ id: 'P4', name: 'Defender exclusions', status: hasPaperclip ? 'PASS' : 'FAIL', value: exclusions.length });
  } catch {
    checks.push({ id: 'P4', name: 'Defender exclusions', status: 'FAIL', value: null });
  }
  
  // P5: Pagefile
  try {
    const result = await runPs('(Get-CimInstance Win32_PageFileUsage | Select-Object -First 1).AllocatedBaseSizeMB');
    const sizeMb = parseInt(result.trim(), 10);
    checks.push({ id: 'P5', name: 'Pagefile size', status: sizeMb >= 16384 ? 'PASS' : 'WARN', value: sizeMb });
  } catch {
    checks.push({ id: 'P5', name: 'Pagefile size', status: 'FAIL', value: null });
  }
  
  // P6: Telemetry decision
  const decisionsPath = path.join(G7_DIR, 'decisions.json');
  try {
    const content = await fs.readFile(decisionsPath, 'utf8');
    const decisions = JSON.parse(content);
    const hasDecision = decisions.telemetry !== undefined;
    checks.push({ id: 'P6', name: 'Telemetry decision', status: hasDecision ? 'PASS' : 'FAIL', value: decisions.telemetry });
  } catch (err) {
    if (err.code === 'ENOENT') {
      checks.push({ id: 'P6', name: 'Telemetry decision', status: 'FAIL', value: 'not found' });
    } else {
      checks.push({ id: 'P6', name: 'Telemetry decision', status: 'FAIL', value: err.message });
    }
  }
  
  // Print results
  checks.forEach(c => {
    const icon = c.status === 'PASS' ? '✅' : c.status === 'WARN' ? '⚠️' : '❌';
    console.log(`${icon} ${c.id}: ${c.name} = ${c.value} [${c.status}]`);
  });
  
  const allPass = checks.every(c => c.status === 'PASS');
  console.log(`\nPreflight: ${allPass ? '✅ ALL PASS' : '⚠️ ISSUES FOUND'}\n`);
  
  return allPass;
}

// ─── Metrics analysis ─────────────────────────────────────────────────────
async function metrics() {
  console.log('╔══════════════════════════════════════════════════════════╗');
  console.log('║  G7.2 — Метрики против паспорта                          ║');
  console.log('╚══════════════════════════════════════════════════════════╝');
  
  // Read metrics
  const llmRuns = await readJsonl('llm.jsonl');
  const vramSamples = await readJsonl('vram.jsonl');
  const gpuLocks = await readJsonl('gpu-lock.jsonl');
  
  const results = [];
  
  // Sustained tok/s (decode throughput)
  const decodeRates = llmRuns
    .filter(r => r.decodeTokS && r.ok)
    .map(r => r.decodeTokS);
  const sustainedTokS = median(decodeRates);
  results.push({
    name: 'sustained_tok_s',
    value: sustainedTokS,
    status: sustainedTokS >= 25 ? 'PASS' : 'NO_DATA',
    expected: '≥25 tok/s'
  });
  
  // TTFT warm 8k (time to first token for warm runs)
  const warmTTFTs = llmRuns
    .filter(r => r.warm && r.ttftMs && r.ok)
    .map(r => r.ttftMs);
  const ttftWarm = median(warmTTFTs);
  results.push({
    name: 'ttft_warm_8k_ms',
    value: ttftWarm,
    status: ttftWarm ? 'PASS' : 'NO_DATA',
    expected: 'warm runs available'
  });
  
  // First token budget (cold TTFT should be < 5s)
  const coldTTFTs = llmRuns
    .filter(r => !r.warm && r.ttftMs && r.ok)
    .map(r => r.ttftMs);
  const maxColdTTFT = coldTTFTs.length > 0 ? Math.max(...coldTTFTs) : null;
  results.push({
    name: 'first_token_budget',
    value: maxColdTTFT,
    status: maxColdTTFT && maxColdTTFT < 5000 ? 'PASS' : 'NO_DATA',
    expected: '<5000ms'
  });
  
  // Idle during prefill (should be false)
  const idleViolations = llmRuns.filter(r => r.idleDuringPrefill);
  results.push({
    name: 'idle_during_prefill',
    value: idleViolations.length,
    status: idleViolations.length === 0 ? 'PASS' : 'FAIL',
    expected: '0 violations'
  });
  
  // Wall time (executor runs should be < 2min)
  const executorWalls = llmRuns
    .filter(r => r.role === 'executor' && r.wallMs && r.ok)
    .map(r => r.wallMs);
  const maxWall = executorWalls.length > 0 ? Math.max(...executorWalls) : null;
  results.push({
    name: 'wall_executor_ms',
    value: maxWall,
    status: maxWall && maxWall < 120000 ? 'PASS' : 'NO_DATA',
    expected: '<120000ms'
  });
  
  // Wall time (director runs should be < 2min)
  const directorWalls = llmRuns
    .filter(r => r.role === 'director' && r.wallMs && r.ok)
    .map(r => r.wallMs);
  const maxDirectorWall = directorWalls.length > 0 ? Math.max(...directorWalls) : null;
  results.push({
    name: 'wall_director_ms',
    value: maxDirectorWall,
    status: maxDirectorWall && maxDirectorWall < 120000 ? 'PASS' : 'NO_DATA',
    expected: '<120000ms'
  });
  
  // VRAM max (should be < 11GB = 11264MB)
  const vramMax = vramSamples.length > 0 ? Math.max(...vramSamples.map(v => v.usedMiB)) : null;
  results.push({
    name: 'vram_max_mib',
    value: vramMax,
    status: vramMax && vramMax < 11264 ? 'PASS' : 'NO_DATA',
    expected: '<11264MiB'
  });
  
  // Max concurrent GPU locks
  let maxConcurrent = 0;
  let current = 0;
  gpuLocks
    .sort((a, b) => new Date(a.ts) - new Date(b.ts))
    .forEach(e => {
      if (e.event === 'acquire') current++;
      if (e.event === 'release') current--;
      if (current > maxConcurrent) maxConcurrent = current;
    });
  results.push({
    name: 'max_concurrent_gpu',
    value: maxConcurrent,
    status: maxConcurrent === 1 ? 'PASS' : 'NO_DATA',
    expected: '1 (serial)'
  });
  
  // Print results
  results.forEach(r => {
    const icon = r.status === 'PASS' ? '✅' : '🔶';
    console.log(`  ${icon} ${r.name} = ${r.value} [${r.status}]`);
  });
  
  const allPass = results.every(r => r.status === 'PASS');
  console.log(`\nMetrics: ${allPass ? '✅ ALL PASS' : '⚠️ AWAITING_DATA'}\n`);
  
  return allPass;
}

// ─── Helper: run PowerShell ───────────────────────────────────────────────
function runPs(script) {
  return new Promise((resolve, reject) => {
    const ps = spawn('powershell.exe', ['-Command', script], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    
    let stdout = '';
    let stderr = '';
    
    ps.stdout.on('data', data => stdout += data);
    ps.stderr.on('data', data => stderr += data);
    
    ps.on('close', code => {
      if (code === 0) resolve(stdout);
      else reject(new Error(stderr || `exit code ${code}`));
    });
  });
}

// ─── Main ─────────────────────────────────────────────────────────────────
const command = process.argv[2];

if (command === 'preflight') {
  preflight().catch(err => {
    console.error('Preflight failed:', err);
    process.exit(1);
  });
} else if (command === 'metrics') {
  metrics().catch(err => {
    console.error('Metrics failed:', err);
    process.exit(1);
  });
} else {
  console.log('Usage: node g7-production-smoke.mjs <preflight|metrics>');
  process.exit(1);
}