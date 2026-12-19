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

function isWithin(child, parent) {
  const rel = path.relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * Resolve symlinks/junctions on the deepest existing ancestor and append the
 * still-missing suffix. Calling realpath() only on the target or its immediate
 * parent is unsafe: if the parent does not exist yet but an ancestor is a
 * junction to outside the sandbox, realpath() throws and the lexical fallback
 * lets mkdir()/writeFile() traverse the junction.
 */
export async function resolveCanonicalPath(targetPath) {
  let current = path.resolve(String(targetPath));
  const missing = [];
  while (true) {
    try {
      const real = await fs.promises.realpath(current);
      return missing.length > 0 ? path.join(real, ...missing.reverse()) : real;
    } catch (err) {
      if (err.code !== "ENOENT" && err.code !== "ENOTDIR") throw err;
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(String(targetPath));
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

export async function safeWrite(baseDir, relPath, content, opts = {}) {
  const { mode = 0o644, encoding = "utf8" } = opts;
  const rawRelPath = String(relPath ?? "");

  // Reject traversal components explicitly instead of merely normalizing them
  // away: callers/tests rely on the precise PATH_TRAVERSAL error, and an
  // out-of-sandbox path should not be silently reinterpreted as a valid one.
  if (rawRelPath.split(/[\\/]/).some((part) => part === "..")) {
    throw new SafeWriteError("PATH_TRAVERSAL", `path traversal forbidden: ${rawRelPath}`);
  }

  // 1. Построение абсолютного пути (поддержка как относительных, так и абсолютных)
  const absPath = path.isAbsolute(rawRelPath)
    ? path.resolve(rawRelPath)
    : path.resolve(baseDir, rawRelPath);

  // 2. Canonicalize the deepest existing ancestors of BOTH paths. This catches
  // a junction/symlink ancestor even when the immediate parent does not exist
  // yet, and also rejects a final component that is a symlink to outside.
  const realBase = await resolveCanonicalPath(baseDir);
  const canonicalTarget = await resolveCanonicalPath(absPath);
  if (!isWithin(canonicalTarget, realBase)) {
    throw new SafeWriteError("OUT_OF_SANDBOX", `path escapes sandbox: ${canonicalTarget} not under ${realBase}`);
  }

  // 3. Проверка ADS в компонентах пути (не в букве диска)
  const parts = path.relative(realBase, canonicalTarget)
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

  // Re-check after mkdir to narrow a concurrent junction-swap window. The
  // canonical target must still be inside the canonical base before writing.
  const realBaseAfter = await resolveCanonicalPath(baseDir);
  const targetAfter = await resolveCanonicalPath(absPath);
  if (!isWithin(targetAfter, realBaseAfter)) {
    throw new SafeWriteError("OUT_OF_SANDBOX", `path escapes sandbox after mkdir: ${targetAfter}`);
  }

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
