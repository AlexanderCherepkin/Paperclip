// tools/test-watchdog.mjs — Unit-тесты для lib/watchdog.mjs
// 10 тестов: happy path, retry logic, escalation, concurrent failures,
// lock cleanup, abort controller, stale detection, wake pending.
//
// Запуск: node tools/test-watchdog.mjs
// Пред-чек: node --check lib/watchdog.mjs && node --check tools/test-watchdog.mjs

import {
  Watchdog,
  MAX_RETRIES,
  STALE_THRESHOLD_MS,
  WATCHDOG_STATES
} from '../lib/watchdog.mjs';

// ─── Mock lock API ──────────────────────────────────────────────────────────
function createMockLockApi(initialState = {}) {
  const state = {
    locked: initialState.locked || false,
    releaseCalls: 0,
    forceCalls: 0
  };
  return {
    state,
    isLocked: async () => state.locked,
    releaseLock: async () => {
      state.locked = false;
      state.releaseCalls++;
    },
    forceRelease: async () => {
      state.locked = false;
      state.forceCalls++;
    }
  };
}

function createFailingLockApi() {
  const state = { locked: true, forceCalls: 0 };
  return {
    state,
    isLocked: async () => true,
    releaseLock: async () => {
      throw new Error('Release failed');
    },
    forceRelease: async () => {
      state.locked = false;
      state.forceCalls++;
    }
  };
}

// ─── Silent logger ──────────────────────────────────────────────────────────
const silentLogger = {
  log: () => {},
  warn: () => {},
  error: () => {}
};

// ─── Helpers ────────────────────────────────────────────────────────────────
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// ─── Tests ──────────────────────────────────────────────────────────────────
const tests = [
  // 1. Happy path: start → activity → monitoring, no retries
  async function test_happy_path_monitoring() {
    const lockApi = createMockLockApi();
    const dog = new Watchdog({
      runId: 'test-1',
      agentId: 'atlas',
      lockApi,
      logger: silentLogger
    });
    dog.start();
    dog.recordActivity();
    await sleep(20);

    const state = dog.getState();
    if (state.state !== WATCHDOG_STATES.MONITORING) {
      throw new Error(`Expected monitoring, got ${state.state}`);
    }
    if (state.retryCount !== 0) {
      throw new Error(`Expected 0 retries, got ${state.retryCount}`);
    }
    dog.stop();
  },

  // 2. Single failure → recovery success → counter reset
  async function test_single_failure_recovery_success() {
    let recoveryCalls = 0;
    const lockApi = createMockLockApi();
    const dog = new Watchdog({
      runId: 'test-2',
      agentId: 'atlas',
      lockApi,
      logger: silentLogger,
      onRecovery: async () => {
        recoveryCalls++;
      }
    });
    dog.start();
    dog.recordActivity();
    await dog.reportFailure(new Error('LLM timeout'));

    if (recoveryCalls !== 1) {
      throw new Error(`Expected 1 recovery call, got ${recoveryCalls}`);
    }
    const state = dog.getState();
    if (state.state !== WATCHDOG_STATES.MONITORING) {
      throw new Error(`Expected monitoring after recovery, got ${state.state}`);
    }
    if (state.retryCount !== 0) {
      throw new Error(`Expected 0 retries after success, got ${state.retryCount}`);
    }
    dog.stop();
  },

  // 3. Retry 1 fails → retry 2 succeeds → counter reset
  async function test_two_retries_second_succeeds() {
    let recoveryCalls = 0;
    const lockApi = createMockLockApi();
    const dog = new Watchdog({
      runId: 'test-3',
      agentId: 'atlas',
      lockApi,
      logger: silentLogger,
      onRecovery: async () => {
        recoveryCalls++;
        if (recoveryCalls === 1) throw new Error('Recovery failed first time');
        // Second call succeeds
      }
    });
    dog.start();
    await dog.reportFailure(new Error('LLM crash'));

    if (recoveryCalls !== 2) {
      throw new Error(`Expected 2 recovery calls, got ${recoveryCalls}`);
    }
    const state = dog.getState();
    if (state.state !== WATCHDOG_STATES.MONITORING) {
      throw new Error(`Expected monitoring, got ${state.state}`);
    }
    if (state.retryCount !== 0) {
      throw new Error(`Expected 0 retries, got ${state.retryCount}`);
    }
    dog.stop();
  },

  // 4. MAX RETRIES exceeded → escalation to human
  async function test_max_retries_exceeded_escalation() {
    let recoveryCalls = 0;
    let escalatePayload = null;
    const lockApi = createMockLockApi();
    const dog = new Watchdog({
      runId: 'test-4',
      agentId: 'atlas',
      lockApi,
      logger: silentLogger,
      onRecovery: async () => {
        recoveryCalls++;
        throw new Error('Always fails');
      },
      onEscalate: async (payload) => {
        escalatePayload = payload;
      }
    });
    dog.start();
    await dog.reportFailure(new Error('LLM crash'));

    if (recoveryCalls !== MAX_RETRIES) {
      throw new Error(
        `Expected ${MAX_RETRIES} recovery calls, got ${recoveryCalls}`
      );
    }
    if (!escalatePayload) {
      throw new Error('Expected escalation, got none');
    }
    if (escalatePayload.runId !== 'test-4') {
      throw new Error('Escalation payload missing runId');
    }
    const state = dog.getState();
    if (state.state !== WATCHDOG_STATES.STOPPED) {
      throw new Error(`Expected stopped after escalation, got ${state.state}`);
    }
    dog.stop();
  },

  // 5. Concurrent failures → only ONE recovery (умножение ранов заблокировано)
  async function test_concurrent_failures_single_recovery() {
    let recoveryCalls = 0;
    const lockApi = createMockLockApi();
    const dog = new Watchdog({
      runId: 'test-5',
      agentId: 'atlas',
      lockApi,
      logger: silentLogger,
      onRecovery: async () => {
        recoveryCalls++;
        await sleep(100); // Длительная "реанимация"
      }
    });
    dog.start();
    // Два одновременных сбоя
    await Promise.all([
      dog.reportFailure(new Error('Error 1')),
      dog.reportFailure(new Error('Error 2'))
    ]);

    if (recoveryCalls !== 1) {
      throw new Error(`Expected 1 recovery, got ${recoveryCalls}`);
    }
    dog.stop();
  },

  // 6. Lock released on failure (stale-takeover protection)
  async function test_lock_release_on_failure() {
    const lockApi = createMockLockApi({ locked: true });
    const dog = new Watchdog({
      runId: 'test-6',
      agentId: 'atlas',
      lockApi,
      logger: silentLogger,
      onRecovery: async () => {}
    });
    dog.start();
    await dog.reportFailure(new Error('LLM timeout'));

    if (lockApi.state.locked) {
      throw new Error('Lock not released');
    }
    if (lockApi.state.releaseCalls !== 1) {
      throw new Error(
        `Expected 1 release call, got ${lockApi.state.releaseCalls}`
      );
    }
    dog.stop();
  },

  // 7. AbortController triggered on failure (защита от zombie-стримов)
  async function test_abort_controller_triggered() {
    const ac = new AbortController();
    const lockApi = createMockLockApi();
    const dog = new Watchdog({
      runId: 'test-7',
      agentId: 'atlas',
      lockApi,
      abortController: ac,
      logger: silentLogger,
      onRecovery: async () => {}
    });
    dog.start();
    await dog.reportFailure(new Error('LLM timeout'));

    if (!ac.signal.aborted) {
      throw new Error('AbortController not triggered');
    }
    dog.stop();
  },

  // 8. Force release if normal release fails
  async function test_force_release_on_normal_release_failure() {
    const lockApi = createFailingLockApi();
    const dog = new Watchdog({
      runId: 'test-8',
      agentId: 'atlas',
      lockApi,
      logger: silentLogger,
      onRecovery: async () => {}
    });
    dog.start();
    await dog.reportFailure(new Error('LLM timeout'));

    if (lockApi.state.forceCalls !== 1) {
      throw new Error(
        `Expected 1 force call, got ${lockApi.state.forceCalls}`
      );
    }
    if (lockApi.state.locked) {
      throw new Error('Lock not force-released');
    }
    dog.stop();
  },

  // 9. Stale detection via _checkHealth (эмуляция простоя)
  async function test_stale_detection_triggers_recovery() {
    let recoveryCalls = 0;
    const lockApi = createMockLockApi();
    const dog = new Watchdog({
      runId: 'test-9',
      agentId: 'atlas',
      lockApi,
      logger: silentLogger,
      onRecovery: async () => {
        recoveryCalls++;
      }
    });
    dog.start();
    // Эмулируем простой: уводим lastActivity в прошлое
    dog.lastActivity = Date.now() - STALE_THRESHOLD_MS - 1000;

    await dog._checkHealth();

    if (recoveryCalls !== 1) {
      throw new Error(`Expected 1 recovery from stale, got ${recoveryCalls}`);
    }
    dog.stop();
  },

  // 10. wakePending не блокирует reported failures
  async function test_wake_pending_does_not_block_reported_failures() {
    let recoveryCalls = 0;
    const lockApi = createMockLockApi();
    const dog = new Watchdog({
      runId: 'test-10',
      agentId: 'atlas',
      lockApi,
      logger: silentLogger,
      onRecovery: async () => {
        recoveryCalls++;
      }
    });
    dog.start();
    dog.markWakeSent();

    await dog.reportFailure(new Error('LLM timeout'));

    if (recoveryCalls !== 1) {
      throw new Error(`Expected 1 recovery, got ${recoveryCalls}`);
    }
    dog.stop();
  }
];

// ─── Runner ─────────────────────────────────────────────────────────────────
async function runTests() {
  console.log('╔══════════════════════════════════════════════════╗');
  console.log('║   watchdog.mjs — unit tests (mock-LLM mode)      ║');
  console.log('╚══════════════════════════════════════════════════╝\n');

  let passed = 0;
  let failed = 0;
  const failedTests = [];

  for (const test of tests) {
    const name = test.name.replace('test_', '');
    try {
      await test();
      console.log(`  ✅ ${name}`);
      passed++;
    } catch (e) {
      console.log(`  ❌ ${name}: ${e.message}`);
      failedTests.push({ name, error: e });
      failed++;
    }
  }

  console.log(
    `\n${passed}/${tests.length} passed` +
      (failed > 0 ? `, ${failed} failed` : '')
  );

  if (failed > 0) {
    console.log('\nFailed tests:');
    for (const f of failedTests) {
      console.log(`  • ${f.name}`);
      console.log(`    ${f.error.stack?.split('\n')[1] || f.error.message}`);
    }
  }

  process.exit(failed > 0 ? 1 : 0);
}

runTests();
