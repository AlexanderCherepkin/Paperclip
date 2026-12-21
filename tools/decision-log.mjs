#!/usr/bin/env node
/**
 * decision-log.mjs — W1 first step for 0002/4
 * Writes .decision-log/<head-sha>.json for changed files vs --base.
 * Usage: node tools/decision-log.mjs --base main
 */
import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const sh = (c) => execSync(c, { cwd: REPO, encoding: 'utf8' }).trim();

const baseIdx = process.argv.indexOf('--base');
const base = baseIdx >= 0 ? process.argv[baseIdx + 1] : 'origin/main';

const head = sh('git rev-parse HEAD');
const branch = sh('git rev-parse --abbrev-ref HEAD');
const changedRaw = sh(`git diff --name-only ${base}...HEAD`);
const changed = changedRaw ? changedRaw.split('\n').filter(Boolean) : [];

if (changed.length === 0) {
  console.log(`decision-log: no changed files vs ${base}`);
  process.exit(0);
}

const files = changed.map((f) => {
  const abs = join(REPO, f);
  if (!existsSync(abs)) return { path: f, missing: true };
  const buf = readFileSync(abs);
  return {
    path: f,
    sha256: createHash('sha256').update(buf).digest('hex'),
    size: buf.length,
  };
});

const log = {
  schema: 'decision-log/v1',
  generated_at: new Date().toISOString(),
  base,
  head,
  branch,
  files,
};

const outDir = join(REPO, '.decision-log');
if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true });
const outPath = join(outDir, `${head.slice(0, 12)}.json`);
writeFileSync(outPath, JSON.stringify(log, null, 2) + '\n', 'utf8');

console.log(`decision-log written: ${outPath}`);
console.log(`files: ${files.length}`);
console.log(`next: git add .decision-log && git commit -m "decision-log: <branch>"`);
