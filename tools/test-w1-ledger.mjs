#!/usr/bin/env node
/**
 * Hermetic regression for w1/reduce.mjs. No network, no live services.
 * Run: node tools/test-w1-ledger.mjs
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REDUCE = path.join(ROOT, 'w1', 'reduce.mjs');
const DIRS = [];
let passed = 0;
let failed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ✅ ${name}`);
  } catch (error) {
    failed += 1;
    failures.push({ name, error });
    console.log(`  ❌ ${name}: ${error.message}`);
  }
}

function makeLedger(lines) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'w1-ledger-'));
  DIRS.push(dir);
  const file = path.join(dir, 'ledger.jsonl');
  const text = lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n') + '\n';
  writeFileSync(file, text, 'utf8');
  return file;
}

function runReduce(args) {
  const result = spawnSync(process.execPath, [REDUCE, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    windowsHide: true,
  });
  return { code: result.status ?? 1, stdout: result.stdout || '', stderr: result.stderr || '' };
}

const records = [
  { id: 1, type: 'assertion', key: 'w1.status', value: 'OPEN', session: 's1', ts: '2026-12-21T22:00:00Z' },
  { id: 2, type: 'preference', key: 'language', value: 'ru', session: 's1', ts: '2026-12-21T22:01:00Z' },
  { id: 3, type: 'assertion', key: 'w1.applied', value: 2, session: 's1', ts: '2026-12-21T22:10:00Z' },
  { id: 4, type: 'retraction', ref_id: 3, reason: 'corrected', session: 's1', ts: '2026-12-21T22:20:00Z' },
  { id: 5, type: 'assertion', key: 'w1.applied', value: 3, session: 's1', ts: '2026-12-21T22:21:00Z' },
];

try {
  test('current projection keeps active entries and reports the retraction', () => {
    const file = makeLedger(records);
    const result = runReduce(['--file', file]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /current state: .* \(5 of 5 journal lines\)/);
    assert.match(result.stdout, /active assertions: 2; active preferences: 1; retracted: 1/);
    assert.match(result.stdout, /\[1\] w1\.status = OPEN/);
    assert.match(result.stdout, /\[5\] w1\.applied = 3/);
    assert.match(result.stdout, /\[3\] by \[4\]: corrected/);
    assert.doesNotMatch(result.stdout, /\[3\] w1\.applied = 2/);
  });

  test('--json and --at project historical state at the inclusive timestamp', () => {
    const file = makeLedger(records);
    const current = runReduce(['--file', file, '--json']);
    assert.equal(current.code, 0, current.stderr);
    const now = JSON.parse(current.stdout);
    assert.equal(now.records_considered, 5);
    assert.equal(now.records_total, 5);
    assert.deepEqual(now.active_assertions.map((r) => [r.id, r.key, r.value]), [
      [1, 'w1.status', 'OPEN'],
      [5, 'w1.applied', 3],
    ]);
    assert.deepEqual(now.active_preferences.map((r) => [r.id, r.key, r.value]), [[2, 'language', 'ru']]);
    assert.deepEqual(now.retracted.map((r) => [r.target_id, r.retracted_by, r.reason]), [[3, 4, 'corrected']]);

    const past = runReduce(['--file', file, '--json', '--at', '2026-12-21T22:15:00Z']);
    assert.equal(past.code, 0, past.stderr);
    const then = JSON.parse(past.stdout);
    assert.equal(then.at, '2026-12-21T22:15:00Z');
    assert.equal(then.records_considered, 3);
    assert.equal(then.records_total, 5);
    assert.deepEqual(then.active_assertions.map((r) => [r.id, r.key, r.value]), [
      [1, 'w1.status', 'OPEN'],
      [3, 'w1.applied', 2],
    ]);
    assert.deepEqual(then.retracted, []);

    const boundary = runReduce(['--file', file, '--json', '--at', '2026-12-21T22:20:00Z']);
    assert.equal(boundary.code, 0, boundary.stderr);
    const atBoundary = JSON.parse(boundary.stdout);
    assert.equal(atBoundary.records_considered, 4);
    assert.deepEqual(atBoundary.active_assertions.map((r) => r.id), [1]);
    assert.deepEqual(atBoundary.retracted.map((r) => r.target_id), [3]);
  });

  test('unresolved or later retraction targets fail closed', () => {
    const file = makeLedger([
      records[0],
      { id: 2, type: 'retraction', ref_id: 99, reason: 'bad ref', session: 's1', ts: '2026-12-21T22:02:00Z' },
    ]);
    const result = runReduce(['--file', file]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /unknown or later id 99/);
    assert.equal(result.stdout, '');
  });

  test('duplicate active keys and duplicate ids fail closed', () => {
    const duplicateKey = makeLedger([
      { id: 1, type: 'assertion', key: 'w1.status', value: 'OPEN', session: 's1', ts: '2026-12-21T22:00:00Z' },
      { id: 2, type: 'assertion', key: 'w1.status', value: 'CLOSED', session: 's1', ts: '2026-12-21T22:01:00Z' },
    ]);
    let result = runReduce(['--file', duplicateKey]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /duplicate active assertion key "w1\.status" \(ids 1 and 2\)/);

    const duplicateId = makeLedger([
      records[0],
      { ...records[1], id: 1 },
    ]);
    result = runReduce(['--file', duplicateId]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /duplicate journal id: 1/);
  });

  test('malformed JSON and invalid CLI arguments exit 1', () => {
    const badJson = makeLedger(['{"id":1,"type":"assertion"']);
    let result = runReduce(['--file', badJson]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /invalid JSON/);

    const file = makeLedger(records);
    result = runReduce(['--file', file, '--at', 'not-a-date']);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /invalid --at/);

    result = runReduce(['--file', file, '--unknown']);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /unknown argument/);
  });
} finally {
  for (const dir of DIRS) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore cleanup errors */ }
  }
}

console.log('');
console.log(`w1-ledger: ${passed}/${passed + failed} passed`);
if (failed > 0) {
  console.error(`❌ W1 ledger tests failed (${failed}):`);
  for (const item of failures) console.error(`  - ${item.name}: ${item.error.message}`);
  process.exit(1);
}
console.log('✅ W1 ledger tests passed');
