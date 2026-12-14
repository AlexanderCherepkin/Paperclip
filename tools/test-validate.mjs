#!/usr/bin/env node
/**
 * Тесты validate (валидация кода).
 * Запуск: cd C:\PAPERCLIP && node tools\test-validate.mjs
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { validateJs, validateCss, validateJson, validateHtml, validate, validateWithRetry, ValidationError } from "../lib/validate.mjs";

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
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "validate-test-"));
  return dir;
};

const cleanup = async (dir) => {
  await fs.promises.rm(dir, { recursive: true, force: true });
};

(async () => {
  console.log("validate tests\n");

  await test("validateJs принимает валидный JS", async () => {
    const dir = await tmpDir();
    try {
      const file = path.join(dir, "valid.js");
      await fs.promises.writeFile(file, "const x = 1;\nconsole.log(x);", "utf8");
      const result = await validateJs(file);
      if (!result.valid) throw new Error("should be valid");
    } finally { await cleanup(dir); }
  });

  await test("validateJs отклоняет невалидный JS", async () => {
    const dir = await tmpDir();
    try {
      const file = path.join(dir, "invalid.js");
      await fs.promises.writeFile(file, "const x = ;", "utf8");
      await validateJs(file);
      throw new Error("should have thrown");
    } catch (err) {
      if (!(err instanceof ValidationError)) throw new Error(`wrong error: ${err.constructor.name}`);
    } finally { await cleanup(dir); }
  });

  await test("validateCss принимает валидный CSS", async () => {
    const dir = await tmpDir();
    try {
      const file = path.join(dir, "valid.css");
      await fs.promises.writeFile(file, "body { color: red; }", "utf8");
      const result = await validateCss(file);
      if (!result.valid) throw new Error("should be valid");
    } finally { await cleanup(dir); }
  });

  await test("validateCss отклоняет непарные скобки", async () => {
    const dir = await tmpDir();
    try {
      const file = path.join(dir, "invalid.css");
      await fs.promises.writeFile(file, "body { color: red; ", "utf8");
      await validateCss(file);
      throw new Error("should have thrown");
    } catch (err) {
      if (!(err instanceof ValidationError)) throw new Error(`wrong error: ${err.constructor.name}`);
      if (!err.message.includes("unmatched")) throw new Error(`wrong message: ${err.message}`);
    } finally { await cleanup(dir); }
  });

  await test("validateCss отклоняет пустой файл", async () => {
    const dir = await tmpDir();
    try {
      const file = path.join(dir, "empty.css");
      await fs.promises.writeFile(file, "", "utf8");
      await validateCss(file);
      throw new Error("should have thrown");
    } catch (err) {
      if (!(err instanceof ValidationError)) throw new Error(`wrong error: ${err.constructor.name}`);
      if (!err.message.includes("empty")) throw new Error(`wrong message: ${err.message}`);
    } finally { await cleanup(dir); }
  });

  await test("validateJson принимает валидный JSON", async () => {
    const dir = await tmpDir();
    try {
      const file = path.join(dir, "valid.json");
      await fs.promises.writeFile(file, '{"key": "value"}', "utf8");
      const result = await validateJson(file);
      if (!result.valid) throw new Error("should be valid");
    } finally { await cleanup(dir); }
  });

  await test("validateJson отклоняет невалидный JSON", async () => {
    const dir = await tmpDir();
    try {
      const file = path.join(dir, "invalid.json");
      await fs.promises.writeFile(file, '{"key": }', "utf8");
      await validateJson(file);
      throw new Error("should have thrown");
    } catch (err) {
      if (!(err instanceof ValidationError)) throw new Error(`wrong error: ${err.constructor.name}`);
    } finally { await cleanup(dir); }
  });

  await test("validateHtml принимает валидный HTML", async () => {
    const dir = await tmpDir();
    try {
      const file = path.join(dir, "valid.html");
      await fs.promises.writeFile(file, "<html><body>test</body></html>", "utf8");
      const result = await validateHtml(file);
      if (!result.valid) throw new Error("should be valid");
    } finally { await cleanup(dir); }
  });

  await test("validate dispatch по расширению", async () => {
    const dir = await tmpDir();
    try {
      const jsFile = path.join(dir, "test.js");
      await fs.promises.writeFile(jsFile, "const x = 1;", "utf8");
      const result = await validate(jsFile);
      if (!result.valid) throw new Error("should be valid");
    } finally { await cleanup(dir); }
  });

  await test("validateWithRetry вызывает fixer при ошибке", async () => {
    const dir = await tmpDir();
    try {
      const file = path.join(dir, "retry.js");
      await fs.promises.writeFile(file, "const x = ;", "utf8");
      let fixerCalled = 0;
      const fixer = async (fp, err, attempt) => {
        fixerCalled++;
        if (attempt === 1) {
          await fs.promises.writeFile(fp, "const x = 1;", "utf8");
        }
      };
      const result = await validateWithRetry(file, fixer, 2);
      if (!result.valid) throw new Error("should be valid after fix");
      if (fixerCalled !== 1) throw new Error(`fixer called ${fixerCalled} times, expected 1`);
    } finally { await cleanup(dir); }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})();