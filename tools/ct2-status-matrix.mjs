#!/usr/bin/env node
/**
- CT-2 — матрица переходов статусов + lifecycle мусорного тикета (write-пробы).
- Безопасность: создаётся ОДИН issue без assignee; все write-опации только над ним
- (assertMine); комментарии не пишутся; cleanup в finally. Боковые read-зонды:
- offset-пагинация (U-08), поверхность логов рана (U-06), форма scope грантов (U-11).
- Запуск: cd C:\PAPERCLIP && node tools\ct2-status-matrix.mjs
 */
import fs from "node:fs";
import path from "node:path";

const BASE = (process.env.PAPERCLIP_BASE_URL || "http://127.0.0.1:3100").replace(/\/+$/, "");
const ROOT = process.env.PAPERCLIP_ROOT || "C:\\PAPERCLIP";
const OUT = path.join(ROOT, "workspace", "ct", "ct2");
const CID = process.env.CT_COMPANY_ID || "26398ef0-b096-435c-83cb-e4cac51361ea";
const OLD_IID = process.env.CT_OLD_ISSUE_ID || "e3f8121c-4707-4682-a72c-5e324fd29a50"; // NEX-14, read-only
const OLD_RID = process.env.CT_OLD_RUN_ID || "b8beacd5-8e7e-4286-a5e3-514179999285";
const TIMEOUT_MS = 15000;
const STAMP = new Date().toISOString().replace(/[:.]/g, "-");
const HEADERS = { "content-type": "application/json", accept: "application/json" };
const SECRET_RE = /(token|secret|password|passwd|api_?key|authorization|cookie|jwt|plaintext|material)/i;
const EXEMPT = new Set(["authorizationReason"]);

let CREATED_ID = null;
function assertMine(id) {
  if (!CREATED_ID || id !== CREATED_ID) throw new Error(`OTKAZ: попытка записи по чужому id ${id}`);
  return id;
}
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
    const res = await fetch(url, {
      method, headers: HEADERS, signal: ac.signal,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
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
const getIssue = async (id, tag) => {
  const r = await req(`read-${tag}`, "GET", `/api/issues/${id}`);
  return r.status === 200 ? r.body : null;
};

const L = [];
const say = (s = "") => { L.push(s); console.log(s); };

// --- W1: создание мусорного issue БЕЗ assignee. Первый успех останавливает пробы.
say("== W1: создание CT-тикета (без assignee) ==");
let created = null;
for (const [name, m, p, body] of [
  ["create-scoped", "POST", `/api/companies/${CID}/issues`, { title: "CT-001 junk status-matrix probe", description: "contract test, will be archived" }],
  ["create-scoped-min", "POST", `/api/companies/${CID}/issues`, { title: "CT-001 junk status-matrix probe" }],
  ["create-global", "POST", `/api/issues`, { companyId: CID, title: "CT-001 junk status-matrix probe" }],
]) {
  const r = await req(name, m, p, body);
  if (r.status && r.status < 300 && r.body && r.body.id) { created = r.body; break; }
}
if (!created) { say("СОЗДАНИЕ НЕ УДАЛОСЬ — матрица не снята, смотри snippet выше."); }
else {
  CREATED_ID = created.id;
  say(`создан: id=${CREATED_ID}, identifier=${created.identifier}, status=${created.status}, statusVersion=${created.statusVersion}, assignee=${created.assigneeAgentId ?? "null"}`);

  // --- W2: поиск маршрута перехода статусов.
  say("\n== W2: поиск transition-маршрута ==");
  let cur = await getIssue(CREATED_ID, "after-create");
  const candidates = ["todo", "backlog", "open", "in_progress", "in_review", "blocked", "cancelled", "done"];
  const target = candidates.find((s) => s !== (cur && cur.status));
  let route = null;
  for (const [name, m, p] of [
    ["tr-patch-global", "PATCH", `/api/issues/${assertMine(CREATED_ID)}`],
    ["tr-put-global", "PUT", `/api/issues/${CREATED_ID}`],
    ["tr-post-status", "POST", `/api/issues/${CREATED_ID}/status`],
    ["tr-patch-scoped", "PATCH", `/api/companies/${CID}/issues/${CREATED_ID}`],
  ]) {
    const r = await req(name, m, p, { status: target });
    if (r.status && r.status < 300) { route = { m, p, name }; break; }
  }
  say(route ? `transition-маршрут: ${route.m} ${route.p.replace(BASE, "")}` : "transition-маршрут НЕ найден — матрица только через ошибки ниже");

  // --- W3: матрица переходов + bogus-статус. После каждой пробы — авторитетный GET.
  say("\n== W3: матрица переходов (код + фактический статус после) ==");
  const matrix = [];
  for (const s of [...candidates, "ct_bogus_status"]) {
    if (!route) break;
    const before = await getIssue(CREATED_ID, `pre-${s}`);
    const r = await req(`set-${s}`, route.m, route.p.replace(BASE, ""), { status: s });
    const after = await getIssue(CREATED_ID, `post-${s}`);
    matrix.push({ from: before && before.status, to: s, code: r.status, actual: after && after.status,
                  statusVersion: after && after.statusVersion, err: r.snippet });
    say(`${String(before && before.status).padEnd(12)} -> ${s.padEnd(16)} code=${r.status} actual=${after && after.status} v=${after && after.statusVersion}`);
  }

  // --- W4: cleanup — done (если не done) и archive. Только свой id.
  say("\n== W4: cleanup ==");
  const fin = await getIssue(CREATED_ID, "pre-cleanup");
  if (fin && fin.status !== "done" && route) await req("cleanup-done", route.m, route.p.replace(BASE, ""), { status: "done" });
  for (const [name, m, p] of [
    ["archive-global", "POST", `/api/issues/${CREATED_ID}/archive`],
    ["archive-scoped", "POST", `/api/companies/${CID}/issues/${CREATED_ID}/archive`],
  ]) {
    const r = await req(name, m, p, {});
    if (r.status && r.status < 300) break;
  }
  const end = await getIssue(CREATED_ID, "final");
  say(`итог: status=${end && end.status}, archivedAt=${(end && end.archivedAt) ?? "null"}`);
  say("MATRIX " + JSON.stringify(matrix, null, 2));
}

// --- Боковые read-зонды (U-08, U-06, U-11). Без записи.
say("\n== SIDE: offset-пагинация комментариев NEX-14 ==");
const cf = await req("side-comments-full", "GET", `/api/issues/${OLD_IID}/comments`);
const co = await req("side-comments-off", "GET", `/api/issues/${OLD_IID}/comments?limit=2&offset=2`);
const fid = (Array.isArray(cf.body) && cf.body[2] && cf.body[2].id) || null;
const oid = (Array.isArray(co.body) && co.body[0] && co.body[0].id) || null;
say(`full[2].id=${fid} offset2[0].id=${oid} => offset ${fid && oid ? (fid === oid ? "РАБОТАЕТ" : "НЕ совпадает (cursor-семантика?)") : "ПРОВЕРИТЬ"}`);

say("\n== SIDE: поверхность логов рана ==");
for (const p of [`/api/runs/${OLD_RID}/logs`, `/api/agent-runs/${OLD_RID}/logs`, `/api/issues/${OLD_IID}/runs/${OLD_RID}/logs`])
  await req("side-runlogs", "GET", p);

say("\n== SIDE: форма scope грантов (U-11) ==");
try {
  const d = path.join(ROOT, "workspace", "ct", "ct1c");
  const f = fs.readdirSync(d).find((n) => n.endsWith("agent-detail.json"));
  const r = JSON.parse(fs.readFileSync(path.join(d, f), "utf8"));
  const objs = ((r.body.access && r.body.access.grants) || []).filter((g) => g.scope && typeof g.scope === "object");
  say(JSON.stringify(objs.map((g) => ({ permissionKey: g.permissionKey, scope: g.scope })), null, 2));
} catch (e) { say("scope-зонд: " + e.message); }

// Артефакты.
fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, `${STAMP}-full.json`), JSON.stringify(all, null, 2), "utf8");
fs.writeFileSync(path.join(OUT, `${STAMP}-summary.md`), L.join("\n"), "utf8");
console.log(`\nартефакты: ${OUT}`);