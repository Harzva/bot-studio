'use strict';

// Data-foundation tests for src/bot-health-history.js: record/query roundtrip,
// fail-closed validation, keepalive cadence, ring trimming with flip
// protection, gap-honest trends, percentile math, corrupt-file fencing,
// non-throwing writes, and the 2MB compaction path (exercised through the
// test-only maxFileBytes override instead of real multi-megabyte files).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openBotHealthHistory } = require('../src/bot-health-history');

const HOUR_MS = 60 * 60 * 1000;
const BASE_AT = 3600000 * 500000; // hour-aligned epoch, far from real time

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-health-history-'));
}

function historyFile(dir) {
  return path.join(dir, 'bot-health-history.json');
}

// Probe the exact on-disk document size after each of the first 200 events so
// the size-guard tests can pick thresholds that sit deterministically between
// two real document sizes, whatever the JSON formatting overhead is. The
// probe alternates ok/down (like the bulk tests) because the two statuses
// serialize to different byte counts.
function measureDocSizes() {
  const dir = tempDir();
  try {
    let t = BASE_AT;
    let i = 0;
    const history = openBotHealthHistory(dir, { now: () => t });
    const sizes = [0];
    for (let n = 1; n <= 200; n += 1) {
      i += 1;
      history.record({
        botId: 'probe', layer: 'model', status: i % 2 === 0 ? 'down' : 'ok',
        source: 'scheduled', latencyMs: 7, modelIdentityKey: 'k1',
        triggerReason: 'x'.repeat(120),
      });
      sizes.push(fs.statSync(historyFile(dir)).size);
      t += 1000;
    }
    return sizes;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function totalSamples(rows) {
  return rows.reduce((sum, row) => sum + row.samples, 0);
}

async function run() {
  const results = [];
  async function check(name, fn) {
    try { await fn(); results.push('PASS | ' + name); }
    catch (error) { results.push('FAIL | ' + name + ': ' + error.message); }
  }

  await check('record and query roundtrip across trend, summary and incidents', () => {
    const dir = tempDir();
    try {
      let t = BASE_AT;
      const history = openBotHealthHistory(dir, { now: () => t });
      history.record({ botId: 'bot-a', layer: 'model', status: 'ok', source: 'scheduled', latencyMs: 100, modelIdentityKey: 'k1' });
      t += 60000;
      history.record({ botId: 'bot-a', layer: 'model', status: 'down', source: 'scheduled', latencyMs: 250, errorClass: 'timeout', modelIdentityKey: 'k1' });
      t += 60000;
      history.record({ botId: 'bot-a', layer: 'model', status: 'ok', source: 'scheduled', latencyMs: 90, modelIdentityKey: 'k1' });

      const rows = history.trend('bot-a', 'model');
      assert.equal(rows.length, 1);
      assert.equal(rows[0].samples, 3);
      assert.equal(rows[0].ok, 2);
      assert.equal(rows[0].down, 1);

      const sum = history.summary('bot-a', 'model');
      assert.equal(sum.samples24h, 3);
      assert.equal(sum.lastStatus, 'ok');
      assert.equal(sum.lastAt, BASE_AT + 120000);
      assert.equal(sum.latencyP95Ms24h, 250);

      const segments = history.incidents('bot-a', 'model');
      assert.equal(segments.length, 1);
      assert.deepEqual(segments[0], {
        startedAt: BASE_AT + 60000,
        endedAt: BASE_AT + 120000,
        peakStatus: 'down',
        errorClass: 'timeout',
        modelIdentityKey: 'k1', source: 'scheduled', httpStatus: null, phase: '',
        routeKey: '', receiptId: '', runId: '', requestId: '',
      });

      // The same data comes back from a fresh instance on disk.
      const reloaded = openBotHealthHistory(dir, { now: () => t });
      assert.equal(reloaded.summary('bot-a', 'model').samples24h, 3);
      assert.equal(reloaded.incidents('bot-a', 'model').length, 1);
      assert.equal(reloaded.warning, '');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await check('invalid layer, status and botId are dropped; bad fields normalize', () => {
    const dir = tempDir();
    try {
      let t = BASE_AT;
      const history = openBotHealthHistory(dir, { now: () => t });
      const badLayer = history.record({ botId: 'bot-d', layer: 'wat', status: 'ok' });
      assert.equal(badLayer.recorded, false);
      assert.equal(badLayer.reason, 'invalid_layer');
      const badStatus = history.record({ botId: 'bot-d', layer: 'model', status: 'UNKNOWN' });
      assert.equal(badStatus.recorded, false);
      assert.equal(badStatus.reason, 'invalid_status');
      const badBot = history.record({ botId: 'no way', layer: 'model', status: 'ok' });
      assert.equal(badBot.recorded, false);
      assert.equal(badBot.reason, 'invalid_botId');

      // Field-level garbage normalizes instead of discarding the sample.
      history.record({
        botId: 'bot-d', layer: 'model', status: 'ok', source: 'weird',
        latencyMs: -3, errorClass: 'BAD CLASS!!', triggerReason: 42,
      });
      assert.equal(history.summary('bot-d', 'model').samples24h, 1);
      const stored = JSON.parse(fs.readFileSync(historyFile(dir), 'utf8')).events[0];
      assert.equal(stored.source, 'unknown');
      assert.equal(stored.latencyMs, null);
      assert.equal(stored.errorClass, null);
      assert.equal(stored.triggerReason, '');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await check('6th consecutive unchanged sample records a keepalive', () => {
    const dir = tempDir();
    try {
      let t = BASE_AT;
      const history = openBotHealthHistory(dir, { now: () => t });
      const sample = () => history.record({
        botId: 'bot-c', layer: 'binding', status: 'ok',
        source: 'scheduled', latencyMs: 50, modelIdentityKey: 'k1',
      });
      const first = sample();
      assert.equal(first.recorded, true);
      assert.equal(first.keepalive, false);
      for (let i = 2; i <= 5; i += 1) {
        t += 60000;
        const deduped = sample();
        assert.equal(deduped.recorded, false);
        assert.equal(deduped.deduped, true);
      }
      t += 60000;
      const sixth = sample();
      assert.equal(sixth.recorded, true);
      assert.equal(sixth.keepalive, true);
      t += 60000;
      const seventh = sample();
      assert.equal(seventh.recorded, false);

      const sum = history.summary('bot-c', 'binding');
      assert.equal(sum.samples24h, 2);
      const row = history.trend('bot-c', 'binding')[0];
      assert.equal(row.samples, 2);
      assert.equal(row.keepalive, 1);
      // A keepalive ok must not close or create incidents.
      assert.equal(history.incidents('bot-c', 'binding').length, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await check('keepalive cadence survives frequent restarts', () => {
    const dir = tempDir();
    try {
      let t = BASE_AT;
      let history = openBotHealthHistory(dir, { now: () => t });
      for (let i = 0; i < 40; i += 1) {
        if (i > 0 && i % 4 === 0) history = openBotHealthHistory(dir, { now: () => t });
        history.record({
          botId: 'bot-c', layer: 'binding', status: 'ok',
          source: 'scheduled', modelIdentityKey: 'k1',
        });
        t += 60000;
      }
      const events = history.stream('bot-c', 'binding');
      assert.equal(events.filter((event) => event.keepalive).length, 6,
        'a restart every 4 samples must not erase the keepalive cadence');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await check('unknown samples are gaps, not degraded availability', () => {
    const dir = tempDir();
    try {
      let t = BASE_AT;
      const history = openBotHealthHistory(dir, { now: () => t });
      for (let i = 0; i < 5; i += 1) {
        history.record({ botId: 'bot-u', layer: 'binding', status: 'ok', modelIdentityKey: 'ok' + i });
        t += 60000;
      }
      for (let i = 0; i < 5; i += 1) {
        history.record({ botId: 'bot-u', layer: 'binding', status: 'unknown', modelIdentityKey: 'u' + i });
        t += 60000;
      }
      const sum = history.summary('bot-u', 'binding');
      assert.equal(sum.samples24h, 10);
      assert.equal(sum.availability24h, 1, 'unknown samples must not lower availability');
      const totalUnknown = history.trend('bot-u', 'binding').reduce((sumRow, row) => sumRow + row.unknown, 0);
      assert.equal(totalUnknown, 5);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await check('stream ring-trims to 500 events and keeps recent status flips', () => {
    const dir = tempDir();
    try {
      let t = BASE_AT;
      const history = openBotHealthHistory(dir, { now: () => t });
      // 600 plain events: same status, a fresh modelIdentityKey each time so
      // every sample lands; only the very first event is a status flip.
      for (let i = 0; i < 600; i += 1) {
        history.record({
          botId: 'bot-e', layer: 'model', status: 'ok', source: 'scheduled',
          latencyMs: i, modelIdentityKey: 'key-' + i,
        });
        t += 60000;
      }
      const rows = history.trend('bot-e', 'model', { hours: 24 });
      assert.equal(totalSamples(rows), 500);
      // The protected flip is the oldest survivor; 100 newer plain events
      // were evicted instead.
      assert.equal(rows[0].hour, BASE_AT);
      assert.equal(rows[0].samples, 1);
      const onDisk = JSON.parse(fs.readFileSync(historyFile(dir), 'utf8'));
      assert.equal(onDisk.events.length, 500);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await check('alternating stream keeps 500 newest events and ongoing incident at tail', () => {
    const dir = tempDir();
    try {
      let t = BASE_AT;
      const history = openBotHealthHistory(dir, { now: () => t });
      for (let i = 0; i < 600; i += 1) {
        history.record({
          botId: 'bot-f', layer: 'model', status: i % 2 === 0 ? 'ok' : 'down',
          source: 'scheduled', errorClass: 'boom', modelIdentityKey: 'k1',
        });
        t += 60000;
      }
      assert.equal(totalSamples(history.trend('bot-f', 'model', { hours: 24 })), 500);
      const segments = history.incidents('bot-f', 'model');
      assert.equal(segments.length, 250);
      const last = segments[segments.length - 1];
      assert.equal(last.startedAt, BASE_AT + 599 * 60000);
      assert.equal(last.endedAt, null);
      assert.equal(last.peakStatus, 'down');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await check('trend leaves gap hours empty instead of zero-filling', () => {
    const dir = tempDir();
    try {
      let t = BASE_AT;
      const history = openBotHealthHistory(dir, { now: () => t });
      history.record({ botId: 'bot-g', layer: 'model', status: 'ok', modelIdentityKey: 'k1' });
      t += 2 * HOUR_MS;
      history.record({ botId: 'bot-g', layer: 'model', status: 'ok', modelIdentityKey: 'k2' });
      const rows = history.trend('bot-g', 'model');
      assert.equal(rows.length, 2);
      assert.equal(rows[0].hour, BASE_AT);
      assert.equal(rows[1].hour, BASE_AT + 2 * HOUR_MS);
      assert.equal(rows[0].p50Ms, null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await check('summary reports null availability below 5 samples and a real ratio at 5', () => {
    const dir = tempDir();
    try {
      let t = BASE_AT;
      const history = openBotHealthHistory(dir, { now: () => t });
      // Distinct modelIdentityKey per sample: same-status traffic would
      // otherwise dedup down to a single event.
      for (let i = 0; i < 3; i += 1) {
        history.record({ botId: 'bot-b', layer: 'model', status: 'ok', latencyMs: (i + 1) * 10, modelIdentityKey: 'k' + i });
        t += 60000;
      }
      const sparse = history.summary('bot-b', 'model');
      assert.equal(sparse.samples24h, 3);
      assert.equal(sparse.availability24h, null);
      assert.equal(sparse.availability72h, null);
      for (let i = 3; i < 5; i += 1) {
        history.record({ botId: 'bot-b', layer: 'model', status: 'ok', latencyMs: (i + 1) * 10, modelIdentityKey: 'k' + i });
        t += 60000;
      }
      const enough = history.summary('bot-b', 'model');
      assert.equal(enough.samples24h, 5);
      assert.equal(enough.availability24h, 1);
      assert.equal(enough.availability72h, 1);
      assert.equal(enough.latencyP95Ms24h, 50);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await check('p50/p95 percentiles follow nearest-rank over bucket latencies', () => {
    const dir = tempDir();
    try {
      let t = BASE_AT;
      const history = openBotHealthHistory(dir, { now: () => t });
      for (let i = 0; i < 20; i += 1) {
        history.record({
          botId: 'bot-p', layer: 'model', status: i % 2 === 0 ? 'ok' : 'down',
          latencyMs: (i + 1) * 10, modelIdentityKey: 'k1',
        });
        t += 60000;
      }
      const rows = history.trend('bot-p', 'model', { hours: 1 });
      assert.equal(rows.length, 1);
      assert.equal(rows[0].samples, 20);
      assert.equal(rows[0].p50Ms, 100);
      assert.equal(rows[0].p95Ms, 190);
      // The 24h window holds the same 20 latency values, so p95 is also 190.
      assert.equal(history.summary('bot-p', 'model').latencyP95Ms24h, 190);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await check('corrupt history file stays preserved and cannot be reset into writable empty history', () => {
    const dir = tempDir();
    try {
      fs.writeFileSync(historyFile(dir), '{not json at all');
      let t = BASE_AT;
      const history = openBotHealthHistory(dir, { now: () => t });
      assert.ok(history.warning);
      assert.equal(history.record({ botId: 'bot-h', layer: 'harness', status: 'ok' }).reason, 'integrity_required');
      assert.equal(history.summary('bot-h', 'harness').samples24h, 0);
      assert.equal(fs.readFileSync(historyFile(dir), 'utf8'), '{not json at all');

      // A parseable document with the wrong shape is rejected the same way.
      fs.writeFileSync(historyFile(dir), JSON.stringify({ version: 2, events: 'nope' }));
      const again = openBotHealthHistory(dir, { now: () => t });
      assert.ok(again.warning);
      assert.equal(again.summary('bot-h', 'harness').samples24h, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await check('an unsafe history file sets a warning and refuses records without overwriting it', () => {
    const dir = tempDir();
    try {
      // A directory sitting on the file path makes every write fail.
      fs.mkdirSync(historyFile(dir));
      let t = BASE_AT;
      const history = openBotHealthHistory(dir, { now: () => t });
      assert.ok(history.warning);
      const result = history.record({ botId: 'bot-i', layer: 'model', status: 'ok' });
      assert.equal(result.recorded, false);
      assert.equal(result.reason, 'integrity_required');
      assert.ok(history.warning.includes('完整性'));
      assert.equal(history.summary('bot-i', 'model').samples24h, 0);
      assert.equal(fs.statSync(historyFile(dir)).isDirectory(), true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await check('oversize file compacts to newest 200 per stream and persists', () => {
    const sizes = measureDocSizes();
    // Between the 200-event document and the 201-event document: record 201
    // must trigger compaction and the compacted document must fit.
    const maxFileBytes = sizes[200] + 195;
    const dir = tempDir();
    try {
      let t = BASE_AT;
      const history = openBotHealthHistory(dir, { now: () => t, maxFileBytes });
      for (let i = 0; i < 300; i += 1) {
        const result = history.record({
          botId: 'bot-j', layer: 'model', status: i % 2 === 0 ? 'ok' : 'down',
          source: 'scheduled', latencyMs: 7, modelIdentityKey: 'k1',
          triggerReason: 'x'.repeat(120),
        });
        assert.equal(result.recorded, true);
        t += 1000;
      }
      assert.equal(history.warning, '');
      const rows = history.trend('bot-j', 'model', { hours: 1 });
      assert.equal(rows.length, 1);
      assert.equal(rows[0].samples, 200);
      assert.ok(fs.statSync(historyFile(dir)).size <= maxFileBytes);
      // Compacted state survives a reload.
      const reloaded = openBotHealthHistory(dir, { now: () => t });
      assert.equal(totalSamples(reloaded.trend('bot-j', 'model', { hours: 1 })), 200);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await check('event is rejected with a warning when compacted file still exceeds the cap', () => {
    const sizes = measureDocSizes();
    // Between the 54- and 55-event documents: from record 55 on, even the
    // uncompacted stream exceeds the cap, so every event is rejected.
    const maxFileBytes = sizes[54] + 195;
    const dir = tempDir();
    try {
      let t = BASE_AT;
      const history = openBotHealthHistory(dir, { now: () => t, maxFileBytes });
      const shape = (i) => ({
        botId: 'bot-k', layer: 'model', status: i % 2 === 0 ? 'ok' : 'down',
        source: 'scheduled', latencyMs: 7, modelIdentityKey: 'k1',
        triggerReason: 'x'.repeat(120),
      });
      let last;
      for (let i = 0; i < 300; i += 1) {
        last = history.record(shape(i));
        t += 1000;
      }
      assert.equal(last.recorded, false);
      assert.equal(last.reason, 'file_too_large');
      assert.ok(history.warning.includes('丢弃'));
      const total = totalSamples(history.trend('bot-k', 'model', { hours: 1 }));
      assert.ok(total > 0 && total < 200, 'unexpected kept total: ' + total);
      // Further records keep failing and the stream stays put.
      const again = history.record(shape(300));
      assert.equal(again.recorded, false);
      assert.equal(totalSamples(history.trend('bot-k', 'model', { hours: 1 })), total);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await check('events older than 10 days fall out of retention', () => {
    const dir = tempDir();
    try {
      let t = BASE_AT;
      const history = openBotHealthHistory(dir, { now: () => t });
      history.record({ botId: 'bot-l', layer: 'model', status: 'down', errorClass: 'old_boom', modelIdentityKey: 'k1' });
      t += 11 * 24 * HOUR_MS;
      history.record({ botId: 'bot-l', layer: 'model', status: 'ok', modelIdentityKey: 'k1' });
      const sum = history.summary('bot-l', 'model');
      assert.equal(sum.samples24h, 1);
      assert.equal(sum.lastStatus, 'ok');
      // The expired down event is gone, so its incident segment is gone too.
      assert.equal(history.incidents('bot-l', 'model').length, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await check('HC07 selected identity, source and absolute time window isolate all projections', () => {
    const dir = tempDir();
    try {
      let t = BASE_AT;
      const history = openBotHealthHistory(dir, { now: () => t });
      const add = (key, source, status, ms) => {
        history.record({ botId: 'isolated', layer: 'model', modelIdentityKey: key, source, status, latencyMs: ms });
        t += 1000;
      };
      for (let i = 0; i < 5; i += 1) {
        add('old', 'manual', i % 2 ? 'ok' : 'down', 9999);
        add('current', 'manual', i % 2 ? 'degraded' : 'ok', null);
        add('current', 'scheduled', i % 2 ? 'ok' : 'down', 7777);
      }
      const scope = { identityKey: 'current', source: 'manual', from: BASE_AT + 4000, to: t - 2000 };
      const events = history.stream('isolated', 'model', scope);
      assert(events.length > 0 && events.every((row) => row.modelIdentityKey === 'current' && row.source === 'manual'));
      assert(events.every((row) => row.at >= scope.from && row.at <= scope.to));
      const summary = history.summary('isolated', 'model', scope);
      assert.equal(summary.samples24h, events.length);
      assert.equal(summary.latencyP95Ms24h, null);
      assert.equal(summary.latencyEvents24h, 0);
      assert.equal(summary.identityScope, 'selected_identity');
      assert.equal(summary.statistics, 'retained_events_only');
      assert.equal(summary.requestDistributionAvailable, false);
      assert.equal(summary.sources24h.manual, events.length);
      assert.equal(summary.sources24h.scheduled, 0);
      assert.equal(totalSamples(history.trend('isolated', 'model', scope)), events.length);
      assert(history.incidents('isolated', 'model', scope).every((row) => row.modelIdentityKey === 'current' && row.source === 'manual'));
      assert.equal(history.summary('isolated', 'model', { identityKey: '' }).samples24h, 0);
      assert.equal(history.summary('isolated', 'model', { source: 'invented' }).validScope, false);
      assert.equal(history.summary('isolated', 'model', { source: 'invented' }).samples24h, 0);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  await check('HC07 source changes and exact failure changes are not lost to status dedupe', () => {
    const dir = tempDir();
    try {
      let t = BASE_AT;
      const history = openBotHealthHistory(dir, { now: () => t });
      const sample = { botId: 'separate', layer: 'model', modelIdentityKey: 'k1', status: 'down', source: 'manual', errorClass: 'http_429', httpStatus: 429, phase: 'hello' };
      assert(history.record(sample).recorded);
      t += 1000;
      assert(history.record({ ...sample, source: 'scheduled' }).recorded);
      t += 1000;
      assert(history.record({ ...sample, errorClass: 'auth_failed', httpStatus: 401 }).recorded);
      t += 1000;
      history.record({ ...sample, modelIdentityKey: 'k2', source: 'manual', status: 'ok' });
      t += 1000;
      history.record({ ...sample, source: 'traffic', status: 'ok', observationId: 'run-observation-1', runId: 'run-1', requestId: 'request-1' });
      assert.equal(history.record({ ...sample, source: 'traffic', status: 'ok', observationId: 'run-observation-1' }).reason, 'duplicate_observation');
      const incidents = history.incidents('separate', 'model');
      assert.equal(incidents.length, 2);
      assert(incidents.every((row) => row.endedAt === null), 'another identity or source cannot clear the original incident');
      const scoped = history.summary('separate', 'model', { identityKey: 'k1', source: 'manual' });
      assert.equal(scoped.lastError.httpStatus, 401);
      assert.equal(scoped.lastError.phase, 'hello');
      const traffic = history.summary('separate', 'model', { identityKey: 'k1', source: 'traffic' });
      assert.equal(traffic.eventCount24h, 1);
      assert.equal(traffic.availability24h, null, 'one terminal event cannot promise 100%');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  await check('HC07 unknown source and observed time stay honest across reload', () => {
    const dir = tempDir();
    try {
      const history = openBotHealthHistory(dir, { now: () => BASE_AT });
      const sample = { botId: 'legacy', layer: 'model', status: 'ok', latencyMs: null };
      assert.equal(history.record({ ...sample, at: BASE_AT + 1 }).reason, 'invalid_at');
      assert.equal(history.record({ ...sample, at: null }).reason, 'invalid_at');
      history.record({ ...sample, at: BASE_AT - HOUR_MS, receiptId: 'receipt-1', routeKey: 'https://secret.example' });
      const restored = openBotHealthHistory(dir, { now: () => BASE_AT });
      const summary = restored.summary('legacy', 'model', { identityKey: '' });
      assert.equal(summary.lastAt, BASE_AT - HOUR_MS);
      assert.equal(summary.sourceEvidence, 'partly_unknown');
      assert.equal(summary.sources24h.unknown, 1);
      assert.equal(summary.latencyP95Ms24h, null);
      assert.equal(restored.stream('legacy', 'model')[0].routeKey, '');
      assert.equal(summary.identityScope, 'unidentified');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  return results;
}

module.exports = { run };

if (require.main === module) {
  run().then((results) => {
    for (const line of results) console.log(line);
    if (results.some((line) => line.startsWith('FAIL'))) process.exitCode = 1;
  });
}
