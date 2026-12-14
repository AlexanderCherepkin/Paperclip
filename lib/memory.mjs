import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout } from "node:timers/promises";

export class MemoryLockError extends Error {
  constructor(msg) { super(msg); this.name = "MemoryLockError"; }
}

export class MemoryNotFoundError extends Error {
  constructor(key) { super(`memory not found for key: ${key}`); this.name = "MemoryNotFoundError"; this.key = key; }
}

export async function readMemory(issueKey, opts = {}) {
  const {
    workspaceRoot = process.env.PAPERCLIP_ROOT || "C:\\PAPERCLIP",
    chunkSize = 4096,
    offset = 0,
  } = opts;

  const memoryPath = path.join(workspaceRoot, "workspace", "MEMORY.md");

  let stat;
  try {
    stat = await fs.stat(memoryPath);
  } catch (err) {
    if (err.code === "ENOENT") throw new MemoryNotFoundError(issueKey);
    throw err;
  }

  const size = stat.size;
  if (offset >= size) {
    return { content: "", offset, size, done: true, nextOffset: size };
  }

  const fd = await fs.open(memoryPath, "r");
  try {
    const bytesToRead = Math.min(chunkSize, size - offset);
    const buffer = Buffer.alloc(bytesToRead);
    const { bytesRead } = await fd.read(buffer, 0, bytesToRead, offset);
    const content = buffer.toString("utf8", 0, bytesRead);
    const nextOffset = offset + bytesRead;
    return {
      content,
      offset,
      size,
      done: nextOffset >= size,
      nextOffset,
      bytesRead,
    };
  } finally {
    await fd.close();
  }
}

export async function writeMemory(issueKey, content, opts = {}) {
  const {
    workspaceRoot = process.env.PAPERCLIP_ROOT || "C:\\PAPERCLIP",
    sandboxPath,
    timeoutMs = 5000,
  } = opts;

  const lockPath = sandboxPath
    ? path.join(sandboxPath, ".memory.lock")
    : path.join(workspaceRoot, "workspace", ".memory.lock");
  const memoryPath = path.join(workspaceRoot, "workspace", "MEMORY.md");

  await fs.mkdir(path.dirname(lockPath), { recursive: true });

  let locked = false;
  const startTime = Date.now();
  while (!locked) {
    try {
      const fd = await fs.open(lockPath, "wx");
      await fd.write(JSON.stringify({ issueKey, pid: process.pid, timestamp: Date.now() }));
      await fd.close();
      locked = true;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      if (Date.now() - startTime > timeoutMs) {
        throw new MemoryLockError(`failed to acquire lock for ${issueKey} within ${timeoutMs}ms`);
      }
      await setTimeout(100);
    }
  }

  try {
    await fs.mkdir(path.dirname(memoryPath), { recursive: true });
    const fd = await fs.open(memoryPath, "w");
    try {
      await fd.writeFile(content, "utf8");
      await fd.sync(); // Гарантируем flush на диск
    } finally {
      await fd.close();
    }
  } finally {
    try {
      await fs.unlink(lockPath);
    } catch (err) {
      // Игнорируем ошибки удаления
    }
  }
}

export async function appendMemory(issueKey, content, opts = {}) {
  const {
    workspaceRoot = process.env.PAPERCLIP_ROOT || "C:\\PAPERCLIP",
    sandboxPath,
    timeoutMs = 5000,
  } = opts;

  const lockPath = sandboxPath
    ? path.join(sandboxPath, ".memory.lock")
    : path.join(workspaceRoot, "workspace", ".memory.lock");
  const memoryPath = path.join(workspaceRoot, "workspace", "MEMORY.md");

  await fs.mkdir(path.dirname(lockPath), { recursive: true });

  let locked = false;
  const startTime = Date.now();
  while (!locked) {
    try {
      const fd = await fs.open(lockPath, "wx");
      await fd.write(JSON.stringify({ issueKey, pid: process.pid, timestamp: Date.now() }));
      await fd.close();
      locked = true;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      if (Date.now() - startTime > timeoutMs) {
        throw new MemoryLockError(`failed to acquire lock for ${issueKey} within ${timeoutMs}ms`);
      }
      await setTimeout(100);
    }
  }

  try {
    await fs.mkdir(path.dirname(memoryPath), { recursive: true });
    const fd = await fs.open(memoryPath, "a");
    try {
      await fd.writeFile(content, "utf8");
      await fd.sync();
    } finally {
      await fd.close();
    }
  } finally {
    try {
      await fs.unlink(lockPath);
    } catch (err) {
      // Игнорируем ошибки удаления
    }
  }
}

export async function hasMemoryLock(issueKey, opts = {}) {
  const {
    workspaceRoot = process.env.PAPERCLIP_ROOT || "C:\\PAPERCLIP",
    sandboxPath,
  } = opts;

  const lockPath = sandboxPath
    ? path.join(sandboxPath, ".memory.lock")
    : path.join(workspaceRoot, "workspace", ".memory.lock");

  try {
    await fs.access(lockPath);
    return true;
  } catch (err) {
    if (err.code === "ENOENT") return false;
    throw err;
  }
}