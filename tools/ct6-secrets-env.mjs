#!/usr/bin/env node
/**
 * CT-6 — поиск поверхности env рана + анализ adapterConfig на env-поля.
 * Только read-only (кроме создания мусорного тикета для проверки runs).
 * Запуск: cd C:\PAPERCLIP; node tools\ct6-secrets-env.mjs
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const BASE = (process.env.PAPERCLIP_BASE_URL || "http://127.0.0.1:3100").replace(/\/+$/, "");
const ROOT = process.env.PAPERCLIP_ROOT || "C:\\PAPERCLIP";
const OUT = path.join(ROOT, "workspace", "ct", "ct6");
const CID = process.env.CT_COMPANY_ID || "26398ef0-b096-435c-83cb-e4cac51361ea";
const OLD_RID = process.env.CT_OLD_RUN_ID || "b8beacd5-8e7e-4286-a5e3-514179999285"; // NEX-14 run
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
const L = []; const say = (s = "") => { L.push(s); console.log(s); };

// W1: поиск поверхности env рана.
say("== W1: поиск поверхности env рана ==");
for (const p of [
  `/api/runs/${OLD_RID}/env`,
  `/api/agent-runs/${OLD_RID}/env`,
  `/api/issues/e3f8121c-4707-4682-a72c-5e324fd29a50/runs/${OLD_RID}/env`,
  `/api/runs/${OLD_RID}/environment`,
  `/api/runs/${OLD_RID}/config`,
]) {
  await req("env-probe", "GET", p);
}

// W2: анализ adapterConfig агентов на env-поля.
say("\n== W2: adapterConfig агентов (read-only) ==");
const agents = await req("agents-list", "GET", `/api/companies/${CID}/agents`);
const agentsList = Array.isArray(agents.body) ? agents.body : [];
for (const a of agentsList) {
  say(`agent: ${a.name}, adapterType: ${a.adapterType}`);
  say(`  adapterConfig: ${JSON.stringify(a.adapterConfig || null)}`);
  say(`  runtimeConfig: ${JSON.stringify(a.runtimeConfig || null)}`);
  say(`  defaultEnvironmentId: ${a.defaultEnvironmentId ?? "null"}`);
}

// W3: анализ environment рана NEX-14.
say("\n== W3: environment рана NEX-14 ==");
const runs = await req("nex14-runs", "GET", `/api/issues/e3f8121c-4707-4682-a72c-5e324fd29a50/runs`);
const runsList = Array.isArray(runs.body) ? runs.body : [];
if (runsList.length > 0) {
  const firstRun = runsList[0];
  say(`runId: ${firstRun.runId}`);
  say(`environment: ${JSON.stringify(firstRun.environment || null)}`);
  say(`environmentLease: ${JSON.stringify(firstRun.environmentLease || null)}`);
  // Ищем поля, похожие на env-переменные
  const envLike = Object.keys(firstRun).filter((k) => /env|config|secret/i.test(k));
  say(`env-like keys in run: ${envLike.join(", ")}`);
}

// W4: создание мусорного тикета БЕЗ assignee (чтобы не запускать ран) + проверка runs.
say("\n== W4: мусорный тикет без assignee (контроль) ==");
const pc = await req("create-no-assignee", "POST", `/api/companies/${CID}/issues`,
  { title: "CT-006 secrets env probe", description: "contract test, will be archived" });
const P = pc.body && pc.body.id;
if (P) {
  MINE.add(P);
  say(`mine: id=${P}, identifier=${pc.body.identifier}, assignee=${pc.body.assigneeAgentId ?? "null"}`);
  const runs = await req("mine-runs", "GET", `/api/issues/${P}/runs`);
  const runsList = Array.isArray(runs.body) ? runs.body : [];
  say(`runs count (без assignee): ${runsList.length}`);
}

// W5: cleanup.
say("\n== W5: cleanup ==");
if (P) {
  const cur = await req("read-cur", "GET", `/api/issues/${P}`);
  if (cur.body && cur.body.status !== "done") await req("cleanup-done", "PATCH", `/api/issues/${P}`, { status: "done" });
  await req("cleanup-ar", "POST", `/api/issues/${P}/inbox-archive`, {});
  say("cleanup завершён");
}

fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, `${STAMP}-full.json`), JSON.stringify(all, null, 2), "utf8");
fs.writeFileSync(path.join(OUT, `${STAMP}-summary.md`), L.join("\n"), "utf8");
console.log(`\nартефакты: ${OUT}`);