'use strict';

// Generic Read-Only Slot Bus (Health Center / Right-Pane status cards) and
// Read-Only onTaskSettled Settlement Hook.
// Follows the DSH thin-host pattern: SHA-256 optimistic slotRevision, strict pure-JSON
// schemas (zero HTML/DOM strings, zero credentials, zero SQLite write handles), and
// per-plugin fault/timeout isolation so a misbehaving plugin never degrades core Bots.
const crypto = require('node:crypto');
const {
  plain,
  canonical,
  validateValue,
  id: validateId,
} = require('./desktop-plugin-contract');

const SUPPORTED_SLOTS = Object.freeze(['health-center', 'right-pane']);
const MAX_CARD_BYTES = 32 * 1024;
const DEFAULT_PROVIDER_TIMEOUT_MS = 1500;
const DEFAULT_HOOK_TIMEOUT_MS = 2000;

const SECRET_KEY_RE = /(?:token|secret|password|passwd|apikey|api_key|authorization|cookie|privatekey|private_key|credential)/i;

const SLOT_CARD_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['id', 'title', 'status', 'summary'],
  properties: {
    id: { type: 'string', minLength: 1, maxLength: 96 },
    title: { type: 'string', minLength: 1, maxLength: 120 },
    status: { type: 'string', enum: ['ok', 'warn', 'bad', 'unknown'] },
    summary: { type: 'string', minLength: 0, maxLength: 600 },
    updatedAt: { type: 'string', minLength: 1, maxLength: 64 },
    badge: { type: 'string', minLength: 1, maxLength: 48 },
    metrics: {
      type: 'array',
      maxItems: 12,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['label', 'value'],
        properties: {
          label: { type: 'string', minLength: 1, maxLength: 48 },
          value: { type: 'string', minLength: 0, maxLength: 96 },
          tone: { type: 'string', enum: ['neutral', 'ok', 'warn', 'bad'] },
        },
      },
    },
  },
});

function deepFreeze(obj) {
  if (obj && typeof obj === 'object') {
    for (const v of Object.values(obj)) deepFreeze(v);
    Object.freeze(obj);
  }
  return obj;
}

function assertNoHtmlTags(value, pathLabel = 'card') {
  if (typeof value === 'string') {
    if (/<(?:script|iframe|object|embed|style|img|svg)\b/i.test(value)) {
      throw Object.assign(new Error(`HTML/script markup forbidden in read-only slot field ${pathLabel}`), { code: 'SLOT_CARD_UNSAFE_MARKUP' });
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((v, i) => assertNoHtmlTags(v, `${pathLabel}[${i}]`));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (SECRET_KEY_RE.test(k)) {
        throw Object.assign(new Error(`Secret-like field forbidden in read-only slot: ${k}`), { code: 'SLOT_CARD_SECRET_FORBIDDEN' });
      }
      assertNoHtmlTags(v, `${pathLabel}.${k}`);
    }
  }
}

function withTimeout(promise, timeoutMs, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(Object.assign(new Error(`${label} timed out after ${timeoutMs}ms`), { code: 'PLUGIN_SLOT_TIMEOUT' }));
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([Promise.resolve().then(promise), timeout]).finally(() => clearTimeout(timer));
}

function sanitizeTaskSettledSnapshot(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const status = ['completed', 'failed', 'canceled', 'interrupted', 'unknown'].includes(src.status)
    ? src.status
    : 'unknown';
  const base = {
    schema: 'openbot.task-settled/1',
    taskId: typeof src.taskId === 'string' ? src.taskId.slice(0, 128) : '',
    requestId: typeof src.requestId === 'string' ? src.requestId.slice(0, 128) : null,
    botId: typeof src.botId === 'string' ? src.botId.slice(0, 96) : '',
    botName: typeof src.botName === 'string' ? src.botName.slice(0, 120) : '',
    status,
    startedAt: typeof src.startedAt === 'string' ? src.startedAt.slice(0, 64) : null,
    finishedAt: typeof src.finishedAt === 'string' ? src.finishedAt.slice(0, 64) : new Date().toISOString(),
    durationMs: Number.isFinite(src.durationMs) && src.durationMs >= 0 ? Math.round(src.durationMs) : 0,
    toolCount: Number.isSafeInteger(src.toolCount) && src.toolCount >= 0 ? src.toolCount : 0,
    summary: typeof src.summary === 'string' ? src.summary.slice(0, 1000) : '',
    errorCode: typeof src.errorCode === 'string' ? src.errorCode.slice(0, 80) : null,
    workspaceBound: Boolean(src.workspaceBound),
  };
  const clean = plain(base);
  clean.revision = crypto.createHash('sha256').update(canonical(clean)).digest('hex');
  return deepFreeze(clean);
}

function createPluginSlotBus({
  providerTimeoutMs = DEFAULT_PROVIDER_TIMEOUT_MS,
  hookTimeoutMs = DEFAULT_HOOK_TIMEOUT_MS,
} = {}) {
  const slotProviders = new Map(SUPPORTED_SLOTS.map(s => [s, new Map()]));
  const taskSettledHandlers = new Map();

  function registerSlotProvider({ pluginId, slotId, provider } = {}) {
    validateId(pluginId);
    if (!slotProviders.has(slotId)) {
      throw Object.assign(new Error(`Unsupported slotId: ${String(slotId)}`), { code: 'PLUGIN_SLOT_INVALID' });
    }
    if (typeof provider !== 'function') {
      throw Object.assign(new Error('Slot provider must be a function'), { code: 'PLUGIN_SLOT_INVALID' });
    }
    const bucket = slotProviders.get(slotId);
    bucket.set(pluginId, provider);
    return () => {
      if (bucket.get(pluginId) === provider) bucket.delete(pluginId);
    };
  }

  async function collectSlotCards(slotId, context = {}) {
    if (!slotProviders.has(slotId)) {
      throw Object.assign(new Error(`Unsupported slotId: ${String(slotId)}`), { code: 'PLUGIN_SLOT_INVALID' });
    }
    const frozenContext = deepFreeze(plain({
      slotId,
      requestedAt: typeof context.requestedAt === 'string' ? context.requestedAt : new Date().toISOString(),
    }));
    const entries = [...slotProviders.get(slotId).entries()].sort((a, b) => a[0].localeCompare(b[0]));
    const cards = [];

    await Promise.all(entries.map(async ([pluginId, provider]) => {
      try {
        const raw = await withTimeout(() => provider(frozenContext), providerTimeoutMs, `slot:${slotId}:${pluginId}`);
        if (raw === null || raw === undefined) return;
        const validated = validateValue(SLOT_CARD_SCHEMA, raw);
        assertNoHtmlTags(validated, `${pluginId}/${validated.id}`);
        if (Buffer.byteLength(canonical(validated), 'utf8') > MAX_CARD_BYTES) {
          throw Object.assign(new Error('Slot card exceeds 32 KiB limit'), { code: 'SLOT_CARD_TOO_LARGE' });
        }
        cards.push({ pluginId, degraded: false, ...validated });
      } catch (err) {
        cards.push({
          pluginId,
          degraded: true,
          id: `${pluginId}-unavailable`,
          title: pluginId,
          status: 'unknown',
          summary: `状态暂不可用（${err?.code || 'PROVIDER_ERROR'}）`,
        });
      }
    }));

    cards.sort((a, b) => `${a.pluginId}:${a.id}`.localeCompare(`${b.pluginId}:${b.id}`));
    const revision = crypto.createHash('sha256').update(canonical({ slotId, cards })).digest('hex');
    return deepFreeze({
      schema: 'openbot.slot-cards/1',
      slotId,
      revision,
      cards,
    });
  }

  function subscribeTaskSettled({ pluginId, handler } = {}) {
    validateId(pluginId);
    if (typeof handler !== 'function') {
      throw Object.assign(new Error('onTaskSettled handler must be a function'), { code: 'PLUGIN_HOOK_INVALID' });
    }
    taskSettledHandlers.set(pluginId, handler);
    return () => {
      if (taskSettledHandlers.get(pluginId) === handler) taskSettledHandlers.delete(pluginId);
    };
  }

  async function emitTaskSettled(rawSnapshot) {
    const snapshot = sanitizeTaskSettledSnapshot(rawSnapshot);
    const subs = [...taskSettledHandlers.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    const deliveries = await Promise.all(subs.map(async ([pluginId, handler]) => {
      try {
        await withTimeout(() => handler(snapshot), hookTimeoutMs, `onTaskSettled:${pluginId}`);
        return { pluginId, ok: true };
      } catch (err) {
        return { pluginId, ok: false, code: err?.code || 'HOOK_ERROR', error: String(err?.message || err).slice(0, 200) };
      }
    }));
    return deepFreeze({
      revision: snapshot.revision,
      taskId: snapshot.taskId,
      delivered: deliveries.filter(d => d.ok).length,
      failed: deliveries.filter(d => !d.ok).length,
      deliveries,
    });
  }

  return Object.freeze({
    registerSlotProvider,
    collectSlotCards,
    subscribeTaskSettled,
    emitTaskSettled,
    listSlotProviders: slotId => [...(slotProviders.get(slotId)?.keys() || [])].sort(),
    listTaskSettledSubscribers: () => [...taskSettledHandlers.keys()].sort(),
  });
}

module.exports = {
  SUPPORTED_SLOTS,
  SLOT_CARD_SCHEMA,
  sanitizeTaskSettledSnapshot,
  createPluginSlotBus,
};
