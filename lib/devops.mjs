// lib/devops.mjs — DevOps-функции моста Nexus Works:
// 1. Валидация и генерация инфраструктурных манифестов (Dockerfile, railway.json, CI workflows)
// 2. HTTP Health/Readiness-зонды с таймаутом, ретраями и маскированием секретов
// 3. Исполнение маркеров ===HEALTH_CHECK: ...=== и ===CLOUD_DEPLOY: ...=== строго под canDeploy

import path from 'node:path';
import {
  CloudDeployError,
  redactSecrets,
  deployRailwayService,
  applySupabaseMigration,
  deploySupabaseEdgeFunction
} from './cloud-deploy.mjs';
import { deployCloudflarePages } from './deploy.mjs';
import { safeRead } from './files.mjs';

export class DevopsValidationError extends Error {
  constructor(file, message) {
    super(`[devops-validate] ${file}: ${message}`);
    this.name = 'DevopsValidationError';
    this.file = file;
  }
}

export class HealthCheckError extends Error {
  constructor(url, message, status = null) {
    super(`[health-check] ${url}: ${message}`);
    this.name = 'HealthCheckError';
    this.url = url;
    this.status = status;
  }
}

export class DevopsPrivilegeError extends Error {
  constructor(roleName, action) {
    super(`[devops-privilege] role "${roleName}" is not allowed to execute ${action}`);
    this.name = 'DevopsPrivilegeError';
    this.roleName = roleName;
    this.action = action;
  }
}

const SECRET_PATTERNS = [
  /\bsbp_[A-Za-z0-9_-]{8,}\b/,
  /\brw_[A-Za-z0-9_-]{8,}\b/,
  /\bghp_[A-Za-z0-9]{10,}\b/,
  /\bsk-[A-Za-z0-9]{10,}\b/,
  /\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\b/
];

function collectKnownSecrets(extra = []) {
  return [
    process.env.RAILWAY_TOKEN,
    process.env.SUPABASE_ACCESS_TOKEN,
    process.env.CLOUDFLARE_API_TOKEN,
    process.env.GITHUB_TOKEN,
    process.env.PAPERCLIP_TOKEN,
    ...extra
  ].filter((s) => typeof s === 'string' && s.trim().length >= 4);
}

/**
 * Валидация DevOps-конфигов и манифестов (Dockerfile, railway.json, wrangler.toml, GitHub Actions YAML).
 * Блокирует синтаксические ошибки и захардкоженные токены.
 */
export function validateDevopsConfig(filePath, content) {
  const baseName = path.basename(filePath).toLowerCase();
  const normalized = filePath.replace(/\\/g, '/').toLowerCase();

  if (typeof content !== 'string' || content.trim().length === 0) {
    throw new DevopsValidationError(filePath, 'File content cannot be empty');
  }

  for (const pattern of SECRET_PATTERNS) {
    if (pattern.test(content)) {
      throw new DevopsValidationError(filePath, 'Hardcoded secret/token detected in DevOps manifest');
    }
  }

  if (baseName === 'dockerfile' || baseName.startsWith('dockerfile.')) {
    if (!/^\s*FROM\s+\S+/im.test(content)) {
      throw new DevopsValidationError(filePath, 'Dockerfile must contain a valid FROM instruction');
    }
    return { ok: true, kind: 'dockerfile' };
  }

  if (baseName === 'railway.json') {
    let parsed;
    try {
      parsed = JSON.parse(content);
    } catch (err) {
      throw new DevopsValidationError(filePath, `Invalid JSON: ${err.message}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new DevopsValidationError(filePath, 'railway.json root must be a JSON object');
    }
    return { ok: true, kind: 'railway' };
  }

  if (baseName === 'wrangler.toml') {
    if (!/^\s*name\s*=\s*["'][^"']+["']/m.test(content)) {
      throw new DevopsValidationError(filePath, 'wrangler.toml must define a non-empty "name"');
    }
    return { ok: true, kind: 'wrangler' };
  }

  if (
    normalized.includes('.github/workflows/') &&
    (baseName.endsWith('.yml') || baseName.endsWith('.yaml'))
  ) {
    if (!/^\s*on\s*:/m.test(content) || !/^\s*jobs\s*:/m.test(content)) {
      throw new DevopsValidationError(filePath, 'GitHub Actions workflow must define "on:" and "jobs:"');
    }
    return { ok: true, kind: 'github-workflow' };
  }

  return { ok: true, kind: 'generic' };
}

/**
 * Генерация базового набора DevOps-манифестов без секретов.
 */
export function generateDevopsScaffold(opts = {}) {
  const { serviceName = 'nexus-service', startCommand = 'node src/index.js' } = opts;

  return {
    Dockerfile: [
      'FROM node:22-alpine',
      'WORKDIR /app',
      'COPY package*.json ./',
      'RUN npm ci --omit=dev',
      'COPY . .',
      'EXPOSE 3000',
      `CMD ${JSON.stringify(startCommand.split(/\s+/))}`
    ].join('\n'),
    'railway.json': JSON.stringify(
      {
        $schema: 'https://railway.app/railway.schema.json',
        build: { builder: 'DOCKERFILE', dockerfilePath: 'Dockerfile' },
        deploy: {
          startCommand,
          healthcheckPath: '/health',
          healthcheckTimeout: 30,
          restartPolicyType: 'ON_FAILURE'
        }
      },
      null,
      2
    ),
    '.github/workflows/ci.yml': [
      `name: CI (${serviceName})`,
      'on:',
      '  push:',
      '    branches: [main]',
      '  pull_request:',
      'jobs:',
      '  verify:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - uses: actions/checkout@v4',
      '      - uses: actions/setup-node@v4',
      '        with:',
      '          node-version: "22"',
      '      - run: npm ci',
      '      - run: npm test'
    ].join('\n')
  };
}

/**
 * HTTP Health/Readiness проверка сервиса с жёстким таймаутом и маскированием секретов.
 */
export async function healthCheckUrl(targetUrl, opts = {}) {
  const {
    expectedStatus = 200,
    expectedBodyIncludes = null,
    timeoutMs = 5000,
    retries = 2,
    retryDelayMs = 200,
    secrets = [],
    fetchImpl = globalThis.fetch
  } = opts;

  const knownSecrets = collectKnownSecrets(secrets);
  const safeTarget = redactSecrets(String(targetUrl || ''), knownSecrets);

  let parsed;
  try {
    parsed = new URL(targetUrl);
  } catch {
    throw new HealthCheckError(safeTarget, 'Invalid URL');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new HealthCheckError(safeTarget, `Unsupported protocol "${parsed.protocol}"`);
  }

  const attempts = Math.max(1, Number(retries) || 1);
  let lastErr = null;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const res = await fetchImpl(parsed.toString(), {
        method: 'GET',
        signal: AbortSignal.timeout(timeoutMs)
      });
      const rawBody = await res.text();
      const safeBody = redactSecrets(rawBody, knownSecrets);

      if (expectedStatus !== null && res.status !== expectedStatus) {
        throw new HealthCheckError(
          safeTarget,
          `Expected HTTP ${expectedStatus}, got ${res.status}: ${safeBody.slice(0, 200)}`,
          res.status
        );
      }

      if (expectedBodyIncludes && !rawBody.includes(expectedBodyIncludes)) {
        throw new HealthCheckError(
          safeTarget,
          `Response body missing "${expectedBodyIncludes}"`,
          res.status
        );
      }

      return {
        ok: true,
        url: safeTarget,
        status: res.status,
        attempt
      };
    } catch (err) {
      lastErr =
        err instanceof HealthCheckError
          ? err
          : new HealthCheckError(safeTarget, redactSecrets(err.message, knownSecrets));
      if (attempt < attempts) {
        await new Promise((r) => setTimeout(r, retryDelayMs));
      }
    }
  }

  throw lastErr;
}

/**
 * Парсинг управляющих маркеров DevOps из вывода assistant.
 */
export function parseDevopsMarkers(llmOutput) {
  if (typeof llmOutput !== 'string' || !llmOutput) return [];
  const actions = [];

  const healthRe = /===HEALTH_CHECK:\s*(.+?)===/g;
  let hm;
  while ((hm = healthRe.exec(llmOutput)) !== null) {
    actions.push({ type: 'health-check', url: hm[1].trim() });
  }

  const deployRe = /===CLOUD_DEPLOY:\s*(railway|supabase-db|supabase-fn|cf-pages)(?:\s*\|\s*(.+?))?===/gi;
  let dm;
  while ((dm = deployRe.exec(llmOutput)) !== null) {
    actions.push({
      type: 'cloud-deploy',
      target: dm[1].toLowerCase(),
      arg: dm[2] ? dm[2].trim() : null
    });
  }

  return actions;
}

/**
 * Выполнение DevOps-маркеров из ответа модели с проверкой привилегии canDeploy.
 */
export async function executeDevopsMarkers(llmOutput, ctx = {}) {
  const {
    workspaceDir,
    privileges = {},
    agentName = 'unknown',
    roleName = 'unknown',
    logger = console,
    strictPrivileges = false,
    fetchImpl = globalThis.fetch
  } = ctx;

  const actions = parseDevopsMarkers(llmOutput);
  if (actions.length === 0) return [];

  if (!privileges.canDeploy) {
    logger.warn(
      `[${agentName}] Privilege guard: role "${roleName}" cannot execute DevOps actions (${actions.length} skipped)`
    );
    if (strictPrivileges) {
      throw new DevopsPrivilegeError(roleName, actions[0].type);
    }
    return actions.map((a) => ({ ...a, ok: false, skipped: true, reason: 'privilege-denied' }));
  }

  const results = [];
  for (const action of actions) {
    try {
      if (action.type === 'health-check') {
        const res = await healthCheckUrl(action.url, { fetchImpl });
        logger.log(`[${agentName}] Health check passed: ${res.url} (HTTP ${res.status})`);
        results.push({ ...action, ok: true, status: res.status });
      } else if (action.type === 'cloud-deploy') {
        if (action.target === 'railway') {
          const res = await deployRailwayService({ fetchImpl });
          logger.log(`[${agentName}] Railway deploy triggered for ${res.serviceId}`);
          results.push({ ...action, ok: true, data: res });
        } else if (action.target === 'supabase-db') {
          const relSqlPath = action.arg || 'migrations/001_init_schema.sql';
          const sql = await safeRead(workspaceDir, relSqlPath);
          const res = await applySupabaseMigration({
            name: path.basename(relSqlPath, '.sql'),
            sql,
            fetchImpl
          });
          logger.log(`[${agentName}] Supabase migration applied: ${relSqlPath}`);
          results.push({ ...action, ok: true, data: res });
        } else if (action.target === 'supabase-fn') {
          const [slugPart, relCodePart] = (action.arg || 'webhook|supabase/functions/webhook/index.ts')
            .split(':')
            .map((s) => s.trim());
          const code = await safeRead(workspaceDir, relCodePart || 'supabase/functions/index.ts');
          const res = await deploySupabaseEdgeFunction({
            slug: slugPart || 'webhook',
            code,
            fetchImpl
          });
          logger.log(`[${agentName}] Supabase Edge Function deployed: ${slugPart}`);
          results.push({ ...action, ok: true, data: res });
        } else if (action.target === 'cf-pages') {
          const projectName = action.arg || process.env.CF_PAGES_PROJECT;
          const res = await deployCloudflarePages(workspaceDir, { projectName });
          logger.log(`[${agentName}] Cloudflare Pages deployed: ${projectName}`);
          results.push({ ...action, ok: true, data: res });
        }
      }
    } catch (err) {
      const safeMsg = redactSecrets(err.message, collectKnownSecrets());
      logger.warn(`[${agentName}] DevOps action ${action.type} failed: ${safeMsg}`);
      results.push({
        ...action,
        ok: false,
        error: safeMsg,
        isCloudError: err instanceof CloudDeployError
      });
    }
  }

  return results;
}