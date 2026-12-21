#!/usr/bin/env node
/**
 * First-step experiment for entry w1-20261221-0001, selected candidate idx=3:
 * "JSON-валидатор через diff парсинга — constraints".
 *
 * The candidate's first_step_30min proposes:
 *   "Написать validateJSON(str), который при ошибке JSON.parse бинарным поиском
 *    находит минимальный невалидный префикс и выводит номер строки/символа;
 *    прогнать 5 битых JSON-строк."
 *
 * We test the proposed binary-search-on-prefix-validity assumption on five
 * broken JSON strings, then show what actually works with Node's built-in
 * position-bearing error message.
 *
 * Pure Node, no dependencies. Run: node <this-file>
 */
import { strict as assert } from 'node:assert';

const cases = [
  {
    name: 'missing closing brace',
    text: '{"a": 1',
    expectation: 'error at the end of the line',
  },
  {
    name: 'trailing comma',
    text: '{"a": 1,}',
    expectation: 'error at the closing brace',
  },
  {
    name: 'raw newline inside string',
    text: '{"a": "line\nbreak"}',
    expectation: 'error at the newline',
  },
  {
    name: 'trailing comma in array',
    text: '{"a": [1, 2,]}',
    expectation: 'error at ]',
  },
  {
    name: 'extra data after value',
    text: '{"a": 1} extra',
    expectation: 'error after the first complete value',
  },
];

function prefixValidity(text) {
  // true = JSON.parse accepts the prefix as a complete JSON value.
  return Array.from({ length: text.length }, (_, i) => {
    try {
      JSON.parse(text.slice(0, i + 1));
      return true;
    } catch {
      return false;
    }
  });
}

/**
 * Binary search for the first invalid prefix, as the candidate asks.
 * It assumes the predicate is monotone (one transition). We run it and record
 * what it returns so the mismatch with the real error position is visible.
 */
function binarySearchFirstInvalidPrefix(text) {
  let lo = 1;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    let valid = true;
    try { JSON.parse(text.slice(0, mid)); } catch { valid = false; }
    if (valid) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

function extractPosition(error) {
  // Node 26 JSON.parse message: "... at position N (line L column C)".
  const match = /at position (\d+)(?: \(line (\d+) column (\d+)\))?/.exec(error.message);
  if (!match) return null;
  const position = Number(match[1]);
  return {
    position,
    line: match[2] ? Number(match[2]) : null,
    column: match[3] ? Number(match[3]) : null,
  };
}

let failures = 0;
for (const item of cases) {
  const pattern = prefixValidity(item.text);
  let error;
  try { JSON.parse(item.text); } catch (caught) { error = caught; }
  assert.ok(error, `${item.name}: must be invalid JSON`);

  const validPrefixes = pattern.map((valid, i) => valid ? i + 1 : null).filter(Boolean);
  const firstInvalid = pattern.indexOf(false) + 1;
  const binary = binarySearchFirstInvalidPrefix(item.text);
  const position = extractPosition(error);
  const inconsistent = pattern.some((valid, i) => i > 0 && valid !== pattern[i - 1]);

  console.log(`\n=== ${item.name} ===`);
  console.log(`input:            ${JSON.stringify(item.text)}`);
  console.log(`prefix validity:  ${pattern.map((v) => v ? 'V' : '.').join('')}  (V = JSON.parse accepts the prefix)`);
  console.log(`valid prefixes:   ${validPrefixes.length ? validPrefixes.join(',') : '(none)'}`);
  console.log(`first invalid:    ${firstInvalid} (${JSON.stringify(item.text.slice(0, firstInvalid))})`);
  console.log(`binary search -> ${binary} (prefix: ${JSON.stringify(item.text.slice(0, binary))})`);
  console.log(`JSON.parse error: ${error.message}`);
  console.log(`actual position:  ${position ? `${position.position} (line ${position.line}, column ${position.column})` : '(message has no position)'}`);
  console.log(`non-monotone?     ${inconsistent ? 'YES' : 'no'}`);
  const matches = Number.isInteger(position?.position) && binary === position.position;
  console.log(
    matches
      ? 'binary search result happens to equal the parser error position (not a general guarantee).'
      : 'binary search result does NOT match the parser error position.'
  );
  ++failures;
}

console.log('\n=== Conclusion ===');
console.log('Prefix validity is not monotone: for {"a": 1} extra the prefixes of length 8 and 9 are valid,');
console.log('then longer prefixes are invalid again; for the other broken inputs all prefixes may be invalid.');
console.log('A binary search on "valid prefix" has no single boundary and cannot locate the parser error.');
console.log('For the first case the binary search returned 7, which happens to equal the parser position,');
console.log('but the predicate gave no evidence: every prefix was invalid, so the loop only returned the end.');
console.log('For the other four cases the returned position is wrong or undefined.');
console.log('The proposed binary-search algorithm is therefore not implementable as written.');
console.log('Node 26 JSON.parse does expose position/line/column in its SyntaxError message.');
console.log('That is a useful fallback diagnostic, but it is not the proposed binary-search mechanism.');
console.log(`Cases checked: ${failures}/5`);
