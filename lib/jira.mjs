// lib/jira.mjs — Jira Cloud REST API v3 коннектор для Nexus Works
// Инвариант 4: секреты только из env, обязательное маскирование в логах и ошибках
// Инвариант 11: входящие данные из Jira санитизируются; управляющие маркеры — только из assistant

import { redactSecrets } from './cloud-deploy.mjs';
import { sanitizeValue } from './sanitize.mjs';

export class JiraError extends Error {
  constructor(operation, message, status = null) {
    super(`[jira:${operation}] ${message}`);
    this.name = 'JiraError';
    this.operation = operation;
    this.status = status;
  }
}

export class JiraPrivilegeError extends Error {
  constructor(roleName, action) {
    super(`[jira-privilege] role "${roleName}" is not allowed to execute ${action}`);
    this.name = 'JiraPrivilegeError';
    this.roleName = roleName;
    this.action = action;
  }
}

function resolveJiraConfig(opts = {}) {
  const baseUrl = (opts.baseUrl || process.env.JIRA_BASE_URL || process.env.JIRA_URL || '')
    .trim()
    .replace(/\/+$/, '');
  const email = (opts.email || process.env.JIRA_EMAIL || '').trim();
  const apiToken = (opts.apiToken || process.env.JIRA_API_TOKEN || '').trim();
  const fetchImpl = opts.fetchImpl || globalThis.fetch;

  const basicEncoded = email && apiToken ? Buffer.from(`${email}:${apiToken}`).toString('base64') : '';
  const secrets = [
    process.env.JIRA_API_TOKEN,
    apiToken,
    basicEncoded,
    ...(opts.secrets || [])
  ].filter((s) => typeof s === 'string' && s.trim().length >= 4);

  return { baseUrl, email, apiToken, basicEncoded, secrets, fetchImpl };
}

function buildAuthHeader({ email, apiToken, basicEncoded }) {
  if (email) {
    return `Basic ${basicEncoded}`;
  }
  return `Bearer ${apiToken}`;
}

function toAdfDocument(text) {
  const clean = String(text || '').trim() || 'Created by Nexus Works';
  return {
    type: 'doc',
    version: 1,
    content: clean.split(/\r?\n/).map((line) => ({
      type: 'paragraph',
      content: line ? [{ type: 'text', text: line }] : []
    }))
  };
}

function extractPlainTextFromAdf(desc) {
  if (!desc) return '';
  if (typeof desc === 'string') return desc;
  if (typeof desc !== 'object') return String(desc);

  const parts = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (typeof node.text === 'string') parts.push(node.text);
    if (Array.isArray(node.content)) {
      for (const child of node.content) walk(child);
      if (node.type === 'paragraph') parts.push('\n');
    }
  };
  walk(desc);
  return parts.join('').trim();
}

async function jiraRequest(operation, method, apiPath, opts = {}, body = null) {
  const cfg = resolveJiraConfig(opts);
  if (!cfg.baseUrl) {
    throw new JiraError(operation, 'JIRA_BASE_URL is missing in environment');
  }
  if (!cfg.apiToken) {
    throw new JiraError(operation, 'JIRA_API_TOKEN is missing in environment');
  }

  const url = `${cfg.baseUrl}${apiPath}`;
  try {
    const res = await cfg.fetchImpl(url, {
      method,
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: buildAuthHeader(cfg)
      },
      ...(body !== null ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(opts.timeoutMs || 10000)
    });

    const rawText = await res.text();
    const safeText = redactSecrets(rawText, cfg.secrets);

    if (!res.ok) {
      throw new JiraError(operation, `HTTP ${res.status}: ${safeText}`, res.status);
    }

    if (!rawText.trim()) return {};
    try {
      return JSON.parse(rawText);
    } catch {
      throw new JiraError(operation, `Invalid JSON response: ${safeText}`);
    }
  } catch (err) {
    if (err instanceof JiraError) throw err;
    throw new JiraError(operation, redactSecrets(err.message, cfg.secrets));
  }
}

/**
 * Чтение задачи Jira с обязательной санитизацией внешних полей (Инвариант 11).
 */
export async function fetchJiraIssue(issueKey, opts = {}) {
  if (!issueKey) throw new JiraError('get-issue', 'issueKey is required');
  const raw = await jiraRequest(
    'get-issue',
    'GET',
    `/rest/api/3/issue/${encodeURIComponent(issueKey)}`,
    opts
  );

  const normalized = {
    id: raw.id || null,
    key: raw.key || issueKey,
    summary: raw.fields?.summary || '',
    description: extractPlainTextFromAdf(raw.fields?.description),
    status: raw.fields?.status?.name || 'To Do',
    priority: raw.fields?.priority?.name || 'Medium',
    labels: Array.isArray(raw.fields?.labels) ? raw.fields.labels : []
  };

  return sanitizeValue(normalized, { role: 'user' });
}

/**
 * Поиск задач Jira по JQL с санитизацией результатов.
 */
export async function searchJiraIssues(jql, opts = {}) {
  const maxResults = opts.maxResults || 20;
  const raw = await jiraRequest(
    'search',
    'POST',
    '/rest/api/3/search/jql',
    opts,
    {
      jql: jql || 'ORDER BY created ASC',
      maxResults,
      fields: ['summary', 'description', 'status', 'priority', 'labels']
    }
  );

  const list = Array.isArray(raw.issues) ? raw.issues : [];
  return list.map((item) =>
    sanitizeValue(
      {
        id: item.id || null,
        key: item.key,
        summary: item.fields?.summary || '',
        description: extractPlainTextFromAdf(item.fields?.description),
        status: item.fields?.status?.name || 'To Do',
        labels: Array.isArray(item.fields?.labels) ? item.fields.labels : []
      },
      { role: 'user' }
    )
  );
}

/**
 * Создание задачи в Jira (REST API v3).
 */
export async function createJiraIssue(payload, opts = {}) {
  const {
    projectKey = process.env.JIRA_PROJECT_KEY,
    summary,
    description = '',
    issueType = 'Task',
    labels = ['nexus-works']
  } = payload || {};

  if (!projectKey || !summary) {
    throw new JiraError('create-issue', 'projectKey and summary are required');
  }

  const created = await jiraRequest(
    'create-issue',
    'POST',
    '/rest/api/3/issue',
    opts,
    {
      fields: {
        project: { key: projectKey },
        summary,
        description: toAdfDocument(description),
        issuetype: { name: issueType },
        labels
      }
    }
  );

  return {
    ok: true,
    id: created.id || null,
    key: created.key || null,
    self: created.self || null
  };
}

/**
 * Добавление комментария в задачу Jira.
 */
export async function addJiraComment(issueKey, commentText, opts = {}) {
  if (!issueKey || !commentText) {
    throw new JiraError('comment', 'issueKey and commentText are required');
  }

  const res = await jiraRequest(
    'comment',
    'POST',
    `/rest/api/3/issue/${encodeURIComponent(issueKey)}/comment`,
    opts,
    { body: toAdfDocument(commentText) }
  );

  return { ok: true, issueKey, commentId: res.id || null };
}

/**
 * Перевод задачи Jira в целевой статус через available transitions.
 */
export async function transitionJiraIssue(issueKey, targetStatusName, opts = {}) {
  if (!issueKey || !targetStatusName) {
    throw new JiraError('transition', 'issueKey and targetStatusName are required');
  }

  const trData = await jiraRequest(
    'get-transitions',
    'GET',
    `/rest/api/3/issue/${encodeURIComponent(issueKey)}/transitions`,
    opts
  );

  const transitions = Array.isArray(trData.transitions) ? trData.transitions : [];
  const needle = targetStatusName.trim().toLowerCase();
  const match = transitions.find(
    (t) =>
      String(t.name || '').toLowerCase() === needle ||
      String(t.to?.name || '').toLowerCase() === needle
  );

  if (!match) {
    const available = transitions.map((t) => t.name).join(', ') || 'none';
    throw new JiraError(
      'transition',
      `Transition "${targetStatusName}" not available for ${issueKey} (available: ${available})`,
      400
    );
  }

  await jiraRequest(
    'transition',
    'POST',
    `/rest/api/3/issue/${encodeURIComponent(issueKey)}/transitions`,
    opts,
    { transition: { id: match.id } }
  );

  return { ok: true, issueKey, transitionId: match.id, status: match.to?.name || match.name };
}

/**
 * Импорт внешней задачи из Jira в Paperclip с жёсткой санитизацией (Инвариант 11).
 */
export async function importJiraIssueToPaperclip(paperclipApiClient, opts = {}) {
  const { companyId, jiraIssue, assigneeAgentId = null } = opts;
  if (!companyId || !jiraIssue?.key) {
    throw new JiraError('import-paperclip', 'companyId and jiraIssue.key are required');
  }

  const cleanIssue = sanitizeValue(jiraIssue, { role: 'user' });
  const title = `[${cleanIssue.key}] ${cleanIssue.summary || 'Imported Jira Issue'}`;
  const description = [
    `Source: Jira (${cleanIssue.key})`,
    `Status: ${cleanIssue.status || 'To Do'}`,
    '',
    cleanIssue.description || ''
  ].join('\n');

  return paperclipApiClient.createIssue(companyId, {
    title,
    description,
    status: 'todo',
    ...(assigneeAgentId ? { assigneeAgentId } : {})
  });
}

/**
 * Парсинг управляющих маркеров Jira из вывода assistant.
 */
export function parseJiraMarkers(llmOutput) {
  if (typeof llmOutput !== 'string' || !llmOutput) return [];
  const actions = [];

  const createRe = /===JIRA_CREATE:\s*([A-Z0-9_]+)\s*\|\s*([^|=\r\n]+?)(?:\s*\|\s*(.+?))?===/gi;
  let cm;
  while ((cm = createRe.exec(llmOutput)) !== null) {
    actions.push({
      type: 'jira-create',
      projectKey: cm[1].trim().toUpperCase(),
      summary: cm[2].trim(),
      description: cm[3] ? cm[3].trim() : ''
    });
  }

  const commentRe = /===JIRA_COMMENT:\s*([A-Z0-9]+-\d+)\s*\|\s*(.+?)===/gi;
  let cmm;
  while ((cmm = commentRe.exec(llmOutput)) !== null) {
    actions.push({
      type: 'jira-comment',
      issueKey: cmm[1].trim().toUpperCase(),
      comment: cmm[2].trim()
    });
  }

  const transitionRe = /===JIRA_TRANSITION:\s*([A-Z0-9]+-\d+)\s*\|\s*(.+?)===/gi;
  let tm;
  while ((tm = transitionRe.exec(llmOutput)) !== null) {
    actions.push({
      type: 'jira-transition',
      issueKey: tm[1].trim().toUpperCase(),
      targetStatus: tm[2].trim()
    });
  }

  return actions;
}

/**
 * Исполнение Jira-маркеров с проверкой ролевых привилегий и маскированием секретов.
 */
export async function executeJiraMarkers(llmOutput, ctx = {}) {
  const {
    privileges = {},
    agentName = 'unknown',
    roleName = 'unknown',
    logger = console,
    strictPrivileges = false,
    fetchImpl = globalThis.fetch
  } = ctx;

  const actions = parseJiraMarkers(llmOutput);
  if (actions.length === 0) return [];

  if (!privileges.canCreateIssues && !privileges.canDeploy) {
    logger.warn(
      `[${agentName}] Privilege guard: role "${roleName}" cannot execute Jira actions (${actions.length} skipped)`
    );
    if (strictPrivileges) {
      throw new JiraPrivilegeError(roleName, actions[0].type);
    }
    return actions.map((a) => ({ ...a, ok: false, skipped: true, reason: 'privilege-denied' }));
  }

  const cfg = resolveJiraConfig({ fetchImpl });
  const results = [];

  for (const action of actions) {
    try {
      if (action.type === 'jira-create') {
        const created = await createJiraIssue(
          {
            projectKey: action.projectKey,
            summary: action.summary,
            description: action.description
          },
          { fetchImpl }
        );
        logger.log(`[${agentName}] Jira issue created: ${created.key}`);
        results.push({ ...action, ok: true, data: created });
      } else if (action.type === 'jira-comment') {
        const commented = await addJiraComment(action.issueKey, action.comment, { fetchImpl });
        logger.log(`[${agentName}] Jira comment added: ${action.issueKey}`);
        results.push({ ...action, ok: true, data: commented });
      } else if (action.type === 'jira-transition') {
        const transitioned = await transitionJiraIssue(action.issueKey, action.targetStatus, {
          fetchImpl
        });
        logger.log(`[${agentName}] Jira transitioned: ${action.issueKey} -> ${transitioned.status}`);
        results.push({ ...action, ok: true, data: transitioned });
      }
    } catch (err) {
      const safeMsg = redactSecrets(err.message, cfg.secrets);
      logger.warn(`[${agentName}] Jira action ${action.type} failed: ${safeMsg}`);
      results.push({ ...action, ok: false, error: safeMsg });
    }
  }

  return results;
}
