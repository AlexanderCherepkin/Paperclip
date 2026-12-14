#!/usr/bin/env node
/**
 * llm — fetch+SSE к LM Studio с таймерами first-token и idle.
 *
 * Правила:
 * - Два таймера: firstToken (60s) и idle (90s) из llm-profile.json.
 * - Общий AbortController с total timeout (600s executor / 900s director).
 * - Извлечение content и reasoning из choices[0].delta.
 * - Вырезка <think>...</think> блоков из content (если thinking включён).
 * - ensureModelLoaded() через POST /api/v1/models/load.
 *
 * Запуск тестов: cd C:\PAPERCLIP && node tools\test-llm.mjs
 */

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
    } = opts;

    const totalTimeout = role === "director" ? this.timeouts.totalDirector : this.timeouts.totalExecutor;
    const ac = new AbortController();
    let timeoutType = null;
    let reader = null;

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

    try {
      const res = await this._fetch(`${this.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: ac.signal,
        body: JSON.stringify({
          model: this.model,
          messages,
          max_tokens: maxTokens,
          temperature,
          top_p: topP,
          top_k: topK,
          min_p: minP,
          repetition_penalty: repetitionPenalty,
          stream,
        }),
      });

      if (!res.ok) throw new LlmStreamError(`HTTP ${res.status}: ${await res.text()}`);

      if (!stream) {
        const data = await res.json();
        return { content: data.choices[0].message.content, reasoning: null };
      }

      reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let content = "";
      let reasoning = "";
      let firstTokenReceived = false;

      firstTokenTimer = setTimeout(() => {
        timeoutType = "firstToken";
        if (reader) reader.cancel();
        ac.abort();
      }, this.timeouts.firstToken);
      resetIdle();

      while (true) {
        if (timeoutType) {
          throw new LlmTimeoutError(timeoutType, this.timeouts[timeoutType] || 0);
        }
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

          const delta = parsed.choices?.[0]?.delta;
          if (!delta) continue;

          if (!firstTokenReceived) {
            firstTokenReceived = true;
            clearTimeout(firstTokenTimer);
          }
          resetIdle();

          if (delta.content) content += delta.content;
          if (delta.reasoning_content) reasoning += delta.reasoning_content;
        }
      }

      if (timeoutType) {
        throw new LlmTimeoutError(timeoutType, this.timeouts[timeoutType] || 0);
      }

      if (!firstTokenReceived) {
        throw new LlmTimeoutError("firstToken", this.timeouts.firstToken);
      }

      content = content.replace(/<think>[\s\S]*?<\/think>/g, "").trim();

      return { content, reasoning: reasoning || null };
    } catch (err) {
      if (err instanceof LlmTimeoutError) throw err;
      if (timeoutType) throw new LlmTimeoutError(timeoutType, this.timeouts[timeoutType] || 0);
      if (err.name === "AbortError") throw new LlmTimeoutError("abort", 0);
      throw new LlmStreamError(err.message);
    } finally {
      clearTimeout(totalTimer);
      if (firstTokenTimer) clearTimeout(firstTokenTimer);
      if (idleTimer) clearTimeout(idleTimer);
    }
  }
}