import fs from 'node:fs/promises';
import path from 'node:path';

const ROOT = process.env.PAPERCLIP_ROOT || process.cwd();
const ENV_PATH = path.join(ROOT, '.env');

const SECRET_SPECS = [
  { name: 'GitHub token',      envKey: 'GITHUB_TOKEN',     prefixes: ['ghp_', 'github_pat_'], minLen: 20, required: true  },
  { name: 'Tavily API key',    envKey: 'TAVILY_API_KEY',   prefixes: ['tvly-'],               minLen: 20, required: true  },
  { name: 'Context7 MCP key',  envKey: 'CONTEXT7_API_KEY', prefixes: ['ctx7sk-', 'ctx7sk_', 'ctx7-', 'ctx7_'], minLen: 10, required: false },
  { name: 'Paperclip API',     envKey: 'PAPERCLIP_TOKEN',  prefixes: ['pc_', 'pk_'],          minLen: 10, required: false },
  { name: 'Railway token',     envKey: 'RAILWAY_TOKEN',    prefixes: ['rlwy_'],               minLen: 20, required: false }
];

function parseEnv(content) {
  const result = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || !line.includes('=')) continue;
    const i = line.indexOf('=');
    const key = line.slice(0, i).trim();
    let value = line.slice(i + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

// G11.3: process.env приоритетнее .env; пустые строки = отсутствие
function resolveSecret(envKey, envFile) {
  const fromProcess = process.env[envKey];
  if (typeof fromProcess === 'string' && fromProcess.trim() !== '') {
    return { value: fromProcess.trim(), source: 'env' };
  }
  const fromFile = envFile[envKey];
  if (typeof fromFile === 'string' && fromFile.trim() !== '') {
    return { value: fromFile.trim(), source: '.env' };
  }
  return { value: null, source: null };
}

async function main() {
  console.log('════════════════════════════════════════════════════');
  console.log('  NEXUS WORKS — Secrets Validator v2 (no leak, G9)');
  console.log('════════════════════════════════════════════════════');
  console.log(`Env file: ${ENV_PATH}`);
  console.log('');

  let envFile = {};
  try {
    const envContent = await fs.readFile(ENV_PATH, 'utf8');
    envFile = parseEnv(envContent);
  } catch (e) {
    console.log(`⚠️  Cannot read ${ENV_PATH}: ${e.message}`);
    console.log('    (Продолжаю — проверю process.env)');
    console.log('');
  }

  let requiredOk = 0;
  let requiredFail = 0;
  let optionalOk = 0;
  let optionalMissing = 0;

  for (const spec of SECRET_SPECS) {
    const { value, source } = resolveSecret(spec.envKey, envFile);
    const present = Boolean(value);
    const len = value ? value.length : 0;
    const prefix = value ? value.slice(0, Math.min(6, len)) : '';
    const prefixOk = spec.prefixes.some(p => value && value.startsWith(p));
    const lenOk = len >= spec.minLen;
    const ok = present && prefixOk && lenOk;

    let status;
    let note;
    if (!present && !spec.required) {
      status = '⏭️  SKIP';
      note = 'not set (optional)';
      optionalMissing++;
    } else if (!present && spec.required) {
      status = '❌ FAIL';
      note = 'REQUIRED but not set (env & .env)';
      requiredFail++;
    } else if (ok) {
      status = '✅ PASS';
      note = `source=${source}, len=${len}, prefix="${prefix}..."`;
      if (spec.required) requiredOk++; else optionalOk++;
    } else {
      status = '❌ FAIL';
      if (!prefixOk) note = `bad prefix (got "${prefix}...", expected one of: ${spec.prefixes.join(', ')})`;
      else note = `too short (${len} < ${spec.minLen})`;
      if (spec.required) requiredFail++;
    }

    console.log(`${status.padEnd(9)} ${spec.name.padEnd(22)} env=${spec.envKey.padEnd(20)} — ${note}`);
  }

  console.log('');
  console.log('════════════════════════════════════════════════════');
  console.log(`  Summary: required=${requiredOk}/${requiredOk + requiredFail}, optional=${optionalOk}/${optionalOk + optionalMissing}`);
  console.log('════════════════════════════════════════════════════');

  if (requiredFail > 0) {
    console.error('\n❌ RESULT: required secrets missing or invalid');
    process.exit(1);
  }
  console.log('\n✅ RESULT: all required secrets valid');
  process.exit(0);
}

main().catch((err) => {
  console.error('Fatal error:', err.message);
  process.exit(1);
});