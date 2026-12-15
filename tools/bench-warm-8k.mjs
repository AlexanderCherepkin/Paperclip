#!/usr/bin/env node
/**
 * bench-warm-8k — генерация 3 warm-прогонов с prefill ~8k токенов
 * 
 * Цель: заполнить ttft_warm_8k_ms в метриках G7.2.
 * Модель должна быть уже загружена в LM Studio (guardrails не позволяют
 * перезагрузить через API из-за нехватки ресурсов).
 */

import { LlmClient } from '../lib/llm.mjs';
import * as config from '../lib/config.mjs';

const client = new LlmClient({
  baseUrl: config.LM_STUDIO_URL || 'http://127.0.0.1:1234',
  model: config.MODEL_NAME || 'my models'
});

// Генерация промпта ~8000 токенов (~32000 символов)
function generateLongPrompt(targetChars = 32000) {
  const base = `You are a helpful assistant. Analyze the following long text and provide a concise summary:\n\n`;
  const filler = 'Lorem ipsum dolor sit amet, consectetur adipiscing elit. Sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. Ut enim ad minim veniam, quis nostrud exercitation ullamco laboris nisi ut aliquip ex ea commodo consequat. '.repeat(200);
  return base + filler.slice(0, targetChars - base.length);
}

async function runBench(iteration) {
  const prompt = generateLongPrompt();
  const messages = [
    { role: 'system', content: 'You are a test assistant. Provide a brief summary of the input text.' },
    { role: 'user', content: prompt }
  ];

  console.log(`[Bench ${iteration}] Starting prefill-8k (~32k chars)...`);
  const start = Date.now();
  
  const response = await client.chat(messages, {
    role: 'executor',
    runId: `bench-warm-8k-${iteration}`,
    issueKey: `bench-warm-8k-${iteration}`,
    warm: iteration > 0,  // первый холодный, остальные warm
    maxTokens: 100,
    stream: true
  });

  // Потребляем stream-ответ
  if (response && typeof response[Symbol.asyncIterator] === 'function') {
    for await (const chunk of response) {
      // consume
    }
  } else if (response?.content) {
    // уже потреблён (non-stream или error)
    console.log(`[Bench ${iteration}] Response length: ${response.content.length} chars`);
  }

  const wallMs = Date.now() - start;
  console.log(`[Bench ${iteration}] Done in ${wallMs}ms (wall)`);
  return wallMs;
}

(async () => {
  console.log('════════════════════════════════════════');
  console.log('  Bench: 3x prefill-8k warm runs');
  console.log('════════════════════════════════════════\n');

  console.log('Using already-loaded model in LM Studio...');
  console.log('(ensureModelLoaded skipped to avoid guardrails error)\n');

  for (let i = 0; i < 3; i++) {
    try {
      await runBench(i);
    } catch (err) {
      console.error(`[Bench ${i}] Failed:`, err.message);
      // продолжаем — метрики пишутся даже при ошибках
    }
    
    if (i < 2) {
      console.log('Cooling down 5s...\n');
      await new Promise(r => setTimeout(r, 5000));
    }
  }

  console.log('\n✅ Bench complete.');
  console.log('Check workspace/metrics/llm.jsonl for warm=true entries.');
  console.log('Then run: node tools/g7-production-smoke.mjs metrics');
})().catch(err => {
  console.error('❌ Bench failed:', err.message);
  process.exit(1);
});