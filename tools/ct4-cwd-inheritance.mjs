#!/usr/bin/env node
/**
 * CT-4 — наследование cwd на уровне рана.
 * Сначала ищем поверхность запуска рана через checkout с несуществующим agentId
 * (безопасно: агент не проснётся). Если получится — проверяем environmentLease.
 * Запуск: cd C:\PAPERCLIP; node tools\ct4-cwd-inheritance.mjs
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const BASE = (process.env.PAPERCLIP_BASE_URL || "http://127.0.0.1:3100").replace(/\/+$/, "");
const ROOT = process.env.PAPERCLIP_ROOT || "C:\\PAPERCLIP";
const OUT = path.join(ROOT, "workspace", "ct", "ct4");
const CID = process.env.CT_COMPANY_ID || "26398ef0-b096-435c-83cb-e4cac51361ea";
const TIMEOUT_MS = 15000;
const STAMP = new Date().toISOString().replace(/[:.]/g, "-");
const HEADERS = { "content-type": "application/json", accept: "application/json" };
const SECRET_RE = /(token|secret|password|passwd|api_?key|authorization|cookie|jwt|plaintext|material)/i;
const EXEMPT = new Set(["authorizationReason"]);
const MINE = new Set();
const rnd = () => crypto.randomUUID();
function assertMine(id) { if (!MINE.has(id)) throw new Error(`OTKAZ: чужой id ${id}`); return id; }
function redact(v, depth = 0) {
  if (depth > 6) return "[deep]";
  if (v === null) return null;
  if (Array.isArray(v)) { const c = v.slice(0, 50).map((x) => redact(x, depth + 1)); if (v.length > 50) c.push(`…[+${v.length - 50}]`); return c; }
  if (typeof v === "object") { const o = {}; for (const [k, val] of Object.entries(v)) o[k] = (!EXEMPT.has(k) && SECRET_RE.test(k)) ? "[REDACTED]" : redact(val, depth + 1); return o; }
  if (typeof v === "string" && v.length > 500) return v.slice(0, 500) + `…[+${v.length - 500}]`;
  return v;
}
const all = [];
async function req(name, method, urlPath, body) {
  const url = BASE + urlPath;
  const t0 = Date.now();
  const ac = new AbortController();
  const to = setTimeout(() => ac.abort(), TIMEOUT_MS);
  let rec;
  try {
    const res = await fetch(url, { method, headers: HEADERS, signal: ac.signal,
      body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let parsed = null, kind = "text";
    try { parsed = JSON.parse(text); kind = "json"; } catch { parsed = text; }
    rec = { name, method, url, status: res.status, ms: Date.now() - t0, bodyKind: kind,
            body: redact(parsed), snippet: res.status >= 400 ? text.slice(0, 300) : undefined };
  } catch (err) {
    rec = { name, method, url, ms: Date.now() - t0, error: err?.name === "AbortError" ? "timeout" : (err?.message || String(err)) };
  } finally { clearTimeout(to); }
  all.push(rec);
  console.log(`[${rec.status ?? "ERR"}] ${method.padEnd(5)} ${name.padEnd(26)} ${String(rec.ms).padStart(5)}ms` +
    (rec.snippet ? `\n        ${rec.snippet.replace(/\s+/g, " ")}` : ""));
  return rec;
}
const getIssue = async (id, tag) => { const r = await req(`read-${tag}`, "GET", `/api/issues/${assertMine(id)}`); return r.status === 200 ? r.body : null; };
const L = []; const say = (s = "") => { L.push(s); console.log(s); };

// W1: создание родителя без assignee.
say("== W1: создание родителя (без assignee) ==");
const pc = await req("create-parent", "POST", `/api/companies/${CID}/issues`,
  { title: "CT-004 cwd inheritance probe", description: "contract test, will be archived" });
const P = pc.body && pc.body.id;
if (!P) { say("родитель не создан — стоп."); }
else {
  MINE.add(P);
  say(`parent: id=${P}, identifier=${pc.body.identifier}, status=${pc.body.status}`);

  // W2: checkout с несуществующим agentId → структура ошибки.
  say("\n== W2: checkout с несуществующим agentId ==");
  const fakeAgent = rnd();
  const co = await req("checkout-fake", "POST", `/api/issues/${P}/checkout`,
    { agentId: fakeAgent, expectedStatuses: ["backlog", "todo"] });
  say(`checkout ответ: ${co.status}, тело: ${JSON.stringify(co.body, null, 2)}`);

  // W3: попытка назначить assignee и запустить ран через UI-механизм (если есть).
  say("\n== W3: поиск поверхности запуска рана ==");
  // Пробуем PATCH с assigneeAgentId (несуществующим) → возможно, это триггерит ран
  const pa = await req("patch-assignee", "PATCH", `/api/issues/${P}`,
    { assigneeAgentId: fakeAgent });
  say(`patch-assignee: ${pa.status}`);
  const afterAssign = await getIssue(P, "post-assign");
  say(`assigneeAgentId после PATCH: ${afterAssign && afterAssign.assigneeAgentId}`);

  // W4: дочерний тикет с parentId.
  say("\n== W4: дочерний тикет ==");
  const cc = await req("create-child", "POST", `/api/companies/${CID}/issues`,
    { title: "CT-004 child probe", description: "contract test, will be archived", parentId: P });
  const C = cc.body && cc.body.id;
  if (C) {
    MINE.add(C);
    say(`child: id=${C}, identifier=${cc.body.identifier}, parentId=${cc.body.parentId}`);
    const child = await getIssue(C, "child");
    say(`child cwd: ${(child && child.currentExecutionWorkspace || {}).cwd ?? "null"}`);
  } else say("дочерний тикет не создан");

  // W5: проверка runs у родителя (если ран запустился).
  say("\n== W5: runs у родителя ==");
  const runs = await req("parent-runs", "GET", `/api/issues/${P}/runs`);
  const runsList = Array.isArray(runs.body) ? runs.body : [];
  say(`runs count: ${runsList.length}`);
  if (runsList.length > 0) {
    const firstRun = runsList[0];
    say(`first run: runId=${firstRun.runId}, status=${firstRun.status}, environmentLease=${JSON.stringify(firstRun.environmentLease || null)}`);
  }

  // W6: если ран есть — проверяем дочерний.
  if (C && runsList.length > 0) {
    say("\n== W6: runs у дочернего ==");
    const childRuns = await req("child-runs", "GET", `/api/issues/${C}/runs`);
    const childRunsList = Array.isArray(childRuns.body) ? childRuns.body : [];
    say(`child runs count: ${childRunsList.length}`);
    if (childRunsList.length > 0) {
      const firstChildRun = childRunsList[0];
      say(`first child run: runId=${firstChildRun.runId}, environmentLease=${JSON.stringify(firstChildRun.environmentLease || null)}`);
    }
  }
}

// W7: cleanup.
say("\n== W7: cleanup ==");
for (const id of [P, C]) {
  if (!id) continue;
  const cur = await getIssue(id, `cur-${id.slice(0, 4)}`);
  if (cur && cur.status !== "done") await req(`cleanup-done-${id.slice(0, 4)}`, "PATCH", `/api/issues/${id}`, { status: "done" });
  await req(`cleanup-ar-${id.slice(0, 4)}`, "POST", `/api/issues/${id}/inbox-archive`, {});
}
say("cleanup завершён");

fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, `${STAMP}-full.json`), JSON.stringify(all, null, 2), "utf8");
fs.writeFileSync(path.join(OUT, `${STAMP}-summary.md`), L.join("\n"), "utf8");
console.log(`\nартефакты: ${OUT}`);