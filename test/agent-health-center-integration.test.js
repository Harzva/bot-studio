'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { agentProjection } = require('../src/bot-health-views');

function row(agentHealth) {
  return {
    id: 'bot-shared',
    name: 'Shared Agent Bot',
    status: 'unverified',
    layers: {
      bot: { status: 'healthy', score: 100 },
      harness: { status: 'healthy', score: 100 },
      model: { status: 'unverified', score: null },
    },
    agentHealth,
  };
}

test('harness projection carries Agent resource health as a separate dispatch view', () => {
  const projected = agentProjection({ rows: [row({ identityKey: 'a'.repeat(64), status: 'degraded', score: 55, bottleneck: 'home_size', checkedAt: 10 })] });
  assert.deepEqual(projected[0].agentHealth, {
    identityKey: 'a'.repeat(64), status: 'degraded', score: 55,
    bottleneck: 'home_size', checkedAt: 10, dispatchHint: 'constrained',
  });
  assert.equal(projected[0].layers.harness.status, 'healthy');
});

test('unverified Agent resource health remains recheck while Harness stays independent', () => {
  const projected = agentProjection({ rows: [row({ status: 'unverified' })] });
  assert.equal(projected[0].agentHealth.dispatchHint, 'recheck');
  assert.equal(projected[0].layers.harness.status, 'healthy');
});
