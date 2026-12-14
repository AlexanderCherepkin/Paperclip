#!/usr/bin/env node
/**
- CT-3 — claim/checkout-поверхность, parentId-наследование cwd, reopen из done,
- archive-маршрут. Записи только по id из множества MINE (свои мусорные тикеты).
- Assignee не ставится → пробуждений агентов нет.
- Запуск: cd C:\PAPERCLIP; node tools\ct3-claim-parent.mjs
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const BASE = (process.env.PAPERCLIP_BASE_URL || "http://127.0.0.1:3100").replace(/\/+$/, "");
const ROOT = process.env.PAPERCLIP_ROOT || "C:\\PAPERCLIP";
const OUT = path.join(ROOT, "workspace", "ct", "ct3");
const CID = process.env.CT_COMPANY_ID || "26398ef0-b096-435c-83cb-e4cac51361ea";
const DONE_ID = process.env.CT_DONE_ISSUE_ID || "da083c1c-1e13-49df-923c-068c950c6c25"; // NEX-15, наш мусор из CT-2
const TIMEOUT_MS = 15000;
const STAMP = new Date().toISOString().replace(/[:.]/g, "-");
const HEADERS = { "content-type": "application/json", accept: "application/json" };
const SECRET_RE = /(token|secret|password|passwd|api_?key|authorization|cookie|jwt|plaintext|material)/i;
const EXEMPT = new Set(["authorizationReason"]);
const MINE = new Set([DONE_ID]);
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

// W1: родитель CT-002.
say("== W1: создание родителя ==");
const pc = await req("create-parent", "POST", `/api/companies/${CID}/issues`,
  { title: "CT-002 claim+parent probe", description: "contract test, will be closed" });
const P = pc.body && pc.body.id;
let C = null;
if (!P) { say("родитель не создан — стоп."); }
else {
  MINE.add(P);
  say(`parent: id=${P}, identifier=${pc.body.identifier}, cwd=${(pc.body.currentExecutionWorkspace || {}).cwd ?? "null"}`);

  // W2: кандидаты checkout/claim-поверхности (U-02).
  say("\n== W2: checkout/claim-поверхность ==");
  const fakeRun = rnd();
  for (const [name, p] of [
    ["checkout", `/api/issues/${P}/checkout`], ["claim", `/api/issues/${P}/claim`],
    ["acquire", `/api/issues/${P}/acquire`], ["lock", `/api/issues/${P}/lock`],
  ]) await req(`co-${name}`, "POST", p, { runId: fakeRun });

  // W3: клиентская запись claim-полей — серверные они или нет.
  say("\n== W3: клиентская запись claim-полей ==");
  await req("patch-claim", "PATCH", `/api/issues/${P}`, { claimEpoch: 7, claimHolderAgentId: rnd() });
  const after = await getIssue(P, "post-claim");
  say(`claimEpoch после PATCH: ${after && after.claimEpoch}, claimHolderAgentId: ${after && after.claimHolderAgentId}`);

  // W4: дочерний тикет с parentId (U-04).
  say("\n== W4: дочерний тикет и наследование cwd ==");
  let cc = await req("create-child", "POST", `/api/companies/${CID}/issues`,
    { title: "CT-003 child probe", description: "contract test, will be closed", parentId: P });
  C = cc.body && cc.body.id;
  if (C && cc.body.parentId !== P) {
    await req("patch-parentId", "PATCH", `/api/issues/${C}`, { parentId: P });
  }
  if (!C && cc.status === 400) {
    cc = await req("create-child-min", "POST", `/api/companies/${CID}/issues`, { title: "CT-003 child probe" });
    C = cc.body && cc.body.id;
    if (C) { MINE.add(C); await req("patch-parentId2", "PATCH", `/api/issues/${C}`, { parentId: P }); }
  }
  if (C) {
    MINE.add(C);
    const child = await getIssue(C, "child");
    const parent = await getIssue(P, "parent2");
    say(`child: id=${C}, identifier=${child && child.identifier}, parentId=${child && child.parentId}`);
    say(`parent cwd: ${(parent && parent.currentExecutionWorkspace || {}).cwd ?? "null"}`);
    say(`child  cwd: ${(child && child.currentExecutionWorkspace || {}).cwd ?? "null"}`);
    say(`preference child: ${child && child.executionWorkspacePreference}`);
  } else say("дочерний тикет не создан — U-04 остаётся open");
}

// W5: reopen-матрица из done на NEX-15 (U-13).
say("\n== W5: reopen из done (NEX-15) ==");
for (const s of ["todo", "backlog", "in_review", "in_progress", "blocked", "cancelled", "done"]) {
  const before = await getIssue(DONE_ID, `pre-${s}`);
  const r = await req(`reopen-${s}`, "PATCH", `/api/issues/${DONE_ID}`, { status: s });
  const after = await getIssue(DONE_ID, `post-${s}`);
  say(`${String(before && before.status).padEnd(12)} -> ${s.padEnd(12)} code=${r.status} actual=${after && after.status}`);
}

// W6: archive-маршрут (U-12) на NEX-15.
say("\n== W6: archive-маршрут ==");
let archivedVia = null;
for (const [name, m, p, body] of [
  ["inbox-archive", "POST", `/api/issues/${DONE_ID}/inbox-archive`, {}],
  ["inbox-archive2", "POST", `/api/issues/${DONE_ID}/inbox/archive`, {}],
  ["patch-archivedAt", "PATCH", `/api/issues/${DONE_ID}`, { archivedAt: new Date().toISOString() }],
]) {
  const r = await req(`ar-${name}`, m, p, body);
  if (r.status && r.status < 300) { archivedVia = name; break; }
}
const fin15 = await getIssue(DONE_ID, "final15");
say(`NEX-15 archivedAt: ${(fin15 && fin15.archivedAt) ?? "null"} (маршрут: ${archivedVia ?? "не найден"})`);

// W7: cleanup своих: done + архив, если маршрут найден.
say("\n== W7: cleanup ==");
for (const id of [P, C]) {
  if (!id) continue;
  const cur = await getIssue(id, `cur-${id.slice(0, 4)}`);
  if (cur && cur.status !== "done") await req(`cleanup-done-${id.slice(0, 4)}`, "PATCH", `/api/issues/${id}`, { status: "done" });
  if (archivedVia === "inbox-archive") await req(`cleanup-ar-${id.slice(0, 4)}`, "POST", `/api/issues/${id}/inbox-archive`, {});
  if (archivedVia === "inbox-archive2") await req(`cleanup-ar-${id.slice(0, 4)}`, "POST", `/api/issues/${id}/inbox/archive`, {});
  if (archivedVia === "patch-archivedAt") await req(`cleanup-ar-${id.slice(0, 4)}`, "PATCH", `/api/issues/${id}`, { archivedAt: new Date().toISOString() });
}
say("cleanup завершён");

fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, `${STAMP}-full.json`), JSON.stringify(all, null, 2), "utf8");
fs.writeFileSync(path.join(OUT, `${STAMP}-summary.md`), L.join("\n"), "utf8");
console.log(`\nартефакты: ${OUT}`);