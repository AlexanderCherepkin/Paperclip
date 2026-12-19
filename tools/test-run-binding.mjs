#!/usr/bin/env node
// Regression: Paperclip's process adapter sets PAPERCLIP_RUN_ID, not
// PAPERCLIP_TASK_ID. The bridge must process the run's own issue rather than
// scanning for the oldest todo issue assigned to the same agent.
//
// Run: node tools/test-run-binding.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmpRoot = path.join(ROOT_DIR, 'workspace', `.tmp-run-binding-${process.pid}`);
const cid = '26398ef0-b096-435c-83cb-e4cac51361ea';
const frontendId = '56ee7eca-3c58-4718-a020-d93b9d0ed193';
const runId = 'run-current-issue';
const oldIssueId = '11111111-1111-4111-8111-111111111111';
const currentIssueId = '22222222-2222-4222-8222-222222222222';

const agent = {
  id: frontendId,
  name: 'Alias-frontend',
  urlKey: 'alias-frontend',
  role: 'general',
  status: 'idle',
  companyId: cid,
};

function startMockServers() {
  const issues = new Map([
    [oldIssueId, {
      id: oldIssueId,
      identifier: 'NEX-OLD-1',
      companyId: cid,
      title: 'Older unrelated todo issue',
      description: 'Must not be processed by the current run.',
      status: 'todo',
      assigneeAgentId: frontendId,
      createdByUserId: 'local-board',
      createdAt: '2026-12-14T10:00:00.000Z',
    }],
    [currentIssueId, {
      id: currentIssueId,
      identifier: 'NEX-CUR-2',
      companyId: cid,
      title: 'Issue bound to the current run',
      description: 'Create index.html for the current run.',
      status: 'in_progress',
      assigneeAgentId: frontendId,
      createdByUserId: 'local-board',
      createdAt: '2026-12-14T11:00:00.000Z',
    }],
  ]);
  const calls = { runGets: 0, listIssues: 0, checkouts: [] };

  const readBody = async (req) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    return body ? JSON.parse(body) : {};
  };

  const llmServer = http.createServer(async (req, res) => {
    await readBody(req).catch(() => ({}));
    if (req.url === '/api/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [{ key: 'my models', loaded_instances: [{ id: 'my models' }] }] }));
      return;
    }
    if (req.url === '/v1/chat/completions') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      const text = ['===FILE===', 'path: index.html', 'content:', '<h1>current run only</h1>', '===END_FILE==='].join('\n');
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    res.writeHead(404); res.end();
  });

  const paperclipServer = http.createServer(async (req, res) => {
    const body = await readBody(req).catch(() => ({}));
    const send = (code, value) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;

    if (req.method === 'GET' && pathname === `/api/companies/${cid}/agents`) return send(200, [agent]);
    if (req.method === 'GET' && pathname === `/api/agents/${frontendId}`) return send(200, agent);
    if (req.method === 'GET' && pathname === `/api/companies/${cid}/skills`) return send(200, []);
    if (req.method === 'GET' && pathname === `/api/heartbeat-runs/${runId}`) {
      calls.runGets++;
      return send(200, { id: runId, companyId: cid, agentId: frontendId, issueId: currentIssueId, status: 'running' });
    }
    if (req.method === 'GET' && pathname === `/api/companies/${cid}/issues`) {
      calls.listIssues++;
      return send(200, [...issues.values()]);
    }
    if (req.method === 'GET' && pathname.startsWith('/api/issues/')) {
      const item = issues.get(pathname.split('/')[3]);
      return item ? send(200, item) : send(404, { error: 'not found' });
    }
    if (req.method === 'POST' && pathname.endsWith('/checkout')) {
      const id = pathname.split('/')[3];
      calls.checkouts.push(id);
      const item = issues.get(id);
      if (item) item.status = 'in_progress';
      return send(200, { ok: true });
    }
    if (req.method === 'PATCH' && pathname.startsWith('/api/issues/')) {
      const item = issues.get(pathname.split('/')[3]);
      if (!item) return send(404, { error: 'not found' });
      Object.assign(item, body);
      return send(200, item);
    }
    if (req.method === 'POST' && pathname.endsWith('/comments')) return send(201, { ok: true });
    return send(404, { error: `unhandled ${req.method} ${pathname}` });
  });

  return new Promise((resolve) => {
    llmServer.listen(0, '127.0.0.1', () => {
      paperclipServer.listen(0, '127.0.0.1', () => {
        resolve({
          llmUrl: `http://127.0.0.1:${llmServer.address().port}`,
          pcUrl: `http://127.0.0.1:${paperclipServer.address().port}`,
          issues,
          calls,
          close: () => { llmServer.close(); paperclipServer.close(); }
        });
      });
    });
  });
}

async function exists(p) {
  try { await fs.access(p); return true; } catch { return false; }
}

async function main() {
  await fs.rm(tmpRoot, { recursive: true, force: true });
  await fs.mkdir(path.join(tmpRoot, 'workspace'), { recursive: true });
  const mock = await startMockServers();
  try {
    const { code, out } = await new Promise((resolve) => {
      const child = spawn(process.execPath, ['nexus-bridge.mjs'], {
        cwd: ROOT_DIR,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          PAPERCLIP_ROOT: tmpRoot,
          LOCK_DIR: path.join(tmpRoot, '.locks'),
          PAPERCLIP_API_URL: mock.pcUrl,
          PAPERCLIP_COMPANY_ID: cid,
          PAPERCLIP_AGENT_ID: frontendId,
          PAPERCLIP_RUN_ID: runId,
          // Deliberately no PAPERCLIP_TASK_ID, matching Paperclip's process adapter.
          PAPERCLIP_TASK_ID: '',
          LM_STUDIO_URL: mock.llmUrl,
          NEXUS_VISION_QA: '0'
        }
      });
      let out = '';
      child.stdout.on('data', (d) => { out += d.toString(); });
      child.stderr.on('data', (d) => { out += d.toString(); });
      child.on('close', (c) => resolve({ code: c ?? 1, out }));
    });

    assert.equal(code, 0, `bridge must exit 0, got ${code}\n${out.slice(-2500)}`);
    assert.equal(mock.calls.runGets, 1, 'bridge must resolve the current run via GET /api/heartbeat-runs/:runId');
    assert.equal(mock.issues.get(currentIssueId).status, 'in_review', 'current run issue must be completed');
    assert.equal(mock.issues.get(oldIssueId).status, 'todo', 'unrelated older todo issue must stay untouched');
    assert.deepEqual(mock.calls.checkouts, [], 'current run issue was already checked out by Paperclip; no checkout needed');
    assert.equal(await exists(path.join(tmpRoot, 'workspace', 'NEX-CUR-2', 'index.html')), true,
      'artifact must be written to the current run issue workspace');
    assert.equal(await exists(path.join(tmpRoot, 'workspace', 'NEX-OLD-1', 'index.html')), false,
      'artifact must not be written to the unrelated issue workspace');
    console.log('✅ Run binding: PAPERCLIP_RUN_ID resolves its own issue and ignores older queued issues');
  } finally {
    mock.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('❌ Run binding test FAILED:', err.message);
  process.exit(1);
});
