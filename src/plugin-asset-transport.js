'use strict';

const { createHash } = require('node:crypto');

const GITHUB_RELEASE_ORIGINS = Object.freeze([
  'https://github.com',
  'https://release-assets.githubusercontent.com',
  'https://objects.githubusercontent.com',
]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function failure(message, code = 'PLUGIN_ASSET_DOWNLOAD') {
  return Object.assign(new Error(message), { code });
}

function trustedUrl(value, origins) {
  let url;
  try { url = new URL(value); } catch { throw failure('Invalid download URL'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || !origins.includes(url.origin)) {
    throw failure('Download destination is outside publisher trust');
  }
  return url;
}

async function readResponse(url, { fetch, origins, maximum, exactBytes, signal }) {
  let current = trustedUrl(url, origins);
  let response;
  for (let hops = 0; hops <= 5; hops++) {
    signal.throwIfAborted();
    response = await fetch(current.href, { redirect: 'manual', signal });
    if (!REDIRECT_STATUSES.has(response.status)) break;
    const location = response.headers.get('location');
    await response.body?.cancel();
    if (!location || hops === 5) throw failure('Too many download redirects');
    let target;
    try { target = new URL(location, current); } catch { throw failure('Invalid download redirect'); }
    current = trustedUrl(target.href, origins);
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw failure('Plugin download returned HTTP ' + response.status);
  }
  const length = response.headers.get('content-length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > maximum ||
      (exactBytes !== undefined && Number(length) !== exactBytes))) {
    await response.body.cancel();
    throw failure('Download length differs from release');
  }

  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  let ended = false;
  try {
    while (true) {
      signal.throwIfAborted();
      const next = await reader.read();
      if (next.done) {
        ended = true;
        break;
      }
      const chunk = Buffer.from(next.value);
      size += chunk.length;
      if (size > maximum) throw failure('Plugin download exceeded size limit');
      chunks.push(chunk);
    }
  } finally {
    if (!ended) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  signal.throwIfAborted();
  if (exactBytes !== undefined && size !== exactBytes) throw failure('Plugin download is incomplete');
  return Buffer.concat(chunks, size);
}

function createPluginAssetTransport({ fetch = globalThis.fetch, origins, timeoutMs = 60000 } = {}) {
  if (typeof fetch !== 'function' || !Array.isArray(origins) || !origins.length ||
      origins.some(value => trustedUrl(value, origins).origin !== value) ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 20 || timeoutMs > 180000) {
    throw failure('Invalid plugin transport configuration');
  }
  const allowed = Object.freeze([...origins]);
  async function readBounded(url, { maximum, exactBytes, signal } = {}) {
    if (!Number.isSafeInteger(maximum) || maximum < 1 ||
        (exactBytes !== undefined && (!Number.isSafeInteger(exactBytes) || exactBytes < 1 || exactBytes > maximum))) {
      throw failure('Invalid download length limit');
    }
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(failure('Plugin transport timed out', 'PLUGIN_ASSET_TIMEOUT')), timeoutMs);
    const combined = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
    let rejectAbort;
    try {
      const aborted = new Promise((_, reject) => {
        rejectAbort = () => reject(combined.reason);
        if (combined.aborted) rejectAbort();
        else combined.addEventListener('abort', rejectAbort, { once: true });
      });
      // Bound callers even when an injected transport ignores the signal.
      return await Promise.race([
        readResponse(url, { fetch, origins: allowed, maximum, exactBytes, signal: combined }),
        aborted,
      ]);
    } finally {
      clearTimeout(timer);
      combined.removeEventListener('abort', rejectAbort);
    }
  }
  async function readPinned({ url, bytes, sha256 }, { signal } = {}) {
    if (!/^[a-f0-9]{64}$/.test(sha256 || '')) throw failure('Invalid plugin release digest');
    const payload = await readBounded(url, { maximum: bytes, exactBytes: bytes, signal });
    if (createHash('sha256').update(payload).digest('hex') !== sha256) {
      throw failure('Plugin archive digest differs', 'PLUGIN_ASSET_INTEGRITY');
    }
    return payload;
  }
  return Object.freeze({ readBounded, readPinned });
}

module.exports = { createPluginAssetTransport, GITHUB_RELEASE_ORIGINS };
