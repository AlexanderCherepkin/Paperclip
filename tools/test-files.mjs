#!/usr/bin/env node
/**
 * Тесты files (Windows-hardened safeWrite).
 * Запуск: cd C:\PAPERCLIP && node tools\test-files.mjs
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { safeWrite, safeRead, safeExists, SafeWriteError } from "../lib/files.mjs";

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
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "files-test-"));
  return dir;
};

const cleanup = async (dir) => {
  await fs.promises.rm(dir, { recursive: true, force: true });
};

(async () => {
  console.log("files tests\n");

  await test("safeWrite создаёт файл в песочнице", async () => {
    const dir = await tmpDir();
    try {
      const result = await safeWrite(dir, "test.txt", "hello world");
      if (!result.path.endsWith("test.txt")) throw new Error("path mismatch");
      if (result.bytes !== 11) throw new Error("bytes mismatch");
      const content = await fs.promises.readFile(result.path, "utf8");
      if (content !== "hello world") throw new Error("content mismatch");
    } finally { await cleanup(dir); }
  });

  await test("safeWrite отклоняет path-traversal (..)", async () => {
    const dir = await tmpDir();
    try {
      await safeWrite(dir, "../escape.txt", "should fail");
      throw new Error("should have thrown");
    } catch (err) {
      if (!(err instanceof SafeWriteError)) throw new Error(`wrong error: ${err.constructor.name}`);
      if (err.code !== "PATH_TRAVERSAL") throw new Error(`wrong code: ${err.code}`);
    } finally { await cleanup(dir); }
  });

  await test("safeWrite отклоняет ADS (двоеточие в relPath)", async () => {
    const dir = await tmpDir();
    try {
      await safeWrite(dir, "file.txt:hidden", "should fail");
      throw new Error("should have thrown");
    } catch (err) {
      if (!(err instanceof SafeWriteError)) throw new Error(`wrong error: ${err.constructor.name}`);
      if (err.code !== "ADS_FORBIDDEN") throw new Error(`wrong code: ${err.code}`);
    } finally { await cleanup(dir); }
  });

  await test("safeWrite отклоняет выход за пределы baseDir", async () => {
    const dir = await tmpDir();
    const subdir = path.join(dir, "sub");
    await fs.promises.mkdir(subdir);
    try {
      await safeWrite(subdir, "../../escape.txt", "should fail");
      throw new Error("should have thrown");
    } catch (err) {
      if (!(err instanceof SafeWriteError)) throw new Error(`wrong error: ${err.constructor.name}`);
      if (err.code !== "PATH_TRAVERSAL" && err.code !== "OUT_OF_SANDBOX") throw new Error(`wrong code: ${err.code}`);
    } finally { await cleanup(dir); }
  });

  await test("safeWrite создаёт вложенные директории", async () => {
    const dir = await tmpDir();
    try {
      const result = await safeWrite(dir, "a/b/c/test.txt", "nested");
      const content = await fs.promises.readFile(result.path, "utf8");
      if (content !== "nested") throw new Error("content mismatch");
    } finally { await cleanup(dir); }
  });

  await test("safeRead читает файл из песочницы", async () => {
    const dir = await tmpDir();
    try {
      await safeWrite(dir, "read-test.txt", "read me");
      const content = await safeRead(dir, "read-test.txt");
      if (content !== "read me") throw new Error("content mismatch");
    } finally { await cleanup(dir); }
  });

  await test("safeExists возвращает true для существующего файла", async () => {
    const dir = await tmpDir();
    try {
      await safeWrite(dir, "exists.txt", "data");
      const exists = await safeExists(dir, "exists.txt");
      if (!exists) throw new Error("should exist");
      const notExists = await safeExists(dir, "no-file.txt");
      if (notExists) throw new Error("should not exist");
    } finally { await cleanup(dir); }
  });

  await test("Unicode в именах файлов", async () => {
    const dir = await tmpDir();
    try {
      await safeWrite(dir, "тест-файл.txt", "кириллица");
      const content = await safeRead(dir, "тест-файл.txt");
      if (content !== "кириллица") throw new Error("content mismatch");
    } finally { await cleanup(dir); }
  });

  await test("safeWrite не обходит песочницу через junction/симлинк", async () => {
    const root = await tmpDir();
    const base = path.join(root, "base");
    const outside = path.join(root, "outside");
    const jlink = path.join(base, "jlink");
    const fileLink = path.join(base, "link.txt");
    const outsideTarget = path.join(outside, "target.txt");
    try {
      await fs.promises.mkdir(base, { recursive: true });
      await fs.promises.mkdir(outside, { recursive: true });
      await fs.promises.symlink(outside, jlink, process.platform === "win32" ? "junction" : "dir");
      let blocked = false;
      try {
        await safeWrite(base, "jlink/newsub/escape.txt", "escaped");
      } catch (err) {
        blocked = err instanceof SafeWriteError && err.code === "OUT_OF_SANDBOX";
      }
      if (!blocked) throw new Error("junction + missing child dir was not rejected");
      if (await safeExists(outside, "newsub/escape.txt")) throw new Error("file written outside via junction");

      await fs.promises.writeFile(outsideTarget, "ORIGINAL", "utf8");
      await fs.promises.symlink(outsideTarget, fileLink, "file");
      let leafBlocked = false;
      try {
        await safeWrite(base, "link.txt", "ATTACK");
      } catch (err) {
        leafBlocked = err instanceof SafeWriteError && err.code === "OUT_OF_SANDBOX";
      }
      if (!leafBlocked) throw new Error("symlinked leaf file was not rejected");
      const targetContent = await fs.promises.readFile(outsideTarget, "utf8");
      if (targetContent !== "ORIGINAL") throw new Error("wrote through symlink");
    } finally {
      await fs.promises.unlink(jlink).catch(() => {});
      await fs.promises.unlink(fileLink).catch(() => {});
      await cleanup(root);
    }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})();
