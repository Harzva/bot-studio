'use strict';

// Health event history: the data foundation under the health center trend
// view and the advice engine. One event stream per (botId, layer), persisted
// to bot-health-history.json via ./persistence. Samples are deduplicated per
// (botId, layer, modelIdentityKey, source, failure signature); every 6th unchanged sample is
// recorded as keepalive=true so "still healthy, sparsely sampled" stays
// visible. Streams are capped (500 events / 10 days) with status flips and
// keepalives evicted last. Broken storage is read-only and never reset into
// a fresh history. Required /2 profiles are checked before owner startup.

const path = require('path');
const { writeJson, validBotId } = require('./persistence');
const { createProfileOwnerStore, readProfileMarker, PROFILE_SCHEMA, OWNER_SCHEMA } = require('./profile-owner-integrity');

const LAYERS = Object.freeze(['binding', 'harness', 'model']);
const STATUSES = Object.freeze(['ok', 'degraded', 'down', 'unknown']);
const SOURCES = Object.freeze(['scheduled', 'proactive', 'manual', 'traffic', 'unknown']);
const ERROR_CLASS_RE = /^[a-z0-9_]{1,24}$/;

const SCHEMA_VERSION = 1;
const MAX_EVENTS_PER_STREAM = 500;
const RETENTION_MS = 10 * 24 * 60 * 60 * 1000;
const KEEPALIVE_EVERY = 6;
const PROTECTED_FLIPS = 2;
const PROTECTED_KEEPALIVES = 2;
const COMPACT_KEEP_PER_STREAM = 200;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const DEFAULT_TREND_HOURS = 72;
const MAX_TREND_HOURS = 24 * 366;
const HOUR_MS = 60 * 60 * 1000;
const MIN_SAMPLES_FOR_AVAILABILITY = 5;

// Stream/run keys are JSON-encoded arrays so arbitrary modelIdentityKey
// values (spaces, unicode, delimiters) can never collide with the key layout.
function streamKey(botId, layer) {
  return JSON.stringify([botId, layer]);
}

function runKeyOf(botId, layer, modelIdentityKey, source) {
  return JSON.stringify([botId, layer, modelIdentityKey, source]);
}

function parseKey(key, arity) {
  if (typeof key !== 'string') return null;
  let parts;
  try { parts = JSON.parse(key); } catch (_) { return null; }
  return Array.isArray(parts) && parts.length === arity && parts.every((part) => typeof part === 'string')
    ? parts : null;
}

// Control characters (0x00-0x1f, 0x7f) become plain spaces. Written as a loop
// on purpose: the surrounding regex form is harder to grep safely.
function cleanText(value, max) {
  if (typeof value !== 'string') return '';
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    out += code < 32 || code === 127 ? ' ' : value[i];
  }
  return out.trim().slice(0, max);
}

// Store only narrow, opaque correlation fields. Raw errors, URLs, prompts and
// credentials do not belong in the health event log.
function reference(value) {
  return typeof value === 'string' && !value.includes('://') && /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,159}$/.test(value) ? value : '';
}

function eventFacts(raw) {
  return {
    httpStatus: Number.isInteger(raw.httpStatus) && raw.httpStatus >= 100 && raw.httpStatus <= 599 ? raw.httpStatus : null,
    phase: typeof raw.phase === 'string' && /^[a-z0-9_]{1,40}$/.test(raw.phase) ? raw.phase : '',
    routeKey: reference(raw.routeKey),
    receiptId: reference(raw.receiptId),
    observationId: reference(raw.observationId),
    runId: reference(raw.runId),
    requestId: reference(raw.requestId),
  };
}

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(rank, sorted.length - 1))];
}

class BotHealthHistory {
  constructor(dir, options = {}) {
    this.file = path.join(dir, 'bot-health-history.json');
    this.now = typeof options.now === 'function' ? options.now : Date.now;
    this.maxFileBytes = Number.isSafeInteger(options.maxFileBytes) && options.maxFileBytes > 0
      ? options.maxFileBytes : MAX_FILE_BYTES;
    this.warning = '';
    this.integrityFault = null;
    this.ownerStore = null;
    this.events = [];
    this.runs = new Map();
    const required = readProfileMarker(dir)?.schema === PROFILE_SCHEMA;
    try {
      const store = createProfileOwnerStore({ home: dir, owner: 'health-history', write: options.write });
      const doc = store.read();
      if (store.required) this.ownerStore = store;
      this.load(doc);
    } catch (error) {
      if (required) throw error;
      this.integrityFault = error;
      this.warning = '健康历史完整性不可核对，原文件已保留：' + String(error.message).slice(0, 160);
    }
  }

  assertIntegrity() {
    if (this.integrityFault) return false;
    try { this.ownerStore?.assertCurrent(); return true; }
    catch (error) {
      this.integrityFault = error;
      this.warning = '健康历史完整性不可核对，原文件已保留：' + String(error.message).slice(0, 160);
      return false;
    }
  }

  currentTime() {
    const value = Number(this.now());
    return Number.isFinite(value) && value > 0 ? Math.trunc(value) : Date.now();
  }

  // Fail closed: stored events with an unrecognized botId/layer/status or a
  // garbage timestamp are dropped, never resurrected into queries.
  cleanStoredEvent(raw) {
    if (!raw || typeof raw !== 'object') return null;
    if (!validBotId(raw.botId) || !LAYERS.includes(raw.layer) || !STATUSES.includes(raw.status)) return null;
    const at = Number(raw.at);
    if (!Number.isFinite(at) || at <= 0) return null;
    return {
      botId: raw.botId,
      layer: raw.layer,
      status: raw.status,
      source: SOURCES.includes(raw.source) ? raw.source : 'unknown',
      latencyMs: Number.isSafeInteger(raw.latencyMs) && raw.latencyMs >= 0 ? raw.latencyMs : null,
      errorClass: typeof raw.errorClass === 'string' && ERROR_CLASS_RE.test(raw.errorClass) ? raw.errorClass : null,
      modelIdentityKey: typeof raw.modelIdentityKey === 'string' ? raw.modelIdentityKey.slice(0, 80) : '',
      triggerReason: cleanText(raw.triggerReason, 120),
      keepalive: raw.keepalive === true,
      at: Math.trunc(at),
      ...eventFacts(raw),
    };
  }

  load(doc) {
    const clean = [];
    for (const raw of Array.isArray(doc.events) ? doc.events : []) {
      const event = this.cleanStoredEvent(raw);
      if (event) clean.push(event);
    }
    this.events = clean.sort((a, b) => a.at - b.at);
    for (const [key, raw] of Object.entries(doc.runs || {})) {
      // Legacy dedupe counters had no source. Do not let them suppress the
      // first observation in a newly separated source stream.
      const parts = parseKey(key, 4);
      if (!parts || !validBotId(parts[0]) || !LAYERS.includes(parts[1])) continue;
      if (!SOURCES.includes(parts[3])) continue;
      if (!raw || typeof raw !== 'object' || !STATUSES.includes(raw.status)) continue;
      if (!Number.isSafeInteger(raw.count) || raw.count < 1 || raw.count > 1e9) continue;
      this.runs.set(key, { status: raw.status, count: raw.count,
        signature: typeof raw.signature === 'string' ? raw.signature.slice(0, 200) : '' });
    }
    // Enforce per-stream bounds on boot so a damaged or bloated file cannot
    // carry unlimited history into queries.
    const keys = new Set(this.events.map((event) => streamKey(event.botId, event.layer)));
    for (const key of keys) this.trimStream(key);
  }

  cleanSample(input) {
    if (!input || typeof input !== 'object') return { reason: 'invalid_sample' };
    if (!validBotId(input.botId)) return { reason: 'invalid_botId' };
    if (!LAYERS.includes(input.layer)) return { reason: 'invalid_layer' };
    if (!STATUSES.includes(input.status)) return { reason: 'invalid_status' };
    const now = this.currentTime();
    if (Object.hasOwn(input, 'at') && (!Number.isSafeInteger(input.at) || input.at <= 0 || input.at > now)) return { reason: 'invalid_at' };
    return {
      event: {
        botId: input.botId,
        layer: input.layer,
        status: input.status,
        source: SOURCES.includes(input.source) ? input.source : 'unknown',
        latencyMs: Number.isSafeInteger(input.latencyMs) && input.latencyMs >= 0 ? input.latencyMs : null,
        errorClass: typeof input.errorClass === 'string' && ERROR_CLASS_RE.test(input.errorClass) ? input.errorClass : null,
        modelIdentityKey: typeof input.modelIdentityKey === 'string' ? input.modelIdentityKey.slice(0, 80) : '',
        triggerReason: cleanText(input.triggerReason, 120),
        keepalive: false,
        at: Object.hasOwn(input, 'at') ? input.at : now,
        ...eventFacts(input),
      },
    };
  }

  // Dedup key: botId + layer + modelIdentityKey + source. Unchanged failure/status records no
  // event, but every 6th consecutive same-status sample is persisted as a
  // keepalive so continuous uptime survives sparse sampling.
  record(sample) {
    if (!this.assertIntegrity()) return { recorded: false, keepalive: false, reason: 'integrity_required' };
    const cleaned = this.cleanSample(sample);
    if (!cleaned.event) return { recorded: false, keepalive: false, reason: cleaned.reason };
    const event = cleaned.event;
    const sKey = streamKey(event.botId, event.layer);
    const rKey = runKeyOf(event.botId, event.layer, event.modelIdentityKey, event.source);
    if (event.observationId && this.events.some((prior) => prior.botId === event.botId &&
      prior.layer === event.layer && prior.modelIdentityKey === event.modelIdentityKey &&
      prior.source === event.source && prior.observationId === event.observationId)) {
      return { recorded: false, keepalive: false, deduped: true, reason: 'duplicate_observation' };
    }
    const snapshot = { events: this.events.slice(), run: this.runs.get(rKey), hadRun: this.runs.has(rKey) };

    const existing = this.runs.get(rKey);
    const signature = JSON.stringify([event.status, event.errorClass, event.httpStatus, event.phase]);
    let run;
    let stored = null;
    // A confirmed business terminal observation is an individual event.
    // Probe status runs retain their sparse cadence. Both are explicitly
    // reported as retained-event statistics, never request success rates.
    if (!(event.source === 'traffic' && event.observationId) && existing && existing.signature === signature) {
      run = { status: existing.status, count: existing.count + 1, signature };
      if (run.count % KEEPALIVE_EVERY === 0) stored = { ...event, keepalive: true };
    } else {
      run = { status: event.status, count: 1, signature };
      stored = { ...event };
    }
    this.runs.set(rKey, run);
    if (!stored) {
      // Persist the dedupe counter periodically. Keeping it only in memory
      // resets the keepalive cadence on every restart, which can hide a
      // continuously healthy Bot from the trend and suggestion windows.
      if (run.count % 2 === 0) {
        const persisted = this.persist();
        if (!persisted.ok) {
          if (snapshot.hadRun) this.runs.set(rKey, snapshot.run); else this.runs.delete(rKey);
          return { recorded: false, keepalive: false, reason: persisted.reason };
        }
      }
      return { recorded: false, keepalive: false, deduped: true };
    }
    this.events.push(stored);
    this.trimStream(sKey);
    const persisted = this.persist();
    if (!persisted.ok) {
      this.events = snapshot.events;
      if (snapshot.hadRun) this.runs.set(rKey, snapshot.run);
      else this.runs.delete(rKey);
      return { recorded: false, keepalive: false, reason: persisted.reason };
    }
    return { recorded: true, keepalive: stored.keepalive, at: stored.at };
  }

  serialize() {
    return {
      version: SCHEMA_VERSION,
      events: this.events,
      runs: Object.fromEntries(this.runs),
    };
  }

  serializedSize(doc) {
    if (this.ownerStore) {
      // Include the seal in the existing file-size cap. The largest possible
      // revision width conservatively bounds the next atomic envelope.
      return Buffer.byteLength(JSON.stringify({ schema: OWNER_SCHEMA, owner: 'health-history',
        incarnation: '0'.repeat(32), revision: Number.MAX_SAFE_INTEGER, payload: doc, checksum: '0'.repeat(64) }), 'utf8');
    }
    return Buffer.byteLength(JSON.stringify(doc, null, 2) + '\n', 'utf8');
  }

  persist() {
    if (!this.assertIntegrity()) return { ok: false, reason: 'integrity_required' };
    let doc = this.serialize();
    if (this.serializedSize(doc) > this.maxFileBytes) {
      this.compactStreams(COMPACT_KEEP_PER_STREAM);
      doc = this.serialize();
      if (this.serializedSize(doc) > this.maxFileBytes) {
        this.warning = '健康历史文件超过 ' + this.maxFileBytes + ' 字节，压缩后仍超限，本次记录已丢弃。';
        return { ok: false, reason: 'file_too_large' };
      }
    }
    try {
      if (this.ownerStore) this.ownerStore.write(doc);
      else writeJson(this.file, doc);
      return { ok: true };
    } catch (error) {
      const message = error && typeof error.message === 'string' ? error.message : 'unknown';
      this.warning = '健康历史无法保存：' + message.slice(0, 160);
      if (this.ownerStore) this.integrityFault = error;
      return { ok: false, reason: 'write_failed' };
    }
  }

  // Full compaction for the size guard: keep only the newest events of each
  // botId+layer stream.
  compactStreams(keepPerStream) {
    const byStream = new Map();
    for (const event of this.events) {
      const key = streamKey(event.botId, event.layer);
      if (!byStream.has(key)) byStream.set(key, []);
      byStream.get(key).push(event);
    }
    const kept = [];
    for (const list of byStream.values()) {
      list.sort((a, b) => a.at - b.at);
      kept.push(...list.slice(-keepPerStream));
    }
    this.events = kept.sort((a, b) => a.at - b.at);
  }

  // Per-stream retention: 10 days relative to the newest event in the stream,
  // then a 500-event cap. Eviction drops the oldest plain events first; the
  // newest 2 keepalives and the newest 2 status flips survive until nothing
  // plain is left.
  trimStream(sKey) {
    const parts = parseKey(sKey, 2);
    if (!parts) return;
    const botId = parts[0];
    const layer = parts[1];
    let stream = this.events.filter((event) => event.botId === botId && event.layer === layer);
    if (!stream.length) return;
    stream.sort((a, b) => a.at - b.at);
    const cutoff = stream[stream.length - 1].at - RETENTION_MS;
    stream = stream.filter((event) => event.at >= cutoff);
    if (stream.length > MAX_EVENTS_PER_STREAM) {
      const protectedIdx = new Set();
      const keepalives = [];
      const flips = [];
      let prev = null;
      stream.forEach((event, i) => {
        if (event.keepalive) keepalives.push(i);
        if (!prev || prev.status !== event.status) flips.push(i);
        prev = event;
      });
      for (const i of keepalives.slice(-PROTECTED_KEEPALIVES)) protectedIdx.add(i);
      for (const i of flips.slice(-PROTECTED_FLIPS)) protectedIdx.add(i);
      const removable = [];
      stream.forEach((event, i) => { if (!protectedIdx.has(i)) removable.push(i); });
      const drop = stream.length - MAX_EVENTS_PER_STREAM;
      const dropSet = new Set(removable.slice(0, drop));
      for (let i = 0; i < stream.length && dropSet.size < drop; i += 1) dropSet.add(i);
      stream = stream.filter((_, i) => !dropSet.has(i));
    }
    const rest = this.events.filter((event) => event.botId !== botId || event.layer !== layer);
    this.events = rest.concat(stream).sort((a, b) => a.at - b.at);
  }

  scopeOf(options = {}) {
    const raw = options && typeof options === 'object' ? options : {};
    const hasIdentity = Object.hasOwn(raw, 'modelIdentityKey') || Object.hasOwn(raw, 'identityKey');
    const identity = Object.hasOwn(raw, 'modelIdentityKey') ? raw.modelIdentityKey : raw.identityKey;
    const hasSource = Object.hasOwn(raw, 'source') && raw.source !== '';
    return {
      // An explicit empty identity selects only legacy/unidentified evidence;
      // it is never a wildcard for the current identity.
      identityKey: typeof identity === 'string' ? identity.slice(0, 80) : '',
      hasIdentity,
      source: hasSource && SOURCES.includes(raw.source) ? raw.source : '',
      hasSource,
      invalid: (hasIdentity && typeof identity !== 'string') || (hasSource && !SOURCES.includes(raw.source)),
      from: Number.isFinite(raw.from) && raw.from >= 0 ? Math.trunc(raw.from) : 0,
      to: Number.isFinite(raw.to) && raw.to > 0 ? Math.min(Math.trunc(raw.to), this.currentTime()) : this.currentTime(),
    };
  }

  stream(botId, layer, options = {}) {
    if (!validBotId(botId) || !LAYERS.includes(layer)) return [];
    const scope = this.scopeOf(options);
    if (scope.invalid || scope.from > scope.to) return [];
    return this.events
      .filter((event) => event.botId === botId && event.layer === layer)
      .filter((event) => (!scope.hasIdentity || event.modelIdentityKey === scope.identityKey) &&
        (!scope.hasSource || event.source === scope.source) && event.at >= scope.from && event.at <= scope.to)
      .sort((a, b) => a.at - b.at);
  }

  scopeMetadata(botId, layer, options = {}) {
    const scope = this.scopeOf(options);
    return {
      identityKey: scope.hasIdentity ? scope.identityKey : null,
      identityScope: scope.hasIdentity ? (scope.identityKey ? 'selected_identity' : 'unidentified') : 'all_identities',
      source: scope.hasSource ? scope.source : 'all',
      from: scope.from || null,
      to: scope.to,
      validScope: !scope.invalid && scope.from <= scope.to,
      // The persisted ring is a sparse event log. Dedupe/retention/compaction
      // discard observations; its denominator and quantiles cannot reconstruct
      // request-level distributions. Declare this on every projection.
      sampleBasis: 'retained_events',
      statistics: 'retained_events_only',
      requestDistributionAvailable: false,
    };
  }

  // Hourly buckets over the newest `hours` (default 72). Empty hours produce
  // no bucket: gaps stay explicit instead of being zero-filled or interpolated.
  trend(botId, layer, options = {}) {
    const scope = this.scopeOf(options);
    const stream = this.stream(botId, layer, options);
    let hours = Number(options && options.hours);
    if (!Number.isFinite(hours) || hours <= 0) hours = DEFAULT_TREND_HOURS;
    hours = Math.min(Math.floor(hours), MAX_TREND_HOURS);
    const now = this.currentTime();
    const from = Math.max(now - hours * HOUR_MS, scope.from);
    const buckets = new Map();
    for (const event of stream) {
      if (event.at < from || event.at > scope.to) continue;
      const hour = event.at - (event.at % HOUR_MS);
      let bucket = buckets.get(hour);
      if (!bucket) {
        bucket = { hour, samples: 0, ok: 0, degraded: 0, down: 0, unknown: 0, keepalive: 0, latencies: [] };
        buckets.set(hour, bucket);
      }
      bucket.samples += 1;
      bucket[event.status] += 1;
      if (event.keepalive) bucket.keepalive += 1;
      if (event.latencyMs !== null) bucket.latencies.push(event.latencyMs);
    }
    return [...buckets.values()]
      .sort((a, b) => a.hour - b.hour)
      .map((bucket) => ({
        hour: bucket.hour,
        samples: bucket.samples,
        ok: bucket.ok,
        degraded: bucket.degraded,
        down: bucket.down,
        unknown: bucket.unknown,
        keepalive: bucket.keepalive,
        p50Ms: percentile(bucket.latencies, 50),
        p95Ms: percentile(bucket.latencies, 95),
        latencyEvents: bucket.latencies.length,
        sampleBasis: 'retained_events',
      }));
  }

  summary(botId, layer, options = {}) {
    const stream = this.stream(botId, layer, options);
    const now = this.currentTime();
    const day = stream.filter((event) => event.at >= now - 24 * HOUR_MS);
    const threeDays = stream.filter((event) => event.at >= now - 72 * HOUR_MS);
    // Fewer than 5 samples means "not enough data", not "100% available".
    const availability = (list) => {
      const known = list.filter((event) => event.status !== 'unknown');
      if (known.length < MIN_SAMPLES_FOR_AVAILABILITY) return null;
      const ok = known.filter((event) => event.status === 'ok').length;
      return known.length ? ok / known.length : null;
    };
    const last = stream[stream.length - 1] || null;
    const sources24h = Object.fromEntries(SOURCES.map((source) => [source, day.filter((event) => event.source === source).length]));
    return {
      samples24h: day.length,
      availability24h: availability(day),
      availability72h: availability(threeDays),
      lastStatus: last ? last.status : null,
      lastAt: last ? last.at : null,
      latencyP95Ms24h: percentile(day.map((event) => event.latencyMs).filter((value) => value !== null), 95),
      eventCount24h: day.length,
      eventCount72h: threeDays.length,
      knownEvents24h: day.filter((event) => event.status !== 'unknown').length,
      unknownEvents24h: day.filter((event) => event.status === 'unknown').length,
      latencyEvents24h: day.filter((event) => event.latencyMs !== null).length,
      sources24h,
      sourceEvidence: day.length ? (sources24h.unknown ? 'partly_unknown' : 'recorded_events') : 'unobserved',
      lastError: last && last.errorClass ? {
        errorClass: last.errorClass, httpStatus: last.httpStatus, phase: last.phase,
        routeKey: last.routeKey, receiptId: last.receiptId, runId: last.runId, requestId: last.requestId,
      } : null,
      ...this.scopeMetadata(botId, layer, options),
    };
  }

  // Incident segments: consecutive down/degraded events form one segment; a
  // non-keepalive ok event ends it. A segment reaching the stream end stays
  // endedAt=null (ongoing). unknown neither starts nor ends a segment.
  incidents(botId, layer, options = {}) {
    const stream = this.stream(botId, layer, options);
    const segments = [];
    // Independent identities and sources cannot open/close one another's
    // incident, including callers that intentionally query all history.
    const current = new Map();
    for (const event of stream) {
      const key = runKeyOf(botId, layer, event.modelIdentityKey, event.source);
      let segment = current.get(key);
      const failing = event.status === 'down' || event.status === 'degraded';
      if (failing) {
        if (!segment) {
          segment = {
            startedAt: event.at, endedAt: null, peakStatus: event.status, errorClass: event.errorClass,
            modelIdentityKey: event.modelIdentityKey, source: event.source,
            httpStatus: event.httpStatus, phase: event.phase, routeKey: event.routeKey,
            receiptId: event.receiptId, runId: event.runId, requestId: event.requestId,
          };
          current.set(key, segment);
        } else {
          if (event.status === 'down') segment.peakStatus = 'down';
          if (!segment.errorClass && event.errorClass) segment.errorClass = event.errorClass;
        }
      } else if (event.status === 'ok' && !event.keepalive && segment) {
        segment.endedAt = event.at;
        segments.push(segment);
        current.delete(key);
      }
    }
    segments.push(...current.values());
    return segments.sort((a, b) => a.startedAt - b.startedAt);
  }
}

function openBotHealthHistory(dir, options = {}) {
  return new BotHealthHistory(dir, options);
}

module.exports = { openBotHealthHistory };
