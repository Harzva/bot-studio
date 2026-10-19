'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { unknownQuota, normalizeCodexQuota, summarizeQuota } = require('../src/agent-workspace/quota.cjs');
const NOW = Date.parse('2026-10-20T00:00:00Z');
const options = { observedAt: new Date(NOW).toISOString(), scopeKey: 'local-account-scope' };
const window = (usedPercent, reset = NOW / 1000 + 3600) => ({ usedPercent, resetsAt: reset, windowDurationMins: 300 });
const normalize = rateLimits => normalizeCodexQuota({ rateLimits }, options);

test('unknown quota never claims a balance', () => {
  assert.deepEqual(summarizeQuota(unknownQuota(), { now: NOW }), { state: 'unknown', remainingPercent: null, resetAt: null });
  assert.equal(normalizeCodexQuota({ inputTokens: 10, totalTokens: 100 }).status, 'unknown');
});

test('primary and secondary quota use official percentages and Unix seconds', () => {
  const quota = normalize({ limitId: 'codex', primary: window(25), secondary: window(94) });
  assert.equal(quota.scopeKey, 'local-account-scope');
  assert.equal(quota.buckets[0].remainingPercent, 75);
  assert.equal(quota.buckets[1].remainingPercent, 6);
  assert.equal(quota.buckets[0].resetAt, '2026-10-20T01:00:00.000Z');
  assert.deepEqual(summarizeQuota(quota, { now: NOW }), { state: 'low', remainingPercent: 6, resetAt: '2026-10-20T01:00:00.000Z' });
});

test('multi-bucket view supersedes legacy view without double counting or model guesses', () => {
  const quota = normalizeCodexQuota({ rateLimits: { primary: window(99) }, rateLimitsByLimitId: {
    codex: { limitId: 'codex', primary: window(10) },
    special: { limitId: 'special', limitName: 'Special pool', primary: window(100) }
  } }, options);
  assert.equal(quota.buckets.length, 2);
  assert.equal(quota.buckets[1].id, 'special:primary');
  assert.equal(summarizeQuota(quota, { now: NOW }).state, 'available');
  assert.equal(summarizeQuota(quota, { now: NOW, limitId: 'special' }).state, 'exhausted');
  assert.equal(Object.hasOwn(quota.buckets[0], 'models'), false);
});

test('unmapped model buckets cannot block every model; official general restrictions remain separate', () => {
  const other = normalize({ limitId: 'special', primary: window(100) });
  assert.equal(summarizeQuota(other, { now: NOW }).state, 'unknown');
  const restricted = normalize({ limitId: 'codex', primary: window(10), rateLimitReachedType: 'credits' });
  assert.deepEqual(restricted.restrictions, [{ limitId: 'codex', type: 'credits' }]);
  assert.equal(restricted.buckets[0].remainingPercent, 90);
  assert.equal(summarizeQuota(restricted, { now: NOW }).state, 'exhausted');
  const restrictionOnly = normalize({ limitId: 'codex', primary: null, secondary: null, rateLimitReachedType: 'credits' });
  assert.deepEqual(summarizeQuota(restrictionOnly, { now: NOW }), { state: 'exhausted', remainingPercent: null, resetAt: null });
});

test('old observations and passed reset times become stale, never reset to full', () => {
  const quota = normalize({ primary: window(40) });
  assert.deepEqual(summarizeQuota(quota, { now: NOW + 300001 }), { state: 'stale', remainingPercent: null, resetAt: null });
  const reset = normalize({ primary: window(100, NOW / 1000) });
  assert.equal(summarizeQuota(reset, { now: NOW }).state, 'stale');
  assert.equal(summarizeQuota(quota, { now: NOW - 1 }).state, 'stale');
});

test('a recently expired short window cannot hide an unexpired exhausted weekly window', () => {
  const quota = normalize({ primary: window(100, NOW / 1000 + 1), secondary: window(100, NOW / 1000 + 604800) });
  const summary = summarizeQuota(quota, { now: NOW + 5000 });
  assert.deepEqual(summary, { state: 'exhausted', remainingPercent: 0, resetAt: '2026-10-27T00:00:00.000Z' });
  assert.equal(summarizeQuota(quota, { now: NOW + 300001 }).state, 'stale');
  const otherDirection = normalize({ primary: window(100, NOW / 1000 + 3600), secondary: window(100, NOW / 1000 + 1) });
  assert.equal(summarizeQuota(otherDirection, { now: NOW + 5000 }).state, 'exhausted');
});

test('mixed expired windows do not prove recovery or map a pool restriction to a surviving window', () => {
  const quota = normalize({ primary: window(100, NOW / 1000 + 1), secondary: window(20, NOW / 1000 + 604800) });
  assert.deepEqual(summarizeQuota(quota, { now: NOW + 5000 }), { state: 'stale', remainingPercent: null, resetAt: null });
  const restricted = normalize({ primary: window(10, NOW / 1000 + 1), secondary: window(20, NOW / 1000 + 604800), rateLimitReachedType: 'credits' });
  assert.deepEqual(summarizeQuota(restricted, { now: NOW + 5000 }), { state: 'stale', remainingPercent: null, resetAt: null });
  const validDepleted = normalize({ primary: window(10, NOW / 1000 + 1), secondary: window(100, NOW / 1000 + 604800), rateLimitReachedType: 'credits' });
  assert.equal(summarizeQuota(validDepleted, { now: NOW + 5000 }).state, 'exhausted');
});

test('exhausted recovery time waits for every still-valid depleted window', () => {
  const quota = normalize({ primary: window(100, NOW / 1000 + 60), secondary: window(100, NOW / 1000 + 86400) });
  assert.deepEqual(summarizeQuota(quota, { now: NOW }), { state: 'exhausted', remainingPercent: 0, resetAt: '2026-10-21T00:00:00.000Z' });
  const unknownReset = normalize({ primary: { usedPercent: 100 }, secondary: window(100, NOW / 1000 + 86400) });
  assert.deepEqual(summarizeQuota(unknownReset, { now: NOW }), { state: 'exhausted', remainingPercent: 0, resetAt: null });
});

test('invalid percentages, times, or inconsistent snapshots remain unknown', () => {
  for (const value of [-1, 101, NaN, Infinity, '25', null]) {
    assert.equal(normalize({ primary: window(value) }).status, 'unknown');
  }
  assert.equal(normalize({ primary: { usedPercent: 5, resetsAt: 'tomorrow' } }).status, 'unknown');
  assert.equal(normalize({ primary: { usedPercent: 5, windowDurationMins: -1 } }).status, 'unknown');
  const quota = normalize({ primary: window(40) });
  quota.buckets[0].remainingPercent = 100;
  assert.equal(summarizeQuota(quota, { now: NOW }).state, 'unknown');
  assert.equal(normalizeCodexQuota({ rateLimitsByLimitId: [] }, options).status, 'unknown');
});

test('empty windows mean unavailable; omitted optional time remains explicit null', () => {
  assert.equal(normalize({ primary: null, secondary: null }).status, 'unknown');
  const quota = normalize({ primary: { usedPercent: 0 } });
  assert.equal(quota.buckets[0].resetAt, null);
  assert.equal(quota.buckets[0].windowMinutes, null);
  assert.equal(summarizeQuota(quota, { now: NOW }).state, 'available');
});
