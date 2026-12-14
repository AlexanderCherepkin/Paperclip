import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { redactSecrets } from './cloud-deploy.mjs';

export class WranglerNotFoundError extends Error {
  constructor(binPath) {
    super(`wrangler not found at ${binPath}`);
    this.name = 'WranglerNotFoundError';
    this.path = binPath;
  }
}

export class WranglerError extends Error {
  constructor(command, stderr, exitCode) {
    super(`wrangler ${command} failed with code ${exitCode}: ${stderr}`);
    this.name = 'WranglerError';
    this.command = command;
    this.stderr = stderr;
    this.exitCode = exitCode;
  }
}

export class MiniflareGateError extends Error {
  constructor(message, details = null) {
    super(`miniflare gate failed: ${message}`);
    this.name = 'MiniflareGateError';
    this.details = details;
  }
}

export function getWranglerVersion() {
  return '4.171.0';
}

function getRootDir() {
  return process.env.PAPERCLIP_ROOT || 'C:\\PAPERCLIP';
}

function resolveWranglerRunner() {
  if (process.env.WRANGLER_BIN) {
    return {
      bin: process.env.WRANGLER_BIN,
      isJs: /\.[cm]?js$/i.test(process.env.WRANGLER_BIN)
    };
  }

  const root = getRootDir();
  const jsEntry = path.join(
    root,
    '.wrangler-cli',
    'node_modules',
    'wrangler',
    'bin',
    'wrangler.js'
  );

  if (existsSync(jsEntry)) {
    return { bin: jsEntry, isJs: true };
  }

  const cmdEntry = path.join(
    root,
    '.wrangler-cli',
    'node_modules',
    '.bin',
    'wrangler.cmd'
  );
  return { bin: cmdEntry, isJs: false };
}

function cleanNpmEnv(extraEnv = {}) {
  const env = { ...process.env, ...extraEnv };

  for (const key of Object.keys(env)) {
    if (key.toLowerCase().startsWith('npm_config_')) {
      delete env[key];
    }
  }

  return env;
}

function getSecrets(extraEnv = {}) {
  return [
    process.env.CLOUDFLARE_API_TOKEN,
    extraEnv.CLOUDFLARE_API_TOKEN
  ].filter(Boolean);
}

function runWrangler(args, cwd, extraEnv = {}) {
  const runner = resolveWranglerRunner();

  if (!existsSync(runner.bin)) {
    throw new WranglerNotFoundError(runner.bin);
  }

  const secrets = getSecrets(extraEnv);

  return new Promise((resolve, reject) => {
    const cmd = runner.isJs ? process.execPath : runner.bin;
    const cmdArgs = runner.isJs ? [runner.bin, ...args] : args;

    const child = spawn(cmd, cmdArgs, {
      cwd,
      env: cleanNpmEnv(extraEnv),
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });

    child.once('close', (code, signal) => {
      if (settled) return;
      settled = true;

      const safeErr = redactSecrets(stderr.trim(), secrets);
      const safeOut = redactSecrets(stdout.trim(), secrets);

      if (code === 0) {
        resolve({ stdout: safeOut, stderr: safeErr });
        return;
      }

      const diagnostic = safeErr || safeOut || (signal ? `terminated by ${signal}` : '');
      reject(new WranglerError(args[0] || 'cli', diagnostic, code));
    });
  });
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();

    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;

      server.close((err) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(port);
      });
    });
  });
}

/**
 * Ждёт реального TCP-listen на 127.0.0.1, а не только строки в логах Wrangler.
 * Логи сохраняются для диагностики, если сервер не запустился.
 */
function waitForPagesReady(child, port, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let combinedLogs = '';
    let timer = null;
    let retryTimer = null;
    let pendingSocket = null;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (retryTimer) clearTimeout(retryTimer);
      pendingSocket?.destroy();
      pendingSocket = null;

      child.stdout.off('data', onChunk);
      child.stderr.off('data', onChunk);
      child.off('exit', onExit);
      child.off('error', onError);
    };

    const finishOk = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };

    const finishErr = (message) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(
        `${message}${combinedLogs ? `\nLogs:\n${combinedLogs.trim()}` : ''}`
      ));
    };

    const onChunk = (chunk) => {
      // Не даём диагностическим логам бесконтрольно расти в памяти.
      combinedLogs = (combinedLogs + chunk.toString()).slice(-12000);
    };

    const onExit = (code, signal) => {
      const suffix = signal ? ` (signal ${signal})` : '';
      finishErr(`wrangler pages dev exited early with code ${code}${suffix}`);
    };

    const onError = (err) => {
      finishErr(`wrangler pages dev spawn error: ${err.message}`);
    };

    const checkTcp = () => {
      if (settled) return;

      const socket = net.createConnection({
        host: '127.0.0.1',
        port
      });
      pendingSocket = socket;

      socket.once('connect', () => {
        if (pendingSocket === socket) pendingSocket = null;
        socket.destroy();
        finishOk();
      });

      socket.once('error', () => {
        if (pendingSocket === socket) pendingSocket = null;
        socket.destroy();

        if (!settled) {
          retryTimer = setTimeout(checkTcp, 100);
        }
      });
    };

    child.stdout.on('data', onChunk);
    child.stderr.on('data', onChunk);
    child.once('exit', onExit);
    child.once('error', onError);

    timer = setTimeout(() => {
      finishErr(
        `Local Pages dev server did not bind port ${port} within ${timeoutMs}ms`
      );
    }, timeoutMs);

    // На случай, если процесс успел завершиться до начала проверки.
    if (child.exitCode !== null || child.signalCode !== null) {
      finishErr(
        `wrangler pages dev exited before readiness check (code ${child.exitCode}, signal ${child.signalCode})`
      );
      return;
    }

    checkTcp();
  });
}

function describeErrorChain(error) {
  const parts = [];
  const visited = new Set();
  let current = error;

  while (current && !visited.has(current)) {
    if (typeof current !== 'object') {
      parts.push(String(current));
      break;
    }

    visited.add(current);
    const message = current.message || String(current);
    const code = current.code ? `${current.code}: ` : '';
    if (message) parts.push(`${code}${message}`);
    current = current.cause;
  }

  return parts.join(' <- ') || String(error);
}

async function fetchWithRetry(url, init, retries = 8, delayMs = 300) {
  const attempts = Number.isInteger(retries) && retries > 0 ? retries : 1;
  let lastErr = null;

  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await fetch(url, init);
    } catch (err) {
      lastErr = err;

      if (attempt < attempts - 1) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }

  throw new Error(
    `fetch ${url} failed after ${attempts} attempts: ${describeErrorChain(lastErr)}`,
    { cause: lastErr }
  );
}

/**
 * Resolves a probe against the local Pages dev server.
 * Absolute loopback URLs are redirected to the dynamically selected gate port;
 * otherwise `http://localhost/...` would silently target port 80.
 */
function resolveProbeUrl(probeUrl, baseUrl) {
  const target = new URL(probeUrl || '/', baseUrl);
  const hostname = target.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const isLoopback =
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '::1';

  if (!isLoopback) {
    return target.toString();
  }

  const localTarget = new URL(baseUrl);
  localTarget.pathname = target.pathname;
  localTarget.search = target.search;
  localTarget.hash = target.hash;
  return localTarget.toString();
}

async function stopChildProcess(child, timeoutMs = 5000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  await new Promise((resolve) => {
    let finished = false;
    let timer = null;

    const finish = () => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      child.off('close', finish);
      resolve();
    };

    child.once('close', finish);

    try {
      child.kill('SIGTERM');
    } catch {
      finish();
      return;
    }

    timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGKILL');
        } catch {
          // Процесс уже мог завершиться между проверкой и kill().
        }
      }
      finish();
    }, timeoutMs);
  });
}

export async function verify(deploymentPath) {
  await runWrangler(['deploy', '--dry-run'], deploymentPath);
}

/**
 * Локальный гейт до деплоя на Cloudflare:
 * 1) Собирает Pages Functions через `wrangler pages functions build`;
 * 2) Поднимает `wrangler pages dev` на 127.0.0.1 и прогоняет HTTP-пробы;
 * 3) Всегда останавливает дочерний процесс и ожидает его завершения.
 */
export async function verifyMiniflare(deploymentPath, opts = {}) {
  const {
    probes = [],
    bindings = {},
    compatibilityDate = '2026-12-01'
  } = opts;

  const functionsDir = path.join(deploymentPath, 'functions');
  const tempDir = path.join(deploymentPath, '.wrangler', 'miniflare-gate');
  let builtWorkerPath = opts.workerPath || null;

  if (!builtWorkerPath && existsSync(functionsDir)) {
    await fs.mkdir(tempDir, { recursive: true });
    builtWorkerPath = path.join(tempDir, 'functions-worker.mjs');

    try {
      await runWrangler(
        [
          'pages',
          'functions',
          'build',
          functionsDir,
          '--outfile',
          builtWorkerPath,
          '--compatibility-date',
          compatibilityDate
        ],
        deploymentPath
      );
    } catch (err) {
      throw new MiniflareGateError(
        `Pages Functions build failed: ${err.message}`,
        err
      );
    }
  }

  if (!builtWorkerPath || !existsSync(builtWorkerPath)) {
    throw new MiniflareGateError(
      `No Pages Functions (functions/) or workerPath found in ${deploymentPath}`
    );
  }

  const runner = resolveWranglerRunner();
  if (!existsSync(runner.bin)) {
    throw new WranglerNotFoundError(runner.bin);
  }

  const port = await findFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const bindingArgs = [];

  for (const [key, value] of Object.entries(bindings)) {
    bindingArgs.push('--binding', `${key}=${String(value)}`);
  }

  const pagesArgs = [
    'pages',
    'dev',
    deploymentPath,
    '--ip',
    '127.0.0.1',
    '--port',
    String(port),
    '--compatibility-date',
    compatibilityDate,
    ...bindingArgs
  ];

  const command = runner.isJs ? process.execPath : runner.bin;
  const commandArgs = runner.isJs ? [runner.bin, ...pagesArgs] : pagesArgs;

  const child = spawn(command, commandArgs, {
    cwd: deploymentPath,
    env: cleanNpmEnv(),
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe']
  });

  const results = [];

  try {
    await waitForPagesReady(child, port, 30000);

    for (const probe of probes) {
      const method = probe.method || 'GET';
      const targetUrl = resolveProbeUrl(probe.url || '/', baseUrl);
      let response;

      try {
        response = await fetchWithRetry(targetUrl, {
          method,
          headers: probe.headers || {},
          body: probe.body
        });
      } catch (err) {
        throw new MiniflareGateError(
          `Probe ${method} ${probe.url || '/'} request failed: ${err.message}`,
          { probe, cause: err }
        );
      }

      const body = await response.text();

      if (
        probe.expectedStatus !== undefined &&
        probe.expectedStatus !== null &&
        response.status !== probe.expectedStatus
      ) {
        throw new MiniflareGateError(
          `Probe ${method} ${probe.url || '/'} expected HTTP ${probe.expectedStatus}, got ${response.status}: ${body}`,
          { probe, status: response.status, body }
        );
      }

      if (
        probe.assertBodyIncludes !== undefined &&
        probe.assertBodyIncludes !== null &&
        !body.includes(probe.assertBodyIncludes)
      ) {
        throw new MiniflareGateError(
          `Probe ${method} ${probe.url || '/'} body missing "${probe.assertBodyIncludes}", got: ${body}`,
          { probe, status: response.status, body }
        );
      }

      results.push({
        url: targetUrl,
        method,
        status: response.status,
        body
      });
    }

    return { ok: true, results };
  } catch (err) {
    if (err instanceof MiniflareGateError) {
      throw err;
    }

    throw new MiniflareGateError(
      describeErrorChain(err),
      err
    );
  } finally {
    await stopChildProcess(child);
  }
}

export async function deployCloudflarePages(deploymentPath, opts = {}) {
  const {
    projectName,
    outDir = '.',
    probes = [],
    bindings = {},
    compatibilityDate = '2026-12-01',
    apiToken = process.env.CLOUDFLARE_API_TOKEN,
    accountId = process.env.CLOUDFLARE_ACCOUNT_ID
  } = opts;

  if (!projectName) {
    throw new WranglerError('pages', 'projectName is required', 1);
  }

  if (!apiToken) {
    throw new WranglerError(
      'pages',
      'CLOUDFLARE_API_TOKEN is missing in environment',
      1
    );
  }

  if (existsSync(path.join(deploymentPath, 'functions'))) {
    await verifyMiniflare(deploymentPath, {
      probes,
      bindings,
      compatibilityDate
    });
  }

  const targetDir = path.resolve(deploymentPath, outDir);

  return runWrangler(
    ['pages', 'deploy', targetDir, '--project-name', projectName],
    deploymentPath,
    {
      CLOUDFLARE_API_TOKEN: apiToken,
      ...(accountId && { CLOUDFLARE_ACCOUNT_ID: accountId })
    }
  );
}
