// tools/test-sanitize.mjs — Unit-тесты для lib/sanitize.mjs
// 10 тестов: базовая санитизация, вложенные структуры, assistant bypass,
// регистронезависимость, arrays, объекты, пустой ввод.
//
// Запуск: node tools/test-sanitize.mjs
// Пред-чек: node --check lib/sanitize.mjs && node --check tools/test-sanitize.mjs

import {
  sanitizeString,
  sanitizeValue,
  isControlMarker,
  CONTROL_MARKERS
} from '../lib/sanitize.mjs';

// ─── Silent logger ──────────────────────────────────────────────────────────
const silentLogger = {
  log: () => {},
  warn: () => {},
  error: () => {}
};

// ─── Tests ──────────────────────────────────────────────────────────────────
const tests = [
  // 1. Basic string sanitization
  async function test_basic_string_sanitization() {
    const dirty = 'Some text ===FILE=== more text';
    const clean = sanitizeString(dirty);
    if (clean !== 'Some text [REDACTED] more text') {
      throw new Error(`Expected redacted, got: ${clean}`);
    }
  },

  // 2. Multiple markers in one string
  async function test_multiple_markers() {
    const dirty = '===DELEGATE=== task ===FILE=== code ===GITHUB_PUSH===';
    const clean = sanitizeString(dirty);
    if (!clean.includes('[REDACTED]')) {
      throw new Error(`Expected redacted markers, got: ${clean}`);
    }
    if (clean.includes('===DELEGATE===') || clean.includes('===FILE===')) {
      throw new Error(`Markers not removed: ${clean}`);
    }
  },

  // 3. Case-insensitive sanitization
  async function test_case_insensitive() {
    const dirty = '===file=== lowercase ===FILE=== uppercase';
    const clean = sanitizeString(dirty);
    if (clean.includes('===file===') || clean.includes('===FILE===')) {
      throw new Error(`Case-insensitive failed: ${clean}`);
    }
  },

  // 4. Nested object sanitization
  async function test_nested_object() {
    const dirty = {
      title: '===FILE=== ticket',
      description: 'Normal text',
      metadata: {
        author: '===DELEGATE=== task',
        priority: 'high'
      }
    };
    const clean = sanitizeValue(dirty, { role: 'user' });

    if (clean.title.includes('===FILE===')) {
      throw new Error(`Top-level not sanitized: ${clean.title}`);
    }
    if (clean.metadata.author.includes('===DELEGATE===')) {
      throw new Error(`Nested not sanitized: ${clean.metadata.author}`);
    }
    if (clean.description !== 'Normal text') {
      throw new Error(`Clean field modified: ${clean.description}`);
    }
  },

  // 5. Array sanitization
  async function test_array_sanitization() {
    const dirty = ['===FILE=== first', 'second', '===GITHUB_PUSH=== third'];
    const clean = sanitizeValue(dirty, { role: 'user' });

    if (!Array.isArray(clean)) {
      throw new Error('Array structure lost');
    }
    if (clean[0].includes('===FILE===')) {
      throw new Error(`Array element 0 not sanitized: ${clean[0]}`);
    }
    if (clean[2].includes('===GITHUB_PUSH===')) {
      throw new Error(`Array element 2 not sanitized: ${clean[2]}`);
    }
    if (clean[1] !== 'second') {
      throw new Error(`Clean element modified: ${clean[1]}`);
    }
  },

  // 6. Assistant role bypass (trusted output)
  async function test_assistant_bypass() {
    const dirty = '===FILE=== important ===DELEGATE===';
    const result = sanitizeValue(dirty, { role: 'assistant' });

    if (result !== dirty) {
      throw new Error(`Assistant output was modified: ${result}`);
    }
  },

  // 7. Non-string primitives pass through
  async function test_primitives_passthrough() {
    if (sanitizeValue(42, { role: 'user' }) !== 42) {
      throw new Error('Number modified');
    }
    if (sanitizeValue(true, { role: 'user' }) !== true) {
      throw new Error('Boolean modified');
    }
    if (sanitizeValue(null, { role: 'user' }) !== null) {
      throw new Error('Null modified');
    }
    if (sanitizeValue(undefined, { role: 'user' }) !== undefined) {
      throw new Error('Undefined modified');
    }
  },

  // 8. Empty string and empty object
  async function test_empty_values() {
    if (sanitizeString('') !== '') {
      throw new Error('Empty string modified');
    }
    const clean = sanitizeValue({}, { role: 'user' });
    if (Object.keys(clean).length !== 0) {
      throw new Error('Empty object modified');
    }
  },

  // 9. isControlMarker detection
  async function test_is_control_marker() {
    if (!isControlMarker('===FILE===')) {
      throw new Error('===FILE=== not detected');
    }
    if (!isControlMarker('===DELEGATE===')) {
      throw new Error('===DELEGATE=== not detected');
    }
    if (isControlMarker('normal text')) {
      throw new Error('False positive on normal text');
    }
    if (isControlMarker(42)) {
      throw new Error('False positive on number');
    }
  },

  // 10. CONTROL_MARKERS export integrity
  async function test_markers_export() {
    if (!Array.isArray(CONTROL_MARKERS)) {
      throw new Error('CONTROL_MARKERS not an array');
    }
    if (CONTROL_MARKERS.length < 5) {
      throw new Error(`Expected ≥5 markers, got ${CONTROL_MARKERS.length}`);
    }
    if (!CONTROL_MARKERS.includes('===FILE===')) {
      throw new Error('Missing ===FILE=== in CONTROL_MARKERS');
    }
  }
];

// ─── Runner ─────────────────────────────────────────────────────────────────
async function runTests() {
  console.log('╔══════════════════════════════════════════════════╗');
  console.log('║   sanitize.mjs — unit tests                      ║');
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
