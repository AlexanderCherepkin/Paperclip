#!/usr/bin/env node
/**
 * gpu-lock — кросс-процессная блокировка инференса (Nexus Works, инвариант 8).
 *
 * Одна GPU — одна генерация. Lock-файл: <LOCK_DIR>/<LOCK_FILE>.
 * NEX-08: GPU-lock всегда host-wide ("inference.lock"), независимо от
 * NEXUS_WORKER_ID. Идентификатор воркера пишется в payload как метаданные
 * (workerId/workerLabel) и не создаёт отдельный lock-файл.
 *
 * Формат: JSON { pid, port, cwd, launcherPid, acquiredAt, leaseExpiresAt,
 *                owner, reason, renewalCount, status }
 *
 * Запуск тестов: cd C:\PAPERCLIP && node tools\test-gpu-lock.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  LOCK_DIR as CFG_LOCK_DIR,
  LOCK_FILE as CFG_LOCK_FILE,
  LOCK_LEASE_MS,
  LOCK_RENEWAL_MS,
  WORKER_ID,
  WORKER_LABEL,
} from "./config.mjs";

const LEASE_MS = LOCK_LEASE_MS;
const RENEW_EVERY_MS = LOCK_RENEWAL_MS;
// stale/force takeover и release меняют lock-файл: короткий guard сериализует
// «прочитать → проверить владельца → удалить». Без него два претендента могут
// одновременно решить, что lock устарел, и один удалит уже свежий lock другого.
const GUARD_WAIT_MS = 5000;
const GUARD_STALE_MS = 15000;
// Процесс может упасть между exclusive-create и записью JSON. Пустой/битый
// файл свежее этого окна может быть живым писателем; старше — уже мусор.
const CORRUPT_LOCK_GRACE_MS = 1000;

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
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM means the PID exists but belongs to another security context.
    // Treating it as dead would allow an unsafe stale lock takeover.
    return e?.code === "EPERM";
  }
}
function isStale(lock) {
  if (!lock || !lock.leaseExpiresAt) return true;
  const expired = Date.parse(lock.leaseExpiresAt) < Date.now();
  if (!expired) return false;
  return !isAlive(lock.pid);
}

function lockIdentity(lock) {
  if (!lock || typeof lock !== "object") return null;
  if (lock.lockId) return `id:${lock.lockId}`;
  // Формат до G12: lockId отсутствовал. Сравниваем все поля, которые меняет
  // takeover/renew, чтобы stale-претендент не удалил уже заменённый файл.
  return `legacy:${lock.pid}:${lock.acquiredAt}:${lock.leaseExpiresAt}`;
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
    // NEX-08: worker identity is metadata in the shared GPU lock payload.
    const configuredWorkerId = opts.workerId !== undefined ? opts.workerId : WORKER_ID;
    this.workerId = String(configuredWorkerId || "").trim();
    this.workerLabel = opts.workerLabel || (this.workerId || WORKER_LABEL || "default");

    // Tests may want to skip SIGINT/SIGTERM handlers to avoid listener leaks.
    this._installSignals = opts.installSignalHandlers !== false;

    this._handle = null;
    this._renewTimer = null;
    this._released = false;
    this._emergency = false;
    // Уникальный идентификатор владения: release()/renew() не должны трогать
    // lock-файл, который уже перехватил другой экземпляр/процесс после истечения lease.
    this.lockId = randomUUID();
  }

  _isOwnedByThis(lock) {
    if (!lock || typeof lock !== "object") return false;
    if (lock.lockId) return lock.lockId === this.lockId;
    return lock.pid === process.pid; // legacy-файлы без lockId
  }

  async _withGuard(fn) {
    const guardPath = `${this.lockPath}.guard`;
    const deadline = Date.now() + GUARD_WAIT_MS;
    let handle = null;
    while (!handle) {
      try {
        handle = await fs.promises.open(guardPath, "wx");
      } catch (err) {
        if (err.code !== "EEXIST") throw err;
        let staleGuard = false;
        try {
          const st = await fs.promises.stat(guardPath);
          const age = Date.now() - st.mtimeMs;
          let guard = null;
          try { guard = JSON.parse(await fs.promises.readFile(guardPath, "utf8")); } catch {}
          const ownerDead = Boolean(guard?.pid) && !isAlive(guard.pid);
          staleGuard = age > GUARD_STALE_MS || (ownerDead && age > 100);
        } catch (statErr) {
          if (statErr.code === "ENOENT") continue;
        }
        if (staleGuard) {
          await fs.promises.unlink(guardPath).catch((e) => {
            if (e.code !== "ENOENT") throw e;
          });
          continue;
        }
        if (Date.now() >= deadline) {
          throw new GpuLockBusyError("GPU busy: lock metadata is being updated by another process", null);
        }
        await delay(10 + Math.floor(Math.random() * 15));
      }
    }
    try {
      await handle.writeFile(JSON.stringify({ pid: process.pid, at: Date.now() }));
      await handle.close().catch(() => {});
      handle = null;
      return await fn();
    } finally {
      if (handle) await handle.close().catch(() => {});
      await fs.promises.unlink(guardPath).catch(() => {});
    }
  }

  async _removeCorruptLockIfStale(lockPath, observedRaw) {
    let st;
    try { st = await fs.promises.stat(lockPath); } catch { return false; }
    const remaining = CORRUPT_LOCK_GRACE_MS - (Date.now() - st.mtimeMs);
    if (remaining > 0) await delay(remaining + 10);
    return this._withGuard(async () => {
      let rawNow;
      try {
        rawNow = await fs.promises.readFile(lockPath, "utf8");
      } catch (e) {
        if (e.code === "ENOENT") return true;
        throw e;
      }
      // Файл успели переписать (возможно, уже валидным lock) — не трогаем.
      if (rawNow !== observedRaw) return false;
      try { JSON.parse(rawNow); return false; } catch {}
      try {
        await fs.promises.unlink(lockPath);
        return true;
      } catch (e) {
        if (e.code === "ENOENT") return true;
        throw e;
      }
    });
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

    // Support reusing one GpuLock instance after release(): a fresh ownership
    // token and cleared release/emergency flags are required, otherwise renew
    // and release stay no-ops for the new acquisition.
    if (this._released) {
      this._released = false;
      this._emergency = false;
      this.lockId = randomUUID();
    }

    const payload = {
      lockId: this.lockId,
      pid: process.pid,
      port: this.port,
      cwd: this.cwd,
      launcherPid: this.launcherPid,
      acquiredAt: nowIso(),
      leaseExpiresAt: new Date(Date.now() + LEASE_MS).toISOString(),
      owner: this.owner,
      reason: this.reason,
      workerId: this.workerId || null,
      workerLabel: this.workerLabel,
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
      let observedRaw = null;
      try {
        observedRaw = await fs.promises.readFile(this.lockPath, "utf8");
        if (!observedRaw || !observedRaw.trim()) {
          throw new SyntaxError("Empty lock file during concurrent write");
        }
        existing = JSON.parse(observedRaw);
      } catch (readErr) {
        if (readErr.code === "ENOENT") {
          return this.acquire({ forceStaleTakeover, _retries: _retries + 1 });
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
          // Exclusive create succeeded, then the writer died before flushing
          // JSON. Nobody can renew that file, so after a grace period we can
          // safely remove it under the same guard stale takeover uses.
          if (await this._removeCorruptLockIfStale(this.lockPath, observedRaw)) {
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

      // Re-check ownership under the guard immediately before unlinking. If a
      // competitor already replaced the stale lock, we must not delete its
      // fresh lock (that would let two processes believe they own the GPU).
      const observedIdentity = lockIdentity(existing);
      const removal = await this._withGuard(async () => {
        let rawNow;
        try {
          rawNow = await fs.promises.readFile(this.lockPath, "utf8");
        } catch (e) {
          if (e.code === "ENOENT") return "missing";
          throw e;
        }
        let current;
        try {
          current = JSON.parse(rawNow);
        } catch {
          return "changed";
        }
        if (lockIdentity(current) !== observedIdentity) return "changed";
        if (!forceStaleTakeover && !isStale(current)) return "changed";
        try {
          await fs.promises.unlink(this.lockPath);
          return "removed";
        } catch (e) {
          if (e.code === "ENOENT") return "missing";
          throw e;
        }
      });
      if (removal !== "removed" && _retries >= 16) {
        throw new GpuLockBusyError("GPU busy: lock file changed concurrently; retry", null);
      }
      if (removal === "changed") {
        await delay(10 + Math.floor(Math.random() * 15));
      }
      // Never honour forceStaleTakeover blindly after losing this race: the
      // recursive call re-reads whatever lock is now present and fails closed if
      // it is fresh.
      return this.acquire({ forceStaleTakeover: false, _retries: _retries + 1 });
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
      await this._withGuard(async () => {
        if (this._released) return;
        const raw = await fs.promises.readFile(this.lockPath, "utf8");
        const lock = JSON.parse(raw);
        if (!this._isOwnedByThis(lock)) {
          this._stopRenewal();
          return;
        }
        const previousLease = Date.parse(lock.leaseExpiresAt || "") || 0;
        lock.leaseExpiresAt = new Date(Math.max(Date.now() + LEASE_MS, previousLease + 1)).toISOString();
        lock.renewalCount = (lock.renewalCount || 0) + 1;
        await fs.promises.writeFile(this.lockPath, JSON.stringify(lock, null, 2), "utf8");
      });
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
      await this._withGuard(async () => {
        let raw;
        try {
          raw = await fs.promises.readFile(this.lockPath, "utf8");
        } catch (e) {
          if (e.code === "ENOENT") return;
          throw e;
        }
        const lock = JSON.parse(raw);
        if (!this._isOwnedByThis(lock)) {
          // Lock уже принадлежит другому владельцу (takeover после истечения lease).
          // Удалять чужой lock нельзя — иначе два процесса одновременно пойдут на GPU.
          console.error(`[gpu-lock] skip release: lock at ${this.lockPath} is owned by another instance (pid=${lock.pid})`);
          return;
        }
        lock.status = "released";
        lock.releasedAt = nowIso();
        await fs.promises.writeFile(this.lockPath, JSON.stringify(lock, null, 2), "utf8");
        await fs.promises.unlink(this.lockPath);
      });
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
