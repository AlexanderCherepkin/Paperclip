#!/usr/bin/env node
/**
 * tools/patch-g81-final.mjs — G8.1-final / R8 (Хартия v3, fail-closed автозакрытие).
 *
 * Действия:
 *  1. nexus-bridge.mjs: +listChildren (фильтрация listIssues по parentId) и +listComments.
 *  2. lib/delegate.mjs: R7-блок (L101-114) -> autoCloseParent + адаптер.
 *  3. tools/test-delegate.mjs: моки получают listChildren/listComments/postComment; +3 R8-теста.
 *  4. tools/verify-all.mjs: +2 этапа (Unit: delegate, Unit: autoclose) -> 18 этапов.
 *  5. docs/NEXUS-WORKS-MANIFEST.md: канон v3 (L31 заменён, L66-69 удалён, заголовок v2->v3, сводка синхронизирована).
 *  6. G6.1: lib/delegate.mjs + lib/autoclose.mjs -> .backups/pre-phase6/lib/; changelog в workspace/MEMORY.md.
 *  7. Бэкап .backups/pre-g81-final/ + проверки + grep-подтверждение.
 */

import { readFileSync, writeFileSync, copyFileSync, mkdirSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BACKUP_DIR = path.join(ROOT, ".backups", "pre-g81-final");
const PHASE6_DIR = path.join(ROOT, ".backups", "pre-phase6", "lib");

mkdirSync(BACKUP_DIR, { recursive: true });
mkdirSync(PHASE6_DIR, { recursive: true });

function read(rel) { return readFileSync(path.join(ROOT, rel), "utf8"); }
function write(rel, body) { writeFileSync(path.join(ROOT, rel), body); }
function backup(rel) {
  const src = path.join(ROOT, rel);
  if (existsSync(src)) copyFileSync(src, path.join(BACKUP_DIR, path.basename(rel)));
}

const log = (...a) => console.log("[G8.1-final]", ...a);
let failed = 0;
function assert(cond, msg) {
  if (!cond) { failed++; console.error("[G8.1-final] FAIL:", msg); }
  else console.log("[G8.1-final] ok:", msg);
}

// ===================== 1. nexus-bridge.mjs: +listChildren, +listComments =====================
log("patching nexus-bridge.mjs");
backup("nexus-bridge.mjs");
let bridge = read("nexus-bridge.mjs");

const ANCHOR_POST_COMMENT = "async postComment(issueId, body) {\n    return paperclipFetch(`/api/issues/${issueId}/comments`, {\n      method: 'POST',\n      body: JSON.stringify({ body })\n    });\n  },";
assert(bridge.includes(ANCHOR_POST_COMMENT), "якорь postComment найден");

const NEW_METHODS = `async postComment(issueId, body) {
    return paperclipFetch(\`/api/issues/\${issueId}/comments\`, {
      method: 'POST',
      body: JSON.stringify({ body })
    });
  },
  async listComments(issueId) {
    // Контракт: CONTRACTS.md L44-45 — GET /api/issues/{id}/comments -> list[comment], DESC
    return paperclipFetch(\`/api/issues/\${issueId}/comments\`);
  },
  async listChildren(parentId) {
    // Нет отдельного эндпоинта в CONTRACTS.md. Фильтрация listIssues по parentId (поле: CONTRACTS.md L77).
    if (!resolvedCompanyId) return [];
    const issues = await paperclipApiClient.listIssues(resolvedCompanyId).catch(() => []);
    return Array.isArray(issues) ? issues.filter((i) => i && i.parentId === parentId) : [];
  },`;

bridge = bridge.replace(ANCHOR_POST_COMMENT, NEW_METHODS);
write("nexus-bridge.mjs", bridge);
assert(bridge.includes("async listComments"), "listComments добавлен");
assert(bridge.includes("async listChildren"), "listChildren добавлен");

// ===================== 2. lib/delegate.mjs: R7 -> autoCloseParent + адаптер =====================
log("patching lib/delegate.mjs");
backup("lib/delegate.mjs");
let delegate = read("lib/delegate.mjs");

// Якорь 2a: импорт — добавляем autoCloseParent
assert(/import.*\{[^}]*filterValidDelegates/.test(delegate) || /^export /m.test(delegate), "delegate имеет экспорты");
// Находим первый import в файле и добавляем импорт autoclose. Если нет импортов — добавим в начало.
if (!delegate.includes("autoCloseParent")) {
  const firstImportMatch = delegate.match(/^import [^;]+;$/m);
  if (firstImportMatch) {
    const insertPoint = firstImportMatch.index + firstImportMatch[0].length;
    delegate = delegate.slice(0, insertPoint) + `\nimport { autoCloseParent } from "./autoclose.mjs";` + delegate.slice(insertPoint);
  } else {
    delegate = `import { autoCloseParent } from "./autoclose.mjs";\n` + delegate;
  }
}
assert(delegate.includes("autoCloseParent"), "autoCloseParent импортирован");

// Якорь 2b: R7-блок (L101-114 по данным среза F)
const ANCHOR_R7 = `  // R7: Проверяем статусы всех детей
  const children = await apiClient.listChildren(parent.id).catch(() => []);
  const allDone = children.length > 0 && children.every(c => c.status === 'done');

  if (allDone) {
    // Все дети завершены — переводим директора в done
    await apiClient.updateIssueStatus(parent.id, "done", { assigneeUserId: parent.createdByUserId || "local-board", assigneeAgentId: null });
    return { closed: true, parentId: parent.id };
  } else {
    // Пробуждение директора: переводим parent в in_review
    await apiClient.updateIssueStatus(parent.id, "in_review", { assigneeUserId: parent.createdByUserId || "local-board", assigneeAgentId: null });
    return { woken: true, parentId: parent.id };
  }`;

assert(delegate.includes(ANCHOR_R7), "якорь R7-блока найден");

const R8_BLOCK = `  // R8 (G8.1-final, Хартия v3): fail-closed автозакрытие с протокол-комментарием.
  // Контракт: дети существуют AND все done AND последний вердикт аудитора PASS -> done.
  // Иначе: CHANGES_REQUESTED/нет вердикта/ошибка API -> in_review + escalate; children_not_done -> in_review (обычный wake).
  const wrappedApi = {
    listChildren: (id) => apiClient.listChildren(id),
    listComments: (id) => apiClient.listComments(id).catch(() => []),
    addComment: (id, body) => apiClient.postComment(id, body),
    updateStatus: (id, status, extra) => apiClient.updateIssueStatus(id, status, extra),
  };
  const acResult = await autoCloseParent(wrappedApi, { parentIssue: parent });
  if (acResult.closed) {
    return { closed: true, parentId: parent.id, reason: acResult.reason };
  }
  if (acResult.escalate) {
    // fail-closed: в in_review и эскалируем (человек решает по протоколу или повторному wake)
    await apiClient.updateIssueStatus(parent.id, "in_review", { assigneeUserId: parent.createdByUserId || "local-board", assigneeAgentId: null }).catch(() => {});
    return { woken: true, parentId: parent.id, escalate: true, reason: acResult.reason };
  }
  // children_not_done — стандартный wake
  await apiClient.updateIssueStatus(parent.id, "in_review", { assigneeUserId: parent.createdByUserId || "local-board", assigneeAgentId: null });
  return { woken: true, parentId: parent.id };`;

delegate = delegate.replace(ANCHOR_R7, R8_BLOCK);
write("lib/delegate.mjs", delegate);
assert(delegate.includes("autoCloseParent(wrappedApi"), "R8-блок применён");
assert(!delegate.includes("// R7:"), "R7-блок удалён");

// ===================== 3. tools/test-delegate.mjs: моки + R8-тесты =====================
log("patching tools/test-delegate.mjs");
backup("tools/test-delegate.mjs");
let td = read("tools/test-delegate.mjs");

// Якорь 3a: мок "пробуждает parent в in_review" (L122-132)
const ANCHOR_WAKE_MOCK = `  await test("onChildDone пробуждает parent в in_review", async () => {
    let wokenParentId = null;
    const mockApi = {
      getIssue: async (id) => ({ id, status: "in_progress" }),
      updateIssueStatus: async (id, status) => {
        if (status === "in_review") wokenParentId = id;
      },
    };
    const result = await onChildDone(mockApi, { id: "child-1", parentId: "parent-1" });
    if (!result.woken) throw new Error("parent not woken");
    if (wokenParentId !== "parent-1") throw new Error("wrong parent woken");
  });`;

assert(td.includes(ANCHOR_WAKE_MOCK), "якорь wake-мока найден");

const NEW_WAKE_MOCK = `  await test("onChildDone пробуждает parent в in_review", async () => {
    let wokenParentId = null;
    const mockApi = {
      getIssue: async (id) => ({ id, status: "in_progress", createdByUserId: "local-board" }),
      listChildren: async () => [],
      listComments: async () => [],
      postComment: async () => ({}),
      updateIssueStatus: async (id, status) => {
        if (status === "in_review") wokenParentId = id;
      },
    };
    const result = await onChildDone(mockApi, { id: "child-1", parentId: "parent-1" });
    if (!result.woken) throw new Error("parent not woken");
    if (wokenParentId !== "parent-1") throw new Error("wrong parent woken");
  });`;

td = td.replace(ANCHOR_WAKE_MOCK, NEW_WAKE_MOCK);

// Якорь 3b: мок "пропускает терминальный parent" (L134-140)
const ANCHOR_TERM_MOCK = `  await test("onChildDone пропускает терминальный parent", async () => {
    const mockApi = {
      getIssue: async (id) => ({ id, status: "done" }),
      updateIssueStatus: async () => { throw new Error("should not be called"); },
    };
    const result = await onChildDone(mockApi, { id: "child-1", parentId: "parent-1" });
    if (!result.skipped) throw new Error("should be skipped");
    if (result.reason !== "parent_terminal") throw new Error("wrong reason");
  });`;

assert(td.includes(ANCHOR_TERM_MOCK), "якорь terminal-мока найден");

// +3 R8-теста вставляем после терминального мока
const R8_TESTS = `

  // === R8 (G8.1-final): fail-closed автозакрытие ===

  await test("R8: allDone + audit PASS -> closed (автозакрытие)", async () => {
    const events = [];
    const mockApi = {
      getIssue: async (id) => ({ id, key: "NEX-88", status: "in_review", createdByUserId: "local-board" }),
      listChildren: async () => [{ id: "c1", status: "done" }, { id: "c2", status: "done" }],
      listComments: async () => [{ authorAgentId: "aud-1", authorType: "agent", createdAt: "2026-12-18T10:00:00Z", body: "Вердикт: PASS" }],
      postComment: async (id, body) => { events.push(["post", id, body]); },
      updateIssueStatus: async (id, status) => { events.push(["status", id, status]); },
    };
    const result = await onChildDone(mockApi, { id: "child-1", parentId: "parent-1" });
    if (!result.closed) throw new Error(\`not closed: \${JSON.stringify(result)}\`);
    const postIdx = events.findIndex(e => e[0] === "post");
    const statusIdx = events.findIndex(e => e[0] === "status");
    if (postIdx < 0) throw new Error("протокол-комментарий не записан");
    if (statusIdx <= postIdx) throw new Error("done ДО протокола (CT-7 сломан)");
    if (!events[postIdx][2].includes("workspace/NEX-88/")) throw new Error("нет рабочей директории в протоколе");
  });

  await test("R8: allDone + CHANGES_REQUESTED -> woken+escalate (fail-closed)", async () => {
    const mockApi = {
      getIssue: async (id) => ({ id, key: "NEX-88", status: "in_review", createdByUserId: "local-board" }),
      listChildren: async () => [{ id: "c1", status: "done" }, { id: "c2", status: "done" }],
      listComments: async () => [{ authorAgentId: "aud-1", createdAt: "2026-12-18T10:00:00Z", body: "Вердикт: CHANGES_REQUESTED" }],
      postComment: async () => ({}),
      updateIssueStatus: async () => ({}),
    };
    const result = await onChildDone(mockApi, { id: "child-1", parentId: "parent-1" });
    if (result.closed) throw new Error("CHANGES_REQUESTED закрыл тикет");
    if (!result.escalate) throw new Error("fail-closed не сработал");
  });

  await test("R8: нет вердикта аудитора -> woken+escalate (fail-closed)", async () => {
    const mockApi = {
      getIssue: async (id) => ({ id, key: "NEX-88", status: "in_review", createdByUserId: "local-board" }),
      listChildren: async () => [{ id: "c1", status: "done" }, { id: "c2", status: "done" }],
      listComments: async () => [],
      postComment: async () => ({}),
      updateIssueStatus: async () => ({}),
    };
    const result = await onChildDone(mockApi, { id: "child-1", parentId: "parent-1" });
    if (result.closed) throw new Error("закрыл без вердикта");
    if (!result.escalate || result.reason !== "audit_verdict_missing") throw new Error(\`reason wrong: \${result.reason}\`);
  });`;

td = td.replace(ANCHOR_TERM_MOCK, ANCHOR_TERM_MOCK + R8_TESTS);
write("tools/test-delegate.mjs", td);
assert(td.includes("R8: allDone + audit PASS"), "R8-тест PASS добавлен");
assert(td.includes("R8: allDone + CHANGES_REQUESTED"), "R8-тест CR добавлен");
assert(td.includes("R8: нет вердикта аудитора"), "R8-тест missing verdict добавлен");

// ===================== 4. tools/verify-all.mjs: +2 этапа =====================
log("patching tools/verify-all.mjs");
backup("tools/verify-all.mjs");
let verify = read("tools/verify-all.mjs");

const ANCHOR_WATCHDOG = `  { name: 'Unit: watchdog', script: 'tools/test-watchdog.mjs' },`;
assert(verify.includes(ANCHOR_WATCHDOG), "якорь watchdog этапа найден");

const NEW_STEPS = `  { name: 'Unit: watchdog', script: 'tools/test-watchdog.mjs' },
  { name: 'Unit: delegate', script: 'tools/test-delegate.mjs' },
  { name: 'Unit: autoclose (G8.1-final / R8)', script: 'tools/test-autoclose.mjs' },`;

verify = verify.replace(ANCHOR_WATCHDOG, NEW_STEPS);
write("tools/verify-all.mjs", verify);
assert(verify.includes("Unit: delegate"), "этап delegate добавлен");
assert(verify.includes("Unit: autoclose (G8.1-final / R8)"), "этап autoclose добавлен");

// ===================== 5. Манифест: канон v3, дедуп =====================
log("patching docs/NEXUS-WORKS-MANIFEST.md");
backup("docs/NEXUS-WORKS-MANIFEST.md");
let manifest = read("docs/NEXUS-WORKS-MANIFEST.md");

// 5a. Заголовок "Хартия инвариантов v2" -> "Хартия инвариантов v3"
assert(manifest.includes("Хартия инвариантов v2"), "заголовок v2 найден");
manifest = manifest.replace(/Хартия инвариантов v2 \(13 заповедей — строго соблюдаем\)/, "Хартия инвариантов v3 (13 заповедей — строго соблюдаем; v2 -> v3: только инвариант 2, G8.1-final)");

// 5b. Старый пункт 2 -> v3
const ANCHOR_OLD_INV2 = "2. Родитель in_review, done — только дети, приёмка — человек.";
assert(manifest.includes(ANCHOR_OLD_INV2), "старый инвариант 2 найден");
const NEW_INV2 = `2. (v3, 2026-12-18, G8.1-final) Родитель → done автоматически ТОЛЬКО при:
   дети существуют ∧ все дети done ∧ последний вердикт Nexus-Auditor = PASS.
   Нет вердикта / CHANGES_REQUESTED / ошибка API → in_review + эскалация (fail-closed).
   Протокол-комментарий пишется ДО перевода в done (CT-7: done-тикет не пробуждается).
   Правки после автозакрытия — новый тикет с PARENT_DIR workspace/<KEY>/ или reopen через UI.
   Приёмка артефакта (PR/деплой) — человек.`;
manifest = manifest.replace(ANCHOR_OLD_INV2, NEW_INV2);

// 5c. Удалить хвостовой дубль (строки 66-69)
const TAIL_DUPE = `

2. (v3, 2026-12-18, G8.1-final) Родитель → done автоматически ТОЛЬКО при:
   дети существуют ∧ все дети done ∧ последний вердикт Nexus-Auditor = PASS.
   Нет вердикта / CHANGES_REQUESTED / ошибка API → in_review + эскалация (fail-closed).
   Протокол-комментарий пишется ДО перевода в done (CT-7: done-тикет не пробуждается).
   Правки после автозакрытия — новый тикет с PARENT_DIR workspace/<KEY>/ или reopen через UI.
   Приёмка артефакта (PR/деплой) — человек. Остальные 12 заповедей — без изменений.`;
if (manifest.includes(TAIL_DUPE)) {
  manifest = manifest.replace(TAIL_DUPE, "");
  log("хвостовой дубль v3 удалён");
}

// 5d. Синхронизировать сводку инвариантов (строка 61: "родитель in_review / дети done / приёмка — человек")
manifest = manifest.replace(
  "родитель in_review / дети done / приёмка — человек",
  "автозакрытие родителя при allDone+audit-PASS (Хартия v3)"
);

write("docs/NEXUS-WORKS-MANIFEST.md", manifest);
assert(manifest.includes("Хартия инвариантов v3"), "заголовок v3 установлен");
assert(manifest.includes("G8.1-final) Родитель → done автоматически"), "пункт 2 v3 в каноне");
assert(!manifest.includes(TAIL_DUPE), "дубль v3 удалён");

// ===================== 6. G6.1-синхронизация: .backups/pre-phase6/lib/ + MEMORY.md =====================
log("G6.1 sync: pre-phase6/lib");
copyFileSync(path.join(ROOT, "lib/delegate.mjs"), path.join(PHASE6_DIR, "delegate.mjs"));
copyFileSync(path.join(ROOT, "lib/autoclose.mjs"), path.join(PHASE6_DIR, "autoclose.mjs"));

// MEMORY.md: append changelog
const memPath = path.join(ROOT, "workspace/MEMORY.md");
let mem = "";
if (existsSync(memPath)) mem = read("workspace/MEMORY.md");
const changelog = `

## [G8.1-final] 2026-12-18 — Хартия v3 + R8: fail-closed автозакрытие (patch-g81-final)

- Принят вариант A. Инвариант 2 (v3): parent → done только при дети>0 ∧ allDone ∧ последний вердикт Nexus-Auditor PASS; иначе in_review + escalate. Протокол-комментарий ДО done (CT-7). Правки после закрытия — новый тикет с PARENT_DIR workspace/<KEY>/ или reopen.
- R8: lib/autoclose.mjs — fail-closed при отсутствии вердикта/listChildren/ошибке API; защита every([])===true; сортировка комментариев по createdAt.
- tools/test-autoclose.mjs: 14/14 (мутации: пустые дети, CHANGES_REQUESTED, нет вердикта, сбой комментария, repeat-wake no-op, порядок createdAt).
- Интеграция: R7 delegate.mjs -> autoCloseParent (адаптер: postComment->addComment, updateIssueStatus->updateStatus); мок test-delegate +listChildren/listComments; verify-all +2 этапа (18 всего).
- nexus-bridge.mjs: +listChildren (фильтрация listIssues по parentId) и +listComments (GET /api/issues/{id}/comments).
- Манифест: docs/NEXUS-WORKS-MANIFEST.md приведён к v3 (дубль удалён, сводка синхронизирована).
- G6.1: lib/delegate.mjs + lib/autoclose.mjs скопированы в .backups/pre-phase6/lib/.
- Следующий шаг: PROD NEX-88 (контрольный) + красная мутация (CHANGES_REQUESTED -> in_review) для подтверждения R8 в бою.
- Откат: .backups/pre-g81-final/ + эталоны pre-phase6.
`;
write("workspace/MEMORY.md", mem + changelog);

// ===================== 7. Итоги + grep-подтверждения =====================
log("\n=== ПРОВЕРКИ С ДИСКА ===");
const checks = [
  ["nexus-bridge.mjs: listComments", read("nexus-bridge.mjs").includes("async listComments(issueId)")],
  ["nexus-bridge.mjs: listChildren", read("nexus-bridge.mjs").includes("async listChildren(parentId)")],
  ["lib/delegate.mjs: autoCloseParent", read("lib/delegate.mjs").includes("autoCloseParent(wrappedApi")],
  ["lib/delegate.mjs: нет R7", !read("lib/delegate.mjs").includes("// R7:")],
  ["tools/test-delegate.mjs: R8 tests", read("tools/test-delegate.mjs").split("R8:").length - 1 >= 3],
  ["tools/verify-all.mjs: 18 steps (примерно)", (read("tools/verify-all.mjs").match(/script:/g) || []).length >= 17],
  ["manifest: Хартия v3", read("docs/NEXUS-WORKS-MANIFEST.md").includes("Хартия инвариантов v3")],
  ["manifest: нет хвостового дубля", !read("docs/NEXUS-WORKS-MANIFEST.md").includes("2. (v3, 2026-12-18, G8.1-final) Родитель") || read("docs/NEXUS-WORKS-MANIFEST.md").split("2. (v3, 2026-12-18, G8.1-final)").length === 2],
  ["G6.1: delegate.mjs в pre-phase6", existsSync(path.join(PHASE6_DIR, "delegate.mjs"))],
  ["G6.1: autoclose.mjs в pre-phase6", existsSync(path.join(PHASE6_DIR, "autoclose.mjs"))],
  ["бэкап pre-g81-final существует", existsSync(BACKUP_DIR)],
];
for (const [name, ok] of checks) {
  console.log(`  ${ok ? "✅" : "❌"} ${name}`);
  if (!ok) failed++;
}

console.log(`\n${failed === 0 ? "🎉 ВСЕ 11 ПРОВЕРОК ЗЕЛЁНЫЕ" : `❌ ${failed} ПРОВЕРОК ПАДЁТ`}`);
console.log(`\n📂 Бэкап: ${BACKUP_DIR}`);
console.log(`📂 G6.1 эталоны: ${PHASE6_DIR}`);
console.log(`\n👉 СЛЕДУЮЩИЕ ШАГИ (не автоматические):
  1. node --check nexus-bridge.mjs && node --check lib/delegate.mjs && node --check lib/autoclose.mjs
  2. node tools/test-delegate.mjs      (ожидание: 10/10 вместо 11/1, включая +3 R8)
  3. node tools/test-autoclose.mjs     (ожидание: 14/14)
  4. node tools/verify-all.mjs         (ожидание: ALL FACTORY GATES GREEN с 18 этапами)
  5. Контрольный PROD NEX-88 с красной мутацией CHANGES_REQUESTED
  6. git commit + tag v1.2.3-nexus-g8.1-final
`);

process.exit(failed === 0 ? 0 : 1);

