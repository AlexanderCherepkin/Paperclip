#!/usr/bin/env node
/**
 * gpu-lock — кросс-процессная блокировка инференса (Nexus Works, инвариант 8).
 *
 * Одна GPU — одна генерация. Lock-файл: C:\PAPERCLIP\.locks\inference.lock
 * Формат: JSON { pid, port, cwd, launcherPid, acquiredAt, leaseExpiresAt,
 *                owner, reason, renewalCount, status }
 *
 * Правила:
 * - acquire(): атомарный захват через fs.open 'wx' (fail-if-exists).
 * - Если файл есть: stale-проверка (lease expired AND PID мёртв) → takeover;
 *   иначе отказ с ошибкой "GPU busy".
 * - renew(): продлевает lease каждые 15с (TTL 30с).
 * - release(): clearInterval + unlink. Если unlink не удался — лог + аварийный режим
 *   (не падать, но пометить файл status=released-failed).
 * - SIGINT/SIGTERM handler вызывает release().
 * - Владение по связке PID+порт+cwd, никогда по имени образа.
 *
 * Запуск тестов: cd C:\PAPERCLIP && node tools\test-gpu-lock.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const ROOT = process.env.PAPERCLIP_ROOT || "C:\\PAPERCLIP";
const LOCK_DIR = path.join(ROOT, ".locks");
const LOCK_FILE = path.join(LOCK_DIR, "inference.lock");
const LEASE_MS = 30_000;
const RENEW_EVERY_MS = 15_000;

export class GpuLockBusyError extends Error {
  constructor(msg, owner) { super(msg); this.name = "GpuLockBusyError"; this.owner = owner; }
}
export class GpuLockStaleTakeoverError extends Error {
  constructor(msg) { super(msg); this.name = "GpuLockStaleTakeoverError"; }
}

function nowIso() { return new Date().toISOString(); }
function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
function isStale(lock) {
  if (!lock || !lock.leaseExpiresAt) return true;
  const expired = Date.parse(lock.leaseExpiresAt) < Date.now();
  if (!expired) return false;
  // lease истёк — проверяем PID
  return !isAlive(lock.pid);
}

export class GpuLock {
  constructor(opts = {}) {
    this.owner = opts.owner || "unknown";
    this.reason = opts.reason || "";
    this.port = opts.port || 0;
    this.cwd = opts.cwd || process.cwd();
    this.launcherPid = opts.launcherPid || process.ppid;
    this._handle = null;
    this._renewTimer = null;
    this._released = false;
    this._emergency = false;
  }

  async acquire({ forceStaleTakeover = false, _retries = 0 } = {}) {
    if (this._handle) throw new Error("already acquired");
    fs.mkdirSync(LOCK_DIR, { recursive: true });

    const payload = {
      pid: process.pid,
      port: this.port,
      cwd: this.cwd,
      launcherPid: this.launcherPid,
      acquiredAt: nowIso(),
      leaseExpiresAt: new Date(Date.now() + LEASE_MS).toISOString(),
      owner: this.owner,
      reason: this.reason,
      renewalCount: 0,
      status: "active",
    };

    // Попытка атомарного создания.
    try {
      this._handle = await fs.promises.open(LOCK_FILE, "wx");
      try {
        await this._handle.writeFile(JSON.stringify(payload, null, 2), "utf8");
      } finally {
        await this._handle.close().catch(() => {});
        this._handle = null;
      }
    } catch (err) {
      if (err.code !== "EEXIST") throw err;

      // Файл есть — читаем и проверяем stale (с защитой от гонки 0-байтного окна на Windows).
      let existing;
      try {
        const raw = await fs.promises.readFile(LOCK_FILE, "utf8");
        if (!raw || !raw.trim()) {
          throw new SyntaxError("Empty lock file during concurrent write");
        }
        existing = JSON.parse(raw);
      } catch (readErr) {
        if (readErr.code === "ENOENT") {
          return this.acquire({ forceStaleTakeover, _retries });
        }
        if (
          readErr instanceof SyntaxError ||
          readErr.code === "EBUSY" ||
          readErr.code === "EPERM"
        ) {
          if (_retries < 8) {
            await delay(20 + Math.floor(Math.random() * 20));
            return this.acquire({ forceStaleTakeover, _retries: _retries + 1 });
          }
          throw new GpuLockBusyError(
            "GPU busy: lock file is currently being initialized by another process",
            null
          );
        }
        throw readErr;
      }

      const stale = isStale(existing);

      if (!stale && !forceStaleTakeover) {
        throw new GpuLockBusyError(
          `GPU busy: pid=${existing.pid} owner=${existing.owner} reason=${existing.reason} leaseUntil=${existing.leaseExpiresAt}`,
          existing
        );
      }

      if (stale) {
        // PID мёртв — безопасный takeover.
        await fs.promises.unlink(LOCK_FILE).catch((e) => {
          if (e.code !== "ENOENT") throw e;
        });
        return this.acquire({ forceStaleTakeover: false }); // рекурсия на чистом slate
      }

      // lease истёк, но PID жив — это аномалия. Принудительный takeover только по флагу.
      if (forceStaleTakeover) {
        await fs.promises.unlink(LOCK_FILE).catch((e) => {
          if (e.code !== "ENOENT") throw e;
        });
        return this.acquire({ forceStaleTakeover: false });
      }
      throw new GpuLockStaleTakeoverError(
        `lease expired but PID ${existing.pid} alive — manual intervention required`
      );
    }

    // Запуск renewal.
    this._startRenewal();
    this._installSignalHandlers();
    return { owner: this.owner, pid: process.pid, leaseExpiresAt: payload.leaseExpiresAt };
  }

  _startRenewal() {
    this._renewTimer = setInterval(() => this._renew().catch((e) => {
      console.error(`[gpu-lock] renewal failed: ${e.message}`);
    }), RENEW_EVERY_MS);
    // unref чтобы таймер не держал процесс живым после release
    if (this._renewTimer.unref) this._renewTimer.unref();
  }

  async _renew() {
    if (this._released) return;
    try {
      const raw = await fs.promises.readFile(LOCK_FILE, "utf8");
      const lock = JSON.parse(raw);
      if (lock.pid !== process.pid) {
        // Кто-то перехватил — останавливаем renewal.
        this._stopRenewal();
        return;
      }
      lock.leaseExpiresAt = new Date(Date.now() + LEASE_MS).toISOString();
      lock.renewalCount = (lock.renewalCount || 0) + 1;
      await fs.promises.writeFile(LOCK_FILE, JSON.stringify(lock, null, 2), "utf8");
    } catch (err) {
      // Файл исчез — возможно, кто-то сделал takeover.
      if (err.code === "ENOENT") this._stopRenewal();
      else throw err;
    }
  }

  async release() {
    if (this._released) return;
    this._released = true;
    this._stopRenewal();
    this._removeSignalHandlers();

    try {
      const raw = await fs.promises.readFile(LOCK_FILE, "utf8");
      const lock = JSON.parse(raw);
      if (lock.pid === process.pid) {
        lock.status = "released";
        lock.releasedAt = nowIso();
        await fs.promises.writeFile(LOCK_FILE, JSON.stringify(lock, null, 2), "utf8");
      }
      await fs.promises.unlink(LOCK_FILE);
    } catch (err) {
      if (err.code === "ENOENT") return; // уже удалён — ок
      this._emergency = true;
      console.error(`[gpu-lock] release failed (EMERGENCY): ${err.message}`);
      // Помечаем файл как failed-release, если он ещё есть.
      try {
        const raw = await fs.promises.readFile(LOCK_FILE, "utf8");
        const lock = JSON.parse(raw);
        lock.status = "released-failed";
        lock.releaseError = err.message;
        lock.releaseFailedAt = nowIso();
        await fs.promises.writeFile(LOCK_FILE, JSON.stringify(lock, null, 2), "utf8");
      } catch { /* ignore */ }
    }
  }

  _stopRenewal() {
    if (this._renewTimer) { clearInterval(this._renewTimer); this._renewTimer = null; }
  }

  _installSignalHandlers() {
    this._onSigint = () => { this.release().finally(() => process.exit(130)); };
    this._onSigterm = () => { this.release().finally(() => process.exit(143)); };
    process.on("SIGINT", this._onSigint);
    process.on("SIGTERM", this._onSigterm);
  }
  _removeSignalHandlers() {
    if (this._onSigint) process.removeListener("SIGINT", this._onSigint);
    if (this._onSigterm) process.removeListener("SIGTERM", this._onSigterm);
  }

  isEmergency() { return this._emergency; }

  static async read() {
    try {
      const raw = await fs.promises.readFile(LOCK_FILE, "utf8");
      return JSON.parse(raw);
    } catch (err) {
      if (err.code === "ENOENT") return null;
      throw err;
    }
  }

  static async isHeld() {
    const lock = await GpuLock.read();
    if (!lock) return { held: false };
    const stale = isStale(lock);
    return { held: !stale, lock, stale };
  }
}

// CLI: node lib/gpu-lock.mjs status|acquire|release
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename || process.argv[1])) {
  const cmd = process.argv[2];
  (async () => {
    if (cmd === "status") {
      const s = await GpuLock.isHeld();
      console.log(JSON.stringify(s, null, 2));
    } else if (cmd === "acquire") {
      const lock = new GpuLock({ owner: "cli", reason: "manual test", port: 0 });
      await lock.acquire();
      console.log("acquired. press Ctrl+C to release.");
      await new Promise(() => {}); // hang
    } else if (cmd === "release") {
      const raw = await fs.promises.readFile(LOCK_FILE, "utf8");
      const lock = JSON.parse(raw);
      if (lock.pid !== process.pid) { console.error("not owner"); process.exit(1); }
      await fs.promises.unlink(LOCK_FILE);
      console.log("released");
    } else {
      console.error("usage: gpu-lock.mjs status|acquire|release");
      process.exit(1);
    }
  })().catch((e) => { console.error(e.message); process.exit(1); });
}