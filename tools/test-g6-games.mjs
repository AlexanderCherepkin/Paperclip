#!/usr/bin/env node
// tools/test-g6-games.mjs — Gate G6.2.1: Dedicated Games-Engineer Role, Skill & E2E Delegation

import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

import { RoleManager } from '../lib/roles.mjs';

const ROOT_DIR = process.cwd();
const LIVE_PAPERCLIP = process.env.PAPERCLIP_API_URL || 'http://127.0.0.1:3100';
const CID = process.env.PAPERCLIP_COMPANY_ID || '26398ef0-b096-435c-83cb-e4cac51361ea';
const DIRECTOR_ID = 'dcfe43b4-af85-46c3-88b9-b8bd1607f74d';
const SPAWN_TIMEOUT_MS = Number(process.env.G6_SPAWN_TIMEOUT_MS || 25000);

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

function createMockPaperclip(agentsList) {
  const issues = new Map();
  let seq = 200;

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
        return send(200, agentsList);
      }
      if (method === 'GET' && p.startsWith('/api/agents/')) {
        const id = p.split('/').pop();
        const agent = agentsList.find((a) => a.id === id || a.urlKey === id);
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
        const id = `issue-games-${seq}`;
        const created = {
          id,
          identifier: `NEX-GM-${seq}`,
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
    async start() {
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      const { port } = server.address();
      return `http://127.0.0.1:${port}`;
    }
  };
}

function createMockLmStudio() {
  const capturedSystems = [];

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const p = url.pathname;

    if (req.method === 'GET' && p.endsWith('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        models: [{ key: 'my models', id: 'my models', loaded_instances: [{ id: 'inst-gm' }] }],
        data: [{ id: 'my models' }]
      }));
    }

    if (req.method === 'POST' && p.endsWith('/models/load')) {
      await readJsonBody(req);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ instance_id: 'inst-gm' }));
    }

    if (req.method === 'POST' && p.endsWith('/chat/completions')) {
      const body = await readJsonBody(req);
      const sysMsg = (body.messages || []).find((m) => m.role === 'system')?.content || '';
      capturedSystems.push(sysMsg);

      let replyText;
      if (sysMsg.includes('role: director')) {
        replyText = [
          'Делегирую разработку аркадной игры Orbit Runner выделенному Games-Engineer.',
          '===DELEGATE: Games-Engineer | Создать аркадную игру Orbit Runner на Phaser 3 со сценами MenuScene и GameScene==='
        ].join('\n');
      } else {
        replyText = [
          '===FILE===',
          'path: index.html',
          'content:',
          '<!DOCTYPE html>',
          '<html lang="ru">',
          '<head>',
          '  <meta charset="UTF-8" />',
          '  <meta name="viewport" content="width=device-width, initial-scale=1.0" />',
          '  <title>Orbit Runner — Phaser 3</title>',
          '  <script src="https://cdn.jsdelivr.net/npm/phaser@3.80.1/dist/phaser.min.js"></script>',
          '</head>',
          '<body>',
          '  <div id="app"></div>',
          '  <script type="module" src="src/main.js"></script>',
          '</body>',
          '</html>',
          '===END_FILE===',
          '===FILE===',
          'path: src/scenes/MenuScene.js',
          'content:',
          'export class MenuScene extends Phaser.Scene {',
          '  constructor() { super("MenuScene"); }',
          '  create() {',
          '    this.add.text(240, 260, "ORBIT RUNNER — CLICK TO START", { fontSize: "20px", color: "#38bdf8" });',
          '    this.input.once("pointerdown", () => this.scene.start("GameScene"));',
          '  }',
          '}',
          '===END_FILE===',
          '===FILE===',
          'path: src/scenes/GameScene.js',
          'content:',
          'export class GameScene extends Phaser.Scene {',
          '  constructor() { super("GameScene"); }',
          '  create() {',
          '    const g = this.make.graphics({ x: 0, y: 0, add: false });',
          '    g.fillStyle(0x22d3ee, 1);',
          '    g.fillCircle(16, 16, 16);',
          '    g.generateTexture("orb", 32, 32);',
          '    this.player = this.physics.add.sprite(400, 300, "orb");',
          '  }',
          '}',
          '===END_FILE===',
          '===FILE===',
          'path: src/main.js',
          'content:',
          'import { MenuScene } from "./scenes/MenuScene.js";',
          'import { GameScene } from "./scenes/GameScene.js";',
          'new Phaser.Game({',
          '  type: Phaser.AUTO,',
          '  parent: "app",',
          '  width: 800,',
          '  height: 600,',
          '  scale: { mode: Phaser.Scale.FIT, autoCenter: Phaser.Scale.CENTER_BOTH },',
          '  physics: { default: "arcade" },',
          '  scene: [MenuScene, GameScene]',
          '});',
          '===END_FILE===',
          '===FILE===',
          'path: README.md',
          'content:',
          '# Orbit Runner',
          'Игра на Phaser 3 со сценами MenuScene и GameScene.',
          '===END_FILE==='
        ].join('\n');
      }

      if (body.stream) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive'
        });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: replyText } }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: replyText } }] }));
      }
      return;
    }

    res.writeHead(404);
    res.end();
  });

  return {
    server,
    capturedSystems,
    async start() {
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      const { port } = server.address();
      return `http://127.0.0.1:${port}/v1`;
    }
  };
}

async function main() {
  console.log('════════════════════════════════════════════════════');
  console.log('  Gate G6.2.1 — Dedicated Games-Engineer Verification');
  console.log('════════════════════════════════════════════════════');

  const memoryPath = path.join(ROOT_DIR, 'workspace', 'MEMORY.md');
  const memoryExisted = existsSync(memoryPath);
  const originalMemory = memoryExisted ? await fs.readFile(memoryPath, 'utf8') : null;
  const gameDir = path.join(ROOT_DIR, 'workspace', 'NEX-G6-GAMES');

  let paperclip;
  let lmStudio;

  try {
    // 1. Check live Paperclip registration + RoleManager + skill budget
    const skillRaw = await fs.readFile(path.join(ROOT_DIR, 'skills', 'universal-game-architect', 'SKILL.md'), 'utf8');
    assert.ok(skillRaw.length > 500 && skillRaw.length <= 8750, `SKILL.md chars ${skillRaw.length} must be <= 8750`);

    const agentsRes = await fetch(`${LIVE_PAPERCLIP}/api/companies/${CID}/agents`);
    assert.equal(agentsRes.ok, true, 'Live Paperclip must be reachable');
    const liveAgents = await agentsRes.json();
    const gamesAgent = liveAgents.find((a) => a.urlKey === 'games-engineer' || a.name === 'Games-Engineer');
    assert.ok(gamesAgent, 'Games-Engineer must exist in live Paperclip');
    assert.equal(gamesAgent.status, 'idle', `Games-Engineer status must be idle, got ${gamesAgent.status}`);
    assert.equal(gamesAgent.reportsTo, DIRECTOR_ID, 'Games-Engineer must report to Alias-Director-General');
    assert.equal(gamesAgent.runtimeConfig?.heartbeat?.maxConcurrentRuns, 1, 'Games-Engineer maxConcurrentRuns must be 1');

    const rm = new RoleManager({ baseUrl: LIVE_PAPERCLIP, agentId: gamesAgent.id, rootDir: ROOT_DIR });
    const ctx = await rm.getRoleContext();
    assert.equal(ctx.role, 'games-engineer');
    assert.equal(ctx.skillKey, 'universal-game-architect');
    assert.equal(ctx.privileges.canWriteFiles, true);
    assert.equal(ctx.privileges.canCreateIssues, false);
    assert.match(ctx.skillContent, /Phaser 3/);
    console.log('✅ G6.2.1a: Games-Engineer активен в Paperclip (idle, maxRuns=1, 1 скилл <= 2500 токенов)');

    // 2. E2E Delegation: Director -> Games-Engineer
    paperclip = createMockPaperclip(liveAgents);
    lmStudio = createMockLmStudio();
    const paperclipUrl = await paperclip.start();
    const llmUrl = await lmStudio.start();

    const parentIssue = {
      id: 'issue-g6-games-parent',
      identifier: 'NEX-G6-GAMES',
      companyId: CID,
      title: 'Аркадная игра Orbit Runner (Phaser 3)',
      description: 'Создать мини-игру Orbit Runner со сценами MenuScene и GameScene.',
      status: 'todo',
      assigneeAgentId: DIRECTOR_ID,
      parentId: null,
      createdAt: new Date().toISOString()
    };
    paperclip.issues.set(parentIssue.id, parentIssue);

    const dirRes = await spawnOneShotBridge({ paperclipUrl, llmUrl, agentId: DIRECTOR_ID, taskId: parentIssue.id });
    assert.equal(dirRes.code, 0, `Director run failed:\n${dirRes.stderr}`);
    assert.equal(parentIssue.status, 'in_review');

    const children = Array.from(paperclip.issues.values()).filter((i) => i.parentId === parentIssue.id);
    assert.equal(children.length, 1, 'Director must create 1 child issue');
    assert.equal(children[0].assigneeAgentId, gamesAgent.id, 'Child issue must be assigned to Games-Engineer');

    const childRes = await spawnOneShotBridge({ paperclipUrl, llmUrl, agentId: gamesAgent.id, taskId: children[0].id });
    assert.equal(childRes.code, 0, `Games-Engineer run failed:\n${childRes.stderr}`);
    assert.equal(children[0].status, 'done');

    const gamesSysPrompt = lmStudio.capturedSystems[1] || '';
    assert.match(gamesSysPrompt, /Active skill: universal-game-architect/);
    assert.match(gamesSysPrompt, /MenuScene/);

    for (const rel of ['index.html', 'src/main.js', 'src/scenes/MenuScene.js', 'src/scenes/GameScene.js', 'README.md']) {
      assert.equal(existsSync(path.join(gameDir, rel)), true, `Missing game artifact: ${rel}`);
    }
    console.log('✅ G6.2.1b: Маршрутизация Director -> Games-Engineer (universal-game-architect) и генерация сцен прошли E2E');
    console.log('Gate G6.2.1: PASSED');
  } finally {
    await closeServerCleanly(paperclip?.server);
    await closeServerCleanly(lmStudio?.server);
    await fs.rm(gameDir, { recursive: true, force: true }).catch(() => {});
    if (memoryExisted && originalMemory !== null) {
      await fs.writeFile(memoryPath, originalMemory, 'utf8').catch(() => {});
    } else if (!memoryExisted && existsSync(memoryPath)) {
      await fs.rm(memoryPath, { force: true }).catch(() => {});
    }
  }
}

main().catch((err) => {
  console.error('❌ Gate G6.2.1 FAILED:', err);
  process.exit(1);
});
