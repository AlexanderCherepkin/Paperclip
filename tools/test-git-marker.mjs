#!/usr/bin/env node
// Regression: ===GIT_COMMIT=== in bridge output must actually commit. The
// bridge previously called status.trim() on getStatus()'s Array result and
// silently swallowed the TypeError as a warning.
//
// Run: node tools/test-git-marker.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmpRoot = path.join(ROOT_DIR, 'workspace', `.tmp-git-marker-${process.pid}`);
const workspaceDir = path.join(tmpRoot, 'workspace', 'NEX-GIT-1');
const cid = '26398ef0-b096-435c-83cb-e4cac51361ea';
const frontendId = '56ee7eca-3c58-4718-a020-d93b9d0ed193';
const issueId = '77777777-5555-4666-8777-888888888888';
const frontend = {
  id: frontendId,
  name: 'Alias-frontend',
  urlKey: 'alias-frontend',
  role: 'general',
  status: 'idle',
  companyId: cid,
};

function runGit(args) {
  const result = spawnSync('git', args, { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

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
      const text = '===GIT_COMMIT: agent commit from bridge===';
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
    if (req.method === 'GET' && pathname === `/api/companies/${cid}/agents`) return send(200, [frontend]);
    if (req.method === 'GET' && pathname === `/api/agents/${frontendId}`) return send(200, frontend);
    if (req.method === 'GET' && pathname === `/api/companies/${cid}/skills`) return send(200, []);
    if (req.method === 'GET' && pathname === `/api/issues/${issueId}`) {
      return send(200, {
        id: issueId, identifier: 'NEX-GIT-1', companyId: cid,
        title: 'Commit the workspace', description: 'Make a git commit.',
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
          getIssueStatus: () => issueStatus,
          close: () => { llmServer.close(); paperclipServer.close(); }
        });
      });
    });
  });
}

async function main() {
  await fs.rm(tmpRoot, { recursive: true, force: true });
  await fs.mkdir(workspaceDir, { recursive: true });
  runGit(['init', workspaceDir]);
  runGit(['-C', workspaceDir, 'config', 'user.email', 'bridge-test@example.com']);
  runGit(['-C', workspaceDir, 'config', 'user.name', 'Bridge Test']);
  await fs.writeFile(path.join(workspaceDir, 'index.html'), '<h1>dirty workspace</h1>', 'utf8');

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
    assert.doesNotMatch(out, /Git operation blocked\/failed/, 'git marker must not be swallowed as a TypeError');
    assert.equal(runGit(['-C', workspaceDir, 'log', '-1', '--pretty=%s']), 'agent commit from bridge');
    assert.equal(runGit(['-C', workspaceDir, 'status', '--porcelain']), '', 'all workspace changes must be committed');
    assert.equal(mock.getIssueStatus(), 'in_review');
    console.log('✅ Git marker: ===GIT_COMMIT=== stages and commits workspace changes');
  } finally {
    mock.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('❌ Git marker test FAILED:', err.message);
  process.exit(1);
});
