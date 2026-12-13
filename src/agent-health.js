'use strict';

const path = require('path');
const crypto = require('crypto');
const { readJson, writeJson } = require('./persistence');
const { usageCounts } = require('./tool-history');

const TTL_MS = 30 * 60 * 1000;
const IDENTITY_FIELDS = ['harness', 'engineVersion', 'adapterVersion', 'providerId', 'baseUrl', 'model', 'apiKey'];
const EMPTY = { checkedAt: null, expiresAt: null, reason: '' };
const PROBE_STOPS = ['done', 'max-steps', 'too-many-calls', 'loop', 'tool-timeout', 'too-many-errors', 'task-complete', 'unknown'];
const PROBE_CATEGORIES = ['incomplete', 'unexpected-tool-call', 'empty-response', 'response-mismatch', 'invalid-result', 'execution-error', 'readiness-incomplete'];
const ERROR_CODES = ['API_ERROR', 'NETWORK', 'TIMEOUT', 'INVALID_RESPONSE', 'STREAM_INCOMPLETE', 'MODEL_OUTPUT_LIMIT', 'RESPONSE_TOO_LARGE',
  'INVALID_URL', 'NO_KEY', 'LOGIN_REQUIRED', 'PI_DRIVER_ERROR', 'HEALTH_PROBE_FAILED', 'HEALTH_CHECK_FAILED', 'OTHER'];

// Diagnostic facts are finite labels/counts, never excerpts of the response,
// challenge, tool arguments, endpoint or provider exception payload.
function safeDiagnostic(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
    !['api-probe', 'native-probe', 'execution', 'readiness'].includes(value.phase) || !PROBE_CATEGORIES.includes(value.category)) return undefined;
  const result = { phase: value.phase, category: value.category };
  if (PROBE_STOPS.includes(value.stop)) result.stop = value.stop;
  if (Number.isInteger(value.toolCallCount) && value.toolCallCount >= 0) result.toolCallCount = Math.min(1000, value.toolCallCount);
  for (const key of ['responseMatched', 'responseEmpty', 'modelReady', 'harnessReady', 'ok']) {
    if (typeof value[key] === 'boolean') result[key] = value[key];
  }
  if (ERROR_CODES.includes(value.errorCode)) result.errorCode = value.errorCode;
  if (Number.isInteger(value.httpStatus) && value.httpStatus >= 100 && value.httpStatus <= 599) result.httpStatus = value.httpStatus;
  return result;
}

function executionDiagnostic(error) {
  return safeDiagnostic(error?.diagnostic) || safeDiagnostic({ phase: 'execution', category: 'execution-error',
    errorCode: ERROR_CODES.includes(error?.code) ? error.code : 'OTHER', httpStatus: error?.status });
}

function completeHealthProbe(result, nonce, mode = 'api') {
  const native = mode === 'native';
  const response = typeof result?.text === 'string' ? result.text.trim() : '';
  const validCalls = Array.isArray(result?.calls);
  const stop = PROBE_STOPS.includes(result?.stop) ? result.stop : 'unknown';
  const matched = response === nonce;
  const category = !result || typeof result !== 'object' || (!native && !validCalls) ? 'invalid-result'
    : !native && result.calls.length ? 'unexpected-tool-call'
      : !native && stop !== 'done' ? 'incomplete' : !response ? 'empty-response' : !matched ? 'response-mismatch' : '';
  if (category) {
    const labels = { 'invalid-result': '执行结果格式无效', 'unexpected-tool-call': '自检中尝试调用工具',
      incomplete: '执行回合未正常完成', 'empty-response': '未返回文本', 'response-mismatch': '校验回复不匹配' };
    const prefix = native ? '执行器未返回预期自检结果' : '所选模型与执行内核未完成最小自检';
    const error = new Error(prefix + '：' + labels[category]);
    error.code = 'HEALTH_PROBE_FAILED';
    error.diagnostic = safeDiagnostic({ phase: native ? 'native-probe' : 'api-probe', category,
      responseMatched: matched, responseEmpty: !response,
      ...(!native ? { stop, ...(validCalls ? { toolCallCount: result.calls.length } : {}) } : {}) });
    if (result?.usage && typeof result.usage === 'object') error.usage = usageCounts(result.usage);
    throw error;
  }
  return { ok: true, modelReady: true, harnessReady: true, ...(!native ? { usage: result.usage } : {}) };
}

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
  text = text.replace(/连接自检[\s\S]{0,160}?OB_HEALTH_[a-f0-9]{12}/gi, '[自检指令未保存]')
    .replace(/\bOB_HEALTH_[a-f0-9]{12}\b/gi, '[自检校验串已隐藏]');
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
          ...(safeDiagnostic(receipt.diagnostic) ? { diagnostic: safeDiagnostic(receipt.diagnostic) } : {}),
          ...(receipt.usage && typeof receipt.usage === 'object' ? { usage: usageCounts(receipt.usage) } : {}) });
      }
    }
  }

  inspect(identity) {
    const key = fingerprint(identity);
    const receipt = this.receipts.get(key);
    const result = { fingerprint: key, ...EMPTY, ...(receipt || {}) };
    result.reason = sanitizeReason(result.reason, identity);
    if (result.diagnostic) result.diagnostic = safeDiagnostic(result.diagnostic);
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
        const diagnostic = safeDiagnostic(result?.diagnostic) || (!healthy ? { phase: 'readiness', category: 'readiness-incomplete',
          ok: result?.ok === true, modelReady: result?.modelReady === true, harnessReady: result?.harnessReady === true } : undefined);
        return this.save(key, { status: healthy ? 'healthy' : 'unavailable', reason, ...usage,
          ...(diagnostic ? { diagnostic } : {}) }, snapshot);
      } catch (error) {
        if (controller.signal.aborted || error?.code === 'ABORTED' || error?.name === 'AbortError') throw aborted();
        const reason = sanitizeReason(error?.message || '模型与执行器测试失败', snapshot);
        const diagnostic = executionDiagnostic(error);
        const usage = error?.usage && typeof error.usage === 'object' ? { usage: usageCounts(error.usage) } : {};
        let receipt;
        try { receipt = this.save(key, { status: 'unavailable', reason, diagnostic, ...usage }, snapshot); }
        catch (_) {
          const checkedAt = this.now();
          const failed = { status: 'unavailable', reason, diagnostic, ...usage, checkedAt, expiresAt: checkedAt + this.ttlMs };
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
    const diagnostic = safeDiagnostic(value.diagnostic);
    const receipt = { status: value.status, reason: sanitizeReason(value.reason, identity),
      ...(diagnostic ? { diagnostic } : {}),
      ...(value.usage && typeof value.usage === 'object' ? { usage: usageCounts(value.usage) } : {}),
      checkedAt, expiresAt: checkedAt + this.ttlMs };
    const next = new Map(this.receipts);
    next.set(key, receipt);
    const recent = [...next].sort((a, b) => b[1].checkedAt - a[1].checkedAt).slice(0, 100);
    writeJson(this.file, { version: 1, receipts: Object.fromEntries(recent) });
    this.receipts = new Map(recent);
    return { fingerprint: key, ...receipt };
  }
}

module.exports = { AgentHealth, completeHealthProbe, fingerprint };
