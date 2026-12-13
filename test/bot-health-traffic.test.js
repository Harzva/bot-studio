'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const crypto = require('node:crypto');
const { BotActivityHost } = require('../src/bot-activity-host');
const { BotActivityLedger } = require('../src/bot-activity-ledger');
const { openBotHealthHistory } = require('../src/bot-health-history');
const { createHealthTrafficObserver } = require('../src/bot-health-traffic');
const { identityOf } = require('../src/bot-health-center');

const hex = value => crypto.createHash('sha256').update(value).digest('hex');
const SECRET = 'sk-SECRET-VALUE-123';
const PROMPT = 'PRIVATE PROMPT TEXT';
const RESULT = 'PRIVATE RESULT TEXT';
const ERROR_TEXT = 'PRIVATE ERROR MESSAGE';

function fixture(t, { ledgerWrap } = {}) {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'bot-health-traffic-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let clock = Date.now() - 60_000;
  const ledger = new BotActivityLedger({ dir, now: () => clock });
  // Mutable configuration: tests change it to prove the capture is frozen at begin time.
  const config = { model: 'model-a', baseUrl: 'https://api.example.test/v1', apiKey: SECRET, native: false };
  const bot = { id: 'bot-1', name: 'PRIVATE NAME', persona: PROMPT };
  const describe = () => (config.native ? { identity: null } : { identity: { providerId: 'p', baseUrl: config.baseUrl, model: config.model, apiKey: config.apiKey } });
  const captureOwner = () => ({ layerIdentityKeys: { harness: hex('harness-wiring'), binding: 'not-hex' }, bindingRevision: 3 });
  const historyNow = () => clock + 1_000;
  const history = openBotHealthHistory(dir, { now: historyNow });
  const observer = createHealthTrafficObserver({ describe, captureOwner, history, now: () => clock });
  const hostLedger = ledgerWrap ? ledgerWrap(ledger) : ledger;
  const host = new BotActivityHost({ ledger: hostLedger, hostId: 'desktop', now: () => clock, observer });
  return { dir, ledger, history, host, config, bot, tick: (ms = 1) => { clock += ms; return clock; }, get clock() { return clock; } };
}

function input(f, extra = {}) {
  return { bot: f.bot, source: 'chat', runId: 'run_1', kind: 'invocation', startedAt: f.clock, ...extra };
}

function traffic(f, botId = 'bot-1') {
  return f.history.stream(botId, 'harness', { source: 'traffic' }).concat(f.history.stream(botId, 'model', { source: 'traffic' }));
}

function apiError(status) {
  return Object.assign(Error(ERROR_TEXT), { code: 'API_ERROR', status });
}

test('capture is synchronous: later configuration changes cannot relabel the run', async t => {
  const f = fixture(t);
  const oldKey = identityOf({ providerId: 'p', baseUrl: f.config.baseUrl, model: 'model-a', apiKey: SECRET });
  const pending = f.host.begin(input(f, { kind: 'model-request' }));
  f.config.model = 'model-b'; f.config.apiKey = 'other-secret';
  const id = await pending;
  assert.ok(id);
  f.tick(40);
  await f.host.finish(id, input(f, { kind: 'model-request' }), { status: 'done' }, null);
  const model = f.history.stream('bot-1', 'model', { source: 'traffic' });
  assert.equal(model.length, 1);
  assert.equal(model[0].modelIdentityKey, oldKey);
});

test('native bot records harness traffic only and never a model success', async t => {
  const f = fixture(t);
  f.config.native = true;
  await f.host.run(input(f, { kind: 'model-request' }), async () => ({ status: 'done' }));
  assert.equal(f.history.stream('bot-1', 'harness', { source: 'traffic' }).length, 1);
  assert.equal(f.history.stream('bot-1', 'model', { source: 'traffic' }).length, 0);
  assert.equal(f.history.stream('bot-1', 'binding', { source: 'traffic' }).length, 0);
});

test('generic tool failure is an unknown harness observation and never a model failure', async t => {
  const f = fixture(t);
  const error = Object.assign(Error(ERROR_TEXT), { code: 'TOOL_FAILED' });
  await assert.rejects(f.host.run(input(f), async () => { f.tick(); throw error; }), e => e === error);
  const harness = f.history.stream('bot-1', 'harness', { source: 'traffic' });
  assert.equal(harness.length, 1);
  assert.equal(harness[0].status, 'unknown');
  assert.equal(harness[0].errorClass, 'execution_failed');
  assert.equal(harness[0].latencyMs, null);
  assert.equal(harness[0].triggerReason, 'business-execution');
  assert.equal(f.history.stream('bot-1', 'model', { source: 'traffic' }).length, 0);
  // A generic invocation with a model-tool error stays out of model statistics too.
  await assert.rejects(f.host.run(input(f, { runId: 'run_2' }), async () => { throw apiError(429); }));
  assert.equal(f.history.stream('bot-1', 'model', { source: 'traffic' }).length, 0);
});

test('explicit model request maps HTTP 429 exactly and measures latency only for done requests', async t => {
  const f = fixture(t);
  const start = f.clock;
  await assert.rejects(f.host.run(input(f, { kind: 'model-request', runId: 'run_429', startedAt: start }), async () => { f.tick(5); throw apiError(429); }));
  const model = f.history.stream('bot-1', 'model', { source: 'traffic' });
  assert.equal(model.length, 1);
  assert.equal(model[0].status, 'down');
  assert.equal(model[0].errorClass, 'http_429');
  assert.equal(model[0].httpStatus, 429);
  assert.equal(model[0].latencyMs, null);
  await f.host.run(input(f, { kind: 'model-request', runId: 'run_ok', startedAt: f.clock }), async () => { f.tick(37); return { status: 'done' }; });
  const ok = f.history.stream('bot-1', 'model', { source: 'traffic' }).at(-1);
  assert.equal(ok.status, 'ok');
  assert.equal(ok.latencyMs, 37);
});

test('canceled and interrupted results are unknown and never fast-forward into success', async t => {
  const f = fixture(t);
  const controller = new AbortController();
  await f.host.run(input(f, { kind: 'model-request', runId: 'run_c', signal: controller.signal }), async () => { controller.abort(); return { status: 'done' }; });
  await f.host.run(input(f, { kind: 'model-request', runId: 'run_i' }), async () => ({ status: 'interrupted' }));
  const harness = f.history.stream('bot-1', 'harness', { source: 'traffic' });
  const model = f.history.stream('bot-1', 'model', { source: 'traffic' });
  assert.deepEqual(harness.map(e => e.status), ['unknown', 'unknown']);
  assert.deepEqual(model.map(e => e.status), ['unknown', 'unknown']);
  assert.ok(model.every(e => e.errorClass === null && e.latencyMs === null));
});

test('persisted traffic excludes secrets, prompts, result text and error messages', async t => {
  const f = fixture(t);
  await f.host.run(input(f, { kind: 'model-request', runId: 'run_s' }), async () => ({ text: RESULT, usage: { input_tokens: 1 } }));
  await assert.rejects(f.host.run(input(f, { kind: 'model-request', runId: 'run_e' }), async () => { throw apiError(500); }));
  const raw = fs.readFileSync(path.join(f.dir, 'bot-health-history.json'), 'utf8');
  for (const secret of [SECRET, PROMPT, RESULT, ERROR_TEXT, 'PRIVATE NAME', 'https://api.example.test']) assert.ok(!raw.includes(secret), secret);
  assert.ok(raw.includes(hex('harness-wiring')));
});

test('duplicate finish records once and reloaded history keeps the observation dedupe', async t => {
  const f = fixture(t);
  const id = await f.host.begin(input(f, { kind: 'model-request', runId: 'run_d' }));
  f.tick(9);
  assert.equal(await f.host.finish(id, input(f, { kind: 'model-request', runId: 'run_d' }), { status: 'done' }), true);
  // The ledger finish is idempotent for the same terminal patch; history must still see one settlement.
  await f.host.finish(id, input(f, { kind: 'model-request', runId: 'run_d' }), { status: 'done' });
  const reloaded = openBotHealthHistory(f.dir, { now: () => f.clock + 1_000 });
  assert.equal(reloaded.stream('bot-1', 'harness', { source: 'traffic' }).length, 1);
  assert.equal(reloaded.stream('bot-1', 'model', { source: 'traffic' }).length, 1);
  // A direct duplicate record with the same observationId is still refused after reload.
  const again = reloaded.record({ botId: 'bot-1', layer: 'harness', status: 'ok', source: 'traffic', observationId: id + ':harness',
    modelIdentityKey: hex('harness-wiring'), triggerReason: 'business-execution', phase: 'execution', at: f.clock });
  assert.equal(again.recorded, false);
  assert.equal(reloaded.stream('bot-1', 'harness', { source: 'traffic' }).length, 1);
});

test('observer failure cannot fail, replay or alter business execution', async t => {
  const f = fixture(t);
  const badObserver = createHealthTrafficObserver({
    describe: () => { throw Error('describe boom'); },
    captureOwner: () => ({ layerIdentityKeys: { harness: hex('x') } }),
    history: { record() { throw Error('disk'); } }, now: () => f.clock,
  });
  let executions = 0;
  const host = new BotActivityHost({ ledger: f.ledger, hostId: 'desktop', now: () => f.clock, observer: badObserver });
  assert.equal(await host.run(input(f, { kind: 'model-request', runId: 'run_bad' }), async () => { executions++; return 'ok-result'; }), 'ok-result');
  const settleThrows = { capture: () => ({ botId: 'bot-1', layerIdentityKeys: { harness: hex('x') }, runId: 'r', startedAt: 1, modelIdentityKey: '' }),
    settled() { throw Error('settled boom'); } };
  const host2 = new BotActivityHost({ ledger: f.ledger, hostId: 'desktop', now: () => f.clock, observer: settleThrows });
  const error = Error('business failure');
  await assert.rejects(host2.run(input(f, { runId: 'run_bad2' }), async () => { executions++; throw error; }), e => e === error);
  assert.equal(executions, 2);
  assert.equal(f.ledger.snapshot().records.length, 2);
});

test('ledger finish failure clears the capture and records no synthetic completion', async t => {
  let fail = true, settledCalls = 0;
  const f = fixture(t, { ledgerWrap: ledger => ({ begin: m => ledger.begin(m),
    finish: (id, patch) => { if (fail) { fail = false; throw Error('disk full'); } return ledger.finish(id, patch); } }) });
  const spy = f.host.observer;
  f.host.observer = { capture: spy.capture, settled: (...args) => { settledCalls++; return spy.settled(...args); } };
  const id = await f.host.begin(input(f, { kind: 'model-request', runId: 'run_fail' }));
  assert.equal(await f.host.finish(id, input(f, { kind: 'model-request', runId: 'run_fail' }), { status: 'done' }), false);
  // The first terminal attempt consumed the capture; a retry cannot settle it.
  assert.equal(await f.host.finish(id, input(f, { kind: 'model-request', runId: 'run_fail' }), { status: 'done' }), true);
  assert.equal(settledCalls, 0);
  assert.equal(f.history.stream('bot-1', 'harness', { source: 'traffic' }).length, 0);
  assert.equal(f.history.stream('bot-1', 'model', { source: 'traffic' }).length, 0);
});

test('no observer keeps the existing host behaviour', async t => {
  const f = fixture(t);
  const plain = new BotActivityHost({ ledger: f.ledger, hostId: 'desktop', now: () => f.clock });
  assert.equal(await plain.run(input(f, { runId: 'plain' }), async () => 5), 5);
  assert.equal(plain.captures.size, 0);
  assert.equal(f.history.stream('bot-1', 'harness', { source: 'traffic' }).length, 0);
});

test('observer requires describe, captureOwner and history', () => {
  assert.throws(() => createHealthTrafficObserver({ describe: () => ({}), captureOwner: () => ({}) }), TypeError);
});
