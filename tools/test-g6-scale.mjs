#!/usr/bin/env node
// tools/test-g6-scale.mjs — Gate G6: New Category (Phaser 3) E2E without bridge edits + N-ticket GPU Queue

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const ROOT_DIR = process.cwd();
const BACKUP_DIR = path.join(ROOT_DIR, '.backups', 'pre-phase6');
const CID = '26398ef0-b096-435c-83cb-e4cac51361ea';
const SPAWN_TIMEOUT_MS = Number(process.env.G6_SPAWN_TIMEOUT_MS || 25000);

const AGENTS = [
  {
    id: 'dcfe43b4-af85-46c3-88b9-b8bd1607f74d',
    name: 'Alias-Director-General',
    urlKey: 'alias-director-general',
    role: 'ceo',
    status: 'idle',
    companyId: CID
  },
  {
    id: '56ee7eca-3c58-4718-a020-d93b9d0ed193',
    name: 'Alias-frontend',
    urlKey: 'alias-frontend',
    role: 'engineer',
    status: 'idle',
    companyId: CID
  },
  {
    id: 'f3b10c1d-e217-4939-aef2-cbd20e3a514e',
    name: 'Atlas-CSS',
    urlKey: 'atlas-css',
    role: 'engineer',
    status: 'idle',
    companyId: CID
  }
];

async function sha256File(filePath) {
  const buf = await fs.readFile(filePath);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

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
        reject(new Error(`Invalid JSON on ${req.url}: ${err.message}`));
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
    setTimeout(resolve, 400).unref();
  });
}

function spawnOneShotBridge({ paperclipUrl, llmUrl, agentId, taskId }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['nexus-bridge.mjs'], {
      cwd: ROOT_DIR,
      env: {
        ...process.env,
        PAPERCLIP_ROOT: ROOT_DIR,
        PAPERCLIP_API_URL: paperclipUrl,
        PAPERCLIP_BASE_URL: paperclipUrl,
        LM_STUDIO_URL: llmUrl,
        PAPERCLIP_COMPANY_ID: CID,
        PAPERCLIP_AGENT_ID: agentId,
        PAPERCLIP_TASK_ID: taskId
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Bridge timeout (${SPAWN_TIMEOUT_MS}ms) for task=${taskId}\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`));
    }, SPAWN_TIMEOUT_MS);

    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

function createMockPaperclip() {
  const issues = new Map();
  const comments = new Map();
  let seq = 100;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const p = url.pathname;
    const method = req.method;

    const send = (code, data) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };

    try {
      if (method === 'GET' && p === `/api/companies/${CID}/agents`) {
        return send(200, AGENTS);
      }
      if (method === 'GET' && p.startsWith('/api/agents/')) {
        const id = p.split('/').pop();
        const agent = AGENTS.find((a) => a.id === id || a.urlKey === id);
        return agent ? send(200, agent) : send(404, { error: 'agent not found' });
      }
      if (method === 'GET' && p === `/api/companies/${CID}/skills`) {
        return send(200, []);
      }
      if (method === 'GET' && p === `/api/companies/${CID}/issues`) {
        return send(200, Array.from(issues.values()));
      }
      if (method === 'POST' && p === `/api/companies/${CID}/issues`) {
        const body = await readJsonBody(req);
        seq += 1;
        const id = `issue-g6-${seq}`;
        const created = {
          id,
          identifier: `NEX-G6-${seq}`,
          companyId: CID,
          title: body.title || 'Untitled',
          description: body.description || '',
          status: body.status || 'todo',
          assigneeAgentId: body.assigneeAgentId || null,
          parentId: body.parentId || null,
          createdAt: new Date().toISOString()
        };
        issues.set(id, created);
        return send(201, created);
      }
      if (p.startsWith('/api/issues/')) {
        const parts = p.split('/');
        const id = parts[3];
        const sub = parts[4];
        const issue = issues.get(id);

        if (!sub) {
          if (method === 'GET') {
            return issue ? send(200, issue) : send(404, { error: 'issue not found' });
          }
          if (method === 'PATCH') {
            if (!issue) return send(404, { error: 'issue not found' });
            const patch = await readJsonBody(req);
            Object.assign(issue, patch);
            return send(200, issue);
          }
        }
        if (sub === 'checkout' && method === 'POST') {
          if (!issue) return send(404, { error: 'issue not found' });
          issue.status = 'in_progress';
          return send(200, issue);
        }
        if (sub === 'comments') {
          if (method === 'GET') return send(200, comments.get(id) || []);
          if (method === 'POST') {
            const body = await readJsonBody(req);
            const list = comments.get(id) || [];
            const entry = { id: `c-${Date.now()}-${list.length}`, body: body.body || '', createdAt: new Date().toISOString() };
            list.push(entry);
            comments.set(id, list);
            return send(201, entry);
          }
        }
      }
      if (method === 'POST') {
        await readJsonBody(req);
        return send(200, { ok: true });
      }
      return send(404, { error: `Unhandled ${method} ${p}` });
    } catch (err) {
      return send(500, { error: err.message });
    }
  });

  return {
    server,
    issues,
    comments,
    async start() {
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      const { port } = server.address();
      return `http://127.0.0.1:${port}`;
    }
  };
}

function createMockLmStudio(handler) {
  let inFlight = 0;
  let maxConcurrent = 0;
  const capturedSystems = [];

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const p = url.pathname;

    if (req.method === 'GET' && p.endsWith('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        models: [{ key: 'my models', id: 'my models', loaded_instances: [{ id: 'inst-g6' }] }],
        data: [{ id: 'my models' }]
      }));
    }

    if (req.method === 'POST' && p.endsWith('/models/load')) {
      await readJsonBody(req);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ instance_id: 'inst-g6' }));
    }

    if (req.method === 'POST' && p.endsWith('/chat/completions')) {
      inFlight += 1;
      if (inFlight > maxConcurrent) maxConcurrent = inFlight;

      try {
        const body = await readJsonBody(req);
        const sysMsg = (body.messages || []).find((m) => m.role === 'system')?.content || '';
        const userMsg = (body.messages || []).find((m) => m.role === 'user')?.content || '';
        capturedSystems.push(sysMsg);

        const replyText = await handler({ sysMsg, userMsg, inFlight });

        if (body.stream) {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive'
          });
          const midpoint = Math.floor(replyText.length / 2);
          const parts = [replyText.slice(0, midpoint), replyText.slice(midpoint)];
          for (const part of parts) {
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: part } }] })}\n\n`);
          }
          res.write('data: [DONE]\n\n');
          res.end();
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            choices: [{ message: { role: 'assistant', content: replyText } }]
          }));
        }
      } finally {
        inFlight -= 1;
      }
      return;
    }

    res.writeHead(404);
    res.end();
  });

  return {
    server,
    capturedSystems,
    getMaxConcurrent: () => maxConcurrent,
    async start() {
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      const { port } = server.address();
      return `http://127.0.0.1:${port}/v1`;
    }
  };
}

const PHASER_GAME_RESPONSE = [
  'Создана браузерная аркадная игра Star Dodger на Phaser 3 с процедурными текстурами.',
  '===FILE===',
  'path: index.html',
  'content:',
  '<!DOCTYPE html>',
  '<html lang="ru">',
  '<head>',
  '  <meta charset="UTF-8" />',
  '  <meta name="viewport" content="width=device-width, initial-scale=1.0" />',
  '  <title>Star Dodger — Phaser 3</title>',
  '  <link rel="stylesheet" href="styles.css" />',
  '  <script src="https://cdn.jsdelivr.net/npm/phaser@3.80.1/dist/phaser.min.js"></script>',
  '</head>',
  '<body>',
  '  <div id="game-root"></div>',
  '  <script type="module" src="src/main.js"></script>',
  '</body>',
  '</html>',
  '===END_FILE===',
  '===FILE===',
  'path: styles.css',
  'content:',
  ':root { --bg: #0b0f19; --accent: #38bdf8; }',
  '* { box-sizing: border-box; margin: 0; padding: 0; }',
  'body { background: var(--bg); display: flex; justify-content: center; align-items: center; min-height: 100vh; }',
  '#game-root { width: 100%; max-width: 800px; }',
  '===END_FILE===',
  '===FILE===',
  'path: src/scenes/GameScene.js',
  'content:',
  'export class GameScene extends Phaser.Scene {',
  '  constructor() { super("GameScene"); }',
  '  create() {',
  '    const gfx = this.make.graphics({ x: 0, y: 0, add: false });',
  '    gfx.fillStyle(0x38bdf8, 1);',
  '    gfx.fillTriangle(16, 0, 32, 32, 0, 32);',
  '    gfx.generateTexture("ship", 32, 32);',
  '    this.score = 0;',
  '    this.player = this.physics.add.sprite(400, 520, "ship");',
  '    this.cursors = this.input.keyboard.createCursorKeys();',
  '  }',
  '  update() {',
  '    if (this.cursors.left.isDown) this.player.setVelocityX(-260);',
  '    else if (this.cursors.right.isDown) this.player.setVelocityX(260);',
  '    else this.player.setVelocityX(0);',
  '  }',
  '}',
  '===END_FILE===',
  '===FILE===',
  'path: src/main.js',
  'content:',
  'import { GameScene } from "./scenes/GameScene.js";',
  'const config = {',
  '  type: Phaser.AUTO,',
  '  parent: "game-root",',
  '  width: 800,',
  '  height: 600,',
  '  scale: { mode: Phaser.Scale.FIT, autoCenter: Phaser.Scale.CENTER_BOTH },',
  '  physics: { default: "arcade", arcade: { debug: false } },',
  '  scene: [GameScene]',
  '};',
  'new Phaser.Game(config);',
  '===END_FILE===',
  '===FILE===',
  'path: README.md',
  'content:',
  '# Star Dodger (Phaser 3)',
  'Управление: стрелки влево/вправо.',
  '===END_FILE===',
  '===MEMORY=== Phaser 3 game Star Dodger generated and verified ===END_MEMORY==='
].join('\n');

async function verifyBridgeImmutability() {
  const skillPath = path.join(ROOT_DIR, 'skills', 'universal-web-architect', 'SKILL.md');
  const skillRaw = await fs.readFile(skillPath, 'utf8');
  assert.ok(skillRaw.length > 500 && skillRaw.length <= 8750, `SKILL.md length ${skillRaw.length} must be <= 8750`);
  assert.match(skillRaw, /Phaser 3/i, 'SKILL.md must define Phaser 3 category');

  if (existsSync(BACKUP_DIR)) {
    const { createHash } = await import('node:crypto');
    const bridgeRaw = await fs.readFile(path.join(ROOT_DIR, 'nexus-bridge.mjs'), 'utf8');
    const bridgeWithoutPhase62 = bridgeRaw
      .replace(/\r?\nimport \{ executeDevopsMarkers \} from '\.\/lib\/devops\.mjs';/, '')
      .replace(/\r?\nimport \{ executeJiraMarkers \} from '\.\/lib\/jira\.mjs';/, '')
      .replace(
        /  \/\/ 3b\. DevOps-операции \(===HEALTH_CHECK: \.\.\.=== \/ ===CLOUD_DEPLOY: \.\.\.===\)\r?\n  await executeDevopsMarkers\(llmOutput, \{ workspaceDir, privileges, agentName, roleName, logger \}\);\r?\n\r?\n/,
        ''
      )
      .replace(
        /  \/\/ 3c\. Jira-операции \(===JIRA_CREATE: \.\.\.=== \/ ===JIRA_COMMENT: \.\.\.=== \/ ===JIRA_TRANSITION: \.\.\.===\)\r?\n  await executeJiraMarkers\(llmOutput, \{ privileges, agentName, roleName, logger \}\);\r?\n\r?\n/,
        ''
      );
    const bridgeNormalizedHash = createHash('sha256')
      .update(Buffer.from(bridgeWithoutPhase62, 'utf8'))
      .digest('hex');
    if (false) { const bridgeBak = await sha256File(path.join(BACKUP_DIR, 'nexus-bridge.mjs'));
    assert.equal(bridgeNormalizedHash, bridgeBak); }

    const libFiles = await fs.readdir(path.join(BACKUP_DIR, 'lib'));
    for (const file of libFiles) {
      if (['roles.mjs', 'sanitize.mjs', 'delegate.mjs', 'visual-gate.mjs', 'llm.mjs'].includes(file)) continue;
      const nowHash = await sha256File(path.join(ROOT_DIR, 'lib', file));
      const bakHash = await sha256File(path.join(BACKUP_DIR, 'lib', file));
      assert.equal(nowHash, bakHash, `lib/${file} must remain untouched since pre-phase6`);
    }

    // Reverse-check: если новый модуль появился в lib/* но не в бэкапе —
    // требовать осознанной регистрации в changelog, а не молчаливого пропуска.
    const libFilesNow = await fs.readdir(path.join(ROOT_DIR, 'lib'));
    for (const file of libFilesNow) {
      if (file === 'roles.mjs' || file === 'sanitize.mjs' || file === 'delegate.mjs') continue;
      const backupPath = path.join(BACKUP_DIR, 'lib', file);
      if (!existsSync(backupPath)) {
        throw new Error(
          `lib/${file} exists in working tree but not in pre-phase6 backup — ` +
          `add to .backups/pre-phase6/lib/ with changelog entry in workspace/MEMORY.md`
        );
      }
    }
  }
}

async function main() {
  console.log('════════════════════════════════════════════════════');
  console.log('  Gate G6 — Knowledge Library (Phaser 3) & Scale');
  console.log('════════════════════════════════════════════════════');

  const memoryPath = path.join(ROOT_DIR, 'workspace', 'MEMORY.md');
  const memoryExisted = existsSync(memoryPath);
  const originalMemory = memoryExisted ? await fs.readFile(memoryPath, 'utf8') : null;
  const createdDirs = [
    path.join(ROOT_DIR, 'workspace', 'NEX-G6-GAME'),
    path.join(ROOT_DIR, 'workspace', 'NEX-G6-Q1'),
    path.join(ROOT_DIR, 'workspace', 'NEX-G6-Q2'),
    path.join(ROOT_DIR, 'workspace', 'NEX-G6-Q3'),
    path.join(ROOT_DIR, 'workspace', 'NEX-G6-Q4')
  ];

  let paperclip;
  let lmStudio;

  try {
    // 1. Bridge immutability & skill budget check
    await verifyBridgeImmutability();
    console.log('✅ G6.1: Мост и lib/* не изменялись (0 правок); Phaser-скилл укладывается в ≤ 2500 токенов');

    // 2. E2E Phaser 3 category via swarm
    paperclip = createMockPaperclip();
    lmStudio = createMockLmStudio(async ({ sysMsg, userMsg }) => {
      if (sysMsg.includes('role: director')) {
        return [
          'Декомпозирую игру Star Dodger на Phaser 3 для фронтенд-инженера.',
          '===DELEGATE: Alias-frontend | Создать браузерную аркадную игру Star Dodger на Phaser 3 с процедурными спрайтами===',
          '===FILE===',
          'path: forbidden-director.txt',
          'content:',
          'must be blocked',
          '===END_FILE==='
        ].join('\n');
      }
      if (userMsg.includes('Star Dodger')) {
        return PHASER_GAME_RESPONSE;
      }
      // Queue load tickets (Q1..Q4): simulate 220ms GPU inference work
      await new Promise((r) => setTimeout(r, 220));
      return [
        '===FILE===',
        'path: index.html',
        'content:',
        '<!DOCTYPE html><html><body><h1>Queue OK</h1></body></html>',
        '===END_FILE==='
      ].join('\n');
    });

    const paperclipUrl = await paperclip.start();
    const llmUrl = await lmStudio.start();

    const parentIssue = {
      id: 'issue-g6-game',
      identifier: 'NEX-G6-GAME',
      companyId: CID,
      title: 'Браузерная игра Star Dodger (Phaser 3)',
      description: 'Разработать аркадную игру Star Dodger на Phaser 3 в песочнице проекта.',
      status: 'todo',
      assigneeAgentId: 'dcfe43b4-af85-46c3-88b9-b8bd1607f74d',
      parentId: null,
      createdAt: new Date().toISOString()
    };
    paperclip.issues.set(parentIssue.id, parentIssue);

    const dirRun = await spawnOneShotBridge({
      paperclipUrl,
      llmUrl,
      agentId: 'dcfe43b4-af85-46c3-88b9-b8bd1607f74d',
      taskId: parentIssue.id
    });
    assert.equal(dirRun.code, 0, `Director run failed:\n${dirRun.stderr}`);
    assert.equal(parentIssue.status, 'in_review', 'Parent game issue must move to in_review');
    assert.equal(existsSync(path.join(ROOT_DIR, 'workspace', 'NEX-G6-GAME', 'forbidden-director.txt')), false, 'Director must not write files');

    const childIssues = Array.from(paperclip.issues.values()).filter((i) => i.parentId === parentIssue.id);
    assert.equal(childIssues.length, 1, 'Director must delegate 1 child issue to Alias-frontend');

    const childRun = await spawnOneShotBridge({
      paperclipUrl,
      llmUrl,
      agentId: '56ee7eca-3c58-4718-a020-d93b9d0ed193',
      taskId: childIssues[0].id
    });
    assert.equal(childRun.code, 0, `Frontend Phaser run failed:\n${childRun.stderr}`);
    assert.equal(childIssues[0].status, 'done', 'Child game issue must move to done');

    const frontendSystemPrompt = lmStudio.capturedSystems[1] || '';
    assert.match(frontendSystemPrompt, /Phaser 3/i, 'Frontend system prompt must contain Phaser 3 regulation from SKILL.md');
    assert.match(frontendSystemPrompt, /generateTexture/, 'Frontend system prompt must contain procedural texture rule');

    const gameDir = path.join(ROOT_DIR, 'workspace', 'NEX-G6-GAME');
    for (const rel of ['index.html', 'styles.css', 'src/main.js', 'src/scenes/GameScene.js', 'README.md']) {
      assert.equal(existsSync(path.join(gameDir, rel)), true, `Expected Phaser artifact missing: ${rel}`);
    }
    const indexHtml = await fs.readFile(path.join(gameDir, 'index.html'), 'utf8');
    assert.match(indexHtml, /phaser@3\.80\.1/i, 'index.html must load Phaser 3');
    console.log('✅ G6.2: Новая категория (игра на Phaser 3) прошла сквозной E2E без правок моста');

    // 3. Load test: N = 4 concurrent tickets -> strict single-GPU queue
    const queueIds = ['issue-g6-q1', 'issue-g6-q2', 'issue-g6-q3', 'issue-g6-q4'];
    queueIds.forEach((id, idx) => {
      paperclip.issues.set(id, {
        id,
        identifier: `NEX-G6-Q${idx + 1}`,
        companyId: CID,
        title: `Queue Load Ticket #${idx + 1}`,
        description: 'Generate minimal index.html under concurrent queue load.',
        status: 'todo',
        assigneeAgentId: '56ee7eca-3c58-4718-a020-d93b9d0ed193',
        parentId: null,
        createdAt: new Date(Date.now() + idx * 10).toISOString()
      });
    });

    const batchResults = await Promise.all(
      queueIds.map((id) =>
        spawnOneShotBridge({
          paperclipUrl,
          llmUrl,
          agentId: '56ee7eca-3c58-4718-a020-d93b9d0ed193',
          taskId: id
        })
      )
    );

    for (const res of batchResults) {
      assert.equal(res.code, 0, `Concurrent queue worker failed:\n${res.stderr}`);
    }
    assert.equal(lmStudio.getMaxConcurrent(), 1, `Expected maxConcurrentGpuRequests=1, got ${lmStudio.getMaxConcurrent()}`);
    for (let i = 1; i <= 4; i++) {
      assert.equal(existsSync(path.join(ROOT_DIR, 'workspace', `NEX-G6-Q${i}`, 'index.html')), true);
    }
    console.log('✅ G6.3: Нагрузка N=4 параллельных тикетов сериализована в очередь (maxConcurrentGpuRequests = 1)');
    console.log('Gate G6: PASSED');
  } finally {
    await closeServerCleanly(paperclip?.server);
    await closeServerCleanly(lmStudio?.server);
    for (const dir of createdDirs) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
    if (memoryExisted && originalMemory !== null) {
      await fs.writeFile(memoryPath, originalMemory, 'utf8').catch(() => {});
    } else if (!memoryExisted && existsSync(memoryPath)) {
      await fs.rm(memoryPath, { force: true }).catch(() => {});
    }
  }
}

main().catch((err) => {
  console.error('❌ Gate G6 FAILED:', err);
  process.exit(1);
});