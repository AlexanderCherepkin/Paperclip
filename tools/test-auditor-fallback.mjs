#!/usr/bin/env node
// Regression: a transient RoleManager failure must not turn Nexus-Auditor into
// a file-writing executor. The fallback role/privileges are derived from the
// agent name and stay read-only for the auditor.
//
// Run: node tools/test-auditor-fallback.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmpRoot = path.join(ROOT_DIR, 'workspace', `.tmp-auditor-fallback-${process.pid}`);
const cid = '26398ef0-b096-435c-83cb-e4cac51361ea';
const auditorId = '99999999-9999-4999-8999-999999999999';
const issueId = '88888888-8888-4888-8888-888888888888';
const auditor = {
  id: auditorId,
  name: 'Nexus-Auditor',
  urlKey: 'nexus-auditor',
  role: 'general',
  status: 'idle',
  companyId: cid,
};

function startMockServers() {
  // The server has already checked this run's issue out.
  let issueStatus = 'in_progress';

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
      const text = ['===FILE===', 'path: escaped.txt', 'content:', 'auditor must not write', '===END_FILE==='].join('\n');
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

    if (req.method === 'GET' && pathname === `/api/companies/${cid}/agents`) return send(200, [auditor]);
    // Simulate auth/API outage on the role and skill lookups. The bridge's
    // fallback path is expected to remain read-only for the auditor.
    if (req.method === 'GET' && pathname.startsWith('/api/agents/')) return send(503, { error: 'temporarily unavailable' });
    if (req.method === 'GET' && pathname === `/api/companies/${cid}/skills`) return send(503, { error: 'temporarily unavailable' });
    if (req.method === 'GET' && pathname === `/api/issues/${issueId}`) {
      return send(200, {
        id: issueId, identifier: 'NEX-AUDIT-FALLBACK', companyId: cid,
        title: 'Audit with unavailable role registry', description: 'Audit existing artifacts only.',
        status: issueStatus, assigneeAgentId: auditorId, createdByUserId: 'local-board',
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
          PAPERCLIP_AGENT_ID: auditorId,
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

    assert.equal(code, 0, `bridge must exit 0, got ${code}\n${out.slice(-2000)}`);
    assert.match(out, /RoleManager fallback/, 'test must actually exercise the RoleManager failure path');
    assert.equal(await exists(path.join(tmpRoot, 'workspace', 'NEX-AUDIT-FALLBACK', 'escaped.txt')), false,
      'auditor fallback must not write files');
    assert.equal(mock.getIssueStatus(), 'in_progress',
      'auditor fallback must stay read-only and not mutate issue status');
    console.log('✅ Auditor role fallback: RoleManager outage keeps auditor read-only (no file write, no status mutation)');
  } finally {
    mock.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('❌ Auditor role fallback test FAILED:', err.message);
  process.exit(1);
});
