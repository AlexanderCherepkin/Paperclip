// lib/sanitize.mjs — Sanitization of control markers from non-assistant data
// Removes ===FILE===, ===DELEGATE===, ===GITHUB_PUSH=== and other control markers
// from any data that is NOT from the assistant output.
//
// Инвариант 11: управляющие маркеры — только из assistant-вывода; внешние данные санитизируются

import { readFile } from 'fs/promises';

export const CONTROL_MARKERS = [
  '===FILE===',
  '===DELEGATE===',
  '===GITHUB_PUSH===',
  '===PARENT_DIR===',
  '===END_FILE===',
  '===END_DELEGATE===',
  '===HEALTH_CHECK:',
  '===CLOUD_DEPLOY:',
  '===DEPLOY_VERIFY===',
  '===JIRA_CREATE:',
  '===JIRA_COMMENT:',
  '===JIRA_TRANSITION:'
];

export const MARKER_REGEX = new RegExp(
  CONTROL_MARKERS.map((m) => m.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'),
  'gi'
);

export function sanitizeString(str) {
  if (typeof str !== 'string') return str;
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
  const lower = str.toLowerCase();
  return CONTROL_MARKERS.some((marker) => lower.includes(marker.toLowerCase()));
}

export default {
  sanitizeString,
  sanitizeValue,
  sanitizeFileContent,
  isControlMarker,
  CONTROL_MARKERS,
  MARKER_REGEX
};