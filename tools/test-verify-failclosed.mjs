#!/usr/bin/env node
/**
 * Red mutations for tools/verify-runner.mjs.
 * Hermetic: only temporary fixture files, no network except one ephemeral loopback TCP listener.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RUNNER = fileURLToPath(new URL('./verify-runner.mjs', import.meta.url));
const TMP = mkdtempSync(path.join(os.tmpdir(), 'nexus-verify-failclosed-'));
const FIXTURES = path.join(TMP, 'tools', 'fixtures');
mkdirSync(FIXTURES, { recursive: true });

function fixture(name, body) {
  writeFileSync(path.join(FIXTURES, name), body, 'utf8');
  return `tools/fixtures/${name}`;
}

function step(id, extra = {}) {
  return {
    id,
    name: id,
    type: 'hermetic',
    ci_safe: true,
    required: true,
    kind: 'script',
    ...extra,
  };
}

function writeManifest(steps, prereqs = {}) {
  const manifestPath = path.join(TMP, 'tools', 'verify-manifest.json');
  writeFileSync(manifestPath, JSON.stringify({ version: 2, prereqs, steps }, null, 2), 'utf8');
}

function run(args = []) {
  const result = spawnSync(process.execPath, [RUNNER, '--root', TMP, ...args], {
    cwd: TMP,
    encoding: 'utf8',
    timeout: 30_000,
    env: { ...process.env, NODE_ENV: 'test' },
    windowsHide: true,
  });
  return {
    status: result.status,
    out: `${result.stdout || ''}${result.stderr || ''}`,
    error: result.error,
  };
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertStatus(result, expected, context = '') {
  assert(result.status === expected, `${context}expected exit ${expected}, got ${result.status}\n${result.out.slice(-1600)}`);
}

fixture('ok.mjs', "console.log('OK');\nconsole.log('1/1 passed');\n");
fixture('bad-count.mjs', "console.log('2/2 passed');\n");
fixture('fail.mjs', "console.log('1/1 passed');\nprocess.exit(1);\n");
fixture('zero.mjs', "console.log('0/0 passed');\n");
fixture('skipped.mjs', "console.log('10 passed, 1 skipped');\n");
fixture('silent.mjs', "// exits 0 without evidence\n");
fixture('forbid.mjs', "console.log('unsafe marker');\nconsole.log('1/1 passed');\n");
fixture('live-ok.mjs', "console.log('LIVE OK');\nconsole.log('1/1 passed');\n");
fixture('hang.mjs', "setTimeout(() => {}, 10000);\n");

const expected1 = { passed: 1, total: 1 };

const cases = [];

cases.push(['missing required script -> FAIL', async () => {
  writeManifest([step('missing', { script: 'tools/fixtures/nope.mjs', expected: expected1 })]);
  const r = run(['--hermetic']);
  assertStatus(r, 1, 'missing script: ');
  assert(/missing|not found/i.test(r.out), 'no missing-script reason');
  assert(!/ALL FACTORY GATES GREEN/.test(r.out), 'green banner on missing script');
}]);

cases.push(['preflight detects missing script', async () => {
  const r = run(['--preflight']);
  assertStatus(r, 1, 'preflight: ');
  assert(/MISSING/.test(r.out), 'no MISSING report');
}]);

cases.push(['expected count mismatch -> FAIL', async () => {
  writeManifest([step('count', { script: 'tools/fixtures/bad-count.mjs', expected: { passed: 3, total: 3 } })]);
  const r = run(['--hermetic']);
  assertStatus(r, 1, 'count mismatch: ');
  assert(/expected 3 passed, got 2/.test(r.out), 'missing count mismatch reason');
}]);

cases.push(['nonzero exit -> FAIL', async () => {
  writeManifest([step('nonzero', { script: 'tools/fixtures/fail.mjs', expected: expected1 })]);
  const r = run(['--hermetic']);
  assertStatus(r, 1, 'nonzero: ');
}]);

cases.push(['0/0 passed is not evidence', async () => {
  writeManifest([step('zero', { script: 'tools/fixtures/zero.mjs', expected: expected1 })]);
  const r = run(['--hermetic']);
  assertStatus(r, 1, 'zero: ');
  assert(/no passing tests|expected 1 passed, got 0/.test(r.out), 'zero counts were accepted');
}]);

cases.push(['skipped tests -> FAIL', async () => {
  writeManifest([step('skip', { script: 'tools/fixtures/skipped.mjs', expected: { passed: 10, total: 10 } })]);
  const r = run(['--hermetic']);
  assertStatus(r, 1, 'skip: ');
  assert(/skipped/i.test(r.out), 'no skipped-test reason');
}]);

cases.push(['empty output with successAll -> FAIL', async () => {
  writeManifest([step('silent', { script: 'tools/fixtures/silent.mjs', successAll: ['EVIDENCE_OK'] })]);
  const r = run(['--hermetic']);
  assertStatus(r, 1, 'silent: ');
  assert(/missing success evidence/.test(r.out), 'empty output was accepted');
}]);

cases.push(['manifest rule without expected/successAll -> exit 2', async () => {
  writeManifest([step('no-evidence', { script: 'tools/fixtures/ok.mjs' })]);
  const r = run(['--hermetic']);
  assertStatus(r, 2, 'no evidence rule: ');
  assert(/expected counts or successAll/.test(r.out), 'no explicit evidence-rule error');
}]);

cases.push(['FULL without live steps -> FAIL', async () => {
  writeManifest([step('hermetic-only', { script: 'tools/fixtures/ok.mjs', expected: expected1 })]);
  const r = run();
  assertStatus(r, 1, 'full without live: ');
  assert(/no live steps/.test(r.out), 'FULL did not explain missing live tiers');
}]);

cases.push(['HERMETIC banner is honest', async () => {
  writeManifest([
    step('hermetic-ok', { script: 'tools/fixtures/ok.mjs', expected: expected1 }),
    step('live-ok', { type: 'live', script: 'tools/fixtures/live-ok.mjs', requires: ['fake'], expected: expected1 }),
  ], { fake: { name: 'Fake', host: '127.0.0.1', port: 1 } });
  const r = run(['--hermetic']);
  assertStatus(r, 0, 'hermetic: ');
  assert(/HERMETIC GATES GREEN/.test(r.out), 'no hermetic banner');
  assert(/LIVE NOT RUN/.test(r.out), 'no LIVE NOT RUN note');
  assert(!/ALL FACTORY GATES GREEN/.test(r.out), 'hermetic claimed full acceptance');
}]);

cases.push(['--step never prints global green', async () => {
  const r = run(['--step=hermetic-ok']);
  assertStatus(r, 0, 'step: ');
  assert(/STEP hermetic-ok: PASS/.test(r.out), 'no STEP PASS line');
  assert(!/ALL FACTORY GATES GREEN|HERMETIC GATES GREEN/.test(r.out), 'STEP printed a global banner');
}]);

cases.push(['FULL with reachable live prerequisite -> green', async () => {
  const server = net.createServer((socket) => socket.end());
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  try {
    writeManifest([
      step('hermetic-ok', { script: 'tools/fixtures/ok.mjs', expected: expected1 }),
      step('live-ok', { type: 'live', script: 'tools/fixtures/live-ok.mjs', requires: ['fake'], expected: expected1 }),
    ], { fake: { name: 'Fake', host: '127.0.0.1', port } });
    const r = run();
    assertStatus(r, 0, 'full live success: ');
    assert(/ALL FACTORY GATES GREEN/.test(r.out), 'no full banner after live pass');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}]);

cases.push(['FULL with unreachable prerequisite -> FAIL', async () => {
  writeManifest([
    step('hermetic-ok', { script: 'tools/fixtures/ok.mjs', expected: expected1 }),
    step('live-ok', { type: 'live', script: 'tools/fixtures/live-ok.mjs', requires: ['fake'], expected: expected1 }),
  ], { fake: { name: 'Fake', host: '127.0.0.1', port: 1 } });
  const r = run();
  assertStatus(r, 1, 'full prereq down: ');
  assert(/prerequisites down/.test(r.out), 'no prerequisite-down failure');
}]);

cases.push(['timeout -> FAIL', async () => {
  writeManifest([step('hang', { script: 'tools/fixtures/hang.mjs', timeoutMs: 250, expected: expected1 })]);
  const r = run(['--hermetic']);
  assertStatus(r, 1, 'timeout: ');
  assert(/timed out/.test(r.out), 'no timeout reason');
}]);

cases.push(['forbid pattern -> FAIL', async () => {
  writeManifest([step('forbidden', { script: 'tools/fixtures/forbid.mjs', expected: expected1, forbid: ['unsafe marker'] })]);
  const r = run(['--hermetic']);
  assertStatus(r, 1, 'forbid: ');
  assert(/forbidden output/.test(r.out), 'forbid pattern was ignored');
}]);

let passed = 0;
let failed = 0;
console.log('verify-runner fail-closed mutations\n');
try {
  for (const [name, fn] of cases) {
    try {
      await fn();
      console.log(`  ✅ ${name}`);
      passed += 1;
    } catch (err) {
      console.log(`  ❌ ${name} — ${err.message}`);
      failed += 1;
    }
  }
  console.log(`\n${passed}/${cases.length} passed`);
  process.exitCode = failed === 0 ? 0 : 1;
} finally {
  rmSync(TMP, { recursive: true, force: true });
}
