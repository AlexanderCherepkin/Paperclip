#!/usr/bin/env node
/**
 * files — Windows-hardened safeWrite для песочницы.
 *
 * Правила:
 * - realpath: итоговый путь должен начинаться с baseDir
 * - ADS-check: запрет `:` в relPath (Alternate Data Streams)
 * - no path-traversal: запрет `..` в компонентах
 * - Атомарность: запись во временный файл + rename
 * - Cleanup в finally
 *
 * Запуск тестов: cd C:\PAPERCLIP && node tools\test-files.mjs
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export class SafeWriteError extends Error {
  constructor(code, msg) { super(msg); this.name = "SafeWriteError"; this.code = code; }
}

export async function safeWrite(baseDir, relPath, content, opts = {}) {
  const { mode = 0o644, encoding = "utf8" } = opts;

  // 1. Проверка relPath на ADS и path-traversal.
  if (relPath.includes(":")) {
    throw new SafeWriteError("ADS_FORBIDDEN", `relPath contains ":" (ADS forbidden): ${relPath}`);
  }
  const parts = relPath.split(/[\\/]/);
  if (parts.some((p) => p === ".." || p === ".")) {
    throw new SafeWriteError("PATH_TRAVERSAL", `relPath contains ".." or ".": ${relPath}`);
  }

  // 2. Построение абсолютного пути и проверка realpath.
  const absPath = path.resolve(baseDir, relPath);
  const realBase = await fs.promises.realpath(baseDir).catch(() => baseDir);
  const realAbs = await fs.promises.realpath(absPath).catch(() => absPath);
  if (!realAbs.startsWith(realBase + path.sep) && realAbs !== realBase) {
    throw new SafeWriteError("OUT_OF_SANDBOX", `path escapes sandbox: ${realAbs} not under ${realBase}`);
  }

  // 3. Создание директорий.
  await fs.promises.mkdir(path.dirname(absPath), { recursive: true });

  // 4. Атомарная запись: временный файл + rename.
  const tmpPath = absPath + `.tmp.${crypto.randomUUID()}`;
  try {
    await fs.promises.writeFile(tmpPath, content, { encoding, mode });
    await fs.promises.rename(tmpPath, absPath);
  } catch (err) {
    await fs.promises.unlink(tmpPath).catch(() => {});
    throw err;
  }

  return { path: absPath, bytes: Buffer.byteLength(content, encoding) };
}

export async function safeRead(baseDir, relPath) {
  if (relPath.includes(":")) {
    throw new SafeWriteError("ADS_FORBIDDEN", `relPath contains ":" (ADS forbidden): ${relPath}`);
  }
  const parts = relPath.split(/[\\/]/);
  if (parts.some((p) => p === ".." || p === ".")) {
    throw new SafeWriteError("PATH_TRAVERSAL", `relPath contains ".." or ".": ${relPath}`);
  }
  const absPath = path.resolve(baseDir, relPath);
  const realBase = await fs.promises.realpath(baseDir).catch(() => baseDir);
  const realAbs = await fs.promises.realpath(absPath).catch(() => absPath);
  if (!realAbs.startsWith(realBase + path.sep) && realAbs !== realBase) {
    throw new SafeWriteError("OUT_OF_SANDBOX", `path escapes sandbox: ${realAbs} not under ${realBase}`);
  }
  return fs.promises.readFile(absPath, "utf8");
}

export async function safeExists(baseDir, relPath) {
  if (relPath.includes(":")) return false;
  const parts = relPath.split(/[\\/]/);
  if (parts.some((p) => p === ".." || p === ".")) return false;
  const absPath = path.resolve(baseDir, relPath);
  const realBase = await fs.promises.realpath(baseDir).catch(() => baseDir);
  const realAbs = await fs.promises.realpath(absPath).catch(() => null);
  if (!realAbs) return false;
  if (!realAbs.startsWith(realBase + path.sep) && realAbs !== realBase) return false;
  return true;
}