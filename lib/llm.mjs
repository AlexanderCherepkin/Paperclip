#!/usr/bin/env node
/**
 * llm — fetch+SSE к LM Studio с таймерами first-token и idle + per-request reasoning (G8.2.2).
 *
 * Правила:
 * - Два таймера: firstToken (60s) и idle (90s) из llm-profile.json.
 * - firstToken покрывает prefill; idle вооружается ТОЛЬКО после первого
 *   токена (хартия №12: prefill ≠ простой).
 * - Общий AbortController с total timeout (600s executor / 900s director).
 * - Per-request reasoning: "on" для director, "off" для executor/vision + --no-reasoning-preserve.
 * - Извлечение content и reasoning из choices[0].delta / choices[0].message.
 * - Вырезка <think>...</think> блоков из content.
 * - JSONL-метрики для G7 (lib/metrics.mjs).
 */

import { randomUUID } from "node:crypto";
import { execSync } from "node:child_process";
import { emitLlmRun, emitVram } from "./metrics.mjs";

export class LlmTimeoutError extends Error {
  constructor(type, ms) { super(`${type} timeout after ${ms}ms`); this.name = "LlmTimeoutError"; this.type = type; this.ms = ms; }
}
export class LlmStreamError extends Error {
  constructor(msg) { super(msg); this.name = "LlmStreamError"; }
}

const DEFAULT_TIMEOUTS = {
  firstToken: 60_000,
  idle: 90_000,
  totalExecutor: 600_000,
  totalDirector: 900_000,
};

export function resolveReasoningMode({ role = "executor", reasoning = null } = {}) {
  if (reasoning === true || reasoning === "on") return "on";
  if (reasoning === false || reasoning === "off") return "off";
  return role === "director" ? "on" : "off";
}

export function stripPriorReasoning(messages, preserveReasoning = false) {
  if (preserveReasoning || !Array.isArray(messages)) return messages;
  return messages.map((m) => {
    if (!m || m.role !== "assistant") return m;
    const cleaned = { ...m };
    delete cleaned.reasoning;
    delete cleaned.reasoning_content;
    if (typeof cleaned.content === "string") {
      cleaned.content = cleaned.content.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
    }
    return cleaned;
  });
}

export class LlmClient {
  constructor(opts = {}) {
    this.baseUrl = opts.baseUrl || "http://127.0.0.1:1234";
    this.model = opts.model || "my models";
    this.timeouts = { ...DEFAULT_TIMEOUTS, ...opts.timeouts };
    this._fetch = opts.fetch || fetch;
  }

  async ensureModelLoaded() {
    const res = await this._fetch(`${this.baseUrl}/api/v1/models/load`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: this.model }),
    });
    if (!res.ok) throw new LlmStreamError(`model load failed: ${res.status} ${await res.text()}`);
    return res.json();
  }

  async chat(messages, opts = {}) {
    const {
      maxTokens = 8192,
      temperature = 0.5,
      topP = 0.95,
      topK = 20,
      minP = 0.05,
      repetitionPenalty = 1.0,
      stream = true,
      role = "executor",
      reasoning = null,
      preserveReasoning = false,
      // ── G7: контекст рана передаёт мост ──
      runId = randomUUID(),
      issueKey = null,
      warm = false,
      includeUsage = true,
      metrics = true,
      signal = null,
      onChunk = null,
      firstTokenTimeoutMs = null,
    } = opts;

    const effectiveReasoning = resolveReasoningMode({ role, reasoning });
    const outgoingMessages = stripPriorReasoning(messages, preserveReasoning);

    const totalTimeout = role === "director" ? this.timeouts.totalDirector : this.timeouts.totalExecutor;
    const ac = new AbortController();
    if (signal) {
      if (signal.aborted) ac.abort();
      else signal.addEventListener("abort", () => ac.abort(), { once: true });
    }
    let timeoutType = null;
    let reader = null;
    let prefillHeartbeat = null;

    // ── G7: сбор метрик ──
    const t0 = Date.now();
    let firstTokenTs = null;
    let firstTokenReceived = false;
    let deltaChunks = 0;
    let usage = null;
    let reasoningTrace = "";
    let ok = false, errName = null;

    const emit = () => {
      if (!metrics) return;
      const doneTs = Date.now();
      const ttftMs = firstTokenTs ? firstTokenTs - t0 : null;
      const decodeMs = firstTokenTs ? doneTs - firstTokenTs : null;
      const completionTokens = usage?.completion_tokens ?? deltaChunks;
      const promptTokens = usage?.prompt_tokens ?? Math.ceil(JSON.stringify(outgoingMessages).length / 4);
      const reasoningTokens =
        usage?.completion_tokens_details?.reasoning_tokens ??
        (reasoningTrace ? Math.ceil(reasoningTrace.length / 4) : 0);
      const decodeTokS = completionTokens > 0 && decodeMs > 0
        ? Number((completionTokens / (decodeMs / 1000)).toFixed(2)) : null;

      const m = {
        runId, issueKey, role, warm, stream,
        reasoningMode: effectiveReasoning,
        reasoningTokens,
        promptTokens, completionTokens,
        tokenSource: usage ? "usage" : "estimated",
        ttftMs, decodeTokS, wallMs: doneTs - t0,
        firstTokenTimeout: timeoutType === "firstToken",
        idleTimeout: timeoutType === "idle",
        idleDuringPrefill: timeoutType === "idle" && !firstTokenReceived,
        totalTimeout: timeoutType === "total",
        ok, error: errName,
      };

      emitLlmRun(m);

      try {
        const nvidiaOut = execSync('nvidia-smi --query-gpu=memory.used --format=csv,noheader,nounits', { encoding: 'utf8' }).trim();
        const usedMiB = Number(nvidiaOut);
        if (!Number.isNaN(usedMiB)) {
          emitVram(usedMiB);
        }
      } catch { /* nvidia-smi unavailable or failed */ }
    };

    const totalTimer = setTimeout(() => { timeoutType = "total"; ac.abort(); }, totalTimeout);

    let firstTokenTimer = null;
    let idleTimer = null;
    const resetIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        timeoutType = "idle";
        if (reader) reader.cancel();
        ac.abort();
      }, this.timeouts.idle);
    };
    const timeoutMs = () => timeoutType === "total" ? totalTimeout : (this.timeouts[timeoutType] || 0);

    try {
      const res = await this._fetch(`${this.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: ac.signal,
        body: JSON.stringify({
          model: this.model,
          messages: outgoingMessages,
          max_tokens: maxTokens,
          temperature,
          top_p: topP,
          top_k: topK,
          min_p: minP,
          repetition_penalty: repetitionPenalty,
          reasoning: effectiveReasoning,
          stream,
          ...(stream && includeUsage ? { stream_options: { include_usage: true } } : {}),
        }),
      });

      if (!res.ok) throw new LlmStreamError(`HTTP ${res.status}: ${await res.text()}`);

      if (!stream) {
        const data = await res.json();
        usage = data.usage ?? null;
        firstTokenTs = Date.now();
        const msg = data.choices?.[0]?.message || {};
        const rawContent = String(msg.content || "");
        const thinkMatch = rawContent.match(/<think>([\s\S]*?)<\/think>/);
        reasoningTrace = msg.reasoning_content || msg.reasoning || (thinkMatch ? thinkMatch[1].trim() : "");
        const cleanContent = rawContent.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
        ok = true;
        return { content: cleanContent, reasoning: reasoningTrace || null };
      }

      reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let content = "";

      firstTokenTimer = setTimeout(() => {
        timeoutType = "firstToken";
        if (reader) reader.cancel();
        ac.abort();
      }, firstTokenTimeoutMs || this.timeouts.firstToken);
      if (onChunk) prefillHeartbeat = setInterval(() => { try { onChunk(""); } catch {} }, 25000);

      while (true) {
        if (timeoutType) throw new LlmTimeoutError(timeoutType, timeoutMs());
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let i;
        while ((i = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, i).trim();
          buffer = buffer.slice(i + 1);
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (data === "[DONE]") break;

          let parsed;
          try { parsed = JSON.parse(data); } catch { continue; }

          if (parsed.usage) usage = parsed.usage;

          const delta = parsed.choices?.[0]?.delta;
          if (!delta) continue;

          if (!firstTokenReceived) {
            firstTokenReceived = true;
            firstTokenTs = Date.now();
            clearTimeout(firstTokenTimer);
            if (prefillHeartbeat) { clearInterval(prefillHeartbeat); prefillHeartbeat = null; }
          }
          resetIdle();

          const deltaReasoning = delta.reasoning_content || delta.reasoning || "";
          if (delta.content || deltaReasoning) deltaChunks++;
          if (onChunk && (delta.content || deltaReasoning)) {
            try { onChunk(delta.content || deltaReasoning); } catch {}
          }
          if (delta.content) content += delta.content;
          if (deltaReasoning) reasoningTrace += deltaReasoning;
        }
      }

      if (timeoutType) throw new LlmTimeoutError(timeoutType, timeoutMs());
      if (!firstTokenReceived) throw new LlmTimeoutError("firstToken", this.timeouts.firstToken);

      const inlineThink = content.match(/<think>([\s\S]*?)<\/think>/);
      if (!reasoningTrace && inlineThink) reasoningTrace = inlineThink[1].trim();
      content = content.replace(/<think>[\s\S]*?<\/think>/g, "").trim();

      ok = true;
      return { content, reasoning: reasoningTrace || null };
    } catch (err) {
      errName = err.name;
      if (err instanceof LlmTimeoutError) throw err;
      if (timeoutType) throw new LlmTimeoutError(timeoutType, timeoutMs());
      if (err.name === "AbortError") throw new LlmTimeoutError("abort", 0);
      throw new LlmStreamError(err.message);
    } finally {
      clearTimeout(totalTimer);
      if (firstTokenTimer) clearTimeout(firstTokenTimer);
      if (idleTimer) clearTimeout(idleTimer);
      if (prefillHeartbeat) clearInterval(prefillHeartbeat);
      emit();
    }
  }
}
