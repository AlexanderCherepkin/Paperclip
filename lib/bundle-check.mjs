#!/usr/bin/env node
/**
 * bundle-check — отдельный хелпер проверки связей проекта (index.html / styles.css / app.js)
 * и статических антипаттернов (опасный innerHTML / битые локальные пути) без правки lib/validate.mjs.
 */
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';

export class BundleCheckError extends Error {
  constructor(target, message, details = {}) {
    super(message);
    this.name = 'BundleCheckError';
    this.target = target;
    this.details = details;
  }
}

export async function checkJsUnsafeDom(filePath) {
  const content = await fs.readFile(filePath, 'utf8');
  const findings = [];

  // Динамическое присваивание innerHTML / outerHTML через шаблонные строки или конкатенацию
  if (/\.(?:innerHTML|outerHTML)\s*=\s*(?:`[^`]*\$\{|[^;'"\n]+\+)/.test(content)) {
    findings.push('unsafe dynamic innerHTML/outerHTML assignment');
  }

  if (findings.length > 0) {
    throw new BundleCheckError(filePath, `DOM safety check failed: ${findings.join('; ')}`, {
      findings
    });
  }

  return { ok: true };
}

export async function checkWorkspaceLinks(workspaceDir, opts = {}) {
  const { maxDepth = 5 } = opts;
  if (!workspaceDir || !existsSync(workspaceDir)) {
    return { ok: true, checkedFiles: 0, brokenLinks: [] };
  }

  const rootResolved = path.resolve(workspaceDir);
  const collected = [];

  async function walk(dir, depth) {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (['node_modules', '.git', '.wrangler', '.backups'].includes(entry.name)) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath, depth + 1);
      } else if (entry.isFile()) {
        collected.push(fullPath);
      }
    }
  }

  await walk(rootResolved, 0);

  const isExternal = (ref) =>
    !ref ||
    ref.startsWith('#') ||
    ref.startsWith('data:') ||
    ref.startsWith('mailto:') ||
    ref.startsWith('tel:') ||
    /^https?:\/\//i.test(ref);

  const resolveCandidate = (baseFile, rawRef) => {
    const clean = rawRef.split(/[?#]/)[0].trim();
    if (!clean || isExternal(clean)) return null;
    if (clean.startsWith('/')) {
      return path.resolve(rootResolved, clean.replace(/^\/+/, ''));
    }
    return path.resolve(path.dirname(baseFile), clean);
  };

  const brokenLinks = [];

  for (const file of collected) {
    const ext = path.extname(file).toLowerCase();
    if (!['.html', '.js', '.mjs'].includes(ext)) continue;

    const content = await fs.readFile(file, 'utf8');
    const refs = new Set();

    if (ext === '.html') {
      for (const m of content.matchAll(/<link[^>]+href=["']([^"']+)["'][^>]*>/gi)) {
        const rel = (m[0].match(/\brel=["']([^"']+)["']/i)?.[1] || '').toLowerCase();
        if (!rel || rel.includes('stylesheet') || rel.includes('icon') || rel.includes('modulepreload')) {
          refs.add(m[1]);
        }
      }
      for (const m of content.matchAll(/<script[^>]+src=["']([^"']+)["'][^>]*>/gi)) {
        refs.add(m[1]);
      }
    }

    if (ext === '.js' || ext === '.mjs') {
      for (const m of content.matchAll(/\b(?:import|export)\s+(?:[^'"]*?\s+from\s+)?["'](\.[^"']+)["']/g)) {
        refs.add(m[1]);
      }
    }

    for (const ref of refs) {
      const target = resolveCandidate(file, ref);
      if (!target) continue;

      const variants = [
        target,
        `${target}.js`,
        `${target}.mjs`,
        path.join(target, 'index.js'),
        path.join(target, 'index.html')
      ];

      const exists = variants.some((v) => v.startsWith(rootResolved) && existsSync(v));
      if (!exists) {
        brokenLinks.push({
          file: path.relative(rootResolved, file),
          ref,
          expected: path.relative(rootResolved, target)
        });
      }
    }
  }

  if (brokenLinks.length > 0) {
    const summary = brokenLinks.map((b) => `${b.file} -> "${b.ref}"`).join(', ');
    throw new BundleCheckError(workspaceDir, `broken project links: ${summary}`, { brokenLinks });
  }

  return { ok: true, checkedFiles: collected.length, brokenLinks: [] };
}

export async function verifyProjectBundle(workspaceDir, opts = {}) {
  const linkReport = await checkWorkspaceLinks(workspaceDir, opts);
  const rootResolved = path.resolve(workspaceDir);
  const domWarnings = [];

  if (existsSync(rootResolved)) {
    const scanFiles = async (dir) => {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (['node_modules', '.git', '.wrangler', '.backups'].includes(entry.name)) continue;
        const p = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await scanFiles(p);
        } else if (['.js', '.mjs', '.jsx', '.tsx'].includes(path.extname(p).toLowerCase())) {
          try {
            await checkJsUnsafeDom(p);
          } catch (err) {
            if (err instanceof BundleCheckError) {
              domWarnings.push({ file: path.relative(rootResolved, p), message: err.message });
            } else {
              throw err;
            }
          }
        }
      }
    };
    await scanFiles(rootResolved);
  }

  if (opts.strictDom && domWarnings.length > 0) {
    throw new BundleCheckError(
      workspaceDir,
      `unsafe DOM writes found: ${domWarnings.map((d) => `${d.file} (${d.message})`).join('; ')}`,
      { domWarnings }
    );
  }

  return { ...linkReport, domWarnings };
}
