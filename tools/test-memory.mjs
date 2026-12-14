import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {
  readMemory,
  writeMemory,
  appendMemory,
  hasMemoryLock,
  MemoryLockError,
  MemoryNotFoundError,
} from "../lib/memory.mjs";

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

const tmpDir = async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "memory-test-"));
  return dir;
};

const cleanup = async (dir) => {
  await fs.rm(dir, { recursive: true, force: true });
};

(async () => {
  console.log("memory tests\n");

  await test("writeMemory создаёт MEMORY.md", async () => {
    const dir = await tmpDir();
    try {
      await writeMemory("NEX-99", "# Test Memory\nSome content", { workspaceRoot: dir });
      const memoryPath = path.join(dir, "workspace", "MEMORY.md");
      const content = await fs.readFile(memoryPath, "utf8");
      if (!content.includes("# Test Memory")) throw new Error("content mismatch");
    } finally {
      await cleanup(dir);
    }
  });

  await test("readMemory читает файл порциями", async () => {
    const dir = await tmpDir();
    try {
      const longContent = "A".repeat(10000);
      await writeMemory("NEX-99", longContent, { workspaceRoot: dir });

      const memoryPath = path.join(dir, "workspace", "MEMORY.md");
      const stat = await fs.stat(memoryPath);
      if (stat.size !== 10000) throw new Error(`file size mismatch: ${stat.size}`);

      const chunk1 = await readMemory("NEX-99", { workspaceRoot: dir, chunkSize: 4096 });
      if (chunk1.content.length !== 4096) throw new Error(`chunk1 size: ${chunk1.content.length}`);
      if (chunk1.done) throw new Error("chunk1 should not be done");

      const chunk2 = await readMemory("NEX-99", {
        workspaceRoot: dir,
        chunkSize: 4096,
        offset: chunk1.nextOffset,
      });
      if (chunk2.content.length !== 4096) throw new Error(`chunk2 size: ${chunk2.content.length}`);
      if (chunk2.done) throw new Error("chunk2 should not be done");

      const chunk3 = await readMemory("NEX-99", {
        workspaceRoot: dir,
        chunkSize: 4096,
        offset: chunk2.nextOffset,
      });
      if (chunk3.content.length !== 1808) throw new Error(`chunk3 size: ${chunk3.content.length}`);
      if (!chunk3.done) throw new Error("chunk3 should be done");
    } finally {
      await cleanup(dir);
    }
  });

  await test("readMemory выбрасывает MemoryNotFoundError", async () => {
    const dir = await tmpDir();
    try {
      await readMemory("NEX-99", { workspaceRoot: dir });
      throw new Error("should have thrown");
    } catch (err) {
      if (!(err instanceof MemoryNotFoundError)) throw new Error(`wrong error: ${err.constructor.name}`);
    } finally {
      await cleanup(dir);
    }
  });

  await test("appendMemory добавляет в конец файла", async () => {
    const dir = await tmpDir();
    try {
      await writeMemory("NEX-99", "First line\n", { workspaceRoot: dir });
      await appendMemory("NEX-99", "Second line\n", { workspaceRoot: dir });
      const memoryPath = path.join(dir, "workspace", "MEMORY.md");
      const content = await fs.readFile(memoryPath, "utf8");
      if (!content.includes("First line")) throw new Error("missing first line");
      if (!content.includes("Second line")) throw new Error("missing second line");
    } finally {
      await cleanup(dir);
    }
  });

  await test("writeMemory создаёт и освобождает блокировку", async () => {
    const dir = await tmpDir();
    try {
      await writeMemory("NEX-99", "content", { workspaceRoot: dir });
      const locked = await hasMemoryLock("NEX-99", { workspaceRoot: dir });
      if (locked) throw new Error("lock should be released");
    } finally {
      await cleanup(dir);
    }
  });

  await test("hasMemoryLock возвращает false если lock нет", async () => {
    const dir = await tmpDir();
    try {
      const locked = await hasMemoryLock("NEX-99", { workspaceRoot: dir });
      if (locked) throw new Error("should not be locked");
    } finally {
      await cleanup(dir);
    }
  });

  await test("одновременная запись отклоняется (timeout)", async () => {
    const dir = await tmpDir();
    try {
      const sandboxPath = path.join(dir, "workspace");
      await fs.mkdir(sandboxPath, { recursive: true });
      const lockPath = path.join(sandboxPath, ".memory.lock");
      await fs.writeFile(lockPath, JSON.stringify({ issueKey: "NEX-99", pid: 9999 }), "utf8");
      try {
        await writeMemory("NEX-99", "content", { workspaceRoot: dir, sandboxPath, timeoutMs: 500 });
        throw new Error("should have thrown");
      } catch (err) {
        if (!(err instanceof MemoryLockError)) throw new Error(`wrong error: ${err.constructor.name}`);
      }
    } finally {
      await cleanup(dir);
    }
  });

  await test("readMemory возвращает done:true для маленького файла", async () => {
    const dir = await tmpDir();
    try {
      await writeMemory("NEX-99", "Short", { workspaceRoot: dir });
      const chunk = await readMemory("NEX-99", { workspaceRoot: dir, chunkSize: 4096 });
      if (!chunk.done) throw new Error("should be done");
      if (chunk.content !== "Short") throw new Error("content mismatch");
    } finally {
      await cleanup(dir);
    }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})();