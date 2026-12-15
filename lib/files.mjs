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

  // 1. Построение абсолютного пути (поддержка как относительных, так и абсолютных)
  const absPath = path.isAbsolute(relPath) 
    ? path.resolve(relPath) 
    : path.resolve(baseDir, relPath);

  // 2. Проверка realpath: итоговый путь должен быть внутри baseDir
  const realBase = await fs.promises.realpath(baseDir).catch(() => baseDir);
  const realAbs = await fs.promises.realpath(path.dirname(absPath))
    .catch(() => path.dirname(absPath));
  
  if (!realAbs.startsWith(realBase + path.sep) && realAbs !== realBase) {
    throw new SafeWriteError("OUT_OF_SANDBOX", `path escapes sandbox: ${realAbs} not under ${realBase}`);
  }

  // 3. Проверка ADS в компонентах пути (не в букве диска)
  const parts = path.relative(realBase, realAbs + path.sep + path.basename(absPath))
    .split(/[\\/]/)
    .filter(Boolean);
  
  for (const part of parts) {
    if (part.includes(":")) {
      throw new SafeWriteError("ADS_FORBIDDEN", `ADS forbidden in path component: ${part}`);
    }
    if (part === ".." || part === ".") {
      throw new SafeWriteError("PATH_TRAVERSAL", `path traversal forbidden: ${part}`);
    }
  }

  // 4. Создание директорий
  await fs.promises.mkdir(path.dirname(absPath), { recursive: true });

  // 5. Атомарная запись: временный файл + rename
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