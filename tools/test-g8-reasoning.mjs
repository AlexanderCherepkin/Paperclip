#!/usr/bin/env node
// tools/test-g8-reasoning.mjs — Gate G8.2.2: Per-request reasoning для Alias-Director-General
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';

import { LlmClient, resolveReasoningMode, stripPriorReasoning } from '../lib/llm.mjs';

const ROOT_DIR = process.cwd();

function startMockServers() {
  const recordedRequests = [];
  const createdIssues = [];
  const comments = [];
  const cid = '26398ef0-b096-435c-83cb-e4cac51361ea';
  const directorId = 'dcfe43b4-af85-46c3-88b9-b8bd1607f74d';
  const frontendId = '56ee7eca-3c58-4718-a020-d93b9d0ed193';
  const parentIssueId = '99999999-1111-2222-3333-444444444444';
  const childIssueId = '99999999-2222-3333-4444-555555555555';

  let parentStatus = 'todo';
  let childStatus = 'todo';

  const llmServer = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;

    if (req.url === '/api/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          models: [
            {
              key: 'my models',
              capabilities: { vision: true, reasoning: { allowed_options: ['off', 'on'], default: 'on' } },
              loaded_instances: [{ id: 'my models' }]
            }
          ]
        })
      );
      return;
    }

    if (req.url === '/v1/chat/completions') {
      const parsed = JSON.parse(body || '{}');
      recordedRequests.push(parsed);
      const sys = String(parsed.messages?.[0]?.content || '');
      const isDirector = /Alias-Director-General/i.test(sys);

      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive'
      });

      if (isDirector) {
        const c1 = JSON.stringify({
          choices: [{ delta: { reasoning_content: '1. Analyze scope. 2. Split frontend task cleanly.' } }]
        });
        const c2 = JSON.stringify({
          choices: [
            {
              delta: {
                content:
                  '===DELEGATE: Alias-frontend | Build semantic index.html for reasoning verification==='
              }
            }
          ]
        });
        const c3 = JSON.stringify({
          choices: [{ delta: {} }],
          usage: {
            prompt_tokens: 420,
            completion_tokens: 48,
            completion_tokens_details: { reasoning_tokens: 24 }
          }
        });
        res.write(`data: ${c1}\n\n`);
        res.write(`data: ${c2}\n\n`);
        res.write(`data: ${c3}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      const execChunk = JSON.stringify({
        choices: [
          {
            delta: {
              content: [
                '===FILE===',
                'path: index.html',
                'content:',
                '<!doctype html><html lang="ru"><head><meta charset="utf-8"><title>G8.2.2</title></head><body><main><h1>Reasoning Gate OK</h1></main></body></html>',
                '===END_FILE==='
              ].join('\n')
            }
          }
        ]
      });
      const usageChunk = JSON.stringify({
        choices: [{ delta: {} }],
        usage: {
          prompt_tokens: 310,
          completion_tokens: 55,
          completion_tokens_details: { reasoning_tokens: 0 }
        }
      });
      res.write(`data: ${execChunk}\n\n`);
      res.write(`data: ${usageChunk}\n\n`);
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

    const agents = [
      { id: directorId, name: 'Alias-Director-General', urlKey: 'alias-director-general', role: 'ceo', status: 'idle' },
      { id: frontendId, name: 'Alias-frontend', urlKey: 'alias-frontend', role: 'general', status: 'idle' }
    ];

    if (req.url === `/api/companies/${cid}/agents`) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(agents));
      return;
    }
    if (req.url === `/api/agents/${directorId}`) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(agents[0]));
      return;
    }
    if (req.url === `/api/agents/${frontendId}`) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(agents[1]));
      return;
    }
    if (req.url === `/api/issues/${parentIssueId}` && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: parentIssueId,
          identifier: 'G82-RSN-1',
          companyId: cid,
          title: 'Director per-request reasoning plan',
          description: 'Decompose a single semantic HTML page to Alias-frontend.',
          status: parentStatus,
          assigneeAgentId: directorId,
          createdByUserId: 'local-board',
          createdAt: new Date().toISOString()
        })
      );
      return;
    }
    if (req.url === `/api/issues/${childIssueId}` && req.method === 'GET') {
      const created = createdIssues[0] || {};
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: childIssueId,
          identifier: 'G82-RSN-2',
          parentId: parentIssueId,
          companyId: cid,
          title: created.title || 'Child task',
          description: created.description || '===PARENT_DIR: workspace/G82-RSN-1===\nBuild index.html',
          status: childStatus,
          assigneeAgentId: frontendId,
          createdByUserId: 'local-board',
          createdAt: new Date().toISOString()
        })
      );
      return;
    }
    if (req.url === `/api/companies/${cid}/issues` && req.method === 'POST') {
      const payload = JSON.parse(body || '{}');
      createdIssues.push(payload);
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: childIssueId, identifier: 'G82-RSN-2', ...payload }));
      return;
    }
    if (req.url.endsWith('/checkout') && req.method === 'POST') {
      if (req.url.includes(parentIssueId)) parentStatus = 'in_progress';
      if (req.url.includes(childIssueId)) childStatus = 'in_progress';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === `/api/issues/${parentIssueId}` && req.method === 'PATCH') {
      const p = JSON.parse(body || '{}');
      if (p.status) parentStatus = p.status;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: parentIssueId, status: parentStatus }));
      return;
    }
    if (req.url === `/api/issues/${childIssueId}` && req.method === 'PATCH') {
      const p = JSON.parse(body || '{}');
      if (p.status) childStatus = p.status;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: childIssueId, status: childStatus }));
      return;
    }
    if (req.url.endsWith('/comments') && req.method === 'POST') {
      comments.push(JSON.parse(body || '{}'));
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify([]));
  });

  return new Promise((resolve) => {
    llmServer.listen(0, '127.0.0.1', () => {
      const llmPort = llmServer.address().port;
      paperclipServer.listen(0, '127.0.0.1', () => {
        const pcPort = paperclipServer.address().port;
        resolve({
          llmUrl: `http://127.0.0.1:${llmPort}`,
          pcUrl: `http://127.0.0.1:${pcPort}`,
          directorId,
          frontendId,
          parentIssueId,
          childIssueId,
          recordedRequests,
          createdIssues,
          comments,
          close: () => {
            llmServer.close();
            paperclipServer.close();
          }
        });
      });
    });
  });
}

function runBridgeOneShot(envExtra) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['nexus-bridge.mjs'], {
      cwd: ROOT_DIR,
      stdio: 'pipe',
      env: { ...process.env, ...envExtra }
    });
    let out = '';
    child.stdout.on('data', (d) => (out += d.toString()));
    child.stderr.on('data', (d) => (out += d.toString()));
    child.on('close', (code) => {
      if (code !== 0) console.error(out);
      resolve({ code: code ?? 1, out });
    });
  });
}

async function main() {
  console.log('════════════════════════════════════════════════════');
  console.log('  Gate G8.2.2 — Per-Request Reasoning Verification');
  console.log('════════════════════════════════════════════════════');

  // 1. Unit checks: resolveReasoningMode & stripPriorReasoning (--no-reasoning-preserve)
  assert.equal(resolveReasoningMode({ role: 'director' }), 'on');
  assert.equal(resolveReasoningMode({ role: 'executor' }), 'off');
  assert.equal(resolveReasoningMode({ role: 'executor', reasoning: 'on' }), 'on');
  assert.equal(resolveReasoningMode({ role: 'director', reasoning: 'off' }), 'off');

  const stripped = stripPriorReasoning([
    { role: 'user', content: 'Plan step 1' },
    {
      role: 'assistant',
      content: '<think>secret internal chain of thought</think>===DELEGATE: Alias-frontend | Task===',
      reasoning_content: 'raw reasoning'
    },
    { role: 'user', content: 'Proceed' }
  ]);
  assert.equal(stripped[1].content, '===DELEGATE: Alias-frontend | Task===');
  assert.equal('reasoning_content' in stripped[1], false);
  console.log('✅ G8.2.2a: Ролевой выбор reasoning ("on" для director, "off" для executor) и --no-reasoning-preserve проверены');

  // 2. E2E nexus-bridge.mjs: Director uses reasoning="on", child executor uses reasoning="off"
  const wsDir = path.join(ROOT_DIR, 'workspace', 'G82-RSN-1');
  await fs.rm(wsDir, { recursive: true, force: true });

  const mock = await startMockServers();
  try {
    const dirRun = await runBridgeOneShot({
      PAPERCLIP_API_URL: mock.pcUrl,
      PAPERCLIP_COMPANY_ID: '26398ef0-b096-435c-83cb-e4cac51361ea',
      PAPERCLIP_AGENT_ID: mock.directorId,
      PAPERCLIP_TASK_ID: mock.parentIssueId,
      LM_STUDIO_URL: mock.llmUrl
    });
    assert.equal(dirRun.code, 0, 'Director one-shot must exit 0');
    assert.equal(mock.recordedRequests.length, 1);
    assert.equal(mock.recordedRequests[0].reasoning, 'on', 'Director must send reasoning="on"');
    assert.equal(mock.createdIssues.length, 1, 'Director must create 1 child issue');
    assert.equal(
      /<think>|Analyze scope/i.test(mock.createdIssues[0].description),
      false,
      'Director reasoning trace must not leak into child issue description'
    );

    const childRun = await runBridgeOneShot({
      PAPERCLIP_API_URL: mock.pcUrl,
      PAPERCLIP_COMPANY_ID: '26398ef0-b096-435c-83cb-e4cac51361ea',
      PAPERCLIP_AGENT_ID: mock.frontendId,
      PAPERCLIP_TASK_ID: mock.childIssueId,
      LM_STUDIO_URL: mock.llmUrl
    });
    assert.equal(childRun.code, 0, 'Frontend child one-shot must exit 0');
    assert.equal(mock.recordedRequests.length, 2);
    assert.equal(mock.recordedRequests[1].reasoning, 'off', 'Executor must send reasoning="off"');
    console.log('✅ G8.2.2b: E2E nexus-bridge.mjs: Director (reasoning="on") → делегирование без утечки <think> → Executor (reasoning="off")');
  } finally {
    mock.close();
    await fs.rm(wsDir, { recursive: true, force: true });
  }

  // 3. Live LM Studio check (if 127.0.0.1:1234 is reachable)
  const liveUrl = process.env.LM_STUDIO_URL || 'http://127.0.0.1:1234';
  const probeHealth = await fetch(`${liveUrl}/api/v1/models`).catch(() => null);
  if (probeHealth && probeHealth.ok) {
    const client = new LlmClient({ baseUrl: liveUrl, metrics: false });
    const liveRes = await client.chat(
      [
        { role: 'system', content: 'You are a software architect. Be concise.' },
        {
          role: 'user',
          content:
            'Which is faster for O(1) lookup by string key in JS: Array.find or Map.get? Answer with Map.get and one short reason.'
        }
      ],
      { role: 'director', maxTokens: 512, temperature: 0.2 }
    );
    assert.match(liveRes.content, /Map.get/);
    assert.equal(/<think>/i.test(liveRes.content), false, 'Live director content must not contain raw <think> tags');
    console.log(`✅ G8.2.2c: Живой LM Studio (reasoning="on") подтверждён (reasoningChars=${liveRes.reasoning ? liveRes.reasoning.length : 0})`);
  } else {
    console.log('⏭️  G8.2.2c: LM Studio недоступен, живая проба пропущена');
  }

  console.log('Gate G8.2.2: PASSED');
}

main().catch((err) => {
  console.error('❌ Gate G8.2.2 FAILED:', err);
  process.exit(1);
});
