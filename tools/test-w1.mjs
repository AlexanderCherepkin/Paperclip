#!/usr/bin/env node
/**
 * Hermetic smoke for W1 (Wow Loop MVP). No LM Studio, no Paperclip, no network
 * outside a loopback mock HTTP server. Run: node tools/test-w1.mjs
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, copyFileSync, readFileSync, writeFileSync, existsSync, readdirSync, rmSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WOW = path.join(ROOT, 'w1', 'wow.mjs');
const PROMPTS_SRC = path.join(ROOT, 'w1', 'prompts');
const HOMES = [];
let passed = 0;
let failed = 0;
const failures = [];

let state = { behavior: 'normal', candidateCount: 0, invalidRemaining: 0 };
let requests = [];

function isCritic(text) {
  return text.includes('"top3"');
}

function mockCandidate() {
  state.candidateCount += 1;
  const n = state.candidateCount;
  const duplicate = state.behavior === 'duplicates';
  return {
    title: duplicate ? 'Same title' : `Mock idea ${n}`,
    one_liner: duplicate ? 'Same one liner' : `A testable result number ${n}`,
    why_non_obvious: 'It inverts the usual direction and makes the cost visible.',
    first_step_30min: 'Create one small Node script and run three checks.',
    risk: 'The first check can miss a real constraint.',
  };
}

function mockCritic(text) {
  const ids = [...new Set([...text.matchAll(/"idx"\s*:\s*(\d+)/g)].map((m) => Number(m[1])))].sort((a, b) => a - b);
  const nTop = Math.min(3, ids.length);
  const top = ids.slice(0, nTop);
  const rejected = ids.slice(nTop);
  return {
    top3: top.map((idx, i) => ({
      candidate_idx: idx,
      rank: i + 1,
      reason: 'Mock reason for the top group.',
      first_step_refined: 'Create one file and run a check.',
      effort_min: 10 + i,
      dependencies: [],
    })),
    rejected: rejected.map((idx) => ({ candidate_idx: idx, reason: 'Mock reason for the rejected group.' })),
  };
}

function reset(behavior = 'normal') {
  requests = [];
  state = { behavior, candidateCount: 0, invalidRemaining: behavior === 'invalid-once' ? 1 : 0 };
}

const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (chunk) => { raw += chunk; });
  req.on('end', () => {
    if (req.method !== 'POST' || !req.url.endsWith('/v1/chat/completions')) {
      res.writeHead(404).end();
      return;
    }
    let body;
    try { body = JSON.parse(raw); } catch { res.writeHead(400).end(); return; }
    const text = (body.messages || []).map((m) => String(m.content || '')).join('\n');
    requests.push({ body, text, critic: isCritic(text) });

    if (state.behavior === 'timeout') return; // deliberately never respond
    if (state.behavior === 'http500') {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('mock failure');
      return;
    }
    if (state.behavior === 'invalid-always' || (state.behavior === 'invalid-once' && state.invalidRemaining > 0)) {
      if (state.invalidRemaining > 0) state.invalidRemaining -= 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'this is not json at all' } }] }));
      return;
    }
    if (state.behavior === 'bad-critic' && isCritic(text)) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ top3: [], rejected: [] }) } }],
      }));
      return;
    }
    const content = isCritic(text) ? JSON.stringify(mockCritic(text)) : JSON.stringify(mockCandidate());
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ message: { content } }],
      usage: { prompt_tokens: 12, completion_tokens: 8 },
    }));
  });
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const PORT = server.address().port;

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✅ ${name}`);
  } catch (error) {
    failed += 1;
    failures.push({ name, error });
    console.log(`  ❌ ${name}: ${error.message}`);
  }
}

function makeHome() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'w1-smoke-'));
  mkdirSync(path.join(dir, 'prompts'), { recursive: true });
  for (const file of readdirSync(PROMPTS_SRC)) {
    copyFileSync(path.join(PROMPTS_SRC, file), path.join(dir, 'prompts', file));
  }
  writeFileSync(
    path.join(dir, 'idea-log.json'),
    JSON.stringify({ schema: 'w1-idea-log/v1', created_at: '2026-12-21T00:00:00.000Z', entries: [] }, null, 2) + '\n'
  );
  HOMES.push(dir);
  return dir;
}

function readLog(home) {
  return JSON.parse(readFileSync(path.join(home, 'idea-log.json'), 'utf8'));
}

function readErrors(home) {
  const p = path.join(home, 'errors.log');
  return existsSync(p) ? readFileSync(p, 'utf8') : '';
}

function runCli(home, args, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    for (const key of ['LM_ENDPOINT', 'W1_LM_ENDPOINT', 'W1_LM_MODEL', 'W1_LM_TIMEOUT_MS', 'W1_DEBUG']) delete env[key];
    Object.assign(env, {
      W1_HOME: home,
      LM_STUDIO_URL: `http://127.0.0.1:${PORT}`,
      LM_MODEL: 'mock-model',
    }, extraEnv);
    const child = spawn(process.execPath, [WOW, ...args], {
      cwd: ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

async function getClosedPort() {
  return await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const port = probe.address().port;
      probe.close(() => resolve(port));
    });
  });
}

async function makeEntry(home, args = ['--idea', 'Test idea', '--tags', 'dev-tools']) {
  reset('normal');
  const result = await runCli(home, ['gen', ...args]);
  assert.equal(result.code, 0, result.stderr || result.stdout);
  const log = readLog(home);
  return log.entries[log.entries.length - 1];
}

try {
  await test('help, empty-log commands and pure usage errors do not call the model', async () => {
    const home = makeHome();
    reset('normal');

    let result = await runCli(home, ['--help']);
    assert.equal(result.code, 0);
    assert.match(result.stdout, /Commands:/);
    assert.match(result.stdout, /Exit codes:/);

    result = await runCli(home, ['stats']);
    assert.equal(result.code, 0);
    assert.match(result.stdout, /entries:\s+0/);
    assert.match(result.stdout, /candidates:\s+0/);
    assert.match(result.stdout, /by mode:\s*\n\s+\(none\)/);
    assert.match(result.stdout, /streak \(max\):\s+0/);

    result = await runCli(home, ['list']);
    assert.equal(result.code, 0);
    assert.match(result.stdout, /\(no entries\)/);

    result = await runCli(home, ['gen']);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /gen: --idea "\.\.\." is required/);

    result = await runCli(home, ['gen', '--idea', 'test', '--modes', 'foo']);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /unknown mode "foo"/);

    result = await runCli(home, ['gen', '--idea', 'test', '--modes', 'all,inversion']);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /cannot be combined/);

    result = await runCli(home, ['eval', 'w1-xxx', '--candidate', '1', '--score', '5', '--why', 'x']);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /eval: entry w1-xxx not found/);

    result = await runCli(home, ['eval', 'w1-xxx', '--score', '5', '--why', 'x']);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /--candidate N required/);

    result = await runCli(home, ['choose']);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /choose: <entry-id> required/);

    result = await runCli(home, ['choose', 'w1-xxx', '--candidate', '1']);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /choose: entry w1-xxx not found/);

    result = await runCli(home, ['applied', 'w1-xxx', '--note', 'x']);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /applied: entry w1-xxx not found/);

    result = await runCli(home, ['applied', 'w1-xxx']);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /applied: --note/);

    result = await runCli(home, ['foo']);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /unknown command: foo/);

    result = await runCli(home, ['code-assist', '--task', 'test']);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /not implemented in W1/);

    assert.equal(requests.length, 0);
    assert.equal(readLog(home).entries.length, 0);
    assert.equal(existsSync(path.join(home, 'errors.log')), false);
  });

  await test('gen: five modes, critic, valid entry and correct LLM parameters', async () => {
    const home = makeHome();
    reset('normal');
    const result = await runCli(home, ['gen', '--idea', 'Fast JSON checks in Node.js', '--tags', 'dev-tools,node']);
    assert.equal(result.code, 0, result.stderr || result.stdout);
    assert.equal(requests.length, 6);
    assert.equal(requests.filter((r) => r.critic).length, 1);

    const log = readLog(home);
    assert.equal(log.schema, 'w1-idea-log/v1');
    assert.equal(log.entries.length, 1);
    const entry = log.entries[0];
    assert.match(entry.id, /^w1-\d{8}-0001$/);
    assert.equal(entry.idea, 'Fast JSON checks in Node.js');
    assert.deepEqual(entry.tags, ['dev-tools', 'node']);
    assert.deepEqual(entry.candidates.map((c) => c.mode), [
      'inversion', 'analogy', 'constraints', 'future-back', 'strange-combination',
    ]);
    assert.deepEqual(entry.candidates.map((c) => c.idx), [1, 2, 3, 4, 5]);
    for (const candidate of entry.candidates) {
      for (const field of ['title', 'one_liner', 'why_non_obvious', 'first_step_30min', 'risk']) {
        assert.equal(typeof candidate[field], 'string');
        assert.ok(candidate[field].length > 0);
      }
    }
    assert.equal(entry.critic.top3.length, 3);
    assert.equal(entry.critic.rejected.length, 2);
    assert.deepEqual(entry.critic.top3.map((t) => t.rank), [1, 2, 3]);
    assert.deepEqual(
      [...entry.critic.top3.map((t) => t.candidate_idx), ...entry.critic.rejected.map((t) => t.candidate_idx)].sort((a, b) => a - b),
      [1, 2, 3, 4, 5]
    );
    assert.deepEqual(entry.user_eval, {
      scores: [], chosen: null, wow: null, applied: false, applied_at: null, applied_note: null,
    });
    assert.equal(entry.meta.model, 'mock-model');
    assert.equal(typeof entry.meta.latency_ms, 'number');
    assert.equal(typeof entry.meta.critic_latency_ms, 'number');
    assert.ok(entry.meta.tokens_in > 0);
    assert.ok(entry.meta.tokens_out > 0);

    for (const request of requests) {
      assert.equal(request.body.model, 'mock-model');
      assert.equal(request.body.stream, false);
      assert.equal(request.body.max_tokens, request.critic ? 1200 : 600);
      if (!request.critic) assert.match(request.text, /Fast JSON checks in Node\.js/);
      assert.ok(!request.text.includes('{{IDEA}}'));
      assert.ok(!request.text.includes('{{CONTEXT}}'));
      assert.ok(!request.text.includes('{{CANDIDATES}}'));
      assert.ok(!request.text.includes('{{NCAND}}'));
    }
    assert.equal(requests[0].body.temperature, 0.8);
    assert.equal(requests[5].body.temperature, 0.3);
    assert.match(result.stdout, /Top-3:/);
    assert.match(result.stdout, /entry saved:/);
  });

  await test('eval, applied, stats and list complete the loop', async () => {
    const home = makeHome();
    const entry = await makeEntry(home);
    const id = entry.id;

    let result = await runCli(home, ['eval', id, '--candidate', '2', '--score', '5', '--why', 'неожиданно, шаг 30 мин, хочу попробовать', '--wow']);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`eval ${id}: candidate 2 = 5 WOW, chosen=2`));

    result = await runCli(home, ['eval', id, '--candidate', '4', '--score', '2', '--why', 'слишком общее']);
    assert.equal(result.code, 0, result.stderr);
    let log = readLog(home);
    let userEval = log.entries[0].user_eval;
    assert.equal(userEval.scores.length, 2);
    assert.equal(userEval.chosen, 2);
    assert.equal(userEval.wow, true);

    result = await runCli(home, ['eval', id, '--candidate', '4', '--score', '1', '--why', 'повторно']);
    assert.equal(result.code, 0, result.stderr);
    log = readLog(home);
    userEval = log.entries[0].user_eval;
    assert.equal(userEval.scores.length, 2);
    assert.equal(userEval.scores.find((s) => s.candidate_idx === 4).score_1_5, 1);
    assert.equal(userEval.chosen, 2);

    result = await runCli(home, ['eval', id, '--candidate', '1', '--score', '4']);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /--why/);

    result = await runCli(home, ['applied', id, '--note', 'сделал шаг: создал test-json.mjs']);
    assert.equal(result.code, 0, result.stderr);
    log = readLog(home);
    userEval = log.entries[0].user_eval;
    assert.equal(userEval.applied, true);
    assert.equal(userEval.chosen, 2);
    assert.equal(userEval.applied_note, 'сделал шаг: создал test-json.mjs');
    assert.ok(!Number.isNaN(Date.parse(userEval.applied_at)));

    result = await runCli(home, ['stats', '--since', '7d']);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /entries:\s+1/);
    assert.match(result.stdout, /candidates:\s+5/);
    assert.match(result.stdout, /scores:\s+2/);
    assert.match(result.stdout, /high \(>=4\):\s+1/);
    assert.match(result.stdout, /wow:\s+1 \(100\.0%\)/);
    assert.match(result.stdout, /applied:\s+1 \(100\.0%\)/);
    assert.match(result.stdout, /streak \(max\):\s+1/);
    assert.match(result.stdout, /inversion: 1/);

    result = await runCli(home, ['list', '--since', '7d', '--applied', '--wow']);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, new RegExp(id));
    assert.match(result.stdout, /\|\s+Y\s+\|\s+Y\s+\|/);

    result = await runCli(home, ['list', '--since', '7d']);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, new RegExp(id));

    result = await runCli(home, ['stats', '--since', 'nonsense']);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /bad --since/);

    assert.equal(userEval.applied, true);
  });

  await test('choose records selection without scores; eval --no-wow sets explicit false', async () => {
    const home = makeHome();
    const entry = await makeEntry(home);
    const id = entry.id;

    let result = await runCli(home, ['choose', id, '--candidate', '3']);
    assert.equal(result.code, 0, result.stderr || result.stdout);
    assert.match(result.stdout, new RegExp(`choose ${id}: chosen=3 \\(scores untouched: 0\\)`));
    let log = readLog(home);
    let userEval = log.entries[0].user_eval;
    assert.deepEqual(userEval, {
      scores: [],
      chosen: 3,
      wow: null,
      applied: false,
      applied_at: null,
      applied_note: null,
    });
    assert.deepEqual(log.entries[0].candidates, entry.candidates);
    assert.deepEqual(log.entries[0].critic, entry.critic);

    result = await runCli(home, [
      'eval', id, '--candidate', '2', '--score', '5', '--why', 'explicitly not wow', '--no-wow',
    ]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /candidate 2 = 5 NO-WOW, chosen=3/);
    log = readLog(home);
    userEval = log.entries[0].user_eval;
    assert.equal(userEval.chosen, 3, 'eval must not overwrite an explicit choose');
    assert.equal(userEval.wow, false);
    assert.deepEqual(userEval.scores, [
      { candidate_idx: 2, score_1_5: 5, why: 'explicitly not wow' },
    ]);

    result = await runCli(home, ['eval', id, '--candidate', '2', '--score', '5', '--why', 'wow', '--wow']);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(readLog(home).entries[0].user_eval.wow, true);

    result = await runCli(home, ['eval', id, '--candidate', '2', '--score', '5', '--why', 'not wow now', '--no-wow']);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(readLog(home).entries[0].user_eval.wow, false);

    const beforeInvalid = readFileSync(path.join(home, 'idea-log.json'), 'utf8');
    result = await runCli(home, [
      'eval', id, '--candidate', '2', '--score', '5', '--why', 'ambiguous', '--wow', '--no-wow',
    ]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /--wow and --no-wow are mutually exclusive/);
    assert.equal(readFileSync(path.join(home, 'idea-log.json'), 'utf8'), beforeInvalid);
    assert.equal(readErrors(home), '', 'usage errors must not write errors.log');

    result = await runCli(home, ['choose', id, '--candidate', '9']);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /choose: candidate 9 not in entry/);
    assert.equal(readFileSync(path.join(home, 'idea-log.json'), 'utf8'), beforeInvalid);

    result = await runCli(home, ['choose', id, '--candidate', '5', '--score', '5']);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /choose: unknown option --score/);
    assert.equal(readFileSync(path.join(home, 'idea-log.json'), 'utf8'), beforeInvalid);

    result = await runCli(home, ['choose', id, '--candidate', '5']);
    assert.equal(result.code, 0, result.stderr);
    log = readLog(home);
    userEval = log.entries[0].user_eval;
    assert.equal(userEval.chosen, 5);
    assert.equal(userEval.scores.length, 1);
    assert.equal(userEval.wow, false);
  });

  await test('tag plus recent context is injected and append-only is preserved', async () => {
    const home = makeHome();
    const first = await makeEntry(home, ['--idea', 'First idea', '--tags', 'dev-tools']);
    let result = await runCli(home, ['eval', first.id, '--candidate', '4', '--score', '2', '--why', 'слишком общее']);
    assert.equal(result.code, 0, result.stderr);
    const snapshot = structuredClone(readLog(home).entries[0]);

    reset('normal');
    result = await runCli(home, ['gen', '--idea', 'Second idea', '--tags', 'dev-tools']);
    assert.equal(result.code, 0, result.stderr);
    const firstPrompt = requests[0].text;
    assert.ok(firstPrompt.includes(first.id), 'first prompt must include prior entry id');
    assert.ok(firstPrompt.includes('слишком общее'), 'first prompt must include prior why');
    assert.ok(firstPrompt.includes('scores=[4:2]'), 'first prompt must include prior score');
    const log = readLog(home);
    assert.equal(log.entries.length, 2);
    assert.deepEqual(log.entries[0], snapshot, 'first entry must not be rewritten');
    assert.match(log.entries[1].id, /^w1-\d{8}-0002$/);
  });

  await test('subset modes adapt critic counts', async () => {
    const home = makeHome();
    reset('normal');
    const result = await runCli(home, ['gen', '--idea', 'Subset idea', '--modes', 'inversion,analogy']);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(requests.length, 3);
    const entry = readLog(home).entries[0];
    assert.deepEqual(entry.candidates.map((c) => c.mode), ['inversion', 'analogy']);
    assert.equal(entry.critic.top3.length, 2);
    assert.equal(entry.critic.rejected.length, 0);
    assert.deepEqual(entry.critic.top3.map((t) => t.rank), [1, 2]);
  });

  await test('duplicate candidate titles produce a warning', async () => {
    const home = makeHome();
    reset('duplicates');
    const result = await runCli(home, ['gen', '--idea', 'Duplicate test', '--modes', 'inversion,analogy']);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /duplicate candidates: candidates #1 and #2 share title\+one_liner/);
    assert.equal(readLog(home).entries[0].candidates.length, 2);
  });

  await test('parse error retries once and then succeeds', async () => {
    const home = makeHome();
    reset('invalid-once');
    const result = await runCli(home, ['gen', '--idea', 'Retry idea', '--modes', 'inversion']);
    assert.equal(result.code, 0, result.stderr || result.stdout);
    assert.equal(requests.length, 3);
    assert.equal(readLog(home).entries.length, 1);
    assert.equal(readLog(home).entries[0].candidates.length, 1);
    assert.equal(readErrors(home), '');
  });

  await test('persistent parse error exits 2, writes PARSE_FAIL and creates no entry', async () => {
    const home = makeHome();
    reset('invalid-always');
    const result = await runCli(home, ['gen', '--idea', 'Broken idea', '--modes', 'inversion']);
    assert.equal(result.code, 2);
    assert.equal(requests.length, 2);
    assert.match(result.stderr, /gen failed at mode=inversion/);
    assert.equal(readLog(home).entries.length, 0);
    assert.match(readErrors(home), /PARSE_FAIL/);
    assert.match(readErrors(home), /"mode":"inversion"/);
  });

  await test('invalid critic exits 2 with VALIDATION_FAIL', async () => {
    const home = makeHome();
    reset('bad-critic');
    const result = await runCli(home, ['gen', '--idea', 'Bad critic', '--modes', 'inversion']);
    assert.equal(result.code, 2);
    assert.equal(requests.length, 3);
    assert.match(result.stderr, /critic failed: \[VALIDATION_FAIL\]/);
    assert.equal(readLog(home).entries.length, 0);
    assert.match(readErrors(home), /VALIDATION_FAIL/);
    assert.match(readErrors(home), /"stage":"critic"/);
  });

  await test('LM offline exits 3 and writes LM_OFFLINE', async () => {
    const home = makeHome();
    reset('normal');
    const closedPort = await getClosedPort();
    const result = await runCli(home, ['gen', '--idea', 'Offline idea', '--modes', 'inversion'], {
      LM_STUDIO_URL: `http://127.0.0.1:${closedPort}`,
    });
    assert.equal(result.code, 3);
    assert.equal(requests.length, 0);
    assert.match(result.stderr, /\[LM_OFFLINE\]/);
    assert.match(readErrors(home), /LM_OFFLINE/);
    assert.equal(readLog(home).entries.length, 0);
  });

  await test('HTTP error exits 3 with LLM_HTTP_500', async () => {
    const home = makeHome();
    reset('http500');
    const result = await runCli(home, ['gen', '--idea', 'HTTP error idea', '--modes', 'inversion']);
    assert.equal(result.code, 3);
    assert.equal(requests.length, 1);
    assert.match(readErrors(home), /LLM_HTTP_500/);
    assert.equal(readLog(home).entries.length, 0);
  });

  await test('timeout exits 3 with LLM_TIMEOUT', async () => {
    const home = makeHome();
    reset('timeout');
    const result = await runCli(home, ['gen', '--idea', 'Timeout idea', '--modes', 'inversion'], {
      W1_LM_TIMEOUT_MS: '200',
    });
    assert.equal(result.code, 3);
    assert.match(result.stderr, /\[LLM_TIMEOUT\]/);
    assert.match(readErrors(home), /LLM_TIMEOUT/);
    assert.equal(readLog(home).entries.length, 0);
  });
} finally {
  for (const home of HOMES) {
    try { rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  try { server.closeAllConnections(); } catch { /* ignore */ }
  await new Promise((resolve) => server.close(resolve));
}

console.log('');
console.log(`W1 smoke: ${passed}/${passed + failed} passed`);
if (failed > 0) {
  console.error(`\n❌ W1 smoke failed (${failed} test(s)):`);
  for (const item of failures) console.error(`  - ${item.name}: ${item.error.message}`);
  process.exit(1);
}
console.log('✅ W1 smoke passed');
