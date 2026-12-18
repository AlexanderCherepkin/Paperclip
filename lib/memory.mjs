import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout } from "node:timers/promises";

export class MemoryLockError extends Error {
  constructor(msg) { super(msg); this.name = "MemoryLockError"; }
}

export class MemoryNotFoundError extends Error {
  constructor(key) { super(`memory not found for key: ${key}`); this.name = "MemoryNotFoundError"; this.key = key; }
}

const DEFAULT_EMBED_MODEL = "text-embedding-nomic-embed-text-v1.5";
const STOP_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "are", "was", "were", "have", "has",
  "into", "not", "but", "you", "your", "all", "can", "will", "should", "must",
  "для", "что", "как", "или", "это", "при", "все", "всё", "без", "под", "над", "из", "на", "по", "не", "от", "до"
]);

export function resolveMemoryPath(opts = {}) {
  if (opts.memoryPath) return opts.memoryPath;
  if (process.env.NEXUS_MEMORY_PATH) return process.env.NEXUS_MEMORY_PATH;
  const workspaceRoot = opts.workspaceRoot || process.env.PAPERCLIP_ROOT || "C:\\PAPERCLIP";
  return path.join(workspaceRoot, "workspace", "MEMORY.md");
}

export function resolveCachePath(opts = {}) {
  if (opts.cachePath) return opts.cachePath;
  if (process.env.NEXUS_MEMORY_CACHE_PATH) return process.env.NEXUS_MEMORY_CACHE_PATH;
  return path.join(path.dirname(resolveMemoryPath(opts)), ".memory-embeddings.json");
}

function resolveLockPath(opts = {}) {
  if (opts.sandboxPath) return path.join(opts.sandboxPath, ".memory.lock");
  return path.join(path.dirname(resolveMemoryPath(opts)), ".memory.lock");
}

function normalizeLmBaseUrl(url) {
  return String(url || "").trim().replace(/\/+$/, "").replace(/\/v1$/i, "");
}

function stemRussian(tok) {
  const normalized = tok.replace(/ё/g, "е");
  if (!/^[а-я]+$/.test(normalized) || normalized.length < 4) return normalized;
  const stripped = normalized.replace(
    /(иями|ями|ами|ого|его|ому|ему|ыми|ими|овать|евать|ать|ять|ить|еть|ией|иям|иях|ов|ев|ей|ий|ый|ой|ая|яя|ое|ее|ые|ие|ую|юю|ом|ем|ам|ям|ах|ях|ии|ию|ия|у|ю|а|я|ы|и|е|о|ь)$/,
    ""
  );
  return stripped.length >= 3 ? stripped : normalized;
}

export async function readMemory(issueKey, opts = {}) {
  const {
    chunkSize = 4096,
    offset = 0,
  } = opts;

  const memoryPath = resolveMemoryPath(opts);

  let stat;
  try {
    stat = await fs.stat(memoryPath);
  } catch (err) {
    if (err.code === "ENOENT") throw new MemoryNotFoundError(issueKey);
    throw err;
  }

  const size = stat.size;
  if (offset >= size) {
    return { content: "", offset, size, done: true, nextOffset: size };
  }

  const fd = await fs.open(memoryPath, "r");
  try {
    const bytesToRead = Math.min(chunkSize, size - offset);
    const buffer = Buffer.alloc(bytesToRead);
    const { bytesRead } = await fd.read(buffer, 0, bytesToRead, offset);
    const content = buffer.toString("utf8", 0, bytesRead);
    const nextOffset = offset + bytesRead;
    return {
      content,
      offset,
      size,
      done: nextOffset >= size,
      nextOffset,
      bytesRead,
    };
  } finally {
    await fd.close();
  }
}

export async function writeMemory(issueKey, content, opts = {}) {
  const { timeoutMs = 5000 } = opts;

  const lockPath = resolveLockPath(opts);
  const memoryPath = resolveMemoryPath(opts);

  await fs.mkdir(path.dirname(lockPath), { recursive: true });

  let locked = false;
  const startTime = Date.now();
  while (!locked) {
    try {
      const fd = await fs.open(lockPath, "wx");
      await fd.write(JSON.stringify({ issueKey, pid: process.pid, timestamp: Date.now() }));
      await fd.close();
      locked = true;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      if (Date.now() - startTime > timeoutMs) {
        throw new MemoryLockError(`failed to acquire lock for ${issueKey} within ${timeoutMs}ms`);
      }
      await setTimeout(100);
    }
  }

  try {
    await fs.mkdir(path.dirname(memoryPath), { recursive: true });
    const fd = await fs.open(memoryPath, "w");
    try {
      await fd.writeFile(content, "utf8");
      await fd.sync(); // Гарантируем flush на диск
    } finally {
      await fd.close();
    }
  } finally {
    try {
      await fs.unlink(lockPath);
    } catch {
      // Игнорируем ошибки удаления
    }
  }
}

export async function appendMemory(issueKey, content, opts = {}) {
  const { timeoutMs = 5000 } = opts;

  const lockPath = resolveLockPath(opts);
  const memoryPath = resolveMemoryPath(opts);

  await fs.mkdir(path.dirname(lockPath), { recursive: true });

  let locked = false;
  const startTime = Date.now();
  while (!locked) {
    try {
      const fd = await fs.open(lockPath, "wx");
      await fd.write(JSON.stringify({ issueKey, pid: process.pid, timestamp: Date.now() }));
      await fd.close();
      locked = true;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      if (Date.now() - startTime > timeoutMs) {
        throw new MemoryLockError(`failed to acquire lock for ${issueKey} within ${timeoutMs}ms`);
      }
      await setTimeout(100);
    }
  }

  try {
    await fs.mkdir(path.dirname(memoryPath), { recursive: true });
    const fd = await fs.open(memoryPath, "a");
    try {
      await fd.writeFile(content, "utf8");
      await fd.sync();
    } finally {
      await fd.close();
    }
  } finally {
    try {
      await fs.unlink(lockPath);
    } catch {
      // Игнорируем ошибки удаления
    }
  }
}

export async function hasMemoryLock(issueKey, opts = {}) {
  const lockPath = resolveLockPath(opts);
  try {
    await fs.access(lockPath);
    return true;
  } catch (err) {
    if (err.code === "ENOENT") return false;
    throw err;
  }
}

// ─── G8.2.4: Семантический и BM25-поиск по workspace/MEMORY.md ──────────────

export function tokenize(text) {
  if (typeof text !== "string") return [];
  const raw = text.toLowerCase().match(/[\p{L}\p{N}_-]+/gu) || [];
  return raw
    .filter((tok) => tok.length >= 2 && !STOP_WORDS.has(tok))
    .map(stemRussian);
}

export function hashEntryText(text) {
  return crypto.createHash("sha256").update(String(text || "").replace(/\s+/g, " ").trim()).digest("hex");
}

function buildEntryMetadata(rawText) {
  const text = rawText.trim();
  let timestamp = null;
  let issueKey = null;
  let agent = null;
  let dedupBody = text;

  const legacyMatch = text.match(/^-\s*\*\*(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})\s*\|\s*\[([A-Za-z0-9_-]+)\]\*\*\s*([\s\S]*)$/);
  const modernMatch = text.match(/^-\s*\[([^\]]+)\]\s+([A-Za-z0-9_-]+)\s*\(([^)]+)\):\s*([\s\S]*)$/);

  if (legacyMatch) {
    timestamp = legacyMatch[1];
    issueKey = legacyMatch[2];
    dedupBody = `${issueKey} ${legacyMatch[3]}`;
  } else if (modernMatch) {
    timestamp = modernMatch[1];
    issueKey = modernMatch[2];
    agent = modernMatch[3].trim();
    dedupBody = `${issueKey} (${agent}): ${modernMatch[4]}`;
  } else {
    const keyMatch = text.match(/\b([A-Z][A-Z0-9]+-\d+)\b/);
    if (keyMatch) issueKey = keyMatch[1];
  }

  const normalizedKey = dedupBody.replace(/\s+/g, " ").trim().toLowerCase();
  return {
    issueKey,
    timestamp,
    agent,
    text,
    hash: hashEntryText(text),
    dedupKey: `${issueKey || ""}::${normalizedKey}`,
  };
}

export function parseMemoryEntries(raw, { deduplicate = true } = {}) {
  if (typeof raw !== "string" || !raw.trim()) return [];
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  const blocks = [];
  let current = [];

  const flush = () => {
    if (current.length > 0) {
      const joined = current.join("\n").trim();
      if (joined) blocks.push(joined);
      current = [];
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      flush();
      continue;
    }
    if (trimmed.startsWith("#")) {
      flush();
      continue;
    }
    if (trimmed.startsWith("- ") || trimmed.startsWith("* ")) {
      flush();
      current.push(trimmed);
    } else {
      current.push(trimmed);
    }
  }
  flush();

  const parsed = blocks.map(buildEntryMetadata);
  if (!deduplicate) return parsed;

  // Сохраняем последнюю (наиболее свежую) версию каждого дубля
  const seen = new Map();
  for (let i = 0; i < parsed.length; i++) {
    const item = parsed[i];
    if (seen.has(item.dedupKey)) {
      seen.delete(item.dedupKey);
    }
    seen.set(item.dedupKey, item);
  }
  return [...seen.values()];
}

export function cosineSimilarity(vecA, vecB) {
  if (!Array.isArray(vecA) || !Array.isArray(vecB) || vecA.length === 0 || vecA.length !== vecB.length) {
    return 0;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < vecA.length; i++) {
    const a = Number(vecA[i]);
    const b = Number(vecB[i]);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
    dot += a * b;
    normA += a * a;
    normB += b * b;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export function computeBm25Scores(query, entries, { k1 = 1.5, b = 0.75 } = {}) {
  const queryTokens = tokenize(query);
  if (queryTokens.length === 0 || entries.length === 0) {
    return entries.map(() => 0);
  }

  const docTokenLists = entries.map((e) => tokenize(e.text));
  const docCount = docTokenLists.length;
  const avgDocLen = docTokenLists.reduce((acc, list) => acc + list.length, 0) / Math.max(1, docCount);

  const df = new Map();
  const tfList = docTokenLists.map((list) => {
    const counts = new Map();
    for (const tok of list) counts.set(tok, (counts.get(tok) || 0) + 1);
    for (const tok of counts.keys()) df.set(tok, (df.get(tok) || 0) + 1);
    return counts;
  });

  const uniqueQueryTokens = [...new Set(queryTokens)];
  return docTokenLists.map((list, idx) => {
    const dl = list.length;
    const tfMap = tfList[idx];
    let score = 0;
    for (const qt of uniqueQueryTokens) {
      const freq = tfMap.get(qt) || 0;
      if (freq === 0) continue;
      const n = df.get(qt) || 0;
      const idf = Math.log(1 + (docCount - n + 0.5) / (n + 0.5));
      const denom = freq + k1 * (1 - b + (b * dl) / Math.max(1, avgDocLen));
      score += idf * ((freq * (k1 + 1)) / denom);
    }
    return score;
  });
}

export function formatMemoryHits(hits, maxChars = 1500) {
  if (!Array.isArray(hits) || hits.length === 0 || maxChars <= 0) return "";
  const lines = [];
  let used = 0;
  for (const h of hits) {
    const line = String(h?.text || "").trim();
    if (!line) continue;
    const sep = lines.length > 0 ? 1 : 0;
    if (used + sep + line.length <= maxChars) {
      lines.push(line);
      used += sep + line.length;
    } else {
      const remain = maxChars - used - sep;
      if (remain >= 80) {
        lines.push(`${line.slice(0, remain - 1).trimEnd()}…`);
      }
      break;
    }
  }
  return lines.join("\n");
}

async function resolveLoadedEmbedModel({ lmStudioUrl, embedModel, fetchImpl, timeoutMs }) {
  const base = normalizeLmBaseUrl(lmStudioUrl);
  if (!base) return null;
  let res;
  try {
    res = await fetchImpl(`${base}/api/v1/models`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return null;
  }
  if (!res || !res.ok) return null;

  let data;
  try {
    data = await res.json();
  } catch {
    return null;
  }

  const models = Array.isArray(data?.models) ? data.models : null;
  if (!models) return null;

  const targetLower = String(embedModel || "").toLowerCase();
  const isLoaded = (m) => Array.isArray(m?.loaded_instances) && m.loaded_instances.length > 0;
  const labelOf = (m) => String(m?.key || m?.id || "");

  // 1. Точное или частичное совпадение с целевой моделью — строго среди loaded_instances
  const exactLoaded = models.find((m) => {
    if (!isLoaded(m)) return false;
    const low = labelOf(m).toLowerCase();
    return low === targetLower || (targetLower && low.includes(targetLower));
  });
  if (exactLoaded) return labelOf(exactLoaded);

  // 2. Любая другая уже загруженная эмбеддинг-модель (без JIT-загрузки)
  const anyEmbedLoaded = models.find((m) => {
    if (!isLoaded(m)) return false;
    const low = labelOf(m).toLowerCase();
    return low.includes("embed") || low.includes("nomic");
  });
  return anyEmbedLoaded ? labelOf(anyEmbedLoaded) : null;
}

async function loadEmbedCache(cachePath, activeModel) {
  try {
    const raw = await fs.readFile(cachePath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed?.version === 1 && parsed?.model === activeModel && parsed?.vectors && typeof parsed.vectors === "object") {
      return parsed.vectors;
    }
  } catch {
    // Отсутствующий или повреждённый кэш пересобирается автоматически
  }
  return {};
}

async function saveEmbedCache(cachePath, activeModel, vectors) {
  const tmpPath = `${cachePath}.tmp.${process.pid}`;
  try {
    await fs.mkdir(path.dirname(cachePath), { recursive: true });
    await fs.writeFile(
      tmpPath,
      JSON.stringify({ version: 1, model: activeModel, updatedAt: new Date().toISOString(), vectors }),
      "utf8"
    );
    await fs.rename(tmpPath, cachePath);
  } catch {
    await fs.unlink(tmpPath).catch(() => {});
  }
}

async function requestEmbeddings({ lmStudioUrl, model, inputs, fetchImpl, timeoutMs }) {
  const base = normalizeLmBaseUrl(lmStudioUrl);
  if (!base) {
    throw new Error("empty lmStudioUrl");
  }
  const res = await fetchImpl(`${base}/v1/embeddings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify({ model, input: inputs }),
  });
  if (!res.ok) {
    throw new Error(`embeddings HTTP ${res.status}`);
  }
  const json = await res.json();
  const rows = Array.isArray(json?.data) ? json.data : null;
  if (!rows || rows.length !== inputs.length) {
    throw new Error("invalid embeddings response shape");
  }
  const sorted = [...rows].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  return sorted.map((r) => {
    if (!Array.isArray(r?.embedding) || r.embedding.length === 0) {
      throw new Error("missing embedding vector");
    }
    return r.embedding;
  });
}

export async function searchMemory(query, opts = {}) {
  const {
    lmStudioUrl = process.env.LM_STUDIO_URL || "http://127.0.0.1:1234",
    embedModel = process.env.NEXUS_EMBED_MODEL || DEFAULT_EMBED_MODEL,
    topK = 5,
    maxChars = 1500,
    allowHybrid = true,
    allowUnloaded = false,
    deduplicate = true,
    maxEmbedEntries = 200,
    batchSize = 32,
    probeTimeoutMs = 2500,
    embedTimeoutMs = 15000,
    fetchImpl = fetch,
  } = opts;

  const memoryPath = resolveMemoryPath(opts);
  const cachePath = resolveCachePath(opts);

  let raw = "";
  try {
    raw = await fs.readFile(memoryPath, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") {
      return {
        mode: "empty",
        model: null,
        totalEntries: 0,
        cacheHits: 0,
        cacheMisses: 0,
        hits: [],
        formatted: "",
      };
    }
    throw err;
  }

  const entries = parseMemoryEntries(raw, { deduplicate });
  if (entries.length === 0) {
    return {
      mode: "empty",
      model: null,
      totalEntries: 0,
      cacheHits: 0,
      cacheMisses: 0,
      hits: [],
      formatted: "",
    };
  }

  const cleanQuery = String(query || "").trim();
  if (!cleanQuery) {
    const recent = entries.slice(-topK).reverse().map((e) => ({ ...e, score: 1, vectorScore: null, bm25Score: 0 }));
    return {
      mode: "recent",
      model: null,
      totalEntries: entries.length,
      cacheHits: 0,
      cacheMisses: 0,
      hits: recent,
      formatted: formatMemoryHits(recent, maxChars),
    };
  }

  // BM25 всегда считается по всей истории (чтобы старые NEX-* не выпадали после 200 записей)
  const allBm25Scores = computeBm25Scores(cleanQuery, entries);

  // Строгая проверка loaded_instances — никогда не запускаем JIT-загрузку эмбеддера поверх основной LLM
  const activeModel =
    allowUnloaded && lmStudioUrl
      ? embedModel
      : (lmStudioUrl ? await resolveLoadedEmbedModel({ lmStudioUrl, embedModel, fetchImpl, timeoutMs: probeTimeoutMs }) : null);

  if (activeModel) {
    try {
      let candidateIndices;
      if (entries.length <= maxEmbedEntries) {
        candidateIndices = entries.map((_, idx) => idx);
      } else {
        const picked = new Set();
        const half = Math.floor(maxEmbedEntries / 2);
        const byBm25 = entries
          .map((_, idx) => ({ idx, score: allBm25Scores[idx] }))
          .filter((x) => x.score > 0)
          .sort((a, b) => b.score - a.score || b.idx - a.idx);
        for (const item of byBm25) {
          if (picked.size >= half) break;
          picked.add(item.idx);
        }
        for (let idx = entries.length - 1; idx >= 0 && picked.size < maxEmbedEntries; idx--) {
          picked.add(idx);
        }
        candidateIndices = [...picked].sort((a, b) => a - b);
      }

      const candidateEntries = candidateIndices.map((idx) => entries[idx]);
      const bm25Scores = candidateIndices.map((idx) => allBm25Scores[idx]);
      const maxBm25 = Math.max(0, ...bm25Scores);

      const cache = await loadEmbedCache(cachePath, activeModel);
      const isNomic = activeModel.toLowerCase().includes("nomic");
      let cacheHits = 0;
      const missing = [];

      for (const e of candidateEntries) {
        if (Array.isArray(cache[e.hash]) && cache[e.hash].length > 0) {
          cacheHits++;
        } else {
          missing.push(e);
        }
      }

      const cacheMisses = missing.length;
      if (missing.length > 0) {
        for (let i = 0; i < missing.length; i += batchSize) {
          const slice = missing.slice(i, i + batchSize);
          const inputs = slice.map((e) => (isNomic ? `search_document: ${e.text}` : e.text));
          const vecs = await requestEmbeddings({
            lmStudioUrl,
            model: activeModel,
            inputs,
            fetchImpl,
            timeoutMs: embedTimeoutMs,
          });
          for (let j = 0; j < slice.length; j++) {
            cache[slice[j].hash] = vecs[j];
          }
        }
        await saveEmbedCache(cachePath, activeModel, cache);
      }

      const queryInput = isNomic ? `search_query: ${cleanQuery}` : cleanQuery;
      const [queryVec] = await requestEmbeddings({
        lmStudioUrl,
        model: activeModel,
        inputs: [queryInput],
        fetchImpl,
        timeoutMs: embedTimeoutMs,
      });

      const scored = candidateEntries.map((e, idx) => {
        const vectorScore = cosineSimilarity(queryVec, cache[e.hash]);
        const bm25Score = bm25Scores[idx];
        const normBm25 = maxBm25 > 0 ? bm25Score / maxBm25 : 0;
        const score = allowHybrid
          ? 0.8 * Math.max(0, vectorScore) + 0.2 * normBm25
          : vectorScore;
        return {
          issueKey: e.issueKey,
          timestamp: e.timestamp,
          agent: e.agent,
          text: e.text,
          score: Number(score.toFixed(6)),
          vectorScore: Number(vectorScore.toFixed(6)),
          bm25Score: Number(bm25Score.toFixed(6)),
        };
      });

      scored.sort((a, b) => b.score - a.score);
      const hits = scored.slice(0, topK);
      return {
        mode: allowHybrid ? "hybrid" : "embeddings",
        model: activeModel,
        totalEntries: entries.length,
        cacheHits,
        cacheMisses,
        hits,
        formatted: formatMemoryHits(hits, maxChars),
      };
    } catch {
      // Безопасная деградация на BM25 при сбое /v1/embeddings
    }
  }

  // Локальный BM25-фолбэк по всем записям MEMORY.md
  const scoredBm25 = entries.map((e, idx) => ({
    issueKey: e.issueKey,
    timestamp: e.timestamp,
    agent: e.agent,
    text: e.text,
    score: Number(allBm25Scores[idx].toFixed(6)),
    vectorScore: null,
    bm25Score: Number(allBm25Scores[idx].toFixed(6)),
    _pos: idx,
  }));

  const hasPositive = scoredBm25.some((s) => s.bm25Score > 0);
  if (hasPositive) {
    scoredBm25.sort((a, b) => b.bm25Score - a.bm25Score || b._pos - a._pos);
  } else {
    scoredBm25.sort((a, b) => b._pos - a._pos);
  }

  const hits = scoredBm25.slice(0, topK).map(({ _pos, ...rest }) => rest);
  return {
    mode: hasPositive ? "bm25-fallback" : "recent",
    model: null,
    totalEntries: entries.length,
    cacheHits: 0,
    cacheMisses: 0,
    hits,
    formatted: formatMemoryHits(hits, maxChars),
  };
}
