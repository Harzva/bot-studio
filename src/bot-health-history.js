'use strict';

// Health event history: the data foundation under the health center trend
// view and the advice engine. One event stream per (botId, layer), persisted
// to bot-health-history.json via ./persistence. Samples are deduplicated per
// (botId, layer, modelIdentityKey); every 6th consecutive unchanged sample is
// recorded as keepalive=true so "still healthy, sparsely sampled" stays
// visible. Streams are capped (500 events / 10 days) with status flips and
// keepalives evicted last. Writes never throw and a corrupt file resets to
// empty; both land in `warning` instead of crashing the caller.

const path = require('path');
const { readJson, writeJson, validBotId } = require('./persistence');

const LAYERS = Object.freeze(['binding', 'harness', 'model']);
const STATUSES = Object.freeze(['ok', 'degraded', 'down', 'unknown']);
const SOURCES = Object.freeze(['scheduled', 'proactive', 'manual', 'traffic']);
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

function runKeyOf(botId, layer, modelIdentityKey) {
  return JSON.stringify([botId, layer, modelIdentityKey]);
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
    const loaded = readJson(this.file, { version: SCHEMA_VERSION, events: [], runs: {} }, (data) =>
      Boolean(data) && data.version === SCHEMA_VERSION && Array.isArray(data.events) &&
      data.runs && typeof data.runs === 'object' && !Array.isArray(data.runs));
    this.warning = loaded.warning || '';
    this.events = [];
    this.runs = new Map();
    this.load(loaded.value);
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
      source: SOURCES.includes(raw.source) ? raw.source : 'traffic',
      latencyMs: Number.isSafeInteger(raw.latencyMs) && raw.latencyMs >= 0 ? raw.latencyMs : null,
      errorClass: typeof raw.errorClass === 'string' && ERROR_CLASS_RE.test(raw.errorClass) ? raw.errorClass : null,
      modelIdentityKey: typeof raw.modelIdentityKey === 'string' ? raw.modelIdentityKey.slice(0, 80) : '',
      triggerReason: cleanText(raw.triggerReason, 120),
      keepalive: raw.keepalive === true,
      at: Math.trunc(at),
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
      const parts = parseKey(key, 3);
      if (!parts || !validBotId(parts[0]) || !LAYERS.includes(parts[1])) continue;
      if (!raw || typeof raw !== 'object' || !STATUSES.includes(raw.status)) continue;
      if (!Number.isSafeInteger(raw.count) || raw.count < 1 || raw.count > 1e9) continue;
      this.runs.set(key, { status: raw.status, count: raw.count });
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
    return {
      event: {
        botId: input.botId,
        layer: input.layer,
        status: input.status,
        source: SOURCES.includes(input.source) ? input.source : 'traffic',
        latencyMs: Number.isSafeInteger(input.latencyMs) && input.latencyMs >= 0 ? input.latencyMs : null,
        errorClass: typeof input.errorClass === 'string' && ERROR_CLASS_RE.test(input.errorClass) ? input.errorClass : null,
        modelIdentityKey: typeof input.modelIdentityKey === 'string' ? input.modelIdentityKey.slice(0, 80) : '',
        triggerReason: cleanText(input.triggerReason, 120),
        keepalive: false,
        at: this.currentTime(),
      },
    };
  }

  // Dedup key: botId + layer + modelIdentityKey. Unchanged status records no
  // event, but every 6th consecutive same-status sample is persisted as a
  // keepalive so continuous uptime survives sparse sampling.
  record(sample) {
    const cleaned = this.cleanSample(sample);
    if (!cleaned.event) return { recorded: false, keepalive: false, reason: cleaned.reason };
    const event = cleaned.event;
    const sKey = streamKey(event.botId, event.layer);
    const rKey = runKeyOf(event.botId, event.layer, event.modelIdentityKey);
    const snapshot = { events: this.events.slice(), run: this.runs.get(rKey), hadRun: this.runs.has(rKey) };

    const existing = this.runs.get(rKey);
    let run;
    let stored = null;
    if (existing && existing.status === event.status) {
      run = { status: existing.status, count: existing.count + 1 };
      if (run.count % KEEPALIVE_EVERY === 0) stored = { ...event, keepalive: true };
    } else {
      run = { status: event.status, count: 1 };
      stored = { ...event };
    }
    this.runs.set(rKey, run);
    if (!stored) {
      // Persist the dedupe counter periodically. Keeping it only in memory
      // resets the keepalive cadence on every restart, which can hide a
      // continuously healthy Bot from the trend and suggestion windows.
      if (run.count % 2 === 0) this.persist();
      return { recorded: false, keepalive: false, deduped: true };
    }
    this.events.push(stored);
    this.trimStream(sKey);
    const persisted = this.persist();
    if (persisted.reason === 'file_too_large') {
      this.events = snapshot.events;
      if (snapshot.hadRun) this.runs.set(rKey, snapshot.run);
      else this.runs.delete(rKey);
      return { recorded: false, keepalive: false, reason: 'file_too_large' };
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
    return Buffer.byteLength(JSON.stringify(doc, null, 2) + '\n', 'utf8');
  }

  persist() {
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
      writeJson(this.file, doc);
      return { ok: true };
    } catch (error) {
      const message = error && typeof error.message === 'string' ? error.message : 'unknown';
      this.warning = '健康历史无法保存：' + message.slice(0, 160);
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

  stream(botId, layer) {
    if (!validBotId(botId) || !LAYERS.includes(layer)) return [];
    return this.events
      .filter((event) => event.botId === botId && event.layer === layer)
      .sort((a, b) => a.at - b.at);
  }

  // Hourly buckets over the newest `hours` (default 72). Empty hours produce
  // no bucket: gaps stay explicit instead of being zero-filled or interpolated.
  trend(botId, layer, options = {}) {
    const stream = this.stream(botId, layer);
    let hours = Number(options && options.hours);
    if (!Number.isFinite(hours) || hours <= 0) hours = DEFAULT_TREND_HOURS;
    hours = Math.min(Math.floor(hours), MAX_TREND_HOURS);
    const now = this.currentTime();
    const from = now - hours * HOUR_MS;
    const buckets = new Map();
    for (const event of stream) {
      if (event.at < from || event.at > now) continue;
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
      }));
  }

  summary(botId, layer) {
    const stream = this.stream(botId, layer);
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
    return {
      samples24h: day.length,
      availability24h: availability(day),
      availability72h: availability(threeDays),
      lastStatus: last ? last.status : null,
      lastAt: last ? last.at : null,
      latencyP95Ms24h: percentile(day.map((event) => event.latencyMs).filter((value) => value !== null), 95),
    };
  }

  // Incident segments: consecutive down/degraded events form one segment; a
  // non-keepalive ok event ends it. A segment reaching the stream end stays
  // endedAt=null (ongoing). unknown neither starts nor ends a segment.
  incidents(botId, layer) {
    const stream = this.stream(botId, layer);
    const segments = [];
    let current = null;
    for (const event of stream) {
      const failing = event.status === 'down' || event.status === 'degraded';
      if (failing) {
        if (!current) {
          current = { startedAt: event.at, endedAt: null, peakStatus: event.status, errorClass: event.errorClass };
        } else {
          if (event.status === 'down') current.peakStatus = 'down';
          if (!current.errorClass && event.errorClass) current.errorClass = event.errorClass;
        }
      } else if (event.status === 'ok' && !event.keepalive && current) {
        current.endedAt = event.at;
        segments.push(current);
        current = null;
      }
    }
    if (current) segments.push(current);
    return segments;
  }
}

function openBotHealthHistory(dir, options = {}) {
  return new BotHealthHistory(dir, options);
}

module.exports = { openBotHealthHistory };
