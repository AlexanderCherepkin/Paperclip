#!/usr/bin/env node
/**
 * validate — многоуровневая валидация кода и сборки с циклами самоисправления.
 *
 * Уровни:
 * - Дешёвые (всегда): .js/.mjs (node --check), .py (py_compile), .css (скобки/непустота),
 *   .json (JSON.parse), .html (структура тегов)
 * - Дизайн-гейт (по скиллу design-guide): OKLCH вместо raw #hex, запрет тяжёлых теней/радиусов
 * - Средние (по типу проекта): vite build / npm run build при наличии package.json
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

export class ValidationError extends Error {
  constructor(file, msg, details) {
    super(msg);
    this.name = 'ValidationError';
    this.file = file;
    this.details = details;
  }
}

export async function validateJs(filePath) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--check', filePath], { stdio: 'pipe' });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('close', (code) => {
      if (code === 0) resolve({ valid: true });
      else
        reject(
          new ValidationError(filePath, `syntax error: ${stderr.trim()}`, {
            exitCode: code,
            stderr
          })
        );
    });
    child.on('error', (err) =>
      reject(new ValidationError(filePath, `spawn failed: ${err.message}`, err))
    );
  });
}

export async function validatePython(filePath) {
  const candidates =
    process.platform === 'win32'
      ? [
          { cmd: 'python', args: ['-B', '-m', 'py_compile', filePath] },
          { cmd: 'py', args: ['-3', '-B', '-m', 'py_compile', filePath] }
        ]
      : [{ cmd: 'python3', args: ['-B', '-m', 'py_compile', filePath] }];

  let lastErr = null;
  for (const { cmd, args } of candidates) {
    try {
      return await new Promise((resolve, reject) => {
        const child = spawn(cmd, args, { stdio: 'pipe' });
        let stderr = '';
        child.stderr.on('data', (chunk) => {
          stderr += chunk.toString();
        });
        child.on('close', (code) => {
          if (code === 0) resolve({ valid: true });
          else
            reject(
              new ValidationError(filePath, `python syntax error: ${stderr.trim()}`, {
                exitCode: code,
                stderr
              })
            );
        });
        child.on('error', (err) => reject(err));
      });
    } catch (err) {
      if (err instanceof ValidationError) throw err;
      lastErr = err;
    }
  }
  throw new ValidationError(
    filePath,
    `python interpreter unavailable: ${lastErr?.message || 'not found'}`,
    lastErr
  );
}

export async function validateCss(filePath) {
  const content = await fs.promises.readFile(filePath, 'utf8');
  if (!content.trim()) throw new ValidationError(filePath, 'CSS file is empty');

  // Удаляем комментарии /* ... */ чтобы скобки внутри комментариев не ломали баланс
  const stripped = content.replace(/\/\*[\s\S]*?\*\//g, '');
  let depth = 0;
  for (let i = 0; i < stripped.length; i++) {
    if (stripped[i] === '{') depth++;
    else if (stripped[i] === '}') depth--;
    if (depth < 0) {
      throw new ValidationError(filePath, `unmatched closing brace at position ${i}`, {
        position: i
      });
    }
  }
  if (depth !== 0) {
    throw new ValidationError(filePath, `unmatched braces: ${depth} unclosed`, {
      unclosed: depth
    });
  }

  return { valid: true, size: content.length };
}

export async function validateJson(filePath) {
  const content = await fs.promises.readFile(filePath, 'utf8');
  try {
    JSON.parse(content);
    return { valid: true, size: content.length };
  } catch (err) {
    throw new ValidationError(filePath, `JSON parse error: ${err.message}`, err);
  }
}

export async function validateHtml(filePath) {
  const content = await fs.promises.readFile(filePath, 'utf8');
  if (!content.trim()) throw new ValidationError(filePath, 'HTML file is empty');

  const hasHtml = /<html[^>]*>/i.test(content) && /<\/html>/i.test(content);
  if (!hasHtml) throw new ValidationError(filePath, 'missing <html>...</html> tags');

  return { valid: true, size: content.length };
}

/**
 * Дизайн-гейт (паттерн codemod-runner / paperclip-design-guide):
 * проверяет использование OKLCH-токенов вместо произвольных hex-цветов,
 * запрет тяжёлых теней (shadow-md/lg/xl/2xl) и скруглений (rounded-2xl/3xl).
 */
export async function validateDesignTokens(filePath) {
  const content = await fs.promises.readFile(filePath, 'utf8');
  const violations = [];

  // Ищем hex-цвета (#RGB, #RRGGBB, #RRGGBBAA), исключая url(#id) и комментарии
  const clean = content
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/url\(\s*#[^)]+\)/gi, '');

  const hexMatches = clean.match(/(?:^|[\s:,(])#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b/g);
  if (hexMatches && hexMatches.length > 0) {
    violations.push(
      `forbidden raw hex colors (${hexMatches.map((s) => s.trim()).join(', ')}) — use oklch() or design tokens`
    );
  }

  const shadowMatches = clean.match(/\bshadow-(?:md|lg|xl|2xl)\b/g);
  if (shadowMatches && shadowMatches.length > 0) {
    violations.push(`forbidden heavy shadows (${[...new Set(shadowMatches)].join(', ')})`);
  }

  const radiusMatches = clean.match(/\brounded-(?:2xl|3xl)\b/g);
  if (radiusMatches && radiusMatches.length > 0) {
    violations.push(`forbidden oversized border-radius (${[...new Set(radiusMatches)].join(', ')})`);
  }

  if (violations.length > 0) {
    throw new ValidationError(filePath, `design-gate violations: ${violations.join('; ')}`, {
      violations
    });
  }

  return { valid: true };
}

export async function validate(filePath, opts = {}) {
  const ext = path.extname(filePath).toLowerCase();
  let res;
  switch (ext) {
    case '.js':
    case '.mjs':
      res = await validateJs(filePath);
      break;
    case '.py':
      res = await validatePython(filePath);
      break;
    case '.css':
      res = await validateCss(filePath);
      break;
    case '.json':
      res = await validateJson(filePath);
      break;
    case '.html':
      res = await validateHtml(filePath);
      break;
    case '.tsx':
    case '.jsx': {
      const content = await fs.promises.readFile(filePath, 'utf8');
      if (!content.trim()) throw new ValidationError(filePath, 'Component file is empty');
      res = { valid: true, size: content.length };
      break;
    }
    default:
      throw new ValidationError(filePath, `unsupported file type: ${ext}`);
  }

  if (opts.designGate && ['.css', '.html', '.tsx', '.jsx'].includes(ext)) {
    await validateDesignTokens(filePath);
  }

  return res;
}

export async function validateWithRetry(filePath, fixer, maxRetries = 2, opts = {}) {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await validate(filePath, opts);
    } catch (err) {
      if (attempt === maxRetries) throw err;
      if (typeof fixer !== 'function') throw err;
      await fixer(filePath, err, attempt + 1);
    }
  }
}

/**
 * Средний гейт по типу проекта: запускает build (Vite / npm run build),
 * если в директории проекта есть package.json со скриптом build.
 */
export async function runBuildGate(projectDir, opts = {}) {
  const { timeoutMs = 120_000 } = opts;
  const pkgPath = path.join(projectDir, 'package.json');

  if (!fs.existsSync(pkgPath)) {
    return { ran: false, reason: 'no package.json' };
  }

  let pkg;
  try {
    pkg = JSON.parse(await fs.promises.readFile(pkgPath, 'utf8'));
  } catch (err) {
    throw new ValidationError(pkgPath, `invalid package.json: ${err.message}`, err);
  }

  if (!pkg?.scripts?.build) {
    return { ran: false, reason: 'no build script in package.json' };
  }

  const cleanEnv = { ...process.env };
  for (const key of Object.keys(cleanEnv)) {
    if (key.toLowerCase().startsWith('npm_config_')) {
      delete cleanEnv[key];
    }
  }

  const isWin = process.platform === 'win32';
  const spawnCmd = isWin ? (process.env.ComSpec || 'cmd.exe') : 'npm';
  const spawnArgs = isWin ? ['/d', '/s', '/c', 'npm.cmd run build'] : ['run', 'build'];

  return new Promise((resolve, reject) => {
    const child = spawn(spawnCmd, spawnArgs, {
      cwd: projectDir,
      env: cleanEnv,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new ValidationError(projectDir, `build timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve({ ran: true, command: 'npm run build', stdout: stdout.trim() });
      } else {
        reject(
          new ValidationError(
            projectDir,
            `build failed with exit code ${code}: ${(stderr || stdout).trim()}`,
            { exitCode: code, stderr, stdout }
          )
        );
      }
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(new ValidationError(projectDir, `build spawn error: ${err.message}`, err));
    });
  });
}