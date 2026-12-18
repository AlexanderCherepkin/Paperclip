// lib/sanitize.mjs — Sanitization of control markers from non-assistant data
// Removes ===FILE===, ===DELEGATE===, ===GITHUB_PUSH=== and parameterized
// variants (e.g. ===FILE: ...===, ===DELEGATE: ...===) from any data that is
// NOT from the assistant output.
//
// Инвариант 11: управляющие маркеры — только из assistant-вывода; внешние данные санитизируются

import { readFile } from 'fs/promises';

export const CONTROL_MARKERS = [
  '===FILE===',
  '===END_FILE===',
  '===DELEGATE===',
  '===END_DELEGATE===',
  '===GITHUB_PUSH===',
  '===GIT_COMMIT===',
  '===GIT_PUSH===',
  '===PARENT_DIR===',
  '===DEPLOY_VERIFY===',
  '===MEMORY===',
  '===END_MEMORY===',
  '===FILE:',
  '===DELEGATE:',
  '===GITHUB_PUSH:',
  '===GIT_COMMIT:',
  '===GIT_PUSH:',
  '===PARENT_DIR:',
  '===HEALTH_CHECK:',
  '===CLOUD_DEPLOY:',
  '===JIRA_CREATE:',
  '===JIRA_COMMENT:',
  '===JIRA_TRANSITION:',
  '===MEMORY:'
];

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Для маркеров с двоеточием вырезает маркер вместе с inline-параметром до закрывающего ===
// (но не съедает соседний ===MARKER, если закрывающего === не было); допускает ?a=b внутри URL.
const MARKER_PATTERN_SOURCE = CONTROL_MARKERS
  .map((m) =>
    m.endsWith(':')
      ? `${escapeRegex(m.slice(0, -1))}\\s*:(?:(?:(?!===)[^\\r\\n]){0,2000}===(?![A-Za-z_]))?`
      : escapeRegex(m)
  )
  .join('|');

export const MARKER_REGEX = new RegExp(MARKER_PATTERN_SOURCE, 'gi');
const MARKER_TEST_REGEX = new RegExp(MARKER_PATTERN_SOURCE, 'i');

export function sanitizeString(str) {
  if (typeof str !== 'string') return str;
  MARKER_REGEX.lastIndex = 0;
  return str.replace(MARKER_REGEX, '[REDACTED]');
}

export function sanitizeValue(value, options = {}) {
  const role = options.role || 'unknown';

  if (role === 'assistant') {
    return value;
  }

  if (typeof value === 'string') {
    return sanitizeString(value);
  }

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item, options));
  }

  if (value !== null && typeof value === 'object') {
    const sanitized = {};
    for (const [key, val] of Object.entries(value)) {
      const cleanKey = typeof key === 'string' ? sanitizeString(key) : key;
      sanitized[cleanKey] = sanitizeValue(val, options);
    }
    return sanitized;
  }

  return value;
}

export async function sanitizeFileContent(filePath) {
  try {
    const content = await readFile(filePath, 'utf-8');
    return sanitizeString(content);
  } catch (e) {
    throw new Error(`Failed to read file for sanitization: ${e.message}`);
  }
}

export function isControlMarker(str) {
  if (typeof str !== 'string') return false;
  return MARKER_TEST_REGEX.test(str);
}

export default {
  sanitizeString,
  sanitizeValue,
  sanitizeFileContent,
  isControlMarker,
  CONTROL_MARKERS,
  MARKER_REGEX
};