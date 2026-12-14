#!/usr/bin/env node
/**
 * CT-1b — discovery company-scoped маршрутов Paperclip (продолжение CT-1).
 * Гипотеза run 1: /api/issues жив, но 400 без скоупа; /api/agents глобально нет (404)
 *   => вложен под /api/companies/:id. Тело 400 назовёт имя требуемого параметра.
 * Правила прежние: только GET, redact значений секретов, артефакты в workspace\ct\ct1b\.
 * Запуск: cd C:\PAPERCLIP && node tools\ct1b-scoped-probe.mjs
 */
import fs from "node:fs";
import path from "node:path";

const BASE = (process.env.PAPERCLIP_BASE_URL || "http://127.0.0.1:3100").replace(/\/+$/, "");
const ROOT = process.env.PAPERCLIP_ROOT || "C:\\PAPERCLIP";
const OUT = path.join(ROOT, "workspace", "ct", "ct1b");
const TIMEOUT_MS = 10000;
const STAMP = new Date().toISOString().replace(/[:.]/g, "-");
const HEADERS = { accept: "application/json" };
const SECRET_RE = /(token|secret|password|passwd|api_?key|authorization|cookie|jwt)/i;

function redact(v, depth = 0) {
  if (depth > 6) return "[deep]";
  if (v === null) return null;
  if (Array.isArray(v)) {
    const cut = v.slice(0, 50).map((x) => redact(x, depth + 1));
    if (v.length > 50) cut.push(`…[+${v.length - 50} more]`);
    return cut;
  }
  if (typeof v === "object") {
    const out = {};
    for (const [k, val] of Object.entries(v)) out[k] = SECRET_RE.test(k) ? "[REDACTED]" : redact(val, depth + 1);
    return out;
  }
  if (typeof v === "string" && v.length > 500) return v.slice(0, 500) + `…[+${v.length - 500} chars]`;
  return v;
}

async function probe(name, urlPath, expect = "?") {
  const url = BASE + urlPath; // GET зашит: CT-1 read-only
  const t0 = Date.now();
  const ac = new AbortController();
  const to = setTimeout(() => ac.abort(), TIMEOUT_MS);
  let rec;
  try {
    const res = await fetch(url, { method: "GET", headers: HEADERS, signal: ac.signal });
    const text = await res.text();
    let body = null, kind = "text";
    try { body = JSON.parse(text); kind = "json"; } catch { body = text; }
    rec = {
      name, url, method: "GET", status: res.status, ms: Date.now() - t0, expect, bodyKind: kind,
      topLevelKeys: kind === "json" && body && typeof body === "object" && !Array.isArray(body)
        ? Object.keys(body)
        : Array.isArray(body) ? [`array[len=${body.length}]`] : null,
      body: redact(body),
      rawSnippet: res.status >= 400 ? text.slice(0, 300) : undefined,
    };
  } catch (err) {
    rec = { name, url, method: "GET", expect, ms: Date.now() - t0,
            error: err?.name === "AbortError" ? "timeout" : (err?.message || String(err)) };
  } finally { clearTimeout(to); }
  const v = rec.error ? "ERR" : rec.expect === "?" ? "fact" : String(rec.status) === rec.expect ? "match" : "MISMATCH";
  console.log(`[${rec.status ?? "ERR"}] ${name.padEnd(22)} ${String(rec.ms).padStart(5)}ms  ${v}` +
    (rec.rawSnippet ? `\n        body: ${rec.rawSnippet.replace(/\s+/g, " ")}` : ""));
  return rec;
}

function asList(body) {
  if (Array.isArray(body)) return body;
  if (body && typeof body === "object")
    for (const k of ["items", "data", "issues", "agents", "companies", "results", "rows", "records", "list"])
      if (Array.isArray(body[k])) return body[k];
  return null;
}
function firstId(list) {
  if (!list || !list.length) return null;
  const el = list[0];
  if (el && typeof el === "object") return el.id ?? el.uuid ?? el.companyId ?? el.issueId ?? el.agentId ?? null;
  return typeof el === "string" ? el : null;
}
function shape(rec) {
  if (!rec || rec.status !== 200) return null;
  const list = asList(rec.body);
  if (list) return { kind: "list", len: list.length, itemKeys: list[0] && typeof list[0] === "object" ? Object.keys(list[0]) : null };
  if (rec.body && typeof rec.body === "object") return { kind: "object", keys: Object.keys(rec.body) };
  return { kind: rec.bodyKind };
}

const all = [];
const push = async (n, p, e) => { const r = await probe(n, p, e); all.push(r); return r; };

// Шаг 0: переснять тело 400 из run 1 — оно и называет требование контракта.
await push("issues-bare", "/api/issues", "400");

// Шаг 1: компания и её id.
const comp = await push("companies", "/api/companies", "200");
const cid = firstId(asList(comp.body));
console.log(`\ncompanyId = ${cid ?? "НЕ НАЙДЕН — discovery стоп"}\n`);

const byName = {};
if (cid) {
  // Шаг 2: path-scoped против query-scoped.
  for (const [n, p, e] of [
    ["company-detail",    `/api/companies/${cid}`,                          "200"],
    ["c-issues",          `/api/companies/${cid}/issues`,                   "?"],
    ["c-issues-limit",    `/api/companies/${cid}/issues?limit=5`,           "?"],
    ["c-agents",          `/api/companies/${cid}/agents`,                   "?"],
    ["c-skills",          `/api/companies/${cid}/skills`,                   "?"],
    ["c-runs",            `/api/companies/${cid}/runs`,                     "?"],
    ["c-execution-runs",  `/api/companies/${cid}/execution-runs`,           "?"],
    ["c-wake-requests",   `/api/companies/${cid}/wake-requests`,            "?"],
    ["c-heartbeat",       `/api/companies/${cid}/heartbeat_run_events`,     "?"],
    ["q-issues",          `/api/issues?companyId=${cid}`,                   "?"],
    ["q-issues-under",    `/api/issues?company_id=${cid}`,                  "?"],
    ["q-agents",          `/api/agents?companyId=${cid}`,                   "?"],
  ]) byName[n] = await push(n, p, e);
}

// Шаг 3: detail-маршруты по ожившим спискам.
const issuesRec = ["c-issues", "q-issues", "q-issues-under"].map((k) => byName[k]).find((r) => r && r.status === 200) || null;
const agentsRec = ["c-agents", "q-agents"].map((k) => byName[k]).find((r) => r && r.status === 200) || null;
const iid = issuesRec ? firstId(asList(issuesRec.body)) : null;
const aid = agentsRec ? firstId(asList(agentsRec.body)) : null;
console.log(`\nissueId = ${iid ?? "—"}, agentId = ${aid ?? "—"}\n`);

if (cid && iid) {
  await push("issue-detail-scoped",  `/api/companies/${cid}/issues/${iid}`, "?");
  await push("issue-detail-global",  `/api/issues/${iid}`, "?");
  await push("issue-comments-scoped",`/api/companies/${cid}/issues/${iid}/comments`, "?");
  await push("issue-comments-global",`/api/issues/${iid}/comments`, "?");
  await push("issue-runs-scoped",    `/api/companies/${cid}/issues/${iid}/runs`, "?");
}
if (cid && aid) {
  await push("agent-detail-scoped",  `/api/companies/${cid}/agents/${aid}`, "?");
  await push("agent-detail-global",  `/api/agents/${aid}`, "?");
  await push("agent-skills-scoped",  `/api/companies/${cid}/agents/${aid}/skills`, "?");
}

// Артефакты: сырьё + summary.json + summary.md с шейпами.
fs.mkdirSync(OUT, { recursive: true });
for (const r of all)
  fs.writeFileSync(path.join(OUT, `${STAMP}-${r.name.replace(/[^a-z0-9-]+/gi, "_")}.json`), JSON.stringify(r, null, 2), "utf8");
fs.writeFileSync(path.join(OUT, `${STAMP}-summary.json`), JSON.stringify(all, null, 2), "utf8");

const esc = (s) => String(s ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ");
let md = `# CT-1b summary (scoped discovery)\n\n- base: ${BASE}\n- date: ${STAMP}\n- companyId: ${cid ?? "—"}\n- issueId: ${iid ?? "—"}\n- agentId: ${aid ?? "—"}\n\n`;
md += `| probe | url | status | ms | верхний уровень / ошибка |\n|---|---|---:|---:|---|\n`;
for (const r of all)
  md += `| ${r.name} | ${esc(r.url.replace(BASE, ""))} | ${r.status ?? "—"} | ${r.ms} | ${esc(r.error ?? r.rawSnippet ?? (r.topLevelKeys || []).join(", "))} |\n`;
md += `\n## Shapes (только 200)\n\n`;
for (const r of all) { const s = shape(r); if (s) md += `- ${r.name}: ${JSON.stringify(s)}\n`; }
fs.writeFileSync(path.join(OUT, `${STAMP}-summary.md`), md, "utf8");
console.log(`\nартефакты: ${OUT}`);