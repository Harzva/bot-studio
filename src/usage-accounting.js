'use strict';

// Only response metadata enters this module. Never attach request text or keys.
const VERSION = 1;
const MAX_ROUNDS = 1000000;
const MAX_REPORTED = 32; // The shared tool policy also caps a run at 32 replies.
const MAX_NODES = 128;
const MAX_DEPTH = 4;
const CURRENCIES = new Set(Intl.supportedValuesOf('currency'));
const ACTUAL_SOURCES = new Set(['provider', 'provider-reported', 'api-response', 'gateway-reported']);
const PATHS = {
  input: ['prompt_tokens', 'input_tokens', 'input'],
  output: ['completion_tokens', 'output_tokens', 'output'],
  total: ['total_tokens', 'totalTokens'],
  hit: ['prompt_cache_hit_tokens', 'prompt_tokens_details.cached_tokens', 'input_tokens_details.cached_tokens', 'cache_read_input_tokens', 'cacheRead'],
  miss: ['prompt_cache_miss_tokens'],
  write: ['cache_creation_input_tokens', 'cacheWrite']
};
const TOKEN_SOURCES = new Set(Object.values(PATHS).flat());
const COST_PATHS = new Set(['cost.amount', 'cost.total', 'cost']);
const ATTRIBUTION_SOURCES = new Set(['model-evidence', 'protocol-receipt', 'account-binding']);
const MAX_LABEL = 200;
const OMIT = /secret|password|api.?key|authorization|credential|dataurl|content|instruction|persona|profile|prompt(?!_tokens|_cache)|^text$|^accounting$|^reported$/i;
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const label = value => typeof value === 'string' && value.length > 0 && value.length <= MAX_LABEL &&
  !/[\u0000-\u001f\u007f]/.test(value) ? value : null;
const count = value => Number.isSafeInteger(value) && value >= 0;
const amount = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
const rounds = value => count(value) && value <= MAX_ROUNDS;

function emptyMetric() { return { value: null, known: 0, missing: 0, sources: {}, overflow: false }; }
function emptyAccounting() {
  return {
    version: VERSION, rounds: 0, unknownRuns: 0,
    tokens: { input: emptyMetric(), output: emptyMetric(), total: emptyMetric() },
    cache: { hit: emptyMetric(), miss: emptyMetric(), write: emptyMetric() },
    cost: { known: 0, missing: 0, byCurrency: {} },
    reported: [], reportedDropped: 0
  };
}

// Unknown legacy rounds have no defensible denominator. Keep that separate
// from measured replies whose fields were missing, and never rewrite old runs.
function unknownAccounting() {
  const result = emptyAccounting();
  result.unknownRuns = 1;
  return result;
}

function at(value, path) {
  for (const key of path.split('.')) {
    if (!object(value) || !own(value, key)) return undefined;
    value = value[key];
  }
  return value;
}
function observedMetric(raw, paths) {
  for (const path of paths) {
    const value = at(raw, path);
    if (count(value)) return { value, known: 1, missing: 0, sources: { [path]: 1 }, overflow: false };
  }
  return { ...emptyMetric(), missing: 1 };
}

// Preserve bounded numerical provider metadata, including unmapped token detail
// fields, for inspection. Strings are never retained except the validated cost
// provenance below. Costs live per reply here, never in the numeric sum.
function numericMetadata(raw) {
  let remaining = MAX_NODES;
  const seen = new Set();
  function visit(value, depth) {
    if (!object(value) || depth > MAX_DEPTH || seen.has(value)) return undefined;
    seen.add(value);
    const result = {};
    for (const key of Object.keys(value).slice(0, MAX_NODES)) {
      if (remaining-- <= 0) break;
      if (!/^[A-Za-z][A-Za-z0-9_]{0,79}$/.test(key) || OMIT.test(key)) continue;
      const item = value[key];
      if (amount(item)) result[key] = item;
      else if (object(item)) {
        const child = visit(item, depth + 1);
        if (child && Object.keys(child).length) result[key] = child;
      }
    }
    return result;
  }
  return visit(raw, 0) || null;
}
function actualCost(raw) {
  // These are explicit response-field contracts, not provider price estimates.
  // Pi's private {cost:{input:0,...,total:0}} has no currency/source and fails.
  const candidate = object(raw) && raw.cost;
  const currency = object(candidate) ? candidate.currency : object(raw) && raw.cost_currency;
  const source = object(candidate) ? candidate.source : object(raw) && raw.cost_source;
  if (typeof currency !== 'string' || !CURRENCIES.has(currency) || !ACTUAL_SOURCES.has(source)) return null;
  if (object(candidate)) {
    const key = own(candidate, 'amount') ? 'amount' : 'total';
    if (!amount(candidate[key]) || (own(candidate, 'amount') && own(candidate, 'total') && candidate.amount !== candidate.total)) return null;
    return { amount: candidate[key], currency, source, path: 'cost.' + key };
  }
  return amount(candidate) ? { amount: candidate, currency, source, path: 'cost' } : null;
}
function reportedUsage(raw, cost) {
  const result = numericMetadata(raw);
  if (!result || !cost) return result;
  if (object(result.cost)) Object.assign(result.cost, { currency: cost.currency, source: cost.source });
  else Object.assign(result, { cost_currency: cost.currency, cost_source: cost.source });
  return result;
}

function readSources(value, allowed, max) {
  if (!object(value)) return null;
  const keys = Object.keys(value);
  if (keys.length > 64) return null;
  const result = {};
  let sum = 0;
  for (const key of keys) {
    if (!allowed(key) || !rounds(value[key]) || value[key] === 0) return null;
    result[key] = value[key];
    sum += value[key];
  }
  return sum === max ? result : null;
}
function readMetric(value, denominator) {
  if (!object(value) || !rounds(value.known) || !rounds(value.missing) || value.known + value.missing !== denominator || typeof value.overflow !== 'boolean') return null;
  if (value.known === 0 ? value.value !== null || value.overflow : value.overflow ? value.value !== null : !count(value.value)) return null;
  const sources = readSources(value.sources, key => TOKEN_SOURCES.has(key), value.known);
  return sources ? { value: value.value, known: value.known, missing: value.missing, sources, overflow: value.overflow } : null;
}
function readAccounting(value) {
  if (!object(value) || value.version !== VERSION || !rounds(value.rounds) || !rounds(value.unknownRuns)) return null;
  const result = emptyAccounting();
  result.rounds = value.rounds;
  result.unknownRuns = value.unknownRuns;
  for (const [group, keys] of [['tokens', ['input', 'output', 'total']], ['cache', ['hit', 'miss', 'write']]]) {
    if (!object(value[group])) return null;
    for (const key of keys) {
      const metric = readMetric(value[group][key], value.rounds);
      if (!metric) return null;
      result[group][key] = metric;
    }
  }
  const cost = value.cost;
  if (!object(cost) || !rounds(cost.known) || !rounds(cost.missing) || cost.known + cost.missing !== value.rounds || !object(cost.byCurrency)) return null;
  const currencies = Object.keys(cost.byCurrency);
  if (currencies.length > CURRENCIES.size) return null;
  let costKnown = 0;
  for (const currency of currencies) {
    const item = cost.byCurrency[currency];
    if (!CURRENCIES.has(currency) || !object(item) || !rounds(item.known) || item.known < 1 || item.known > cost.known || item.missing !== value.rounds - item.known || typeof item.overflow !== 'boolean') return null;
    if (item.overflow ? item.amount !== null : !amount(item.amount)) return null;
    const sources = readSources(item.sources, key => {
      const [path, source, ...extra] = key.split(':');
      return !extra.length && COST_PATHS.has(path) && ACTUAL_SOURCES.has(source);
    }, item.known);
    if (!sources) return null;
    result.cost.byCurrency[currency] = { amount: item.amount, known: item.known, missing: item.missing, sources, overflow: item.overflow };
    costKnown += item.known;
  }
  if (costKnown !== cost.known || !Array.isArray(value.reported) || value.reported.length > MAX_REPORTED || !rounds(value.reportedDropped) || value.reported.length + value.reportedDropped !== value.rounds) return null;
  result.cost.known = cost.known;
  result.cost.missing = cost.missing;
  // Re-sanitize persisted snapshots rather than trusting arbitrary extra fields.
  result.reported = value.reported.map(item => reportedUsage(item, actualCost(item)));
  result.reportedDropped = value.reportedDropped;
  return result;
}

function normalizeUsage(usage) {
  const existing = object(usage) && readAccounting(usage.accounting);
  if (existing) return existing;
  const result = emptyAccounting();
  result.rounds = 1;
  for (const key of ['input', 'output', 'total']) result.tokens[key] = observedMetric(usage, PATHS[key]);
  for (const key of ['hit', 'miss', 'write']) result.cache[key] = observedMetric(usage, PATHS[key]);
  const cost = actualCost(usage);
  result.cost.known = cost ? 1 : 0;
  result.cost.missing = cost ? 0 : 1;
  if (cost) result.cost.byCurrency[cost.currency] = { amount: cost.amount, known: 1, missing: 0, sources: { [cost.path + ':' + cost.source]: 1 }, overflow: false };
  result.reported = [reportedUsage(usage, cost)];
  return result;
}

function sumNumber(a, b) {
  const value = a + b;
  return Number.isFinite(value) && value <= Number.MAX_SAFE_INTEGER ? value : null;
}
function addSources(a, b) {
  const result = { ...a };
  for (const key of Object.keys(b)) result[key] = (result[key] || 0) + b[key];
  return result;
}
function mergeAccounting(a, b, { keepReported = true } = {}) {
  const result = emptyAccounting();
  if (a.rounds + b.rounds > MAX_ROUNDS || a.unknownRuns + b.unknownRuns > MAX_ROUNDS) throw new RangeError('Usage accounting coverage exceeds limit');
  result.rounds = a.rounds + b.rounds;
  result.unknownRuns = a.unknownRuns + b.unknownRuns;
  for (const group of ['tokens', 'cache']) for (const key of Object.keys(result[group])) {
    const left = a[group][key], right = b[group][key];
    const known = left.known + right.known;
    const total = known ? sumNumber(left.value || 0, right.value || 0) : null;
    const overflow = left.overflow || right.overflow || (known > 0 && total === null);
    result[group][key] = { value: overflow ? null : total, known, missing: left.missing + right.missing, sources: addSources(left.sources, right.sources), overflow };
  }
  result.cost.known = a.cost.known + b.cost.known;
  result.cost.missing = a.cost.missing + b.cost.missing;
  for (const currency of new Set([...Object.keys(a.cost.byCurrency), ...Object.keys(b.cost.byCurrency)])) {
    const left = a.cost.byCurrency[currency], right = b.cost.byCurrency[currency];
    const known = (left?.known || 0) + (right?.known || 0);
    const total = sumNumber(left?.amount || 0, right?.amount || 0);
    const overflow = !!(left?.overflow || right?.overflow || total === null);
    result.cost.byCurrency[currency] = { amount: overflow ? null : total, known, missing: result.rounds - known, sources: addSources(left?.sources || {}, right?.sources || {}), overflow };
  }
  const reports = keepReported ? [...a.reported, ...b.reported] : [];
  result.reported = reports.slice(0, MAX_REPORTED);
  result.reportedDropped = result.rounds - result.reported.length;
  return result;
}

function numericSum(left, right) {
  const result = numericMetadata(left) || {};
  delete result.cost; // A scalar cost cannot represent several currencies.
  const incoming = numericMetadata(right) || {};
  for (const [key, value] of Object.entries(incoming)) {
    if (key === 'cost') continue;
    if (object(value)) result[key] = numericSum(result[key], value);
    else {
      const total = sumNumber(amount(result[key]) ? result[key] : 0, value);
      // Never emit a rounded/overflowed total as an exact provider count.
      if (total === null) delete result[key];
      else result[key] = total;
    }
  }
  return result;
}

function accumulateUsage(aggregate, rawUsage) {
  const prior = object(aggregate) && readAccounting(aggregate.accounting);
  const accounting = mergeAccounting(prior || (aggregate == null ? emptyAccounting() : normalizeUsage(aggregate)), normalizeUsage(rawUsage));
  const totals = numericSum(aggregate, rawUsage);
  // Once an exact token total overflows, later replies cannot restart its raw
  // compatibility counter from zero and present a misleading partial total.
  for (const [group, keys] of [['tokens', ['input', 'output', 'total']], ['cache', ['hit', 'miss', 'write']]]) {
    for (const key of keys) if (accounting[group][key].overflow) {
      for (const path of PATHS[key]) {
        const parts = path.split('.');
        const name = parts.pop();
        const parent = parts.length ? at(totals, parts.join('.')) : totals;
        if (object(parent)) delete parent[name];
      }
    }
  }
  return { ...totals, accounting };
}

// Project summaries are a projection of durable Run records, never a quota
// estimate. Provider and account labels require an explicit host receipt.
function summarizeRunUsage(runs) {
  const seen = new Map();
  let duplicateReceipts = 0;
  for (const run of runs) {
    const id = label(run?.id);
    if (!id) continue;
    const adapterId = label(run.adapterId) || 'unknown';
    const attribution = run.usageAttribution;
    const providerId = ATTRIBUTION_SOURCES.has(attribution?.source) ? label(attribution.providerId) : null;
    const accountId = providerId ? label(attribution.accountId) : null;
    const accounting = run.usage == null ? unknownAccounting() : normalizeUsage(run.usage);
    const key = JSON.stringify([adapterId, providerId, accountId]);
    const fingerprint = JSON.stringify([key, accounting]);
    const previous = seen.get(id);
    if (!previous) seen.set(id, { key, adapterId, providerId, accountId, accounting, fingerprint, conflict: false });
    else if (previous.fingerprint !== fingerprint) previous.conflict = true;
    else duplicateReceipts++;
  }
  const groups = new Map();
  let accounting = emptyAccounting();
  let conflictingRuns = 0;
  const fold = (current, value) => {
    if (!current) return null;
    try { return mergeAccounting(current, value, { keepReported: false }); }
    catch (error) { if (error instanceof RangeError) return null; throw error; }
  };
  for (const row of seen.values()) {
    if (row.conflict) {
      conflictingRuns++;
      accounting = fold(accounting, unknownAccounting());
      continue;
    }
    let group = groups.get(row.key);
    if (!group) {
      group = { adapterId: row.adapterId, providerId: row.providerId, accountId: row.accountId, runs: 0, accounting: emptyAccounting(), balance: null };
      groups.set(row.key, group);
    }
    group.runs++;
    group.accounting = fold(group.accounting, row.accounting);
    accounting = fold(accounting, row.accounting);
  }
  return { uniqueRuns: seen.size, duplicateReceipts, conflictingRuns, accounting, groups: [...groups.values()], balance: null };
}

module.exports = { accumulateUsage, normalizeUsage, emptyAccounting, unknownAccounting, readAccounting, mergeAccounting, summarizeRunUsage };
