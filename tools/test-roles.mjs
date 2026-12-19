#!/usr/bin/env node
/**
 * Тесты roles с mock-сервером.
 * Запуск: cd C:\PAPERCLIP && node tools\test-roles.mjs
 */
import http from "node:http";
import { RoleManager, RoleNotFoundError, SkillNotFoundError } from "../lib/roles.mjs";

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

const createMockServer = (handler) => {
  const server = http.createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, () => {
      const { port } = server.address();
      resolve({ server, url: `http://127.0.0.1:${port}` });
    });
  });
};

const closeServer = (server) => new Promise((r) => server.close(r));

const MOCK_AGENT = {
  id: "56ee7eca-3c58-4718-a020-d93b9d0ed193",
  companyId: "26398ef0-b096-435c-83cb-e4cac51361ea",
  name: "Alias-frontend",
  urlKey: "alias-frontend",
  role: "ceo",
};

const MOCK_SKILLS = [
  { name: "deep-reasoning-architect", key: "deep-reasoning-architect", sourceType: "managed", trustLevel: "markdown_only" },
  { name: "universal-web-architect", key: "universal-web-architect", sourceType: "managed", trustLevel: "markdown_only" },
  { name: "universal-bot-engineer", key: "universal-bot-engineer", sourceType: "managed", trustLevel: "markdown_only" },
  { name: "audit-reviewer", key: "audit-reviewer", sourceType: "managed", trustLevel: "markdown_only" },
];

(async () => {
  console.log("roles tests\n");

  await test("loadAgent вызывает GET /api/agents/:id", async () => {
    let calledUrl = null;
    const { server, url } = await createMockServer((req, res) => {
      calledUrl = req.url;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(MOCK_AGENT));
    });
    try {
      const manager = new RoleManager({ baseUrl: url, agentId: MOCK_AGENT.id, fetch: fetch });
      const agent = await manager.loadAgent();
      if (agent.id !== MOCK_AGENT.id) throw new Error("agent mismatch");
      if (calledUrl !== `/api/agents/${MOCK_AGENT.id}`) throw new Error(`url mismatch: ${calledUrl}`);
    } finally { await closeServer(server); }
  });

  await test("resolveRole маппит по urlKey", async () => {
    const manager = new RoleManager({ agentId: MOCK_AGENT.id });
    const roleConfig = manager.resolveRole(MOCK_AGENT);
    if (roleConfig.role !== "frontend") throw new Error(`role mismatch: ${roleConfig.role}`);
    if (roleConfig.skillKey !== "universal-web-architect") throw new Error(`skillKey mismatch: ${roleConfig.skillKey}`);
    if (!roleConfig.privileges.canWriteFiles) throw new Error("frontend should have canWriteFiles");
  });

  await test("resolveRole выбрасывает RoleNotFoundError для неизвестного агента", async () => {
    const manager = new RoleManager({ agentId: "unknown" });
    try {
      manager.resolveRole({ name: "unknown-agent", urlKey: "unknown" });
      throw new Error("should have thrown");
    } catch (err) {
      if (!(err instanceof RoleNotFoundError)) throw new Error(`wrong error: ${err.constructor.name}`);
    }
  });

  await test("loadSkill находит скилл по имени", async () => {
    const { server, url } = await createMockServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(MOCK_SKILLS));
    });
    try {
      const manager = new RoleManager({ baseUrl: url, agentId: MOCK_AGENT.id, fetch: fetch });
      const skill = await manager.loadSkill(MOCK_AGENT.companyId, "universal-web-architect");
      if (skill.name !== "universal-web-architect") throw new Error(`skill mismatch: ${skill.name}`);
    } finally { await closeServer(server); }
  });

  await test("loadSkill выбрасывает SkillNotFoundError", async () => {
    const { server, url } = await createMockServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(MOCK_SKILLS));
    });
    try {
      const manager = new RoleManager({ baseUrl: url, agentId: MOCK_AGENT.id, fetch: fetch });
      await manager.loadSkill(MOCK_AGENT.companyId, "nonexistent-skill");
      throw new Error("should have thrown");
    } catch (err) {
      if (!(err instanceof SkillNotFoundError)) throw new Error(`wrong error: ${err.constructor.name}`);
    } finally { await closeServer(server); }
  });

  await test("getRoleContext возвращает агент + роль + скилл", async () => {
    const { server, url } = await createMockServer((req, res) => {
      if (req.url === `/api/agents/${MOCK_AGENT.id}`) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(MOCK_AGENT));
      } else if (req.url === `/api/companies/${MOCK_AGENT.companyId}/skills`) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(MOCK_SKILLS));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    try {
      const manager = new RoleManager({ baseUrl: url, agentId: MOCK_AGENT.id, fetch: fetch });
      const ctx = await manager.getRoleContext();
      if (ctx.agent.id !== MOCK_AGENT.id) throw new Error("agent mismatch");
      if (ctx.role !== "frontend") throw new Error("role mismatch");
      if (ctx.skill.name !== "universal-web-architect") throw new Error("skill mismatch");
      if (!ctx.privileges.canWriteFiles) throw new Error("privileges mismatch");
    } finally { await closeServer(server); }
  });

  await test("матрица привилегий: auditor не может писать файлы", async () => {
    const manager = new RoleManager({ agentId: "auditor-id" });
    const roleConfig = manager.resolveRole({ name: "Nexus-Auditor", urlKey: "nexus-auditor" });
    if (roleConfig.privileges.canWriteFiles !== false) throw new Error("auditor should not write files");
    if (roleConfig.privileges.canReadIssues !== true) throw new Error("auditor should read issues");
  });

  await test("loadAgent/loadSkill передают Bearer token", async () => {
    const seen = [];
    const { server, url } = await createMockServer((req, res) => {
      seen.push({ url: req.url, auth: req.headers.authorization || null });
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url === `/api/agents/${MOCK_AGENT.id}`) res.end(JSON.stringify(MOCK_AGENT));
      else res.end(JSON.stringify(MOCK_SKILLS));
    });
    try {
      const manager = new RoleManager({
        baseUrl: url,
        agentId: MOCK_AGENT.id,
        token: "pc_test_run_token",
        fetch: fetch,
      });
      await manager.loadAgent();
      await manager.loadSkill(MOCK_AGENT.companyId, "universal-web-architect");
      if (seen.length !== 2) throw new Error(`expected 2 requests, got ${seen.length}`);
      for (const request of seen) {
        if (request.auth !== "Bearer pc_test_run_token") {
          throw new Error(`missing/wrong Authorization on ${request.url}: ${request.auth}`);
        }
      }
    } finally { await closeServer(server); }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})();
