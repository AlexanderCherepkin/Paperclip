#!/usr/bin/env node
// tools/test-g8-vision.mjs — Gate G8.2.1: Vision QA для Atlas-CSS (Playwright + Qwen4 Vision)
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

import {
  buildVisionMessages,
  parseVisionVerdict,
  runVisionQa,
  DEFAULT_IMAGE_MIN_TOKENS
} from '../lib/visual-gate.mjs';

const ROOT_DIR = process.cwd();

function startMockServers() {
  const visionPayloads = [];
  let visionCallCount = 0;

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
      const userMsg = parsed.messages?.find((m) => m.role === 'user');
      const isVisionCall = Array.isArray(userMsg?.content);

      let replyText = '';
      if (isVisionCall) {
        visionCallCount++;
        visionPayloads.push(parsed);
        if (visionCallCount === 1) {
          replyText =
            'VERDICT: CHANGES_REQUESTED\n- Card container clips subtitle text at 390px mobile viewport\n- Increase padding and switch grid to single column on mobile';
        } else {
          replyText =
            'VERDICT: PASS\n- Desktop 1280x800 and mobile 390x844 layouts render cleanly without clipping or overlap';
        }
      } else if (/Fix the CSS defects reported by Vision QA/i.test(String(userMsg?.content || ''))) {
        replyText = [
          '===FILE===',
          'path: styles.css',
          'content:',
          'body { margin: 0; font-family: sans-serif; background: #0f172a; color: #f8fafc; }',
          '.card { max-width: 100%; padding: 16px; box-sizing: border-box; }',
          '===END_FILE==='
        ].join('\n');
      } else {
        // Initial Atlas-CSS pass
        replyText = [
          '===FILE===',
          'path: styles.css',
          'content:',
          'body { margin: 0; font-family: sans-serif; background: #0f172a; color: #f8fafc; }',
          '.card { width: 360px; padding: 12px; }',
          '===END_FILE==='
        ].join('\n');
      }

      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive'
      });
      const chunk1 = JSON.stringify({ choices: [{ delta: { content: replyText } }] });
      const chunk2 = JSON.stringify({
        choices: [{ delta: {} }],
        usage: { prompt_tokens: 1200, completion_tokens: 60 }
      });
      res.write(`data: ${chunk1}\n\n`);
      res.write(`data: ${chunk2}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    res.writeHead(404);
    res.end();
  });

  const comments = [];
  let issueStatus = 'todo';
  const cid = '26398ef0-b096-435c-83cb-e4cac51361ea';
  const agentId = 'f3b10c1d-e217-4939-aef2-cbd20e3a514e';
  const issueId = '88888888-1111-2222-3333-444444444444';

  const paperclipServer = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;

    if (req.url === `/api/companies/${cid}/agents`) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify([
          { id: agentId, name: 'Atlas-CSS', urlKey: 'atlas-css', role: 'general', status: 'idle' }
        ])
      );
      return;
    }
    if (req.url === `/api/agents/${agentId}`) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ id: agentId, name: 'Atlas-CSS', urlKey: 'atlas-css', role: 'general', status: 'idle' })
      );
      return;
    }
    if (req.url === `/api/issues/${issueId}` && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: issueId,
          identifier: 'G82-VIS-1',
          companyId: cid,
          title: 'Style landing page with Vision QA',
          description: 'Create styles.css for existing index.html',
          status: issueStatus,
          assigneeAgentId: agentId,
          createdByUserId: 'local-board',
          createdAt: new Date().toISOString()
        })
      );
      return;
    }
    if (req.url === `/api/issues/${issueId}/checkout` && req.method === 'POST') {
      issueStatus = 'in_progress';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === `/api/issues/${issueId}` && req.method === 'PATCH') {
      const patch = JSON.parse(body || '{}');
      if (patch.status) issueStatus = patch.status;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: issueId, status: issueStatus }));
      return;
    }
    if (req.url === `/api/issues/${issueId}/comments` && req.method === 'POST') {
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
          visionPayloads,
          comments,
          getStatus: () => issueStatus,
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
  console.log('  Gate G8.2.1 — Vision QA (Atlas-CSS) Verification');
  console.log('════════════════════════════════════════════════════');

  // 1. Unit check: buildVisionMessages (--image-min-tokens 1024) & parseVisionVerdict
  assert.equal(DEFAULT_IMAGE_MIN_TOKENS, 1024);
  const msgs = buildVisionMessages({
    screenshots: [
      { name: 'desktop', width: 1280, height: 800, base64: 'iVBORw0KGgo=' },
      { name: 'mobile', width: 390, height: 844, base64: 'iVBORw0KGgo=' }
    ],
    layoutMetrics: { desktop: { overflowX: 0 }, mobile: { overflowX: 0 } },
    imageMinTokens: 1024
  });
  const imageParts = msgs[1].content.filter((p) => p.type === 'image_url');
  assert.equal(imageParts.length, 2, 'must attach both desktop and mobile screenshots');
  assert.equal(imageParts[0].image_url.min_tokens, 1024, 'must enforce image_min_tokens=1024');
  assert.equal(imageParts[0].image_url.detail, 'high');

  const cr = parseVisionVerdict('VERDICT: CHANGES_REQUESTED\n- Header overlaps hero title');
  assert.equal(cr.verdict, 'CHANGES_REQUESTED');
  assert.equal(cr.defects.length, 1);

  const ps = parseVisionVerdict('VERDICT: PASS\n- All breakpoints aligned');
  assert.equal(ps.verdict, 'PASS');
  console.log('✅ G8.2.1a: Мультимодальный пейлоад (--image-min-tokens 1024, desktop+mobile) и парсер вердиктов проверены');

  // 2. Mutation: Playwright catches runtime pageerror BEFORE calling Vision VLM
  const tmpBadDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nexus-g8-bad-'));
  await fs.writeFile(
    path.join(tmpBadDir, 'index.html'),
    '<!doctype html><html><body><h1>Broken</h1><script>throw new Error("boom_runtime");</script></body></html>',
    'utf8'
  );
  let vlmCalledOnBroken = false;
  const badRes = await runVisionQa({
    workspaceDir: tmpBadDir,
    llmClient: {
      chat: async () => {
        vlmCalledOnBroken = true;
        return { content: 'VERDICT: PASS' };
      }
    }
  });
  assert.equal(badRes.ok, false);
  assert.equal(badRes.stage, 'playwright');
  assert.equal(vlmCalledOnBroken, false, 'Playwright must block runtime pageerror before invoking VLM');
  await fs.rm(tmpBadDir, { recursive: true, force: true });
  console.log('✅ G8.2.1b: Мутация pageerror перехвачена Playwright до расхода токенов VLM');

  // 3. E2E nexus-bridge.mjs one-shot Atlas-CSS: CHANGES_REQUESTED -> CSS self-fix -> PASS
  const wsDir = path.join(ROOT_DIR, 'workspace', 'G82-VIS-1');
  await fs.rm(wsDir, { recursive: true, force: true });
  await fs.mkdir(wsDir, { recursive: true });
  await fs.writeFile(
    path.join(wsDir, 'index.html'),
    '<!doctype html><html><head><link rel="stylesheet" href="styles.css"></head><body><main class="card"><h1>Nexus Vision</h1></main></body></html>',
    'utf8'
  );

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
          PAPERCLIP_AGENT_ID: 'f3b10c1d-e217-4939-aef2-cbd20e3a514e',
          PAPERCLIP_TASK_ID: '88888888-1111-2222-3333-444444444444',
          LM_STUDIO_URL: mock.llmUrl,
          NEXUS_VISION_QA: '1',
          NEXUS_VISION_MIN_TOKENS: '1024'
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

    assert.equal(exitCode, 0, 'Atlas-CSS run with Vision QA must exit 0');
    assert.equal(mock.visionPayloads.length, 2, 'must run initial Vision QA + post-fix Vision QA');
    assert.equal(mock.visionPayloads[0].messages[1].content[2].image_url.min_tokens, 1024);

    assert.ok(existsSync(path.join(wsDir, '.qa', 'desktop.actual.png')), 'desktop screenshot must exist');
    assert.ok(existsSync(path.join(wsDir, '.qa', 'mobile.actual.png')), 'mobile screenshot must exist');

    const finalCss = await fs.readFile(path.join(wsDir, 'styles.css'), 'utf8');
    assert.match(finalCss, /max-width:\s*100%/, 'CSS must contain the Vision-QA-guided fix');

    const qaComment = mock.comments.find((c) => /Vision QA Report/i.test(c.body));
    assert.ok(qaComment, 'Vision QA report comment must be posted');
    assert.match(qaComment.body, /VERDICT:\s*PASS/);

    console.log('✅ G8.2.1c: E2E Atlas-CSS прошёл цикл CHANGES_REQUESTED → автоправка CSS → PASS (desktop+mobile PNG)');
    console.log('Gate G8.2.1: PASSED');
  } finally {
    mock.close();
    await fs.rm(wsDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('❌ Gate G8.2.1 FAILED:', err);
  process.exit(1);
});
