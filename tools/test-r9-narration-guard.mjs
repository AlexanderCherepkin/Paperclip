#!/usr/bin/env node
// tools/test-r9-narration-guard.mjs — регрессия R9 (narration-guard) в nexus-bridge.mjs
//
// Сценарий: директор отвечает прозой «I have delegated ...», без маркеров/tool_calls.
// R9 должен сделать repair-запрос и создать дочерний тикет по маркеру ===DELEGATE: ...===.
// Раньше repair-ветка падала с ReferenceError: specialistTargets is not defined,
// потому что переменные были объявлены внутри try-блока (block scope).
//
// Запуск: node tools/test-r9-narration-guard.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const tmpRoot = path.join(ROOT_DIR, 'workspace', '.tmp-r9-test-' + process.pid);

function startMockServers() {
  const requests = [];
  const createdIssues = [];
  const cid = '26398ef0-b096-435c-83cb-e4cac51361ea';
  const directorId = 'dcfe43b4-af85-46c3-88b9-b8bd1607f74d';
  const parentIssueId = '77777777-1111-2222-3333-444444444444';
  let parentStatus = 'todo';
  let llmCall = 0;

  const agents = [
    { id: directorId, name: 'Alias-Director-General', urlKey: 'alias-director-general', role: 'ceo', status: 'idle', companyId: cid },
    { id: '56ee7eca-3c58-4718-a020-d93b9d0ed193', name: 'Alias-frontend', urlKey: 'alias-frontend', role: 'general', status: 'idle', companyId: cid }
  ];

  const llmServer = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;

    if (req.url === '/api/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [{ key: 'my models', loaded_instances: [{ id: 'my models' }] }] }));
      return;
    }

    if (req.url === '/v1/chat/completions') {
      llmCall++;
      requests.push(JSON.parse(body || '{}'));
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });

      // Первый ответ — «я делегировал» прозой. Второй (repair) — корректный маркер.
      const text = llmCall === 1
        ? 'I have delegated the frontend work to the specialists. They will start shortly.'
        : '===DELEGATE: Alias-frontend | Create index.html with heading Hello, Internet===';

      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 20 } })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    res.writeHead(404);
    res.end();
  });

  const paperclipServer = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const send = (code, value) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };

    if (req.url === `/api/companies/${cid}/agents`) return send(200, agents);
    if (req.url === `/api/agents/${directorId}`) return send(200, agents[0]);
    if (req.url === `/api/issues/${parentIssueId}` && req.method === 'GET') {
      return send(200, {
        id: parentIssueId, identifier: 'R9-TEST-1', companyId: cid, title: 'R9 narration-guard regression',
        description: 'Create a page and delegate it.', status: parentStatus, assigneeAgentId: directorId,
        createdByUserId: 'local-board', createdAt: new Date().toISOString()
      });
    }
    if (req.url === `/api/companies/${cid}/issues` && req.method === 'POST') {
      const payload = JSON.parse(body || '{}');
      const idx = createdIssues.length + 1;
      const created = { id: `77777777-2222-3333-4444-55555555555${idx}`, identifier: `R9-CHILD-${idx}`, ...payload };
      createdIssues.push(created);
      return send(201, created);
    }
    if (req.url.endsWith('/checkout') && req.method === 'POST') { parentStatus = 'in_progress'; return send(200, { ok: true }); }
    if (req.url === `/api/issues/${parentIssueId}` && req.method === 'PATCH') {
      const patch = JSON.parse(body || '{}');
      if (patch.status) parentStatus = patch.status;
      return send(200, { id: parentIssueId, status: parentStatus });
    }
    if (req.url.endsWith('/comments') && req.method === 'POST') return send(201, { ok: true });
    return send(200, []);
  });

  return new Promise((resolve) => {
    llmServer.listen(0, '127.0.0.1', () => {
      paperclipServer.listen(0, '127.0.0.1', () => {
        resolve({
          llmUrl: `http://127.0.0.1:${llmServer.address().port}`,
          pcUrl: `http://127.0.0.1:${paperclipServer.address().port}`,
          parentIssueId, directorId, cid,
          requests, createdIssues,
          getParentStatus: () => parentStatus,
          getLlmCall: () => llmCall,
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
        stdio: 'pipe',
        env: {
          ...process.env,
          PAPERCLIP_ROOT: tmpRoot,
          LOCK_DIR: path.join(tmpRoot, '.locks'),
          PAPERCLIP_API_URL: mock.pcUrl,
          PAPERCLIP_COMPANY_ID: mock.cid,
          PAPERCLIP_AGENT_ID: mock.directorId,
          PAPERCLIP_TASK_ID: mock.parentIssueId,
          LM_STUDIO_URL: mock.llmUrl,
          NEXUS_VISION_QA: '0'
        }
      });
      let out = '';
      child.stdout.on('data', (d) => (out += d.toString()));
      child.stderr.on('data', (d) => (out += d.toString()));
      child.on('close', (c) => resolve({ code: c ?? 1, out }));
    });

    assert.equal(code, 0, `bridge must exit 0 after R9 repair, got ${code}\n${out.slice(-2000)}`);
    assert.equal(mock.getLlmCall(), 2, `R9 must issue exactly one repair LLM call, got ${mock.getLlmCall()}\n${out.slice(-1500)}`);
    assert.equal(mock.createdIssues.length, 1, 'R9 repair must create the delegated child issue');
    assert.match(mock.createdIssues[0].title, /Alias-frontend/);
    assert.equal(mock.getParentStatus(), 'in_review');
    console.log('✅ R9 narration-guard: prose-only director output -> repair call -> child issue created');
  } finally {
    mock.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('❌ R9 narration-guard test FAILED:', err.message);
  process.exit(1);
});
