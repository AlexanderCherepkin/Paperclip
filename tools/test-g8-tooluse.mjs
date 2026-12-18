#!/usr/bin/env node
// tools/test-g8-tooluse.mjs — Gate G8.2.3: Native Tool-Use & Structured Output JSON для делегирования
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';

import { LlmClient } from '../lib/llm.mjs';
import {
  DELEGATE_TOOL_NAME,
  buildDelegationTools,
  buildDelegationResponseFormat,
  parseDelegationToolCalls,
  parseStructuredDelegations,
  extractDelegations
} from '../lib/delegate.mjs';

const ROOT_DIR = process.cwd();

function startMockServers() {
  const recordedRequests = [];
  const createdIssues = [];
  const cid = '26398ef0-b096-435c-83cb-e4cac51361ea';
  const directorId = 'dcfe43b4-af85-46c3-88b9-b8bd1607f74d';
  const frontendId = '56ee7eca-3c58-4718-a020-d93b9d0ed193';
  const cssId = 'f3b10c1d-e217-4939-aef2-cbd20e3a514e';
  const parentIssueId = '77777777-1111-2222-3333-444444444444';

  let parentStatus = 'todo';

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
              capabilities: {
                vision: true,
                trained_for_tool_use: true,
                reasoning: { allowed_options: ['off', 'on'], default: 'on' }
              },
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

      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive'
      });

      const chunks = [
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_fe_01',
                    type: 'function',
                    function: { name: 'delegate_subtask', arguments: '{"assigneeName":"Alias-frontend",' }
                  }
                ]
              }
            }
          ]
        },
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    function: { arguments: '"taskDescription":"Create semantic index.html"}' }
                  }
                ]
              }
            }
          ]
        },
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 1,
                    id: 'call_css_02',
                    type: 'function',
                    function: {
                      name: 'delegate_subtask',
                      arguments: '{"assigneeName":"Atlas-CSS","taskDescription":"Create responsive styles.css"}'
                    }
                  }
                ]
              }
            }
          ]
        },
        {
          choices: [{ delta: {}, finish_reason: 'tool_calls' }],
          usage: { prompt_tokens: 450, completion_tokens: 42 }
        }
      ];

      for (const ch of chunks) {
        res.write(`data: ${JSON.stringify(ch)}\n\n`);
      }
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
      { id: frontendId, name: 'Alias-frontend', urlKey: 'alias-frontend', role: 'general', status: 'idle' },
      { id: cssId, name: 'Atlas-CSS', urlKey: 'atlas-css', role: 'general', status: 'idle' }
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
    if (req.url === `/api/issues/${parentIssueId}` && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: parentIssueId,
          identifier: 'G82-TOOL-1',
          companyId: cid,
          title: 'Native tool-use delegation smoke',
          description: 'Delegate HTML and CSS tasks via delegate_subtask tool calls.',
          status: parentStatus,
          assigneeAgentId: directorId,
          createdByUserId: 'local-board',
          createdAt: new Date().toISOString()
        })
      );
      return;
    }
    if (req.url === `/api/companies/${cid}/issues` && req.method === 'POST') {
      const payload = JSON.parse(body || '{}');
      const idx = createdIssues.length + 2;
      const created = {
        id: `77777777-2222-3333-4444-55555555555${idx}`,
        identifier: `G82-TOOL-${idx}`,
        ...payload
      };
      createdIssues.push(created);
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(created));
      return;
    }
    if (req.url.endsWith('/checkout') && req.method === 'POST') {
      parentStatus = 'in_progress';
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
    if (req.url.endsWith('/comments') && req.method === 'POST') {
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
          parentIssueId,
          recordedRequests,
          createdIssues,
          getParentStatus: () => parentStatus,
          close: () => {
            llmServer.close();
            paperclipServer.close();
          }
        });
      });
    });
  });
}

async function main() {
  console.log('════════════════════════════════════════════════════');
  console.log('  Gate G8.2.3 — Native Tool-Use & Structured JSON');
  console.log('════════════════════════════════════════════════════');

  // 1. Unit checks: schema builders + priority extraction (tool_call > json_schema > marker)
  const tools = buildDelegationTools([{ name: 'Alias-frontend' }, { name: 'Atlas-CSS' }]);
  assert.equal(tools.length, 1);
  assert.equal(tools[0].function.name, DELEGATE_TOOL_NAME);
  assert.deepEqual(tools[0].function.parameters.properties.assigneeName.enum, ['Alias-frontend', 'Atlas-CSS']);

  const rf = buildDelegationResponseFormat(['Alias-frontend']);
  assert.equal(rf.type, 'json_schema');
  assert.equal(rf.json_schema.strict, true);

  const fromTool = parseDelegationToolCalls([
    {
      id: 'tc_1',
      function: {
        name: 'delegate_subtask',
        arguments: JSON.stringify({ assigneeName: 'Alias-frontend', taskDescription: 'Build HTML' })
      }
    }
  ]);
  assert.equal(fromTool.length, 1);
  assert.equal(fromTool[0].source, 'tool_call');

  const fromJson = parseStructuredDelegations(
    '{"delegations":[{"assigneeName":"Atlas-CSS","taskDescription":"Style CSS"}]}'
  );
  assert.equal(fromJson.length, 1);
  assert.equal(fromJson[0].source, 'json_schema');

  const fromMarker = extractDelegations({
    content: '===DELEGATE: Nexus-Auditor | Audit workspace==='
  });
  assert.equal(fromMarker.length, 1);
  assert.equal(fromMarker[0].source, 'marker');

  const priority = extractDelegations({
    content: '===DELEGATE: Atlas-CSS | Fallback===',
    toolCalls: [
      {
        id: 'tc_prio',
        function: {
          name: 'delegate_subtask',
          arguments: '{"assigneeName":"Alias-frontend","taskDescription":"Primary tool call"}'
        }
      }
    ]
  });
  assert.equal(priority.length, 1);
  assert.equal(priority[0].assigneeName, 'Alias-frontend');
  assert.equal(priority[0].source, 'tool_call');
  console.log('✅ G8.2.3a: Схемы delegate_subtask / json_schema и приоритетный парсер (tool_call > json_schema > marker) проверены');

  // 2. E2E nexus-bridge.mjs: streaming tool_calls -> 2 child issues in Paperclip
  const wsDir = path.join(ROOT_DIR, 'workspace', 'G82-TOOL-1');
  await fs.rm(wsDir, { recursive: true, force: true });

  const mock = await startMockServers();
  try {
    const exitCode = await new Promise((resolve) => {
      const child = spawn(process.execPath, ['nexus-bridge.mjs'], {
        cwd: ROOT_DIR,
        stdio: 'pipe',
        env: {
          ...process.env,
          PAPERCLIP_API_URL: mock.pcUrl,
          PAPERCLIP_COMPANY_ID: '26398ef0-b096-435c-83cb-e4cac51361ea',
          PAPERCLIP_AGENT_ID: mock.directorId,
          PAPERCLIP_TASK_ID: mock.parentIssueId,
          LM_STUDIO_URL: mock.llmUrl
        }
      });
      let out = '';
      child.stdout.on('data', (d) => (out += d.toString()));
      child.stderr.on('data', (d) => (out += d.toString()));
      child.on('close', (code) => {
        if (code !== 0) console.error(out);
        resolve(code ?? 1);
      });
    });

    assert.equal(exitCode, 0, 'Director tool-use run must exit 0');
    assert.equal(mock.recordedRequests.length, 1);
    assert.equal(mock.recordedRequests[0].reasoning, 'on');
    assert.equal(mock.recordedRequests[0].tools?.[0]?.function?.name, 'delegate_subtask');
    assert.equal(mock.recordedRequests[0].tool_choice, 'required');

    assert.equal(mock.createdIssues.length, 2, 'Must create 2 child issues from streamed tool_calls');
    assert.match(mock.createdIssues[0].title, /Alias-frontend/);
    assert.match(mock.createdIssues[1].title, /Atlas-CSS/);
    assert.match(mock.createdIssues[0].description, /===PARENT_DIR===/);
    assert.equal(mock.getParentStatus(), 'in_review');
    console.log('✅ G8.2.3b: E2E nexus-bridge.mjs: потоковые tool_calls директора создали 2 дочерних тикета с ===PARENT_DIR===');
  } finally {
    mock.close();
    await fs.rm(wsDir, { recursive: true, force: true });
  }

   // 3. Live LM Studio check (if 127.0.0.1:1234 is reachable)
  const liveUrl = process.env.LM_STUDIO_URL || 'http://127.0.0.1:1234';
  const probeHealth = await fetch(`${liveUrl}/api/v1/models`).catch(() => null);
  if (probeHealth && probeHealth.ok) {
    const client = new LlmClient({ baseUrl: liveUrl, metrics: false });
    const toolsList = buildDelegationTools(['Alias-frontend', 'Atlas-CSS']);
    
    // Попытка 1: tool_choice='required' (нативный tool-use)
    const liveRes = await client.chat(
      [
        {
          role: 'system',
          content: 'You are Alias-Director-General. CRITICAL: You MUST call the delegate_subtask tool for each specialist. Never respond with prose like "I have delegated" — always invoke the tool. Available agents: Alias-frontend, Atlas-CSS.'
        },
        {
          role: 'user',
          content: 'Delegate index.html to Alias-frontend and styles.css to Atlas-CSS.'
        }
      ],
      {
        role: 'director',
        tools: toolsList,
        toolChoice: 'required',
        maxTokens: 2048,
        temperature: 0.2
      }
    );
    
    let extracted = extractDelegations({ content: liveRes.content, toolCalls: liveRes.toolCalls });
    
    // Попытка 2: если 0 delegations, fallback на маркерный формат (R9 narration-guard)
    if (extracted.length < 2) {
      console.log(`⚠️  Live LM Studio attempt 1: got ${extracted.length} delegations, retrying with marker format...`);
      const retryRes = await client.chat(
        [
          {
            role: 'system',
            content: `You are Alias-Director-General. CRITICAL: You must delegate using the format:
===DELEGATE: AgentName | Task description===
Example:
===DELEGATE: Alias-frontend | Create index.html===
===DELEGATE: Atlas-CSS | Create styles.css===
Do NOT just describe what you would do — emit the markers.
Available agents: Alias-frontend, Atlas-CSS.`
          },
          {
            role: 'user',
            content: 'Delegate index.html to Alias-frontend and styles.css to Atlas-CSS.'
          }
        ],
        {
          role: 'director',
          maxTokens: 2048,
          temperature: 0.2
        }
      );
      extracted = extractDelegations({ content: retryRes.content, toolCalls: retryRes.toolCalls });
    }
    
    assert.ok(extracted.length >= 2, `Expected >=2 delegations from live LM Studio (2 attempts), got ${extracted.length} (reasoningLen=${liveRes.reasoning?.length || 0}, content=${JSON.stringify(liveRes.content)})`);
    assert.ok(extracted[0].source === 'tool_call' || extracted[0].source === 'marker', `Source must be tool_call or marker, got ${extracted[0].source}`);
    console.log(`✅ G8.2.3c: Живой LM Studio подтвердил делегирование (${extracted.length} делегатов, source=${extracted[0].source})`);
  } else {
    console.log('⏭️  G8.2.3c: LM Studio недоступен, живая проба пропущена');
  }

  console.log('Gate G8.2.3: PASSED');
}

main().catch((err) => {
  console.error('❌ Gate G8.2.3 FAILED:', err);
  process.exit(1);
});
