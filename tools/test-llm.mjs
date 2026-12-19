#!/usr/bin/env node
/**
 * Тесты llm с mock-сервером.
 * Запуск: cd C:\PAPERCLIP && node tools\test-llm.mjs
 */
import http from "node:http";
import { LlmClient, LlmTimeoutError, LlmStreamError } from "../lib/llm.mjs";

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

(async () => {
  console.log("llm tests\n");

  await test("chat возвращает content из стрима", async () => {
    const { server, url } = await createMockServer((req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: {\"choices\":[{\"delta\":{\"content\":\"Hello\"}}]}\n\n");
      res.write("data: {\"choices\":[{\"delta\":{\"content\":\" world\"}}]}\n\n");
      res.write("data: [DONE]\n\n");
      res.end();
    });
    try {
      const client = new LlmClient({ baseUrl: url, fetch: fetch });
      const result = await client.chat([{ role: "user", content: "hi" }]);
      if (result.content !== "Hello world") throw new Error(`content mismatch: ${result.content}`);
    } finally { await closeServer(server); }
  });

  await test("chat извлекает reasoning_content", async () => {
    const { server, url } = await createMockServer((req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"thinking...\"}}]}\n\n");
      res.write("data: {\"choices\":[{\"delta\":{\"content\":\"answer\"}}]}\n\n");
      res.write("data: [DONE]\n\n");
      res.end();
    });
    try {
      const client = new LlmClient({ baseUrl: url, fetch: fetch });
      const result = await client.chat([{ role: "user", content: "hi" }]);
      if (result.reasoning !== "thinking...") throw new Error(`reasoning mismatch: ${result.reasoning}`);
      if (result.content !== "answer") throw new Error(`content mismatch: ${result.content}`);
    } finally { await closeServer(server); }
  });

  await test("chat вырезает <think> блоки из content", async () => {
    const { server, url } = await createMockServer((req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: {\"choices\":[{\"delta\":{\"content\":\"<think>reasoning</think>answer\"}}]}\n\n");
      res.write("data: [DONE]\n\n");
      res.end();
    });
    try {
      const client = new LlmClient({ baseUrl: url, fetch: fetch });
      const result = await client.chat([{ role: "user", content: "hi" }]);
      if (result.content !== "answer") throw new Error(`content should have <think> removed: ${result.content}`);
    } finally { await closeServer(server); }
  });

  await test("firstToken timeout aborts", async () => {
    const { server, url } = await createMockServer((req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      setTimeout(() => res.end(), 5000);
    });
    try {
      const client = new LlmClient({ baseUrl: url, fetch: fetch, timeouts: { firstToken: 500 } });
      await client.chat([{ role: "user", content: "hi" }]);
      throw new Error("should have thrown");
    } catch (err) {
      if (!(err instanceof LlmTimeoutError)) throw new Error(`wrong error: ${err.constructor.name}`);
      if (err.type !== "firstToken") throw new Error(`wrong type: ${err.type}`);
    } finally { await closeServer(server); }
  });

  await test("prefill heartbeat идёт до получения заголовков/первого токена", async () => {
    let heartbeats = 0;
    const { server, url } = await createMockServer(async (req, res) => {
      // Simulate a backend that only sends headers after a long prefill.
      await new Promise((resolve) => setTimeout(resolve, 90));
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: {\"choices\":[{\"delta\":{\"content\":\"late\"}}]}\n\n");
      res.write("data: [DONE]\n\n");
      res.end();
    });
    try {
      const client = new LlmClient({
        baseUrl: url,
        fetch: fetch,
        prefillHeartbeatMs: 15,
        timeouts: { firstToken: 500, idle: 500 }
      });
      const result = await client.chat([{ role: "user", content: "hi" }], {
        onChunk: () => { heartbeats++; }
      });
      if (result.content !== "late") throw new Error(`content mismatch: ${result.content}`);
      if (heartbeats < 2) throw new Error(`expected prefill heartbeats before headers, got ${heartbeats}`);
      const afterResult = heartbeats;
      await new Promise((resolve) => setTimeout(resolve, 60));
      if (heartbeats !== afterResult) throw new Error("prefill heartbeat leaked after completion");
    } finally { await closeServer(server); }
  });

  await test("idle timeout aborts", async () => {
    const { server, url } = await createMockServer((req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: {\"choices\":[{\"delta\":{\"content\":\"start\"}}]}\n\n");
      setTimeout(() => {
        res.write("data: {\"choices\":[{\"delta\":{\"content\":\"end\"}}]}\n\n");
        res.write("data: [DONE]\n\n");
        res.end();
      }, 1000);
    });
    try {
      const client = new LlmClient({ baseUrl: url, fetch: fetch, timeouts: { idle: 500 } });
      await client.chat([{ role: "user", content: "hi" }]);
      throw new Error("should have thrown");
    } catch (err) {
      if (!(err instanceof LlmTimeoutError)) throw new Error(`wrong error: ${err.constructor.name}`);
      if (err.type !== "idle") throw new Error(`wrong type: ${err.type}`);
    } finally { await closeServer(server); }
  });

  await test("ensureModelLoaded вызывает POST /api/v1/models/load", async () => {
    let called = false;
    const { server, url } = await createMockServer((req, res) => {
      if (req.url === "/api/v1/models/load" && req.method === "POST") {
        called = true;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "loaded" }));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    try {
      const client = new LlmClient({ baseUrl: url, fetch: fetch });
      await client.ensureModelLoaded();
      if (!called) throw new Error("endpoint not called");
    } finally { await closeServer(server); }
  });

  await test("HTTP ошибка выбрасывает LlmStreamError", async () => {
    const { server, url } = await createMockServer((req, res) => {
      res.writeHead(500);
      res.end("internal error");
    });
    try {
      const client = new LlmClient({ baseUrl: url, fetch: fetch });
      await client.chat([{ role: "user", content: "hi" }]);
      throw new Error("should have thrown");
    } catch (err) {
      if (!(err instanceof LlmStreamError)) throw new Error(`wrong error: ${err.constructor.name}`);
    } finally { await closeServer(server); }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})();
