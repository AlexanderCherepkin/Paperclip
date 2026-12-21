#!/usr/bin/env node
/**
 * reduce.mjs — project the append-only W1 context ledger to its active state.
 *
 * Usage:
 *   node w1/reduce.mjs
 *   node w1/reduce.mjs --file w1/context-ledger.jsonl
 *   node w1/reduce.mjs --at 2026-12-21T22:15:00Z
 *   node w1/reduce.mjs --json
 *
 * Record shapes:
 *   {id,type:"assertion"|"preference",key,value,session,ts}
 *   {id,type:"retraction",ref_id,reason,session,ts}
 *
 * Reducer rules: ids are unique; a retraction may only point to an earlier
 * assertion or preference; a record can be retracted once; after retractions
 * are removed, active keys must be unique. A later assertion for the same key
 * therefore requires an explicit retraction of the old assertion first.
 */
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const USAGE = [
  'Usage: node w1/reduce.mjs [--file <ledger.jsonl>] [--at <ISO>] [--json]',
  '',
  '  --file <path>  ledger to reduce (default: w1/context-ledger.jsonl)',
  '  --at <ISO>     state after records with ts <= ISO; default: latest state',
  '  --json         machine-readable output',
  '  --help         show this help',
].join('\n');

let ledgerPath = join(SCRIPT_DIR, 'context-ledger.jsonl');
let at = null;
let asJson = false;
const argv = process.argv.slice(2);

function fail(message) {
  console.error(`reduce.mjs: ${message}`);
  process.exit(1);
}

for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i];
  if (arg === '--help' || arg === '-h') {
    console.log(USAGE);
    process.exit(0);
  } else if (arg === '--json') {
    asJson = true;
  } else if (arg === '--file' || arg === '--at') {
    const value = argv[i + 1];
    if (!value) fail(`${arg} requires a value`);
    i += 1;
    if (arg === '--file') ledgerPath = resolve(value);
    else {
      const ms = Date.parse(value);
      if (Number.isNaN(ms)) fail(`invalid --at: ${value}`);
      at = { value, ms };
    }
  } else {
    fail(`unknown argument: ${arg}\n${USAGE}`);
  }
}

function validateRecord(rec, lineNo) {
  const atLine = `line ${lineNo}`;
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) fail(`${atLine}: record must be an object`);
  if (!Number.isInteger(rec.id) || rec.id < 1) fail(`${atLine}: id must be a positive integer`);
  if (!['assertion', 'preference', 'retraction'].includes(rec.type)) {
    fail(`${atLine}: type must be assertion, preference or retraction`);
  }
  if (typeof rec.session !== 'string' || rec.session.trim() === '') fail(`${atLine}: missing session`);
  if (typeof rec.ts !== 'string' || Number.isNaN(Date.parse(rec.ts))) fail(`${atLine}: invalid ts`);
  if (rec.type === 'retraction') {
    if (!Number.isInteger(rec.ref_id)) fail(`${atLine}: retraction needs integer ref_id`);
    if (typeof rec.reason !== 'string' || rec.reason.trim() === '') fail(`${atLine}: retraction needs reason`);
  } else {
    if (typeof rec.key !== 'string' || rec.key.trim() === '') fail(`${atLine}: missing key`);
    if (!Object.prototype.hasOwnProperty.call(rec, 'value') || rec.value === null || rec.value === undefined) {
      fail(`${atLine}: missing value`);
    }
  }
}

let text;
try {
  text = readFileSync(ledgerPath, 'utf8');
} catch (error) {
  fail(`cannot read ${ledgerPath}: ${error.message}`);
}

const all = [];
const lines = text.split(/\r?\n/);
for (let i = 0; i < lines.length; i += 1) {
  if (lines[i].trim() === '') continue;
  let rec;
  try {
    rec = JSON.parse(lines[i]);
  } catch (error) {
    fail(`line ${i + 1}: invalid JSON (${error.message})`);
  }
  validateRecord(rec, i + 1);
  all.push(rec);
}

const selected = at ? all.filter((rec) => Date.parse(rec.ts) <= at.ms) : all;
const byId = new Map();
const retracted = new Map();
for (const rec of selected) {
  if (byId.has(rec.id)) fail(`duplicate journal id: ${rec.id}`);
  if (rec.type === 'retraction') {
    const target = byId.get(rec.ref_id);
    if (!target) fail(`record ${rec.id}: retraction references unknown or later id ${rec.ref_id}`);
    if (target.type === 'retraction') fail(`record ${rec.id}: a retraction cannot retract a retraction`);
    if (retracted.has(target.id)) fail(`record ${rec.id}: id ${target.id} was already retracted by ${retracted.get(target.id).id}`);
    retracted.set(target.id, rec);
  }
  byId.set(rec.id, rec);
}

const active = [...byId.values()].filter(
  (rec) => (rec.type === 'assertion' || rec.type === 'preference') && !retracted.has(rec.id)
);
const activeKeys = new Map();
for (const rec of active) {
  const key = `${rec.type}\u0000${rec.key}`;
  const prev = activeKeys.get(key);
  if (prev) {
    fail(`duplicate active ${rec.type} key "${rec.key}" (ids ${prev.id} and ${rec.id}); retract the old one first`);
  }
  activeKeys.set(key, rec);
}

const assertions = active.filter((rec) => rec.type === 'assertion');
const preferences = active.filter((rec) => rec.type === 'preference');
const retractionList = [...retracted.entries()].map(([id, rec]) => ({
  target_id: id,
  retracted_by: rec.id,
  reason: rec.reason,
  ts: rec.ts,
}));

const publicRecord = (rec) => ({ id: rec.id, key: rec.key, value: rec.value, session: rec.session, ts: rec.ts });

if (asJson) {
  console.log(JSON.stringify({
    ledger: ledgerPath,
    at: at ? at.value : null,
    records_considered: selected.length,
    records_total: all.length,
    active_assertions: assertions.map(publicRecord),
    active_preferences: preferences.map(publicRecord),
    retracted: retractionList,
  }, null, 2));
} else {
  const where = at ? `state at ${at.value}` : 'current state';
  console.log(`${where}: ${ledgerPath} (${selected.length} of ${all.length} journal lines)`);
  console.log(`active assertions: ${assertions.length}; active preferences: ${preferences.length}; retracted: ${retracted.size}`);
  if (assertions.length > 0) {
    console.log('\nASSERTIONS (current)');
    for (const rec of assertions) {
      console.log(`  [${rec.id}] ${rec.key} = ${typeof rec.value === 'string' ? rec.value : JSON.stringify(rec.value)}`);
    }
  }
  if (preferences.length > 0) {
    console.log('\nPREFERENCES (current)');
    for (const rec of preferences) {
      console.log(`  [${rec.id}] ${rec.key} = ${typeof rec.value === 'string' ? rec.value : JSON.stringify(rec.value)}`);
    }
  }
  if (retractionList.length > 0) {
    console.log('\nRETRACTED');
    for (const item of retractionList) {
      console.log(`  [${item.target_id}] by [${item.retracted_by}]: ${item.reason}`);
    }
  }
}
