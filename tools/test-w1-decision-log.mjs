#!/usr/bin/env node
/**
 * Hermetic regression for tools/decision-log.mjs.
 * Creates throwaway Git repositories; no remote, network, or live services.
 * Run: node tools/test-w1-decision-log.mjs
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = path.join(ROOT, 'tools', 'decision-log.mjs');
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

function git(dir, args) {
  const result = spawnSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

function makeRepo() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'w1-decision-log-'));
  DIRS.push(dir);
  mkdirSync(path.join(dir, 'tools'), { recursive: true });
  copyFileSync(SOURCE, path.join(dir, 'tools', 'decision-log.mjs'));
  git(dir, ['init', '-q']);
  git(dir, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  git(dir, ['config', 'user.name', 'W1 Test']);
  git(dir, ['config', 'user.email', 'w1-test@example.com']);
  git(dir, ['config', 'commit.gpgsign', 'false']);
  git(dir, ['config', 'core.autocrlf', 'false']);
  writeFileSync(path.join(dir, 'README.md'), 'base\n', 'utf8');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'base']);
  return dir;
}

function runScript(dir, args) {
  const result = spawnSync(process.execPath, [path.join(dir, 'tools', 'decision-log.mjs'), ...args], {
    cwd: dir,
    encoding: 'utf8',
    windowsHide: true,
  });
  return { code: result.status ?? 1, stdout: result.stdout || '', stderr: result.stderr || '' };
}

function hash(text) {
  const bytes = Buffer.from(text, 'utf8');
  return { sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length };
}

try {
  test('writes head-keyed hashes for committed changes and does not commit them', () => {
    const dir = makeRepo();
    git(dir, ['switch', '-q', '-c', 'feat/decision-log-fixture']);
    const readme = 'base\nchanged\n';
    const nested = 'nested content\n';
    writeFileSync(path.join(dir, 'README.md'), readme, 'utf8');
    mkdirSync(path.join(dir, 'nested'), { recursive: true });
    writeFileSync(path.join(dir, 'nested', 'changed.txt'), nested, 'utf8');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'change two files']);

    const head = git(dir, ['rev-parse', 'HEAD']);
    const branch = git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
    const before = Date.now();
    const result = runScript(dir, ['--base', 'main']);
    const after = Date.now();
    assert.equal(result.code, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /decision-log written:/);
    assert.match(result.stdout, /files: 2/);

    const outPath = path.join(dir, '.decision-log', `${head.slice(0, 12)}.json`);
    assert.equal(existsSync(outPath), true, 'decision log must be keyed by HEAD');
    assert.equal(existsSync(path.join(dir, '.decision-log', 'abababababab.json')), false);
    const log = JSON.parse(readFileSync(outPath, 'utf8'));
    assert.equal(log.schema, 'decision-log/v1');
    assert.equal(log.base, 'main');
    assert.equal(log.head, head);
    assert.equal(log.branch, branch);
    const generatedAt = Date.parse(log.generated_at);
    assert.ok(generatedAt >= before && generatedAt <= after, 'generated_at must be current ISO time');
    assert.deepEqual(log.files, [
      { path: 'README.md', ...hash(readme) },
      { path: 'nested/changed.txt', ...hash(nested) },
    ]);

    assert.equal(git(dir, ['rev-parse', 'HEAD']), head, 'script must not create a commit');
    const status = git(dir, ['status', '--porcelain']);
    assert.equal(status, '?? .decision-log/', 'only the generated untracked artifact may remain dirty');
  });

  test('a branch with no committed changes emits no artifact', () => {
    const dir = makeRepo();
    git(dir, ['switch', '-q', '-c', 'feat/no-change']);
    const result = runScript(dir, ['--base', 'main']);
    assert.equal(result.code, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /no changed files vs main/);
    assert.equal(existsSync(path.join(dir, '.decision-log')), false);
    assert.equal(git(dir, ['status', '--porcelain']), '');
  });

  test('an unknown base fails without writing an artifact', () => {
    const dir = makeRepo();
    const result = runScript(dir, ['--base', 'no-such-base']);
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /Command failed|fatal: ambiguous argument|unknown revision/i);
    assert.equal(existsSync(path.join(dir, '.decision-log')), false);
  });
} finally {
  for (const dir of DIRS) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore cleanup errors */ }
  }
}

console.log('');
console.log(`w1-decision-log: ${passed}/${passed + failed} passed`);
if (failed > 0) {
  console.error(`❌ W1 decision-log tests failed (${failed}):`);
  for (const item of failures) console.error(`  - ${item.name}: ${item.error.message}`);
  process.exit(1);
}
console.log('✅ W1 decision-log tests passed');
