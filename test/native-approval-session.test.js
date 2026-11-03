'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');

// Exercise the actual host approval boundary without booting Electron or a
// provider. The dialog and audit sink are owned test doubles, not extra UIs.
const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
const begin = source.indexOf('let permissionChain = Promise.resolve();');
const end = source.indexOf('\n/**', begin);
assert(begin >= 0 && end > begin, 'actual permission boundary must be present');
const segment = source.slice(begin, end);
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const tick = () => new Promise(resolve => setImmediate(resolve));
const params = { options: [{ kind: 'allow_once', optionId: 'allow-this-once' }],
  toolCall: { toolCallId: 'call-one', kind: 'read', title: 'Read the selected file', locations: [] } };
const run = { id: 'run-one', botId: 'bot-one', taskId: 'task-one', hostId: 'local' };

function fixture(overrides = {}) {
  const events = [], records = [], dialogs = [], order = [];
  const context = vm.createContext({ crypto, console: { warn() {}, error() {}, log() {} },
    executionHost: { requireCapability() {} }, executionTarget: value => ({ hostId: value.hostId }),
    win: { isDestroyed: () => false }, notifyAttention() {}, uiText: (zh, en) => en,
    currentState: { bots: [{ id: run.botId, name: 'Fixture Bot' }] },
    dialog: { showMessageBox(window, options) {
      dialogs.push(options); order.push('dialog');
      return overrides.dialog ? overrides.dialog(options, dialogs.length) : Promise.resolve({ response: 1 });
    } },
    toolHistory: { record(event) {
      order.push('record');
      if (overrides.recordError) throw new Error('Owned audit failure');
      records.push(structuredClone(event));
    } }
  });
  vm.runInContext(segment + '\nthis.request = requestAgentPermission;', context);
  const observe = event => {
    order.push(event.phase);
    events.push(structuredClone(event));
    if (overrides.observerError) throw new Error('Owned observer failure');
  };
  return { events, records, dialogs, order, context,
    request: (signal, options = params, target = run) => context.request(options, target, signal, observe) };
}

test('actual native dialog reports pending then its durable effective allow-once result', async () => {
  const answer = deferred(), f = fixture({ dialog: () => answer.promise });
  const result = f.request(new AbortController().signal);
  await tick();
  assert.equal(f.dialogs.length, 1);
  assert.deepEqual(f.events.map(event => event.phase), ['pending']);
  assert.equal(f.records.length, 0);
  assert.equal(f.order[0], 'dialog', 'queued work must not claim an open approval');
  answer.resolve({ response: 1 });
  assert.equal(await result, 'allow-this-once');
  assert.deepEqual(f.events.map(event => event.phase), ['pending', 'resolved']);
  assert.equal(f.events[1].approvalId, f.events[0].approvalId);
  assert.equal(f.events[1].decision, 'allowed');
  assert.equal(f.records[0].approvalId, f.events[0].approvalId);
  assert(f.order.indexOf('record') < f.order.indexOf('resolved'), 'effective approval follows the existing durable audit');
});

test('declining the real dialog returns no allow-once option and resolves denied', async () => {
  const f = fixture({ dialog: () => Promise.resolve({ response: 0 }) });
  assert.equal(await f.request(new AbortController().signal), null);
  assert.equal(f.events.at(-1).phase, 'resolved');
  assert.equal(f.events.at(-1).decision, 'denied');
  assert.equal(f.records[0].decision, 'denied');
});

test('failed original audit cannot publish an allowed decision or return permission', async () => {
  const f = fixture({ recordError: true });
  assert.equal(await f.request(new AbortController().signal), null);
  assert.deepEqual(f.events.map(event => event.phase), ['pending', 'resolved']);
  assert.equal(f.events.at(-1).decision, 'error');
  assert.equal(f.events.some(event => event.decision === 'allowed'), false);
});

test('already canceled requests emit no dialog observations and retain the original canceled audit', async () => {
  const controller = new AbortController(); controller.abort();
  const f = fixture();
  assert.equal(await f.request(controller.signal), null);
  assert.equal(f.dialogs.length, 0);
  assert.equal(f.events.some(event => event.phase === 'pending'), false);
  assert.equal(f.events.length, 0);
  assert.equal(f.records.at(-1).decision, 'canceled');
});

test('queued approvals appear only when their own dialog opens; queued cancellation skips UI', async () => {
  const first = deferred(), second = deferred();
  const f = fixture({ dialog: (_options, count) => count === 1 ? first.promise : second.promise });
  const secondController = new AbortController();
  const a = f.request(new AbortController().signal);
  const b = f.request(secondController.signal, params, { ...run, id: 'run-two' });
  await tick();
  assert.equal(f.dialogs.length, 1);
  assert.deepEqual(f.events.map(event => event.phase), ['pending']);
  secondController.abort();
  first.resolve({ response: 1 });
  assert.equal(await a, 'allow-this-once');
  assert.equal(await b, null);
  assert.equal(f.dialogs.length, 1);
  assert.equal(f.events.filter(event => event.phase === 'pending').length, 1);
  assert.equal(f.events.length, 2, 'unopened queued request has no dialog observations');
  assert.equal(f.records.at(-1).decision, 'canceled');
  assert.notEqual(f.events[0].approvalId, f.records.at(-1).approvalId);
});

test('observer exceptions leave original allow-once decision and audit unchanged', async () => {
  const f = fixture({ observerError: true });
  assert.equal(await f.request(new AbortController().signal), 'allow-this-once');
  assert.equal(f.records.length, 1);
  assert.equal(f.records[0].decision, 'allowed');
  assert.deepEqual(f.events.map(event => event.phase), ['pending', 'resolved']);
});

test('dialog rejection or cancellation clears pending with its effective outcome', async () => {
  for (const canceled of [false, true]) {
    const answer = deferred(), controller = new AbortController();
    const f = fixture({ dialog: () => answer.promise });
    const result = f.request(controller.signal);
    await tick();
    assert.equal(f.events[0].phase, 'pending');
    if (canceled) controller.abort();
    answer.reject(Object.assign(new Error('Owned dialog closed'), { code: 'FIXTURE_DIALOG_CLOSED' }));
    assert.equal(await result, null);
    assert.equal(f.events.at(-1).phase, 'resolved');
    assert.equal(f.events.at(-1).decision, canceled ? 'canceled' : 'error');
  }
});

test('missing approval channel never fabricates a pending dialog', async () => {
  const f = fixture();
  f.context.win = null;
  assert.equal(await f.request(new AbortController().signal), null);
  assert.equal(f.dialogs.length, 0);
  assert.equal(f.events.some(event => event.phase === 'pending'), false);
  assert.equal(f.events.length, 0);
  assert.equal(f.records.at(-1).decision, 'denied');
  assert.equal(f.records.at(-1).code, 'NO_APPROVAL_CHANNEL');
});
