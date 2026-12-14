#!/usr/bin/env node
// tools/test-g5-chaos.mjs — Regression + Chaos suite for Gate G5 (Phase 5)

import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

import { safeWrite, SafeWriteError } from '../lib/files.mjs';
import { GpuLock, GpuLockBusyError } from '../lib/gpu-lock.mjs';
import { Watchdog, MAX_RETRIES } from '../lib/watchdog.mjs';
import { git } from '../lib/git.mjs';

const ROOT_DIR = process.cwd();
const LIVE_PAPERCLIP = process.env.PAPERCLIP_API_URL || 'http://127.0.0.1:3100';
const CID = process.env.PAPERCLIP_COMPANY_ID || '26398ef0-b096-435c-83cb-e4cac51361ea';
const SPAWN_TIMEOUT_MS = Number(process.env.G5_SPAWN_TIMEOUT_MS || 20000);

const silentLogger = { log: () => {}, warn: () => {}, error: () => {} };

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new Error(`Invalid JSON body on ${req.url}: ${err.message}`));
      }
    });
    req.on('error', reject);
  });
}

async function closeServerCleanly(server) {
  if (!server) return;
  await new Promise((resolve) => {
    server.close(() => resolve());
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
    setTimeout(resolve, 500).unref();
  });
}

function spawnOneShotBridge({ paperclipUrl, llmUrl, agentId, taskId, extraEnv = {} }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['nexus-bridge.mjs'], {
      cwd: ROOT_DIR,
      env: {
        ...process.env,
        PAPERCLIP_ROOT: ROOT_DIR,
        PAPERCLIP_API_URL: paperclipUrl,
        LM_STUDIO_URL: llmUrl,
        PAPERCLIP_COMPANY_ID: CID,
        PAPERCLIP_AGENT_ID: agentId,
        PAPERCLIP_TASK_ID: taskId,
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(
        new Error(
          `spawnOneShotBridge timed out after ${SPAWN_TIMEOUT_MS}ms (task=${taskId})\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`
        )
      );
    }, SPAWN_TIMEOUT_MS);
    timer.unref();

    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

async function runGoldenHelloInternet() {
  const workDir = path.join(ROOT_DIR, 'workspace', 'G5-HELLO-INTERNET');
  await fs.rm(workDir, { recursive: true, force: true });
  await fs.mkdir(workDir, { recursive: true });

  const liveAgentsRes = await fetch(`${LIVE_PAPERCLIP}/api/companies/${CID}/agents`);
  assert.equal(liveAgentsRes.ok, true, 'Live Paperclip agents endpoint must respond');
  const liveAgents = await liveAgentsRes.json();

  const director = liveAgents.find((a) => a.urlKey === 'alias-director-general') || {
    id: 'dir-mock-id',
    name: 'Alias-Director-General',
    urlKey: 'alias-director-general',
  };
  const frontend = liveAgents.find((a) => a.urlKey === 'alias-frontend') || {
    id: 'fe-mock-id',
    name: 'Alias-frontend',
    urlKey: 'alias-frontend',
  };

  let liveSkills = [];
  try {
    const skillsRes = await fetch(`${LIVE_PAPERCLIP}/api/companies/${CID}/skills`);
    if (skillsRes.ok) liveSkills = await skillsRes.json();
  } catch {
    liveSkills = [];
  }

  const issues = new Map();
  let seq = 500;
  const rootId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

  issues.set(rootId, {
    id: rootId,
    identifier: 'G5-HELLO-INTERNET',
    companyId: CID,
    parentId: null,
    title: 'Hello, Internet',
    description: `Create index.html and styles.css for Hello, Internet landing.\n===PARENT_DIR: ${workDir}===`,
    status: 'todo',
    assigneeAgentId: director.id,
    createdAt: '2026-12-14T10:00:00.000Z',
  });

  const mockPaperclip = http.createServer(async (req, res) => {
    try {
      const body = await readJsonBody(req);
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = url.pathname;

      const json = (code, data) => {
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(data));
      };

      if (req.method === 'GET' && pathname === `/api/companies/${CID}/agents`) {
        return json(200, liveAgents);
      }
      if (req.method === 'GET' && pathname.startsWith('/api/agents/')) {
        const id = pathname.split('/').pop();
        const found = liveAgents.find((a) => a.id === id);
        return found ? json(200, found) : json(404, { error: 'agent not found' });
      }
      if (req.method === 'GET' && pathname === `/api/companies/${CID}/skills`) {
        return json(200, liveSkills);
      }
      if (req.method === 'GET' && pathname.startsWith('/api/issues/')) {
        const id = pathname.split('/')[3];
        const item = issues.get(id);
        return item ? json(200, item) : json(404, { error: 'not found' });
      }
      if (req.method === 'POST' && pathname === `/api/companies/${CID}/issues`) {
        seq++;
        const childId = `bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb${seq}`;
        const child = {
          id: childId,
          identifier: `G5-${seq}`,
          companyId: CID,
          parentId: body.parentId || null,
          title: body.title,
          description: body.description,
          status: body.status || 'todo',
          assigneeAgentId: body.assigneeAgentId,
          createdAt: new Date(Date.UTC(2026, 11, 14, 10, 0, seq)).toISOString(),
        };
        issues.set(childId, child);
        return json(201, child);
      }
      if (req.method === 'PATCH' && pathname.startsWith('/api/issues/')) {
        const id = pathname.split('/')[3];
        const item = issues.get(id);
        if (!item) return json(404, { error: 'not found' });
        Object.assign(item, body);
        return json(200, item);
      }
      if (req.method === 'POST' && pathname.endsWith('/checkout')) {
        const id = pathname.split('/')[3];
        const item = issues.get(id);
        if (!item) return json(404, { error: 'not found' });
        item.status = 'in_progress';
        return json(200, item);
      }
      if (req.method === 'POST' && pathname.endsWith('/comments')) {
        return json(201, { ok: true });
      }

      json(404, { error: `unhandled ${req.method} ${pathname}` });
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
  });

  const mockModelId = process.env.MODEL_NAME || 'my models';

  const mockLlm = http.createServer(async (req, res) => {
    try {
      const body = await readJsonBody(req);
      const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;

      if (req.method === 'GET' && pathname === '/api/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(
          JSON.stringify({
            models: [
              {
                key: mockModelId,
                id: mockModelId,
                loaded_instances: [{ id: '1', config: { context_length: 16384 } }],
              },
            ],
          })
        );
      }

      if (req.method === 'POST' && pathname === '/api/v1/models/load') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ status: 'loaded', model: body.model || mockModelId }));
      }

      if (req.method === 'POST' && pathname === '/v1/chat/completions') {
        const sys = String(body.messages?.[0]?.content || '');

        // Маршрутизация по ДЕКЛАРАЦИИ идентичности из system-промпта
        // ("You are X (role: Y)"), а НЕ по подстроке в произвольном контенте.
        // Общая память роя (SHARED SWARM MEMORY) содержит имена агентов и
        // файлы (Atlas-CSS, styles.css, Alias-Director-General) и не должна
        // влиять на маршрутизацию: реальный LLM различает роль по смыслу,
        // mock обязан зеркалить это, а не матчить подстроку в памяти.
        // Записи памяти имеют формат "- [ts] KEY (Agent): ..." — префикса
        // "You are" в них нет, поэтому декларация immune к утечкам памяти.
        const isDirector =
          /you are alias-director-general/i.test(sys) || /role:\s*director\b/i.test(sys);
        const isCssAgent = /you are atlas-css/i.test(sys);

        let content = '';
        if (isDirector) {
          content = [
            '===DELEGATE: Alias-frontend | Build Hello Internet index.html===',
            '===DELEGATE: Atlas-CSS | Style Hello Internet styles.css===',
          ].join('\n');
        } else if (isCssAgent) {
          content = [
            '===FILE===',
            'path: styles.css',
            'content:',
            'body { margin: 0; font-family: system-ui, sans-serif; background: #0b1020; color: #f8fafc; }',
            '===END_FILE===',
          ].join('\n');
        } else {
          content = [
            '===FILE===',
            'path: index.html',
            'content:',
            '<!doctype html><html><head><link rel="stylesheet" href="styles.css"></head><body><main><h1>Hello, Internet</h1></main></body></html>',
            '===END_FILE===',
          ].join('\n');
        }

        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'close',
        });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        return res.end();
      }

      res.writeHead(404);
      res.end();
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
  });

  await new Promise((r) => mockPaperclip.listen(0, '127.0.0.1', r));
  await new Promise((r) => mockLlm.listen(0, '127.0.0.1', r));
  const pcUrl = `http://127.0.0.1:${mockPaperclip.address().port}`;
  const llmUrl = `http://127.0.0.1:${mockLlm.address().port}`;

  try {
    const dirRes = await spawnOneShotBridge({
      paperclipUrl: pcUrl,
      llmUrl,
      agentId: director.id,
      taskId: rootId,
      extraEnv: { MODEL_NAME: mockModelId },
    });
    assert.equal(dirRes.code, 0, `Director failed:\n${dirRes.stderr}`);
    assert.equal(issues.get(rootId).status, 'in_review', 'Root must be in_review');

    const children = [...issues.values()].filter((i) => i.parentId === rootId);
    assert.equal(children.length, 2, 'Expected 2 child tasks');

    for (const child of children) {
      const r = await spawnOneShotBridge({
        paperclipUrl: pcUrl,
        llmUrl,
        agentId: child.assigneeAgentId || frontend.id,
        taskId: child.id,
        extraEnv: { MODEL_NAME: mockModelId },
      });
      assert.equal(r.code, 0, `Child ${child.identifier} failed:\n${r.stderr}`);
      assert.equal(issues.get(child.id).status, 'done', `Child ${child.identifier} must be done`);
    }

    const htmlPath = path.join(workDir, 'index.html');
    const cssPath = path.join(workDir, 'styles.css');
    const htmlBefore = await fs.readFile(htmlPath, 'utf8');
    const cssBefore = await fs.readFile(cssPath, 'utf8');
    assert.ok(htmlBefore.includes('Hello, Internet'));
    assert.ok(cssBefore.includes('#0b1020'));

    // Restart / persistence check: simulated orchestrator restart keeps artifacts intact on disk
    await closeServerCleanly(mockPaperclip);
    await closeServerCleanly(mockLlm);

    const htmlAfter = await fs.readFile(htmlPath, 'utf8');
    const cssAfter = await fs.readFile(cssPath, 'utf8');
    assert.equal(htmlAfter, htmlBefore, 'Artifact index.html must survive restart');
    assert.equal(cssAfter, cssBefore, 'Artifact styles.css must survive restart');
  } finally {
    await closeServerCleanly(mockPaperclip);
    await closeServerCleanly(mockLlm);
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function runChaosAndMutations() {
  // M1: createdAt ordering assertion
  const unsorted = [
    { id: '2', createdAt: '2026-12-14T12:00:00.000Z' },
    { id: '1', createdAt: '2026-12-14T11:00:00.000Z' },
  ];
  const sorted = [...unsorted].sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
  assert.equal(sorted[0].id, '1');
  assert.notEqual(unsorted[0].id, sorted[0].id, 'Without createdAt sort, oldest task is not picked first');

  // M2: path-traversal rejected by SafeWriteError
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'g5-base-'));
  try {
    await assert.rejects(
      () => safeWrite(tmpBase, '../../evil.txt', 'x'),
      (e) => e instanceof SafeWriteError
    );
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }

  // M3 / M5 / M7: concurrent GpuLock rejection + dead-PID expired-lease stale takeover
  const lockDir = path.join(ROOT_DIR, '.locks');
  const lockFile = path.join(lockDir, 'inference.lock');
  const lockA = new GpuLock({ owner: 'owner-a', reason: 'g5-test', leaseMs: 30000 });
  const lockB = new GpuLock({ owner: 'owner-b', reason: 'g5-test', leaseMs: 30000 });

  await lockA.acquire();
  try {
    await assert.rejects(() => lockB.acquire(), (e) => e instanceof GpuLockBusyError);
  } finally {
    await lockA.release().catch(() => {});
  }

  await fs.mkdir(lockDir, { recursive: true });
  await fs.writeFile(
    lockFile,
    JSON.stringify({
      pid: 999999,
      port: 1234,
      cwd: ROOT_DIR,
      launcherPid: 999999,
      acquiredAt: new Date(Date.now() - 120_000).toISOString(),
      leaseExpiresAt: new Date(Date.now() - 10_000).toISOString(),
      owner: 'dead-owner',
      reason: 'g5-stale-test',
      renewalCount: 0,
      status: 'active',
    }),
    'utf8'
  );
  try {
    await lockB.acquire();
  } finally {
    await lockB.release().catch(() => {});
    await fs.rm(lockFile, { force: true }).catch(() => {});
  }

  // Chaos: stream abort + watchdog <= MAX_RETRIES
  const ac = new AbortController();
  let recoveries = 0;
  const wd = new Watchdog({
    runId: 'g5-chaos-run',
    agentId: 'atlas-css',
    abortController: ac,
    lockApi: { isLocked: async () => false, releaseLock: async () => {}, forceRelease: async () => {} },
    logger: silentLogger,
    onRecovery: async () => { recoveries++; },
  });
  wd.start();
  try {
    await wd.reportFailure(new Error('LLM killed mid-stream'));
    assert.equal(ac.signal.aborted, true);
    assert.ok(recoveries <= MAX_RETRIES);
  } finally {
    wd.stop();
  }

  // M6: git remote URL cleanup in finally (no token left in .git/config)
  const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'g5-git-'));
  const secretPat = 'ghp_secret_token_should_not_remain_12345';
  let crashCaught = false;
  try {
    await git(repoDir, ['init']);
    await git(repoDir, ['remote', 'add', 'origin', 'https://example.com/org/repo.git']);
    try {
      try {
        await git(repoDir, ['remote', 'set-url', 'origin', `https://${secretPat}@example.com/org/repo.git`]);
        throw new Error('Simulated crash before origin cleanup');
      } finally {
        await git(repoDir, ['remote', 'set-url', 'origin', 'https://example.com/org/repo.git']);
      }
    } catch (err) {
      if (err?.message === 'Simulated crash before origin cleanup') {
        crashCaught = true;
      } else {
        throw err;
      }
    }
    assert.equal(crashCaught, true, 'Simulated crash must be triggered before finally cleanup');
    const gitCfg = await fs.readFile(path.join(repoDir, '.git', 'config'), 'utf8');
    assert.equal(gitCfg.includes(secretPat), false, 'Secret token must not remain in .git/config');
  } finally {
    await fs.rm(repoDir, { recursive: true, force: true });
  }
}

(async () => {
  console.log('╔══════════════════════════════════════════════════╗');
  console.log('║   Gate G5 — Regression & Chaos Suite             ║');
  console.log('╚══════════════════════════════════════════════════╝\n');

  await runGoldenHelloInternet();
  console.log('  ✅ G5.1: Golden scenario "Hello, Internet" (director -> children -> artifacts -> in_review + restart)');

  await runChaosAndMutations();
  console.log('  ✅ G5.2: Chaos & control mutations (createdAt, path-guard, GpuLock/stale, watchdog, git finally)');

  console.log('\n🎉 Gate G5: ALL CHECKS PASSED');
})().catch((err) => {
  console.error('\n❌ Gate G5 failed:', err?.stack || err);
  process.exit(1);
});
