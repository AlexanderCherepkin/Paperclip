// nexus-bridge.mjs — Единый оркестратор для Nexus Works фабрики
// Поддерживает one-shot запуск от Paperclip (PAPERCLIP_TASK_ID / PAPERCLIP_RUN_ID)
// и фоновый swarm-поллинг при ручном запуске.

import fs from 'node:fs/promises';
import path from 'node:path';
import * as config from './lib/config.mjs';
import { GpuLock, GpuLockBusyError } from './lib/gpu-lock.mjs';
import { LlmClient } from './lib/llm.mjs';
import { RoleManager } from './lib/roles.mjs';
import { safeWrite, resolveCanonicalPath } from './lib/files.mjs';
import { validate, validateWithRetry } from './lib/validate.mjs';
import { shouldRunVisualGate, runVisionQa } from './lib/visual-gate.mjs';
import {
  getStatus as gitStatus,
  add as gitAdd,
  commit as gitCommit,
  push as gitPush
} from './lib/git.mjs';
import { verify as deployVerify } from './lib/deploy.mjs';
import { executeDevopsMarkers } from './lib/devops.mjs';
import { executeJiraMarkers } from './lib/jira.mjs';
import {
  parseDelegateMarkers,
  filterValidDelegates,
  delegateTask,
  onChildDone,
  extractParentDir,
  buildDelegationTools,
  extractDelegations
} from './lib/delegate.mjs';
import {
  readMemory,
  appendMemory,
  MemoryNotFoundError,
  searchMemory
} from './lib/memory.mjs';
import { Watchdog } from './lib/watchdog.mjs';
import { sanitizeValue } from './lib/sanitize.mjs';

// ─── Configuration ──────────────────────────────────────────────────────────
const ROOT_DIR = process.env.PAPERCLIP_ROOT || 'C:\\PAPERCLIP';
const PAPERCLIP_BASE_URL =
  process.env.PAPERCLIP_API_URL || config.PAPERCLIP_BASE_URL || 'http://127.0.0.1:3100';
const LM_STUDIO_BASE_URL =
  process.env.LM_STUDIO_URL || config.LM_STUDIO_URL || 'http://127.0.0.1:1234';
const PAPERCLIP_TOKEN =
  process.env.PAPERCLIP_API_KEY || process.env.PAPERCLIP_TOKEN || config.PAPERCLIP_TOKEN;
const TARGET_AGENT_FILTER =
  process.env.PAPERCLIP_AGENT_ID || 'all';
const CONFIGURED_COMPANY_ID =
  process.env.PAPERCLIP_COMPANY_ID || config.PAPERCLIP_COMPANY_ID || null;

const ONE_SHOT_TASK_ID = process.env.PAPERCLIP_TASK_ID || null;
const ONE_SHOT_RUN_ID = process.env.PAPERCLIP_RUN_ID || null;
const IS_ONE_SHOT = Boolean(ONE_SHOT_TASK_ID || ONE_SHOT_RUN_ID);

const POLL_INTERVAL_MS = config.POLL_INTERVAL_MS || 15000;
const PAPERCLIP_API_TIMEOUT_MS = Number(process.env.NEXUS_PAPERCLIP_API_TIMEOUT_MS || 30000);

// ─── State ──────────────────────────────────────────────────────────────────
let isRunning = false;
let pollTimer = null;
let currentRun = null;
let watchdog = null;
let llmClient = null;
let activeGpuLock = null;

let resolvedCompanyId = CONFIGURED_COMPANY_ID;
let resolvedOneShotTaskId = ONE_SHOT_TASK_ID;
let oneShotRunIsIssueLess = false;
let managedAgents = new Map(); // agentId -> agent object
let cachedAgents = [];

// ─── Logging ────────────────────────────────────────────────────────────────
const logger = {
  log: (msg, ...args) =>
    console.log(`[${new Date().toISOString()}] ${msg}`, ...args),
  warn: (msg, ...args) =>
    console.warn(`[${new Date().toISOString()}] WARN: ${msg}`, ...args),
  error: (msg, ...args) =>
    console.error(`[${new Date().toISOString()}] ERROR: ${msg}`, ...args)
};

// ─── Paperclip API client (строго по CONTRACTS.md) ──────────────────────────
async function paperclipFetch(apiPath, options = {}) {
  const url = `${PAPERCLIP_BASE_URL}${apiPath}`;
  const headers = {
    'Content-Type': 'application/json',
    ...(PAPERCLIP_TOKEN && { Authorization: `Bearer ${PAPERCLIP_TOKEN}` }),
    ...options.headers
  };

  // A hung Paperclip request must not pin a GPU lease forever. The watchdog
  // only starts after the pre-LLM API work, so bound every API call here.
  const timeoutSignal = AbortSignal.timeout(PAPERCLIP_API_TIMEOUT_MS);
  const signal = options.signal
    ? AbortSignal.any([options.signal, timeoutSignal])
    : timeoutSignal;
  const res = await fetch(url, { ...options, headers, signal });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Paperclip API ${res.status} (${apiPath}): ${text}`);
  }
  return res.json();
}

const paperclipApiClient = {
  async listCompanies() {
    return paperclipFetch('/api/companies');
  },
  async listAgents(companyId) {
    return paperclipFetch(`/api/companies/${companyId}/agents`);
  },
  async listIssues(companyId) {
    return paperclipFetch(`/api/companies/${companyId}/issues`);
  },
  async getIssue(issueId) {
    return paperclipFetch(`/api/issues/${issueId}`);
  },
  async getRun(runId) {
    return paperclipFetch(`/api/heartbeat-runs/${runId}`);
  },
  async createIssue(companyId, { title, description, assigneeName }) {
    const targetAgent = cachedAgents.find(
      (a) =>
        a.name?.toLowerCase() === assigneeName?.toLowerCase() ||
        a.urlKey?.toLowerCase() === assigneeName?.toLowerCase()
    );
    return paperclipFetch(`/api/companies/${companyId}/issues`, {
      method: 'POST',
      body: JSON.stringify({
        title,
        description,
        status: 'todo',
        ...(targetAgent?.id && { assigneeAgentId: targetAgent.id })
      })
    });
  },
  async setParent(issueId, parentId) {
    return paperclipFetch(`/api/issues/${issueId}`, {
      method: 'PATCH',
      body: JSON.stringify({ parentId })
    });
  },
  async updateIssueStatus(issueId, status, extraFields = {}) {
    return paperclipFetch(`/api/issues/${issueId}`, {
      method: 'PATCH',
      body: JSON.stringify({ status, ...extraFields })
    });
  },
  async postComment(issueId, body) {
    return paperclipFetch(`/api/issues/${issueId}/comments`, {
      method: 'POST',
      body: JSON.stringify({ body })
    });
  },
  async listComments(issueId) {
    // CONTRACTS.md: GET /api/issues/{id}/comments -> list[comment], DESC.
    // Нормализация authorAgentId -> authorName для lib/autoclose.mjs.
    const list = await paperclipFetch(`/api/issues/${issueId}/comments`);
    if (!Array.isArray(list)) return [];
    return list
      .filter((c) => c && !c.deletedAt)
      .map((c) => ({ ...c, authorName: cachedAgents.find((a) => a.id === c.authorAgentId)?.name ?? null }));
  },
  async listChildren(parentId) {
    // Маршрута детей в CONTRACTS.md нет -> фильтрация listIssues по parentId.
    if (!resolvedCompanyId) return [];
    const issues = await paperclipApiClient.listIssues(resolvedCompanyId);
    return Array.isArray(issues) ? issues.filter((i) => i && i.parentId === parentId) : [];
  },
  async checkoutIssue(issueId, agentId, expectedStatuses) {
    return paperclipFetch(`/api/issues/${issueId}/checkout`, {
      method: 'POST',
      body: JSON.stringify({ agentId, expectedStatuses })
    });
  }
};

async function resolveCompanyAndAgents() {
  if (!resolvedCompanyId) {
    const companies = await paperclipApiClient.listCompanies();
    if (!Array.isArray(companies) || companies.length === 0) {
      throw new Error('No companies found in Paperclip (/api/companies returned empty)');
    }
    resolvedCompanyId = companies[0].id;
    logger.log(
      `Company resolved: ${companies[0].name || resolvedCompanyId} (${resolvedCompanyId})`
    );
  }

  cachedAgents = await paperclipApiClient.listAgents(resolvedCompanyId);
  managedAgents.clear();

  const filter = TARGET_AGENT_FILTER.trim().toLowerCase();
  if (filter === 'all' || filter === 'swarm') {
    for (const agent of cachedAgents) {
      managedAgents.set(agent.id, agent);
    }
    logger.log(
      `Swarm mode active: managing ${managedAgents.size} agents (${cachedAgents
        .map((a) => a.name)
        .join(', ')})`
    );
  } else {
    const tokens = filter.split(',').map((s) => s.trim()).filter(Boolean);
    for (const agent of cachedAgents) {
      const id = agent.id?.toLowerCase();
      const name = agent.name?.toLowerCase();
      const urlKey = agent.urlKey?.toLowerCase();
      if (tokens.includes(id) || tokens.includes(name) || tokens.includes(urlKey)) {
        managedAgents.set(agent.id, agent);
        logger.log(`Agent resolved: ${agent.name} (${agent.id})`);
      }
    }
    if (managedAgents.size === 0) {
      logger.warn(
        `No matching agents for filter "${TARGET_AGENT_FILTER}"; falling back to raw ID`
      );
      managedAgents.set(TARGET_AGENT_FILTER, {
        id: TARGET_AGENT_FILTER,
        name: TARGET_AGENT_FILTER,
        urlKey: TARGET_AGENT_FILTER
      });
    }
  }
}

async function getPendingIssues() {
  try {
    if (oneShotRunIsIssueLess) return [];
    if (resolvedOneShotTaskId) {
      const issue = await paperclipApiClient.getIssue(resolvedOneShotTaskId);
      if (!issue || ['done', 'cancelled', 'in_review'].includes(issue.status)) {
        return [];
      }
      return [issue];
    }

    const issues = await paperclipApiClient.listIssues(resolvedCompanyId);
    if (!Array.isArray(issues)) return [];

    const allowedStatuses = IS_ONE_SHOT
      ? ['in_progress', 'todo', 'assigned']
      : ['todo', 'assigned'];

    return issues.filter(
      (issue) =>
        managedAgents.has(issue.assigneeAgentId) &&
        allowedStatuses.includes(issue.status)
    );
  } catch (e) {
    logger.warn(`Failed to fetch issues: ${e.message}`);
    if (IS_ONE_SHOT) throw e;
    return [];
  }
}

// The Paperclip process adapter sets PAPERCLIP_RUN_ID (and AGENT/COMPANY) but
// not PAPERCLIP_TASK_ID. Resolve the run's issue before falling back to the
// oldest-issue scan; otherwise a run for a newer in_progress issue can pick an
// unrelated older todo issue assigned to the same agent.
async function resolveOneShotTaskId() {
  if (resolvedOneShotTaskId || !ONE_SHOT_RUN_ID) return;
  try {
    const run = await paperclipApiClient.getRun(ONE_SHOT_RUN_ID);
    if (run?.issueId) {
      resolvedOneShotTaskId = run.issueId;
      logger.log(`Resolved run ${ONE_SHOT_RUN_ID} -> issue ${run.issueId}`);
      return;
    }
    // A valid run without an issue is a chat/routine/agent-level wake. It must
    // not fall through and execute an unrelated queued task.
    oneShotRunIsIssueLess = true;
    logger.log(`Run ${ONE_SHOT_RUN_ID} is not issue-bound; nothing to process`);
  } catch (e) {
    logger.warn(`Could not resolve run ${ONE_SHOT_RUN_ID}: ${e.message}; falling back to pending-issue scan`);
  }
}

// ─── Read-only workspace snapshot for Nexus-Auditor ─────────────────────────
async function collectWorkspaceSnapshot(workspaceDir, maxTotalChars = 48000, perFileChars = 12000) {
  const chunks = [];
  let totalChars = 0;
  const files = [];

  async function walk(dir, relPrefix = '') {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const fullPath = path.join(dir, entry.name);
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(fullPath, relPath);
      } else if (entry.isFile()) {
        files.push({ fullPath, relPath });
      }
    }
  }

  await walk(workspaceDir);
  files.sort((a, b) => a.relPath.localeCompare(b.relPath));
  const quota = Math.max(500, Math.min(perFileChars, Math.floor(maxTotalChars / Math.max(1, files.length))));
  for (const { fullPath, relPath } of files) {
    if (totalChars >= maxTotalChars) break;
    try {
      const raw = await fs.readFile(fullPath, 'utf8');
      const sanitized = sanitizeValue(raw, { role: 'user' });
      const budget = Math.min(quota, maxTotalChars - totalChars);
      let slice;
      if (sanitized.length <= budget) {
        slice = sanitized;
      } else {
        const head = Math.floor(budget * 0.6);
        const tail = budget - head;
        const omitted = sanitized.length - budget;
        slice = sanitized.slice(0, head) +
          `\n[TRUNCATED middle: ${omitted} chars omitted, file total ${sanitized.length} chars]\n` +
          sanitized.slice(sanitized.length - tail);
      }
      chunks.push(`--- FILE: ${relPath} ---\n${slice}`);
      totalChars += slice.length;
    } catch {
      // skip unreadable or binary files
    }
  }
  return chunks.join('\n\n');
}

// ─── GPU Lock helper with bounded wait for child processes ──────────────────
async function acquireGpuLockWithWait(
  owner,
  reason,
  maxWaitMs = config.TOTAL_TIMEOUT_EXECUTOR_MS || 600000
) {
  const deadline = Date.now() + maxWaitMs;
  while (true) {
    const lock = new GpuLock({
      owner,
      reason,
      leaseMs: config.LOCK_LEASE_MS
    });
    try {
      await lock.acquire();
      return lock;
    } catch (e) {
      if (!(e instanceof GpuLockBusyError) || Date.now() >= deadline) {
        throw e;
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
}

// ─── Pipeline processing ────────────────────────────────────────────────────
async function processIssue(issue, agent) {
  const issueKey = issue.identifier || issue.id;
  const agentName = agent.name || agent.urlKey || agent.id;
  logger.log(`[${agentName}] Processing issue ${issueKey}: ${issue.title}`);

  // Invariant 11: санитизация пользовательских данных
  const sanitizedIssue = sanitizeValue(issue, { role: 'user' });

  // Загрузка роли, регламента и привилегий агента
  const isDirectorDefault = agentName.toLowerCase().includes('director');
  const isAuditorDefault = agentName.toLowerCase().includes('auditor');
  let roleName = isDirectorDefault ? 'director' : isAuditorDefault ? 'auditor' : 'executor';
  let skillKey = isDirectorDefault
    ? 'deep-reasoning-architect'
    : 'universal-web-architect';
  let regulation = '';
  let privileges = {
    canCreateIssues: isDirectorDefault,
    canReadIssues: true,
    canUpdateIssues: !isAuditorDefault,
    // Fail closed for the known read-only role: a transient RoleManager error
    // must not turn Nexus-Auditor into a writer with no code-review skill.
    canWriteFiles: !isDirectorDefault && !isAuditorDefault,
    canDeploy: isDirectorDefault,
    maxTokens: 12288
  };

  try {
    const rm = new RoleManager({
      baseUrl: PAPERCLIP_BASE_URL,
      token: PAPERCLIP_TOKEN,
      companyId: resolvedCompanyId,
      agentId: agent.id,
      agentName,
      rootDir: ROOT_DIR
    });
    const ctx = await rm.getRoleContext();
    if (ctx) {
      roleName = ctx.role || roleName;
      skillKey = ctx.skillKey || skillKey;
      regulation = ctx.skillContent || ctx.regulation || '';
      if (ctx.privileges) {
        privileges = { ...privileges, ...ctx.privileges };
      }
    }
  } catch (e) {
    logger.warn(`[${agentName}] RoleManager fallback: ${e.message}`);
  }

  const canMutateIssueStatus = Boolean(issue.parentId || privileges.canUpdateIssues);
  if (issue.status !== 'in_progress' && canMutateIssueStatus) {
    await paperclipApiClient.updateIssueStatus(issue.id, 'in_progress');
  }

  const parentDirFromDesc = extractParentDir(issue.description || '');
  let inheritedParentDir = null;
  if (!parentDirFromDesc && issue.parentId) {
    const parentIssue = await paperclipApiClient.getIssue(issue.parentId).catch(() => null);
    if (parentIssue) {
      const parentKey = parentIssue.identifier || parentIssue.id;
      inheritedParentDir = path.join(ROOT_DIR, 'workspace', safeWorkspaceSegment(parentKey));
    }
  }
  // PARENT_DIR приходит из описания тикета (недоверенный ввод) → он обязан лежать
  // внутри ROOT_DIR/workspace. Иначе safeWrite считал бы baseDir=любой каталог и
  // песочница обходилась бы одной строкой в тикете.
  const workspaceDir = await resolveWorkspaceDir(
    parentDirFromDesc || inheritedParentDir,
    issueKey
  );

  // Для аудитора собираем read-only снимок артефактов из рабочей директории
  const workspaceSnapshot =
    roleName === 'auditor'
      ? (await collectWorkspaceSnapshot(workspaceDir)) || `(no files found in ${workspaceDir})`
      : '';

  // Семантический/гибридный поиск по общей памяти роя (workspace/MEMORY.md, G8.2.4)
  // Проверяет loaded_instances в LM Studio (без JIT-загрузки); при отсутствии эмбеддера — BM25.
  let sharedMemory = '';
  try {
    const queryText = [issue.title || '', (issue.description || '').slice(0, 600)]
      .filter(Boolean)
      .join('\n');
    const searchRes = await searchMemory(queryText, {
      workspaceRoot: ROOT_DIR,
      lmStudioUrl: LM_STUDIO_BASE_URL,
      embedModel: process.env.NEXUS_EMBED_MODEL || 'text-embedding-nomic-embed-text-v1.5',
      topK: Number(process.env.NEXUS_MEMORY_TOP_K || 5),
      maxChars: 1500,
      allowHybrid: true
    });
    if (searchRes.hits.length > 0) {
      sharedMemory = sanitizeValue(searchRes.formatted, { role: 'user' });
      logger.log(
        `[${agentName}] Memory search (${searchRes.mode}, hits=${searchRes.hits.length}/${searchRes.totalEntries}, cacheHits=${searchRes.cacheHits})`
      );
    }
  } catch (e) {
    if (!(e instanceof MemoryNotFoundError)) {
      logger.warn(`[${agentName}] Memory search warning: ${e.message}`);
    }
  }

  const messages = buildContext(
    sanitizedIssue,
    agentName,
    roleName,
    skillKey,
    regulation,
    privileges,
    sharedMemory,
    workspaceSnapshot,
    workspaceDir
  );

  // LLM generation + Watchdog
  const abortController = new AbortController();
  let watchdogEscalated = false;
  watchdog = new Watchdog({
    runId: issueKey,
    agentId: agent.id,
    abortController,
    paperclipApi: { baseUrl: PAPERCLIP_BASE_URL, token: PAPERCLIP_TOKEN },
    ticketKey: issue.id,
    lockApi: {
      isLocked: async () => Boolean(activeGpuLock && !activeGpuLock._released),
      releaseLock: async () => {
        if (activeGpuLock) await activeGpuLock.release();
      },
      forceRelease: async () => {
        if (activeGpuLock) await activeGpuLock.release();
      }
    },
    logger,
    onRecovery: async ({ attempt }) => {
      logger.warn(`[${agentName}] Recovery attempt ${attempt} for ${issueKey}`);
      throw new Error('Recovery delegated to next poll cycle');
    },
    onEscalate: async ({ finalError }) => {
      watchdogEscalated = true;
      logger.error(
        `[${agentName}] Escalating ${issueKey} to human: ${finalError?.message || 'unknown'}`
      );
      if (canMutateIssueStatus) {
        await paperclipApiClient.updateIssueStatus(issue.id, 'blocked').catch(() => {});
      }
    }
  });
  watchdog.start();

  // NB: эти значения вычисляются до try и переиспользуются R9-веткой ниже.
  // Раньше они были объявлены внутри try (block scope) и R9 падал с ReferenceError.
  const isAuditor = String(roleName).toLowerCase().includes('auditor') || String(agentName).toLowerCase().includes('auditor');
  const estPromptTokens = Math.ceil(JSON.stringify(messages).length / 3);
  const roleMaxTokens = isAuditor ? 3072 : Math.min(privileges.maxTokens || 8192, 12288);
  const safeMaxTokens = Math.max(1024, Math.min(roleMaxTokens, (config.CONTEXT_TOKENS || 16384) - estPromptTokens - 1024));
  const isDirectorRole = roleName === 'director';
  const specialistTargets = privileges.canCreateIssues
    ? cachedAgents.filter((a) => a.name !== agentName)
    : [];
  const delegationTools = specialistTargets.length > 0 ? buildDelegationTools(specialistTargets) : null;

  let llmOutput = '';
  let llmToolCalls = [];
  try { // outer finally: watchdog MUST be stopped on every exit path (no leaked intervals)
  try {
    const response = await llmClient.chat(messages, {
      role: isDirectorRole ? 'director' : 'executor',
      reasoning: isDirectorRole ? 'on' : 'off',
      preserveReasoning: false,
      ...(delegationTools ? { tools: delegationTools, toolChoice: 'required' } : {}),
      maxTokens: safeMaxTokens,
      firstTokenTimeoutMs: isAuditor ? (config.FIRST_TOKEN_AUDITOR_MS || 240000) : undefined,
      signal: abortController.signal,
      onChunk: () => {
        watchdog?.recordActivity();
      },
      runId: issueKey,
      issueKey: issueKey,
      warm: Boolean(processIssue._warmed)
    });
    processIssue._warmed = true;
    if (isDirectorRole && response.reasoning) {
      logger.log(`[${agentName}] Director reasoning captured (${response.reasoning.length} chars; --no-reasoning-preserve)`);
    }

    watchdog.recordActivity();

    if (response && typeof response[Symbol.asyncIterator] === 'function') {
      for await (const chunk of response) {
        llmOutput += typeof chunk === 'string' ? chunk : (chunk?.content || '');
        watchdog.recordActivity();
      }
    } else if (typeof response === 'string') {
      llmOutput = response;
    } else if (response && typeof response === 'object') {
      llmOutput = response.content || '';
      llmToolCalls = Array.isArray(response.toolCalls) ? response.toolCalls : [];
    }
  } catch (e) {
    logger.error(`[${agentName}] LLM failed for ${issueKey}: ${e.message}`);
    throw e;
  }

  // 1. Запись файлов из вывода модели (только при наличии привилегии canWriteFiles)
  const fileActions = parseFileActions(llmOutput);
  if (fileActions.length > 0) {
    if (!privileges.canWriteFiles) {
      logger.warn(
        `[${agentName}] Privilege guard: role "${roleName}" cannot write files directly (skipping ${fileActions.length} file(s))`
      );
    } else {
      for (const action of fileActions) {
        try {
          await executeFileAction(action, workspaceDir, agentName);
        } catch (e) {
          logger.error(`[${agentName}] File action failed for ${issueKey}: ${e.message}`);
          throw e;
        }
      }
    }
  }

  // 1b. Vision QA для Atlas-CSS (Playwright + Qwen4 Vision, image_min_tokens=1024)
  const isDefaultLmStudio = /^https?:\/\/(127\.0\.0\.1|localhost):1234\/?$/i.test(LM_STUDIO_BASE_URL);
  const visionQaActive =
    process.env.NEXUS_VISION_QA === '1' ||
    (process.env.NEXUS_VISION_QA !== '0' && isDefaultLmStudio);

  if (
    visionQaActive &&
    privileges.canWriteFiles &&
    fileActions.length > 0 &&
    (roleName === 'css' || roleName === 'atlas-css' || shouldRunVisualGate({ labels: Array.isArray(issue.labels) ? issue.labels : [] }))
  ) {
    const htmlCandidate = path.join(workspaceDir, 'index.html');
    const cssCandidate = path.join(workspaceDir, 'styles.css');
    const hasHtml = await fs.access(htmlCandidate).then(() => true).catch(() => false);
    if (hasHtml) {
      try {
        let qaRes = await runVisionQa({
          workspaceDir,
          htmlFilePath: htmlCandidate,
          llmClient,
          imageMinTokens: Number(process.env.NEXUS_VISION_MIN_TOKENS || 1024),
          issueKey,
          logger,
          signal: abortController.signal,
          onChunk: () => watchdog?.recordActivity()
        });

        // 1 цикл автоисправления styles.css при вердикте CHANGES_REQUESTED
        if (!qaRes.ok && qaRes.verdict === 'CHANGES_REQUESTED') {
          const hasCss = await fs.access(cssCandidate).then(() => true).catch(() => false);
          if (hasCss) {
            logger.warn(`[${agentName}] Vision QA requested changes on ${issueKey}; running 1 CSS fix cycle...`);
            const currentCss = await fs.readFile(cssCandidate, 'utf8');
            const fixMessages = [
              {
                role: 'system',
                content: [
                  `You are ${agentName} (Atlas-CSS). Fix the CSS defects reported by Vision QA.`,
                  'Output ONLY the corrected styles.css using:',
                  '===FILE===',
                  'path: styles.css',
                  'content:',
                  '<full corrected CSS>',
                  '===END_FILE==='
                ].join('\n')
              },
              {
                role: 'user',
                content: `Fix the CSS defects reported by Vision QA:\n${qaRes.summary}\n\nCurrent styles.css:\n${currentCss}`
              }
            ];
            const fixOut = await llmClient.chat(fixMessages, {
              role: 'executor',
              maxTokens: privileges.maxTokens,
              issueKey,
              signal: abortController.signal,
              onChunk: () => watchdog?.recordActivity()
            });
            const fixActions = parseFileActions(fixOut?.content || '');
            for (const act of fixActions) {
              await executeFileAction(act, workspaceDir, agentName);
            }
            qaRes = await runVisionQa({
              workspaceDir,
              htmlFilePath: htmlCandidate,
              llmClient,
              imageMinTokens: Number(process.env.NEXUS_VISION_MIN_TOKENS || 1024),
              issueKey,
              logger,
              signal: abortController.signal,
              onChunk: () => watchdog?.recordActivity()
            });
          }
        }

        const qaComment = [
          `**[Vision QA Report → ${agentName}]** (${issueKey})`,
          '',
          qaRes.summary,
          '',
          `Screenshots: ${qaRes.screenshots.map((s) => `${s.name}=${path.basename(s.path)}`).join(', ') || 'none'}`
        ].join('\n');

        await paperclipApiClient.postComment(issue.id, qaComment).catch(() => {});
        if (issue.parentId) {
          await paperclipApiClient.postComment(issue.parentId, qaComment).catch(() => {});
        }
        logger.log(`[${agentName}] Vision QA verdict for ${issueKey}: ${qaRes.verdict}`);
      } catch (e) {
        // A watchdog abort must stop the run: otherwise we would continue,
        // release the GPU lock in the watchdog, and overwrite its `blocked`
        // status with a final `in_review` transition.
        if (abortController.signal.aborted) throw e;
        logger.warn(`[${agentName}] Vision QA warning on ${issueKey}: ${e.message}`);
      }
    }
  }

  if (abortController.signal.aborted) {
    throw new Error(`Run aborted by watchdog before completion for ${issueKey}`);
  }

  // 2. Git-операции (===GIT_COMMIT: ...=== / ===GIT_PUSH: ...===)
  if (privileges.canWriteFiles || privileges.canDeploy) {
    await executeGitMarkers(llmOutput, workspaceDir, agentName);
  }

  // 3. Проверка деплоя (===DEPLOY_VERIFY===)
  if (/===DEPLOY_VERIFY===/.test(llmOutput)) {
    if (!privileges.canDeploy) {
      logger.warn(`[${agentName}] Privilege guard: role "${roleName}" cannot deploy`);
    } else {
      try {
        await deployVerify(workspaceDir);
        logger.log(`[${agentName}] Wrangler deploy --dry-run passed for ${workspaceDir}`);
      } catch (e) {
        logger.warn(`[${agentName}] Deploy verify warning: ${e.message}`);
      }
    }
  }

  // 3b. DevOps-операции (===HEALTH_CHECK: ...=== / ===CLOUD_DEPLOY: ...===)
  await executeDevopsMarkers(llmOutput, { workspaceDir, privileges, agentName, roleName, logger });

  // 3c. Jira-операции (===JIRA_CREATE: ...=== / ===JIRA_COMMENT: ...=== / ===JIRA_TRANSITION: ...===)
  await executeJiraMarkers(llmOutput, { privileges, agentName, roleName, logger });

  // 4. Делегирование дочерних задач (===DELEGATE: AgentName | Task===)
  let delegatedCount = 0;
  let rawMarkers = [];
  try {
    rawMarkers = extractDelegations({ content: llmOutput, toolCalls: llmToolCalls });
    if (rawMarkers.length > 0) {
      const sources = [...new Set(rawMarkers.map((m) => m.source))].join(',');
      logger.log(`[${agentName}] Extracted ${rawMarkers.length} delegation(s) via [${sources}]`);
    }
    if (rawMarkers.length > 0) {
      if (!privileges.canCreateIssues) {
        logger.warn(
          `[${agentName}] Privilege guard: role "${roleName}" cannot create child issues`
        );
      } else {
        cachedAgents = await paperclipApiClient.listAgents(resolvedCompanyId);
        const seenAssignees = new Set();
        const validMarkers = filterValidDelegates(rawMarkers, cachedAgents).filter((m) => {
          const key = m.assigneeName.toLowerCase();
          if (seenAssignees.has(key)) return false;
          seenAssignees.add(key);
          return true;
        });
        for (const marker of validMarkers) {
          const child = await delegateTask(paperclipApiClient, {
            companyId: resolvedCompanyId,
            parentIssueId: issue.id,
            assigneeName: marker.assigneeName,
            taskDescription: marker.taskDescription,
            parentDir: workspaceDir,
            parentIssue: issue
          });
          delegatedCount++;
          logger.log(
            `[${agentName}] Delegated child issue ${child.identifier || child.id} -> ${marker.assigneeName}`
          );
        }
      }
    }
  } catch (e) {
    logger.error(`[${agentName}] Delegation error on ${issueKey}: ${e.message}`);
  }

  // R9 (G8.1-final / narration-guard): если директор заявил делегирование, но 0 детей создано — retry с маркерным форматом.
  const claimedDelegation = /\b(delegat|assign|handoff)\w*/i.test(llmOutput);
  if (delegatedCount === 0 && claimedDelegation && privileges.canCreateIssues) {
    logger.warn(`[${agentName}] R9: claimed delegation but 0 children — retrying with marker format`);
    const repairSystem = `CRITICAL: You must delegate using the format:
===DELEGATE: AgentName | Task description===
Example:
===DELEGATE: Alias-frontend | Create index.html===
Do NOT just describe what you would do — call the tool or emit the marker.
Available agents: ${specialistTargets.map(a => a.name).join(", ")}`;
    const repairMessages = [
      { role: "system", content: repairSystem },
      { role: "user", content: issue.description || issue.title }
    ];
    try {
      const repairResponse = await llmClient.chat(repairMessages, {
        role: isDirectorRole ? "director" : "executor",
        reasoning: "off",
        preserveReasoning: false,
        maxTokens: safeMaxTokens,
        firstTokenTimeoutMs: isAuditor ? (config.FIRST_TOKEN_AUDITOR_MS || 240000) : undefined,
        signal: abortController.signal,
        onChunk: () => watchdog?.recordActivity(),
        runId: issueKey + "-repair",
        issueKey: issueKey
      });
      let repairOutput = "";
      if (repairResponse && typeof repairResponse[Symbol.asyncIterator] === "function") {
        for await (const chunk of repairResponse) repairOutput += typeof chunk === "string" ? chunk : (chunk?.content || "");
      } else if (typeof repairResponse === "string") repairOutput = repairResponse;
      else if (repairResponse && typeof repairResponse === "object") repairOutput = repairResponse.content || "";
      const repairMarkers = extractDelegations({ content: repairOutput, toolCalls: [] });
      if (repairMarkers.length > 0) {
        const validRepair = filterValidDelegates(repairMarkers, cachedAgents);
        for (const marker of validRepair) {
          const child = await delegateTask(paperclipApiClient, {
            companyId: resolvedCompanyId,
            parentIssueId: issue.id,
            assigneeName: marker.assigneeName,
            taskDescription: marker.taskDescription,
            parentDir: workspaceDir,
            parentIssue: issue
          });
          delegatedCount++;
          logger.log(`[${agentName}] R9 repair: delegated ${child.identifier || child.id} -> ${marker.assigneeName}`);
        }
      }
      if (delegatedCount === 0) {
        throw new Error("R9 repair failed: still 0 children after retry (claimed delegation)");
      }
    } catch (e) {
      throw new Error(`R9 narration-guard: ${e.message}`);
    }
  }

  // 5. Приватный отчёт аудитора директору в комментарии
  if (roleName === 'auditor') {
    const cleanReport = llmOutput
      .replace(/<think>[\s\S]*?<\/think>/gi, '')
      .trim() || 'VERDICT: PASS (no issues reported)';
    const commentBody = `**[Private Audit Report → Alias-Director-General]** (${issueKey})\n\n${cleanReport}`;
    await paperclipApiClient.postComment(issue.id, commentBody).catch((e) =>
      logger.warn(`[${agentName}] Failed to post audit comment on ${issueKey}: ${e.message}`)
    );
    if (issue.parentId) {
      await paperclipApiClient.postComment(issue.parentId, commentBody).catch((e) =>
        logger.warn(`[${agentName}] Failed to post audit report to parent ${issue.parentId}: ${e.message}`)
      );
    }
    logger.log(`[${agentName}] Published audit report comment for ${issueKey}`);
  }

  // 6. Запись итога в общую память роя (workspace/MEMORY.md)
  const memMatch = llmOutput.match(/===MEMORY===\s*([\s\S]+?)===END_MEMORY===/);
  const memoryEntry = memMatch
    ? `- [${new Date().toISOString()}] ${issueKey} (${agentName}): ${memMatch[1].trim()}\n`
    : `- [${new Date().toISOString()}] ${issueKey} (${agentName}): ${issue.title} (files=${privileges.canWriteFiles ? fileActions.length : 0}, delegated=${delegatedCount})\n`;
  await appendMemory(issueKey, memoryEntry, { workspaceRoot: ROOT_DIR }).catch((e) =>
    logger.warn(`[${agentName}] Memory append warning: ${e.message}`)
  );

  // Invariant 2: финальная приёмка — только человек (перевод в in_review; дети -> done)
  if (abortController.signal.aborted) {
    throw new Error(`Run aborted by watchdog before final status for ${issueKey}`);
  }
  if (canMutateIssueStatus) {
    const finalStatus = issue.parentId ? 'done' : 'in_review';
    const statusExtra = finalStatus === 'in_review'
      ? { assigneeUserId: issue.createdByUserId || 'local-board', assigneeAgentId: null }
      : {};
    await paperclipApiClient.updateIssueStatus(issue.id, finalStatus, statusExtra);
    logger.log(`[${agentName}] Issue ${issueKey} completed -> moved to ${finalStatus}`);
  } else {
    logger.log(`[${agentName}] Read-only audit completed on ${issueKey} (status preserved: ${issue.status})`);
  }

  // Если это дочерний тикет — пробуждаем родительский тикет директора
  if (issue.parentId) {
    await onChildDone(paperclipApiClient, issue).catch((e) =>
      logger.warn(`[${agentName}] onChildDone failed: ${e.message}`)
    );
  }

  return { delegatedCount };
  } catch (e) {
    // An exception after checkout used to leave the issue in_progress forever
    // (R9 repair failure, post-run API error, ...). Return it to the queue so a
    // new run can pick it up. If the watchdog already escalated to blocked, do
    // not overwrite that human-visible terminal state.
    if (canMutateIssueStatus && !watchdogEscalated && !abortController.signal.aborted) {
      await paperclipApiClient.updateIssueStatus(issue.id, 'todo').catch((resetErr) =>
        logger.warn(`[${agentName}] Failed to return ${issueKey} to todo after error: ${resetErr.message}`)
      );
    }
    throw e;
  } finally {
    // Любой throw после watchdog.start() (R9, PATCH, ...) раньше оставлял таймер жить.
    if (watchdog) {
      watchdog.stop();
      watchdog = null;
    }
  }
}

function safeWorkspaceSegment(value) {
  const s = String(value || '').trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^\.+$/, '');
  return s || 'issue';
}

function isInsideDir(child, parent) {
  const rel = path.relative(parent, child);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

// Возвращает абсолютный путь внутри ROOT_DIR/workspace. Недоверенный candidate
// (маркер ===PARENT_DIR=== из описания тикета / identifier родителя) отклоняется
// fail-closed: пишем в безопасный workspace/<issueKey>.
async function resolveWorkspaceDir(candidate, fallbackKey) {
  const workspaceRoot = path.resolve(ROOT_DIR, 'workspace');
  const fallback = path.resolve(workspaceRoot, safeWorkspaceSegment(fallbackKey));
  // Resolve the deepest existing ancestor, not only the candidate itself: a
  // non-existent \\workspace\\junction\\newdir path previously bypassed the
  // realpath check and mkdir/write then traversed the junction outside.
  const realRoot = await resolveCanonicalPath(workspaceRoot);

  if (candidate) {
    const resolved = path.resolve(String(candidate));
    if (isInsideDir(resolved, workspaceRoot)) {
      const realCandidate = await resolveCanonicalPath(resolved);
      if (isInsideDir(realCandidate, realRoot)) return realCandidate;
      logger.warn(`[workspace-guard] rejected symlinked workspace path outside ${realRoot}: ${candidate}`);
    } else {
      logger.warn(`[workspace-guard] rejected workspace path outside ${workspaceRoot}: ${candidate}`);
    }
  }

  // Validate the fallback too: a pre-existing junction at workspace/<issueKey>
  // must fail closed rather than being trusted as baseDir by safeWrite.
  const realFallback = await resolveCanonicalPath(fallback);
  if (isInsideDir(realFallback, realRoot)) return realFallback;
  throw new Error(`workspace sandbox path is unsafe (escapes ${realRoot}): ${fallback}`);
}

function buildContext(
  issue,
  agentName,
  roleName,
  skillKey,
  regulation,
  privileges,
  sharedMemory,
  workspaceSnapshot = '',
  workspaceDir = null
) {
  const availableTargets = cachedAgents
    .filter((a) => a.name !== agentName)
    .map((a) => `${a.name} (${a.urlKey})`)
    .join(', ');

  let roleInstructions;
  if (privileges.canWriteFiles) {
    const resolvedWsDir =
      workspaceDir ||
      path.join(ROOT_DIR, 'workspace', safeWorkspaceSegment(issue?.identifier || issue?.id || 'default'));
    const wsFolder = path.basename(resolvedWsDir);
    roleInstructions = [
      `- Active workspace root is workspace/${wsFolder}. Output EVERY requested file completely.`,
      '- To create/update a file inside this workspace root, output:',
      '===FILE===',
      'path: relative/path/to/file.ext',
      'content:',
      '<file content>',
      '===END_FILE===',
      '- Use plain relative paths (e.g. index.html, data.js, app.js, styles.css) WITHOUT workspace/ or NEX-... prefixes.',
      '- Keep each file clean and concise (~80-160 lines) so all requested files fit completely in one response.'
    ];
  } else if (roleName === 'auditor') {
    roleInstructions = [
      '- You are a READ-ONLY auditor. DO NOT output ===FILE=== or ===DELEGATE=== markers.',
      '- Output a concise structured audit report addressed to Alias-Director-General (VERDICT, CRITICAL/BLOCKERS, RECOMMENDATIONS).'
    ];
  } else {
    roleInstructions = [
      '- As director, DO NOT output ===FILE=== blocks directly; decompose and delegate execution to specialists.'
    ];
  }

  const systemPrompt = [
    `You are ${agentName} (role: ${roleName}), a member of Nexus Works swarm.`,
    `Active skill: ${skillKey}`,
    `Privileges: canWriteFiles=${privileges.canWriteFiles}, canCreateIssues=${privileges.canCreateIssues}, canDeploy=${privileges.canDeploy}`,
    '',
    'REGULATION:',
    regulation || '(follow standard Nexus Works engineering discipline)',
    '',
    ...(workspaceSnapshot
      ? ['WORKSPACE ARTIFACTS (read-only snapshot):', workspaceSnapshot, '']
      : []),
    ...(sharedMemory
      ? ['SHARED SWARM MEMORY (relevant historical notes; do NOT reuse old NEX-* paths):', sharedMemory.slice(0, 1500), '']
      : []),
    'OUTPUT FORMAT:',
    ...roleInstructions,
    ...(privileges.canCreateIssues
      ? [
          `- CRITICAL: To delegate subtasks to available specialists (${availableTargets}), you MUST call the delegate_subtask tool for each specialist. Never respond with prose like "I have delegated" — always invoke the tool.`,
          '- Fallback formats (if tool calling is unavailable): JSON {"delegations":[{"assigneeName":"ExactAgentName","taskDescription":"..."}]} or ===DELEGATE: ExactAgentName | Clear task description==='
        ]
      : []),
    '- Optional memory note: ===MEMORY=== concise finding ===END_MEMORY===',
    '- Be concise, accurate, and actionable.'
  ].join('\n');

  return [
    { role: 'system', content: systemPrompt },
    {
      role: 'user',
      content: `Issue: ${issue.title}\n\n${issue.description || '(no description)'}`
    }
  ];
}

function parseFileActions(llmOutput) {
  const actions = [];
  const fileRegex =
    /===FILE===\s*path:\s*(.+?)\s*content:\s*([\s\S]+?)===END_FILE===/g;
  let match;
  while ((match = fileRegex.exec(llmOutput)) !== null) {
    actions.push({
      type: 'write-file',
      path: match[1].trim(),
      content: match[2].trim()
    });
  }
  return actions;
}

async function executeFileAction(action, workspaceDir, agentName) {
    if (action.type !== 'write-file') return;

    const normalizedRelPath = String(action.path || '')
      .trim()
      .replace(/^(?:\.[\\/]+)+/, '')
      .replace(/^(?:(?:workspace|NEX-\d+)[\\/]+)+/i, '');

    const { path: fullPath } = await safeWrite(workspaceDir, normalizedRelPath, action.content);

  await validateWithRetry(
    fullPath,
    async () => {
      await validate(fullPath);
    },
    2
  ).catch((e) => {
    logger.warn(`[${agentName}] Validation warning for ${action.path}: ${e.message}`);
  });

  logger.log(`[${agentName}] Wrote file: ${fullPath}`);
}

async function executeGitMarkers(llmOutput, workspaceDir, agentName) {
  const commitMatch = llmOutput.match(/===GIT_COMMIT:\s*(.+?)===/);
  const pushMatch = llmOutput.match(/===GIT_PUSH:\s*(.+?)===/);
  if (!commitMatch && !pushMatch) return;

  try {
    const hasGit = await fs
      .access(path.join(workspaceDir, '.git'))
      .then(() => true)
      .catch(() => false);
    if (!hasGit) {
      logger.warn(`[${agentName}] Skipping git markers: no .git repo in ${workspaceDir}`);
      return;
    }

    if (commitMatch) {
      const status = await gitStatus(workspaceDir);
      // getStatus() returns Array<{status,file}>; callers previously assumed a
      // string and threw on status.trim(), so ===GIT_COMMIT=== never committed.
      const hasChanges = Array.isArray(status)
        ? status.length > 0
        : Boolean(status && String(status).trim().length > 0);
      if (hasChanges) {
        await gitAdd(workspaceDir, ['.']);
        await gitCommit(workspaceDir, commitMatch[1].trim());
        logger.log(`[${agentName}] Git committed: ${commitMatch[1].trim()}`);
      }
    }

    if (pushMatch) {
      const branch = pushMatch[1].trim();
      await gitPush(workspaceDir, 'origin', branch);
      logger.log(`[${agentName}] Git pushed branch: ${branch}`);
    }
  } catch (e) {
    logger.warn(`[${agentName}] Git operation blocked/failed: ${e.message}`);
  }
}

// ─── Main loop (per-run GPU lock — Invariant 8) ─────────────────────────────
async function pollAndProcess() {
  if (!isRunning) return;
  if (currentRun) {
    logger.log('Previous run still active, skipping poll');
    return;
  }

  const issues = await getPendingIssues();
  if (issues.length === 0) return;

  // FIFO по дате создания
  const issue = issues.sort(
    (a, b) => new Date(a.createdAt) - new Date(b.createdAt)
  )[0];

  const issueKey = issue.identifier || issue.id;
  const agent = managedAgents.get(issue.assigneeAgentId) || {
    id: issue.assigneeAgentId,
    name: issue.assigneeAgentId
  };
  const agentName = agent.name || agent.id;

  // Для аудитора дожидаемся завершения соседних дочерних задач до захвата GPU
  if (agentName.toLowerCase().includes('auditor') && issue.parentId) {
    await new Promise((r) => setTimeout(r, 2500));
    const barrierDeadline = Date.now() + (config.TOTAL_TIMEOUT_EXECUTOR_MS || 600000);
    while (Date.now() < barrierDeadline) {
      const allIssues = await paperclipApiClient.listIssues(resolvedCompanyId).catch(() => []);
      const pendingSiblings = Array.isArray(allIssues)
        ? allIssues.filter(
            (s) =>
              s.parentId === issue.parentId &&
              s.id !== issue.id &&
              !['done', 'cancelled', 'blocked'].includes(s.status)
          )
        : [];
      if (pendingSiblings.length === 0) break;
      logger.log(
        `[${agentName}] Waiting for ${pendingSiblings.length} sibling task(s) before audit of ${issueKey}...`
      );
      await new Promise((r) => setTimeout(r, 2500));
    }
  }

  // Захват GPU lock строго на время выполнения одного тикета
  let lock;
  try {
    lock = await acquireGpuLockWithWait(
      agentName,
      `issue:${issueKey}`,
      IS_ONE_SHOT ? (config.TOTAL_TIMEOUT_EXECUTOR_MS || 600000) : 0
    );
    activeGpuLock = lock;
  } catch (e) {
    if (e instanceof GpuLockBusyError) {
      logger.warn(
        `GPU busy (held by PID ${e.owner?.pid}, owner=${e.owner?.owner}); deferring ${issueKey}`
      );
    } else {
      logger.warn(`Failed to acquire GPU lock for ${issueKey}: ${e.message}`);
    }
    return;
  }

  currentRun = issueKey;
  let shouldTriggerImmediateNextPoll = false;

  try {
    // Если Paperclip в one-shot режиме уже перевёл задачу в in_progress — checkout не нужен
    const alreadyCheckedOutByServer =
      IS_ONE_SHOT &&
      issue.status === 'in_progress' &&
      issue.assigneeAgentId === agent.id;

    if (!alreadyCheckedOutByServer) {
      try {
        await paperclipApiClient.checkoutIssue(issue.id, agent.id, [issue.status]);
      } catch (e) {
        logger.warn(`[${agentName}] Checkout failed for ${issueKey}: ${e.message}`);
        if (IS_ONE_SHOT) throw e;
        return;
      }
    }

    const result = await processIssue(issue, agent);
    if (result?.delegatedCount > 0 && !IS_ONE_SHOT) {
      shouldTriggerImmediateNextPoll = true;
    }
  } catch (e) {
    logger.error(`[${agentName}] Run failed for ${issueKey}: ${e.message}`);
    if (IS_ONE_SHOT) throw e;
  } finally {
    currentRun = null;
    activeGpuLock = null;
    await lock.release().catch((e) =>
      logger.error(`Failed to release GPU lock after ${issueKey}: ${e.message}`)
    );
  }

  // В режиме демона сразу подхватываем созданные дочерние тикеты
  if (shouldTriggerImmediateNextPoll && isRunning) {
    setImmediate(() => {
      pollAndProcess().catch(() => {});
    });
  }
}

// ─── Lifecycle ──────────────────────────────────────────────────────────────
async function ensureModelReady() {
  const nativeRes = await fetch(`${LM_STUDIO_BASE_URL}/api/v1/models`, {
    signal: AbortSignal.timeout(10000)
  }).catch(() => null);
  const nativeData = nativeRes && nativeRes.ok ? await nativeRes.json() : null;
  const hasNativeList = Array.isArray(nativeData?.models);
  const alreadyLoaded =
    hasNativeList &&
    nativeData.models.some(
      (m) =>
        (m.key === config.MODEL_NAME || m.id === config.MODEL_NAME) &&
        Array.isArray(m.loaded_instances) &&
        m.loaded_instances.length > 0
    );

  if (!alreadyLoaded) {
    try {
      await llmClient.ensureModelLoaded();
    } catch (loadErr) {
      if (hasNativeList) throw loadErr;
      const oaiRes = await fetch(`${LM_STUDIO_BASE_URL}/v1/models`, {
        signal: AbortSignal.timeout(10000)
      }).catch(() => null);
      const oaiData = oaiRes && oaiRes.ok ? await oaiRes.json() : null;
      const activeInOai =
        Array.isArray(oaiData?.data) &&
        oaiData.data.some((m) => m.id === config.MODEL_NAME);
      if (!activeInOai) throw loadErr;
      logger.warn(`Model "${config.MODEL_NAME}" already in memory; skipping duplicate load`);
    }
  }
}

async function init() {
  logger.log(
    `Initializing nexus-bridge (${IS_ONE_SHOT ? `one-shot task=${ONE_SHOT_TASK_ID || ONE_SHOT_RUN_ID}` : 'daemon'})...`
  );

  // Step 1: Resolve Company & Agents in Paperclip
  await resolveCompanyAndAgents();
  await resolveOneShotTaskId();

  // Step 2: Create LLM client & ensure model is loaded
  llmClient = new LlmClient({
    baseUrl: LM_STUDIO_BASE_URL,
    model: config.MODEL_NAME
  });

  try {
    await ensureModelReady();
    logger.log('Model loaded in LM Studio');
  } catch (e) {
    logger.error(`Failed to load model: ${e.message}`);
    process.exit(1);
  }

  // Step 3: Probe GPU lock availability in daemon mode (one-shot acquires directly)
  if (!IS_ONE_SHOT) {
    const probeLock = new GpuLock({
      owner: 'nexus-bridge-init',
      reason: 'startup-probe',
      leaseMs: 5000
    });
    await probeLock.acquire();
    await probeLock.release();
    logger.log('GPU lock verified (available)');
  }

  logger.log('Initialization complete');
}

async function cleanup() {
  logger.log('Cleaning up...');
  isRunning = false;

  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }

  if (watchdog) {
    watchdog.stop();
    watchdog = null;
  }

  if (activeGpuLock) {
    try {
      await activeGpuLock.release();
      logger.log('Active GPU lock released');
    } catch (e) {
      logger.error(`Failed to release active GPU lock: ${e.message}`);
    }
    activeGpuLock = null;
  }

  logger.log('Cleanup complete');
}

// ─── Verify entry point (единый вход — Invariant 1) ─────────────────────────
export async function verify() {
  if (isRunning) {
    logger.warn('Bridge already running');
    return;
  }

  isRunning = true;

  try {
    await init();
    await pollAndProcess();

    if (IS_ONE_SHOT) {
      logger.log('One-shot execution complete; exiting 0');
      await cleanup();
      process.exit(0);
    }

    pollTimer = setInterval(pollAndProcess, POLL_INTERVAL_MS);
    logger.log(`Polling started (interval: ${POLL_INTERVAL_MS}ms)`);

    process.on('SIGINT', async () => {
      logger.log('SIGINT received, shutting down...');
      await cleanup();
      process.exit(0);
    });

    process.on('SIGTERM', async () => {
      logger.log('SIGTERM received, shutting down...');
      await cleanup();
      process.exit(0);
    });
  } catch (e) {
    logger.error(`Execution failed: ${e.message}`);
    await cleanup();
    process.exit(1);
  }
}

// ─── CLI entry point ────────────────────────────────────────────────────────
const cliPath = process.argv[1]?.replace(/\\/g, '/');
const importPath = import.meta.url.replace(/^file:\/\//, '');
if (cliPath && importPath.endsWith(cliPath)) {
  verify().catch((e) => {
    logger.error(`Fatal error: ${e.message}`);
    process.exit(1);
  });
}
