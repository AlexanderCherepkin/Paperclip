#!/usr/bin/env node
/**
 * tools/patch-g81-r8.mjs — G8.1-final / R8, версия 3.
 * Учитывает: CRLF, shebang, частично применённый v1, восстановление delegate.mjs.
 * Якоря ПОСТРОЧНЫЕ (не многострочные). node --check + автооткат. Новый бэкап.
 */
import { readFileSync, writeFileSync, openSync, fsyncSync, closeSync, copyFileSync, mkdirSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const P = (...s) => path.join(ROOT, ...s);
const BK = P(".backups", "pre-g81-r8");
const BK1 = P(".backups", "pre-g81-final");
const P6 = P(".backups", "pre-phase6", "lib");
const log = (...a) => console.log("[r8]", ...a);
const die = (m) => { console.error("[r8] FAIL:", m); process.exit(1); };

const FILES = ["nexus-bridge.mjs", "lib/delegate.mjs", "tools/test-delegate.mjs", "tools/verify-all.mjs", "docs/NEXUS-WORKS-MANIFEST.md"];
const S = {};
function load(rel) {
  const raw = readFileSync(P(rel), "utf8");
  S[rel] = { crlf: raw.includes("\r\n"), lines: raw.replace(/\r\n/g, "\n").split("\n") };
}
function text(rel) { return S[rel].lines.join("\n"); }
function setText(rel, t) { S[rel].lines = t.split("\n"); }
function save(rel) {
  const body = text(rel);
  const out = S[rel].crlf ? body.replace(/\n/g, "\r\n") : body;
  const abs = P(rel);
  mkdirSync(path.dirname(abs), { recursive: true });
  const fd = openSync(abs, "w");
  try { writeFileSync(fd, out); fsyncSync(fd); } finally { closeSync(fd); }
}
const idx = (rel, needle, from = 0) => S[rel].lines.findIndex((l, i) => i >= from && l.includes(needle));
const exactAfter = (rel, marker, from) => S[rel].lines.findIndex((l, i) => i > from && l === marker);
function check(rel) { return spawnSync(process.execPath, ["--check", P(rel)], { encoding: "utf8" }); }

for (const f of FILES) if (!existsSync(P(f))) die("нет файла " + f);
if (!existsSync(P("lib/autoclose.mjs"))) die("нет lib/autoclose.mjs");

// ---------- ШАГ 0: восстановление shebang в delegate.mjs ----------
load("lib/delegate.mjs");
{
  const L = S["lib/delegate.mjs"].lines;
  if (L[0].includes("autoclose.mjs") && (L[1] || "").startsWith("#!")) {
    log("delegate.mjs сломан v1 (import перед shebang) — восстанавливаю");
    let restored = null;
    const bkf = path.join(BK1, "delegate.mjs");
    if (existsSync(bkf)) {
      const raw = readFileSync(bkf, "utf8").replace(/\r\n/g, "\n");
      if (raw.startsWith("#!") && !raw.includes("autoclose")) restored = raw;
    }
    S["lib/delegate.mjs"].lines = restored ? restored.split("\n") : L.slice(1);
    save("lib/delegate.mjs");
    const c = check("lib/delegate.mjs");
    if (c.status !== 0) die("delegate.mjs не восстановился:\n" + c.stderr);
    mkdirSync(P6, { recursive: true });
    copyFileSync(P("lib/delegate.mjs"), path.join(P6, "delegate.mjs"));
    log("delegate.mjs восстановлен, синтаксис OK, эталон G6.1 возвращён");
  } else log("delegate.mjs: shebang в порядке");
}

for (const f of FILES) load(f);
log("EOL:", FILES.map((f) => f + "=" + (S[f].crlf ? "CRLF" : "LF")).join(", "));

// ---------- ШАГ 1: построчные якоря (до записи) ----------
const bS = idx("nexus-bridge.mjs", "async postComment(issueId, body) {");
const bE = bS >= 0 ? exactAfter("nexus-bridge.mjs", "  },", bS) : -1;
const dS = idx("lib/delegate.mjs", "// R7:");
const dE = dS >= 0 ? exactAfter("lib/delegate.mjs", "}", dS) : -1;
const wS = idx("tools/test-delegate.mjs", 'await test("onChildDone пробуждает');
const wE = wS >= 0 ? exactAfter("tools/test-delegate.mjs", "  });", wS) : -1;
const tS = idx("tools/test-delegate.mjs", 'await test("onChildDone пропускает терминальный');
const tE = tS >= 0 ? exactAfter("tools/test-delegate.mjs", "  });", tS) : -1;

const need = [
  ["bridge postComment", bS >= 0 && bE > bS],
  ["delegate R7", dS >= 0 && dE > dS],
  ["test wake-мок", wS >= 0 && wE > wS],
  ["test terminal-мок", tS >= 0 && tE > tS],
];
let miss = 0;
for (const [n, ok] of need) { console.log("  " + (ok ? "OK  " : "MISS") + " " + n); if (!ok) miss++; }
if (miss) die("якоря не найдены — НИЧЕГО не записано (кроме восстановления). Пришли вывод.");

// ---------- ШАГ 2: бэкап текущего состояния ----------
mkdirSync(BK, { recursive: true });
for (const f of FILES) { const d = path.join(BK, f); mkdirSync(path.dirname(d), { recursive: true }); copyFileSync(P(f), d); }
if (existsSync(path.join(P6, "delegate.mjs"))) {
  mkdirSync(path.join(BK, "pre-phase6-lib"), { recursive: true });
  copyFileSync(path.join(P6, "delegate.mjs"), path.join(BK, "pre-phase6-lib", "delegate.mjs"));
}
log("бэкап:", BK);

// ---------- ШАГ 3: правки ----------
const METHODS = [
  "  async listComments(issueId) {",
  "    // CONTRACTS.md: GET /api/issues/{id}/comments -> list[comment], DESC.",
  "    // Нормализация authorAgentId -> authorName для lib/autoclose.mjs.",
  "    const list = await paperclipFetch(`/api/issues/${issueId}/comments`);",
  "    if (!Array.isArray(list)) return [];",
  "    return list",
  "      .filter((c) => c && !c.deletedAt)",
  "      .map((c) => ({ ...c, authorName: cachedAgents.find((a) => a.id === c.authorAgentId)?.name ?? null }));",
  "  },",
  "  async listChildren(parentId) {",
  "    // Маршрута детей в CONTRACTS.md нет -> фильтрация listIssues по parentId.",
  "    if (!resolvedCompanyId) return [];",
  "    const issues = await paperclipApiClient.listIssues(resolvedCompanyId);",
  "    return Array.isArray(issues) ? issues.filter((i) => i && i.parentId === parentId) : [];",
  "  },",
];
if (!text("nexus-bridge.mjs").includes("async listComments")) {
  S["nexus-bridge.mjs"].lines.splice(bE + 1, 0, ...METHODS);
}

const R8 = [
  "  // R8 (G8.1-final, Хартия v3): done только при allDone + вердикт аудитора PASS.",
  "  // Fail-closed: нет вердикта / CHANGES_REQUESTED / ошибка API -> in_review + escalate.",
  "  const autocloseApi = {",
  "    listChildren: (id) => apiClient.listChildren(id),",
  "    listComments: (id) => apiClient.listComments(id),",
  "    addComment: (id, body) => apiClient.postComment(id, body),",
  "    updateStatus: (id, status) => apiClient.updateIssueStatus(id, status, {",
  '      assigneeUserId: parent.createdByUserId || "local-board",',
  "      assigneeAgentId: null,",
  "    }),",
  "  };",
  "  const ac = await autoCloseParent(autocloseApi, { parentIssue: parent });",
  "  if (ac.closed) return { closed: true, parentId: parent.id, reason: ac.reason };",
  '  await apiClient.updateIssueStatus(parent.id, "in_review", {',
  '    assigneeUserId: parent.createdByUserId || "local-board",',
  "    assigneeAgentId: null,",
  "  });",
  "  return { woken: true, parentId: parent.id, reason: ac.reason, escalate: !!ac.escalate };",
];
S["lib/delegate.mjs"].lines.splice(dS, dE - dS, ...R8);
{
  const L = S["lib/delegate.mjs"].lines;
  if (!L.some((l) => l.includes('from "./autoclose.mjs"'))) {
    const at = (L[0] || "").startsWith("#!") ? 1 : 0;
    L.splice(at, 0, 'import { autoCloseParent } from "./autoclose.mjs";');
  }
}

const WAKE = [
  '  await test("onChildDone пробуждает parent в in_review", async () => {',
  "    let wokenParentId = null;",
  "    const mockApi = {",
  '      getIssue: async (id) => ({ id, status: "in_progress", createdByUserId: "local-board" }),',
  "      listChildren: async () => [],",
  "      listComments: async () => [],",
  "      postComment: async () => ({}),",
  "      updateIssueStatus: async (id, status) => {",
  '        if (status === "in_review") wokenParentId = id;',
  "      },",
  "    };",
  '    const result = await onChildDone(mockApi, { id: "child-1", parentId: "parent-1" });',
  '    if (!result.woken) throw new Error("parent not woken");',
  '    if (wokenParentId !== "parent-1") throw new Error("wrong parent woken");',
  "  });",
];
const R8TESTS = [
  "",
  "  // === R8 (G8.1-final): fail-closed автозакрытие ===",
  "",
  '  await test("R8: allDone + audit PASS -> closed", async () => {',
  "    const events = [];",
  "    const mockApi = {",
  '      getIssue: async (id) => ({ id, key: "NEX-88", status: "in_review", createdByUserId: "local-board" }),',
  '      listChildren: async () => [{ id: "c1", status: "done" }, { id: "c2", status: "done" }],',
  '      listComments: async () => [{ authorName: "Nexus-Auditor", authorType: "agent", createdAt: "2026-12-18T10:00:00Z", body: "Вердикт: PASS" }],',
  '      postComment: async (id, body) => { events.push(["post", id, body]); },',
  '      updateIssueStatus: async (id, status) => { events.push(["status", id, status]); },',
  "    };",
  '    const result = await onChildDone(mockApi, { id: "child-1", parentId: "parent-1" });',
  '    if (!result.closed) throw new Error("not closed: " + JSON.stringify(result));',
  '    const pi = events.findIndex((e) => e[0] === "post");',
  '    const si = events.findIndex((e) => e[0] === "status");',
  '    if (pi < 0) throw new Error("протокол не записан");',
  '    if (si <= pi) throw new Error("done ДО протокола (CT-7 сломан)");',
  '    if (!events[pi][2].includes("workspace/NEX-88/")) throw new Error("нет рабочей директории");',
  "  });",
  "",
  '  await test("R8: allDone + CHANGES_REQUESTED -> woken+escalate", async () => {',
  "    const mockApi = {",
  '      getIssue: async (id) => ({ id, key: "NEX-88", status: "in_review", createdByUserId: "local-board" }),',
  '      listChildren: async () => [{ id: "c1", status: "done" }],',
  '      listComments: async () => [{ authorName: "Nexus-Auditor", createdAt: "2026-12-18T10:00:00Z", body: "Вердикт: CHANGES_REQUESTED" }],',
  "      postComment: async () => ({}),",
  "      updateIssueStatus: async () => ({}),",
  "    };",
  '    const result = await onChildDone(mockApi, { id: "child-1", parentId: "parent-1" });',
  '    if (result.closed) throw new Error("CHANGES_REQUESTED закрыл тикет");',
  '    if (!result.escalate) throw new Error("fail-closed не сработал");',
  "  });",
  "",
  '  await test("R8: нет вердикта аудитора -> woken+escalate", async () => {',
  "    const mockApi = {",
  '      getIssue: async (id) => ({ id, key: "NEX-88", status: "in_review", createdByUserId: "local-board" }),',
  '      listChildren: async () => [{ id: "c1", status: "done" }],',
  "      listComments: async () => [],",
  "      postComment: async () => ({}),",
  "      updateIssueStatus: async () => ({}),",
  "    };",
  '    const result = await onChildDone(mockApi, { id: "child-1", parentId: "parent-1" });',
  '    if (result.closed) throw new Error("закрыл без вердикта");',
  '    if (!result.escalate || result.reason !== "audit_verdict_missing") throw new Error("reason: " + result.reason);',
  "  });",
];
if (!text("tools/test-delegate.mjs").includes('await test("R8:')) {
  S["tools/test-delegate.mjs"].lines.splice(tE + 1, 0, ...R8TESTS);
  S["tools/test-delegate.mjs"].lines.splice(wS, wE - wS + 1, ...WAKE);
}

if (!text("tools/verify-all.mjs").includes("Unit: delegate")) {
  const i = idx("tools/verify-all.mjs", "Unit: watchdog");
  if (i < 0) die("не найден этап watchdog");
  S["tools/verify-all.mjs"].lines.splice(i + 1, 0,
    "  { name: 'Unit: delegate', script: 'tools/test-delegate.mjs' },",
    "  { name: 'Unit: autoclose (G8.1-final / R8)', script: 'tools/test-autoclose.mjs' },");
} else log("verify-all: этапы уже добавлены v1 — пропуск");

{
  const M = "docs/NEXUS-WORKS-MANIFEST.md";
  let t = text(M);
  t = t.replace("## 4. Хартия инвариантов v2 (13 заповедей — строго соблюдаем)",
    "## 4. Хартия инвариантов v3 (13 заповедей; v2 -> v3: только инвариант 2, G8.1-final)");
  t = t.replace("2. Родитель in_review, done — только дети, приёмка — человек.",
    ["2. (v3, 2026-12-18, G8.1-final) Родитель → done автоматически ТОЛЬКО при:",
     "   дети существуют ∧ все дети done ∧ последний вердикт Nexus-Auditor = PASS.",
     "   Нет вердикта / CHANGES_REQUESTED / ошибка API → in_review + эскалация (fail-closed).",
     "   Протокол-комментарий пишется ДО перевода в done (CT-7: done-тикет не пробуждается).",
     "   Правки после автозакрытия — новый тикет с PARENT_DIR workspace/<KEY>/ или reopen через UI.",
     "   Приёмка артефакта (PR/деплой) — человек."].join("\n"));
  t = t.replace(/\n+2\. \(v3, 2026-12-18, G8\.1-final\) Родитель → done автоматически ТОЛЬКО при:[\s\S]*?Остальные 12 заповедей — без изменений\.[ \t]*\n*/g, "\n");
  t = t.replace("родитель in_review / дети done / приёмка — человек",
    "родитель auto-done только при allDone + аудит PASS, иначе in_review + эскалация; приёмка артефакта — человек");
  setText(M, t);
}

for (const f of FILES) save(f);
log("записано (fsync, EOL сохранён)");

// ---------- ШАГ 4: синтаксис + автооткат ----------
const JS = ["nexus-bridge.mjs", "lib/delegate.mjs", "lib/autoclose.mjs", "tools/test-delegate.mjs", "tools/verify-all.mjs"];
for (const rel of JS) {
  const c = check(rel);
  if (c.status !== 0) {
    console.error(c.stderr);
    for (const f of FILES) copyFileSync(path.join(BK, f), P(f));
    die("синтаксис сломан в " + rel + " — АВТООТКАТ выполнен");
  }
  log("node --check OK:", rel);
}

// ---------- ШАГ 5: G6.1 + MEMORY ----------
mkdirSync(P6, { recursive: true });
copyFileSync(P("lib/delegate.mjs"), path.join(P6, "delegate.mjs"));
copyFileSync(P("lib/autoclose.mjs"), path.join(P6, "autoclose.mjs"));
const memRel = "workspace/MEMORY.md";
let mem = existsSync(P(memRel)) ? readFileSync(P(memRel), "utf8") : "";
if (!mem.includes("[G8.1-final]")) {
  mem += "\n\n## [G8.1-final] 2026-12-18 — Хартия v3 + R8: fail-closed автозакрытие\n"
    + "- Инвариант 2 (v3): parent -> done только при дети>0 AND allDone AND последний вердикт Nexus-Auditor PASS; иначе in_review + эскалация. Протокол ДО done (CT-7). Приёмка артефакта — человек.\n"
    + "- lib/autoclose.mjs (14/14) + R7 -> autoCloseParent через адаптер (assignee-поля сохранены).\n"
    + "- nexus-bridge.mjs: +listComments (нормализация authorAgentId -> authorName, фильтр deletedAt), +listChildren (фильтрация listIssues по parentId).\n"
    + "- test-delegate: мок +listChildren/listComments/postComment, +3 R8-теста; verify-all +2 этапа (18).\n"
    + "- Урок: файлы проекта в CRLF — многострочные якоря не матчились; import вставлен перед shebang. Лечение: построчные якоря + EOL-нормализация.\n"
    + "- Откат: .backups/pre-g81-r8/ (пути сохранены) + pre-phase6-lib/delegate.mjs.\n";
  const fd = openSync(P(memRel), "w");
  try { writeFileSync(fd, mem); fsyncSync(fd); } finally { closeSync(fd); }
}

// ---------- ШАГ 6: проверка с диска ----------
const R = (f) => readFileSync(P(f), "utf8");
const checks = [
  ["bridge listComments", R("nexus-bridge.mjs").includes("async listComments(issueId)")],
  ["bridge listChildren", R("nexus-bridge.mjs").includes("async listChildren(parentId)")],
  ["bridge нормализация автора", R("nexus-bridge.mjs").includes("authorName: cachedAgents.find")],
  ["delegate shebang первый", R("lib/delegate.mjs").replace(/^\uFEFF/, "").startsWith("#!")],
  ["delegate импорт autoclose", R("lib/delegate.mjs").includes('from "./autoclose.mjs"')],
  ["delegate вызов autoCloseParent", R("lib/delegate.mjs").includes("await autoCloseParent(autocloseApi")],
  ["delegate R7 удалён", !R("lib/delegate.mjs").includes("// R7:")],
  ["test-delegate 3 R8", (R("tools/test-delegate.mjs").match(/await test\("R8:/g) || []).length === 3],
  ["verify-all delegate", R("tools/verify-all.mjs").includes("Unit: delegate")],
  ["verify-all autoclose", R("tools/verify-all.mjs").includes("Unit: autoclose")],
  ["manifest v3", R("docs/NEXUS-WORKS-MANIFEST.md").includes("Хартия инвариантов v3")],
  ["manifest инвариант v3 ровно один", (R("docs/NEXUS-WORKS-MANIFEST.md").match(/2\. \(v3, 2026-12-18, G8\.1-final\)/g) || []).length === 1],
  ["G6.1 delegate синхрон", R("lib/delegate.mjs") === readFileSync(path.join(P6, "delegate.mjs"), "utf8")],
];
console.log("\n=== ПРОВЕРКА С ДИСКА ===");
let bad = 0;
for (const [n, ok] of checks) { console.log("  " + (ok ? "OK  " : "FAIL") + " " + n); if (!ok) bad++; }
console.log("\n" + (bad === 0 ? "R8 APPLIED: все " + checks.length + " проверок зелёные" : "ВНИМАНИЕ: " + bad + " не прошли — пришли вывод"));
process.exit(bad ? 1 : 0);