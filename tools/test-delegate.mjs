#!/usr/bin/env node
/**
 * Тесты delegate (парсер делегирования задач).
 * Запуск: cd C:\PAPERCLIP && node tools\test-delegate.mjs
 */
import {
  parseDelegateMarkers,
  extractParentDir,
  delegateTask,
  onChildDone,
  filterValidDelegates,
  DelegateParseError,
  DelegateStatusError,
} from "../lib/delegate.mjs";

let passed = 0, failed = 0;

const test = async (name, fn) => {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.log(`  ✗ ${name}: ${err.message}`);
    failed++;
  }
};

(async () => {
  console.log("delegate tests\n");

  await test("parseDelegateMarkers извлекает один маркер", async () => {
    const text = "Here is my plan:\n===DELEGATE: Alias-frontend | Create landing page===";
    const markers = parseDelegateMarkers(text);
    if (markers.length !== 1) throw new Error(`expected 1 marker, got ${markers.length}`);
    if (markers[0].assigneeName !== "Alias-frontend") throw new Error(`wrong assignee: ${markers[0].assigneeName}`);
    if (markers[0].taskDescription !== "Create landing page") throw new Error(`wrong task: ${markers[0].taskDescription}`);
  });

  await test("parseDelegateMarkers извлекает несколько маркеров", async () => {
    const text = `Plan:
===DELEGATE: Alias-frontend | Build UI===
===DELEGATE: Atlas-CSS | Style components===
===DELEGATE: Bot-Engineer | Setup API===`;
    const markers = parseDelegateMarkers(text);
    if (markers.length !== 3) throw new Error(`expected 3 markers, got ${markers.length}`);
    const names = markers.map((m) => m.assigneeName);
    if (!names.includes("Alias-frontend")) throw new Error("missing Alias-frontend");
    if (!names.includes("Atlas-CSS")) throw new Error("missing Atlas-CSS");
    if (!names.includes("Bot-Engineer")) throw new Error("missing Bot-Engineer");
  });

  await test("parseDelegateMarkers игнорирует невалидные маркеры", async () => {
    const text = `===DELEGATE: | empty assignee===
===DELEGATE: valid-name | valid task===
===DELEGATE: missing-pipe===`;
    const markers = parseDelegateMarkers(text);
    if (markers.length !== 1) throw new Error(`expected 1 valid marker, got ${markers.length}`);
    if (markers[0].assigneeName !== "valid-name") throw new Error("wrong valid marker");
  });

  await test("parseDelegateMarkers возвращает [] для не-строки", async () => {
    const markers = parseDelegateMarkers(null);
    if (markers.length !== 0) throw new Error("expected empty array");
    const markers2 = parseDelegateMarkers(123);
    if (markers2.length !== 0) throw new Error("expected empty array");
  });

  await test("extractParentDir извлекает путь", async () => {
    const text = "Working in:\n===PARENT_DIR=== C:\\PAPERCLIP\\workspace\\NEX-15";
    const dir = extractParentDir(text);
    if (dir !== "C:\\PAPERCLIP\\workspace\\NEX-15") throw new Error(`wrong dir: ${dir}`);
  });

  await test("extractParentDir возвращает null при отсутствии", async () => {
    const dir = extractParentDir("no parent dir here");
    if (dir !== null) throw new Error(`expected null, got ${dir}`);
  });

  await test("extractParentDir поддерживает пробелы и легаси-двоеточие", async () => {
    const spaced = extractParentDir("===PARENT_DIR=== C:\\My Projects\\NEX-15\nParent issue: abc");
    if (spaced !== "C:\\My Projects\\NEX-15") throw new Error(`spaces truncated: ${spaced}`);
    const legacy = extractParentDir("===PARENT_DIR: C:\\My Projects\\NEX-15===");
    if (legacy !== "C:\\My Projects\\NEX-15") throw new Error(`legacy form not parsed: ${legacy}`);
  });

  await test("delegateTask создаёт child с parentId", async () => {
    let createdIssue = null;
    let parentSet = null;
    const mockApi = {
      createIssue: async (companyId, data) => {
        createdIssue = { id: "child-1", ...data };
        return createdIssue;
      },
      setParent: async (childId, parentId) => {
        parentSet = { childId, parentId };
      },
    };
    const child = await delegateTask(mockApi, {
      companyId: "cid-1",
      parentIssueId: "parent-1",
      assigneeName: "Alias-frontend",
      taskDescription: "Build UI",
      parentDir: "C:\\workspace\\NEX-15",
    });
    if (!child.id) throw new Error("child not created");
    if (!parentSet) throw new Error("parent not set");
    if (parentSet.parentId !== "parent-1") throw new Error("wrong parentId");
    if (!child.description.includes("===PARENT_DIR===")) throw new Error("PARENT_DIR not in description");
  });

  await test("delegateTask отклоняет терминальный статус родителя", async () => {
    const mockApi = { createIssue: async () => ({}), setParent: async () => {} };
    try {
      await delegateTask(mockApi, {
        companyId: "cid-1",
        parentIssueId: "parent-1",
        assigneeName: "Alias-frontend",
        taskDescription: "task",
        parentIssue: { status: "done" },
      });
      throw new Error("should have thrown");
    } catch (err) {
      if (!(err instanceof DelegateStatusError)) throw new Error(`wrong error: ${err.constructor.name}`);
    }
  });

  await test("onChildDone пробуждает parent в in_review", async () => {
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
  });

  await test("onChildDone пропускает терминальный parent", async () => {
    const mockApi = {
      getIssue: async (id) => ({ id, status: "done" }),
      updateIssueStatus: async () => { throw new Error("should not be called"); },
    };
    const result = await onChildDone(mockApi, { id: "child-1", parentId: "parent-1" });
    if (!result.skipped) throw new Error("should be skipped");
    if (result.reason !== "parent_terminal") throw new Error("wrong reason");
  });

  // === R8 (G8.1-final): fail-closed автозакрытие ===

  await test("R8: allDone + audit PASS -> closed", async () => {
    const events = [];
    const mockApi = {
      getIssue: async (id) => ({ id, key: "NEX-88", status: "in_review", createdByUserId: "local-board" }),
      listChildren: async () => [{ id: "c1", status: "done" }, { id: "c2", status: "done" }],
      listComments: async () => [{ authorName: "Nexus-Auditor", authorType: "agent", createdAt: "2026-12-18T10:00:00Z", body: "Вердикт: PASS" }],
      postComment: async (id, body) => { events.push(["post", id, body]); },
      updateIssueStatus: async (id, status) => { events.push(["status", id, status]); },
    };
    const result = await onChildDone(mockApi, { id: "child-1", parentId: "parent-1" });
    if (!result.closed) throw new Error("not closed: " + JSON.stringify(result));
    const pi = events.findIndex((e) => e[0] === "post");
    const si = events.findIndex((e) => e[0] === "status");
    if (pi < 0) throw new Error("протокол не записан");
    if (si <= pi) throw new Error("done ДО протокола (CT-7 сломан)");
    if (!events[pi][2].includes("workspace/NEX-88/")) throw new Error("нет рабочей директории");
  });

  await test("R8: allDone + CHANGES_REQUESTED -> woken+escalate", async () => {
    const mockApi = {
      getIssue: async (id) => ({ id, key: "NEX-88", status: "in_review", createdByUserId: "local-board" }),
      listChildren: async () => [{ id: "c1", status: "done" }],
      listComments: async () => [{ authorName: "Nexus-Auditor", createdAt: "2026-12-18T10:00:00Z", body: "Вердикт: CHANGES_REQUESTED" }],
      postComment: async () => ({}),
      updateIssueStatus: async () => ({}),
    };
    const result = await onChildDone(mockApi, { id: "child-1", parentId: "parent-1" });
    if (result.closed) throw new Error("CHANGES_REQUESTED закрыл тикет");
    if (!result.escalate) throw new Error("fail-closed не сработал");
  });

  await test("R8: нет вердикта аудитора -> woken+escalate", async () => {
    const mockApi = {
      getIssue: async (id) => ({ id, key: "NEX-88", status: "in_review", createdByUserId: "local-board" }),
      listChildren: async () => [{ id: "c1", status: "done" }],
      listComments: async () => [],
      postComment: async () => ({}),
      updateIssueStatus: async () => ({}),
    };
    const result = await onChildDone(mockApi, { id: "child-1", parentId: "parent-1" });
    if (result.closed) throw new Error("закрыл без вердикта");
    if (!result.escalate || result.reason !== "audit_verdict_missing") throw new Error("reason: " + result.reason);
  });

  await test("onChildDone возвращает null без parentId", async () => {
    const result = await onChildDone({}, { id: "child-1" });
    if (result !== null) throw new Error(`expected null, got ${JSON.stringify(result)}`);
  });

  await test("filterValidDelegates фильтрует по доступным агентам", async () => {
    const markers = [
      { assigneeName: "Alias-frontend", taskDescription: "UI" },
      { assigneeName: "Unknown-Agent", taskDescription: "Unknown" },
      { assigneeName: "Atlas-CSS", taskDescription: "CSS" },
    ];
    const agents = [{ name: "Alias-frontend" }, { name: "Atlas-CSS" }];
    const filtered = filterValidDelegates(markers, agents);
    if (filtered.length !== 2) throw new Error(`expected 2, got ${filtered.length}`);
    const names = filtered.map((m) => m.assigneeName);
    if (names.includes("Unknown-Agent")) throw new Error("Unknown-Agent should be filtered");
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})();
