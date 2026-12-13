'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildFleetOverview } = require('../src/fleet-overview');
const { buildBotActivity } = require('../src/bot-activity-query');
const { normalizeUsage } = require('../src/usage-accounting');
const T = value => Date.parse(value);
const NOW = T('2026-11-08T12:00:00Z');
const rec = (id, at, extra = {}) => ({ id, hostId: 'local', botId: 'a', source: 'task', kind: 'invocation',
  startedAt: T(at), selection: 'unknown', ...extra });
const snapshot = (records = []) => ({ status: 'ready', records, coverage: {
  since: T('2026-10-01T00:00:00Z'), retainedFrom: T('2026-10-01T00:00:00Z'),
  gaps: [], truncated: false, reasons: [] } });
const context = { now: NOW, bots: [{ id: 'a' }, { id: 'b' }, { id: 'c' }], botIds: ['a', 'b', 'c'],
  selectedBotId: 'a', fleet: true };

test('fleet deduplicates directional task pairs and uses the latest attempt outcome', () => {
  const fleet = buildFleetOverview([
    rec('1', '2026-11-08T00:00:00Z', { botId: 'b', taskId: 'task', delegatorBotId: 'a',
      status: 'failed', selection: 'user' }),
    rec('2', '2026-11-08T00:00:03Z', { botId: 'b', taskId: 'task', delegatorBotId: 'a',
      status: 'done', endedAt: T('2026-11-08T00:00:08Z'), completionStatus: 'confirmed', selection: 'autonomous' })
  ], new Set(['a', 'b', 'c']));
  assert.equal(fleet.matrix.cells.length, 1);
  const cell = fleet.matrix.cells[0];
  assert.deepEqual([cell.fromBotId, cell.toBotId, cell.taskCount], ['a', 'b', 1]);
  assert.equal(cell.failed, 0);
  assert.equal(cell.completed, 1);
  assert.equal(cell.completionConfirmed, 1);
  assert.equal(cell.selection.autonomous, 0);
  assert.equal(cell.selection.user, 1);
  assert.equal(cell.averageDurationMs, 5000);
  const a = fleet.bots.find(bot => bot.botId === 'a');
  assert.equal(a.invocations, 0);
  assert.equal(a.outgoingTasks, 1);
  assert.equal(a.outgoingRelations, 1);
  assert.deepEqual(a.topOutgoing, [{ botId: 'b', taskCount: 1 }]);
});

test('fleet keeps missing usage unknown, separates model requests and currencies', () => {
  const usd = normalizeUsage({ total_tokens: 1200, cost: { amount: 0.25, currency: 'USD', source: 'provider' } });
  const cny = normalizeUsage({ total_tokens: 300 });
  const fleet = buildFleetOverview([
    rec('1', '2026-11-08T00:00:00Z', { accounting: usd }),
    rec('2', '2026-11-08T00:01:00Z', { accounting: cny }),
    rec('3', '2026-11-08T00:02:00Z'),
    rec('4', '2026-11-08T00:03:00Z', { kind: 'model-request', source: 'game-model' })
  ], new Set(['a', 'b', 'c']));
  const a = fleet.bots.find(bot => bot.botId === 'a');
  assert.equal(a.invocations, 3);
  assert.equal(a.modelRequests, 1);
  assert.equal(a.knownUsageRuns, 2);
  assert.equal(a.missingUsageRuns, 2);
  assert.equal(a.usage.tokens.total.value, 1500);
  assert.equal(a.usage.unknownRuns, 2);
  assert.deepEqual(a.usage.cost.byCurrency.map(item => item.currency), ['USD']);
  assert.equal(a.usage.cost.byCurrency[0].amount, 0.25);
});

test('partner totals count deduplicated tasks, not directional relations', () => {
  const fleet = buildFleetOverview([
    rec('1', '2026-11-08T00:00:00Z', { botId: 'b', taskId: 'one', delegatorBotId: 'a' }),
    rec('2', '2026-11-08T00:01:00Z', { botId: 'b', taskId: 'two', delegatorBotId: 'a' }),
    rec('3', '2026-11-08T00:02:00Z', { botId: 'b', taskId: 'three', delegatorBotId: 'a' })
  ], new Set(['a', 'b']));
  const a = fleet.bots.find(bot => bot.botId === 'a');
  const b = fleet.bots.find(bot => bot.botId === 'b');
  assert.equal(a.outgoingRelations, 1);
  assert.equal(a.outgoingTasks, 3);
  assert.deepEqual(a.topOutgoing, [{ botId: 'b', taskCount: 3 }]);
  assert.equal(b.incomingRelations, 1);
  assert.equal(b.incomingTasks, 3);
  assert.deepEqual(b.topIncoming, [{ botId: 'a', taskCount: 3 }]);
});

test('fleet derives hubs, bottlenecks, hotspots, one-way, reciprocal and isolated insights', () => {
  const records = [];
  const delegate = (id, at, from, to, extra = {}) => records.push(rec(id, at, { botId: to, taskId: 't' + id,
    delegatorBotId: from, status: 'done', endedAt: T(at) + 1000, ...extra }));
  delegate('1', '2026-11-08T00:00:00Z', 'a', 'b');
  delegate('2', '2026-11-08T00:01:00Z', 'a', 'b');
  delegate('3', '2026-11-08T00:02:00Z', 'a', 'c', { status: 'failed' });
  delegate('7', '2026-11-08T00:02:30Z', 'a', 'c', { status: 'failed' });
  delegate('4', '2026-11-08T00:03:00Z', 'b', 'a');
  delegate('5', '2026-11-08T00:04:00Z', 'b', 'a');
  delegate('6', '2026-11-08T00:05:00Z', 'b', 'a');
  for (let i = 0; i < 6; i++) records.push(rec('m' + i, '2026-11-08T01:0' + i + ':00Z',
    { botId: 'c', kind: 'model-request', source: 'game-model' }));
  records.push(rec('solo', '2026-11-08T02:00:00Z', { botId: 'd' }));
  const fleet = buildFleetOverview(records, new Set(['a', 'b', 'c', 'd']));
  assert.deepEqual(fleet.insights.hubs.map(item => item.botId), ['a', 'b']);
  assert.deepEqual(fleet.insights.bottlenecks.map(item => item.botId), ['a']);
  assert.deepEqual(fleet.insights.resourceHotspots.map(item => item.botId), ['c']);
  assert.deepEqual(fleet.insights.oneWay.map(item => [item.fromBotId, item.toBotId]), [['a', 'c']]);
  assert.deepEqual(fleet.insights.reciprocal.map(item => [item.fromBotId, item.toBotId]), [['a', 'b']]);
  assert.deepEqual(fleet.insights.isolated.map(item => item.botId), ['d']);
});

test('fleet excludes hidden peers and never exposes private aggregation counters', () => {
  const fleet = buildFleetOverview([
    rec('1', '2026-11-08T00:00:00Z', { botId: 'a', taskId: 'hidden', delegatorBotId: 'deleted' }),
    rec('2', '2026-11-08T00:01:00Z', { botId: 'b', taskId: 'visible', delegatorBotId: 'a' })
  ], new Set(['a', 'b']));
  assert.equal(fleet.matrix.cells.length, 1);
  assert.equal(fleet.matrix.cells[0].toBotId, 'b');
  for (const bot of fleet.bots) for (const key of Object.keys(bot)) assert.equal(key.startsWith('_'), false);
  assert.equal(JSON.stringify(fleet).includes('deleted'), false);
});

test('activity includes fleet only when requested for class scope', () => {
  const request = { range: '7d', timeZone: 'UTC' };
  const withFleet = buildBotActivity(snapshot([rec('1', '2026-11-08T00:00:00Z')]), request, context);
  assert.ok(withFleet.fleet);
  assert.equal(withFleet.fleet.bots[0].botId, 'a');
  const without = buildBotActivity(snapshot([rec('1', '2026-11-08T00:00:00Z')]), request, { ...context, fleet: false });
  assert.equal(without.fleet, undefined);
  const instance = buildBotActivity(snapshot([rec('1', '2026-11-08T00:00:00Z', { spaceId: 'space1',
    workspaceInstanceId: 'instance1', workspaceInstanceRevision: 1 })]),
  { ...request, scope: 'instance', instanceId: 'instance1' }, { ...context, spaceIds: ['space1'] });
  assert.equal(instance.fleet, undefined);
});
