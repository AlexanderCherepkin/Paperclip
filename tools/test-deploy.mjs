import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { verify, getWranglerVersion, WranglerError, WranglerNotFoundError } from "../lib/deploy.mjs";

async function createMockWrangler(dir) {
  const binPath = path.join(dir, "wrangler.cmd");
  await fs.writeFile(binPath, "@echo off\necho Deploying...\nexit /b 0\n");
  return binPath;
}

async function testVerifySuccess() {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "test-deploy-"));
  try {
    const mockBin = await createMockWrangler(tmpDir);
    process.env.WRANGLER_BIN = mockBin;
    process.env.PAPERCLIP_ROOT = tmpDir;
    
    await verify(tmpDir);
    console.log("✓ verify запускает wrangler deploy");
  } finally {
    delete process.env.WRANGLER_BIN;
    delete process.env.PAPERCLIP_ROOT;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

async function testVerifyFailure() {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "test-deploy-"));
  try {
    const binPath = path.join(tmpDir, "wrangler.cmd");
    await fs.writeFile(binPath, "@echo off\necho Error! >&2\nexit /b 1\n");
    process.env.WRANGLER_BIN = binPath;
    process.env.PAPERCLIP_ROOT = tmpDir;
    
    try {
      await verify(tmpDir);
      throw new Error("should have thrown");
    } catch (err) {
      if (!(err instanceof WranglerError)) {
        throw new Error(`wrong error: ${err.message}`);
      }
      console.log("✓ verify выбрасывает ошибку при сбое wrangler");
    }
  } finally {
    delete process.env.WRANGLER_BIN;
    delete process.env.PAPERCLIP_ROOT;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

async function testVerifyNotFound() {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "test-deploy-"));
  try {
    const fakeBin = path.join(tmpDir, "nonexistent.cmd");
    process.env.WRANGLER_BIN = fakeBin;
    process.env.PAPERCLIP_ROOT = tmpDir;
    
    try {
      await verify(tmpDir);
      throw new Error("should have thrown");
    } catch (err) {
      if (!(err instanceof WranglerNotFoundError)) {
        throw new Error(`wrong error: ${err.message}`);
      }
      console.log("✓ verify выбрасывает ошибку при отсутствии wrangler");
    }
  } finally {
    delete process.env.WRANGLER_BIN;
    delete process.env.PAPERCLIP_ROOT;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

async function testVersion() {
  const version = getWranglerVersion();
  if (version !== "4.171.0") {
    throw new Error(`wrong version: ${version}`);
  }
  console.log("✓ getWranglerVersion возвращает 4.171.0");
}

async function runTests() {
  console.log("\n=== deploy tests ===");
  await testVersion();
  await testVerifySuccess();
  await testVerifyFailure();
  await testVerifyNotFound();
  console.log("4 passed, 0 failed\n");
}

runTests().catch((err) => {
  console.error("Test failed:", err);
  process.exit(1);
});