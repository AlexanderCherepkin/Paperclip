#!/usr/bin/env node
/**
 * Тесты gpu-lock. Шесть сценариев, cleanup в finally.
 * Запуск: cd C:\PAPERCLIP && node tools\test-gpu-lock.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GpuLock, GpuLockBusyError } from "../lib/gpu-lock.mjs";

// Never use the repo's production .locks/inference.lock from a test.
const LOCK_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-gpu-lock-test-"));
const LOCK_FILE = path.join(LOCK_DIR, "inference.lock");
let passed = 0, failed = 0;

const makeLock = (opts = {}) =>
  new GpuLock({
    lockDir: LOCK_DIR,
    lockFile: path.basename(LOCK_FILE),
    installSignalHandlers: false,
    ...opts
  });

const cleanup = async () => {
  for (const p of [LOCK_FILE, `${LOCK_FILE}.guard`]) {
    try { await fs.promises.unlink(p); } catch {}
  }
};

const test = async (name, fn) => {
  await cleanup();
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.log(`  ✗ ${name}: ${err.message}`);
    failed++;
  }
  await cleanup();
};

(async () => {
  console.log("gpu-lock tests\n");

  await test("acquire создаёт файл с правильным PID", async () => {
    const lock = makeLock({ owner: "test", reason: "t1", port: 3100 });
    await lock.acquire();
    const raw = await fs.promises.readFile(LOCK_FILE, "utf8");
    const data = JSON.parse(raw);
    if (data.pid !== process.pid) throw new Error(`pid mismatch: ${data.pid} !== ${process.pid}`);
    if (data.owner !== "test") throw new Error("owner mismatch");
    if (data.status !== "active") throw new Error("status not active");
    await lock.release();
  });

  await test("второй acquire отказывает с GpuLockBusyError", async () => {
    const lock1 = makeLock({ owner: "first", reason: "t2a", port: 3100 });
    await lock1.acquire();
    const lock2 = makeLock({ owner: "second", reason: "t2b", port: 3101 });
    try {
      await lock2.acquire();
      throw new Error("should have thrown");
    } catch (err) {
      if (!(err instanceof GpuLockBusyError)) throw new Error(`wrong error type: ${err.constructor.name}`);
      if (err.owner.owner !== "first") throw new Error("owner info missing");
    }
    await lock1.release();
  });

  await test("release удаляет файл", async () => {
    const lock = makeLock({ owner: "test", reason: "t3", port: 3100 });
    await lock.acquire();
    await lock.release();
    try {
      await fs.promises.access(LOCK_FILE);
      throw new Error("file still exists");
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
  });

  await test("stale takeover если PID мёртв и lease истёк", async () => {
    // Записываем "мёртвый" lock вручную.
    fs.mkdirSync(path.dirname(LOCK_FILE), { recursive: true });
    const fakeLock = {
      // High unused PID is dead on both Windows and POSIX (PID 1 would be alive on POSIX).
      pid: 2147483646,
      port: 0, cwd: LOCK_DIR, launcherPid: 0,
      acquiredAt: new Date(Date.now() - 60_000).toISOString(),
      leaseExpiresAt: new Date(Date.now() - 30_000).toISOString(),
      owner: "ghost", reason: "dead", renewalCount: 0, status: "active",
    };
    await fs.promises.writeFile(LOCK_FILE, JSON.stringify(fakeLock, null, 2), "utf8");

    const lock = makeLock({ owner: "reviver", reason: "t4", port: 3100 });
    await lock.acquire();
    const raw = await fs.promises.readFile(LOCK_FILE, "utf8");
    const data = JSON.parse(raw);
    if (data.owner !== "reviver") throw new Error("takeover failed");
    if (data.pid === 2147483646) throw new Error("still ghost pid");
    await lock.release();
  });

  await test("renewal продлевает leaseExpiresAt", async () => {
    const lock = makeLock({ owner: "test", reason: "t5", port: 3100 });
    await lock.acquire();
    const raw1 = await fs.promises.readFile(LOCK_FILE, "utf8");
    const data1 = JSON.parse(raw1);
    const lease1 = Date.parse(data1.leaseExpiresAt);

    // Ждём renewal (15с) — но в тесте форсим вручную.
    await lock._renew();
    const raw2 = await fs.promises.readFile(LOCK_FILE, "utf8");
    const data2 = JSON.parse(raw2);
    const lease2 = Date.parse(data2.leaseExpiresAt);

    if (lease2 <= lease1) throw new Error(`lease not extended: ${lease2} <= ${lease1}`);
    if (data2.renewalCount !== 1) throw new Error("renewalCount not incremented");
    await lock.release();
  });

  await test("isHeld() возвращает held:false когда файла нет", async () => {
    const s = GpuLock.isHeld(LOCK_FILE);
    if (s.held !== false) throw new Error("expected held:false");
  });

  await test("повторный acquire после release получает новый lockId и снова работает", async () => {
    const lock = makeLock({ owner: "reuse", reason: "t6", port: 3100 });
    await lock.acquire();
    const firstId = lock.lockId;
    await lock.release();
    await lock.acquire();
    const secondId = lock.lockId;
    if (secondId === firstId) throw new Error("lockId not regenerated");
    const before = JSON.parse(await fs.promises.readFile(LOCK_FILE, "utf8"));
    await lock._renew();
    const after = JSON.parse(await fs.promises.readFile(LOCK_FILE, "utf8"));
    if (after.renewalCount !== 1) throw new Error("renewal did not run after reuse");
    if (Date.parse(after.leaseExpiresAt) <= Date.parse(before.leaseExpiresAt)) throw new Error("lease not extended");
    await lock.release();
    if (fs.existsSync(LOCK_FILE)) throw new Error("release after reuse did not remove lock");
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  await fs.promises.rm(LOCK_DIR, { recursive: true, force: true }).catch(() => {});
  process.exit(failed > 0 ? 1 : 0);
})();
