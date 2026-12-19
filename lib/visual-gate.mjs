// lib/visual-gate.mjs — Playwright-визуальный гейт + Vision QA (G8.2.1)
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const UI_PATH_REGEX = /\.(html|css|tsx|jsx)$/i;
const VISUAL_LABELS = new Set(['visual', 'ui', 'storybook-visual', 'design-review', 'vision-qa']);

export const DEFAULT_IMAGE_MIN_TOKENS = 1024;
export const DEFAULT_VIEWPORTS = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'mobile', width: 390, height: 844 }
];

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
 * - проверяет ненулевую геометрию и отсутствие горизонтального переполнения;
 * - сохраняет actual.png и сравнивает с baseline.png.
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
      const docEl = document.documentElement;
      const scrollWidth = docEl ? docEl.scrollWidth : 0;
      const clientWidth = docEl ? docEl.clientWidth : 0;
      return {
        width: rect?.width || 0,
        height: rect?.height || 0,
        textLength: (document.body?.innerText || '').trim().length,
        scrollWidth,
        clientWidth,
        overflowX: Math.max(0, scrollWidth - clientWidth)
      };
    });

    await page.screenshot({ path: actualPath, fullPage: true });

    if (pageErrors.length > 0 || consoleErrors.length > 0) {
      return {
        ok: false,
        reason: 'runtime_errors',
        consoleErrors,
        pageErrors,
        actualPath,
        box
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

/**
 * Формирует мультимодальные сообщения для VLM с бюджетом --image-min-tokens 1024.
 */
export function buildVisionMessages({
  screenshots = [],
  layoutMetrics = {},
  imageMinTokens = DEFAULT_IMAGE_MIN_TOKENS,
  includeTokenHint = true
} = {}) {
  const systemPrompt = [
    'You are Vision-QA Reviewer for Atlas-CSS in Nexus Works.',
    'Inspect the rendered desktop (1280x800) and mobile (390x844) screenshots carefully.',
    'Check for: (1) overlapping text/cards or clipped elements, (2) broken/missing CSS styling, (3) severe contrast/readability defects, (4) broken grid alignment.',
    'Respond strictly starting with either:',
    'VERDICT: PASS',
    'or',
    'VERDICT: CHANGES_REQUESTED',
    'Followed by 1-4 concise bullet points of concrete CSS findings.'
  ].join('\n');

  const userContent = [
    {
      type: 'text',
      text: `Review these rendered UI screenshots (image_min_tokens=${imageMinTokens}). Layout telemetry: ${JSON.stringify(layoutMetrics)}`
    }
  ];

  for (const shot of screenshots) {
    const imageUrlObj = {
      url: `data:image/png;base64,${shot.base64}`,
      detail: 'high'
    };
    if (includeTokenHint) {
      imageUrlObj.min_tokens = imageMinTokens;
    }
    userContent.push({
      type: 'text',
      text: `Viewport: ${shot.name} (${shot.width}x${shot.height})`
    });
    userContent.push({
      type: 'image_url',
      image_url: imageUrlObj
    });
  }

  return [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userContent }
  ];
}

/**
 * Разбирает вердикт VLM-ревьюера.
 */
export function parseVisionVerdict(rawText) {
  const clean = String(rawText || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .trim();
  const isChangesRequested = /VERDICT:\s*CHANGES_REQUESTED/i.test(clean);
  const isExplicitPass = /VERDICT:\s*PASS/i.test(clean);
  const verdict = isChangesRequested ? 'CHANGES_REQUESTED' : isExplicitPass ? 'PASS' : 'CHANGES_REQUESTED';

  const defects = clean
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^[-*•\d.]+\s+/.test(line))
    .map((line) => line.replace(/^[-*•\d.]+\s+/, '').trim());

  return {
    verdict,
    summary: clean || 'VERDICT: CHANGES_REQUESTED\n- Empty vision response',
    defects
  };
}

/**
 * Полный цикл Vision QA:
 * 1) Playwright рендерит desktop + mobile в workspace/.qa/
 * 2) Ловит runtime/console ошибки и overflowX > 4px до вызова VLM
 * 3) Отправляет PNG-снимки в VLM (Qwen4-35B-A3B, imageMinTokens=1024)
 */
export async function runVisionQa(opts = {}) {
  const {
    workspaceDir,
    htmlFilePath = path.join(workspaceDir, 'index.html'),
    llmClient,
    imageMinTokens = Number(process.env.NEXUS_VISION_MIN_TOKENS || DEFAULT_IMAGE_MIN_TOKENS),
    viewports = DEFAULT_VIEWPORTS,
    issueKey = null,
    logger = console,
    signal = null,
    onChunk = null
  } = opts;

  if (!workspaceDir) throw new Error('runVisionQa requires workspaceDir');
  if (!existsSync(htmlFilePath)) {
    return {
      ok: true,
      skipped: true,
      verdict: 'SKIPPED',
      summary: 'index.html not present yet; Vision QA deferred',
      defects: [],
      screenshots: []
    };
  }

  const qaDir = path.join(workspaceDir, '.qa');
  await fs.mkdir(qaDir, { recursive: true });

  const screenshots = [];
  const layoutMetrics = {};
  const deterministicDefects = [];

  for (const vp of viewports) {
    const gateRes = await runVisualGate({
      htmlFilePath,
      baselineDir: qaDir,
      pageName: vp.name,
      viewport: { width: vp.width, height: vp.height }
    });

    layoutMetrics[vp.name] = gateRes.box || {};

    if (!gateRes.ok) {
      if (gateRes.pageErrors?.length) {
        deterministicDefects.push(`[${vp.name}] pageerror: ${gateRes.pageErrors.join('; ')}`);
      }
      if (gateRes.consoleErrors?.length) {
        deterministicDefects.push(`[${vp.name}] console.error: ${gateRes.consoleErrors.join('; ')}`);
      }
      if (gateRes.reason === 'empty_layout') {
        deterministicDefects.push(`[${vp.name}] empty layout (0x0 body box)`);
      }
    } else if ((gateRes.box?.overflowX || 0) > 4) {
      deterministicDefects.push(
        `[${vp.name}] horizontal overflow detected (${gateRes.box.overflowX}px > clientWidth ${gateRes.box.clientWidth}px)`
      );
    }

    if (gateRes.actualPath && existsSync(gateRes.actualPath)) {
      const pngBuf = await fs.readFile(gateRes.actualPath);
      screenshots.push({
        name: vp.name,
        width: vp.width,
        height: vp.height,
        path: gateRes.actualPath,
        base64: pngBuf.toString('base64')
      });
    }
  }

  if (deterministicDefects.length > 0) {
    const summary = [
      'VERDICT: CHANGES_REQUESTED',
      ...deterministicDefects.map((d) => `- ${d}`)
    ].join('\n');
    return {
      ok: false,
      stage: 'playwright',
      verdict: 'CHANGES_REQUESTED',
      summary,
      defects: deterministicDefects,
      screenshots: screenshots.map(({ name, path: p }) => ({ name, path: p })),
      layoutMetrics
    };
  }

  if (!llmClient) {
    return {
      ok: true,
      stage: 'playwright_only',
      verdict: 'PASS',
      summary: 'VERDICT: PASS\n- Playwright desktop & mobile checks clean (no llmClient provided)',
      defects: [],
      screenshots: screenshots.map(({ name, path: p }) => ({ name, path: p })),
      layoutMetrics
    };
  }

  let vlmResponse;
  try {
    const messages = buildVisionMessages({
      screenshots,
      layoutMetrics,
      imageMinTokens,
      includeTokenHint: true
    });
    vlmResponse = await llmClient.chat(messages, {
      role: 'executor',
      maxTokens: 1024,
      temperature: 0.2,
      firstTokenTimeoutMs: Number(process.env.NEXUS_VISION_FIRST_TOKEN_MS || 240_000),
      issueKey,
      signal,
      onChunk
    });
  } catch (err) {
    if (/HTTP 400/i.test(err.message)) {
      logger?.warn?.('[Vision-QA] Retrying VLM request without extra min_tokens hint');
      const fallbackMessages = buildVisionMessages({
        screenshots,
        layoutMetrics,
        imageMinTokens,
        includeTokenHint: false
      });
      vlmResponse = await llmClient.chat(fallbackMessages, {
        role: 'executor',
        maxTokens: 1024,
        temperature: 0.2,
        firstTokenTimeoutMs: Number(process.env.NEXUS_VISION_FIRST_TOKEN_MS || 240_000),
        issueKey,
        signal,
        onChunk
      });
    } else {
      throw err;
    }
  }

  const parsed = parseVisionVerdict(vlmResponse?.content || '');
  return {
    ok: parsed.verdict === 'PASS',
    stage: 'vision_llm',
    verdict: parsed.verdict,
    summary: parsed.summary,
    defects: parsed.defects,
    screenshots: screenshots.map(({ name, path: p }) => ({ name, path: p })),
    layoutMetrics
  };
}
