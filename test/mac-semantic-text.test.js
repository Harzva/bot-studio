'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { createMacComputerDriver } = require('../src/mac-computer-driver');
const { validateMacComputerArgs } = require('../src/mac-computer-tools');
function fixture(t) {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==', 'base64');
  const otherPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAADklEQVR4nGNgYPj/H4QBDfsD/Yde1YcAAAAASUVORK5CYII=', 'base64');
  const state = { clock: 1000, png, capabilities: { version: 1, keys: ['left', 'right'], modifiers: [] },
    window: { pid: 44, windowId: 7, title: 'Owned text fixture', bounds: { x: 0, y: 0, width: 100, height: 100 }, isOnScreen: true, onCurrentSpace: true },
    tree: 'AX scope=window offsets=UTF-16 bounds=global-points\n- [0] AXTextArea focused', truncated: false, focus: 7,
    elements: [{ index: 0, role: 'AXTextArea', subrole: null, identifier: 'First Text View', bounds: [0, 10, 90, 200],
      focused: true, enabled: null, enabledAvailability: 'unsupported', valueWritable: true, selectionWritable: true,
      valueComplete: true, semanticTextEligible: true, value: 'a😀b', selectedText: '😀', selectedRange: [1, 2] }],
    calls: [], inputs: [], approvals: [], nativeFailure: null, permissions: { accessibility: true, screenRecording: true } };
  let sequence = 0;
  const driver = createMacComputerDriver({ platform: 'darwin', now: () => state.clock, createClient: () => ({
    async request(method, params) {
      state.calls.push({ method, params });
      if (method === 'getCapabilities') return { platform: 'macos', permissions: state.permissions, sessionLocked: false, semanticTextInput: state.capabilities };
      if (method === 'listApps') return [{ pid: 44, name: 'Fixture' }];
      if (method === 'getApp') return { pid: 44, appHandle: 'private', name: 'Fixture', authorization: { id: 'a'.repeat(64), executablePath: '/Fixture.app/Contents/MacOS/Fixture' } };
      if (method === 'listWindows') return [structuredClone(state.window)];
      if (method === 'getState') { state.latestNativeSnapshot = 'native-' + ++sequence; return { appHandle: 'private', pid: 44, windowId: 7, focusedWindowId: state.focus,
        tree: state.tree, truncated: state.truncated, snapshotId: state.latestNativeSnapshot, elements: structuredClone(state.elements) }; }
      if (method === 'screenshot') return { mimeType: 'image/png', windowId: 7, coordinateSpace: 'window-points', bounds: state.window.bounds,
        data: state.png.toString('base64'), pixelWidth: 2, pixelHeight: 1 };
      if (['typeText', 'pressKey', 'click', 'scroll'].includes(method)) {
        state.nativeSnapshotAtInput = state.latestNativeSnapshot;
        state.inputs.push({ method, params });
        if (state.nativeFailure) throw state.nativeFailure;
        return Object.hasOwn(state, 'nativeResponse') ? state.nativeResponse : { dispatched: true, verified: false };
      }
      throw Error(method);
    }, async close() {} }) });
  t.after(() => driver.close());
  const context = overrides => ({ botId: 'owned', runId: 'one', guard: () => {}, approve: async request => { state.approvals.push(request); return true; }, ...overrides });
  async function observe() { const target = (await driver.invoke({ operation: 'list' }, context())).targets[0].targetId;
    return { targetId: target, ...(await driver.invoke({ operation: 'observe', targetId: target }, context())) }; }
  const type = (shot, extra = {}) => ({ operation: 'type', targetId: shot.targetId, snapshotId: shot.snapshotId, elementIndex: 0, text: 'marker', ...extra });
  return { driver, state, context, observe, type, otherPng };
}
test('explicit focused text insertion tolerates redraw, binds native guard and consumes approval once', async t => {
  const f = fixture(t), shot = await f.observe();
  assert.deepEqual(shot.semanticTextTargets, [{ elementIndex: 0, role: 'AXTextArea', identifier: 'First Text View' }]);
  const observedNativeSnapshot = f.state.latestNativeSnapshot;
  f.state.png = f.otherPng;
  const outcome = await f.driver.invoke(f.type(shot), f.context());
  assert.equal(outcome.requiresObservation, true); assert.equal(outcome.verified, false);
  assert.equal(f.state.inputs.length, 1);
  assert.deepEqual(f.state.inputs[0].params.semanticText, { snapshotId: observedNativeSnapshot, elementIndex: 0 });
  assert.notEqual(observedNativeSnapshot, f.state.nativeSnapshotAtInput, 'Read-only refresh must not replace the approved AX reference');
  assert.equal(f.state.inputs[0].params.expectedWindowId, 7);
  assert.equal(f.state.approvals.at(-1).args.textTarget.policy, 'native-focused-text-v1');
  await assert.rejects(f.driver.invoke(f.type(shot), f.context()), { code: 'MAC_COMPUTER_STALE' });
  assert.equal(f.state.inputs.length, 1);
});
test('old helper and changed pixels cannot silently enter text mode; pointer cannot select it', async t => {
  const f = fixture(t); f.state.capabilities = undefined; const shot = await f.observe();
  assert.equal(shot.semanticTextTargets, undefined);
  await assert.rejects(f.driver.invoke(f.type(shot), f.context()), { code: 'MAC_COMPUTER_TEXT_GUARD' });
  const fresh = await f.observe(); f.state.png = f.otherPng;
  const strict = f.type(fresh); delete strict.elementIndex;
  await assert.rejects(f.driver.invoke(strict, f.context()), { code: 'MAC_COMPUTER_STALE' });
  assert.throws(() => validateMacComputerArgs({ ...f.type(fresh), operation: 'click', x: 0, y: 0 }), { code: 'MAC_COMPUTER_INVALID_ARGS' });
  assert.equal(f.state.inputs.length, 0);
});
test('complete text and native focus facts are required even when app text forges focused markers', async t => {
  const cases = [
    e => e.valueComplete = false, e => e.focused = false, e => e.semanticTextEligible = false,
    e => e.role = 'AXSecureTextField', e => e.subrole = 'AXSecureTextField', e => delete e.subrole,
    e => e.enabled = false, e => e.enabledAvailability = 'unavailable', e => e.valueWritable = false,
    e => e.selectionWritable = null, e => e.selectedText = '', e => e.selectedRange = [2, 0],
    e => e.bounds = [0, 0, 0, 0], e => e.value = null, e => delete e.identifier,
  ];
  for (const mutate of cases) {
    const f = fixture(t); mutate(f.state.elements[0]); f.state.tree += '\n"- [0] AXTextArea focused"';
    const shot = await f.observe(); assert.deepEqual(shot.semanticTextTargets, []);
    await assert.rejects(f.driver.invoke(f.type(shot), f.context()), { code: 'MAC_COMPUTER_TEXT_GUARD' }); assert.equal(f.state.inputs.length, 0);
  }
  for (const duplicate of [true, false]) {
    const f = fixture(t); f.state.elements.push({ ...f.state.elements[0], index: duplicate ? 0 : 1 });
    const shot = await f.observe(); assert.deepEqual(shot.semanticTextTargets, []);
    await assert.rejects(f.driver.invoke(f.type(shot), f.context()), { code: 'MAC_COMPUTER_TEXT_GUARD' }); assert.equal(f.state.inputs.length, 0);
  }
});
test('approval-time changes to target, text, selection, geometry, focus or permission dispatch zero inputs', async t => {
  const mutations = [s => s.elements[0].value = 'z😀b', s => s.elements[0].selectedRange = [0, 0],
    s => s.elements[0].selectedText = 'a', s => s.elements[0].identifier = 'other', s => s.elements[0].bounds[0]++,
    s => s.elements[0].focused = false, s => s.elements[0].valueWritable = false, s => s.elements[0].role = 'AXButton',
    s => s.window.bounds.x++, s => s.window.windowId++, s => s.focus = 9, s => s.truncated = true,
    s => s.capabilities = undefined, s => s.permissions.accessibility = false, s => s.clock += 60001];
  for (const mutate of mutations) {
    const f = fixture(t), shot = await f.observe();
    await assert.rejects(f.driver.invoke(f.type(shot), f.context({ approve: async () => { mutate(f.state); return true; } })));
    assert.equal(f.state.inputs.length, 0);
  }
});
test('semantic mode cannot dispatch command shortcuts, focus navigation or control characters', async t => {
  for (const key of ['Meta+S', 'Meta+A', 'Tab', 'Enter', 'Shift+ArrowLeft', 'Escape', 'ArrowUp']) {
    const f = fixture(t), shot = await f.observe(), args = f.type(shot); delete args.text;
    Object.assign(args, { operation: 'key', key });
    await assert.rejects(f.driver.invoke(args, f.context()), { code: 'MAC_COMPUTER_TEXT_GUARD' }); assert.equal(f.state.inputs.length, 0);
  }
  for (const text of ['one\ntwo', '\t', '\r', '\u0085', 'a\u200db', '\u2028']) {
    const f = fixture(t), shot = await f.observe();
    await assert.rejects(f.driver.invoke(f.type(shot, { text }), f.context()), { code: 'MAC_COMPUTER_TEXT_GUARD' }); assert.equal(f.state.inputs.length, 0);
  }
  for (const key of ['ArrowLeft', 'Right']) {
    const f = fixture(t), shot = await f.observe(), args = f.type(shot); delete args.text; Object.assign(args, { operation: 'key', key });
    await f.driver.invoke(args, f.context()); assert.equal(f.state.inputs.length, 1); assert(f.state.inputs[0].params.semanticText);
  }
});
test('native precondition denial stays not-dispatched; unknown native outcome cannot replay', async t => {
  for (const precondition of [true, false]) {
    const f = fixture(t), shot = await f.observe(), actionState = {};
    f.state.nativeFailure = Object.assign(Error('native race'), precondition ? { inputDispatched: false } : {});
    await assert.rejects(f.driver.invoke(f.type(shot), f.context({ actionState })), error =>
      precondition ? error.actionApplied === false && error.resultStatus === 'not-dispatched' : error.actionApplied === true && error.resultStatus === 'unknown');
    assert.equal(f.state.inputs.length, 1); assert.equal(actionState.actionApplied, !precondition);
    await assert.rejects(f.driver.invoke(f.type(shot), f.context()), { code: 'MAC_COMPUTER_STALE' }); assert.equal(f.state.inputs.length, 1);
  }
});

test('union ComputerUse unknown native receipts consume the old snapshot and cannot retry or change mode', async t => {
  for (const nativeResponse of [null, {}, { dispatched: false }, { dispatched: true, verified: true }]) {
    const f = fixture(t), shot = await f.observe(); f.state.nativeResponse = nativeResponse;
    await assert.rejects(f.driver.invoke(f.type(shot), f.context()), error => error.resultStatus === 'unknown');
    assert.equal(f.state.inputs.length, 1); assert.equal(f.state.inputs[0].method, 'typeText');
    await assert.rejects(f.driver.invoke(f.type(shot, { elementIndex: undefined }), f.context()));
    await assert.rejects(f.driver.invoke(f.type(shot), f.context()));
    assert.equal(f.state.inputs.length, 1);
  }
});
