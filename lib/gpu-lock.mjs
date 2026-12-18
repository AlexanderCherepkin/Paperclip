#!/usr/bin/env node
/**
 * gpu-lock — кросс-процессная блокировка инференса (Nexus Works, инвариант 8).
 *
 * Одна GPU — одна генерация. Lock-файл: <LOCK_DIR>/<LOCK_FILE>.
 * G12.0: LOCK_DIR и LOCK_FILE приходят из config.mjs; при NEXUS_WORKER_ID=<id>
 * файл называется inference.<id>.lock — разные воркеры не конфликтуют.
 *
 * Формат: JSON { pid, port, cwd, launcherPid, acquiredAt, leaseExpiresAt,
 *                owner, reason, renewalCount, status }
 *
 * Запуск тестов: cd C:\PAPERCLIP && node tools\test-gpu-lock.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  LOCK_DIR as CFG_LOCK_DIR,
  LOCK_FILE as CFG_LOCK_FILE,
  LOCK_LEASE_MS,
  LOCK_RENEWAL_MS,
} from "./config.mjs";

const LEASE_MS = LOCK_LEASE_MS;
const RENEW_EVERY_MS = LOCK_RENEWAL_MS;

function defaultLockPath() {
  return path.join(CFG_LOCK_DIR, CFG_LOCK_FILE);
}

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
  return !isAlive(lock.pid);
}

export class GpuLock {
  constructor(opts = {}) {
    this.owner = opts.owner || "unknown";
    this.reason = opts.reason || "";
    this.port = opts.port || 0;
    this.cwd = opts.cwd || process.cwd();
    this.launcherPid = opts.launcherPid || process.ppid;

    // G12.0: per-instance lock path. Defaults come from config.mjs,
    // so NEXUS_WORKER_ID / LOCK_DIR / PAPERCLIP_ROOT flow through here.
    this.lockDir = opts.lockDir ? path.resolve(opts.lockDir) : CFG_LOCK_DIR;
    this.lockFile = opts.lockFile || CFG_LOCK_FILE;
    this.lockPath = path.join(this.lockDir, this.lockFile);

    // Tests may want to skip SIGINT/SIGTERM handlers to avoid listener leaks.
    this._installSignals = opts.installSignalHandlers !== false;

    this._handle = null;
    this._renewTimer = null;
    this._released = false;
    this._emergency = false;
  }

  async acquire({ forceStaleTakeover = false, _retries = 0 } = {}) {
    if (_retries === 0) {
      try {
        const { emitLockEvent } = await import('./metrics.mjs');
        emitLockEvent('acquire', this.reason);
      } catch {}
    }

    if (this._handle) throw new Error("already acquired");
    fs.mkdirSync(this.lockDir, { recursive: true });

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

    try {
      this._handle = await fs.promises.open(this.lockPath, "wx");
      try {
        await this._handle.writeFile(JSON.stringify(payload, null, 2), "utf8");
      } finally {
        await this._handle.close().catch(() => {});
        this._handle = null;
      }
    } catch (err) {
      if (err.code !== "EEXIST") throw err;

      let existing;
      try {
        const raw = await fs.promises.readFile(this.lockPath, "utf8");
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
        await fs.promises.unlink(this.lockPath).catch((e) => {
          if (e.code !== "ENOENT") throw e;
        });
        return this.acquire({ forceStaleTakeover: false });
      }

      if (forceStaleTakeover) {
        await fs.promises.unlink(this.lockPath).catch((e) => {
          if (e.code !== "ENOENT") throw e;
        });
        return this.acquire({ forceStaleTakeover: false });
      }
      throw new GpuLockStaleTakeoverError(
        `lease expired but PID ${existing.pid} alive — manual intervention required`
      );
    }

    this._startRenewal();
    if (this._installSignals) this._installSignalHandlers();
    return { owner: this.owner, pid: process.pid, leaseExpiresAt: payload.leaseExpiresAt };
  }

  _startRenewal() {
    this._renewTimer = setInterval(() => this._renew().catch((e) => {
      console.error(`[gpu-lock] renewal failed: ${e.message}`);
    }), RENEW_EVERY_MS);
    if (this._renewTimer.unref) this._renewTimer.unref();
  }

  async _renew() {
    if (this._released) return;
    try {
      const raw = await fs.promises.readFile(this.lockPath, "utf8");
      const lock = JSON.parse(raw);
      if (lock.pid !== process.pid) {
        this._stopRenewal();
        return;
      }
      lock.leaseExpiresAt = new Date(Date.now() + LEASE_MS).toISOString();
      lock.renewalCount = (lock.renewalCount || 0) + 1;
      await fs.promises.writeFile(this.lockPath, JSON.stringify(lock, null, 2), "utf8");
    } catch (err) {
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
      const raw = await fs.promises.readFile(this.lockPath, "utf8");
      const lock = JSON.parse(raw);
      if (lock.pid === process.pid) {
        lock.status = "released";
        lock.releasedAt = nowIso();
        await fs.promises.writeFile(this.lockPath, JSON.stringify(lock, null, 2), "utf8");
      }
      await fs.promises.unlink(this.lockPath);
    } catch (err) {
      if (err.code !== "ENOENT") {
        this._emergency = true;
        console.error(`[gpu-lock] release failed (EMERGENCY): ${err.message}`);
        try {
          const raw = await fs.promises.readFile(this.lockPath, "utf8");
          const lock = JSON.parse(raw);
          lock.status = "released-failed";
          lock.releaseError = err.message;
          lock.releaseFailedAt = nowIso();
          await fs.promises.writeFile(this.lockPath, JSON.stringify(lock, null, 2), "utf8");
        } catch { /* ignore */ }
      }
    }

    try {
      const { emitLockEvent } = await import('./metrics.mjs');
      emitLockEvent('release', this.reason);
    } catch {}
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

  /**
   * G12.0: status probe, no side effects, SYNC by design.
   * Sync so it works whether test calls `isHeld()` or `await isHeld()`.
   * Returns { held: boolean, lock: object|null, error?: string }.
   * Missing file → { held: false, lock: null } (not an error).
   */
  static isHeld(lockPath = defaultLockPath()) {
    try {
      const raw = fs.readFileSync(lockPath, "utf8");
      const lock = JSON.parse(raw);
      return { held: true, lock };
    } catch (e) {
      if (e.code === "ENOENT") return { held: false, lock: null };
      return { held: false, lock: null, error: e.message };
    }
  }

  static async read(lockPath = defaultLockPath()) {
    try {
      const raw = await fs.promises.readFile(lockPath, "utf8");
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }
}