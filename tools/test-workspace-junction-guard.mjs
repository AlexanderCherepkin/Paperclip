#!/usr/bin/env node
// Regression (NEX-03): a junction inside workspace pointing outside, combined
// with a not-yet-existing child directory in PARENT_DIR, used to bypass the
// realpath check because only the final candidate was resolved. The bridge must
// fail closed to workspace/<issueKey> and never create/write outside the root.
//
// Run: node tools/test-workspace-junction-guard.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmpRoot = path.join(ROOT_DIR, 'workspace', `.tmp-junction-guard-${process.pid}`);
const workspaceRoot = path.join(tmpRoot, 'workspace');
const outsideDir = path.join(tmpRoot, 'outside-real');
const junctionPath = path.join(workspaceRoot, 'jlink');
const cid = '26398ef0-b096-435c-83cb-e4cac51361ea';
const frontendId = '56ee7eca-3c58-4718-a020-d93b9d0ed193';
const issueId = '77777777-1111-4222-8333-444444444444';
const agent = {
  id: frontendId,
  name: 'Alias-frontend',
  urlKey: 'alias-frontend',
  role: 'general',
  status: 'idle',
  companyId: cid,
};

function startMockServers() {
  let issueStatus = 'todo';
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
      const text = ['===FILE===', 'path: index.html', 'content:', '<h1>escaped?</h1>', '===END_FILE==='].join('\n');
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
    if (req.method === 'GET' && pathname === `/api/issues/${issueId}`) {
      return send(200, {
        id: issueId, identifier: 'NEX-JUNCTION-1', companyId: cid,
        title: 'Junction sandbox escape attempt',
        description: `Create index.html.\n\n===PARENT_DIR=== ${path.join(junctionPath, 'newsub')}`,
        status: issueStatus, assigneeAgentId: frontendId, createdByUserId: 'local-board',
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
  await fs.mkdir(workspaceRoot, { recursive: true });
  await fs.mkdir(outsideDir, { recursive: true });
  await fs.symlink(outsideDir, junctionPath, process.platform === 'win32' ? 'junction' : 'dir');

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

    assert.equal(code, 0, `bridge must exit 0, got ${code}\n${out.slice(-2500)}`);
    assert.equal(await exists(path.join(outsideDir, 'newsub', 'index.html')), false,
      'SANDBOX ESCAPE: junction + missing child directory wrote outside workspace');
    assert.equal(await exists(path.join(outsideDir, 'newsub')), false,
      'SANDBOX ESCAPE: mkdir created a directory outside workspace through junction');
    const safePath = path.join(workspaceRoot, 'NEX-JUNCTION-1', 'index.html');
    assert.equal(await exists(safePath), true, `expected safe fallback write at ${safePath}\n${out.slice(-1800)}`);
    assert.match(out, /rejected symlinked workspace path/);
    console.log('✅ Junction guard: non-existent child under escaping junction is rejected before mkdir/write');
  } finally {
    mock.close();
    await fs.rm(junctionPath, { recursive: true, force: true }).catch(() => {});
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('❌ Junction guard test FAILED:', err.message);
  process.exit(1);
});
