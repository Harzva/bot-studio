'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { CUA_DRIVER_ID, CUA_DRIVER_VERSION, normalizeCuaAction, runCuaAction, normalizeCuaEvidence } = require('../src/node-cua-task');

const ACTION = { application: 'Calendar', window: 'Main', button: 'Add Event', expectedText: 'New Event Created' };
const OPTIONS = { botId: 'bot-a', runId: 'run-a', hostId: 'host-a', guard: async () => true, signal: undefined, turnSignal: undefined, approve: async () => true };
const el = (elementToken, role, label, value = '') => ({ elementToken, role, label, value });

function observation(targetId, snapshot, observationId, elements, extra = {}) {
  return { targetId, observationId, officialSnapshotId: snapshot, axElements: elements, ...extra };
}

// Scripted fake of the existing host.invoke seam. It records every invocation
// and replays the queued replies, so tests can prove the exact call sequence.
function fakeHost(replies) {
  const calls = [];
  return {
    calls,
    invoke: async (args, options) => {
      calls.push({ args: { ...args }, options });
      const next = replies[calls.length - 1];
      if (!next) throw Object.assign(new Error('Unexpected extra host invocation'), { code: 'TEST_SCRIPT_EXHAUSTED' });
      if (next.throw) throw next.throw;
      return typeof next.reply === 'function' ? next.reply(args) : next.reply;
    }
  };
}

function successScript(overrides = {}) {
  const targetId = 'a'.repeat(32);
  const initial = observation(targetId, 's0000aaaa', 'b'.repeat(32), [
    el('s0000aaaa:1', 'AXButton', 'Add Event'),
    el('s0000aaaa:2', 'AXStaticText', 'Title')
  ]);
  const verify = observation(targetId, 's0000bbbb', 'c'.repeat(32), [
    el('s0000bbbb:1', 'AXButton', 'Add Event'),
    el('s0000bbbb:2', 'AXStaticText', 'New Event Created')
  ], { reconciledPreviousUnknown: true });
  return {
    targetId,
    replies: [
      { reply: { targets: [{ targetId, application: ACTION.application, window: ACTION.window }] } },
      { reply: initial },
      { reply: { targetId, requiresObservation: true, resultStatus: 'unknown', actionApplied: true } },
      { reply: verify },
      ...(overrides.extraReplies || [])
    ],
    initial, verify
  };
}

test('exports the fixed driver identity', () => {
  assert.equal(CUA_DRIVER_ID, 'official-cua');
  assert.equal(CUA_DRIVER_VERSION, '0.38.0');
});

test('normalizeCuaAction accepts and freezes a bounded exact action', () => {
  const a = normalizeCuaAction({ ...ACTION, button: '  Add Event  ' });
  assert.deepEqual({ ...a }, ACTION);
  assert.ok(Object.isFrozen(a));
  assert.throws(() => normalizeCuaAction({ ...ACTION, extra: 'x' }), { code: 'CUA_ACTION_INVALID' });
  assert.throws(() => normalizeCuaAction({ application: ACTION.application, window: ACTION.window, button: ACTION.button }), { code: 'CUA_ACTION_INVALID' });
  assert.throws(() => normalizeCuaAction({ ...ACTION, expectedText: '' }), { code: 'CUA_ACTION_INVALID' });
  assert.throws(() => normalizeCuaAction({ ...ACTION, expectedText: 'a\nb' }), { code: 'CUA_ACTION_INVALID' });
  assert.throws(() => normalizeCuaAction({ ...ACTION, window: 'x'.repeat(121) }), { code: 'CUA_ACTION_INVALID' });
  assert.throws(() => normalizeCuaAction({ ...ACTION, application: 5 }), { code: 'CUA_ACTION_INVALID' });
});

test('normalizeCuaEvidence validates the frozen evidence shape', () => {
  const evidence = normalizeCuaEvidence({ version: 1, driver: 'official-cua', driverVersion: '0.38.0', application: 'Calendar', window: 'Main', button: 'Add Event', observedText: 'New Event Created', actionSnapshotId: 's0000aaaa', verificationSnapshotId: 's0000bbbb' }, ACTION);
  assert.deepEqual({ ...evidence }, { version: 1, driver: 'official-cua', driverVersion: '0.38.0', application: 'Calendar', window: 'Main', button: 'Add Event', observedText: 'New Event Created', actionSnapshotId: 's0000aaaa', verificationSnapshotId: 's0000bbbb' });
  assert.ok(Object.isFrozen(evidence));
  assert.throws(() => normalizeCuaEvidence({ version: 1, driver: 'official-cua', driverVersion: '0.38.0', application: 'Calendar', window: 'Main', button: 'Add Event', observedText: 'New Event Created', actionSnapshotId: 's0000aaaa', verificationSnapshotId: 's0000aaaa' }), { code: 'CUA_EVIDENCE_INVALID' });
  assert.throws(() => normalizeCuaEvidence({ version: 1, driver: 'official-cua', driverVersion: '0.38.0', application: 'Calendar', window: 'Main', button: 'Add Event', observedText: 'New Event Created', actionSnapshotId: 'bad', verificationSnapshotId: 's0000bbbb' }), { code: 'CUA_EVIDENCE_INVALID' });
  assert.throws(() => normalizeCuaEvidence({ version: 1, driver: 'official-cua', driverVersion: '0.38.0', application: 'Other', window: 'Main', button: 'Add Event', observedText: 'New Event Created', actionSnapshotId: 's0000aaaa', verificationSnapshotId: 's0000bbbb' }, ACTION), { code: 'CUA_EVIDENCE_MISMATCH' });
  assert.throws(() => normalizeCuaEvidence({ version: 2, driver: 'official-cua', driverVersion: '0.38.0', application: 'Calendar', window: 'Main', button: 'Add Event', observedText: 'New Event Created', actionSnapshotId: 's0000aaaa', verificationSnapshotId: 's0000bbbb' }), { code: 'CUA_EVIDENCE_INVALID' });
});

test('runCuaAction performs one approved click and returns exact frozen evidence', async () => {
  const script = successScript();
  const host = fakeHost(script.replies);
  const order = [];
  const evidence = await runCuaAction({ host, action: ACTION, options: OPTIONS, assertTarget: a => { order.push(['assert', a.application]); } });
  order.push(['list', host.calls[0].args.operation]);
  assert.deepEqual(order, [['assert', 'Calendar'], ['list', 'list']]);
  assert.equal(host.calls.length, 4);
  assert.deepEqual(host.calls[0].args, { operation: 'list', query: 'Calendar' });
  assert.deepEqual(host.calls[1].args, { operation: 'observe', targetId: script.targetId });
  assert.deepEqual(host.calls[2].args, { operation: 'click', targetId: script.targetId, observationId: 'b'.repeat(32), elementToken: 's0000aaaa:1' });
  assert.deepEqual(host.calls[3].args, { operation: 'observe', targetId: script.targetId });
  for (const call of host.calls) assert.equal(call.options, OPTIONS);
  assert.deepEqual({ ...evidence }, { version: 1, driver: 'official-cua', driverVersion: '0.38.0', application: 'Calendar', window: 'Main', button: 'Add Event', observedText: 'New Event Created', actionSnapshotId: 's0000aaaa', verificationSnapshotId: 's0000bbbb' });
  assert.ok(Object.isFrozen(evidence));
  assert.equal(Object.keys(evidence).length, 9);
});

test('runCuaAction rejects a duplicate named AXButton without clicking', async () => {
  const script = successScript();
  script.replies[1] = { reply: observation(script.targetId, 's0000aaaa', 'b'.repeat(32), [
    el('s0000aaaa:1', 'AXButton', 'Add Event'), el('s0000aaaa:2', 'AXButton', 'Add Event')
  ]) };
  const host = fakeHost(script.replies);
  await assert.rejects(() => runCuaAction({ host, action: ACTION, options: OPTIONS, assertTarget: () => {} }), { code: 'CUA_BUTTON_DUPLICATE' });
  assert.equal(host.calls.filter(c => c.args.operation === 'click').length, 0);
});

test('runCuaAction rejects a missing named AXButton and a pre-existing expected text', async () => {
  const missing = successScript();
  missing.replies[1] = { reply: observation(missing.targetId, 's0000aaaa', 'b'.repeat(32), [el('s0000aaaa:1', 'AXButton', 'Other')]) };
  await assert.rejects(() => runCuaAction({ host: fakeHost(missing.replies), action: ACTION, options: OPTIONS, assertTarget: () => {} }), { code: 'CUA_BUTTON_MISSING' });
  const present = successScript();
  present.replies[1] = { reply: observation(present.targetId, 's0000aaaa', 'b'.repeat(32), [
    el('s0000aaaa:1', 'AXButton', 'Add Event'), el('s0000aaaa:2', 'AXStaticText', 'New Event Created')
  ]) };
  await assert.rejects(() => runCuaAction({ host: fakeHost(present.replies), action: ACTION, options: OPTIONS, assertTarget: () => {} }), { code: 'CUA_EXPECTED_PRESENT' });
});

test('runCuaAction requires exactly one exact application and window match', async () => {
  const none = fakeHost([{ reply: { targets: [{ targetId: 'a'.repeat(32), application: 'Calendar', window: 'Other' }] } }]);
  await assert.rejects(() => runCuaAction({ host: none, action: ACTION, options: OPTIONS, assertTarget: () => {} }), { code: 'CUA_TARGET_MISSING' });
  const many = fakeHost([{ reply: { targets: [
    { targetId: 'a'.repeat(32), application: 'Calendar', window: 'Main' },
    { targetId: 'd'.repeat(32), application: 'Calendar', window: 'Main' }
  ] } }]);
  await assert.rejects(() => runCuaAction({ host: many, action: ACTION, options: OPTIONS, assertTarget: () => {} }), { code: 'CUA_TARGET_AMBIGUOUS' });
});

test('runCuaAction rejects missing, different, reused or unreconciled verification observations', async () => {
  const cases = [
    ['missing expected text', (s, v) => observation(v.targetId, 's0000bbbb', 'c'.repeat(32), [el('s0000bbbb:1', 'AXButton', 'New Event Created')], { reconciledPreviousUnknown: true }), 'CUA_VERIFY_FAILED'],
    ['reused snapshot', (s, v) => observation(v.targetId, 's0000aaaa', 'c'.repeat(32), [el('s0000aaaa:2', 'AXStaticText', 'New Event Created')], { reconciledPreviousUnknown: true }), 'CUA_SNAPSHOT_REUSED'],
    ['reused observation', (s, v) => observation(v.targetId, 's0000bbbb', 'b'.repeat(32), [el('s0000bbbb:2', 'AXStaticText', 'New Event Created')], { reconciledPreviousUnknown: true }), 'CUA_OBSERVATION_REUSED'],
    ['unreconciled prior click', (s, v) => observation(v.targetId, 's0000bbbb', 'c'.repeat(32), [el('s0000bbbb:2', 'AXStaticText', 'New Event Created')]), 'CUA_UNRECONCILED'],
    ['target mismatch', (s, v) => observation('e'.repeat(32), 's0000bbbb', 'c'.repeat(32), [el('s0000bbbb:2', 'AXStaticText', 'New Event Created')], { reconciledPreviousUnknown: true }), 'CUA_TARGET_MISMATCH'],
    ['invalid snapshot id', (s, v) => observation(v.targetId, 'nope', 'c'.repeat(32), [el('nope:2', 'AXStaticText', 'New Event Created')], { reconciledPreviousUnknown: true }), 'CUA_OBSERVATION_INVALID']
  ];
  for (const [name, mutate, code] of cases) {
    const script = successScript();
    script.replies[3] = { reply: mutate(script, script.verify) };
    const host = fakeHost(script.replies);
    await assert.rejects(() => runCuaAction({ host, action: ACTION, options: OPTIONS, assertTarget: () => {} }), { code });
    assert.equal(host.calls.filter(c => c.args.operation === 'click').length, 1, `${name} must not replay the click`);
  }
});

test('runCuaAction marks a dispatched upstream click failure as unknown with the real code', async () => {
  const script = successScript();
  script.replies[2] = { reply: { targetId: script.targetId, ok: false, code: 'CUA_DRIVER_ERROR', error: 'refused', actionApplied: true, requiresObservation: true, resultStatus: 'upstream-error' } };
  await assert.rejects(() => runCuaAction({ host: fakeHost(script.replies), action: ACTION, options: OPTIONS, assertTarget: () => {} }),
    error => error.code === 'CUA_DRIVER_ERROR' && error.completionStatus === 'unknown' && /refused/.test(error.message));
});

test('runCuaAction marks a thrown dispatched click as unknown and a proven non-dispatch keeps its code', async () => {
  const dispatched = successScript();
  dispatched.replies[2] = { throw: Object.assign(new Error('transport lost'), { code: 'CUA_TRANSPORT', actionApplied: true }) };
  await assert.rejects(() => runCuaAction({ host: fakeHost(dispatched.replies), action: ACTION, options: OPTIONS, assertTarget: () => {} }),
    error => error.code === 'CUA_TRANSPORT' && error.completionStatus === 'unknown');
  const denied = successScript();
  denied.replies[2] = { throw: Object.assign(new Error('Cua action denied'), { code: 'DENIED' }) };
  await assert.rejects(() => runCuaAction({ host: fakeHost(denied.replies), action: ACTION, options: OPTIONS, assertTarget: () => {} }),
    error => error.code === 'DENIED' && error.completionStatus === undefined);
});

test('runCuaAction validates its own seam before touching the host', async () => {
  const host = fakeHost([]);
  await assert.rejects(() => runCuaAction({ host, action: { ...ACTION, extra: 1 }, options: OPTIONS, assertTarget: () => {} }), { code: 'CUA_ACTION_INVALID' });
  await assert.rejects(() => runCuaAction({ host, action: ACTION, options: { ...OPTIONS, guard: undefined }, assertTarget: () => {} }), { code: 'CUA_SCOPE' });
  await assert.rejects(() => runCuaAction({ host, action: ACTION, options: OPTIONS, assertTarget: null }), { code: 'CUA_ASSERT_TARGET_REQUIRED' });
  await assert.rejects(() => runCuaAction({ host: {}, action: ACTION, options: OPTIONS, assertTarget: () => {} }), { code: 'CUA_HOST_REQUIRED' });
  assert.equal(host.calls.length, 0);
  await assert.rejects(() => runCuaAction({ host, action: ACTION, options: OPTIONS, assertTarget: () => { throw Object.assign(new Error('not allowed'), { code: 'CUA_TARGET_DENIED' }); } }), { code: 'CUA_TARGET_DENIED' });
  assert.equal(host.calls.length, 0);
});
