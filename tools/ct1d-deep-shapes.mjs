#!/usr/bin/env node
/**
 * CT-1d — глубокие shapes, круг 2: runs, activity, ключи secrets, enum скиллов по реальным
 * полям, ростер агентов, полный cwd executionWorkspace, limit/порядок комментариев.
 * Только GET. Артефакты: workspace\ct\ct1d\.
 * Запуск: cd C:\PAPERCLIP && node tools\ct1d-deep-shapes.mjs
 */
import fs from "node:fs";
import path from "node:path";

const BASE = (process.env.PAPERCLIP_BASE_URL || "http://127.0.0.1:3100").replace(/\/+$/, "");
const ROOT = process.env.PAPERCLIP_ROOT || "C:\\PAPERCLIP";
const OUT = path.join(ROOT, "workspace", "ct", "ct1d");
const CID = process.env.CT_COMPANY_ID || "26398ef0-b096-435c-83cb-e4cac51361ea";
const IID = process.env.CT_ISSUE_ID || "e3f8121c-4707-4682-a72c-5e324fd29a50";
const TIMEOUT_MS = 10000;
const STAMP = new Date().toISOString().replace(/[:.]/g, "-");
const HEADERS = { accept: "application/json" };
const SECRET_RE = /(token|secret|password|passwd|api_?key|authorization|cookie|jwt|plaintext|material)/i;
const EXEMPT = new Set(["authorizationReason"]); // ложноположительный из run 3: не секрет

function redact(v, depth = 0) {
  if (depth > 6) return "[deep]";
  if (v === null) return null;
  if (Array.isArray(v)) { const c = v.slice(0, 50).map((x) => redact(x, depth + 1)); if (v.length > 50) c.push(`…[+${v.length - 50}]`); return c; }
  if (typeof v === "object") { const o = {}; for (const [k, val] of Object.entries(v)) o[k] = (!EXEMPT.has(k) && SECRET_RE.test(k)) ? "[REDACTED]" : redact(val, depth + 1); return o; }
  if (typeof v === "string" && v.length > 500) return v.slice(0, 500) + `…[+${v.length - 500}]`;
  return v;
}
function typeOf(v) {
  if (v === null) return "null";
  if (Array.isArray(v)) return `array[${v.length}]`;
  const t = typeof v;
  if (t === "string") return v.length > 48 ? `string("${v.slice(0, 48)}…")` : `string("${v}")`;
  if (t === "object") { const k = Object.keys(v); return `object{${k.slice(0, 12).join(",")}${k.length > 12 ? ",…" : ""}}`; }
  return `${t}(${v})`;
}
function fieldMap(obj, depth = 0) {
  if (obj === null || typeof obj !== "object") return typeOf(obj);
  if (Array.isArray(obj)) return obj.length ? [`array[${obj.length}] of`, fieldMap(obj[0], depth + 1)] : "array[0]";
  if (depth > 2) return typeOf(obj);
  const out = {};
  for (const [k, v] of Object.entries(obj)) out[k] = (!EXEMPT.has(k) && SECRET_RE.test(k)) ? "[REDACTED]" : (v && typeof v === "object" ? fieldMap(v, depth + 1) : typeOf(v));
  return out;
}
function asList(body) {
  if (Array.isArray(body)) return body;
  if (body && typeof body === "object")
    for (const k of ["items", "data", "issues", "agents", "companies", "skills", "comments", "runs", "events", "activity", "secrets", "results", "rows", "records", "list"])
      if (Array.isArray(body[k])) return body[k];
  return null;
}
function distinct(list, key) {
  const s = new Set();
  for (const el of list || []) if (el && typeof el === "object" && el[key] !== undefined)
    s.add(typeof el[key] === "object" ? JSON.stringify(el[key]) : String(el[key]));
  return [...s];
}
function orderCheck(list, key = "createdAt") {
  const seq = (list || []).map((el) => el && el[key]).filter((x) => typeof x === "string" || typeof x === "number");
  if (seq.length < 2) return `n=${seq.length} — мало для вердикта`;
  let asc = true, desc = true;
  for (let i = 1; i < seq.length; i++) { if (seq[i] < seq[i - 1]) asc = false; if (seq[i] > seq[i - 1]) desc = false; }
  return `n=${seq.length}, first=${seq[0]}, last=${seq[seq.length - 1]}, order=${asc && desc ? "FLAT" : asc ? "ASC" : desc ? "DESC" : "UNSORTED"}`;
}
async function probe(name, urlPath) {
  const url = BASE + urlPath;
  const t0 = Date.now();
  const ac = new AbortController();
  const to = setTimeout(() => ac.abort(), TIMEOUT_MS);
  let rec;
  try {
    const res = await fetch(url, { method: "GET", headers: HEADERS, signal: ac.signal });
    const text = await res.text();
    let body = null, kind = "text";
    try { body = JSON.parse(text); kind = "json"; } catch { body = text; }
    rec = { name, url, status: res.status, ms: Date.now() - t0, bodyKind: kind, body: redact(body),
            rawSnippet: res.status >= 400 ? text.slice(0, 200) : undefined };
  } catch (err) {
    rec = { name, url, ms: Date.now() - t0, error: err?.name === "AbortError" ? "timeout" : (err?.message || String(err)) };
  } finally { clearTimeout(to); }
  console.log(`[${rec.status ?? "ERR"}] ${name.padEnd(22)} ${String(rec.ms).padStart(5)}ms`);
  return rec;
}

const R = {};
const get = async (n, p) => { R[n] = await probe(n, p); return R[n]; };

await get("issue-runs", `/api/issues/${IID}/runs`);
await get("issue-activity", `/api/issues/${IID}/activity`);
await get("c-activity", `/api/companies/${CID}/activity`);
await get("c-secrets", `/api/companies/${CID}/secrets`);
await get("c-skills", `/api/companies/${CID}/skills`);
await get("c-agents", `/api/companies/${CID}/agents`);
await get("company-detail", `/api/companies/${CID}`);
await get("issue-detail", `/api/issues/${IID}`);
await get("comments", `/api/issues/${IID}/comments`);
await get("comments-limit5", `/api/issues/${IID}/comments?limit=5`);

const runs = asList(R["issue-runs"].body);
const rid = runs && runs[0] ? (runs[0].id ?? runs[0].runId) : null;
if (rid) {
  await get("run-detail-global", `/api/runs/${rid}`);
  await get("run-detail-under-issue", `/api/issues/${IID}/runs/${rid}`);
}

const L = [];
const say = (s = "") => { L.push(s); console.log(s); };

say("\n== RUNS: карта первого рана + enum + порядок ==");
say(JSON.stringify(fieldMap(runs && runs[0]), null, 2));
say("status: " + JSON.stringify(distinct(runs, "status")) + " | kind: " + JSON.stringify(distinct(runs, "kind")));
say("createdAt: " + orderCheck(runs) + " | startedAt: " + orderCheck(runs, "startedAt"));

say("\n== ACTIVITY (issue / company): карта первого события + enum типов ==");
const ia = asList(R["issue-activity"].body), ca = asList(R["c-activity"].body);
say("issue: " + JSON.stringify(fieldMap(ia && ia[0]), null, 2));
say("issue types: " + JSON.stringify(["type", "kind", "action", "eventType", "category"].flatMap((k) => distinct(ia, k).map((v) => `${k}=${v}`))));
say("company types: " + JSON.stringify(["type", "kind", "action", "eventType", "category"].flatMap((k) => distinct(ca, k).map((v) => `${k}=${v}`))));

say("\n== SECRETS: ключи объекта (значений быть не должно) ==");
const sec = asList(R["c-secrets"].body);
const secKeys = sec && sec[0] ? Object.keys(sec[0]) : null;
say("keys: " + JSON.stringify(secKeys));
say(secKeys && secKeys.some((k) => /value|plaintext|material|decoded|content/i.test(k))
  ? "РИСК: объект секрета содержит value-подобный ключ — разобрать вручную, не печатая!"
  : "value-подобных ключей нет: значения наружу не торчат (предварительно)");

say("\n== SKILLS: enum по реальным полям + company-скиллы ==");
const sl = asList(R["c-skills"].body);
for (const k of ["sourceType", "sourceBadge", "sourceLabel", "sharingScope", "trustLevel", "compatibility", "editable"])
  say(`${k}: ` + JSON.stringify(distinct(sl, k)));
say("company (не bundled): " + JSON.stringify((sl || []).filter((s) => !(s.folderPath || "").startsWith("bundled/")).map((s) => ({ name: s.name, folderPath: s.folderPath, sourceType: s.sourceType }))));

say("\n== AGENTS: ростер стенда ==");
const al = asList(R["c-agents"].body);
say(JSON.stringify((al || []).map((a) => ({
  name: a.name, role: a.role, urlKey: a.urlKey, adapterType: a.adapterType,
  maxConcurrentRuns: a.runtimeConfig?.heartbeat?.maxConcurrentRuns,
  heartbeat: a.runtimeConfig?.heartbeat?.enabled, status: a.status, lifecycle: a.lifecycleState,
})), null, 2));

say("\n== COMPANY detail: верхний уровень ==");
say(JSON.stringify(fieldMap(R["company-detail"].body, 0), null, 2));

say("\n== ISSUE: полный cwd executionWorkspace (не секрет) ==");
const ew = (R["issue-detail"].body || {}).currentExecutionWorkspace || {};
say(JSON.stringify({ cwd: ew.cwd, mode: ew.mode, strategyType: ew.strategyType, name: ew.name, status: ew.status, providerType: ew.providerType }, null, 2));
say("executionWorkspacePreference: " + (R["issue-detail"].body || {}).executionWorkspacePreference);

say("\n== COMMENTS: limit на n=32, порядок, origin/authorType, clientRequestId ==");
const cl = asList(R["comments"].body), cl5 = asList(R["comments-limit5"].body);
say(`full len=${cl ? cl.length : "?"}, limit=5 len=${cl5 ? cl5.length : "?"} => limit ${cl5 && cl5.length === 5 ? "РАБОТАЕТ" : "ПРОВЕРИТЬ"}`);
say("full order: " + orderCheck(cl) + " | limit5 order: " + orderCheck(cl5));
say("origin: " + JSON.stringify(distinct(cl, "origin")) + " | authorType: " + JSON.stringify(distinct(cl, "authorType")));
say("clientRequestId non-null: " + (cl || []).filter((c) => c.clientRequestId != null).length + " из " + (cl ? cl.length : 0));

fs.mkdirSync(OUT, { recursive: true });
for (const r of Object.values(R))
  fs.writeFileSync(path.join(OUT, `${STAMP}-${r.name.replace(/[^a-z0-9-]+/gi, "_")}.json`), JSON.stringify(r, null, 2), "utf8");
fs.writeFileSync(path.join(OUT, `${STAMP}-summary.json`), JSON.stringify(R, null, 2), "utf8");
fs.writeFileSync(path.join(OUT, `${STAMP}-shapes2.md`), L.join("\n"), "utf8");
console.log(`\nартефакты: ${OUT}`);