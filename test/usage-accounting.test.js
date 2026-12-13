'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { accumulateUsage, normalizeUsage, emptyAccounting, readAccounting, mergeAccounting } = require('../src/usage-accounting');

test('null replies are observed missing rounds, explicit zero stays known', () => {
  const missing = accumulateUsage(null, null);
  const zero = accumulateUsage(missing, { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 0, cache_creation_input_tokens: 0 });
  assert.equal(zero.accounting.rounds, 2);
  for (const metric of [...Object.values(zero.accounting.tokens), ...Object.values(zero.accounting.cache)]) {
    assert.equal(metric.value, 0); assert.equal(metric.known, 1); assert.equal(metric.missing, 1);
  }
  assert.deepEqual(normalizeUsage(zero), zero.accounting);
  assert.deepEqual(readAccounting(zero.accounting), zero.accounting);
});

test('DeepSeek, OpenAI nested details and Anthropic cache paths retain independent provenance', () => {
  let usage = accumulateUsage(null, { prompt_tokens: 20, completion_tokens: 3, total_tokens: 23, prompt_cache_hit_tokens: 8, prompt_cache_miss_tokens: 12 });
  usage = accumulateUsage(usage, { input_tokens: 10, output_tokens: 2, total_tokens: 12, input_tokens_details: { cached_tokens: 0, audio_tokens: 2 } });
  usage = accumulateUsage(usage, { prompt_tokens_details: { cached_tokens: 4 } });
  usage = accumulateUsage(usage, { input_tokens: 7, output_tokens: 1, cache_read_input_tokens: 2, cache_creation_input_tokens: 5 });
  assert.equal(usage.accounting.cache.hit.value, 14);
  assert.deepEqual(usage.accounting.cache.hit.sources, { prompt_cache_hit_tokens: 1, 'input_tokens_details.cached_tokens': 1, 'prompt_tokens_details.cached_tokens': 1, cache_read_input_tokens: 1 });
  assert.equal(usage.accounting.cache.miss.value, 12);
  assert.equal(usage.accounting.cache.miss.known, 1); assert.equal(usage.accounting.cache.miss.missing, 3);
  assert.equal(usage.accounting.cache.write.value, 5); assert.equal(usage.accounting.cache.write.known, 1);
  assert.equal(usage.input_tokens_details.audio_tokens, 2);
  assert.equal(usage.accounting.reported[1].input_tokens_details.audio_tokens, 2);
});

test('cache miss and actual total are never inferred from other counters', () => {
  const accounting = normalizeUsage({ prompt_tokens: 10, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 4 }, cache_creation_input_tokens: 3 });
  assert.equal(accounting.cache.miss.value, null); assert.equal(accounting.cache.miss.missing, 1);
  assert.equal(accounting.tokens.total.value, null); assert.equal(accounting.tokens.total.missing, 1);
  assert.equal(accounting.cache.write.value, 3);
});

test('actual explicit costs group by currency and preserve zero without a scalar sum', () => {
  let usage = accumulateUsage(null, { cost: { amount: 0.25, currency: 'USD', source: 'provider' } });
  usage = accumulateUsage(usage, { cost: { total: 2, currency: 'CNY', source: 'api-response' } });
  usage = accumulateUsage(usage, { cost: 0, cost_currency: 'USD', cost_source: 'gateway-reported' });
  usage = accumulateUsage(usage, null);
  assert.equal(usage.cost, undefined);
  assert.equal(usage.accounting.cost.known, 3); assert.equal(usage.accounting.cost.missing, 1);
  assert.deepEqual(usage.accounting.cost.byCurrency.USD, { amount: 0.25, known: 2, missing: 2, sources: { 'cost.amount:provider': 1, 'cost:gateway-reported': 1 }, overflow: false });
  assert.equal(usage.accounting.cost.byCurrency.CNY.amount, 2);
  assert.equal(usage.accounting.cost.byCurrency.CNY.missing, 3);
  assert.deepEqual(usage.accounting.reported[0].cost, { amount: 0.25, currency: 'USD', source: 'provider' });
  assert.deepEqual(normalizeUsage(usage), usage.accounting);
});

test('ambiguous, estimated, SDK, invalid currency and malformed costs remain unknown', () => {
  const cases = [
    { cost: 0 }, { cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    { cost: { amount: 2, currency: 'USD' } }, { cost: { amount: 2, source: 'provider' } },
    { cost: { amount: 2, currency: 'USD', source: 'sdk' } },
    { cost: { amount: 2, currency: 'USD', source: 'estimated' } },
    { cost: { amount: 2, currency: 'ZZZ', source: 'provider' } },
    { cost: { amount: 2, currency: 'usd', source: 'provider' } },
    { cost: { amount: -1, currency: 'USD', source: 'provider' } },
    { cost: { amount: NaN, currency: 'USD', source: 'provider' } },
    { cost: { amount: Infinity, currency: 'USD', source: 'provider' } },
    { cost: { amount: '2', currency: 'USD', source: 'provider' } },
    { cost: { amount: 1, total: 2, currency: 'USD', source: 'provider' } },
    { cost: { amount: 2, currency: 'USD', source: 'pi' } }
  ];
  const usage = cases.reduce((aggregate, raw) => accumulateUsage(aggregate, raw), null);
  assert.equal(usage.accounting.cost.known, 0); assert.equal(usage.accounting.cost.missing, cases.length);
  assert.deepEqual(usage.accounting.cost.byCurrency, {});
  assert.equal(usage.accounting.reported[0].cost, 0); // Ambiguous numerical metadata is inspectable, never billed.
});

test('bad counts are missing and overflow becomes unknown instead of an inaccurate sum', () => {
  for (const value of [-1, NaN, Infinity, '1', 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    const accounting = normalizeUsage({ input_tokens: value, prompt_cache_hit_tokens: value });
    assert.equal(accounting.tokens.input.value, null); assert.equal(accounting.cache.hit.value, null);
  }
  const large = accumulateUsage(accumulateUsage(null, { input_tokens: Number.MAX_SAFE_INTEGER }), { input_tokens: 1 });
  assert.equal(large.input_tokens, undefined);
  assert.equal(large.accounting.tokens.input.value, null);
  assert.equal(large.accounting.tokens.input.overflow, true);
  assert.equal(large.accounting.tokens.input.known, 2);
  assert.equal(large.accounting.tokens.input.missing, 0);
  assert.deepEqual(normalizeUsage(large), large.accounting);
  const later = accumulateUsage(large, { input_tokens: 2 });
  assert.equal(later.input_tokens, undefined); assert.equal(later.accounting.tokens.input.value, null);
  assert.equal(later.accounting.tokens.input.overflow, true);
});

test('raw metadata has depth, node and reply bounds and cannot persist text or credentials', () => {
  const raw = { prompt_tokens: 1, apiKey: 'PRIVATE_KEY', content: 'PRIVATE_PROMPT', source: 'PRIVATE_SOURCE', prompt: 'PRIVATE_PROMPT', password: 1234,
    details: { audio_tokens: 3, text: 'PRIVATE_NESTED', authorization: 9876 }, cost: { amount: 1, currency: 'USD', source: 'PRIVATE_COST_SOURCE' } };
  raw.cycle = raw;
  raw.deep = { a: { b: { c: { d: { input_tokens: 5 } } } } };
  for (let i = 0; i < 300; i++) raw['counter_' + i] = i;
  const accounting = normalizeUsage(raw);
  const bytes = JSON.stringify(accounting);
  assert(!bytes.includes('PRIVATE')); assert(!bytes.includes('1234')); assert(!bytes.includes('9876'));
  assert.equal(accounting.reported[0].details.audio_tokens, 3);
  assert(!bytes.includes('counter_299'));
  assert(!bytes.includes('input_tokens'));
  let usage = null;
  for (let i = 0; i < 40; i++) usage = accumulateUsage(usage, { total_tokens: i });
  assert.equal(usage.accounting.rounds, 40); assert.equal(usage.accounting.reported.length, 32); assert.equal(usage.accounting.reportedDropped, 8);
  assert.equal(usage.accounting.tokens.total.known, 40);
  assert.deepEqual(normalizeUsage(usage), usage.accounting);
});

test('malformed persisted accounting is rejected and summaries can omit raw snapshots', () => {
  const usage = accumulateUsage(null, { input_tokens: 2 });
  const invalid = structuredClone(usage.accounting); invalid.cache.hit.missing = -1;
  assert.equal(readAccounting(invalid), null);
  const summary = mergeAccounting(emptyAccounting(), usage.accounting, { keepReported: false });
  assert.equal(summary.rounds, 1); assert.deepEqual(summary.reported, []); assert.equal(summary.reportedDropped, 1);
  assert.deepEqual(readAccounting(summary), summary);
});

test('project usage deduplicates native and HTTP receipts, and conflicting or unavailable records stay unknown', () => {
  const { summarizeRunUsage } = require('../src/usage-accounting');
  const codex = { id: 'r1', adapterId: 'codex', usage: { total_tokens: 10 } };
  const api = { id: 'r2', adapterId: 'dsh', usage: { total_tokens: 20 },
    usageAttribution: { providerId: 'provider', accountId: 'connection-id', source: 'protocol-receipt' } };
  const summary = summarizeRunUsage([codex, { ...codex }, api, { id: 'r3', adapterId: 'kimi' }]);
  assert.equal(summary.accounting.tokens.total.value, 30);
  assert.equal(summary.accounting.unknownRuns, 1);
  assert.equal(summary.duplicateReceipts, 1);
  assert.equal(summary.balance, null);
  assert.equal(summary.groups.find(row => row.adapterId === 'codex').providerId, null);
  assert.equal(summary.groups.find(row => row.adapterId === 'dsh').accountId, 'connection-id');

  const conflict = summarizeRunUsage([codex, { ...codex, usage: { total_tokens: 40 } }, api]);
  assert.equal(conflict.accounting.tokens.total.value, 20);
  assert.equal(conflict.accounting.unknownRuns, 1);
  assert.equal(conflict.conflictingRuns, 1);
});
