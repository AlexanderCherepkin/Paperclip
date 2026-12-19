#!/usr/bin/env node
/**
 * Тесты git (безопасные операции).
 * Запуск: cd C:\PAPERCLIP && node tools\test-git.mjs
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { git, getCurrentBranch, isProtectedBranch, push, checkout, add, commit, getStatus, GitError, GitSecurityError } from "../lib/git.mjs";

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
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "git-test-"));
  return dir;
};

const initRepo = async (dir) => {
  await git(dir, ["init"]);
  await git(dir, ["config", "user.email", "test@example.com"]);
  await git(dir, ["config", "user.name", "Test User"]);
  // Создаём initial commit чтобы HEAD существовал.
  await fs.promises.writeFile(path.join(dir, "README.md"), "# Test", "utf8");
  await git(dir, ["add", "README.md"]);
  await git(dir, ["commit", "-m", "initial commit"]);
};

const cleanup = async (dir) => {
  await fs.promises.rm(dir, { recursive: true, force: true });
};

(async () => {
  console.log("git tests\n");

  await test("git инициализирует репозиторий", async () => {
    const dir = await tmpDir();
    try {
      await initRepo(dir);
      const branch = await getCurrentBranch(dir);
      if (!branch) throw new Error("branch is empty");
    } finally { await cleanup(dir); }
  });

  await test("isProtectedBranch определяет защищённые ветки", async () => {
    if (!isProtectedBranch("main")) throw new Error("main should be protected");
    if (!isProtectedBranch("master")) throw new Error("master should be protected");
    if (isProtectedBranch("feature-branch")) throw new Error("feature should not be protected");
  });

  await test("push отклоняет --force на main", async () => {
    const dir = await tmpDir();
    try {
      await initRepo(dir);
      await git(dir, ["checkout", "-b", "main"]);
      try {
        await push(dir, "origin", "main", { force: true });
        throw new Error("should have thrown");
      } catch (err) {
        if (!(err instanceof GitSecurityError)) throw new Error(`wrong error: ${err.constructor.name}`);
      }
    } finally { await cleanup(dir); }
  });

  await test("push отклоняет --force из feature-ветки в main", async () => {
    const dir = await tmpDir();
    try {
      await initRepo(dir);
      await git(dir, ["checkout", "-b", "feature-test"]);
      for (const target of ["main", "master", "develop", "refs/heads/main"]) {
        try {
          await push(dir, "origin", target, { force: true });
          throw new Error(`should have thrown for target ${target}`);
        } catch (err) {
          if (!(err instanceof GitSecurityError)) {
            throw new Error(`wrong error for target ${target}: ${err.constructor.name}`);
          }
        }
      }
    } finally { await cleanup(dir); }
  });

  await test("push разрешает --force на feature-ветке", async () => {
    const dir = await tmpDir();
    try {
      await initRepo(dir);
      await git(dir, ["checkout", "-b", "feature-test"]);
      // Это должно упасть с ошибкой "no remote", но не с GitSecurityError
      try {
        await push(dir, "origin", "feature-test", { force: true });
      } catch (err) {
        if (err instanceof GitSecurityError) throw new Error("should not be security error");
      }
    } finally { await cleanup(dir); }
  });

  await test("push отклоняет option injection и чужую/защищённую ветку", async () => {
    const dir = await tmpDir();
    try {
      await initRepo(dir);
      await git(dir, ["checkout", "-b", "feature-safe"]);
      const badTargets = ["--mirror", "--force", "--delete", "main", "HEAD:main", "../main", "another-branch"];
      for (const target of badTargets) {
        try {
          await push(dir, "origin", target);
          throw new Error(`should have thrown for target ${target}`);
        } catch (err) {
          if (!(err instanceof GitSecurityError)) {
            throw new Error(`wrong error for target ${target}: ${err.constructor.name}`);
          }
        }
      }
      try {
        await push(dir, "--mirror", "feature-safe");
        throw new Error("should have thrown for option-like remote");
      } catch (err) {
        if (!(err instanceof GitSecurityError)) throw new Error(`wrong remote error: ${err.constructor.name}`);
      }
    } finally { await cleanup(dir); }
  });

  await test("add и commit работают", async () => {
    const dir = await tmpDir();
    try {
      await initRepo(dir);
      await fs.promises.writeFile(path.join(dir, "test.txt"), "hello", "utf8");
      await add(dir, ["test.txt"]);
      await commit(dir, "test commit");
      const status = await getStatus(dir);
      if (status.length !== 0) throw new Error("working tree not clean");
    } finally { await cleanup(dir); }
  });

  await test("getStatus возвращает список файлов", async () => {
    const dir = await tmpDir();
    try {
      await initRepo(dir);
      await fs.promises.writeFile(path.join(dir, "file1.txt"), "content", "utf8");
      const status = await getStatus(dir);
      if (status.length !== 1) throw new Error(`expected 1 file, got ${status.length}`);
      if (status[0].file !== "file1.txt") throw new Error(`wrong file: ${status[0].file}`);
    } finally { await cleanup(dir); }
  });

  await test("checkout создаёт новую ветку", async () => {
    const dir = await tmpDir();
    try {
      await initRepo(dir);
      await checkout(dir, "new-branch", { create: true });
      const branch = await getCurrentBranch(dir);
      if (branch !== "new-branch") throw new Error(`wrong branch: ${branch}`);
    } finally { await cleanup(dir); }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})();
