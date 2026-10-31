'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildBotActivity } = require('../src/bot-activity-query');
const { normalizeUsage } = require('../src/usage-accounting');
const T = s => Date.parse(s);
const NOW = T('2026-10-30T12:00:00Z');
const context = { now: NOW, botIds: ['a', 'b', 'c'], selectedBotId: 'a', bots: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] };
const rec = (id, at, extra = {}) => ({ id, hostId: 'local', botId: 'a', source: 'task', kind: 'invocation', startedAt: T(at), selection: 'unknown', ...extra });
const snapshot = (records = [], extra = {}) => ({ status: 'ready', records, coverage: { since: T('2026-10-01T00:00:00Z'), retainedFrom: T('2026-10-01T00:00:00Z'), gaps: [], truncated: false, reasons: [], ...extra } });
const request = { range: '7d', timeZone: 'UTC' };
test('pure query does not mutate frozen snapshot and unknown status has null counts', () => {
  const s = snapshot([rec('1', '2026-10-30T00:00:00Z')]); const before = JSON.stringify(s);
  assert.equal(buildBotActivity(s, request, context).summary.invocations, 1); assert.equal(JSON.stringify(s), before);
  for (const status of ['not-started', 'unavailable']) { const r = buildBotActivity({ ...s, status }, request, context); assert.equal(r.summary.invocations, null); assert.equal(r.trend[0].invocations, null); }
});
test('today/7d/custom include current partial day but full-day average denominator excludes it', () => {
  const r = buildBotActivity(snapshot([rec('1', '2026-10-30T00:00:00Z'), rec('2', '2026-10-29T02:00:00Z')]), request, context);
  assert.equal(r.range.from, '2026-10-24'); assert.equal(r.summary.invocations, 2);
  assert.equal(r.summary.dailyAverageDays, 6); assert.equal(r.summary.dailyAverage, 1 / 6);
  assert.equal(r.trend[6].coverage, 'partial'); assert.equal(r.summary.active, 2); assert.equal(r.summary.averageDurationMs, null);
  assert.equal(buildBotActivity(snapshot(), { range: 'today', timeZone: 'UTC' }, context).summary.dailyAverage, null);
});
test('DST boundaries use IANA calendar days, including 23/25 hour days', () => {
  for (const [date, hours, now] of [['2026-03-08', 23, '2026-03-10T12:00:00Z'], ['2026-11-01', 25, '2026-11-03T12:00:00Z']]) {
    const r = buildBotActivity(snapshot(), { range: 'custom', from: date, to: date, timeZone: 'America/New_York' }, { ...context, now: T(now) });
    assert.equal(r.range.end - r.range.start, hours * 3600000);
  }
});
test('custom date end is exclusive next midnight and timezone changes attribution', () => {
  const s = snapshot([rec('before', '2026-10-28T15:59:59Z'), rec('at', '2026-10-28T16:00:00Z'), rec('end', '2026-10-29T16:00:00Z')]);
  const r = buildBotActivity(s, { range: 'custom', from: '2026-10-29', to: '2026-10-29', timeZone: 'Asia/Shanghai' }, context);
  assert.equal(r.summary.invocations, 1); assert.equal(r.summary.dailyAverageDays, 1);
});
test('invalid ranges, dates, zones, clocks and instances rejected', () => {
  for (const r of [{ range: 'yesterday' }, { range: 'custom', from: '2026-02-30', to: '2026-03-01' }, { range: 'custom', from: '2026-01-01', to: '2026-10-30' }, { timeZone: 'Mars/Sea' }, { range: 'custom', from: '2026-11-01', to: '2026-11-02' }, { scope: 'instance', instanceId: 'missing' }, { scope: 'bad' }, { range: '7d', from: '2026-10-01' }]) assert.throws(() => buildBotActivity(snapshot(), r, context), { code: 'BOT_ACTIVITY_INVALID_REQUEST' });
});
test('retention, gap and no observed days are unknown; actual observed zero days remain zero', () => {
  const s = snapshot([], { since: T('2026-10-27T12:00:00Z'), retainedFrom: T('2026-10-27T12:00:00Z'), gaps: [{ start: T('2026-10-28T03:00:00Z'), end: T('2026-10-28T04:00:00Z'), reason: 'write-failed' }] });
  const r = buildBotActivity(s, request, context);
  assert.deepEqual(r.trend.map(b => b.coverage), ['none', 'none', 'none', 'partial', 'partial', 'full', 'partial']);
  assert.equal(r.trend[0].invocations, null); assert.equal(r.trend[5].invocations, 0); assert.equal(r.summary.dailyAverageDays, 1); assert.equal(r.status, 'degraded');
});
test('captured instance attribution survives membership change; unattributed stays class-only', () => {
  const s = snapshot([rec('1', '2026-10-29T00:00:00Z', { spaceId: 'space1', workspaceInstanceId: 'instance1', workspaceInstanceRevision: 1 }), rec('2', '2026-10-29T00:00:01Z', { spaceId: 'space2', workspaceInstanceId: 'instance2', workspaceInstanceRevision: 2 }), rec('3', '2026-10-29T00:00:02Z')]);
  const c = { ...context, bots: [{ id: 'a', spaceId: 'space2' }], spaceIds: ['space1', 'space2'] };
  assert.equal(buildBotActivity(s, request, c).summary.invocations, 2);
  assert.equal(buildBotActivity(s, request, { ...c, spaceIds: undefined }).summary.invocations, 3);
  assert.equal(buildBotActivity(s, { ...request, scope: 'instance', instanceId: 'instance1' }, c).summary.invocations, 1);
  assert.equal(buildBotActivity(s, { ...request, spaceId: 'space1' }, c).summary.invocations, 1);
  assert.throws(() => buildBotActivity(s, { ...request, scope: 'instance', instanceId: 'instance1' }, { ...c, spaceIds: ['space2'] }));
});
test('collaboration deduplicates directional task pairs; retries remain attempts and latest completed latency measured once', () => {
  const s = snapshot([rec('1', '2026-10-29T00:00:00Z', { taskId: 'task', delegatorBotId: 'b', status: 'failed', endedAt: T('2026-10-29T00:00:01Z') }), rec('2', '2026-10-29T00:00:02Z', { taskId: 'task', delegatorBotId: 'b', status: 'done', endedAt: T('2026-10-29T00:00:05Z') }), rec('3', '2026-10-29T00:00:06Z', { botId: 'b', taskId: 'out', delegatorBotId: 'a', selection: 'user' })]);
  const r = buildBotActivity(s, request, context), p = r.partners[0];
  assert.equal(r.summary.invocations, 3); assert.equal(p.taskCount, 2); assert.equal(p.incoming, 1); assert.equal(p.outgoing, 1); assert.equal(p.completed, 1); assert.equal(p.failed, 0); assert.equal(p.averageDurationMs, 3000); assert.equal(p.selection.unknown, 1); assert.equal(p.selection.user, 1);
});
test('model requests stay separate; usage missing is not zero and currencies remain distinct', () => {
  const accounting = currency => normalizeUsage({ total_tokens: 0, cost: { amount: 2, currency, source: 'provider' } });
  const r = buildBotActivity(snapshot([rec('1', '2026-10-29T00:00:00Z', { accounting: accounting('USD') }), rec('2', '2026-10-29T00:00:01Z', { accounting: accounting('CNY'), kind: 'model-request', source: 'game-model' }), rec('3', '2026-10-29T00:00:02Z')]), request, context);
  assert.equal(r.summary.invocations, 2); assert.equal(r.summary.modelRequests, 1); assert.equal(r.summary.knownUsageRuns, 2); assert.equal(r.summary.missingUsageRuns, 1);
  assert.equal(r.summary.accounting.tokens.total.value, 0); assert.equal(r.summary.accounting.unknownRuns, 1); assert.deepEqual(Object.keys(r.summary.accounting.cost.byCurrency).sort(), ['CNY', 'USD']);
});
test('bot-only summary retains outgoing partnerships without leaking hidden or deleted peers', () => {
  const s = snapshot([rec('1', '2026-10-29T00:00:00Z', { botId: 'b', taskId: 'out', delegatorBotId: 'a' }), rec('2', '2026-10-29T00:00:00Z', { botId: 'deleted', taskId: 'private', delegatorBotId: 'a', name: 'secret' })]);
  const r = buildBotActivity(s, request, { ...context, botIds: ['a'] });
  assert.equal(r.summary.invocations, 0); assert.equal(r.partners.length, 1); assert.equal(r.partners[0].outgoing, 1);
  assert.equal(r.partners[0].unknownResults, 1); assert.equal(JSON.stringify(r).includes('secret'), false);
  assert.deepEqual(r.request, { range: '7d', from: '2026-10-24', to: '2026-10-30', timeZone: 'UTC', scope: 'class' });
});
test('invocation outcomes, duration and active days exclude game model requests; unknown remains unresolved', () => {
  const r = buildBotActivity(snapshot([
    rec('call', '2026-10-29T00:00:00Z', {status:'done', endedAt:T('2026-10-29T00:00:02Z')}),
    rec('unknown', '2026-10-29T00:01:00Z', {status:'unknown'}),
    rec('model', '2026-10-28T00:00:00Z', {kind:'model-request', source:'game-model', status:'done', endedAt:T('2026-10-28T01:00:00Z')}),
    rec('model-failed', '2026-10-28T02:00:00Z', {kind:'model-request', source:'game-model', status:'failed'})
  ]), request, context);
  assert.equal(r.summary.invocations, 2); assert.equal(r.summary.modelRequests, 2);
  assert.equal(r.summary.completed, 1); assert.equal(r.summary.failed, 0); assert.equal(r.summary.unresolved, 1);
  assert.equal(r.summary.measuredDurationCount, 1); assert.equal(r.summary.averageDurationMs, 2000);
  assert.equal(r.summary.activeDays, 1);
});
test('pending retry supersedes previous terminal pair; canceled and interrupted have no measured response latency', () => {
  const s = snapshot([rec('old', '2026-10-29T00:00:00Z', { botId: 'b', taskId: 'retry', delegatorBotId: 'a', status: 'done', endedAt: T('2026-10-29T00:00:01Z'), completionStatus: 'confirmed' }), rec('new', '2026-10-29T00:00:02Z', { botId: 'b', taskId: 'retry', delegatorBotId: 'a' }), rec('cancel', '2026-10-29T00:00:03Z', { botId: 'b', taskId: 'cancel', delegatorBotId: 'a', status: 'canceled', endedAt: T('2026-10-29T00:00:05Z') })]);
  const r = buildBotActivity(s, request, context), p = r.partners[0];
  assert.equal(p.completed, 0); assert.equal(p.unknownResults, 1); assert.equal(p.canceled, 1); assert.equal(p.latencyCount, 0);
  assert.equal(r.summary.measuredDurationCount, 1); assert.equal(p.completionUnknown, 2);
});
test('fully uncovered historical interval returns unknown summary rather than observed zero', () => {
  const r = buildBotActivity(snapshot([], { since: NOW - 1000, retainedFrom: NOW - 1000 }), { range: 'custom', from: '2026-10-28', to: '2026-10-29', timeZone: 'UTC' }, context);
  assert.equal(r.summary.invocations, null); assert.ok(r.trend.every(b => b.invocations === null));
});
test('leader scope excludes same Bot activity in other spaces and uncaptured membership', () => {
  const attr = (space, id) => ({ spaceId: space, workspaceInstanceId: id, workspaceInstanceRevision: 1 });
  const s = snapshot([rec('visible', '2026-10-29T00:00:00Z', attr('space1', 'one')), rec('other', '2026-10-29T00:00:01Z', attr('space2', 'two')), rec('unattributed', '2026-10-29T00:00:02Z'), rec('space-only', '2026-10-29T00:00:03Z', { spaceId: 'space1' })]);
  const r = buildBotActivity(s, request, { ...context, spaceIds: ['space1'] });
  assert.equal(r.summary.invocations, 1); assert.equal(r.trend.reduce((n, b) => n + (b.invocations || 0), 0), 1);
  assert.deepEqual(r.instances.map(i => i.id), ['one']);
  assert.equal(buildBotActivity(s, request, { ...context, spaceIds: [] }).summary.invocations, 0);
});
test('arbitrary request fields and accessors are rejected before execution', () => {
  assert.throws(() => buildBotActivity(snapshot(), { ...request, prompt: 'private' }, context), { code: 'BOT_ACTIVITY_INVALID_REQUEST' });
  const r = { ...request }; Object.defineProperty(r, 'scope', { get() { throw Error('getter must not execute'); }, enumerable: true });
  assert.throws(() => buildBotActivity(snapshot(), r, context), { code: 'BOT_ACTIVITY_INVALID_REQUEST' });
});
test('an out-of-range historical gap does not downgrade a fully covered selected day', () => {
  const s = snapshot([], {gaps:[{start:T('2026-10-25T01:00:00Z'),end:T('2026-10-25T02:00:00Z'),reason:'storage-failure'}]});
  s.status='degraded';
  const r=buildBotActivity(s,{range:'custom',from:'2026-10-29',to:'2026-10-29',timeZone:'UTC'},context);
  assert.equal(r.status,'ready');assert.equal(r.coverage.observedLowerBound,false);assert.equal(r.summary.dailyAverage,0);
});
