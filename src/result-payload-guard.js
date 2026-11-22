'use strict';

const crypto = require('node:crypto');
const { redactSecrets } = require('./secret-redactor');

const MAX_PERSISTED_RESULT_BYTES = 1024 * 1024;
const MAX_APP_DETAIL_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_ENTRIES = 32;
const DEFAULT_TTL_MS = 15 * 60 * 1000;
const DEFAULT_PREVIEW_CHARS = 4096;
const DEFAULT_READ_LIMIT = 65536;
const MAX_READ_LIMIT = 256 * 1024;
const DETAIL_HANDLE_RE = /^detail_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SECRET_KEY_RE = /(token|secret|password|apikey|api_key|authorization|credential)/i;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function fail(message, code = 'RESULT_DETAIL_ERROR') {
  return Object.assign(new Error(message), { code });
}

function redactText(value) {
  return redactSecrets(value).text.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]');
}

function sanitizeJsonValue(root) {
  const seen = new WeakSet();
  function walk(value, depth) {
    if (depth > 128) return '[深度超限]';
    if (value === null || value === undefined || typeof value === 'boolean') return value ?? null;
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value === 'string') return redactText(value);
    if (typeof value !== 'object') return String(value);
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        return value.map(item => walk(item, depth + 1));
      }
      const out = {};
      for (const [key, nested] of Object.entries(value)) {
        if (UNSAFE_KEYS.has(key)) continue;
        out[key] = SECRET_KEY_RE.test(key) ? '[REDACTED]' : walk(nested, depth + 1);
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }
  return walk(root, 0);
}

function normalizeScopeKey(scope) {
  if (!scope || typeof scope !== 'object' || Array.isArray(scope) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(scope))) {
    throw fail('明细访问缺少有效作用域', 'DETAIL_SCOPE_INVALID');
  }
  const normalized = {};
  for (const key of Object.keys(scope).sort()) {
    if (UNSAFE_KEYS.has(key)) throw fail('明细作用域包含非法键', 'DETAIL_SCOPE_INVALID');
    const val = scope[key];
    if (val === undefined) continue;
    if (!['string', 'number', 'boolean'].includes(typeof val) && val !== null) {
      throw fail('明细作用域字段类型非法', 'DETAIL_SCOPE_INVALID');
    }
    normalized[key] = val;
  }
  if (!Object.keys(normalized).length) {
    throw fail('明细作用域不能为空', 'DETAIL_SCOPE_INVALID');
  }
  return JSON.stringify(normalized);
}

function createAppDetailStore({
  maxEntries = DEFAULT_MAX_ENTRIES,
  maxEntryBytes = MAX_APP_DETAIL_BYTES,
  ttlMs = DEFAULT_TTL_MS,
  now = () => Date.now(),
} = {}) {
  const entries = new Map();

  function purgeExpired(currentTime = now()) {
    for (const [handle, entry] of entries.entries()) {
      if (currentTime >= entry.expiresAt) entries.delete(handle);
    }
  }

  function put(payload, { scope } = {}) {
    const scopeKey = normalizeScopeKey(scope);
    const currentTime = now();
    purgeExpired(currentTime);
    const sanitized = sanitizeJsonValue(payload === undefined ? null : payload);
    const text = typeof sanitized === 'string' ? sanitized : JSON.stringify(sanitized);
    const byteLength = Buffer.byteLength(text, 'utf8');
    if (byteLength > maxEntryBytes) return null;

    while (entries.size >= maxEntries) {
      entries.delete(entries.keys().next().value);
    }
    const handle = 'detail_' + crypto.randomUUID();
    entries.set(handle, {
      handle,
      scopeKey,
      scope: JSON.parse(scopeKey),
      text,
      byteLength,
      expiresAt: currentTime + ttlMs,
    });
    return { handle, byteLength };
  }

  function has(handle, { scope } = {}) {
    if (typeof handle !== 'string' || !DETAIL_HANDLE_RE.test(handle)) return false;
    purgeExpired();
    const entry = entries.get(handle);
    if (!entry) return false;
    if (scope !== undefined) {
      try {
        return entry.scopeKey === normalizeScopeKey(scope);
      } catch (_) {
        return false;
      }
    }
    return true;
  }

  function read(handle, { scope, offset = 0, limit = DEFAULT_READ_LIMIT } = {}) {
    if (typeof handle !== 'string' || !DETAIL_HANDLE_RE.test(handle)) {
      throw fail('无效的结果明细句柄', 'DETAIL_NOT_FOUND');
    }
    const scopeKey = normalizeScopeKey(scope);
    purgeExpired();
    const entry = entries.get(handle);
    if (!entry) {
      throw fail('结果明细不存在或已过期', 'DETAIL_NOT_FOUND');
    }
    if (entry.scopeKey !== scopeKey) {
      throw fail('无权读取其他 Bot 或插件的结果明细', 'DETAIL_SCOPE_DENIED');
    }
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw fail('无效的分页偏移量', 'DETAIL_INVALID_RANGE');
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_READ_LIMIT) {
      throw fail('无效的分页读取大小', 'DETAIL_INVALID_RANGE');
    }
    entries.delete(handle);
    entries.set(handle, entry);
    const totalLength = entry.text.length;
    const clampedOffset = Math.min(offset, totalLength);
    const chunk = entry.text.slice(clampedOffset, clampedOffset + limit);
    const nextOffset = clampedOffset + chunk.length;
    return {
      handle,
      chunk,
      offset: clampedOffset,
      nextOffset,
      totalLength,
      byteLength: entry.byteLength,
      hasMore: nextOffset < totalLength,
    };
  }

  function revokeBot(botId) {
    if (typeof botId !== 'string' || !botId) return 0;
    let removed = 0;
    for (const [handle, entry] of entries.entries()) {
      if (entry.scope.botId === botId || entry.scope.consumerBotId === botId || entry.scope.providerBotId === botId) {
        entries.delete(handle);
        removed++;
      }
    }
    return removed;
  }

  function clear() {
    entries.clear();
  }

  function size() {
    purgeExpired();
    return entries.size;
  }

  return Object.freeze({
    put,
    has,
    read,
    revokeBot,
    clear,
    size,
  });
}

function guardPersistedResult(payload, {
  maxBytes = MAX_PERSISTED_RESULT_BYTES,
  previewChars = DEFAULT_PREVIEW_CHARS,
  detailStore = null,
  scope = null,
} = {}) {
  const normalized = payload === undefined ? null : payload;
  const serialized = JSON.stringify(normalized);
  const byteLength = Buffer.byteLength(serialized, 'utf8');
  if (byteLength <= maxBytes) {
    return {
      persisted: normalized,
      oversized: false,
      byteLength,
      detailHandle: null,
    };
  }
  const safePayload = sanitizeJsonValue(normalized);
  const safeText = typeof safePayload === 'string' ? safePayload : JSON.stringify(safePayload);
  const preview = safeText.slice(0, previewChars);
  let detailHandle = null;
  if (detailStore && scope) {
    const stored = detailStore.put(normalized, { scope });
    if (stored) detailHandle = stored.handle;
  }
  const persisted = {
    resultOmitted: true,
    oversized: true,
    byteLength,
    maxBytes,
    preview,
    ...(detailHandle ? { detailHandle } : {}),
  };
  return {
    persisted,
    oversized: true,
    byteLength,
    detailHandle,
  };
}

module.exports = {
  MAX_PERSISTED_RESULT_BYTES,
  MAX_APP_DETAIL_BYTES,
  DEFAULT_MAX_ENTRIES,
  DEFAULT_TTL_MS,
  DEFAULT_PREVIEW_CHARS,
  DEFAULT_READ_LIMIT,
  MAX_READ_LIMIT,
  createAppDetailStore,
  guardPersistedResult,
  sanitizeJsonValue,
};
