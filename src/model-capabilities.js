'use strict';

const crypto = require('node:crypto');

const SOURCE_RANK = Object.freeze({
  unknown: 0,
  'builtin-catalog': 1,
  'codex-catalog': 2,
  'provider-catalog': 3,
  'local-override': 4,
});

const WINDOW_FIELDS = [
  'context_window', 'contextWindow', 'context_length', 'contextLength',
  'max_context_length', 'maxContextLength', 'max_input_tokens', 'maxInputTokens',
  'limits.context_window', 'limits.contextWindow', 'contextWindowTokens',
];
const OUTPUT_FIELDS = [
  'max_output_tokens', 'maxOutputTokens', 'max_completion_tokens',
  'maxCompletionTokens', 'output_token_limit', 'outputTokenLimit',
  'limits.max_output_tokens', 'limits.maxOutputTokens',
];

const CACHE_SCHEMA = 1;
const cache = new Map();
const scopeVersions = new Map();
const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const endpointDigest = value => digest(String(value || ''));
const positive = value => Number.isSafeInteger(value) && value > 0 && value <= Number.MAX_SAFE_INTEGER;
const pathValue = (value, path) => path.split('.').reduce((row, key) => row && typeof row === 'object' ? row[key] : undefined, value);
const digestFields = record => ({
  modelId: record.modelId,
  contextWindowTokens: record.contextWindowTokens,
  maxOutputTokens: record.maxOutputTokens,
  source: record.source,
  unknownReason: record.unknownReason,
  fieldReasons: record.fieldReasons,
  fieldSources: record.fieldSources,
});

function readField(raw, fields) {
  let invalid = false;
  for (const field of fields) {
    const value = pathValue(raw, field);
    if (value === undefined || value === null || value === '') continue;
    if (positive(value)) return { value, invalid: false };
    invalid = true;
  }
  return { value: null, invalid };
}

function capability({ modelId, contextWindowTokens = null, maxOutputTokens = null,
  source = 'unknown', observedAt = null, unknownReason = null, fieldReasons = null, fieldSources = null } = {}) {
  const window = positive(contextWindowTokens) ? contextWindowTokens : null;
  const output = positive(maxOutputTokens) ? maxOutputTokens : null;
  const normalizedSource = Object.hasOwn(SOURCE_RANK, source) ? source : 'unknown';
  const sourceFor = field => {
    if (window === null && field === 'contextWindowTokens') return 'unknown';
    if (output === null && field === 'maxOutputTokens') return 'unknown';
    const explicit = fieldSources && fieldSources[field];
    return Object.hasOwn(SOURCE_RANK, explicit) ? explicit : normalizedSource;
  };
  const reasons = {
    contextWindowTokens: window === null ? fieldReasons?.contextWindowTokens || 'missing' : null,
    maxOutputTokens: output === null ? fieldReasons?.maxOutputTokens || 'missing' : null,
  };
  const reason = unknownReason || (window === null || output === null
    ? (window === null && output === null
      ? (reasons.contextWindowTokens === 'invalid' || reasons.maxOutputTokens === 'invalid' ? 'invalid' : 'missing') : 'partial') : null);
  const record = {
    modelId: typeof modelId === 'string' ? modelId : '',
    contextWindowTokens: window,
    maxOutputTokens: output,
    source: normalizedSource,
    observedAt: typeof observedAt === 'string' ? observedAt : null,
    unknownReason: reason,
    fieldReasons: reasons,
    fieldSources: {
      contextWindowTokens: sourceFor('contextWindowTokens'),
      maxOutputTokens: sourceFor('maxOutputTokens'),
    },
  };
  // Observation time is audit metadata, not a capability value. Re-discovering
  // the same window/output at a later time must not look like capability drift.
  record.digest = digest(digestFields(record));
  return record;
}

function validCapabilityRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
  if (record.schema !== undefined && record.schema !== CACHE_SCHEMA) return false;
  if (typeof record.modelId !== 'string' || !Object.hasOwn(SOURCE_RANK, record.source)) return false;
  if (record.contextWindowTokens !== null && !positive(record.contextWindowTokens)) return false;
  if (record.maxOutputTokens !== null && !positive(record.maxOutputTokens)) return false;
  if (typeof record.digest !== 'string' || !/^[a-f0-9]{64}$/.test(record.digest)) return false;
  return digest(digestFields(record)) === record.digest;
}

function fromRaw(raw, { modelId = '', source = 'unknown', observedAt = new Date().toISOString() } = {}) {
  const window = readField(raw, WINDOW_FIELDS);
  const output = readField(raw, OUTPUT_FIELDS);
  return capability({
    modelId,
    contextWindowTokens: window.value,
    maxOutputTokens: output.value,
    source,
    observedAt,
    fieldReasons: {
      contextWindowTokens: window.value === null ? (window.invalid ? 'invalid' : 'missing') : null,
      maxOutputTokens: output.value === null ? (output.invalid ? 'invalid' : 'missing') : null,
    },
  });
}

function normalizeCatalogEntry(raw, { source = 'provider-catalog', observedAt = new Date().toISOString() } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new TypeError('模型目录条目无效');
  const id = typeof raw.id === 'string' ? raw.id : typeof raw.model === 'string' ? raw.model : '';
  if (!id) throw new TypeError('模型目录条目缺少 id');
  const name = typeof raw.name === 'string' ? raw.name
    : typeof raw.display_name === 'string' ? raw.display_name
      : typeof raw.displayName === 'string' ? raw.displayName : id;
  const cap = fromRaw(raw, { modelId: id, source, observedAt });
  return {
    id,
    name,
    contextWindowTokens: cap.contextWindowTokens,
    maxOutputTokens: cap.maxOutputTokens,
    capabilitySource: cap.source,
    capabilityObservedAt: cap.observedAt,
    capabilityUnknownReason: cap.unknownReason,
    capabilityDigest: cap.digest,
    capability: cap,
  };
}

function scopeBase({ providerId = '', endpointDigest: endpointHash = '', accountIdentityDigest = '' } = {}) {
  return [String(providerId || ''), String(endpointHash || ''), String(accountIdentityDigest || '')].join('\u0000');
}

function cacheKey({ providerId, endpointDigest: endpointHash, accountIdentityDigest, modelId }) {
  return [scopeBase({ providerId, endpointDigest: endpointHash, accountIdentityDigest }), String(modelId || '')].join('\u0000');
}

function clearScope(base) {
  const prefix = base + '\u0000';
  for (const key of cache.keys()) if (key.startsWith(prefix)) cache.delete(key);
}

function catalogVersion(models) {
  return digest((Array.isArray(models) ? models : []).map(row => ({
    id: row && row.id, contextWindowTokens: row && row.contextWindowTokens,
    maxOutputTokens: row && row.maxOutputTokens,
  })));
}

function rememberModelCapabilities({ providerId = '', endpoint = '', endpointDigest: endpointHash = '',
  accountIdentityDigest = '', models = [], version = null } = {}) {
  const scope = { providerId, endpointDigest: endpointHash || endpointDigest(endpoint), accountIdentityDigest };
  const base = scopeBase(scope);
  if (version !== null && version !== undefined) {
    const previousVersion = scopeVersions.get(base);
    if (previousVersion !== undefined && previousVersion !== version) clearScope(base);
    scopeVersions.set(base, String(version));
  }
  for (const row of Array.isArray(models) ? models : []) {
    if (!row || typeof row !== 'object' || typeof row.id !== 'string' || !row.id) continue;
    const cap = row.capability && typeof row.capability === 'object'
      ? capability({ ...row.capability, modelId: row.id })
      : capability({ modelId: row.id, contextWindowTokens: row.contextWindowTokens, maxOutputTokens: row.maxOutputTokens,
        source: row.capabilitySource || 'provider-catalog', observedAt: row.capabilityObservedAt,
        unknownReason: row.capabilityUnknownReason });
    const key = cacheKey({ ...scope, modelId: row.id });
    const previous = cache.get(key);
    const validPrevious = previous?.capability && validCapabilityRecord(previous.capability);
    const conflicting = validPrevious && (previous.capability.contextWindowTokens !== cap.contextWindowTokens ||
      previous.capability.maxOutputTokens !== cap.maxOutputTokens || previous.capability.source !== cap.source);
    if (!previous || !validPrevious) {
      cache.set(key, { schema: CACHE_SCHEMA, providerId: String(providerId || ''),
        endpointDigest: scope.endpointDigest, accountIdentityDigest: String(accountIdentityDigest || ''),
        capability: cap, conflicts: [], storedAt: new Date().toISOString() });
    } else if (SOURCE_RANK[cap.source] >= SOURCE_RANK[previous.capability.source]) {
      const conflicts = (previous.conflicts || []).slice(-3);
      if (conflicting) conflicts.push({ source: previous.capability.source,
        contextWindowTokens: previous.capability.contextWindowTokens,
        maxOutputTokens: previous.capability.maxOutputTokens, observedAt: previous.capability.observedAt });
      cache.set(key, { schema: CACHE_SCHEMA, providerId: String(providerId || ''),
        endpointDigest: scope.endpointDigest, accountIdentityDigest: String(accountIdentityDigest || ''),
        capability: cap, conflicts: conflicts.slice(-4), storedAt: new Date().toISOString() });
    } else if (conflicting) {
      previous.conflicts = [...(previous.conflicts || []).slice(-3), { source: cap.source,
        contextWindowTokens: cap.contextWindowTokens, maxOutputTokens: cap.maxOutputTokens, observedAt: cap.observedAt }].slice(-4);
      previous.storedAt = new Date().toISOString();
    }
  }
}

function registerBuiltinCapability({ modelId, contextWindowTokens, maxOutputTokens }) {
  if (typeof modelId !== 'string' || !modelId) throw new TypeError('内置模型能力缺少 id');
  const cap = capability({ modelId, contextWindowTokens, maxOutputTokens, source: 'builtin-catalog',
    observedAt: new Date().toISOString() });
  cache.set(cacheKey({ providerId: '', endpointDigest: '', accountIdentityDigest: '', modelId }), {
    schema: CACHE_SCHEMA, providerId: '', endpointDigest: '', accountIdentityDigest: '',
    capability: cap, conflicts: [], storedAt: new Date().toISOString(),
  });
  return cap;
}

function resolveModelCapability({ providerId = '', endpoint = '', endpointDigest: endpointHash = '',
  accountIdentityDigest = '', modelId = '', override = null } = {}) {
  const scope = { providerId, endpointDigest: endpointHash || endpointDigest(endpoint), accountIdentityDigest };
  const key = cacheKey({ ...scope, modelId });
  const found = cache.get(key);
  let base;
  if (found) {
    if (!validCapabilityRecord(found.capability)) {
      cache.delete(key);
    } else {
      base = { ...capability({ ...found.capability, modelId }), conflicts: (found.conflicts || []).slice(-4) };
    }
  }
  if (!base) {
    const builtinKey = cacheKey({ providerId: '', endpointDigest: '', accountIdentityDigest: '', modelId });
    const builtin = cache.get(builtinKey);
    if (builtin) {
      if (!validCapabilityRecord(builtin.capability)) cache.delete(builtinKey);
      else base = { ...capability({ ...builtin.capability, modelId }), conflicts: (builtin.conflicts || []).slice(-4) };
    }
  }
  if (!base) base = capability({ modelId, source: 'unknown', observedAt: null, unknownReason: 'source-unavailable' });
  if (!override) return base;
  const overrideWindow = positive(override.contextWindowTokens) ? override.contextWindowTokens : base.contextWindowTokens;
  const overrideOutput = positive(override.maxOutputTokens) ? override.maxOutputTokens : base.maxOutputTokens;
  const merged = capability({
    modelId,
    contextWindowTokens: overrideWindow,
    maxOutputTokens: overrideOutput,
    source: 'local-override',
    observedAt: override.observedAt || new Date().toISOString(),
    unknownReason: overrideWindow === null && overrideOutput === null ? override.unknownReason : null,
    fieldReasons: base.fieldReasons,
    fieldSources: {
      contextWindowTokens: positive(override.contextWindowTokens) ? 'local-override' : base.fieldSources.contextWindowTokens,
      maxOutputTokens: positive(override.maxOutputTokens) ? 'local-override' : base.fieldSources.maxOutputTokens,
    },
  });
  const conflicting = base.source !== 'unknown' && (base.contextWindowTokens !== merged.contextWindowTokens ||
    base.maxOutputTokens !== merged.maxOutputTokens);
  const conflicts = (base.conflicts || []).slice(-3);
  if (conflicting) conflicts.push({ source: base.source, contextWindowTokens: base.contextWindowTokens,
    maxOutputTokens: base.maxOutputTokens, observedAt: base.observedAt });
  return { ...merged, conflicts: conflicts.slice(-4) };
}

// Native adapters refresh their catalog under one credential context. Resolve
// only that exact scope; a shared adapter/model id must never borrow a window
// observed from another Codex account or home.
function resolveModelCapabilityForAdapter({ providerId = '', modelId = '', accountIdentityDigest = '' } = {}) {
  if (typeof accountIdentityDigest !== 'string' || !accountIdentityDigest) {
    return capability({ modelId, source: 'unknown', observedAt: null, unknownReason: 'source-unavailable' });
  }
  const key = cacheKey({ providerId, endpointDigest: endpointDigest(''), accountIdentityDigest, modelId });
  const found = cache.get(key);
  if (!found) return capability({ modelId, source: 'unknown', observedAt: null, unknownReason: 'source-unavailable' });
  if (!validCapabilityRecord(found.capability)) {
    cache.delete(key);
    return capability({ modelId, source: 'unknown', observedAt: null, unknownReason: 'source-unavailable' });
  }
  return { ...capability({ ...found.capability, modelId }), conflicts: (found.conflicts || []).slice(-4) };
}

function clearModelCapabilities() { cache.clear(); scopeVersions.clear(); }

module.exports = {
  SOURCE_RANK,
  capability,
  normalizeCatalogEntry,
  fromRaw,
  rememberModelCapabilities,
  registerBuiltinCapability,
  resolveModelCapability,
  resolveModelCapabilityForAdapter,
  catalogVersion,
  validCapabilityRecord,
  endpointDigest,
  clearModelCapabilities,
  _cache: cache,
};
