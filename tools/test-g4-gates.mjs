// tools/test-g4-gates.mjs — Приёмочный набор Gate G4 (Арсенал и гейты)
// Проверяет Railway/Supabase обработчики, Miniflare-гейт на функции NEX-13-типа,
// build-гейт, Playwright-маршрутизацию, windows-doctor и красные мутации валидаторов.

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import {
  deployRailwayService,
  applySupabaseMigration,
  deploySupabaseEdgeFunction,
  CloudDeployError
} from '../lib/cloud-deploy.mjs';
import {
  validate,
  validateDesignTokens,
  runBuildGate,
  ValidationError
} from '../lib/validate.mjs';
import { verifyMiniflare, MiniflareGateError } from '../lib/deploy.mjs';
import { shouldRunVisualGate } from '../lib/visual-gate.mjs';

const execFileAsync = promisify(execFile);

const tests = [
  async function g4_1_railway_deploy_and_redaction() {
    const secretToken = 'rw_live_super_secret_token_98765';
    let capturedAuth = '';

    const res = await deployRailwayService({
      serviceId: 'srv-nexus-bot',
      environmentId: 'env-prod',
      token: secretToken,
      fetchImpl: async (_url, init) => {
        capturedAuth = init.headers.Authorization;
        return new Response(JSON.stringify({ data: { serviceInstanceDeploy: true } }), {
          status: 200
        });
      }
    });

    assert.equal(res.ok, true);
    assert.equal(res.triggered, true);
    assert.equal(capturedAuth, `Bearer ${secretToken}`);

    // Красная мутация: ошибка HTTP 500 с утечкой токена в ответе должна быть замаскирована
    await assert.rejects(
      () =>
        deployRailwayService({
          serviceId: 'srv-nexus-bot',
          environmentId: 'env-prod',
          token: secretToken,
          fetchImpl: async () =>
            new Response(`Unauthorized token ${secretToken}`, { status: 401 })
        }),
      (err) => {
        assert.ok(err instanceof CloudDeployError);
        assert.equal(err.message.includes(secretToken), false, 'Secret leaked in error!');
        assert.equal(err.message.includes('***REDACTED***'), true);
        return true;
      }
    );
  },

  async function g4_2_supabase_management_api_and_redaction() {
    const sbToken = 'sbp_secret_management_token_54321';

    const mig = await applySupabaseMigration({
      projectRef: 'nexusref123',
      name: 'init_leads',
      sql: 'CREATE TABLE IF NOT EXISTS leads (id uuid primary key);',
      token: sbToken,
      fetchImpl: async () => new Response(JSON.stringify({ version: '20261214' }), { status: 201 })
    });
    assert.equal(mig.ok, true);

    const fn = await deploySupabaseEdgeFunction({
      projectRef: 'nexusref123',
      slug: 'telegram-webhook',
      code: 'Deno.serve(() => new Response("ok"));',
      token: sbToken,
      fetchImpl: async () => new Response(JSON.stringify({ id: 'fn-1', status: 'ACTIVE' }), { status: 200 })
    });
    assert.equal(fn.ok, true);

    await assert.rejects(
      () =>
        applySupabaseMigration({
          projectRef: 'nexusref123',
          sql: 'BAD SQL',
          token: sbToken,
          fetchImpl: async () => new Response(`Rejected ${sbToken}`, { status: 400 })
        }),
      (err) => {
        assert.equal(err.message.includes(sbToken), false, 'Supabase token leaked!');
        return true;
      }
    );
  },

  async function g4_3_miniflare_gate_nex13_function_and_mutation() {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nexus-g4-mf-'));
    const fnDir = path.join(tmpDir, 'functions', 'api');
    await fs.mkdir(fnDir, { recursive: true });

    // Функция NEX-13-типа: POST-only, honeypot website, email/message валидация
    const contactFn = `
export async function onRequest(context) {
  if (context.request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405,
      headers: { 'Content-Type': 'application/json' }
    });
  }
  const body = await context.request.json().catch(() => ({}));
  if (body.website) {
    return new Response(JSON.stringify({ ok: true, trapped: true }), { status: 200 });
  }
  if (!body.email || !String(body.email).includes('@') || String(body.message || '').length < 10) {
    return new Response(JSON.stringify({ error: 'Validation failed' }), { status: 400 });
  }
  return new Response(JSON.stringify({ ok: true, accepted: true }), { status: 200 });
}
`;
    const contactFile = path.join(fnDir, 'contact.js');
    await fs.writeFile(contactFile, contactFn, 'utf8');

    const mfRes = await verifyMiniflare(tmpDir, {
      probes: [
        { method: 'GET', url: 'http://localhost/api/contact', expectedStatus: 405 },
        {
          method: 'POST',
          url: 'http://localhost/api/contact',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'lead@example.com', message: 'Hello from Nexus Works!' }),
          expectedStatus: 200,
          assertBodyIncludes: '"accepted":true'
        }
      ]
    });
    assert.equal(mfRes.ok, true);
    assert.equal(mfRes.results.length, 2);

    // Красная мутация: ломаем функцию и проверяем, что Miniflare блокирует до деплоя
    await fs.writeFile(contactFile, 'export async function onRequest( { BROKEN', 'utf8');
    await assert.rejects(
      () =>
        verifyMiniflare(tmpDir, {
          probes: [{ method: 'GET', url: 'http://localhost/api/contact', expectedStatus: 405 }]
        }),
      (err) => err instanceof MiniflareGateError
    );

    await fs.rm(tmpDir, { recursive: true, force: true });
  },

  async function g4_4_validators_catch_seeded_bugs() {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nexus-g4-val-'));

    // 1. Seeded JS syntax bug
    const badJs = path.join(tmpDir, 'broken.js');
    await fs.writeFile(badJs, 'export function run() { const x = ; }\n', 'utf8');
    await assert.rejects(() => validate(badJs), (err) => err instanceof ValidationError);

    // 2. Seeded CSS unclosed brace bug
    const badCss = path.join(tmpDir, 'broken.css');
    await fs.writeFile(badCss, '.hero { background: oklch(0.65 0.18 250);\n', 'utf8');
    await assert.rejects(() => validate(badCss), (err) => err instanceof ValidationError);

    // 3. Seeded Python syntax bug
    const badPy = path.join(tmpDir, 'broken.py');
    await fs.writeFile(badPy, 'def broken_handler(:\n    pass\n', 'utf8');
    await assert.rejects(() => validate(badPy), (err) => err instanceof ValidationError);

    // 4. Seeded design-gate violation (raw hex + shadow-2xl)
    const badDesign = path.join(tmpDir, 'design.css');
    await fs.writeFile(badDesign, '.card { color: #ff0055; } /* shadow-2xl */\n', 'utf8');
    await assert.rejects(
      () => validateDesignTokens(badDesign),
      (err) => err instanceof ValidationError
    );

    // 5. Build-gate failure on broken build script
    await fs.writeFile(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'tmp-vite', scripts: { build: 'node -e "process.exit(2)"' } }),
      'utf8'
    );
    await assert.rejects(() => runBuildGate(tmpDir), (err) => err instanceof ValidationError);

    await fs.rm(tmpDir, { recursive: true, force: true });
  },

  async function g4_5_visual_gate_routing() {
    assert.equal(shouldRunVisualGate({ changedFiles: ['src/App.tsx'] }), true);
    assert.equal(shouldRunVisualGate({ changedFiles: ['functions/api/contact.js'] }), false);
    assert.equal(
      shouldRunVisualGate({ changedFiles: ['functions/api/contact.js'], labels: ['visual'] }),
      true
    );
  },

  async function g4_6_windows_doctor_json() {
    if (process.platform !== 'win32') return;
    const { stdout } = await execFileAsync('powershell.exe', [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      path.resolve('tools/windows-doctor.ps1'),
      '-Json'
    ]);
    const parsed = JSON.parse(stdout);
    const items = Array.isArray(parsed) ? parsed : [parsed];
    assert.ok(items.length >= 3, 'Expected at least 3 port records from windows-doctor');
    assert.ok('PID' in items[0] && 'ParentPID' in items[0] && 'CommandLine' in items[0]);
  }
];

async function main() {
  console.log('╔══════════════════════════════════════════════════╗');
  console.log('║   Gate G4 — Arsenal & Gates Verification Suite   ║');
  console.log('╚══════════════════════════════════════════════════╝\n');

  let passed = 0;
  let failed = 0;

  for (const t of tests) {
    try {
      await t();
      console.log(`  ✅ ${t.name}`);
      passed++;
    } catch (err) {
      console.error(`  ❌ ${t.name}: ${err.message}`);
      failed++;
    }
  }

  console.log(`\nGate G4: ${passed}/${tests.length} passed${failed ? `, ${failed} failed` : ''}`);
  process.exit(failed > 0 ? 1 : 0);
}

main();
