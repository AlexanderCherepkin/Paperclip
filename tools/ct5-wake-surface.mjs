#!/usr/bin/env node
/**
 * CT-5 — поиск wake-поверхности.
 * Стратегия безопасности:
 * 1. Read-only анализ activity NEX-14 (у него есть runs с wakeupRequestId).
 * 2. Write-пробы только на мусорных тикетах (cleanup в finally).
 * 3. Checkout через paused агента (Atlas-CSS: status=paused) — должен отказать без запуска рана.
 * Запуск: cd C:\PAPERCLIP; node tools\ct5-wake-surface.mjs
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const BASE = (process.env.PAPERCLIP_BASE_URL || "http://127.0.0.1:3100").replace(/\/+$/, "");
const ROOT = process.env.PAPERCLIP_ROOT || "C:\\PAPERCLIP";
const OUT = path.join(ROOT, "workspace", "ct", "ct5");
const CID = process.env.CT_COMPANY_ID || "26398ef0-b096-435c-83cb-e4cac51361ea";
const OLD_IID = process.env.CT_OLD_ISSUE_ID || "e3f8121c-4707-4682-a72c-5e324fd29a50"; // NEX-14, read-only
const PAUSED_AGENT_ID = process.env.CT_PAUSED_AGENT_ID || "56ee7eca-3c58-4718-a020-d93b9d0ed193"; // Atlas-CSS (paused)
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

// W1: read-only анализ activity NEX-14 на wake-события.
say("== W1: activity NEX-14 (read-only) — поиск wake-событий ==");
const act = await req("nex14-activity", "GET", `/api/issues/${OLD_IID}/activity`);
const actList = Array.isArray(act.body) ? act.body : [];
say(`events count: ${actList.length}`);
const wakeActions = actList.filter((e) => /wake|retry|repair|trigger/i.test(e.action));
say(`wake-related events: ${wakeActions.length}`);
for (const e of wakeActions) {
  say(`  action=${e.action}, actorType=${e.actorType}, details=${JSON.stringify(e.details || {})}`);
}

// W2: read-only анализ runs NEX-14 на wakeupRequestId.
say("\n== W2: runs NEX-14 (read-only) — wakeupRequestId ==");
const runs = await req("nex14-runs", "GET", `/api/issues/${OLD_IID}/runs`);
const runsList = Array.isArray(runs.body) ? runs.body : [];
say(`runs count: ${runsList.length}`);
for (const r of runsList.slice(0, 3)) {
  say(`  runId=${r.runId}, wakeupRequestId=${r.wakeupRequestId ?? "null"}, wakeCommentId=${r.wakeCommentId ?? "null"}`);
}

// W3: создание мусорного тикета с assignee=paused агент.
say("\n== W3: создание мусорного тикета (assignee=paused агент) ==");
const pc = await req("create-mine", "POST", `/api/companies/${CID}/issues`,
  { title: "CT-005 wake surface probe", description: "contract test, will be archived", assigneeAgentId: PAUSED_AGENT_ID });
const P = pc.body && pc.body.id;
if (!P) { say("тикет не создан — стоп."); }
else {
  MINE.add(P);
  say(`mine: id=${P}, identifier=${pc.body.identifier}, assignee=${pc.body.assigneeAgentId}, status=${pc.body.status}`);

  // W4: checkout с paused агентом → должен отказать (lifecycleState=verifying, status=paused).
  say("\n== W4: checkout с paused агентом (Atlas-CSS) ==");
  const co = await req("checkout-paused", "POST", `/api/issues/${P}/checkout`,
    { agentId: PAUSED_AGENT_ID, expectedStatuses: ["backlog", "todo"] });
  say(`checkout ответ: ${co.status}, тело: ${JSON.stringify(co.body, null, 2)}`);

  // W5: попытка POST /api/issues/{id}/wake (если есть).
  say("\n== W5: POST /api/issues/{id}/wake ==");
  await req("wake-post", "POST", `/api/issues/${P}/wake`, { agentId: PAUSED_AGENT_ID });

  // W6: попытка POST /api/issues/{id}/comments с wake-полем.
  say("\n== W6: POST /api/issues/{id}/comments с wake-полем ==");
  const cmt = await req("comment-wake", "POST", `/api/issues/${P}/comments`,
    { body: "CT-005 wake probe", wake: true, isWake: true });
  say(`comment ответ: ${cmt.status}`);

  // W7: проверка runs после всех попыток.
  say("\n== W7: runs после попыток ==");
  const runsAfter = await req("mine-runs", "GET", `/api/issues/${P}/runs`);
  const runsAfterList = Array.isArray(runsAfter.body) ? runsAfter.body : [];
  say(`runs count: ${runsAfterList.length}`);
}

// W8: cleanup.
say("\n== W8: cleanup ==");
if (P) {
  const cur = await getIssue(P, "cur");
  if (cur && cur.status !== "done") await req("cleanup-done", "PATCH", `/api/issues/${P}`, { status: "done" });
  await req("cleanup-ar", "POST", `/api/issues/${P}/inbox-archive`, {});
  say("cleanup завершён");
}

fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, `${STAMP}-full.json`), JSON.stringify(all, null, 2), "utf8");
fs.writeFileSync(path.join(OUT, `${STAMP}-summary.md`), L.join("\n"), "utf8");
console.log(`\nартефакты: ${OUT}`);
