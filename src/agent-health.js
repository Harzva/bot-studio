'use strict';

const path = require('path');
const crypto = require('crypto');
const { readJson, writeJson } = require('./persistence');
const { usageCounts } = require('./tool-history');

const TTL_MS = 30 * 60 * 1000;
const IDENTITY_FIELDS = ['harness', 'engineVersion', 'adapterVersion', 'providerId', 'baseUrl', 'model', 'apiKey'];
const EMPTY = { checkedAt: null, expiresAt: null, reason: '' };

function fingerprint(identity = {}) {
  // Only a digest leaves this function. Never serialize the identity itself:
  // endpoints can contain credentials in their userinfo, query or fragment.
  const canonical = IDENTITY_FIELDS.map((field) => [field, String(identity[field] ?? '')]);
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

function sanitizeReason(value, identity = {}) {
  let text = typeof value === 'string' ? value : '模型与执行器测试失败';
  const key = String(identity.apiKey || '');
  if (key) {
    for (const secret of new Set([key, encodeURIComponent(key)])) text = text.split(secret).join('[已隐藏]');
  }
  text = text.replace(/https?:\/\/[^\s"'<>]+/gi, (source) => {
    try { const url = new URL(source); return url.origin + url.pathname; }
    catch (_) { return '[网址已隐藏]'; }
  });
  text = text.replace(/Bearer\s+[^\s"'<>,;]+/gi, 'Bearer [已隐藏]')
    .replace(/\b(?:sk|xai)-[A-Za-z0-9_-]{8,}/g, '[已隐藏]')
    .replace(/((?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token|token|secret|password|authorization|credential)\s*["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+(?:\s+\[已隐藏\])?)/gi, '$1[已隐藏]')
    .replace(/((?:prompt|messages|instruction|input|content)\s*["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|\[[^\r\n]*\]|\{[^\r\n]*\}|[^\r\n;]+)/gi, '$1[内容未保存]');
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').slice(0, 500);
}

function aborted() {
  const error = new Error('模型与执行器测试已取消');
  error.code = 'ABORTED';
  return error;
}

function abortable(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(aborted());
  let onAbort;
  const canceled = new Promise((resolve, reject) => {
    onAbort = () => reject(aborted());
    signal.addEventListener('abort', onAbort, { once: true });
  });
  return Promise.race([promise, canceled]).finally(() => signal.removeEventListener('abort', onAbort));
}

class AgentHealth {
  constructor(dir, options = {}) {
    this.file = path.join(dir, 'agent-health.json');
    this.ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs > 0 ? options.ttlMs : TTL_MS;
    this.now = typeof options.now === 'function' ? options.now : Date.now;
    this.checking = new Map();
    const loaded = readJson(this.file, { version: 1, receipts: {} }, (data) =>
      data && data.version === 1 && data.receipts && typeof data.receipts === 'object' && !Array.isArray(data.receipts));
    this.warning = loaded.warning;
    this.receipts = new Map();
    for (const [key, receipt] of Object.entries(loaded.value.receipts)) {
      if (/^[a-f0-9]{64}$/.test(key) && receipt && ['healthy', 'unavailable'].includes(receipt.status) &&
        Number.isFinite(receipt.checkedAt) && Number.isFinite(receipt.expiresAt) && receipt.expiresAt > receipt.checkedAt) {
        this.receipts.set(key, { status: receipt.status, checkedAt: receipt.checkedAt,
          expiresAt: receipt.expiresAt, reason: sanitizeReason(receipt.reason),
          ...(receipt.usage && typeof receipt.usage === 'object' ? { usage: usageCounts(receipt.usage) } : {}) });
      }
    }
  }

  inspect(identity) {
    const key = fingerprint(identity);
    const receipt = this.receipts.get(key);
    const result = { fingerprint: key, ...EMPTY, ...(receipt || {}) };
    result.reason = sanitizeReason(result.reason, identity);
    if (this.checking.has(key)) return { ...result, status: 'checking', reason: '正在测试模型与执行器' };
    if (!receipt) return { ...result, status: 'unknown' };
    if (this.now() >= receipt.expiresAt || this.now() < receipt.checkedAt) {
      return { ...result, status: 'stale', reason: '上次测试已过期，请重新测试' };
    }
    return result;
  }

  check(identity, probe, { signal } = {}) {
    if (typeof probe !== 'function') return Promise.reject(new TypeError('没有提供模型与执行器测试通道'));
    if (signal?.aborted) return Promise.reject(aborted());
    // Capture the same configuration for hashing and redaction, even if a
    // settings object is edited while an explicit test is still in flight.
    const snapshot = Object.fromEntries(IDENTITY_FIELDS.map((field) => [field, String(identity?.[field] ?? '')]));
    const key = fingerprint(snapshot);
    const group = this.checking.get(key) || new Set();
    // Independent callers retain independent cancellation ownership. Sharing
    // is safe only when both callers have the exact same external signal.
    const existing = [...group].find((operation) => operation.signal === signal);
    if (existing) return abortable(existing.promise, signal);
    const controller = new AbortController();
    const cancel = () => controller.abort();
    if (signal) signal.addEventListener('abort', cancel, { once: true });
    const operation = { signal };
    operation.promise = Promise.resolve().then(async () => {
      try {
        if (controller.signal.aborted) throw aborted();
        const result = await abortable(Promise.resolve().then(() => {
          if (controller.signal.aborted) throw aborted();
          return probe({ signal: controller.signal });
        }), controller.signal);
        if (controller.signal.aborted) throw aborted();
        const healthy = result?.ok === true && result.modelReady === true && result.harnessReady === true;
        const reason = healthy ? '' : sanitizeReason(result?.reason || result?.message ||
          '模型与执行器未同时通过测试', snapshot);
        const usage = result?.usage && typeof result.usage === 'object' ? { usage: usageCounts(result.usage) } : {};
        return this.save(key, { status: healthy ? 'healthy' : 'unavailable', reason, ...usage }, snapshot);
      } catch (error) {
        if (controller.signal.aborted || error?.code === 'ABORTED' || error?.name === 'AbortError') throw aborted();
        const reason = sanitizeReason(error?.message || '模型与执行器测试失败', snapshot);
        let receipt;
        try { receipt = this.save(key, { status: 'unavailable', reason }, snapshot); }
        catch (_) {
          const checkedAt = this.now();
          const failed = { status: 'unavailable', reason, checkedAt, expiresAt: checkedAt + this.ttlMs };
          this.receipts.set(key, failed);
          receipt = { fingerprint: key, ...failed };
        }
        const safe = new Error(reason);
        const code = sanitizeReason(error?.code, snapshot);
        safe.code = /^[A-Z0-9_]{1,50}$/.test(code) ? code : 'HEALTH_CHECK_FAILED';
        safe.receipt = receipt;
        throw safe;
      } finally {
        group.delete(operation);
        if (!group.size && this.checking.get(key) === group) this.checking.delete(key);
        if (signal) signal.removeEventListener('abort', cancel);
      }
    });
    group.add(operation);
    this.checking.set(key, group);
    return operation.promise;
  }

  save(key, value, identity) {
    const checkedAt = this.now();
    const receipt = { ...value, reason: sanitizeReason(value.reason, identity), checkedAt, expiresAt: checkedAt + this.ttlMs };
    const next = new Map(this.receipts);
    next.set(key, receipt);
    const recent = [...next].sort((a, b) => b[1].checkedAt - a[1].checkedAt).slice(0, 100);
    writeJson(this.file, { version: 1, receipts: Object.fromEntries(recent) });
    this.receipts = new Map(recent);
    return { fingerprint: key, ...receipt };
  }
}

module.exports = { AgentHealth };
