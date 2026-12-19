#!/usr/bin/env node
// Regression: two contenders seeing the same stale GPU lock must never both
// "acquire" it. Before the guarded re-check in lib/gpu-lock.mjs, B could replace
// the stale file and A's stale unlink would then delete B's fresh lock, after
// which A acquired too. Deterministic interleaving is forced by pausing the
// first unlink call.
//
// Run: node tools/test-gpu-lock-takeover-race.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const { GpuLock } = await import(pathToFileURL(path.resolve('lib/gpu-lock.mjs')).href);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-gpu-race-'));
const lockFile = 'inference.lock';
const lockPath = path.join(dir, lockFile);
const realUnlink = fs.promises.unlink.bind(fs.promises);

function seedStale() {
  fs.writeFileSync(lockPath, JSON.stringify({
    lockId: 'stale-lock',
    pid: 2147483646,
    owner: 'dead-process',
    acquiredAt: new Date(Date.now() - 120000).toISOString(),
    leaseExpiresAt: new Date(Date.now() - 60000).toISOString(),
    renewalCount: 0,
    status: 'active'
  }, null, 2));
}

function makeLock(owner) {
  return new GpuLock({
    owner,
    reason: 'race-regression',
    lockDir: dir,
    lockFile,
    installSignalHandlers: false
  });
}

async function waitFor(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return false;
}

let winner = null;
try {
  seedStale();

  let unlinkCalls = 0;
  let enteredResolve;
  const entered = new Promise((resolve) => { enteredResolve = resolve; });
  let gateResolve;
  const gate = new Promise((resolve) => { gateResolve = resolve; });
  fs.promises.unlink = async (target) => {
    unlinkCalls++;
    if (unlinkCalls === 1) {
      enteredResolve();
      await gate;
    }
    return realUnlink(target);
  };

  const a = makeLock('worker-A');
  const b = makeLock('worker-B');
  const outcome = (lock, promise) => promise.then(
    () => ({ lock, result: 'acquired' }),
    (error) => ({ lock, result: error.name, message: error.message })
  );

  const aPromise = outcome(a, a.acquire());
  assert.equal(await Promise.race([
    entered.then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), 2000))
  ]), true, 'worker-A never reached its stale-lock unlink');

  const bPromise = outcome(b, b.acquire());
  // Before the fix, B replaced the stale lock and resolved well inside this
  // window. With the guard, B waits for A's compare-and-unlink critical section.
  await new Promise((resolve) => setTimeout(resolve, 150));
  gateResolve();

  const [ra, rb] = await Promise.all([aPromise, bPromise]);
  const acquired = [ra, rb].filter((r) => r.result === 'acquired');
  assert.equal(acquired.length, 1,
    `exactly one contender may acquire the stale lock, got A=${ra.result}, B=${rb.result}`);
  winner = acquired[0].lock;
  const loser = ra.result === 'acquired' ? rb : ra;
  assert.equal(loser.result, 'GpuLockBusyError',
    `loser must fail closed with GpuLockBusyError, got ${loser.result}: ${loser.message}`);

  const finalLock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  assert.equal(finalLock.lockId, winner.lockId, 'lock file must be owned by the single winner');
  assert.equal(winner._released, false, 'winner must still be holding the lock');

  await winner.release();
  assert.equal(fs.existsSync(lockPath), false, 'winner release must remove its lock');
  assert.equal(fs.existsSync(`${lockPath}.guard`), false, 'guard must not leak');

  // A crashed writer can leave an empty lock file. It must not wedge the GPU
  // forever: after the grace period the corrupt file is reclaimed.
  seedStale();
  fs.writeFileSync(lockPath, '');
  const past = new Date(Date.now() - 5000);
  fs.utimesSync(lockPath, past, past);
  const recovered = makeLock('worker-recover');
  await recovered.acquire();
  assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).lockId, recovered.lockId,
    'empty stale lock must be recoverable');
  await recovered.release();

  console.log('✅ GPU lock takeover race: guarded re-check gives at most one winner; corrupt stale lock recovers');
} catch (err) {
  console.error('❌ GPU lock takeover race test FAILED:', err.message);
  process.exitCode = 1;
} finally {
  fs.promises.unlink = realUnlink;
  if (winner && !winner._released) await winner.release().catch(() => {});
  fs.rmSync(dir, { recursive: true, force: true });
}
