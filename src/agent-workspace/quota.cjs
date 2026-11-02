'use strict';

const SOURCE = 'codex:account/rateLimits/read';
const record = value => value && typeof value === 'object' && !Array.isArray(value);
const validNumber = value => typeof value === 'number' && Number.isFinite(value);

function unknownQuota(reason = 'unavailable') {
  return { status: 'unknown', source: null, observedAt: null, scopeKey: null, buckets: [], restrictions: [], reason };
}

function iso(value) {
  if (value == null) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

/** Only consume the documented account/rateLimits/read result, never token counts. */
function normalizeCodexQuota(response, { observedAt = new Date().toISOString(), scopeKey = null } = {}) {
  if (!record(response)) return unknownQuota('invalid-data');
  const observed = iso(observedAt);
  if (!observed) return unknownQuota('invalid-data');
  let limits;
  if (response.rateLimitsByLimitId != null) {
    if (!record(response.rateLimitsByLimitId)) return unknownQuota('invalid-data');
    limits = Object.entries(response.rateLimitsByLimitId);
  }
  if (!limits || !limits.length) {
    if (!record(response.rateLimits)) return unknownQuota('unavailable');
    limits = [[response.rateLimits.limitId || 'codex', response.rateLimits]];
  }
  const buckets = [], restrictions = [];
  for (const [key, limit] of limits) {
    if (!record(limit)) return unknownQuota('invalid-data');
    const id = typeof limit.limitId === 'string' && limit.limitId ? limit.limitId : key;
    const label = typeof limit.limitName === 'string' && limit.limitName ? limit.limitName : id;
    if (limit.rateLimitReachedType != null) {
      if (typeof limit.rateLimitReachedType !== 'string' || !limit.rateLimitReachedType) return unknownQuota('invalid-data');
      restrictions.push({ limitId: id, type: limit.rateLimitReachedType });
    }
    for (const name of ['primary', 'secondary']) {
      const window = limit[name];
      if (window == null) continue;
      if (!record(window) || !validNumber(window.usedPercent) || window.usedPercent < 0 || window.usedPercent > 100) {
        return unknownQuota('invalid-data');
      }
      if (window.windowDurationMins != null && (!validNumber(window.windowDurationMins) || window.windowDurationMins <= 0)) {
        return unknownQuota('invalid-data');
      }
      if (window.resetsAt != null && (!validNumber(window.resetsAt) || window.resetsAt <= 0 || !iso(window.resetsAt * 1000))) {
        return unknownQuota('invalid-data');
      }
      buckets.push({
        id: `${id}:${name}`, limitId: id, label: `${label} · ${name}`,
        usedPercent: window.usedPercent, remainingPercent: 100 - window.usedPercent,
        resetAt: window.resetsAt == null ? null : iso(window.resetsAt * 1000),
        windowMinutes: window.windowDurationMins == null ? null : window.windowDurationMins
      });
    }
  }
  if (!buckets.length && !restrictions.length) return unknownQuota('unavailable');
  return { status: 'known', source: SOURCE, observedAt: observed,
    scopeKey: typeof scopeKey === 'string' && scopeKey ? scopeKey : null, buckets, restrictions, reason: null };
}

/** Gate only the general Codex limit by default; other model-limit mappings must be explicit. */
function summarizeQuota(quota, { now = Date.now(), maxAgeMs = 300000, limitId = 'codex' } = {}) {
  const unknown = { state: 'unknown', remainingPercent: null, resetAt: null };
  if (!record(quota) || quota.status !== 'known' || quota.source !== SOURCE || !Array.isArray(quota.buckets)) return unknown;
  const observed = Date.parse(quota.observedAt);
  if (!Number.isFinite(observed) || !validNumber(now) || !validNumber(maxAgeMs) || maxAgeMs < 0) return unknown;
  if (quota.buckets.some(b => !record(b) || !validNumber(b.remainingPercent) || b.remainingPercent < 0 || b.remainingPercent > 100 ||
      !validNumber(b.usedPercent) || Math.abs(b.remainingPercent + b.usedPercent - 100) > 1e-8 ||
      (b.resetAt != null && !Number.isFinite(Date.parse(b.resetAt))))) return unknown;
  const buckets = quota.buckets.filter(b => b.limitId === limitId);
  const restricted = Array.isArray(quota.restrictions) && quota.restrictions.some(r => r && r.limitId === limitId && typeof r.type === 'string' && r.type);
  if (!buckets.length) {
    if (!restricted) return unknown;
    return { state: now < observed || now - observed > maxAgeMs ? 'stale' : 'exhausted', remainingPercent: null, resetAt: null };
  }
  if (now < observed || now - observed > maxAgeMs) return { state: 'stale', remainingPercent: null, resetAt: null };
  const active = buckets.filter(b => b.resetAt == null || Date.parse(b.resetAt) > now);
  // A passed short window cannot erase a still-valid exhausted weekly window.
  const depleted = active.filter(b => b.remainingPercent <= 0);
  if (depleted.length) {
    const resetAt = depleted.some(b => b.resetAt == null) ? null :
      new Date(Math.max(...depleted.map(b => Date.parse(b.resetAt)))).toISOString();
    return { state: 'exhausted', remainingPercent: 0, resetAt };
  }
  // Restrictions have no declared window mapping. If any window reset passed,
  // neither its old percentage nor a pool-level restriction proves recovery
  // or continued exhaustion; retain stale until an authoritative refresh.
  if (active.length !== buckets.length) return { state: 'stale', remainingPercent: null, resetAt: null };
  const limiting = active.reduce((a, b) => b.remainingPercent < a.remainingPercent ? b : a);
  return { state: restricted || limiting.remainingPercent <= 0 ? 'exhausted' : limiting.remainingPercent <= 10 ? 'low' : 'available',
    remainingPercent: limiting.remainingPercent, resetAt: limiting.resetAt };
}

module.exports = { unknownQuota, normalizeCodexQuota, summarizeQuota };
