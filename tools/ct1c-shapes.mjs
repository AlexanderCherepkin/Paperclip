#!/usr/bin/env node
/**
 * CT-1c — shapes: поля, enum, сортировка, limit, поиск runs/wake/secrets.
 * Только GET. Артефакты: workspace\ct\ct1c\.
 * Запуск: cd C:\PAPERCLIP && node tools\ct1c-shapes.mjs
 * UUID ниже — id dev-стенда из run 2; после пересборки стенда заменить через env.
 */
import fs from "node:fs";
import path from "node:path";

const BASE = (process.env.PAPERCLIP_BASE_URL || "http://127.0.0.1:3100").replace(/\/+$/, "");
const ROOT = process.env.PAPERCLIP_ROOT || "C:\\PAPERCLIP";
const OUT = path.join(ROOT, "workspace", "ct", "ct1c");
const CID = process.env.CT_COMPANY_ID || "26398ef0-b096-435c-83cb-e4cac51361ea";
const IID = process.env.CT_ISSUE_ID || "e3f8121c-4707-4682-a72c-5e324fd29a50";
const AID = process.env.CT_AGENT_ID || "56ee7eca-3c58-4718-a020-d93b9d0ed193";
const TIMEOUT_MS = 10000;
const STAMP = new Date().toISOString().replace(/[:.]/g, "-");
const HEADERS = { accept: "application/json" };
const SECRET_RE = /(token|secret|password|passwd|api_?key|authorization|cookie|jwt)/i;

function redact(v, depth = 0) {
  if (depth > 6) return "[deep]";
  if (v === null) return null;
  if (Array.isArray(v)) { const c = v.slice(0, 50).map((x) => redact(x, depth + 1)); if (v.length > 50) c.push(`…[+${v.length - 50}]`); return c; }
  if (typeof v === "object") { const o = {}; for (const [k, val] of Object.entries(v)) o[k] = SECRET_RE.test(k) ? "[REDACTED]" : redact(val, depth + 1); return o; }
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
  for (const [k, v] of Object.entries(obj)) out[k] = SECRET_RE.test(k) ? "[REDACTED]" : (v && typeof v === "object" ? fieldMap(v, depth + 1) : typeOf(v));
  return out;
}
function asList(body) {
  if (Array.isArray(body)) return body;
  if (body && typeof body === "object")
    for (const k of ["items", "data", "issues", "agents", "companies", "skills", "comments", "results", "rows", "records", "list"])
      if (Array.isArray(body[k])) return body[k];
  return null;
}
function enums(list, keys = ["status", "state", "role", "source", "type", "kind", "priority", "phase"]) {
  const out = {};
  for (const k of keys) {
    const vals = new Set();
    for (const el of list || []) if (el && typeof el === "object" && typeof el[k] === "string") vals.add(el[k]);
    if (vals.size) out[k] = [...vals];
  }
  return out;
}
function orderCheck(list, key = "createdAt") {
  const seq = (list || []).map((el) => el && el[key]).filter((x) => typeof x === "string" || typeof x === "number");
  if (seq.length < 2) return `n=${seq.length} — мало для вердикта порядка`;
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
    rec = { name, url, status: res.status, ms: Date.now() - t0, bodyKind: kind,
            body: redact(body), rawSnippet: res.status >= 400 ? text.slice(0, 200) : undefined };
  } catch (err) {
    rec = { name, url, ms: Date.now() - t0, error: err?.name === "AbortError" ? "timeout" : (err?.message || String(err)) };
  } finally { clearTimeout(to); }
  console.log(`[${rec.status ?? "ERR"}] ${name.padEnd(22)} ${String(rec.ms).padStart(5)}ms`);
  return rec;
}

const R = {};
const get = async (n, p) => { R[n] = await probe(n, p); return R[n]; };

await get("companies", "/api/companies");
await get("c-issues", `/api/companies/${CID}/issues`);
await get("c-issues-limit1", `/api/companies/${CID}/issues?limit=1`);
await get("c-agents", `/api/companies/${CID}/agents`);
await get("c-skills", `/api/companies/${CID}/skills`);
await get("issue-detail", `/api/issues/${IID}`);
await get("issue-comments", `/api/issues/${IID}/comments`);
await get("agent-detail", `/api/agents/${AID}`);

// Док-поиск поверхностей runs/wake/events/secrets (404 — тоже факт).
const HUNT = [
  ["c-execution_runs", `/api/companies/${CID}/execution_runs`],
  ["c-events", `/api/companies/${CID}/events`],
  ["c-activity", `/api/companies/${CID}/activity`],
  ["c-wakes", `/api/companies/${CID}/wakes`],
  ["c-secrets", `/api/companies/${CID}/secrets`],
  ["c-env", `/api/companies/${CID}/env`],
  ["issue-execution_runs", `/api/issues/${IID}/execution_runs`],
  ["issue-runs", `/api/issues/${IID}/runs`],
  ["issue-events", `/api/issues/${IID}/events`],
  ["issue-activity", `/api/issues/${IID}/activity`],
  ["issue-wake", `/api/issues/${IID}/wake`],
];
for (const [n, p] of HUNT) await get(n, p);

// Анализ.
const L = [];
const say = (s = "") => { L.push(s); console.log(s); };
const full = asList(R["c-issues"].body), lim = asList(R["c-issues-limit1"].body);
const cl = asList(R["issue-comments"].body), sl = asList(R["c-skills"].body), al = asList(R["c-agents"].body);

say("\n== LIMIT: семантика ==");
say(`full len=${full ? full.length : "?"}, limit=1 len=${lim ? lim.length : "?"} => limit ${lim && lim.length === 1 ? "РАБОТАЕТ" : "ПРОВЕРИТЬ ВРУЧНУЮ"}`);
say("\n== ISSUE list: enum (затравка CT-2) и порядок ==");
say(JSON.stringify(enums(full), null, 2));
say("createdAt: " + orderCheck(full));
say("\n== COMMENTS: порядок (инвариант 1) и карта первого комментария ==");
say("createdAt: " + orderCheck(cl));
say(JSON.stringify(fieldMap(cl && cl[0] ? cl[0] : R["issue-comments"].body), null, 2));
say("\n== ISSUE detail: карта полей ==");
say(JSON.stringify(fieldMap(R["issue-detail"].body), null, 2));
say("\n== AGENT detail: карта полей ==");
say(JSON.stringify(fieldMap(R["agent-detail"].body), null, 2));
say("\n== AGENTS list: карта первого элемента ==");
say(JSON.stringify(fieldMap(al && al[0]), null, 2));
say("\n== SKILLS: enum и карта первого элемента ==");
say(JSON.stringify(enums(sl), null, 2));
say(JSON.stringify(fieldMap(sl && sl[0]), null, 2));
say("\n== HUNT: runs/wake/events/secrets ==");
for (const [n] of HUNT) say(`${n.padEnd(22)} ${R[n].status ?? "ERR"}${R[n].rawSnippet ? "  " + R[n].rawSnippet.replace(/\s+/g, " ") : ""}`);
if (R["c-secrets"] && R["c-secrets"].status === 200) {
  const list = asList(R["c-secrets"].body);
  const names = (list || []).map((x) => (x && typeof x === "object" ? (x.name ?? x.key ?? Object.keys(x)[0]) : x));
  say("имена секретов (значения не печатаются): " + JSON.stringify(names));
}

// Артефакты.
fs.mkdirSync(OUT, { recursive: true });
for (const r of Object.values(R))
  fs.writeFileSync(path.join(OUT, `${STAMP}-${r.name.replace(/[^a-z0-9-]+/gi, "_")}.json`), JSON.stringify(r, null, 2), "utf8");
fs.writeFileSync(path.join(OUT, `${STAMP}-summary.json`), JSON.stringify(R, null, 2), "utf8");
fs.writeFileSync(path.join(OUT, `${STAMP}-shapes.md`), L.join("\n"), "utf8");
console.log(`\nартефакты: ${OUT}`);