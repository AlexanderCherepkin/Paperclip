// lib/visual-gate.mjs — Playwright-визуальный гейт по метке/изменённым путям
// Паттерн Папки №4 (storybook-visual.yml) + Инвариант 2 (эталоны через ручное ревью)
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const UI_PATH_REGEX = /\.(html|css|tsx|jsx)$/i;
const VISUAL_LABELS = new Set(['visual', 'ui', 'storybook-visual', 'design-review']);

/**
 * Определяет, нужно ли запускать тяжёлый Playwright-гейт.
 */
export function shouldRunVisualGate({ changedFiles = [], labels = [] } = {}) {
  const hasLabel = labels.some((l) => VISUAL_LABELS.has(String(l).trim().toLowerCase()));
  if (hasLabel) return true;
  return changedFiles.some((f) => UI_PATH_REGEX.test(String(f)));
}

/**
 * Прогон страницы в headless Chromium (@playwright/test):
 * - ловит console.error и pageerror;
 * - проверяет, что body не пустой и имеет ненулевую геометрию;
 * - сохраняет actual.png и сравнивает с baseline.png (если эталона нет — помечает needsHumanReview).
 */
export async function runVisualGate(opts = {}) {
  const {
    url,
    htmlFilePath,
    baselineDir,
    pageName = 'index',
    viewport = { width: 1280, height: 800 }
  } = opts;

  const targetUrl = url || (htmlFilePath ? pathToFileURL(path.resolve(htmlFilePath)).href : null);
  if (!targetUrl) {
    throw new Error('visual-gate requires either url or htmlFilePath');
  }
  if (!baselineDir) {
    throw new Error('visual-gate requires baselineDir');
  }

  await fs.mkdir(baselineDir, { recursive: true });
  const actualPath = path.join(baselineDir, `${pageName}.actual.png`);
  const baselinePath = path.join(baselineDir, `${pageName}.baseline.png`);

  const { chromium } = await import('@playwright/test');
  const browser = await chromium.launch({ headless: true });

  const consoleErrors = [];
  const pageErrors = [];

  try {
    const context = await browser.newContext({ viewport });
    const page = await context.newPage();

    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => {
      pageErrors.push(err.message);
    });

    await page.goto(targetUrl, { waitUntil: 'networkidle', timeout: 30_000 });

    const box = await page.evaluate(() => {
      const rect = document.body?.getBoundingClientRect();
      return {
        width: rect?.width || 0,
        height: rect?.height || 0,
        textLength: (document.body?.innerText || '').trim().length
      };
    });

    await page.screenshot({ path: actualPath, fullPage: true });

    if (pageErrors.length > 0 || consoleErrors.length > 0) {
      return {
        ok: false,
        reason: 'runtime_errors',
        consoleErrors,
        pageErrors,
        actualPath
      };
    }

    if (box.width === 0 || box.height === 0) {
      return {
        ok: false,
        reason: 'empty_layout',
        box,
        actualPath
      };
    }

    const hasBaseline = existsSync(baselinePath);
    if (!hasBaseline) {
      return {
        ok: true,
        needsHumanReview: true,
        status: 'baseline_missing_candidate_saved',
        actualPath,
        baselinePath,
        box
      };
    }

    const [actualBuf, baselineBuf] = await Promise.all([
      fs.readFile(actualPath),
      fs.readFile(baselinePath)
    ]);

    const exactMatch = Buffer.compare(actualBuf, baselineBuf) === 0;
    return {
      ok: true,
      needsHumanReview: !exactMatch,
      exactMatch,
      status: exactMatch ? 'matched_baseline' : 'diff_detected_human_review_required',
      actualPath,
      baselinePath,
      box
    };
  } finally {
    await browser.close().catch(() => {});
  }
}