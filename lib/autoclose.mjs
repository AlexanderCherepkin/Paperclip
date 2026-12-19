#!/usr/bin/env node
/**
 * autoclose — G8.1-final / R8. Автозакрытие родителя по Хартии v3, инвариант 2.
 *
 * Правило: parent -> done ТОЛЬКО при (children.length > 0) AND все дети done AND вердикт аудитора PASS.
 * Fail-closed: нет вердикта / нет listChildren / ошибка API -> НЕ закрывать, эскалация.
 * CT-7: done-тикет не пробуждается комментариями -> протокол-комментарий пишется ДО перевода в done.
 * Инвариант 1: комментарии сортируются по createdAt (старые -> новые), вердикт = последний.
 * Инвариант 11: в протоколе НЕ используются управляющие маркеры (никаких ===...===).
 *
 * Контракт api (маппится на реальный клиент Paperclip при интеграции):
 *   listChildren(parentId) -> [{ id, key, status }]
 *   listComments(parentId) -> [{ authorName|author|agentName, createdAt, body|text|content }]
 *   addComment(parentId, body)
 *   updateStatus(parentId, status)
 */

export function parseAuditVerdict(text) {
  if (typeof text !== "string") return null;
  // Prefer the structured `VERDICT: ...` line emitted by audit-reviewer. Free
  // prose often mentions PASS ("PASS criteria not met") after the real verdict;
  // taking the last bare keyword could then turn CHANGES_REQUESTED into PASS
  // and auto-close a rejected task.
  const labeled = /(?:^|\n)\s*(?:[-*]\s*)?\*{0,2}(?:verdict|вердикт|итог)\*{0,2}\s*[:=]\s*\*{0,2}\s*[*_`"']*\s*(PASS|CHANGES_REQUESTED)\b/gi;
  let labeledMatch, labeledVerdict = null;
  while ((labeledMatch = labeled.exec(text)) !== null) labeledVerdict = labeledMatch[1];
  if (labeledVerdict) return labeledVerdict;

  // No structured verdict: only accept a bare verdict document. Free prose is
  // ambiguous ("CHANGES_REQUESTED, then PASS" / "do NOT PASS"), so fail closed.
  const exact = text.trim();
  return exact === "PASS" || exact === "CHANGES_REQUESTED" ? exact : null;
}

export function decideAutoClose({ children, auditVerdict }) {
  if (!Array.isArray(children) || children.length === 0) {
    return { close: false, reason: "no_children" }; // ловушка every([]) === true
  }
  const pending = children.filter((c) => !c || c.status !== "done");
  if (pending.length > 0) {
    return { close: false, reason: "children_not_done", pending: pending.map((c) => c?.key ?? c?.id ?? "?") };
  }
  if (auditVerdict !== "PASS") {
    return { close: false, reason: auditVerdict ? `audit_${auditVerdict}` : "audit_verdict_missing" };
  }
  return { close: true, reason: "all_done_and_audit_pass" };
}

export async function autoCloseParent(api, { parentIssue, auditorName = "Nexus-Auditor" } = {}) {
  if (!parentIssue || ["done", "cancelled"].includes(parentIssue.status)) {
    return { closed: false, reason: "parent_terminal_or_missing", escalate: false };
  }
  if (typeof api?.listChildren !== "function") {
    return { closed: false, reason: "listChildren_unavailable", escalate: true };
  }
  let children;
  try { children = await api.listChildren(parentIssue.id); }
  catch (e) { return { closed: false, reason: "listChildren_error", escalate: true, error: e?.message }; }

  let verdict = null;
  if (typeof api.listComments === "function") {
    try {
      const comments = (await api.listComments(parentIssue.id)) ?? [];
      const auditor = comments
        .filter((c) => (c?.authorName ?? c?.author ?? c?.agentName ?? "") === auditorName)
        .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
      const last = auditor[auditor.length - 1];
      verdict = parseAuditVerdict(last?.body ?? last?.text ?? last?.content ?? null);
    } catch { verdict = null; }
  }

  const decision = decideAutoClose({ children, auditVerdict: verdict });
  if (!decision.close) {
    return { closed: false, ...decision, escalate: decision.reason !== "children_not_done" };
  }

  const key = parentIssue.identifier ?? parentIssue.key ?? parentIssue.id;
  const protocol = [
    "[AUTOCLOSE v3] Цикл закрыт автоматически: все дети done, вердикт аудитора PASS.",
    "Приёмка артефакта (PR/деплой) — человек (Хартия v3, инвариант 2).",
    `Правки после закрытия: новый тикет, рабочая директория workspace/${key}/ (передаётся маркером PARENT_DIR), либо reopen через UI.`,
  ].join("\n");
  try { await api.addComment(parentIssue.id, protocol); }
  catch (e) { return { closed: false, reason: "protocol_comment_failed", escalate: true, error: e?.message }; }

  try { await api.updateStatus(parentIssue.id, "done"); }
  catch (e) { return { closed: false, reason: "status_update_failed", escalate: true, error: e?.message }; }

  return { closed: true, reason: "all_done_and_audit_pass" };
}
