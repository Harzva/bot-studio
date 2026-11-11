'use strict';

const assert = require('assert');
const { providerViews, harnessViews, agentProjection } = require('../src/bot-health-views');

const profiles = [
  { id: 'good', name: 'Good API', model: 'unused-model', hasKey: true, baseUrl: 'https://secret.example/v1', apiKeyMasked: 'sk-…' },
  { id: 'bad', name: 'Bad API', model: 'bad-default', hasKey: true },
];
const bots = [
  { id: 'bot_a', name: 'Alpha', providerId: 'good', model: 'shared-model' },
  { id: 'bot_b', name: 'Beta', providerId: 'good', model: 'shared-model' },
  { id: 'bot_c', name: 'Gamma', providerId: 'bad', model: 'bad-model' },
];
const describe = (bot) => ({
  providerId: bot.providerId,
  model: bot.model,
  identity: { apiKey: 'secret', baseUrl: 'https://secret.example/v1', model: bot.model, providerId: bot.providerId },
});
const receipts = {
  'bot_a': { identityKey: 'a'.repeat(64), status: 'healthy', overall: 'healthy', score: 100, checkedAt: 1000, expiresAt: 2000 },
  'bot_b': { identityKey: 'a'.repeat(64), status: 'healthy', overall: 'healthy', score: 100, checkedAt: 1000, expiresAt: 2000 },
  'bot_c': { identityKey: 'b'.repeat(64), status: 'unhealthy', overall: 'unhealthy', score: 20, checkedAt: 1000, expiresAt: 2000 },
};
const inspect = (identity) => {
  const bot = bots.find((row) => row.model === identity.model && row.providerId === identity.providerId);
  return bot ? receipts[bot.id] : { identityKey: 'c'.repeat(64), status: 'unchecked' };
};

function check(name, fn) {
  try { fn(); console.log('PASS | ' + name); return true; }
  catch (error) { console.log('FAIL | ' + name + ': ' + error.message); return false; }
}

const results = [];
results.push(check('providerViews lists a configured-but-unused model as unprobed', () => {
  const providers = providerViews({ profiles, bots, describe, inspect });
  const good = providers.find((row) => row.id === 'good');
  const unused = good.models.find((row) => row.model === 'unused-model');
  assert(unused);
  assert.equal(unused.status, 'unprobed');
  assert.equal(unused.identityKey, '');
}));

results.push(check('providerViews merges shared identities and never exposes credentials', () => {
  const providers = providerViews({ profiles, bots, describe, inspect });
  const good = providers.find((row) => row.id === 'good');
  assert.equal(good.usedBy.length, 2);
  const shared = good.models.find((row) => row.model === 'shared-model');
  assert.equal(shared.sharedBots.length, 2);
  assert.equal(shared.identityKey, 'a'.repeat(64));
  assert.equal(good.lamp, 'unknown');
  const serialized = JSON.stringify(providers);
  assert(!serialized.includes('secret'));
  assert(!serialized.includes('baseUrl'));
}));

results.push(check('providerViews marks a failing model provider as bad', () => {
  const providers = providerViews({ profiles, bots, describe, inspect });
  const bad = providers.find((row) => row.id === 'bad');
  assert.equal(bad.lamp, 'bad');
  assert.equal(bad.models.find((row) => row.model === 'bad-model').status, 'unhealthy');
}));

results.push(check('providerViews does not duplicate a model that is both configured and used', () => {
  const providers = providerViews({
    profiles: [{ id: 'good', name: 'Good', model: 'shared-model', hasKey: true }],
    bots, describe, inspect,
  });
  const good = providers[0];
  assert.equal(good.models.length, 1);
  assert.equal(good.models[0].model, 'shared-model');
  assert.equal(good.models[0].status, 'healthy');
  assert.equal(good.models[0].sharedBots.length, 2);
  assert.equal(good.lamp, 'ok');
}));

results.push(check('harnessViews groups members, keeps unprobed native honest, and sorts issues first', () => {
  const rows = [
    { id: 'bot_a', name: 'Alpha', harness: 'dsh', layers: { harness: { status: 'healthy' } }, checks: [{ id: 'wiring', detailCode: 'wiring_ok' }] },
    { id: 'bot_b', name: 'Beta', harness: 'dsh', layers: { harness: { status: 'unhealthy' } }, checks: [{ id: 'wiring', detailCode: 'harness_locked' }] },
    { id: 'bot_c', name: 'Gamma', harness: 'agent:codex', external: true, layers: { harness: { status: 'unverified' } }, checks: [{ id: 'wiring', detailCode: 'native_login_unverified' }] },
  ];
  const harnesses = harnessViews(rows);
  assert.equal(harnesses.length, 2);
  assert.equal(harnesses[0].id, 'dsh');
  assert.equal(harnesses[0].lamp, 'bad');
  assert.equal(harnesses[0].counts.ok, 1);
  assert.equal(harnesses[0].counts.bad, 1);
  assert.equal(harnesses[0].members.length, 2);
  const native = harnesses.find((row) => row.id === 'agent:codex');
  assert.equal(native.kind, 'native');
  assert.equal(native.recon, 'installed');
  assert.equal(native.lamp, 'unknown');
}));

results.push(check('agentProjection exposes health only and omits credentials, token details and personality', () => {
  const rows = [{
    id: 'bot_a', name: 'Alpha', status: 'degraded', overall: 'degraded', stale: false,
    checkedAt: 1000, expiresAt: 2000,
    layers: {
      binding: { status: 'healthy', score: 100 },
      harness: { status: 'healthy', score: 100 },
      model: { status: 'degraded', score: 65 },
    },
    providerId: 'secret-provider', model: 'secret-model', identityKey: 'a'.repeat(64),
    usage: { totalTokens: 123456 }, personality: { mbti: 'INTJ' },
  }];
  const projected = agentProjection({
    rows, now: 1500,
    history: () => ({ summary: { samples24h: 8, availability24h: 0.875, availability72h: 0.9, latencyP95Ms24h: 650 } }),
  });
  assert.equal(projected.length, 1);
  assert.equal(projected[0].dispatchHint, 'caution');
  assert.equal(projected[0].layers.model.latencyBand, 'normal');
  assert.equal(projected[0].layers.model.availability24h, 0.875);
  const serialized = JSON.stringify(projected);
  for (const forbidden of ['secret-provider', 'secret-model', '123456', 'INTJ', 'a'.repeat(64)]) {
    assert(!serialized.includes(forbidden));
  }
}));

results.push(check('agentProjection marks stale and unprobed model as recheck, not healthy', () => {
  const projected = agentProjection({
    rows: [{
      id: 'bot_b', name: 'Beta', status: 'stale', overall: 'healthy', stale: true,
      checkedAt: 1000, expiresAt: 1100,
      layers: { binding: { status: 'healthy' }, harness: { status: 'unverified' }, model: { status: 'healthy' } },
    }],
    now: 2000,
    history: () => ({ summary: {} }),
  });
  assert.equal(projected[0].stale, true);
  assert.equal(projected[0].dispatchHint, 'recheck');
  assert.equal(projected[0].layers.model.latencyBand, 'unknown');
}));

if (results.includes(false)) process.exitCode = 1;
