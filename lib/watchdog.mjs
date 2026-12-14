// lib/watchdog.mjs — Watchdog for Nexus-bridge run lifecycle
// Monitors run health, attempts ≤2 self-recoveries, escalates to human on exhaustion.
// Coordinates with gpu-lock (DI), llm AbortController, and Paperclip ticket state.
//
// Инварианты:
//   - Invariant 8: одна GPU — одна генерация (lock освобождается перед recovery)
//   - Invariant 10: владение по связке (runId + ticketKey), не по имени
//   - §4.3 контракта: не умножать ран — если Paperclip закрыл тикет, не восстанавливаем

import * as gpuLock from './gpu-lock.mjs';

export const MAX_RETRIES = 2;
export const HEARTBEAT_INTERVAL_MS = 30000;
export const STALE_THRESHOLD_MS = 90000;
export const RECOVERY_BACKOFF_MS = [1000, 3000, 5000];

export const WATCHDOG_STATES = Object.freeze({
  IDLE: 'idle',
  MONITORING: 'monitoring',
  RECOVERING: 'recovering',
  ESCALATED: 'escalated',
  STOPPED: 'stopped'
});

export const DEFAULT_LOCK_API = {
  isLocked: () => gpuLock.isLocked(),
  releaseLock: () => gpuLock.releaseLock(),
  forceRelease: () => gpuLock.forceRelease()
};

export class Watchdog {
  constructor(options = {}) {
    this.runId = options.runId || null;
    this.agentId = options.agentId || null;
    this.abortController = options.abortController || null;
    this.paperclipApi = options.paperclipApi || null; // { baseUrl, token }
    this.ticketKey = options.ticketKey || null;
    this.lockApi = options.lockApi || DEFAULT_LOCK_API;
    this.onRecovery = options.onRecovery || (() => Promise.resolve());
    this.onEscalate = options.onEscalate || (() => Promise.resolve());
    this.logger = options.logger || console;

    this.state = WATCHDOG_STATES.IDLE;
    this.retryCount = 0;
    this.lastActivity = 0;
    this.monitoringTimer = null;
    this.recoveryInProgress = false;
    this.wakePending = false;
    this.lastError = null;
  }

  start() {
    if (this.state !== WATCHDOG_STATES.IDLE && this.state !== WATCHDOG_STATES.STOPPED) {
      this.logger.warn(`[watchdog] Cannot start: state=${this.state}`);
      return;
    }
    this.state = WATCHDOG_STATES.MONITORING;
    this.lastActivity = Date.now();
    this.retryCount = 0;
    this.wakePending = false;

    if (this.monitoringTimer) clearInterval(this.monitoringTimer);
    this.monitoringTimer = setInterval(() => this._checkHealth(), HEARTBEAT_INTERVAL_MS);
    this.logger.log(`[watchdog] Started monitoring runId=${this.runId}`);
  }

  stop() {
    if (this.monitoringTimer) {
      clearInterval(this.monitoringTimer);
      this.monitoringTimer = null;
    }
    this.state = WATCHDOG_STATES.STOPPED;
    this.logger.log(`[watchdog] Stopped monitoring runId=${this.runId}`);
  }

  recordActivity() {
    if (
      this.state === WATCHDOG_STATES.MONITORING ||
      this.state === WATCHDOG_STATES.RECOVERING
    ) {
      this.lastActivity = Date.now();
    }
  }

  markWakeSent() {
    this.wakePending = true;
  }

  async reportFailure(error, context = {}) {
    this.lastError = error;
    await this._handleFailure('reported', error, context);
  }

  getState() {
    return {
      state: this.state,
      retryCount: this.retryCount,
      lastActivity: this.lastActivity,
      timeSinceActivity: Date.now() - this.lastActivity,
      recoveryInProgress: this.recoveryInProgress,
      wakePending: this.wakePending,
      lastError: this.lastError?.message || null
    };
  }

  async _checkHealth() {
    if (this.state !== WATCHDOG_STATES.MONITORING) return;
    if (this.recoveryInProgress) return;

    const now = Date.now();
    const timeSinceActivity = now - this.lastActivity;

    if (timeSinceActivity > STALE_THRESHOLD_MS) {
      await this._handleFailure(
        'stale',
        new Error(`No activity for ${timeSinceActivity}ms`)
      );
    }
  }

  async _handleFailure(type, error, context = {}) {
    // Guard 1: не умножать recovery
    if (this.recoveryInProgress) {
      this.logger.log(
        `[watchdog] Recovery already in progress, ignoring ${type} failure`
      );
      return;
    }

    // Guard 2: не вмешиваться в escalated/stopped
    if (
      this.state === WATCHDOG_STATES.ESCALATED ||
      this.state === WATCHDOG_STATES.STOPPED
    ) {
      return;
    }

    // Guard 3: не дублировать wake-сигналы
    if (this.wakePending && type === 'wake') {
      this.logger.log(`[watchdog] Wake already pending, ignoring duplicate`);
      return;
    }

    this.recoveryInProgress = true;
    this.state = WATCHDOG_STATES.RECOVERING;
    this.retryCount++;

    this.logger.log(
      `[watchdog] ${type} failure detected (attempt ${this.retryCount}/${MAX_RETRIES}): ${error?.message}`
    );

    // Step 1: abort текущего LLM-стрима (защита от zombie)
    if (this.abortController && !this.abortController.signal.aborted) {
      try {
        this.abortController.abort();
        this.logger.log(`[watchdog] Aborted in-flight LLM request`);
      } catch (e) {
        this.logger.error(`[watchdog] Failed to abort LLM request:`, e);
      }
    }

    // Step 2: очистка GPU lock (если он есть — stale после crash)
    try {
      const locked = await this.lockApi.isLocked();
      if (locked) {
        this.logger.log('[watchdog] Releasing stale GPU lock before recovery');
        try {
          await this.lockApi.releaseLock();
        } catch (e) {
          this.logger.warn(`[watchdog] Normal release failed, forcing:`, e);
          await this.lockApi.forceRelease();
        }
      }
    } catch (e) {
      this.logger.error(`[watchdog] Lock cleanup failed:`, e);
    }

    // Step 3: проверка — ран ещё жив в Paperclip?
    const stillActive = await this._isRunStillActive();
    if (!stillActive) {
      this.logger.log(
        `[watchdog] Run no longer active in Paperclip, skipping recovery`
      );
      await this._escalate(error, { reason: 'run-expired' });
      return;
    }

    // Step 4: retry logic
    if (this.retryCount > MAX_RETRIES) {
      await this._escalate(error);
      return;
    }

    const delay = RECOVERY_BACKOFF_MS[this.retryCount - 1] || 5000;
    await new Promise((r) => setTimeout(r, delay));

    try {
      const attemptNumber = this.retryCount;
      await this.onRecovery({
        attempt: attemptNumber,
        failureType: type,
        error,
        context
      });

      // Success — reset state
      this.state = WATCHDOG_STATES.MONITORING;
      this.lastActivity = Date.now();
      this.retryCount = 0;
      this.recoveryInProgress = false;
      this.logger.log(`[watchdog] Recovery attempt ${attemptNumber} succeeded`);
    } catch (recoveryError) {
      this.logger.error(
        `[watchdog] Recovery attempt ${this.retryCount} failed:`,
        recoveryError
      );
      this.recoveryInProgress = false;
      // Backoff перед рекурсией (даём event loop'у выдохнуть)
      await new Promise((r) => setTimeout(r, 500));
      await this._handleFailure('recovery-failed', recoveryError, context);
    }
  }

  async _isRunStillActive() {
    if (!this.paperclipApi || !this.ticketKey) {
      return true; // Нет API — не можем проверить, продолжаем
    }
    try {
      const res = await fetch(
        `${this.paperclipApi.baseUrl}/api/issues/${this.ticketKey}`,
        {
          headers: {
            Authorization: `Bearer ${this.paperclipApi.token}`
          }
        }
      );
      if (!res.ok) return false;
      const data = await res.json();
      return ['running', 'in_progress', 'assigned'].includes(data.status);
    } catch (e) {
      this.logger.error(`[watchdog] Failed to check Paperclip:`, e);
      return true; // По ошибке — продолжаем, чтобы не убить живой ран
    }
  }

  async _escalate(error, context = {}) {
    this.state = WATCHDOG_STATES.ESCALATED;
    this.stop();

    this.logger.error(
      `[watchdog] MAX RETRIES EXCEEDED for runId=${this.runId} — escalating to human`
    );

    try {
      await this.lockApi.releaseLock();
    } catch (_) {}

    try {
      await this.onEscalate({
        runId: this.runId,
        agentId: this.agentId,
        ticketKey: this.ticketKey,
        retryCount: this.retryCount,
        finalError: error,
        reason: context.reason || 'max-retries',
        timestamp: Date.now()
      });
    } catch (e) {
      this.logger.error(`[watchdog] Escalation callback failed:`, e);
    }

    this.recoveryInProgress = false;
  }
}