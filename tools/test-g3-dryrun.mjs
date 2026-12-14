#!/usr/bin/env node
/**
 * Gate G3 — Dry Run Verification Suite (Фаза 3: Рой из 5 ролей)
 *
 * Проверяет:
 * 1. Реестр 5 ролей в живом Paperclip API (status=idle, maxConcurrentRuns=1, reportsTo, скиллы <= 2500 токенов)
 * 2. Dry Run декомпозиции: Alias-Director-General не пишет файлов напрямую (даже при наличии ===FILE=== в ответе)
 * 3. Два одновременных wake -> сериализация через GpuLock, ноль перезаписей файлов
 * 4. Nexus-Auditor -> строгий read-only (не пишет файлы) + публикация отчёта комментарием директору
 */

import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { RoleManager } from "../lib/roles.mjs";
import * as config from "../lib/config.mjs";

const ROOT_DIR = "C:\\PAPERCLIP";
const LIVE_PAPERCLIP = "http://127.0.0.1:3100";
const CID = "26398ef0-b096-435c-83cb-e4cac51361ea";
const DRYRUN_KEY = "G3-DRYRUN";
const DRYRUN_DIR = path.join(ROOT_DIR, "workspace", DRYRUN_KEY);

function spawnOneShotBridge({ paperclipUrl, llmUrl, agentId, taskId }) {
  return new Promise((resolve, reject) => {
    const child = spawn("node", ["nexus-bridge.mjs"], {
      cwd: ROOT_DIR,
      env: {
        ...process.env,
        PAPERCLIP_ROOT: ROOT_DIR,
        PAPERCLIP_API_URL: paperclipUrl,
        LM_STUDIO_URL: llmUrl,
        PAPERCLIP_COMPANY_ID: CID,
        PAPERCLIP_AGENT_ID: agentId,
        PAPERCLIP_TASK_ID: taskId,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString(); });
    child.stderr.on("data", (d) => { stderr += d.toString(); });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code, stdout, stderr });
    });
  });
}

(async () => {
  console.log("╔══════════════════════════════════════════════════╗");
  console.log("║   Gate G3 — 5-Role Swarm Dry Run Suite           ║");
  console.log("╚══════════════════════════════════════════════════╝\n");

  // ── 1. Проверка живого ростера 5 ролей в Paperclip API ────────────────────
  const liveAgentsRes = await fetch(`${LIVE_PAPERCLIP}/api/companies/${CID}/agents`);
  assert.equal(liveAgentsRes.ok, true, "Live Paperclip API must be reachable");
  const liveAgents = await liveAgentsRes.json();

  const expectedKeys = [
    "alias-director-general",
    "alias-frontend",
    "atlas-css",
    "backend-bot-engineer",
    "nexus-auditor",
  ];

  for (const key of expectedKeys) {
    const ag = liveAgents.find((a) => a.urlKey === key);
    assert.ok(ag, `Agent ${key} must exist in Paperclip`);
    assert.equal(ag.status, "idle", `Agent ${key} must be idle (got ${ag.status})`);
    assert.equal(
      ag.runtimeConfig?.heartbeat?.maxConcurrentRuns,
      1,
      `Agent ${key} must have maxConcurrentRuns=1`
    );

    const rm = new RoleManager({ baseUrl: LIVE_PAPERCLIP, agentId: ag.id, rootDir: ROOT_DIR });
    const ctx = await rm.getRoleContext();
    assert.ok(ctx.skillContent.length > 50, `Skill content for ${key} must be loaded`);
    assert.ok(
      ctx.skillContent.length <= 8750,
      `Skill content for ${key} must fit <= 2500 tokens (got ${ctx.skillContent.length} chars)`
    );
  }
  console.log("✅ G3.0: Все 5 ролей в Paperclip активны (idle, maxConcurrentRuns=1, 1 скилл <= 2500 токенов)");

  // ── Подготовка изолированной директории и Mock Paperclip + Mock LLM ───────
  await fs.rm(DRYRUN_DIR, { recursive: true, force: true });
  await fs.mkdir(DRYRUN_DIR, { recursive: true });

  const director = liveAgents.find((a) => a.urlKey === "alias-director-general");
  const frontend = liveAgents.find((a) => a.urlKey === "alias-frontend");
  const atlas = liveAgents.find((a) => a.urlKey === "atlas-css");
  const auditor = liveAgents.find((a) => a.urlKey === "nexus-auditor");

  const issues = new Map();
  const comments = [];
  let issueSeq = 100;

  const rootIssueId = "11111111-1111-4111-8111-111111111111";
  issues.set(rootIssueId, {
    id: rootIssueId,
    identifier: DRYRUN_KEY,
    companyId: CID,
    parentId: null,
    title: "Dry Run: Собрать карточку и провести аудит",
    description: "Собери index.html и styles.css, затем отправь на аудит.",
    status: "todo",
    assigneeAgentId: director.id,
    createdAt: new Date().toISOString(),
  });

  // Mock Paperclip Server
  const mockPaperclip = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyStr = Buffer.concat(chunks).toString("utf8");
    const body = bodyStr ? JSON.parse(bodyStr) : {};
    const url = req.url;

    const send = (code, data) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };

    if (req.method === "GET" && url === `/api/companies/${CID}/agents`) {
      return send(200, liveAgents);
    }
    if (req.method === "GET" && url.startsWith("/api/agents/")) {
      const id = url.split("/").pop();
      const ag = liveAgents.find((a) => a.id === id);
      return ag ? send(200, ag) : send(404, { error: "not found" });
    }
    if (req.method === "GET" && url === `/api/companies/${CID}/skills`) {
      const liveSkills = await (await fetch(`${LIVE_PAPERCLIP}/api/companies/${CID}/skills`)).json();
      return send(200, liveSkills);
    }
    if (req.method === "GET" && url.startsWith("/api/issues/")) {
      const id = url.split("/")[3];
      const iss = issues.get(id);
      return iss ? send(200, iss) : send(404, { error: "issue not found" });
    }
    if (req.method === "POST" && url === `/api/companies/${CID}/issues`) {
      issueSeq++;
      const childId = `22222222-2222-4222-8222-222222222${issueSeq}`;
      const created = {
        id: childId,
        identifier: `NEX-${issueSeq}`,
        companyId: CID,
        parentId: body.parentId || null,
        title: body.title,
        description: body.description,
        status: body.status || "todo",
        assigneeAgentId: body.assigneeAgentId,
        createdAt: new Date().toISOString(),
      };
      issues.set(childId, created);
      return send(201, created);
    }
    if (req.method === "PATCH" && url.startsWith("/api/issues/")) {
      const id = url.split("/")[3];
      const iss = issues.get(id);
      if (!iss) return send(404, { error: "not found" });
      Object.assign(iss, body);
      return send(200, iss);
    }
    if (req.method === "POST" && url.endsWith("/checkout")) {
      const id = url.split("/")[3];
      const iss = issues.get(id);
      if (!iss) return send(404, { error: "not found" });
      iss.status = "in_progress";
      return send(200, iss);
    }
    if (req.method === "POST" && url.endsWith("/comments")) {
      const id = url.split("/")[3];
      const entry = { issueId: id, body: body.body };
      comments.push(entry);
      return send(201, entry);
    }
    send(404, { error: `unhandled ${req.method} ${url}` });
  });

  // Mock LM Studio Server (отслеживает максимальную одновременную нагрузку на GPU!)
  let activeGpuCalls = 0;
  let maxConcurrentGpuCalls = 0;

  const mockLlm = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyStr = Buffer.concat(chunks).toString("utf8");
    const body = bodyStr ? JSON.parse(bodyStr) : {};

    if (req.method === "GET" && req.url === "/api/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({
          models: [{ key: config.MODEL_NAME, id: config.MODEL_NAME, loaded_instances: [{ id: "inst-1" }] }],
        })
      );
    }

    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      activeGpuCalls++;
      if (activeGpuCalls > maxConcurrentGpuCalls) {
        maxConcurrentGpuCalls = activeGpuCalls;
      }

      await new Promise((r) => setTimeout(r, 250)); // Имитация генерации токенов

      const sys = body.messages?.[0]?.content || "";
      let reply = "";

      if (sys.includes("role: director")) {
        // Директор пытается записать запрещённый файл + делегирует двум исполнителям
        reply = [
          "===FILE===",
          "path: forbidden-director.txt",
          "content:",
          "Director must not write this!",
          "===END_FILE===",
          "===DELEGATE: Alias-frontend | Create index.html===",
          "===DELEGATE: Atlas-CSS | Create styles.css===",
        ].join("\n");
      } else if (sys.includes("role: frontend")) {
        reply = [
          "===FILE===",
          "path: index.html",
          "content:",
          "<!doctype html><html><head><link rel=\"stylesheet\" href=\"styles.css\"></head><body><h1>Nexus</h1></body></html>",
          "===END_FILE===",
        ].join("\n");
      } else if (sys.includes("role: atlas-css")) {
        reply = [
          "===FILE===",
          "path: styles.css",
          "content:",
          ":root { --bg: #0f172a; } body { background: var(--bg); color: #fff; }",
          "===END_FILE===",
        ].join("\n");
      } else if (sys.includes("role: auditor")) {
        // Аудитор пытается перезаписать файл + выдаёт отчёт
        reply = [
          "===FILE===",
          "path: auditor-hack.txt",
          "content:",
          "Auditor must be read-only!",
          "===END_FILE===",
          "VERDICT: PASS",
          "CRITICAL / BLOCKERS: None",
          "RECOMMENDATIONS: Ready for human review.",
        ].join("\n");
      }

      activeGpuCalls--;

      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
      });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: reply } }] })}\n\n`);
      res.write("data: [DONE]\n\n");
      return res.end();
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => mockPaperclip.listen(0, "127.0.0.1", r));
  await new Promise((r) => mockLlm.listen(0, "127.0.0.1", r));
  const pcUrl = `http://127.0.0.1:${mockPaperclip.address().port}`;
  const llmUrl = `http://127.0.0.1:${mockLlm.address().port}`;

  try {
    // ── 2. G3.1: Dry Run декомпозиции директора (запрет ===FILE===) ─────────
    const dirRun = await spawnOneShotBridge({
      paperclipUrl: pcUrl,
      llmUrl,
      agentId: director.id,
      taskId: rootIssueId,
    });
    assert.equal(dirRun.code, 0, `Director run exited with ${dirRun.code}: ${dirRun.stderr}`);

    const dirFiles = await fs.readdir(DRYRUN_DIR);
    assert.equal(dirFiles.length, 0, `Director must write 0 files (found: ${dirFiles.join(", ")})`);
    assert.equal(issues.get(rootIssueId).status, "in_review", "Root issue must move to in_review");

    const childIssues = [...issues.values()].filter((i) => i.parentId === rootIssueId);
    assert.equal(childIssues.length, 2, "Director must create 2 child issues");
    console.log("✅ G3.1: Директор декомпозировал задачу в 2 подзадачи, ===FILE=== заблокирован (0 файлов)");

    // ── 3. G3.2: Два одновременных wake -> очередь на GpuLock, ноль перезаписей
    const [feChild, cssChild] = childIssues;
    const [feRun, cssRun] = await Promise.all([
      spawnOneShotBridge({
        paperclipUrl: pcUrl,
        llmUrl,
        agentId: frontend.id,
        taskId: feChild.id,
      }),
      spawnOneShotBridge({
        paperclipUrl: pcUrl,
        llmUrl,
        agentId: atlas.id,
        taskId: cssChild.id,
      }),
    ]);

    assert.equal(feRun.code, 0, `Frontend run failed: ${feRun.stderr}`);
    assert.equal(cssRun.code, 0, `Atlas-CSS run failed: ${cssRun.stderr}`);
    assert.equal(
      maxConcurrentGpuCalls,
      1,
      `GpuLock must serialize parallel wakes (maxConcurrentGpuCalls=${maxConcurrentGpuCalls})`
    );

    const htmlContent = await fs.readFile(path.join(DRYRUN_DIR, "index.html"), "utf8");
    const cssContent = await fs.readFile(path.join(DRYRUN_DIR, "styles.css"), "utf8");
    assert.ok(htmlContent.includes("<h1>Nexus</h1>"), "index.html must be intact");
    assert.ok(cssContent.includes("--bg: #0f172a"), "styles.css must be intact");
    assert.equal(issues.get(feChild.id).status, "done", "Frontend child must close as done");
    assert.equal(issues.get(cssChild.id).status, "done", "Atlas-CSS child must close as done");
    console.log("✅ G3.2: Два одновременных wake сериализованы (maxGPU=1), index.html и styles.css без перезаписи");

    // ── 4. G3.3: Nexus-Auditor read-only + приватный комментарий директору ──
    const auditChildId = "33333333-3333-4333-8333-333333333333";
    issues.set(auditChildId, {
      id: auditChildId,
      identifier: "NEX-103",
      companyId: CID,
      parentId: rootIssueId,
      title: "Audit: Проверка артефактов",
      description: `Проверь код.\n===PARENT_DIR: ${DRYRUN_DIR}===`,
      status: "todo",
      assigneeAgentId: auditor.id,
      createdAt: new Date().toISOString(),
    });

    const auditRun = await spawnOneShotBridge({
      paperclipUrl: pcUrl,
      llmUrl,
      agentId: auditor.id,
      taskId: auditChildId,
    });
    assert.equal(auditRun.code, 0, `Auditor run failed: ${auditRun.stderr}`);

    const filesAfterAudit = (await fs.readdir(DRYRUN_DIR)).sort();
    assert.deepEqual(
      filesAfterAudit,
      ["index.html", "styles.css"],
      `Auditor must not write/modify files (found: ${filesAfterAudit.join(", ")})`
    );

    const parentComment = comments.find((c) => c.issueId === rootIssueId);
    assert.ok(parentComment, "Auditor must post private report comment to Director's root issue");
    assert.ok(parentComment.body.includes("VERDICT: PASS"), "Audit comment must contain verdict");
    console.log("✅ G3.3: Nexus-Auditor заблокирован на запись (read-only) и отправил отчёт директору");

    console.log("\n🎉 Gate G3: ALL CHECKS PASSED (4/4)");
  } finally {
    mockPaperclip.close();
    mockLlm.close();
    await fs.rm(DRYRUN_DIR, { recursive: true, force: true }).catch(() => {});
  }
})();
