#!/usr/bin/env node
/**
 * CT-1 — read-only probe Paperclip API (Nexus Works, микрофаза 1).
 * Правила: только GET; ноль изменений состояния; значения секретов redact
 * (имена ключей сохраняем — пригодится в CT-6); сырьё пишем в workspace\ct\ct1\.
 * Запуск: cd C:\PAPERCLIP && node tools\ct1-paperclip-read.mjs
 */
import fs from "node:fs";
import path from "node:path";

const BASE = (process.env.PAPERCLIP_BASE_URL || "http://127.0.0.1:3100").replace(/\/+$/, "");
const ROOT = process.env.PAPERCLIP_ROOT || "C:\\PAPERCLIP";
const OUT = path.join(ROOT, "workspace", "ct", "ct1"); // создастся сам
const TIMEOUT_MS = Number(process.env.CT_PROBE_TIMEOUT_MS || 10000);

const STAMP = new Date().toISOString().replace(/[:.]/g, "-");
const HEADERS = { accept: "application/json" };
if (process.env.PAPERCLIP_TOKEN) HEADERS.authorization = `Bearer ${process.env.PAPERCLIP_TOKEN}`;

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
  const url = BASE + urlPath; // GET жёстко: CT-1 read-only
  const t0 = Date.now();
  const ac = new AbortController();
  const to = setTimeout(() => ac.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { method: "GET", headers: HEADERS, signal: ac.signal });
    const text = await res.text();
    let body = null, kind = "text";
    try { body = JSON.parse(text); kind = "json"; } catch { body = text; }
    return {
      name, url, method: "GET", status: res.status, ms: Date.now() - t0, expect,
      contentType: res.headers.get("content-type"), bodyKind: kind,
      topLevelKeys:
        kind === "json" && body && typeof body === "object" && !Array.isArray(body)
          ? Object.keys(body)
          : Array.isArray(body) ? [`array[len=${body.length}]`] : null,
      body: redact(body),
    };
  } catch (err) {
    return { name, url, method: "GET", expect, ms: Date.now() - t0,
             error: err?.name === "AbortError" ? "timeout" : (err?.message || String(err)) };
  } finally { clearTimeout(to); }
}

function asList(body) {
  if (Array.isArray(body)) return body;
  if (body && typeof body === "object")
    for (const k of ["items", "data", "issues", "agents", "results", "rows", "records", "list"])
      if (Array.isArray(body[k])) return body[k];
  return null;
}
function firstId(list) {
  if (!list || !list.length) return null;
  const el = list[0];
  if (el && typeof el === "object") return el.id ?? el.uuid ?? el.issueId ?? el.agentId ?? null;
  return typeof el === "string" ? el : null;
}
function verdict(rec) {
  if (rec.error) return "ERR";
  if (rec.expect === "?") return "fact";
  return String(rec.status) === rec.expect ? "match" : "MISMATCH";
}

// Фаза A: статические зонды. wiki-догадки снизу ожидаем опровергнуть (словарь §15:
// сущность API = issue; task — сущность UI; модели — вотчина LM Studio, не Paperclip).
const STATIC = [
  { name: "root",             path: "/",                           expect: "?" },
  { name: "api-root",         path: "/api",                        expect: "?" },
  { name: "health",           path: "/api/health",                 expect: "200" },
  { name: "health-alt",       path: "/health",                     expect: "?" },
  { name: "openapi",          path: "/openapi.json",               expect: "?" },
  { name: "issues",           path: "/api/issues",                 expect: "200" },
  { name: "issues-limit",     path: "/api/issues?limit=5",         expect: "200" },
  { name: "agents",           path: "/api/agents",                 expect: "200" },
  { name: "companies",        path: "/api/companies",              expect: "?" },
  { name: "skills",           path: "/api/skills",                 expect: "?" },
  { name: "runs",             path: "/api/runs",                   expect: "?" },
  { name: "execution-runs",   path: "/api/execution-runs",         expect: "?" },
  { name: "wake-requests",    path: "/api/wake-requests",          expect: "?" },
  { name: "comments",         path: "/api/comments",               expect: "?" },
  { name: "heartbeat-events", path: "/api/heartbeat_run_events",   expect: "?" },
  { name: "wiki-tickets",     path: "/api/tickets",                expect: "404" },
  { name: "wiki-tasks",       path: "/api/tasks",                  expect: "404" },
  { name: "wiki-models",      path: "/api/models",                 expect: "404" },
];

const all = [];
for (const p of STATIC) {
  const rec = await probe(p.name, p.path, p.expect);
  all.push(rec);
  console.log(`[${rec.status ?? "ERR"}] ${rec.name.padEnd(18)} ${String(rec.ms).padStart(5)}ms  ${verdict(rec)}`);
}

// Фаза B: динамические зонды по найденным id (тоже только GET).
const issueId = firstId(asList((all.find((r) => r.name === "issues") || {}).body));
const agentId = firstId(asList((all.find((r) => r.name === "agents") || {}).body));
const DYNAMIC = [];
if (issueId) {
  DYNAMIC.push({ name: "issue-by-id",    path: `/api/issues/${issueId}`,            expect: "200" });
  DYNAMIC.push({ name: "issue-comments", path: `/api/issues/${issueId}/comments`,   expect: "?" });
  DYNAMIC.push({ name: "issue-runs",     path: `/api/issues/${issueId}/runs`,       expect: "?" });
  DYNAMIC.push({ name: "runs-by-issue",  path: `/api/runs?issueId=${issueId}`,      expect: "?" });
}
if (agentId) {
  DYNAMIC.push({ name: "agent-by-id",    path: `/api/agents/${agentId}`,            expect: "200" });
  DYNAMIC.push({ name: "agent-skills",   path: `/api/agents/${agentId}/skills`,     expect: "?" });
}
for (const p of DYNAMIC) {
  const rec = await probe(p.name, p.path, p.expect);
  all.push(rec);
  console.log(`[${rec.status ?? "ERR"}] ${rec.name.padEnd(18)} ${String(rec.ms).padStart(5)}ms  ${verdict(rec)}`);
}

// Артефакты: сырьё по каждому зонду + summary.json + summary.md (полуфабрикат CONTRACTS.md).
fs.mkdirSync(OUT, { recursive: true });
for (const rec of all)
  fs.writeFileSync(path.join(OUT, `${STAMP}-${rec.name.replace(/[^a-z0-9-]+/gi, "_")}.json`),
                   JSON.stringify(rec, null, 2), "utf8"); // utf8 без BOM
fs.writeFileSync(path.join(OUT, `${STAMP}-summary.json`), JSON.stringify(all, null, 2), "utf8");

const esc = (s) => String(s ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ");
let md = `# CT-1 summary (черновик страницы 1 CONTRACTS.md)\n\n`;
md += `- base: ${BASE}\n- date: ${STAMP}\n- node: ${process.version}\n`;
md += `- discovered ids: issueId=${issueId ?? "нет"}, agentId=${agentId ?? "нет"}\n\n`;
md += `| probe | url | status | ms | verdict | верхний уровень / ошибка |\n|---|---|---:|---:|---|---|\n`;
for (const r of all)
  md += `| ${r.name} | ${esc(r.url.replace(BASE, ""))} | ${r.status ?? "—"} | ${r.ms} | ${verdict(r)} | ${esc(r.error ?? (r.topLevelKeys || []).join(", "))} |\n`;
fs.writeFileSync(path.join(OUT, `${STAMP}-summary.md`), md, "utf8");

console.log(`\nартефакты: ${OUT}`);
if (all.slice(0, 5).every((r) => r.error))
  console.log("ПОДСКАЗКА: все зонды упали — проверь, что оркестратор Paperclip слушает 127.0.0.1:3100.");
if (all.some((r) => r.status === 401 || r.status === 403))
  console.log("ПОДСКАЗКА: 401/403 — local_trusted может ждать заголовок; сообщи, добавим auth-вариант.");