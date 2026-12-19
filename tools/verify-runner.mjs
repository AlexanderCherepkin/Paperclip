#!/usr/bin/env node
/**
 * Fail-closed verification runner for Nexus Works.
 *
 * Geometry:
 * - manifest is the only list of required checks: tools/verify-manifest.json;
 * - a missing required script, a skipped required check, an unexpected
 *   runner exit code, or a mismatch with the declared evidence is FAIL;
 * - only an executed live tier can produce ALL FACTORY GATES GREEN.
 *
 * Exit codes: 0 = passed, 1 = failed/unverified, 2 = invalid CLI/manifest.
 */
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const MANIFEST_REL = path.join('tools', 'verify-manifest.json');
const DEFAULT_HERMETIC_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_LIVE_TIMEOUT_MS = 15 * 60 * 1000;
const OUTPUT_LIMIT_CHARS = 4_000_000;
const TCP_TIMEOUT_MS = 1500;

const HELP = `Usage: node tools/verify-all.mjs [options]

Modes:
  (default)          Full verification: hermetic steps, then live steps.
  --hermetic         Hermetic steps only. Never claims full acceptance.
  --live             Alias of the default FULL mode.
  --step <id>        Run exactly one manifest step. Never prints a global banner.
  --preflight        Validate the manifest and the existence of all targets.
  --pin              After a FULL pass, record manifest/commit pin under report/verify.
  --root <dir>       Repository root (default: current directory).
  --help             Show this help.

Manifest: <root>/tools/verify-manifest.json
`;

export const EXIT = Object.freeze({ OK: 0, FAIL: 1, USAGE: 2 });

export function parseArgs(argv) {
  const opts = {
    mode: 'full',
    preflight: false,
    pin: false,
    step: null,
    root: process.cwd(),
    help: false,
  };
  let sawHermetic = false;
  let sawLive = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--hermetic') {
      sawHermetic = true;
      opts.mode = 'hermetic';
    } else if (arg === '--live') {
      sawLive = true;
    } else if (arg === '--preflight') {
      opts.preflight = true;
    } else if (arg === '--pin') {
      opts.pin = true;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--step') {
      i += 1;
      if (i >= argv.length || !argv[i] || argv[i].startsWith('--')) {
        throw new Error('--step requires an id');
      }
      opts.step = argv[i];
    } else if (arg.startsWith('--step=')) {
      opts.step = arg.slice('--step='.length);
      if (!opts.step) throw new Error('--step requires an id');
    } else if (arg === '--root') {
      i += 1;
      if (i >= argv.length || !argv[i] || argv[i].startsWith('--')) {
        throw new Error('--root requires a directory');
      }
      opts.root = argv[i];
    } else if (arg.startsWith('--root=')) {
      opts.root = arg.slice('--root='.length);
      if (!opts.root) throw new Error('--root requires a directory');
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }

  if (sawHermetic && sawLive) {
    throw new Error('--hermetic and --live are mutually exclusive');
  }
  if (opts.step && (sawHermetic || sawLive)) {
    throw new Error('--step cannot be combined with --hermetic or --live');
  }
  return opts;
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateExpected(value, label, errors) {
  if (!isObject(value)) {
    errors.push(`${label}: expected must be an object with passed/total`);
    return;
  }
  if (!Number.isInteger(value.passed) || !Number.isInteger(value.total) || value.passed < 0 || value.total < 1 || value.passed > value.total) {
    errors.push(`${label}: expected must contain integers 0 <= passed <= total and total >= 1`);
  }
}

/**
 * Structural validation. Filesystem existence is intentionally checked by
 * --preflight so that a missing file is a verification failure, not a parse error.
 */
export function validateManifest(manifest) {
  const errors = [];
  if (!isObject(manifest)) return ['manifest root must be an object'];
  if (manifest.version !== 2) errors.push('manifest version must be 2');

  if (!isObject(manifest.prereqs)) {
    errors.push('prereqs must be an object');
  } else {
    for (const [key, value] of Object.entries(manifest.prereqs)) {
      if (!isObject(value)) {
        errors.push(`prereqs.${key}: must be an object`);
        continue;
      }
      if (!isNonEmptyString(value.name)) errors.push(`prereqs.${key}: name is required`);
      if (!isNonEmptyString(value.host)) errors.push(`prereqs.${key}: host is required`);
      if (!Number.isInteger(value.port) || value.port < 1 || value.port > 65535) {
        errors.push(`prereqs.${key}: port must be an integer 1..65535`);
      }
    }
  }

  if (!Array.isArray(manifest.steps) || manifest.steps.length === 0) {
    errors.push('steps must be a non-empty array');
    return errors;
  }

  const prereqs = isObject(manifest.prereqs) ? manifest.prereqs : {};
  const ids = new Set();
  for (let i = 0; i < manifest.steps.length; i += 1) {
    const s = manifest.steps[i];
    const label = isObject(s) && isNonEmptyString(s.id) ? `step[${s.id}]` : `steps[${i}]`;
    if (!isObject(s)) {
      errors.push(`${label}: must be an object`);
      continue;
    }
    if (!isNonEmptyString(s.id)) errors.push(`${label}: id is required`);
    else if (ids.has(s.id)) errors.push(`${label}: duplicate id`);
    else ids.add(s.id);
    if (!isNonEmptyString(s.name)) errors.push(`${label}: name is required`);
    if (s.type !== 'hermetic' && s.type !== 'live') errors.push(`${label}: type must be hermetic or live`);
    if (s.required !== true) errors.push(`${label}: required must be true (optional steps are not supported)`);
    if (typeof s.ci_safe !== 'boolean') errors.push(`${label}: ci_safe must be a boolean`);
    if (s.timeoutMs !== undefined && (!Number.isInteger(s.timeoutMs) || s.timeoutMs < 100)) {
      errors.push(`${label}: timeoutMs must be an integer >= 100`);
    }

    if (s.kind === 'syntax') {
      if (s.type !== 'hermetic') errors.push(`${label}: syntax step must be hermetic`);
      if (!Array.isArray(s.targets) || s.targets.length === 0 || s.targets.some((t) => !isNonEmptyString(t))) {
        errors.push(`${label}: targets must be a non-empty array of paths`);
      }
    } else if (s.kind === 'script') {
      if (!isNonEmptyString(s.script)) errors.push(`${label}: script is required`);
      if (s.args !== undefined && (!Array.isArray(s.args) || s.args.some((a) => typeof a !== 'string'))) {
        errors.push(`${label}: args must be an array of strings`);
      }
      const hasExpected = s.expected !== undefined;
      const hasSuccess = Array.isArray(s.successAll) && s.successAll.length > 0;
      if (hasExpected) validateExpected(s.expected, label, errors);
      if (s.successAll !== undefined && (!Array.isArray(s.successAll) || s.successAll.some((x) => !isNonEmptyString(x)))) {
        errors.push(`${label}: successAll must be an array of non-empty strings`);
      }
      if (!hasExpected && !hasSuccess) {
        errors.push(`${label}: script step must declare expected counts or successAll evidence`);
      }
    } else {
      errors.push(`${label}: kind must be syntax or script`);
    }

    if (s.type === 'live') {
      if (!Array.isArray(s.requires) || s.requires.length === 0) {
        errors.push(`${label}: live step must declare requires`);
      } else {
        for (const req of s.requires) {
          if (!isNonEmptyString(req) || !Object.prototype.hasOwnProperty.call(prereqs, req)) {
            errors.push(`${label}: unknown prerequisite ${JSON.stringify(req)}`);
          }
        }
      }
    } else if (s.requires !== undefined && (!Array.isArray(s.requires) || s.requires.length > 0)) {
      errors.push(`${label}: hermetic step must not require live services`);
    }

    if (s.forbid !== undefined) {
      if (!Array.isArray(s.forbid) || s.forbid.some((p) => !isNonEmptyString(p))) {
        errors.push(`${label}: forbid must be an array of non-empty regex strings`);
      } else {
        for (const pattern of s.forbid) {
          try {
            new RegExp(pattern, 'i');
          } catch (err) {
            errors.push(`${label}: invalid forbid regex ${JSON.stringify(pattern)}: ${err.message}`);
          }
        }
      }
    }
  }
  return errors;
}

function loadManifest(root) {
  const manifestPath = path.join(root, MANIFEST_REL);
  if (!existsSync(manifestPath)) {
    throw new Error(`manifest not found: ${MANIFEST_REL}`);
  }
  let raw;
  let manifest;
  try {
    raw = readFileSync(manifestPath, 'utf8');
    manifest = JSON.parse(raw);
  } catch (err) {
    throw new Error(`cannot read manifest: ${err.message}`);
  }
  const errors = validateManifest(manifest);
  if (errors.length > 0) throw new Error(`invalid manifest: ${errors.join('; ')}`);
  return {
    manifest,
    manifestPath,
    manifestSha256: createHash('sha256').update(raw).digest('hex'),
  };
}

function isInsideRoot(root, absolutePath) {
  const rel = path.relative(root, absolutePath);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function resolveInsideRoot(root, relPath) {
  if (!isNonEmptyString(relPath) || path.isAbsolute(relPath)) return null;
  const absolutePath = path.resolve(root, relPath);
  return isInsideRoot(root, absolutePath) ? absolutePath : null;
}

function listFiles(targetPath) {
  if (!existsSync(targetPath)) return [];
  const stat = statSync(targetPath);
  if (stat.isFile()) return [targetPath];
  if (!stat.isDirectory()) return [];
  const files = [];
  for (const entry of readdirSync(targetPath, { withFileTypes: true })) {
    const entryPath = path.join(targetPath, entry.name);
    if (entry.isDirectory()) files.push(...listFiles(entryPath));
    else if (entry.isFile() && /\.(?:m?js)$/.test(entry.name)) files.push(entryPath);
  }
  return files;
}

function createPreflightReport(root, manifest) {
  const errors = [];
  const missing = [];
  if (!manifest.steps.some((s) => s.type === 'hermetic')) errors.push('at least one hermetic step is required');
  if (!manifest.steps.some((s) => s.type === 'live')) errors.push('at least one live step is required for FULL mode');

  for (const step of manifest.steps) {
    if (step.kind === 'syntax') {
      for (const target of step.targets) {
        const absolute = resolveInsideRoot(root, target);
        if (!absolute) missing.push(`${step.id}: target escapes root: ${target}`);
        else if (!existsSync(absolute)) missing.push(`${step.id}: target not found: ${target}`);
      }
    } else {
      const absolute = resolveInsideRoot(root, step.script);
      if (!absolute) missing.push(`${step.id}: script escapes root: ${step.script}`);
      else if (!existsSync(absolute) || !statSync(absolute).isFile()) missing.push(`${step.id}: script not found: ${step.script}`);
    }
  }
  return { ok: errors.length === 0 && missing.length === 0, errors, missing };
}

function printPreflightManifest(report, stepCount) {
  for (const error of report.errors) console.error(`PROBLEM: ${error}`);
  for (const miss of report.missing) console.error(`MISSING: ${miss}`);
  if (!report.ok) {
    console.error('PREFLIGHT FAILED — missing targets are failures, not skips');
    return;
  }
  console.log(`PREFLIGHT OK: ${stepCount} steps, all declared scripts/targets present`);
}

function checkTcp(host, port, timeoutMs = TCP_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

async function checkPrereqs(manifest, steps) {
  const failures = [];
  const needed = new Set();
  for (const step of steps) {
    if (step.type !== 'live') continue;
    for (const requirement of step.requires || []) needed.add(requirement);
  }
  if (needed.size === 0) return failures;

  console.log('▶ Live prerequisites');
  for (const key of [...needed].sort()) {
    const prereq = manifest.prereqs[key];
    const up = await checkTcp(prereq.host, prereq.port);
    console.log(`  ${up ? 'UP' : 'DOWN'} — ${prereq.name} ${prereq.host}:${prereq.port}`);
    if (!up) failures.push({ key, name: prereq.name, host: prereq.host, port: prereq.port });
  }
  return failures;
}

function killProcessTree(child) {
  if (!child || !child.pid) return;
  if (process.platform === 'win32') {
    const result = spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    if (result.error || result.status !== 0) {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    }
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    try { child.kill('SIGKILL'); } catch { /* already gone */ }
  }
}

function runScript(step, root) {
  const scriptPath = resolveInsideRoot(root, step.script);
  if (!scriptPath || !existsSync(scriptPath) || !statSync(scriptPath).isFile()) {
    return Promise.resolve({
      exitCode: 1,
      output: '',
      stdout: '',
      stderr: '',
      timedOut: false,
      outputOverflow: false,
      spawnError: null,
      reasons: [`required script missing: ${step.script}`],
    });
  }

  const timeoutMs = step.timeoutMs ?? (step.type === 'live' ? DEFAULT_LIVE_TIMEOUT_MS : DEFAULT_HERMETIC_TIMEOUT_MS);
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(process.execPath, [scriptPath, ...(step.args || [])], {
        cwd: root,
        env: { ...process.env, NEXUS_VERIFY_RUNNER: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
      });
    } catch (err) {
      resolve({
        exitCode: 1, output: '', stdout: '', stderr: '', timedOut: false, outputOverflow: false,
        spawnError: err.message, reasons: [`spawn failed: ${err.message}`],
      });
      return;
    }

    let stdout = '';
    let stderr = '';
    let capturedChars = 0;
    let timedOut = false;
    let outputOverflow = false;
    let settled = false;

    const finish = (exitCode, spawnError = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode: Number.isInteger(exitCode) ? exitCode : 1,
        output: `${stdout}\n${stderr}`,
        stdout,
        stderr,
        timedOut,
        outputOverflow,
        spawnError,
        reasons: [],
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
    }, timeoutMs);

    const collect = (chunk, stream) => {
      const text = chunk.toString('utf8');
      if (outputOverflow) return;
      const remaining = OUTPUT_LIMIT_CHARS - capturedChars;
      if (remaining <= 0) {
        outputOverflow = true;
        killProcessTree(child);
        return;
      }
      const part = text.slice(0, remaining);
      capturedChars += part.length;
      if (stream === 'stdout') stdout += part;
      else stderr += part;
      if (part.length < text.length) {
        outputOverflow = true;
        killProcessTree(child);
      }
    };

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => collect(chunk, 'stdout'));
    child.stderr.on('data', (chunk) => collect(chunk, 'stderr'));
    child.once('error', (err) => finish(1, err.message));
    child.once('close', (code) => finish(code === null ? 1 : code));
  });
}

function runSyntax(step, root) {
  const files = [];
  const reasons = [];
  for (const target of step.targets) {
    const absolute = resolveInsideRoot(root, target);
    if (!absolute) {
      reasons.push(`syntax target escapes root: ${target}`);
      continue;
    }
    if (!existsSync(absolute)) {
      reasons.push(`syntax target missing: ${target}`);
      continue;
    }
    const found = listFiles(absolute);
    if (found.length === 0) reasons.push(`no syntax files found for target: ${target}`);
    files.push(...found);
  }
  const uniqueFiles = [...new Set(files)].sort();
  let failed = 0;
  let output = '';
  for (const file of uniqueFiles) {
    const result = spawnSync(process.execPath, ['--check', file], {
      cwd: root,
      encoding: 'utf8',
      windowsHide: true,
    });
    if (result.status !== 0) {
      failed += 1;
      output += `SYNTAX FAIL ${path.relative(root, file)}\n${result.stderr || result.stdout || ''}\n`;
    }
  }
  if (uniqueFiles.length === 0) reasons.push('no syntax files found');
  output += `Syntax: ${uniqueFiles.length} files checked, ${failed} failed\n`;
  return {
    exitCode: failed === 0 && reasons.length === 0 ? 0 : 1,
    output,
    stdout: output,
    stderr: '',
    timedOut: false,
    outputOverflow: false,
    spawnError: null,
    counts: { passed: uniqueFiles.length - failed, total: uniqueFiles.length, failed, skipped: 0 },
    reasons,
  };
}

export function extractCounts(output) {
  const candidates = [];
  for (const match of output.matchAll(/(\d+)\s*\/\s*(\d+)\s*(?:[^\r\n]{0,80}?)\bpassed\b/gi)) {
    candidates.push({ index: match.index, passed: Number(match[1]), total: Number(match[2]) });
  }
  for (const match of output.matchAll(/ALL CHECKS PASSED\s*\((\d+)\s*\/\s*(\d+)\)/gi)) {
    candidates.push({ index: match.index, passed: Number(match[1]), total: Number(match[2]) });
  }
  for (const match of output.matchAll(/(?<![/\w])(\d+)\s+passed\b/gi)) {
    candidates.push({ index: match.index, passed: Number(match[1]), total: Number(match[1]) });
  }

  let failed = 0;
  let failedAt = -1;
  for (const match of output.matchAll(/(?<![/\w])(\d+)\s+failed\b/gi)) {
    if (match.index >= failedAt) {
      failedAt = match.index;
      failed = Number(match[1]);
    }
  }

  let skipped = 0;
  let skippedAt = -1;
  for (const match of output.matchAll(/(?<![/\w])(\d+)\s+skipped\b/gi)) {
    if (match.index >= skippedAt) {
      skippedAt = match.index;
      skipped = Number(match[1]);
    }
  }

  if (candidates.length === 0) {
    if (failed > 0) return { passed: 0, total: failed, failed, skipped };
    return null;
  }
  candidates.sort((a, b) => a.index - b.index);
  const last = candidates[candidates.length - 1];
  const total = Math.max(last.total, last.passed + failed);
  return {
    passed: last.passed,
    total,
    failed: Math.max(failed, total - last.passed),
    skipped,
  };
}

function hasSkipEvidence(output) {
  for (const line of output.split(/\r?\n/)) {
    if (/^\s*(?:⏭\uFE0F?|SKIP(?:PED)?)(?=\s|:|$)/i.test(line)) return true;
    if (/\b(?:tests?|checks?|probes?|steps?)\s+skipped\b/i.test(line)) return true;
  }
  for (const match of output.matchAll(/(\d+)\s+skipped\b/gi)) {
    if (Number(match[1]) > 0) return true;
  }
  return false;
}

function assessStep(step, result) {
  const reasons = [...(result.reasons || [])];
  const output = result.output || '';
  const counts = result.counts === undefined ? extractCounts(output) : result.counts;

  if (result.timedOut) {
    const timeoutMs = step.timeoutMs ?? (step.type === 'live' ? DEFAULT_LIVE_TIMEOUT_MS : DEFAULT_HERMETIC_TIMEOUT_MS);
    reasons.push(`timed out after ${timeoutMs}ms`);
  }
  if (result.outputOverflow) reasons.push(`output exceeded ${OUTPUT_LIMIT_CHARS} characters`);
  if (result.spawnError) reasons.push(`spawn failed: ${result.spawnError}`);
  if (result.exitCode !== 0) reasons.push(`exit code ${result.exitCode}`);

  if (hasSkipEvidence(output)) reasons.push('skip evidence in a required step');
  if (counts?.skipped > 0) reasons.push(`${counts.skipped} test(s) skipped`);
  if (counts?.failed > 0) reasons.push(`${counts.failed} test(s) failed`);
  if (counts && counts.passed < 1) reasons.push('no passing tests');
  if (!counts && step.expected) reasons.push('expected numeric evidence, but no test counts were found');

  if (step.expected) {
    if (counts && counts.passed !== step.expected.passed) {
      reasons.push(`expected ${step.expected.passed} passed, got ${counts.passed}`);
    }
    if (counts && counts.total !== step.expected.total) {
      reasons.push(`expected total ${step.expected.total}, got ${counts.total}`);
    }
  }

  for (const marker of step.successAll || []) {
    if (!output.includes(marker)) reasons.push(`missing success evidence: ${marker}`);
  }
  for (const pattern of step.forbid || []) {
    if (new RegExp(pattern, 'i').test(output)) reasons.push(`forbidden output: ${pattern}`);
  }

  return {
    counts: counts || null,
    reasons: [...new Set(reasons)],
    ok: reasons.length === 0,
  };
}

async function executeStep(step, root) {
  const startedAt = Date.now();
  const raw = step.kind === 'syntax' ? runSyntax(step, root) : await runScript(step, root);
  const assessment = assessStep(step, raw);
  return {
    id: step.id,
    name: step.name,
    type: step.type,
    ci_safe: step.ci_safe,
    exitCode: raw.exitCode,
    ok: assessment.ok,
    durationMs: Date.now() - startedAt,
    counts: assessment.counts,
    reasons: assessment.reasons,
    stdout: raw.stdout,
    stderr: raw.stderr,
  };
}

function gitValue(root, args) {
  try {
    return execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trim();
  } catch {
    return null;
  }
}

function safeReportName(startedAt) {
  return `${startedAt.replace(/[:.]/g, '-')}-${process.pid}`;
}

function saveReceipt(root, receipt) {
  const dir = path.join(root, 'report', 'verify');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `verify-${safeReportName(receipt.startedAt)}.json`);
  writeFileSync(file, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
  return file;
}

function buildReceipt({ root, mode, manifestSha256, startedAt, finishedAt, verdict, results, prereqFailures = [] }) {
  const status = gitValue(root, ['status', '--porcelain']);
  return {
    schemaVersion: 1,
    commit: gitValue(root, ['rev-parse', 'HEAD']),
    branch: gitValue(root, ['rev-parse', '--abbrev-ref', 'HEAD']),
    dirty: status === null ? null : status.length > 0,
    mode,
    verdict,
    manifestSha256,
    startedAt,
    finishedAt,
    env: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      osRelease: os.release(),
    },
    results: results.map((r) => ({
      id: r.id,
      name: r.name,
      type: r.type,
      ci_safe: r.ci_safe,
      exitCode: r.exitCode,
      ok: r.ok,
      durationMs: r.durationMs,
      counts: r.counts,
      reasons: r.reasons,
    })),
    prereqFailures,
  };
}

function printResult(result) {
  if (result.stdout) process.stdout.write(result.stdout.endsWith('\n') ? result.stdout : `${result.stdout}\n`);
  if (result.stderr) process.stderr.write(result.stderr.endsWith('\n') ? result.stderr : `${result.stderr}\n`);
  const counts = result.counts ? `, ${result.counts.passed}/${result.counts.total} tests` : '';
  console.log(`→ ${result.ok ? 'PASS' : 'FAIL'} (${(result.durationMs / 1000).toFixed(1)}s${counts})`);
  for (const reason of result.reasons) console.log(`  reason: ${reason}`);
}

function savePin(root, commit, manifestSha256, finishedAt) {
  const dir = path.join(root, 'report', 'verify');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'pinned.json');
  writeFileSync(file, `${JSON.stringify({ commit, manifestSha256, pinnedAt: finishedAt }, null, 2)}\n`, 'utf8');
  return file;
}

export async function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    console.error(`ERROR: ${err.message}\n\n${HELP}`);
    return EXIT.USAGE;
  }
  if (opts.help) {
    console.log(HELP);
    return EXIT.OK;
  }

  const root = path.resolve(opts.root);
  let manifest;
  let manifestPath;
  let manifestSha256;
  try {
    ({ manifest, manifestPath, manifestSha256 } = loadManifest(root));
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    return EXIT.USAGE;
  }

  if (opts.preflight) {
    const report = createPreflightReport(root, manifest);
    printPreflightManifest(report, manifest.steps.length);
    return report.ok ? EXIT.OK : EXIT.FAIL;
  }

  if (opts.step) {
    const step = manifest.steps.find((s) => s.id === opts.step);
    if (!step) {
      console.error(`ERROR: unknown step id: ${opts.step}`);
      return EXIT.USAGE;
    }
    const startedAt = new Date().toISOString();
    const prereqFailures = await checkPrereqs(manifest, [step]);
    if (prereqFailures.length > 0) {
      console.error(`❌ STEP ${step.id}: FAIL — live prerequisite(s) down`);
      const finishedAt = new Date().toISOString();
      const receipt = buildReceipt({ root, mode: 'step', manifestSha256, startedAt, finishedAt, verdict: 'FAIL', results: [], prereqFailures });
      saveReceipt(root, receipt);
      return EXIT.FAIL;
    }
    console.log(`▶ ${step.id} — ${step.name} [${step.type}]`);
    const result = await executeStep(step, root);
    printResult(result);
    console.log(`\nSTEP ${step.id}: ${result.ok ? 'PASS' : 'FAIL'} — this is not a full gate result`);
    const finishedAt = new Date().toISOString();
    const receipt = buildReceipt({ root, mode: 'step', manifestSha256, startedAt, finishedAt, verdict: result.ok ? 'STEP_PASS' : 'FAIL', results: [result] });
    saveReceipt(root, receipt);
    return result.ok ? EXIT.OK : EXIT.FAIL;
  }

  const mode = opts.mode;
  const selectedSteps = mode === 'hermetic' ? manifest.steps.filter((s) => s.type === 'hermetic') : manifest.steps;
  if (mode === 'hermetic' && selectedSteps.length === 0) {
    console.error('❌ VERIFY FAILED: manifest has no hermetic steps');
    return EXIT.FAIL;
  }
  if (mode !== 'hermetic' && !manifest.steps.some((s) => s.type === 'live')) {
    console.error('❌ VERIFY FAILED: manifest declares no live steps; FULL cannot be green');
    return EXIT.FAIL;
  }

  const startedAt = new Date().toISOString();
  const header = mode === 'hermetic' ? 'HERMETIC ONLY' : 'FULL';
  console.log('════════════════════════════════════════════════════');
  console.log(`  NEXUS WORKS — VERIFY (${header}) — fail-closed`);
  console.log('════════════════════════════════════════════════════');

  const prereqFailures = await checkPrereqs(manifest, selectedSteps);
  if (prereqFailures.length > 0) {
    const names = prereqFailures.map((p) => `${p.name}:${p.port}`).join(', ');
    console.error(`❌ VERIFY FAILED: live prerequisites down (${names})`);
    const finishedAt = new Date().toISOString();
    const receipt = buildReceipt({ root, mode, manifestSha256, startedAt, finishedAt, verdict: 'FAIL', results: [], prereqFailures });
    const file = saveReceipt(root, receipt);
    console.log(`Receipt: ${path.relative(root, file)}`);
    return EXIT.FAIL;
  }

  const results = [];
  for (const step of selectedSteps) {
    console.log(`\n▶ ${step.id} — ${step.name} [${step.type}]`);
    const result = await executeStep(step, root);
    printResult(result);
    results.push(result);
    if (!result.ok) break;
  }

  const unfinished = results.length !== selectedSteps.length;
  const failed = results.filter((r) => !r.ok);
  const hermeticResults = results.filter((r) => r.type === 'hermetic');
  const liveResults = results.filter((r) => r.type === 'live');
  const hermeticTotal = selectedSteps.filter((s) => s.type === 'hermetic').length;
  const liveTotal = selectedSteps.filter((s) => s.type === 'live').length;

  let verdict;
  let banner;
  if (failed.length > 0) {
    verdict = 'FAIL';
    banner = `❌ VERIFY FAILED — stopped at ${failed[0].id}`;
  } else if (unfinished) {
    verdict = 'FAIL';
    banner = '❌ VERIFY FAILED — not all selected steps were executed';
  } else if (mode === 'hermetic') {
    verdict = 'HERMETIC_PASS';
    banner = `✅ HERMETIC GATES GREEN — LIVE NOT RUN (${hermeticResults.length}/${hermeticTotal} hermetic)`;
  } else if (liveTotal > 0 && liveResults.length === liveTotal) {
    verdict = 'FULL_PASS';
    banner = `✅ ALL FACTORY GATES GREEN (${hermeticResults.length}/${hermeticTotal} hermetic, ${liveResults.length}/${liveTotal} live)`;
  } else {
    verdict = 'FAIL';
    banner = '❌ VERIFY FAILED — live tier was not fully executed';
  }

  console.log(`\n${'─'.repeat(60)}`);
  for (const r of results) {
    console.log(` ${r.ok ? 'PASS' : 'FAIL'}  ${r.id.padEnd(34)} ${(r.durationMs / 1000).toFixed(1)}s`);
  }
  console.log(`${'─'.repeat(60)}`);
  console.log(banner);

  const finishedAt = new Date().toISOString();
  const receipt = buildReceipt({ root, mode, manifestSha256, startedAt, finishedAt, verdict, results });
  const receiptPath = saveReceipt(root, receipt);
  console.log(`Receipt: ${path.relative(root, receiptPath)}`);

  if (opts.pin) {
    if (verdict === 'FULL_PASS') {
      const pinPath = savePin(root, receipt.commit, manifestSha256, finishedAt);
      console.log(`Pinned: ${path.relative(root, pinPath)}`);
    } else {
      console.log('PIN skipped: a full pass is required');
    }
  }

  return verdict === 'FULL_PASS' || verdict === 'HERMETIC_PASS' ? EXIT.OK : EXIT.FAIL;
}

const isDirect = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isDirect) {
  main(process.argv.slice(2))
    .then((code) => { process.exitCode = code; })
    .catch((err) => {
      console.error('RUNNER ERROR:', err?.stack || err);
      process.exitCode = EXIT.USAGE;
    });
}
