#!/usr/bin/env node
// tools/test-gpu-lock-ownership.mjs — регрессия: release()/renew() не должны
// трогать lock-файл, который уже принадлежит другому владельцу (takeover после
// истечения lease). Раньше release() безусловно делал unlink(lockPath), снимая
// ЧУЖОЙ лок → два процесса одновременно получали GPU (нарушение инварианта 8).
//
// Запуск: node tools/test-gpu-lock-ownership.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { GpuLock } from '../lib/gpu-lock.mjs';

const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nexus-lock-owner-'));
const lockPath = path.join(tmpDir, 'inference.test.lock');
const lock = new GpuLock({
  owner: 'worker-A', reason: 'test',
  lockDir: tmpDir, lockFile: path.basename(lockPath),
  installSignalHandlers: false
});

try {
  await lock.acquire();
  const mine = JSON.parse(await fs.readFile(lockPath, 'utf8'));
  assert.equal(mine.lockId, lock.lockId, 'lock payload must include unique lockId');

  // Имитируем takeover: lease истёк, лок перехватил другой процесс/инстанс.
  const foreign = {
    ...mine,
    lockId: 'foreign-lock-id',
    pid: process.pid, // даже если PID совпал (один процесс, другой инстанс)
    owner: 'worker-B',
    reason: 'takeover',
    acquiredAt: new Date().toISOString()
  };
  await fs.writeFile(lockPath, JSON.stringify(foreign, null, 2));

  // renew не должен переписывать чужой лок
  const beforeRenew = await fs.readFile(lockPath, 'utf8');
  await lock._renew();
  const afterRenew = await fs.readFile(lockPath, 'utf8');
  assert.equal(afterRenew, beforeRenew, 'renew must not mutate a lock owned by another instance');

  // release не должен удалять чужой лок
  await lock.release();
  const afterRelease = JSON.parse(await fs.readFile(lockPath, 'utf8'));
  assert.equal(afterRelease.lockId, 'foreign-lock-id', 'release must leave the foreign lock in place');
  assert.equal(afterRelease.owner, 'worker-B');

  // cleanup our test dir only
  await fs.rm(tmpDir, { recursive: true, force: true });
  console.log('✅ GPU lock ownership: stale instance cannot renew or unlink a lock taken over by another owner');
} catch (err) {
  await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  console.error('❌ GPU lock ownership test FAILED:', err.message);
  process.exit(1);
}
