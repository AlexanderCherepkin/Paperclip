#!/usr/bin/env node
/**
 * inventory-env.mjs — READ-ONLY инвентаризация секретов (инвариант №4 / R11).
 * НИКОГДА не печатает значения: только ИМЯ, STATE, LEN, PREFIX(8), CLASS.
 * Скан .env*, .backups/, report/, workspace/MEMORY.md — только counts.
 * Exit: 0 = чисто, 1 = ACTION REQUIRED.
 */
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

function argVal(flag, def) { const i = process.argv.indexOf(flag); return i > 0 && process.argv[i + 1] ? path.resolve(process.argv[i + 1]) : def; }
const root = argVal('--root', process.cwd());
const envPath = argVal('--file', path.join(root, '.env'));

const KNOWN = ['GITHUB_TOKEN', 'RAILWAY_TOKEN', 'CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID', 'COMPOSIO_API_KEY', 'SUPABASE_URL', 'SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY', 'CONTEXT7_API_KEY', 'TAVILY_API_KEY'];
const NEW_CLOUD = ['OPENROUTER_API_KEY', 'DEEPSEEK_API_KEY'];
const PATTERNS = [
  ['ghp_', /ghp_[A-Za-z0-9]{30,}/g],
  ['github_pat_', /github_pat_[A-Za-z0-9_]{30,}/g],
  ['sk-', /sk-[A-Za-z0-9_-]{20,}/g],
  ['tvly-', /tvly-[A-Za-z0-9-]{10,}/g],
  ['JWT(eyJ)', /eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}/g]
];
const SKIP_EXT = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.pdf', '.zip', '.gz', '.7z', '.exe', '.dll', '.node', '.pack', '.idx', '.mp4', '.woff', '.woff2', '.ttf', '.ico'];
const SKIP_DIRS = ['node_modules', '.git'];

let action = false;
console.log('ENV INVENTORY — значения НЕ печатаются (в чат можно только эту таблицу)\n');
if (!existsSync(envPath)) {
  console.log('NOTE: ' + envPath + ' не найден');
} else {
  const lines = readFileSync(envPath, 'utf8').split(/\r?\n/);
  console.log('KEY'.padEnd(28) + 'STATE'.padEnd(7) + 'LEN'.padEnd(6) + 'PREFIX'.padEnd(12) + 'CLASS');
  let count = 0;
  for (const line of lines) {
    if (/^\s*#/.test(line) || !line.trim()) continue;
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    const name = m[1];
    let v = m[2].trim();
    if ((v[0] === '"' && v[v.length - 1] === '"') || (v[0] === "'" && v[v.length - 1] === "'")) v = v.slice(1, -1);
    const state = v.length ? 'SET' : 'EMPTY';
    if (v.length) action = true;
    const cls = KNOWN.indexOf(name) >= 0 ? 'KNOWN(store)' : (NEW_CLOUD.indexOf(name) >= 0 ? 'NEW(no store!)' : 'UNKNOWN');
    const prefix = v.length ? (v.slice(0, 8) + (v.length > 8 ? '…' : '')) : '—';
    console.log(name.padEnd(28) + state.padEnd(7) + String(v.length).padEnd(6) + prefix.padEnd(12) + cls);
    count++;
  }
  if (!count) console.log('(пусто)');
}

function* walk(dir) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (SKIP_DIRS.indexOf(e.name) < 0) yield* walk(p); }
    else if (e.isFile()) yield p;
  }
}
const targets = [];
readdirSync(root).filter(function (f) { return /^\.env/.test(f); }).forEach(function (f) { targets.push(path.join(root, f)); });
['.backups', 'report'].forEach(function (d) { const p = path.join(root, d); if (existsSync(p)) for (const f of walk(p)) targets.push(f); });
const mem = path.join(root, 'workspace', 'MEMORY.md');
if (existsSync(mem)) targets.push(mem);

console.log('\nTOKEN-PATTERN SCAN (файл -> только количество совпадений):');
let hits = 0, scanned = 0;
for (const p of targets) {
  if (SKIP_EXT.indexOf(path.extname(p).toLowerCase()) >= 0) continue;
  let st;
  try { st = statSync(p); } catch (e) { continue; }
  if (st.size > 5 * 1024 * 1024) { console.log('  SKIP(>5MB) ' + path.relative(root, p)); continue; }
  let text;
  try { text = readFileSync(p, 'utf8'); } catch (e) { continue; }
  scanned++;
  const found = [];
  for (const pair of PATTERNS) { const n = (text.match(pair[1]) || []).length; if (n) found.push(pair[0] + '=' + n); }
  if (found.length) { hits++; action = true; console.log('  HIT ' + path.relative(root, p) + '  [' + found.join(', ') + ']'); }
  if (scanned >= 2000) { console.log('  (лимит 2000 файлов)'); break; }
}
if (!hits) console.log('  чисто (' + scanned + ' файлов просканировано)');
console.log('\nVERDICT: ' + (action ? 'ACTION REQUIRED — есть SET-ключи/паттерны; ротация по плану G12.1 (отзыв старого ТОЛЬКО после PASS нового)' : 'CLEAN'));
process.exitCode = action ? 1 : 0;