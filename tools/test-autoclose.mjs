#!/usr/bin/env node
/**
 * test-autoclose — G8.1-final / R8. Юнит-тесты lib/autoclose.mjs (mock-API, без стенда).
 * Запуск: cd C:\PAPERCLIP && node tools\test-autoclose.mjs
 */
import { parseAuditVerdict, decideAutoClose, autoCloseParent } from "../lib/autoclose.mjs";

let passed = 0, failed = 0;
function assert(cond, msg) { if (!cond) throw new Error(msg); }

function makeApi({ children = [], comments = [], parentStatus = "in_review", omit = [], fail = {} } = {}) {
  const events = [];
  const state = { status: parentStatus };
  const api = {
    listChildren: async (pid) => { events.push(["listChildren", pid]); if (fail.listChildren) throw new Error("boom"); return children; },
    listComments: async (pid) => { events.push(["listComments", pid]); return comments; },
    addComment: async (pid, body) => { events.push(["addComment", pid, body]); if (fail.addComment) throw new Error("comment down"); },
    updateStatus: async (pid, status) => { events.push(["updateStatus", pid, status]); state.status = status; },
    _events: events, _state: state,
  };
  for (const k of omit) delete api[k];
  return api;
}
const PARENT = { id: "p1", key: "NEX-88", status: "in_review" };
const doneKids = [{ id: "c1", key: "NEX-88-1", status: "done" }, { id: "c2", key: "NEX-88-2", status: "done" }];
const passComment = [{ authorName: "Nexus-Auditor", createdAt: "2026-12-18T10:00:00Z", body: "Вердикт: PASS" }];

const tests = [
  ["t01_parse_verdict_basic", () => {
    assert(parseAuditVerdict("Вердикт: PASS") === "PASS", "PASS не распознан");
    assert(parseAuditVerdict("Вердикт: CHANGES_REQUESTED") === "CHANGES_REQUESTED", "CR не распознан");
    assert(parseAuditVerdict("без вердикта") === null, "мусор дал вердикт");
    assert(parseAuditVerdict(null) === null, "null дал вердикт");
  }],
  ["t02_parse_verdict_unstructured_prose_fails_closed", () => {
    assert(parseAuditVerdict("CHANGES_REQUESTED, затем PASS") === null, "неструктурированная проза не должна давать вердикт");
    assert(parseAuditVerdict("PASS") === "PASS", "bare PASS должен приниматься");
    assert(parseAuditVerdict("CHANGES_REQUESTED") === "CHANGES_REQUESTED", "bare CHANGES_REQUESTED должен приниматься");
  }],
  ["t02b_parse_verdict_prefers_structured_verdict", () => {
    const text = "**VERDICT:** `CHANGES_REQUESTED`\n\nBLOCKERS: layout is broken.\nPASS criteria are not met yet.";
    assert(parseAuditVerdict(text) === "CHANGES_REQUESTED", "слово PASS в прозе не должно перебивать VERDICT-строку");
    const pass = "- **VERDICT:** PASS\n- BLOCKERS: None\n- RECOMMENDATIONS: improve contrast later";
    assert(parseAuditVerdict(pass) === "PASS", "structured PASS не распознан");
    const ru = "Вердикт: CHANGES_REQUESTED\nPASS after fixes";
    assert(parseAuditVerdict(ru) === "CHANGES_REQUESTED", "русский Вердикт: не распознан");
    assert(parseAuditVerdict("VERDICT=CHANGES_REQUESTED\nPASS later") === "CHANGES_REQUESTED", "VERDICT= не распознан");
    assert(parseAuditVerdict("Итог: CHANGES_REQUESTED\nPASS later") === "CHANGES_REQUESTED", "Итог: не распознан");
    assert(parseAuditVerdict("Do NOT PASS until fixed.") === null, "прозаический PASS не должен давать вердикт");
  }],
  ["t03_empty_children_no_close", () => {
    const d = decideAutoClose({ children: [], auditVerdict: "PASS" });
    assert(d.close === false && d.reason === "no_children", "ловушка every([]) не закрыта");
  }],
  ["t04_not_all_done_no_close", () => {
    const d = decideAutoClose({ children: [...doneKids, { id: "c3", key: "NEX-88-3", status: "in_progress" }], auditVerdict: "PASS" });
    assert(d.close === false && d.reason === "children_not_done", "не все done — закрыт");
    assert(d.pending.includes("NEX-88-3"), "pending не указан");
  }],
  ["t05_all_done_pass_close", () => {
    const d = decideAutoClose({ children: doneKids, auditVerdict: "PASS" });
    assert(d.close === true, "allDone+PASS не закрыл");
  }],
  ["t06_changes_requested_no_close", () => {
    const d = decideAutoClose({ children: doneKids, auditVerdict: "CHANGES_REQUESTED" });
    assert(d.close === false && d.reason === "audit_CHANGES_REQUESTED", "CR закрыл тикет");
  }],
  ["t07_missing_verdict_fail_closed", async () => {
    const api = makeApi({ children: doneKids, comments: [] });
    const r = await autoCloseParent(api, { parentIssue: PARENT });
    assert(r.closed === false && r.reason === "audit_verdict_missing" && r.escalate === true, "нет вердикта — не fail-closed");
    assert(api._state.status === "in_review", "статус изменён без вердикта");
  }],
  ["t08_happy_path_comment_before_done", async () => {
    const api = makeApi({ children: doneKids, comments: passComment });
    const r = await autoCloseParent(api, { parentIssue: PARENT });
    assert(r.closed === true, "happy path не закрыл");
    const ci = api._events.findIndex((e) => e[0] === "addComment");
    const si = api._events.findIndex((e) => e[0] === "updateStatus");
    assert(ci >= 0 && si > ci, "протокол не ДО done (CT-7)");
    assert(api._events[ci][2].includes("workspace/NEX-88/"), "в протоколе нет рабочей директории");
    assert(!api._events[ci][2].includes("==="), "протокол содержит управляющие маркеры");
    assert(api._state.status === "done", "статус не done");
  }],
  ["t09_parent_done_noop", async () => {
    const api = makeApi({ children: doneKids, comments: passComment, parentStatus: "done" });
    const r = await autoCloseParent(api, { parentIssue: { ...PARENT, status: "done" } });
    assert(r.closed === false && r.reason === "parent_terminal_or_missing", "повторный wake не no-op");
    assert(api._events.length === 0, "повторный wake писал в API");
  }],
  ["t10_no_listChildren_fail_closed", async () => {
    const api = makeApi({ children: doneKids, comments: passComment, omit: ["listChildren"] });
    const r = await autoCloseParent(api, { parentIssue: PARENT });
    assert(r.closed === false && r.escalate === true, "нет listChildren — не fail-closed");
    assert(api._events.length === 0, "писал без listChildren");
  }],
  ["t11_no_listComments_fail_closed", async () => {
    const api = makeApi({ children: doneKids, comments: passComment, omit: ["listComments"] });
    const r = await autoCloseParent(api, { parentIssue: PARENT });
    assert(r.closed === false && r.reason === "audit_verdict_missing", "нет listComments — не fail-closed");
  }],
  ["t12_comment_order_createdAt", async () => {
    const comments = [
      { authorName: "Nexus-Auditor", createdAt: "2026-12-18T11:00:00Z", body: "Вердикт: CHANGES_REQUESTED" },
      { authorName: "Alias-Director-General", createdAt: "2026-12-18T12:00:00Z", body: "PASS" },
      { authorName: "Nexus-Auditor", createdAt: "2026-12-18T10:00:00Z", body: "Вердикт: PASS" },
    ];
    const api = makeApi({ children: doneKids, comments });
    const r = await autoCloseParent(api, { parentIssue: PARENT });
    assert(r.closed === false && r.reason === "audit_CHANGES_REQUESTED", "сортировка createdAt/фильтр автора сломаны");
  }],
  ["t13_comment_failure_fail_closed", async () => {
    const api = makeApi({ children: doneKids, comments: passComment, fail: { addComment: true } });
    const r = await autoCloseParent(api, { parentIssue: PARENT });
    assert(r.closed === false && r.reason === "protocol_comment_failed", "сбой протокола не остановил закрытие");
    assert(api._state.status === "in_review", "done без протокола");
  }],
  ["t14_listChildren_throws_fail_closed", async () => {
    const api = makeApi({ children: doneKids, comments: passComment, fail: { listChildren: true } });
    const r = await autoCloseParent(api, { parentIssue: PARENT });
    assert(r.closed === false && r.reason === "listChildren_error" && r.escalate === true, "ошибка API не fail-closed");
  }],
  ["t15_prose_pass_after_changes_requested_stays_open", async () => {
    const comments = [{
      authorName: "Nexus-Auditor",
      createdAt: "2026-12-18T10:00:00Z",
      body: "**VERDICT:** CHANGES_REQUESTED\n\nBLOCKERS: missing login form.\nThe PASS checklist is not satisfied yet."
    }];
    const api = makeApi({ children: doneKids, comments });
    const r = await autoCloseParent(api, { parentIssue: PARENT });
    assert(r.closed === false && r.reason === "audit_CHANGES_REQUESTED", "прозаический PASS после CHANGES_REQUESTED закрыл задачу");
    assert(api._state.status === "in_review", "статус изменён несмотря на CHANGES_REQUESTED");
  }],
];

console.log("autoclose tests (G8.1-final / R8)\n");
for (const [name, fn] of tests) {
  try { await fn(); passed++; console.log(`  ✅ ${name}`); }
  catch (e) { failed++; console.log(`  ❌ ${name}: ${e.message}`); }
}
console.log(`\n${passed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
