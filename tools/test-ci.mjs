#!/usr/bin/env node
// tools/test-ci.mjs — Smoke-контур для GitHub Actions (без GPU / LM Studio / Paperclip)
// Запускает только unit-тесты, которые работают в изоляции (mock-среда).
// Exit code: 0 = все тесты прошли, 1 = есть падения.

import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

// Unit-тесты, безопасные для CI (без внешних зависимостей)
const CI_SUITES = [
  { name: 'sanitize',   file: 'tools/test-sanitize.mjs',   expected: 10 },
  { name: 'watchdog',   file: 'tools/test-watchdog.mjs',   expected: 10 },
  { name: 'delegate',   file: 'tools/test-delegate.mjs',   expected: 16 },
  { name: 'autoclose',  file: 'tools/test-autoclose.mjs',  expected: 16 },
  { name: 'files',      file: 'tools/test-files.mjs',       expected: 9 },
  { name: 'gpu-lock',   file: 'tools/test-gpu-lock.mjs',    expected: 7 },
  { name: 'gpu-lock-ownership', file: 'tools/test-gpu-lock-ownership.mjs' },
  { name: 'gpu-lock-takeover', file: 'tools/test-gpu-lock-takeover-race.mjs' },
  { name: 'g12-multi-worker', file: 'tools/test-g12-multi-worker.mjs', expected: 6 },
  { name: 'roles',      file: 'tools/test-roles.mjs',      expected: 8 },
  { name: 'llm',        file: 'tools/test-llm.mjs',        expected: 8 },
  { name: 'validate',   file: 'tools/test-validate.mjs',   expected: 10 },
  { name: 'git',        file: 'tools/test-git.mjs',        expected: 9 },
  { name: 'git-marker', file: 'tools/test-git-marker.mjs' },
  { name: 'workspace-guard', file: 'tools/test-workspace-guard.mjs' },
  { name: 'workspace-junction', file: 'tools/test-workspace-junction-guard.mjs' },
  { name: 'r9-repair',  file: 'tools/test-r9-narration-guard.mjs' },
  { name: 'run-binding', file: 'tools/test-run-binding.mjs' },
  { name: 'auditor-fallback', file: 'tools/test-auditor-fallback.mjs' },
  { name: 'failure-rollback', file: 'tools/test-failure-rollback.mjs' },
  { name: 'verify-failclosed', file: 'tools/test-verify-failclosed.mjs', expected: 15 },
  { name: 'w1-smoke', file: 'tools/test-w1.mjs', expected: 13 },
  { name: 'w1-decision-log', file: 'tools/test-w1-decision-log.mjs', expected: 3 },
  { name: 'w1-ledger', file: 'tools/test-w1-ledger.mjs', expected: 5 },
];

function runSuite(suite) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn(process.execPath, [path.join(ROOT, suite.file)], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, NODE_ENV: 'test', CI: '1' }
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });

    child.on('close', (code) => {
      const elapsed = Date.now() - t0;
      resolve({
        name: suite.name,
        expected: suite.expected,
        exitCode: code ?? 1,
        elapsed,
        stdout,
        stderr,
        passed: code === 0
      });
    });

    child.on('error', (err) => {
      resolve({
        name: suite.name,
        expected: suite.expected,
        exitCode: 1,
        elapsed: Date.now() - t0,
        stdout: '',
        stderr: err.message,
        passed: false
      });
    });
  });
}

async function main() {
  const tStart = Date.now();
  console.log('════════════════════════════════════════════════════');
  console.log('  NEXUS WORKS — CI SMOKE SUITE (no GPU / no LM)');
  console.log('════════════════════════════════════════════════════');
  console.log(`Suites to run: ${CI_SUITES.map(s => s.name).join(', ')}`);
  console.log('');

  const results = [];
  for (const suite of CI_SUITES) {
    process.stdout.write(`▶ Running ${suite.name}... `);
    const result = await runSuite(suite);
    results.push(result);
    console.log(result.passed ? `✅ ${result.elapsed}ms` : `❌ exit ${result.exitCode}`);

    if (!result.passed) {
      console.log('');
      console.log(`─── STDOUT (${suite.name}) ───`);
      console.log(result.stdout);
      if (result.stderr) {
        console.log(`─── STDERR (${suite.name}) ───`);
        console.log(result.stderr);
      }
    }
  }

  const totalElapsed = Date.now() - tStart;
  const passed = results.filter(r => r.passed).length;
  const failed = results.filter(r => !r.passed).length;

  console.log('');
  console.log('════════════════════════════════════════════════════');
  console.log(`  CI RESULT: ${passed}/${results.length} suites passed (${totalElapsed}ms)`);
  console.log('════════════════════════════════════════════════════');
  for (const r of results) {
    console.log(`  ${r.passed ? '✅' : '❌'} ${r.name.padEnd(20)} — ${r.expected ? `${r.expected} tests expected, ` : ''}${r.elapsed}ms`);
  }
  console.log('════════════════════════════════════════════════════');

  if (failed > 0) {
    console.error(`\n❌ CI SMOKE FAILED: ${failed} suite(s) did not pass.`);
    process.exit(1);
  }

  console.log('\n✅ CI SMOKE PASSED — ready for merge');
  process.exit(0);
}

main().catch((err) => {
  console.error('❌ Fatal error in test-ci.mjs:', err);
  process.exit(1);
});
