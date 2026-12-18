#!/usr/bin/env node
/**
 * G12.0 — Multi-worker unit tests (no GPU, no real Paperclip, no LM Studio).
 * Run: node tools/test-g12-multi-worker.mjs
 *
 * Tests:
 *  A1. config picks per-worker lock file name from NEXUS_WORKER_ID
 *  A2. two workers (w1, w2) acquire locks concurrently
 *  A3. same worker (w1 twice) → second gets GpuLockBusyError
 *  A4. after release, lock file is removed
 *  A5. backward compat: no NEXUS_WORKER_ID → "inference.lock"
 *  A6. mock HTTP atomic claim: two concurrent POSTs → exactly one 200
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CONFIG_URL = 'file://' + path.join(ROOT, 'lib', 'config.mjs');
const LOCK_URL = 'file://' + path.join(ROOT, 'lib', 'gpu-lock.mjs');

const MARKER = '__G12_JSON__';
const TMP_LOCK_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-g12-'));

let pass = 0, fail = 0;
const failures = [];

async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✅ ${name}`);
    pass++;
  } catch (e) {
    console.log(`  ❌ ${name}: ${e.message}`);
    failures.push({ name, error: e });
    fail++;
  }
}

function parseMarker(out) {
  for (const line of out.split('\n')) {
    const t = line.trim();
    if (t.startsWith(MARKER)) {
      try { return JSON.parse(t.slice(MARKER.length)); } catch { return null; }
    }
  }
  return null;
}

function spawnConfigProbe(envOverrides) {
  return new Promise((resolve, reject) => {
    const script = `
      import(${JSON.stringify(CONFIG_URL)}).then(c => {
        console.log(${JSON.stringify(MARKER)} + JSON.stringify({
          LOCK_DIR: c.LOCK_DIR,
          LOCK_FILE: c.LOCK_FILE,
          MEMORY_LOCK_FILE: c.MEMORY_LOCK_FILE,
          WORKER_ID: c.WORKER_ID,
          WORKER_LABEL: c.WORKER_LABEL,
        }));
      }).catch(e => { console.error(e); process.exit(1); });
    `;
    const child = spawn(process.execPath, ['-e', script], {
      env: { ...process.env, ...envOverrides },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '', err = '';
    child.stdout.on('data', d => out += d);
    child.stderr.on('data', d => err += d);
    child.on('exit', code => {
      if (code !== 0) return reject(new Error(`probe exit ${code}: ${err}`));
      const parsed = parseMarker(out);
      if (!parsed) return reject(new Error(`bad probe output: ${out} / ${err}`));
      resolve(parsed);
    });
  });
}

function spawnLockAttempt(envOverrides, { holdMs = 400, keepForever = false } = {}) {
  return new Promise((resolve, reject) => {
    const script = `
      (async () => {
        const { GpuLock } = await import(${JSON.stringify(LOCK_URL)});
        const lock = new GpuLock({ owner: 'g12-test', installSignalHandlers: false });
        try {
          await lock.acquire();
          console.log(${JSON.stringify(MARKER)} + JSON.stringify({ ok: true, pid: process.pid }));
          if (${keepForever}) {
            await new Promise(() => {});
          } else {
            await new Promise(r => setTimeout(r, ${holdMs}));
            await lock.release();
            process.exit(0);
          }
        } catch (e) {
          console.log(${JSON.stringify(MARKER)} + JSON.stringify({ ok: false, code: e.name, msg: e.message }));
          process.exit(0);
        }
      })();
    `;
    const child = spawn(process.execPath, ['-e', script], {
      env: { ...process.env, ...envOverrides },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '', err = '';
    let resolved = false;
    child.stderr.on('data', d => err += d);
    child.stdout.on('data', d => {
      out += d;
      const parsed = parseMarker(out);
      if (!parsed || resolved) return;
      if (keepForever) {
        resolved = true;
        resolve({ ...parsed, child });
      } else {
        // Wait for exit to ensure release completed
        child.on('exit', () => {
          if (resolved) return;
          resolved = true;
          resolve(parsed);
        });
      }
    });
    child.on('exit', code => {
      if (resolved) return;
      if (code !== 0 && !out) {
        resolved = true;
        reject(new Error(`lock attempt exit ${code}: ${err}`));
      }
    });
  });
}

async function run() {
  await test('A1. config picks per-worker LOCK_FILE from NEXUS_WORKER_ID', async () => {
    const c1 = await spawnConfigProbe({ NEXUS_WORKER_ID: 'w1', LOCK_DIR: TMP_LOCK_DIR });
    const c2 = await spawnConfigProbe({ NEXUS_WORKER_ID: 'w2', LOCK_DIR: TMP_LOCK_DIR });
    assert.equal(c1.LOCK_FILE, 'inference.w1.lock');
    assert.equal(c2.LOCK_FILE, 'inference.w2.lock');
    assert.equal(c1.WORKER_LABEL, 'w1');
  });

  await test('A5. no NEXUS_WORKER_ID → LOCK_FILE is "inference.lock"', async () => {
    const c = await spawnConfigProbe({ NEXUS_WORKER_ID: '', LOCK_DIR: TMP_LOCK_DIR });
    assert.equal(c.LOCK_FILE, 'inference.lock');
    assert.equal(c.WORKER_LABEL, 'default');
  });

  await test('A2. two workers (w1, w2) acquire locks concurrently', async () => {
    const [r1, r2] = await Promise.all([
      spawnLockAttempt({ NEXUS_WORKER_ID: 'w1', LOCK_DIR: TMP_LOCK_DIR }, { holdMs: 300 }),
      spawnLockAttempt({ NEXUS_WORKER_ID: 'w2', LOCK_DIR: TMP_LOCK_DIR }, { holdMs: 300 }),
    ]);
    assert.equal(r1.ok, true, `w1 failed: ${JSON.stringify(r1)}`);
    assert.equal(r2.ok, true, `w2 failed: ${JSON.stringify(r2)}`);
  });

  await test('A3. same worker (w1 twice) → second gets GpuLockBusyError', async () => {
    const first = await spawnLockAttempt(
      { NEXUS_WORKER_ID: 'w1', LOCK_DIR: TMP_LOCK_DIR },
      { keepForever: true }
    );
    assert.equal(first.ok, true, 'first w1 should acquire');
    try {
      const second = await spawnLockAttempt(
        { NEXUS_WORKER_ID: 'w1', LOCK_DIR: TMP_LOCK_DIR },
        { holdMs: 100 }
      );
      assert.equal(second.ok, false, `second w1 should fail, got ${JSON.stringify(second)}`);
      assert.equal(second.code, 'GpuLockBusyError');
    } finally {
      try { first.child.kill(); } catch { /* ignore */ }
      await new Promise(r => setTimeout(r, 400));
      const p = path.join(TMP_LOCK_DIR, 'inference.w1.lock');
      try { fs.unlinkSync(p); } catch { /* ignore */ }
    }
  });

  await test('A4. after release, lock file is removed', async () => {
    const r = await spawnLockAttempt(
      { NEXUS_WORKER_ID: 'w3', LOCK_DIR: TMP_LOCK_DIR },
      { holdMs: 100 }
    );
    assert.equal(r.ok, true);
    await new Promise(r => setTimeout(r, 200));
    const p = path.join(TMP_LOCK_DIR, 'inference.w3.lock');
    assert.equal(fs.existsSync(p), false, `lock file still exists: ${p}`);
  });

  await test('A6. mock HTTP atomic claim: one 200, one 409', async () => {
    const claimed = new Set();
    const server = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/claim/NEX-1') {
        if (claimed.has('NEX-1')) {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'already claimed' }));
        } else {
          claimed.add('NEX-1');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ claimed: true }));
        }
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    try {
      const [r1, r2] = await Promise.all([
        fetch(`http://127.0.0.1:${port}/claim/NEX-1`, { method: 'POST' }),
        fetch(`http://127.0.0.1:${port}/claim/NEX-1`, { method: 'POST' }),
      ]);
      const codes = [r1.status, r2.status].sort((a, b) => a - b);
      assert.deepEqual(codes, [200, 409]);
    } finally {
      server.close();
    }
  });
}

await run();
try { fs.rmSync(TMP_LOCK_DIR, { recursive: true, force: true }); } catch { /* ignore */ }

console.log('');
console.log(`G12.0 multi-worker: ${pass}/${pass + fail} passed`);
if (fail > 0) {
  console.error(`\n❌ ${fail} test(s) failed:`);
  for (const f of failures) console.error(`  - ${f.name}: ${f.error.message}`);
  process.exit(1);
}
console.log('✅ G12.0 multi-worker tests passed');