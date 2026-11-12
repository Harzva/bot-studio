'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { BOT_SERVICE_METHODS } = require('../src/bot-service-contract');
const { createCordisBotServiceHost } = require('../src/cordis-bot-service-host');

test('real Cordis context exposes only guarded facade, drains calls and never claims native runs settled', async () => {
  let finish;
  const raw = Object.fromEntries(BOT_SERVICE_METHODS.map(method => [method, async () => ({ status: 'ok' })]));
  raw.submit = () => new Promise(resolve => { finish = resolve; });
  const host = createCordisBotServiceHost({ facade: raw });
  assert.strictEqual(host.context.botService, host.facade);
  const pending = host.facade.submit({}); await new Promise(resolve => setImmediate(resolve));
  const first = await host.close({ timeoutMs: 2 });
  assert.equal(first.status, 'quarantined'); assert.equal(first.remainingInFlight, 1); assert.equal(first.nativeRunsSettled, false);
  await assert.rejects(host.facade.submit({}), { code: 'HOST_ADMISSION_CLOSED' });
  finish({ status: 'accepted' }); assert.equal((await pending).status, 'accepted');
  const second = await host.close({ timeoutMs: 100 });
  assert.equal(second.status, 'stopped'); assert.equal(second.nativeRunsSettled, false);
});

test('readiness rejects missing or uncertain durable board', () => {
  const raw = Object.fromEntries(BOT_SERVICE_METHODS.map(method => [method, async () => ({ status: 'ok' })]));
  const missing = createCordisBotServiceHost({ facade: raw, board: {} });
  assert.equal(missing.readiness().code, 'TASKBOARD_OWNER_MISSING');
  const board = Object.fromEntries(['accept', 'findAccepted', 'get', 'cancel'].map(method => [method, () => {}]));
  board.acceptanceUncertain = true;
  const uncertain = createCordisBotServiceHost({ facade: raw, board });
  assert.equal(uncertain.readiness().code, 'TASK_ACCEPTANCE_UNCERTAIN');
});
