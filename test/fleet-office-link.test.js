'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { project, projectHealth } = require('../renderer/openbot-fleet-office-link');

function bot(id, extra = {}) {
  return {
    botId: id, invocations: 0, modelRequests: 0, outgoingTasks: 0, incomingTasks: 0,
    outgoingRelations: 0, incomingRelations: 0, uniquePartnerCount: 0,
    knownUsageRuns: 0, missingUsageRuns: 0, topOutgoing: [], topIncoming: [], ...extra
  };
}

function cell(fromBotId, toBotId, taskCount, extra = {}) {
  return { fromBotId, toBotId, taskCount, completed: taskCount, failed: 0, canceled: 0,
    interrupted: 0, unknownResults: 0, completionConfirmed: 0, completionUnmet: 0, completionUnknown: 0, ...extra };
}

function fleet(bots, cells = [], insights = {}) {
  return { bots, matrix: { botIds: bots.map(item => item.botId), cells },
    insights: { hubs: [], bottlenecks: [], resourceHotspots: [], oneWay: [], reciprocal: [], isolated: [], ...insights } };
}

test('projects ranks, partners, issues and usage coverage without private counters', () => {
  const brain = bot('brain', { invocations: 9, outgoingTasks: 5, outgoingRelations: 2,
    uniquePartnerCount: 2, knownUsageRuns: 8, missingUsageRuns: 2, usage: { secret: 'SECRET' },
    topOutgoing: [{ botId: 'research', taskCount: 3 }, { botId: 'review', taskCount: 2 }],
    topIncoming: [{ botId: 'review', taskCount: 1 }], privateNote: 'SECRET' });
  const research = bot('research', { invocations: 4, incomingTasks: 3, partnerCount: 1,
    uniquePartnerCount: 1, knownUsageRuns: 0, missingUsageRuns: 4, topIncoming: [{ botId: 'brain', taskCount: 3 }] });
  const review = bot('review', { invocations: 2, incomingTasks: 2, outgoingTasks: 2, uniquePartnerCount: 1 });
  const value = project(fleet([brain, research, review], [
    cell('brain', 'research', 3, { failed: 1, unknownResults: 1 }),
    cell('brain', 'review', 2),
    cell('review', 'brain', 2)
  ], {
    hubs: [{ botId: 'brain', outgoingTasks: 5, uniquePartners: 2 }],
    bottlenecks: [{ botId: 'brain', outgoingTasks: 5, failed: 1, unknown: 1 }],
    reciprocal: [{ fromBotId: 'brain', toBotId: 'review', outgoing: 2, incoming: 2 }]
  }));
  assert.equal(value.bots[0].rank, 1);
  assert.equal(value.bots[1].rank, 2);
  assert.equal(value.bots[0].topOutgoing.botId, 'research');
  assert.equal(value.bots[0].outgoingIssues, 2);
  assert.equal(value.bots[0].issueRate, 0.4);
  assert.equal(value.bots[0].usageCoverage, 80);
  assert.equal(value.bots[1].usageCoverage, 0);
  assert.equal(value.signals.hub.outgoingTasks, 5);
  assert.equal(value.signals.bottleneck.issues, 2);
  assert.equal(value.signals.reciprocal.outgoing, 2);
  assert.equal(value.summary.reciprocalPairs, 1);
  assert.equal(value.summary.oneWayLinks, 1);
  assert.equal(JSON.stringify(value).includes('SECRET'), false);
});

test('keeps missing usage coverage unknown instead of zero', () => {
  const value = project(fleet([bot('a', { invocations: 2, knownUsageRuns: 0, missingUsageRuns: 2 })]));
  assert.equal(value.bots[0].usageCoverage, 0);
  const unknown = project(fleet([bot('a', { invocations: 2, knownUsageRuns: 0, missingUsageRuns: 0 })]));
  assert.equal(unknown.bots[0].usageCoverage, null);
  assert.equal(unknown.summary.usageCoverage, null);
});

test('counts one-way links and isolates only visible active Bots', () => {
  const value = project(fleet([
    bot('a', { invocations: 3, outgoingTasks: 2, uniquePartnerCount: 1 }),
    bot('b', { invocations: 2, incomingTasks: 2, uniquePartnerCount: 1 }),
    bot('c', { invocations: 4, uniquePartnerCount: 0 }),
    bot('d', { uniquePartnerCount: 0 })
  ], [cell('a', 'b', 2), cell('c', 'hidden', 5)], {
    isolated: [{ botId: 'c', invocations: 4 }]
  }));
  assert.equal(value.summary.oneWayLinks, 1);
  assert.equal(value.summary.isolatedCount, 1);
  assert.deepEqual(value.signals.isolated, { botId: 'c', invocations: 4 });
  assert.equal(value.bots.find(item => item.botId === 'd').hasActivity, false);
  assert.equal(JSON.stringify(value).includes('hidden'), false);
});

test('filters to the visible office and re-ranks only visible active Bots', () => {
  const value = project(fleet([
    bot('a', { invocations: 9, outgoingTasks: 2, uniquePartnerCount: 1 }),
    bot('b', { invocations: 6, incomingTasks: 2, uniquePartnerCount: 1 }),
    bot('c', { invocations: 3, uniquePartnerCount: 0 })
  ], [cell('a', 'b', 2)], {
    hubs: [{ botId: 'a', outgoingTasks: 2, uniquePartners: 1 }],
    isolated: [{ botId: 'c', invocations: 3 }]
  }), new Set(['c', 'b']));
  assert.deepEqual(value.bots.map(item => [item.botId, item.rank]), [['b', 1], ['c', 2]]);
  assert.equal(value.summary.botCount, 2);
  assert.equal(value.summary.totalInvocations, 9);
  assert.equal(value.signals.hub, null);
  assert.deepEqual(value.signals.isolated, { botId: 'c', invocations: 3 });
  assert.equal(value.summary.isolatedCount, 1);
});

test('tolerates duplicate, malformed and unsafe rows', () => {
  const value = project({
    bots: [bot('a', { invocations: 3 }), bot('a', { invocations: 99 }), null,
      bot('b', { invocations: -4, modelRequests: NaN }), bot('x'.repeat(201), { invocations: 1 })],
    matrix: { cells: [null, { fromBotId: 'a', toBotId: '', taskCount: 4 }, cell('a', 'b', 2)] },
    insights: { hubs: [{ botId: 'missing', outgoingTasks: 8 }] }
  });
  assert.deepEqual(value.bots.map(item => item.botId), ['a', 'b']);
  assert.equal(value.bots[0].invocations, 3);
  assert.equal(value.bots[1].invocations, 0);
  assert.equal(value.signals.hub, null);
  assert.equal(project(null), null);
  assert.equal(project({ bots: null }), null);
});

test('projects three-layer health without copying replies, reasons or identity keys', () => {
  const snapshot = {
    ok: true,
    at: Date.parse('2026-11-08T12:00:00Z'),
    warning: 'one receipt could not be saved',
    rows: [
      { id: 'a', name: 'A', status: 'healthy', overall: 'healthy', checkedAt: 1000, expiresAt: 2000,
        identityKey: 'secret-key', sample: 'private reply', checks: [{ reason: 'private reason' }],
        layers: {
          bot: { status: 'healthy', score: 100, detailCode: 'binding_ok' },
          harness: { status: 'degraded', score: 80, detailCode: 'executor_outcome_unknown' },
          model: { status: 'unhealthy', score: 20, detailCode: 'api_error' }
        } },
      { id: 'b', name: 'B', status: 'stale', overall: 'healthy', checkedAt: 900, stale: true,
        sharedWith: 3, layers: { bot: { status: 'healthy', score: 100 }, harness: { status: 'healthy', score: 100 }, model: { status: 'healthy', score: 100 } } },
      { id: 'hidden', status: 'unhealthy', overall: 'unhealthy', layers: {} }
    ]
  };
  const value = projectHealth(snapshot, new Set(['a', 'b']));
  assert.equal(value.summary.total, 2);
  assert.equal(value.summary.healthy, 2);
  assert.equal(value.summary.unhealthy, 0);
  assert.equal(value.summary.degraded, 0);
  assert.equal(value.summary.needsAttention, 1);
  assert.equal(value.summary.stale, 1);
  assert.equal(value.summary.checked, 2);
  assert.equal(value.summary.layers.harness.degraded, 1);
  assert.equal(value.summary.layers.model.unhealthy, 1);
  assert.equal(value.byBot.get('a').layers.harness.detailCode, 'executor_outcome_unknown');
  assert.equal(value.byBot.get('b').sharedWith, 3);
  assert.deepEqual(value.issues.map(row => row.botId), ['a']);
  assert.equal(JSON.stringify(value).includes('private reply'), false);
  assert.equal(JSON.stringify(value).includes('private reason'), false);
  assert.equal(JSON.stringify(value).includes('secret-key'), false);
  assert.equal(projectHealth(null), null);
  assert.equal(projectHealth({ rows: null }), null);
});

test('keeps malformed health scores unknown and does not promote them to zero', () => {
  const value = projectHealth({ rows: [
    { id: 'a', status: 'unverified', overall: 'unverified', layers: {
      bot: { status: 'healthy', score: 100 }, harness: { status: 'unverified', score: null }, model: { status: 'unhealthy', score: 120 }
    } }
  ] });
  assert.equal(value.byBot.get('a').layers.harness.score, null);
  assert.equal(value.byBot.get('a').layers.model.score, null);
  assert.equal(value.summary.layers.harness.unverified, 1);
  assert.equal(value.summary.layers.model.unhealthy, 1);
});
