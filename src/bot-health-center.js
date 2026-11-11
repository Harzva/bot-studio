'use strict';

// Fleet-level health for every Bot: a cheap static grade plus optional real
// model probes ("你好" reply and a tool call). Results are keyed by the exact
// model configuration so 40 Bots that share one provider/model do not send 40
// identical paid requests. No key, URL query or response body is persisted.

const crypto = require('crypto');
const path = require('path');
const { readJson, writeJson } = require('./persistence');

const TTL_MS = 24 * 60 * 60 * 1000;
const MAX_RECEIPTS = 200;
const REST_MS = 60 * 1000;
const MODEL_WEIGHTS = { config: 20, hello: 45, tools: 35 };
const LAYER_CHECKS = Object.freeze({
  bot: Object.freeze(['binding']),
  harness: Object.freeze(['wiring']),
  model: Object.freeze(['config', 'hello', 'tools']),
});
const CHECK_IDS = Object.freeze(['binding', 'config', 'hello', 'tools', 'wiring']);
const LAYER_IDS = Object.freeze(['bot', 'harness', 'model']);
const HEALTHY = 100;

function scrub(value, apiKey) {
  let text = typeof value === 'string' ? value : '';
  const key = String(apiKey || '');
  if (key) {
    for (const secret of new Set([key, encodeURIComponent(key)])) text = text.split(secret).join('[已隐藏]');
  }
  text = text.replace(/Bearer\s+[^\s"'<>,;]+/gi, 'Bearer [已隐藏]')
    .replace(/\b(?:sk|xai)-[A-Za-z0-9_-]{8,}/g, '[已隐藏]')
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|authorization|credential)\s*["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi, '$1[已隐藏]')
    .replace(/https?:\/\/[^\s"'<>]+/gi, (source) => {
      try { const url = new URL(source); return url.origin + url.pathname; }
      catch (_) { return '[网址已隐藏]'; }
    });
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').slice(0, 300);
}

function errorCode(error, apiKey) {
  const code = typeof error?.code === 'string' ? error.code : '';
  const status = Number(error?.status || error?.httpStatus || 0);
  const meta = status >= 100 && status <= 599 ? { httpStatus: status } : {};
  const known = {
    NO_KEY: 'no_key',
    LOGIN_REQUIRED: 'login_required',
    API_ERROR: 'api_error',
    NETWORK: 'network',
    TIMEOUT: 'timeout',
    INVALID_RESPONSE: 'invalid_response',
    STREAM_INCOMPLETE: 'truncated',
    RESPONSE_TOO_LARGE: 'response_too_large',
    INVALID_URL: 'invalid_url',
    ABORTED: 'aborted',
    AGUI_ENTRY_UNSUPPORTED: 'external_unsupported',
  };
  if (known[code]) return { detailCode: known[code], ...meta };
  return { detailCode: 'check_failed', reason: scrub(error?.message || '', apiKey) };
}

function identityOf(identity = {}) {
  const digest = crypto.createHash('sha256');
  digest.update(JSON.stringify([
    String(identity.providerId || '').trim(),
    String(identity.baseUrl || '').trim(),
    String(identity.model || '').trim(),
    String(identity.apiKey || ''),
  ]));
  return digest.digest('hex');
}

function weightOf(id) {
  if (id === 'binding' || id === 'wiring') return 100;
  return MODEL_WEIGHTS[id] || 0;
}

function layerOf(id, checks, { toolsEnabled = false } = {}) {
  const wanted = LAYER_CHECKS[id] || [];
  const rows = wanted.map((checkId) => (checks || []).find((row) => row && row.id === checkId)).filter(Boolean);
  const requiredIds = id === 'model'
    ? ['config', 'hello', ...(toolsEnabled ? ['tools'] : [])]
    : wanted.slice();
  const required = rows.filter((row) => requiredIds.includes(row.id));
  const failures = rows.filter((row) => row.status === 'fail');
  const requiredFailures = failures.filter((row) => requiredIds.includes(row.id));
  const requiredUnknown = required.some((row) => !['pass', 'fail'].includes(row.status));
  const scored = rows.filter((row) => row.status === 'pass' || row.status === 'fail');
  const total = scored.reduce((sum, row) => sum + weightOf(row.id), 0);
  const earned = scored.filter((row) => row.status === 'pass').reduce((sum, row) => sum + weightOf(row.id), 0);
  let status;
  if (requiredFailures.length) status = 'unhealthy';
  else if (failures.length) status = 'degraded';
  else if (!rows.length || rows.every((row) => row.status === 'skip')) status = 'unchecked';
  else if (requiredUnknown) status = 'unverified';
  else if (required.length && required.every((row) => row.status === 'pass')) status = 'healthy';
  else status = 'unchecked';
  let score = total ? Math.round((earned / total) * 100) : null;
  if (score !== null && status === 'unhealthy') score = Math.min(score, 59);
  if (!required.length || (requiredUnknown && !requiredFailures.length)) score = null;
  const detailCode = failures[0]?.detailCode || rows.find((row) => row.status === 'unverified')?.detailCode ||
    rows.find((row) => row.status === 'pass')?.detailCode || 'not_checked';
  return { id, status, score, detailCode, checks: wanted.slice() };
}

function layersOf(checks, options = {}) {
  return Object.fromEntries(LAYER_IDS.map((id) => [id, layerOf(id, checks, options)]));
}

function overallOf(layers) {
  const states = LAYER_IDS.map((id) => layers?.[id]?.status).filter((state) => state && state !== 'not_applicable');
  if (states.includes('unhealthy')) return 'unhealthy';
  if (states.includes('degraded')) return 'degraded';
  if (states.includes('unverified')) return 'unverified';
  if (states.includes('unchecked')) return 'unchecked';
  return states.length ? 'healthy' : 'unchecked';
}

function bottleneckOf(layers) {
  const rank = { unhealthy: 0, degraded: 1, unverified: 2, unchecked: 3, healthy: 4, not_applicable: 5 };
  return LAYER_IDS
    .filter((id) => layers?.[id] && layers[id].status !== 'not_applicable')
    .sort((a, b) => (rank[layers[a].status] ?? 9) - (rank[layers[b].status] ?? 9))[0] || null;
}

function scoreOf(checks, options = {}) {
  const layers = layersOf(checks, options);
  const scores = LAYER_IDS.map((id) => layers[id].score).filter((score) => Number.isFinite(score));
  const allScored = LAYER_IDS.every((id) => Number.isFinite(layers[id].score));
  return {
    score: allScored ? Math.min(...scores) : null,
    status: overallOf(layers),
    bottleneck: bottleneckOf(layers),
    layers,
  };
}

// Magpie rests a provider for a minute after a quota/rate refusal or an
// upstream failure instead of spending every later request on a doomed try.
// The health center does the same for bulk checks; a single explicit retry
// can still bypass it.
function restUntilOf(checks, now) {
  const rest = (checks || []).some((check) =>
    check && check.status === 'fail' && (check.httpStatus === 429 || check.httpStatus >= 500));
  return rest ? now + REST_MS : 0;
}

function check(id, status, detailCode, extra = {}) {
  return { id, status, detailCode, ...extra };
}

function bindingCheck(binding) {
  if (!binding) return check('binding', 'unverified', 'binding_unverified');
  if (binding.ok === true) {
    return check('binding', 'pass', 'binding_ok', {
      executorId: binding.executorId,
      transport: binding.transport,
    });
  }
  return check('binding', 'fail', binding.detailCode || 'binding_invalid', {
    executorId: binding.executorId,
    transport: binding.transport,
    reason: scrub(binding.reason, ''),
  });
}

function wiringCheck(wiring) {
  if (!wiring) return check('wiring', 'unverified', 'wiring_unverified');
  if (wiring.ok === true) {
    return check('wiring', 'pass', 'wiring_ok', {
      harness: wiring.harness,
      evidence: wiring.evidence || 'static',
    });
  }
  return check('wiring', wiring.status === 'unverified' ? 'unverified' : 'fail',
    wiring.detailCode || 'wiring_missing', {
      harness: wiring.harness,
      evidence: wiring.evidence || 'static',
      reason: scrub(wiring.reason, ''),
    });
}

function modelChecks(bot, api) {
  const model = String(bot?.model || '').trim() || String(api?.model || '').trim();
  const providerId = String(bot?.providerId || '');
  const hasKey = Boolean(api?.apiKey);
  const detailCode = !hasKey ? 'no_key' : !model ? 'no_model' : !api?.baseUrl ? 'no_base_url' : 'config_ok';
  return [
    check('config', detailCode === 'config_ok' ? 'pass' : 'fail', detailCode,
    { model, providerId }),
    check('hello', 'unverified', 'not_checked'),
    check('tools', 'unverified', 'not_checked'),
  ];
}

async function probeHello(chat, { apiKey, signal }) {
  const started = Date.now();
  try {
    const result = await chat({ messages: [{ role: 'user', content: '你好' }], maxTokens: 200, signal });
    const text = typeof result?.text === 'string' ? result.text.trim() : '';
    const elapsed = Date.now() - started;
    if (!text) return check('hello', 'fail', 'reply_empty', { ms: elapsed });
    return check('hello', 'pass', 'reply_ok', {
      ms: elapsed,
      sample: scrub(text.slice(0, 40), apiKey),
    });
  } catch (error) {
    const info = errorCode(error, apiKey);
    return check('hello', 'fail', info.detailCode, { ms: Date.now() - started, ...info });
  }
}

const PING_TOOL = Object.freeze({
  type: 'function',
  function: {
    name: 'health_ping',
    description: 'Health check ping. Call this tool with ok=true.',
    parameters: {
      type: 'object',
      properties: { ok: { type: 'boolean' } },
      required: ['ok'],
      additionalProperties: false,
    },
  },
});

async function probeTools(chat, { apiKey, signal }) {
  const started = Date.now();
  try {
    const result = await chat({
      messages: [{ role: 'user', content: '请调用 health_ping 工具，参数 ok=true。只发起工具调用即可。' }],
      tools: [PING_TOOL],
      maxTokens: 200,
      signal,
    });
    const elapsed = Date.now() - started;
    const calls = Array.isArray(result?.tool_calls) ? result.tool_calls : [];
    const names = calls.map((call) => call?.function?.name).filter((name) => typeof name === 'string');
    if (names.includes('health_ping')) return check('tools', 'pass', 'tool_ok', { ms: elapsed, tool: 'health_ping' });
    return check('tools', 'fail', names.length ? 'tool_other' : 'tool_missing', {
      ms: elapsed,
      tool: names.slice(0, 3).join(',') || undefined,
    });
  } catch (error) {
    const info = errorCode(error, apiKey);
    return check('tools', 'fail', info.detailCode, { ms: Date.now() - started, ...info });
  }
}

class BotHealthCenter {
  constructor(dir, options = {}) {
    this.file = path.join(dir, 'bot-health-center.json');
    this.now = typeof options.now === 'function' ? options.now : Date.now;
    this.ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs > 0 ? options.ttlMs : TTL_MS;
    this.inflight = new Map();
    const loaded = readJson(this.file, { version: 1, receipts: {} }, (data) =>
      Boolean(data) && data.version === 1 && data.receipts && typeof data.receipts === 'object' && !Array.isArray(data.receipts));
    this.warning = loaded.warning || '';
    this.receipts = new Map();
    for (const [key, receipt] of Object.entries(loaded.value.receipts || {})) {
      const clean = this.cleanReceipt(receipt);
      if (/^[a-f0-9]{64}$/.test(key) && clean) this.receipts.set(key, { ...clean, identityKey: key });
    }
  }

  cleanReceipt(receipt) {
    if (!receipt || !Array.isArray(receipt.checks) || !Number.isFinite(receipt.checkedAt)) return null;
    const checks = receipt.checks
      .filter((row) => row && CHECK_IDS.includes(row.id) && ['pass', 'fail', 'skip', 'unverified'].includes(row.status))
      .map((row) => {
        const clean = { id: row.id, status: row.status, detailCode: typeof row.detailCode === 'string' ? row.detailCode.slice(0, 40) : 'unknown' };
        for (const key of ['model', 'providerId', 'harness', 'tool']) {
          if (typeof row[key] === 'string') clean[key] = row[key].slice(0, 120);
        }
        for (const key of ['ms', 'httpStatus']) {
          if (Number.isFinite(row[key]) && row[key] >= 0) clean[key] = Math.round(row[key]);
        }
        if (typeof row.reason === 'string' && row.reason) clean.reason = row.reason.slice(0, 300);
        if (typeof row.sample === 'string' && row.sample) clean.sample = row.sample.slice(0, 60);
        return clean;
      });
    const score = scoreOf(checks, { toolsEnabled: receipt.toolsEnabled === true });
    return {
      checks,
      score: score.score,
      status: score.status,
      bottleneck: score.bottleneck,
      layers: score.layers,
      checkedAt: receipt.checkedAt,
      expiresAt: Number.isFinite(receipt.expiresAt) ? receipt.expiresAt : receipt.checkedAt + this.ttlMs,
      restUntil: Number.isFinite(receipt.restUntil) && receipt.restUntil > receipt.checkedAt ? receipt.restUntil : 0,
      model: typeof receipt.model === 'string' ? receipt.model.slice(0, 120) : '',
      providerId: typeof receipt.providerId === 'string' ? receipt.providerId.slice(0, 120) : '',
      sample: typeof receipt.sample === 'string' ? receipt.sample.slice(0, 60) : '',
      toolsEnabled: receipt.toolsEnabled === true,
    };
  }

  inspect(identity) {
    const key = identityOf(identity);
    const receipt = this.receipts.get(key);
    if (!receipt) {
      return {
        identityKey: key,
        status: 'unchecked',
        overall: 'unchecked',
        score: null,
        checks: [],
        layers: layersOf([]),
        bottleneck: null,
        checkedAt: null,
        expiresAt: null,
      };
    }
    const stale = this.now() >= receipt.expiresAt || this.now() < receipt.checkedAt;
    if (stale) return { ...receipt, identityKey: key, status: 'stale', overall: receipt.status, stale: true, cooling: false };
    if (this.inflight.has(key)) return { ...receipt, identityKey: key, status: 'checking' };
    return { ...receipt, identityKey: key, cooling: this.now() < receipt.restUntil };
  }

  rows(bots, describe) {
    const counts = new Map();
    const rows = [];
    for (const bot of Array.isArray(bots) ? bots : []) {
      if (!bot || typeof bot.id !== 'string') continue;
      const info = describe(bot);
      const external = !info.identity;
      const binding = bindingCheck(info.binding);
      const wiring = wiringCheck(info.wiring);
      let health;
      if (external) {
        const detailCode = info.detailCode || 'not_checked';
        const model = info.status === 'unhealthy'
          ? check('config', 'fail', detailCode)
          : check('config', 'unverified', detailCode);
        const checks = [
          binding,
          model,
          check('hello', 'unverified', detailCode),
          check('tools', 'unverified', detailCode),
          wiring,
        ];
        const summary = scoreOf(checks, { toolsEnabled: bot.toolsEnabled === true });
        health = {
          identityKey: '',
          checks,
          ...summary,
          status: summary.status,
          overall: summary.status,
          checkedAt: null,
          expiresAt: null,
        };
      } else {
        const inspected = this.inspect(info.identity);
        const checks = inspected.checks && inspected.checks.length
          ? inspected.checks.map((row) => {
            if (row.id === 'binding') return binding;
            if (row.id === 'wiring') return wiring;
            return row;
          })
          : [
            binding,
            check('config', 'skip', 'not_checked'),
            check('hello', 'skip', 'not_checked'),
            check('tools', 'skip', 'not_checked'),
            wiring,
          ];
        const summary = scoreOf(checks, { toolsEnabled: bot.toolsEnabled === true });
        const status = inspected.status === 'stale' || inspected.status === 'checking'
          ? inspected.status : summary.status;
        health = {
          ...inspected,
          checks,
          layers: summary.layers,
          bottleneck: summary.bottleneck,
          score: summary.score,
          status,
          overall: inspected.stale ? inspected.overall : summary.status,
          stale: Boolean(inspected.stale),
        };
      }
      if (health.identityKey) counts.set(health.identityKey, (counts.get(health.identityKey) || 0) + 1);
      rows.push({
        id: bot.id,
        name: String(bot.name || bot.id),
        avatar: typeof bot.avatar === 'string' ? bot.avatar.slice(0, 80) : '',
        color: /^#[0-9a-f]{6}$/i.test(String(bot.color || '')) ? String(bot.color) : '',
        createdAt: Number.isFinite(bot.createdAt) ? bot.createdAt : 0,
        avatarChoice: bot.avatarChoice === 'manual' ? 'manual' : '',
        providerId: String(info.providerId || bot.providerId || ''),
        model: String(info.model || bot.model || ''),
        harness: String(bot.harness || ''),
        toolsEnabled: bot.toolsEnabled === true,
        external: Boolean(info.external),
        inherited: Boolean(info.inherited),
        identityKey: health.identityKey,
        status: health.status,
        overall: health.overall || health.status,
        stale: Boolean(health.stale),
        score: health.score,
        layers: health.layers,
        bottleneck: health.bottleneck,
        checks: health.checks,
        detailCode: health.detailCode,
        sample: health.sample || '',
        checkedAt: health.checkedAt || null,
        expiresAt: health.expiresAt || null,
        restUntil: health.restUntil || 0,
        cooling: Boolean(health.cooling),
        sharedWith: health.identityKey ? counts.get(health.identityKey) || 1 : 1,
      });
    }
    for (const row of rows) row.sharedWith = row.identityKey ? counts.get(row.identityKey) || 1 : 1;
    return rows;
  }

  async check(bot, { identity, chat, wiring = null, binding = null, modelFailure = null, signal, force = false }) {
    const toolsEnabled = bot?.toolsEnabled === true;
    if (!identity) {
      const checks = [
        bindingCheck(binding),
        check('config', modelFailure ? 'fail' : 'unverified', modelFailure || 'external_unsupported'),
        check('hello', modelFailure ? 'skip' : 'unverified', modelFailure || 'external_unsupported'),
        check('tools', modelFailure ? 'skip' : 'unverified', modelFailure || 'external_unsupported'),
        wiringCheck(wiring),
      ];
      const score = scoreOf(checks, { toolsEnabled });
      return {
        identityKey: '',
        checks,
        ...score,
        checkedAt: this.now(),
        expiresAt: this.now() + this.ttlMs,
        toolsEnabled,
      };
    }
    const key = identityOf(identity);
    if (this.inflight.has(key)) return this.inflight.get(key);
    const existing = this.receipts.get(key);
    if (!force && existing && this.now() >= existing.checkedAt &&
        this.now() < existing.expiresAt && this.now() < existing.restUntil) {
      return { ...existing, identityKey: key, cooling: true, skipped: true };
    }
    const operation = (async () => {
      const checks = [
        bindingCheck(binding),
        ...modelChecks(bot, identity),
        wiringCheck(wiring),
      ];
      const config = checks.find((row) => row.id === 'config');
      if (config?.status === 'pass') {
        const options = { apiKey: identity.apiKey, signal };
        const hello = await probeHello(chat, options);
        checks[checks.findIndex((row) => row.id === 'hello')] = hello;
        if (signal?.aborted) throw Object.assign(new Error('检测已取消'), { code: 'ABORTED' });
        const tools = await probeTools(chat, options);
        checks[checks.findIndex((row) => row.id === 'tools')] = tools;
      } else {
        checks[checks.findIndex((row) => row.id === 'hello')] = check('hello', 'skip', 'not_checked');
        checks[checks.findIndex((row) => row.id === 'tools')] = check('tools', 'skip', 'not_checked');
      }
      const ordered = CHECK_IDS.map((id) => checks.find((row) => row.id === id));
      const score = scoreOf(ordered, { toolsEnabled });
      const checkedAt = this.now();
      const restUntil = restUntilOf(ordered, checkedAt);
      const receipt = this.cleanReceipt({
        checks: ordered,
        checkedAt,
        expiresAt: checkedAt + this.ttlMs,
        restUntil,
        model: String(bot?.model || identity.model || ''),
        providerId: String(bot?.providerId || ''),
        sample: ordered.find((row) => row.id === 'hello')?.sample || '',
        toolsEnabled,
      }) || {
        checks: ordered,
        ...score,
        checkedAt,
        expiresAt: checkedAt + this.ttlMs,
        toolsEnabled,
      };
      const stored = this.save(key, receipt);
      return { ...stored, cooling: this.now() < stored.restUntil };
    })();
    this.inflight.set(key, operation);
    try { return await operation; }
    finally { this.inflight.delete(key); }
  }

  save(key, receipt) {
    const next = new Map(this.receipts);
    next.set(key, receipt);
    const recent = [...next].sort((a, b) => b[1].checkedAt - a[1].checkedAt).slice(0, MAX_RECEIPTS);
    try {
      writeJson(this.file, { version: 1, receipts: Object.fromEntries(recent) });
      this.receipts = new Map(recent);
    } catch (error) {
      this.warning = '健康检测结果无法保存：' + scrub(error?.message, '');
      this.receipts = next;
    }
    return { ...receipt, identityKey: key };
  }
}

module.exports = {
  BotHealthCenter,
  identityOf,
  layersOf,
  overallOf,
  scoreOf,
  scrub,
  CHECK_IDS,
  LAYER_IDS,
  LAYER_CHECKS,
  MODEL_WEIGHTS,
};
