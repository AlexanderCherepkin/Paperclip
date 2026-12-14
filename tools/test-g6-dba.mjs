#!/usr/bin/env node
// tools/test-g6-dba.mjs — Gate G6.2.2: Deepened DBA Skill, Idempotent Migrations, RLS & Secret Guard

import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

import { RoleManager } from '../lib/roles.mjs';
import { applySupabaseMigration, CloudDeployError } from '../lib/cloud-deploy.mjs';
import { safeWrite, SafeWriteError } from '../lib/files.mjs';

const ROOT_DIR = process.cwd();
const LIVE_PAPERCLIP = process.env.PAPERCLIP_API_URL || 'http://127.0.0.1:3100';
const CID = process.env.PAPERCLIP_COMPANY_ID || '26398ef0-b096-435c-83cb-e4cac51361ea';
const DIRECTOR_ID = 'dcfe43b4-af85-46c3-88b9-b8bd1607f74d';
const BOT_ENGINEER_ID = '82fa7f23-de75-4e82-8426-f0c4f030270f';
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
  let seq = 300;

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
        const id = `issue-dba-${seq}`;
        const created = {
          id,
          identifier: `NEX-DBA-${seq}`,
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
        models: [{ key: 'my models', id: 'my models', loaded_instances: [{ id: 'inst-dba' }] }],
        data: [{ id: 'my models' }]
      }));
    }

    if (req.method === 'POST' && p.endsWith('/models/load')) {
      await readJsonBody(req);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ instance_id: 'inst-dba' }));
    }

    if (req.method === 'POST' && p.endsWith('/chat/completions')) {
      const body = await readJsonBody(req);
      const sysMsg = (body.messages || []).find((m) => m.role === 'system')?.content || '';
      capturedSystems.push(sysMsg);

      let replyText;
      if (sysMsg.includes('role: director')) {
        replyText = [
          'Делегирую проектирование схемы БД PostgreSQL/Supabase и Telegram-бота инженеру Backend-Bot-Engineer.',
          '===DELEGATE: Backend-Bot-Engineer | Спроектировать идемпотентную SQL-миграцию Supabase с RLS и Telegram-бота учёта заявок==='
        ].join('\n');
      } else {
        replyText = [
          '===FILE===',
          'path: migrations/001_init_schema.sql',
          'content:',
          'BEGIN;',
          'CREATE TABLE IF NOT EXISTS public.bot_users (',
          '  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),',
          '  telegram_id bigint NOT NULL UNIQUE,',
          '  username text,',
          '  created_at timestamptz NOT NULL DEFAULT now()',
          ');',
          'CREATE TABLE IF NOT EXISTS public.tickets (',
          '  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),',
          '  user_id uuid NOT NULL REFERENCES public.bot_users(id) ON DELETE CASCADE,',
          '  status text NOT NULL DEFAULT \'open\' CHECK (status IN (\'open\', \'closed\')),',
          '  payload jsonb NOT NULL DEFAULT \'{}\'::jsonb,',
          '  created_at timestamptz NOT NULL DEFAULT now()',
          ');',
          'CREATE INDEX IF NOT EXISTS idx_tickets_user_id ON public.tickets(user_id);',
          'CREATE INDEX IF NOT EXISTS idx_tickets_status_created ON public.tickets(status, created_at DESC);',
          'ALTER TABLE public.bot_users ENABLE ROW LEVEL SECURITY;',
          'ALTER TABLE public.tickets ENABLE ROW LEVEL SECURITY;',
          'DROP POLICY IF EXISTS service_role_all_tickets ON public.tickets;',
          'CREATE POLICY service_role_all_tickets ON public.tickets FOR ALL TO service_role USING (true) WITH CHECK (true);',
          'COMMIT;',
          '-- DOWN: DROP TABLE IF EXISTS public.tickets; DROP TABLE IF EXISTS public.bot_users;',
          '===END_FILE===',
          '===FILE===',
          'path: bot.py',
          'content:',
          'import os',
          'import asyncio',
          'import asyncpg',
          '',
          'UPSERT_USER_SQL = """',
          'INSERT INTO public.bot_users (telegram_id, username)',
          'VALUES ($1, $2)',
          'ON CONFLICT (telegram_id) DO UPDATE SET username = EXCLUDED.username',
          'RETURNING id;',
          '"""',
          '',
          'async def init_pool():',
          '    dsn = os.environ["DATABASE_URL"]',
          '    return await asyncpg.create_pool(dsn=dsn, min_size=1, max_size=5)',
          '',
          'if __name__ == "__main__":',
          '    print("Bot DBA worker ready")',
          '===END_FILE===',
          '===FILE===',
          'path: .env.example',
          'content:',
          'BOT_TOKEN=replace_me',
          'DATABASE_URL=postgresql://user:pass@localhost:5432/nexus_bot',
          'SUPABASE_URL=https://example.supabase.co',
          'SUPABASE_SERVICE_ROLE_KEY=replace_me',
          '===END_FILE===',
          '===FILE===',
          'path: README.md',
          'content:',
          '# CRM Bot + PostgreSQL/Supabase Schema',
          'Примените `migrations/001_init_schema.sql` и задайте переменные из `.env.example`.',
          '===END_FILE===',
          '===MEMORY=== Спроектирована схема bot_users + tickets с индексами, RLS и идемпотентной миграцией ===END_MEMORY==='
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
  console.log('  Gate G6.2.2 — Deepened DBA Skill & Migrations');
  console.log('════════════════════════════════════════════════════');

  const memoryPath = path.join(ROOT_DIR, 'workspace', 'MEMORY.md');
  const memoryExisted = existsSync(memoryPath);
  const originalMemory = memoryExisted ? await fs.readFile(memoryPath, 'utf8') : null;
  const dbaDir = path.join(ROOT_DIR, 'workspace', 'NEX-G6-DBA');

  let paperclip;
  let lmStudio;

  try {
    // 1. Skill budget + RoleManager verification
    const skillPath = path.join(ROOT_DIR, 'skills', 'universal-bot-engineer', 'SKILL.md');
    const skillRaw = await fs.readFile(skillPath, 'utf8');
    assert.ok(skillRaw.length > 1500 && skillRaw.length <= 8750, `SKILL.md length ${skillRaw.length} must be <= 8750`);
    assert.match(skillRaw, /ENABLE ROW LEVEL SECURITY/);
    assert.match(skillRaw, /ON CONFLICT/);

    const rm = new RoleManager({ baseUrl: LIVE_PAPERCLIP, agentId: BOT_ENGINEER_ID, rootDir: ROOT_DIR });
    const ctx = await rm.getRoleContext();
    assert.equal(ctx.role, 'bot-engineer');
    assert.equal(ctx.skillKey, 'universal-bot-engineer');
    assert.match(ctx.skillContent, /ENABLE ROW LEVEL SECURITY/);
    console.log('✅ G6.2.2a: Углублённый DBA-скилл загружен RoleManager в пределах ≤ 2500 токенов');

    // 2. E2E Delegation -> Backend-Bot-Engineer -> SQL Migration + RLS + Py validation
    const agentsRes = await fetch(`${LIVE_PAPERCLIP}/api/companies/${CID}/agents`);
    assert.equal(agentsRes.ok, true, 'Live Paperclip must be reachable');
    const liveAgents = await agentsRes.json();

    paperclip = createMockPaperclip(liveAgents);
    lmStudio = createMockLmStudio();
    const paperclipUrl = await paperclip.start();
    const llmUrl = await lmStudio.start();

    const parentIssue = {
      id: 'issue-g6-dba-parent',
      identifier: 'NEX-G6-DBA',
      companyId: CID,
      title: 'CRM-бот и схема БД PostgreSQL/Supabase с RLS',
      description: 'Спроектировать базу данных, миграцию и бота учёта обращений.',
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
    assert.equal(children.length, 1);
    assert.equal(children[0].assigneeAgentId, BOT_ENGINEER_ID);

    const childRes = await spawnOneShotBridge({ paperclipUrl, llmUrl, agentId: BOT_ENGINEER_ID, taskId: children[0].id });
    assert.equal(childRes.code, 0, `Backend-Bot-Engineer run failed:\n${childRes.stderr}`);
    assert.equal(children[0].status, 'done');

    const botSysPrompt = lmStudio.capturedSystems[1] || '';
    assert.match(botSysPrompt, /ENABLE ROW LEVEL SECURITY/);
    assert.match(botSysPrompt, /applySupabaseMigration/);

    const sqlContent = await fs.readFile(path.join(dbaDir, 'migrations', '001_init_schema.sql'), 'utf8');
    assert.match(sqlContent, /CREATE TABLE IF NOT EXISTS/i);
    assert.match(sqlContent, /CREATE INDEX IF NOT EXISTS/i);
    assert.match(sqlContent, /ENABLE ROW LEVEL SECURITY/i);
    assert.match(sqlContent, /CREATE POLICY/i);
    assert.equal(existsSync(path.join(dbaDir, 'bot.py')), true);
    assert.equal(existsSync(path.join(dbaDir, '.env.example')), true);
    console.log('✅ G6.2.2b: E2E генерация идемпотентной SQL-миграции, индексов, RLS и bot.py прошла валидацию');

    // 3. Red mutations: Supabase migration secret redaction & sandbox path-traversal block
    const leakedToken = 'sbp_dba_secret_token_991122';
    await assert.rejects(
      () =>
        applySupabaseMigration({
          projectRef: 'nexusdba01',
          name: '001_init_schema',
          sql: sqlContent,
          token: leakedToken,
          fetchImpl: async () => new Response(`DB auth error with token ${leakedToken}`, { status: 403 })
        }),
      (err) => {
        assert.ok(err instanceof CloudDeployError);
        assert.equal(err.message.includes(leakedToken), false, 'Supabase token must be redacted');
        assert.equal(err.message.includes('***REDACTED***'), true);
        return true;
      }
    );

    await assert.rejects(
      () => safeWrite(dbaDir, '../escape.sql', 'DROP TABLE users;'),
      (err) => err instanceof SafeWriteError
    );
    console.log('✅ G6.2.2c: Маскирование токена Supabase при ошибке миграции и блокировка path-traversal подтверждены');
    console.log('Gate G6.2.2: PASSED');
  } finally {
    await closeServerCleanly(paperclip?.server);
    await closeServerCleanly(lmStudio?.server);
    await fs.rm(dbaDir, { recursive: true, force: true }).catch(() => {});
    if (memoryExisted && originalMemory !== null) {
      await fs.writeFile(memoryPath, originalMemory, 'utf8').catch(() => {});
    } else if (!memoryExisted && existsSync(memoryPath)) {
      await fs.rm(memoryPath, { force: true }).catch(() => {});
    }
  }
}

main().catch((err) => {
  console.error('❌ Gate G6.2.2 FAILED:', err);
  process.exit(1);
});