#!/usr/bin/env node
// Regression: a failed run must not strand its issue in_progress. Here the
// director claims delegation twice (initial + R9 repair) without emitting a
// marker; the bridge exits non-zero and returns the issue to todo for retry.
//
// Run: node tools/test-failure-rollback.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmpRoot = path.join(ROOT_DIR, 'workspace', `.tmp-failure-rollback-${process.pid}`);
const cid = '26398ef0-b096-435c-83cb-e4cac51361ea';
const directorId = 'dcfe43b4-af85-46c3-88b9-b8bd1607f74d';
const issueId = '77777777-1111-4222-8333-444444444444';
const director = {
  id: directorId,
  name: 'Alias-Director-General',
  urlKey: 'alias-director-general',
  role: 'ceo',
  status: 'idle',
  companyId: cid,
};

function startMockServers() {
  let issueStatus = 'todo';
  let llmCalls = 0;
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
      llmCalls++;
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      // Both the initial answer and the R9 repair are narration-only.
      const text = 'I have delegated the subtask to the specialist. They will start shortly.';
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 8 } })}\n\n`);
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

    if (req.method === 'GET' && pathname === `/api/companies/${cid}/agents`) return send(200, [director]);
    if (req.method === 'GET' && pathname === `/api/agents/${directorId}`) return send(200, director);
    if (req.method === 'GET' && pathname === `/api/companies/${cid}/skills`) return send(200, []);
    if (req.method === 'GET' && pathname === `/api/issues/${issueId}`) {
      return send(200, {
        id: issueId, identifier: 'NEX-R9-FAIL', companyId: cid,
        title: 'R9 repair failure must roll back status', description: 'Delegate a small change.',
        status: issueStatus, assigneeAgentId: directorId, createdByUserId: 'local-board',
        createdAt: new Date().toISOString()
      });
    }
    if (req.method === 'POST' && pathname.endsWith('/checkout')) { issueStatus = 'in_progress'; return send(200, { ok: true }); }
    if (req.method === 'PATCH' && pathname === `/api/issues/${issueId}`) {
      if (body.status) issueStatus = body.status;
      return send(200, { id: issueId, status: issueStatus });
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
          getIssueStatus: () => issueStatus,
          getLlmCalls: () => llmCalls,
          close: () => { llmServer.close(); paperclipServer.close(); }
        });
      });
    });
  });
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
          PAPERCLIP_AGENT_ID: directorId,
          PAPERCLIP_TASK_ID: issueId,
          LM_STUDIO_URL: mock.llmUrl,
          NEXUS_VISION_QA: '0'
        }
      });
      let out = '';
      child.stdout.on('data', (d) => { out += d.toString(); });
      child.stderr.on('data', (d) => { out += d.toString(); });
      child.on('close', (c) => resolve({ code: c ?? 1, out }));
    });

    assert.notEqual(code, 0, 'R9 failure must fail the run');
    assert.equal(mock.getLlmCalls(), 2, 'expected original call plus one R9 repair call');
    assert.match(out, /R9 repair failed|R9 narration-guard/i, 'output must identify the R9 failure');
    assert.equal(mock.getIssueStatus(), 'todo',
      'failed run must return the issue to todo instead of leaving it in_progress');
    console.log('✅ Failure rollback: R9 repair failure returns the issue to todo (no stranded in_progress)');
  } finally {
    mock.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('❌ Failure rollback test FAILED:', err.message);
  process.exit(1);
});
