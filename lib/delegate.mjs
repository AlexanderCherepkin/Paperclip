#!/usr/bin/env node
import { autoCloseParent } from "./autoclose.mjs";
/**
 * delegate — парсер делегирования задач от директора к исполнителям.
 *
 * Правила (инвариант 11):
 * - Маркер ===DELEGATE: Имя | ТЗ=== извлекается ТОЛЬКО из assistant-вывода
 * - Дочерний тикет создаётся через POST /api/companies/{cid}/issues
 * - ===PARENT_DIR=== передаётся в описании дочернего тикета
 * - Проверка статуса перед захватом (не захватывать уже done/cancelled)
 * - Child done → пробуждение директора (патчим parentId.done → todo)
 *
 * Запуск тестов: cd C:\PAPERCLIP && node tools\test-delegate.mjs
 */

export class DelegateParseError extends Error {
  constructor(msg) { super(msg); this.name = "DelegateParseError"; }
}
export class DelegateStatusError extends Error {
  constructor(msg, status) { super(msg); this.name = "DelegateStatusError"; this.status = status; }
}

export function parseDelegateMarkers(text) {
  if (typeof text !== "string") return [];
  const markerRe = /===DELEGATE:\s*([^|\n]+?)\s*\|\s*((?:(?!===DELEGATE:)[\s\S])+?)===(?![\w=])/g;
  const results = [];
  let match;
  while ((match = markerRe.exec(text)) !== null) {
    const assigneeName = match[1].trim();
    const taskDescription = match[2].trim();
    if (!assigneeName || !taskDescription) continue;
    results.push({ assigneeName, taskDescription, raw: match[0] });
  }
  const declared = (text.match(/===DELEGATE:/g) || []).length;
  if (declared !== results.length) {
    console.warn(`[delegate] parsed ${results.length}/${declared} markers — маркер потерян, проверь формат ТЗ`);
  }
  return results;
}

export function extractParentDir(text) {
  if (typeof text !== "string") return null;
  // Accept both documented forms (===PARENT_DIR=== path and the legacy
  // ===PARENT_DIR: path===) and paths containing spaces. The old [^\s]+ class
  // silently truncated "C:\My Projects\..." and sent the child to fallback.
  const markerRe = /===PARENT_DIR(?:[ \t]*===|:)[ \t]*([^\r\n]+?)(?:[ \t]*===)?[ \t]*(?=\r?\n|$)/;
  const match = text.match(markerRe);
  return match ? match[1].trim() : null;
}

export async function delegateTask(apiClient, opts) {
  const {
    companyId,
    parentIssueId,
    assigneeName,
    taskDescription,
    parentDir = null,
    parentIssue,
  } = opts;

  // Проверка статуса родителя перед созданием child
  if (parentIssue && ["done", "cancelled"].includes(parentIssue.status)) {
    throw new DelegateStatusError(
      `cannot delegate from terminal status: ${parentIssue.status}`,
      parentIssue.status
    );
  }

  // Создание дочернего тикета
  const parentKey = parentIssue?.identifier || parentIssue?.key || parentIssue?.issueKey || (parentIssueId || "root").slice(0, 8);
  const childTitle = `CT-${parentKey}-${assigneeName}-${taskDescription.slice(0, 30)}`;
  let childDescription = taskDescription;
  if (parentDir) {
    childDescription += `\n\n===PARENT_DIR=== ${parentDir}`;
  }
  if (parentIssueId) {
    childDescription += `\n\nParent issue: ${parentIssueId}`;
  }

  const childIssue = await apiClient.createIssue(companyId, {
    title: childTitle,
    description: childDescription,
    assigneeName,
  });

  // Установка parentId
  if (parentIssueId && childIssue.id) {
    await apiClient.setParent(childIssue.id, parentIssueId);
  }

  return childIssue;
}

export async function onChildDone(apiClient, childIssue) {
  if (!childIssue || !childIssue.parentId) return null;

  const parent = await apiClient.getIssue(childIssue.parentId);
  if (!parent) return null;

  // Не пробуждаем, если parent уже в терминальном статусе
  if (["done", "cancelled"].includes(parent.status)) {
    return { skipped: true, reason: "parent_terminal", parentStatus: parent.status };
  }

  // R8 (G8.1-final, Хартия v3): done только при allDone + вердикт аудитора PASS.
  // Fail-closed: нет вердикта / CHANGES_REQUESTED / ошибка API -> in_review + escalate.
  const autocloseApi = {
    listChildren: (id) => apiClient.listChildren(id),
    listComments: (id) => apiClient.listComments(id),
    addComment: (id, body) => apiClient.postComment(id, body),
    updateStatus: (id, status) => apiClient.updateIssueStatus(id, status, {
      assigneeUserId: parent.createdByUserId || "local-board",
      assigneeAgentId: null,
    }),
  };
  const ac = await autoCloseParent(autocloseApi, { parentIssue: parent });
  if (ac.closed) return { closed: true, parentId: parent.id, reason: ac.reason };
  await apiClient.updateIssueStatus(parent.id, "in_review", {
    assigneeUserId: parent.createdByUserId || "local-board",
    assigneeAgentId: null,
  });
  return { woken: true, parentId: parent.id, reason: ac.reason, escalate: !!ac.escalate };
}

export function filterValidDelegates(markers, availableAgents) {
  if (!Array.isArray(markers) || !Array.isArray(availableAgents)) return [];
  const canonicalByKey = new Map();
  for (const a of availableAgents) {
    const canonical = a.name || a.urlKey;
    if (!canonical) continue;
    if (a.name) canonicalByKey.set(a.name.toLowerCase(), canonical);
    if (a.urlKey) canonicalByKey.set(a.urlKey.toLowerCase(), canonical);
  }
  return markers
    .filter((m) => m?.assigneeName && canonicalByKey.has(m.assigneeName.toLowerCase()))
    .map((m) => ({
      ...m,
      assigneeName: canonicalByKey.get(m.assigneeName.toLowerCase())
    }));
}

export const DELEGATE_TOOL_NAME = "delegate_subtask";

export function buildDelegationTools(availableAgents = []) {
  const names = Array.isArray(availableAgents)
    ? [...new Set(availableAgents.map((a) => (typeof a === "string" ? a : a?.name)).filter(Boolean))]
    : [];
  const assigneeProp = names.length > 0
    ? { type: "string", enum: names, description: "Exact name of target specialist agent" }
    : { type: "string", description: "Exact name of target specialist agent" };

  return [
    {
      type: "function",
      function: {
        name: DELEGATE_TOOL_NAME,
        description: "Delegate a concrete engineering or QA subtask to a specialist agent in Nexus Works swarm.",
        parameters: {
          type: "object",
          properties: {
            assigneeName: assigneeProp,
            taskDescription: {
              type: "string",
              description: "Clear, self-contained technical specification for the specialist"
            }
          },
          required: ["assigneeName", "taskDescription"],
          additionalProperties: false
        }
      }
    }
  ];
}

export function buildDelegationResponseFormat(availableAgents = []) {
  const names = Array.isArray(availableAgents)
    ? [...new Set(availableAgents.map((a) => (typeof a === "string" ? a : a?.name)).filter(Boolean))]
    : [];
  const assigneeProp = names.length > 0
    ? { type: "string", enum: names }
    : { type: "string" };

  return {
    type: "json_schema",
    json_schema: {
      name: "delegation_plan",
      strict: true,
      schema: {
        type: "object",
        properties: {
          delegations: {
            type: "array",
            items: {
              type: "object",
              properties: {
                assigneeName: assigneeProp,
                taskDescription: { type: "string" }
              },
              required: ["assigneeName", "taskDescription"],
              additionalProperties: false
            }
          }
        },
        required: ["delegations"],
        additionalProperties: false
      }
    }
  };
}

export function parseDelegationToolCalls(toolCalls) {
  if (!Array.isArray(toolCalls)) return [];
  const results = [];
  for (const tc of toolCalls) {
    const fn = tc?.function;
    if (!fn || fn.name !== DELEGATE_TOOL_NAME) continue;
    let args = fn.arguments;
    if (typeof args === "string") {
      try {
        args = JSON.parse(args);
      } catch {
        continue;
      }
    }
    const assigneeName = String(args?.assigneeName || "").trim();
    const taskDescription = String(args?.taskDescription || "").trim();
    if (!assigneeName || !taskDescription) continue;
    results.push({
      assigneeName,
      taskDescription,
      source: "tool_call",
      toolCallId: tc.id || null
    });
  }
  return results;
}

export function parseStructuredDelegations(text) {
  if (typeof text !== "string") return [];
  const trimmed = text.trim();
  if (!trimmed) return [];

  const candidates = [trimmed];
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]+?)```/i);
  if (fenced) candidates.unshift(fenced[1].trim());

  for (const raw of candidates) {
    if (!raw.startsWith("{") && !raw.startsWith("[")) continue;
    try {
      const parsed = JSON.parse(raw);
      const list = Array.isArray(parsed) ? parsed : parsed?.delegations;
      if (!Array.isArray(list)) continue;
      const out = [];
      for (const item of list) {
        const assigneeName = String(item?.assigneeName || item?.assignee || "").trim();
        const taskDescription = String(item?.taskDescription || item?.task || "").trim();
        if (!assigneeName || !taskDescription) continue;
        out.push({ assigneeName, taskDescription, source: "json_schema" });
      }
      if (out.length > 0) return out;
    } catch {
      // ignore non-JSON text
    }
  }
  return [];
}

export function extractDelegations({ content = "", toolCalls = [] } = {}) {
  const fromTools = parseDelegationToolCalls(toolCalls);
  if (fromTools.length > 0) return fromTools;

  const fromJson = parseStructuredDelegations(content);
  if (fromJson.length > 0) return fromJson;

  return parseDelegateMarkers(content).map((m) => ({
    ...m,
    source: "marker"
  }));
}
