'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const test = require('node:test');
const root = path.resolve(__dirname, '..');
const main = fs.readFileSync(root + '/main.js', 'utf8');
const botSuggestions = require(root + '/src/bot-suggestions');
const { layerIdentityKey } = require(root + '/src/bot-health-views');
const { validBotId } = require(root + '/src/persistence');
function part(start, end) {
  const a = main.indexOf(start), b = main.indexOf(end, a + start.length);
  assert(a >= 0 && b > a); return main.slice(a, b);
}
test('persisted acknowledgement reads back and unrelated health cannot resolve scheduler action', async () => {
  const now = Date.now(), key = 'a'.repeat(64), bot = { id: 'audit_bot', providerId: 'fixture', executorBinding: { revision: 4 } };
  const row = { id: bot.id, name: 'Audit', identityKey: key, bindingRevision: '4',
    layerIdentityKeys: { binding: 'b'.repeat(64), harness: 'c'.repeat(64) },
    checkedAt: now - 60000, restUntil: now + 60000,
    layers: { bot: { status: 'healthy' }, harness: { status: 'healthy' }, model: { status: 'unhealthy' } },
    checks: [{ id: 'hello', status: 'fail', httpStatus: 429, detailCode: 'api_error' }], execution: { status: 'idle' } };
  const incidents = [1, 2].map(i => ({ modelIdentityKey: key, startedAt: now - i * 3600000, errorClass: 'http_429' }));
  const calls = { writes: 0, check: 0, resolution: 0, ownerConfigAction: 0 };
  const c = { Date, Number, String, Object, Map, crypto, path, layerIdentityKey, validBotId, botSuggestions,
    profileWriteBlocked: false, executionClosing: false, currentState: { bots: [bot] },
    botSuggestionCooldowns: new Map(), botSuggestionActions: new Map(),
    app: { getPath: () => '/fixture-only-no-files' }, buildBotHealthRows: async () => [row],
    botHealthDescribe: () => ({ identity: {} }),
    botHealthCenter: { inspect: () => c.modelReceipt, check: () => { calls.check++; throw Error('forbidden'); } },
    botHealthHistory: { incidents: (_id, layer) => layer === 'model' ? incidents : [], summary: () => ({ identityKey: key, identityScope: 'selected_identity' }) },
    executorService: { inspect: () => ({ state: { status: 'idle' } }), resolveUnknown: () => { calls.resolution++; throw Error('forbidden'); } },
    writeJson: () => { calls.writes++; }, handlers: {}, handle: (name, fn) => { c.handlers[name] = fn; },
  };
  vm.runInNewContext(part('function evaluateBotHealthSuggestions(', 'const executionTarget =') +
    part("  handle('bot-health:suggestions',", '  // Auto-probe scheduler.'), c);
  const finding = c.evaluateBotHealthSuggestions(row, [row]).suggestions.find(x => x.intentId === 'retry_backoff_tuning');
  assert(finding); assert.equal(finding.handler.owner, 'bot-health-scheduler');
  const query = { botId: bot.id, intentId: finding.intentId, revision: finding.revision, identityKey: key,
    actionId: 'independent-ack', kind: 'acknowledge' };
  assert.equal((await c.actOnBotHealthSuggestion(query)).state, 'acknowledged');
  const saved = c.botSuggestionActions.get(finding.cooldownKey); assert.equal(saved.state, 'acknowledged');
  const reloaded = await c.handlers['bot-health:suggestions']({}, { botId: bot.id });
  const returned = reloaded.bots[0].suggestions.find(x => x.revision === finding.revision);
  assert.equal(returned.state, 'acknowledged');
  console.log(JSON.stringify({ case: 'main_ack_state_saved_but_read_model_returns_pending', verdict: 'REGRESSION_PASS',
    savedState: saved.state, queriedState: returned.state, persistenceWrites: calls.writes }));

  // No owner handling/configuration action occurs. A later automatic probe is
  // healthy, but the repeated-429 history and scheduler policy are unchanged.
  row.checkedAt = now; row.restUntil = 0; row.layers.model.status = 'healthy';
  row.checks = [{ id: 'hello', status: 'pass' }, { id: 'tools', status: 'pass' }];
  c.modelReceipt = { identityKey: key, status: 'healthy', checkedAt: now };
  const stillPresent = c.evaluateBotHealthSuggestions(row, [row]).suggestions.find(x => x.intentId === finding.intentId);
  assert(stillPresent); assert.notEqual(stillPresent.revision, finding.revision);
  const result = await c.actOnBotHealthSuggestion({ ...query, actionId: 'independent-verify', kind: 'verify' });
  assert.equal(result.state, 'pending_verify'); assert.equal(result.ownerReceipt, undefined);
  assert.equal(calls.check, 0); assert.equal(calls.resolution, 0);
  console.log(JSON.stringify({ case: 'main_verify_resolves_scheduler_advice_with_unrelated_health_receipt', verdict: 'REGRESSION_PASS',
    originalOwner: finding.handler.owner, returnedReceiptOwner: result.ownerReceipt?.owner,
    onlyPriorAction: saved.kind, originalOwnerActions: calls.ownerConfigAction,
    currentFindingStillPresent: Boolean(stillPresent), state: result.state,
    verificationModelRequests: calls.check, unknownResolutions: calls.resolution }));
});
