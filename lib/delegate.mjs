#!/usr/bin/env node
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
  const markerRe = /===PARENT_DIR===\s*([^\s\n]+)/;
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
  const parentKey = parentIssue?.key || parentIssue?.issueKey || (parentIssueId || "root").slice(0, 8);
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

  // R7: Проверяем статусы всех детей
  const children = await apiClient.listChildren(parent.id).catch(() => []);
  const allDone = children.length > 0 && children.every(c => c.status === 'done');
  
  if (allDone) {
    // Все дети завершены — переводим директора в done
    await apiClient.updateIssueStatus(parent.id, "done", { assigneeUserId: parent.createdByUserId || "local-board", assigneeAgentId: null });
    return { closed: true, parentId: parent.id };
  } else {
    // Пробуждение директора: переводим parent в in_review
    await apiClient.updateIssueStatus(parent.id, "in_review", { assigneeUserId: parent.createdByUserId || "local-board", assigneeAgentId: null });
    return { woken: true, parentId: parent.id };
  }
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