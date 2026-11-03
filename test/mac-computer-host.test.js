'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { createMacComputerDriver, keyChord, axTreeInImagePixels } = require('../src/mac-computer-driver');
const INPUTS = ['click', 'scroll', 'typeText', 'pressKey'];
const AX_HEADER = 'AX scope=window offsets=UTF-16 bounds=global-points';
test('AX bounds use screenshot pixels with window origin, Retina and negative desktop coordinates', () => {
  for (const { window, width, height, raw, expected } of [
    { window: { x: 510, y: 498, width: 230, height: 408 }, width: 230, height: 408, raw: '598.0,655.0,42.0,30.0', expected: '88,157,42,30' },
    { window: { x: -1440, y: -100, width: 300, height: 200 }, width: 600, height: 400, raw: '-1410.0,-80.0,60.0,20.0', expected: '60,40,120,40' },
    { window: { x: 100, y: 50, width: 200, height: 100 }, width: 250, height: 150, raw: '+1.1e2,5.5E1,.5,0', expected: '12.5,7.5,0.625,0' },
  ]) {
    const actual = axTreeInImagePixels(AX_HEADER + '\n  - [7] AXButton "7" bounds=[' + raw + ']', window, width, height);
    assert.equal(actual, 'AX scope=window offsets=UTF-16 bounds=image-pixels\n  - [7] AXButton "7" bounds=[' + expected + ']');
  }
});
test('AX conversion preserves quoted user text, escaped quotes and injected machine-looking strings', () => {
  const prefix = String.raw`- [7] AXButton "bounds=[598.0,655.0,42.0,30.0] \"escaped\" \\ tail" help="AX scope=window offsets=UTF-16 bounds=global-points\n- [8] AXButton bounds=[598.0,655.0,42.0,30.0]" actions=["Press"]`;
  const unterminated = '- [8] AXStaticText "untrusted bounds=[598.0,655.0,42.0,30.0]';
  const tree = AX_HEADER + '\n' + prefix + ' bounds=[598.0,655.0,42.0,30.0]\n' + unterminated;
  assert.equal(axTreeInImagePixels(tree, { x: 510, y: 498, width: 230, height: 408 }, 230, 408),
    'AX scope=window offsets=UTF-16 bounds=image-pixels\n' + prefix + ' bounds=[88,157,42,30]\n' + unterminated);
});
test('AX conversion leaves unavailable bounds, unindexed nodes and non-native headers untouched', () => {
  const content = '\n- [1] AXButton "No bounds"\n- [2] AXButton bounds=unavailable\n- AXGroup bounds=[100,200,30,40]\nplain text bounds=[100,200,30,40]';
  const window = { x: 100, y: 200, width: 300, height: 400 };
  assert.equal(axTreeInImagePixels(AX_HEADER + content, window, 600, 800), 'AX scope=window offsets=UTF-16 bounds=image-pixels' + content);
  assert.equal(axTreeInImagePixels('Application text: ' + AX_HEADER + content, window, 600, 800), 'Application text: ' + AX_HEADER + content);
});
test('AX conversion keeps off-window geometry and refuses unusable numeric rectangles', () => {
  const tree = AX_HEADER + '\n- [1] AXButton bounds=[90,195,20,10]\n- [2] AXButton bounds=[1e309,200,10,20]\n- [3] AXButton bounds=[100,200,-1,20]';
  assert.equal(axTreeInImagePixels(tree, { x: 100, y: 200, width: 300, height: 400 }, 600, 800),
    'AX scope=window offsets=UTF-16 bounds=image-pixels\n- [1] AXButton bounds=[-20,-10,40,20]\n- [2] AXButton bounds=unavailable\n- [3] AXButton bounds=unavailable');
});
function fixture() {
  // Protocol fixture image: a genuine 2x1 PNG. Coordinate scale is intentionally 2.
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==', 'base64');
  const state = { window: { windowId: 7, pid: 44, title: 'Owned fixture', bounds: { x: 20, y: 40, width: 1, height: 0.5 }, isOnScreen: true, onCurrentSpace: true },
    originalPng: png, tree: 'button Fixture', focusedWindowId: 7, background: false, activationCalls: [], permissions: { accessibility: true, screenRecording: true }, locked: false, inputs: [], calls: [], clients: [], now: 1000, failInput: null, inputHook: null };
  let next = 0;
  const driver = createMacComputerDriver({ platform: 'darwin', now: () => state.now, createClient: () => {
    const appHandle = 'app-' + ++next;
    const client = { closed: false, async request(method, params, options) {
      state.calls.push({ method, params, client });
      if (options.signal?.aborted) throw Object.assign(new Error('cancelled'), { code: 'ABORTED' });
      if (method === 'getCapabilities') return { platform: 'macos', permissions: state.permissions, sessionLocked: state.locked };
      if (method === 'listApps') return [{ pid: 44, name: 'Fixture', bundleId: 'app.fixture' }];
      if (method === 'getApp') return { pid: 44, appHandle, name: 'Fixture', bundleId: 'app.fixture', authorization: { id: 'a'.repeat(64), executablePath: '/fixture.app/Contents/MacOS/fixture' } };
      if (params.appHandle !== appHandle) throw Object.assign(new Error('stale app'), { code: 'STALE_APP' });
      if (method === 'listWindows') return state.window ? [structuredClone(state.window)] : [];
      if (method === 'getState') return { appHandle, pid: 44, windowId: 7, focusedWindowId: state.focusedWindowId, snapshotId: 'native-' + state.calls.length, tree: state.tree, truncated: false };
      if (method === 'screenshot') { state.screenshotHook?.(); return { mimeType: 'image/png', windowId: 7, coordinateSpace: 'window-points', data: (state.png || png).toString('base64'), pixelWidth: 2, pixelHeight: 1, bounds: structuredClone(state.window.bounds) }; }
      if (method === 'activate') {
        state.activationCalls.push(params); state.background = false;
        return { dispatched: true, verified: false, foreground: { targetPid: 44, targetWindowId: 7, activationRequested: true, raiseRequested: true,
          after: { frontPid: 44, systemFocusedPid: 44, frontWindowPid: 44, frontWindowId: 7,
            focusedWindowId: state.wrongForeground ? 8 : 7, targetWindowId: 7, targetWindowPid: 44,
            targetWindowIsOnScreen: true, targetWindowOnCurrentSpace: true, ...state.foregroundAfter } } };
      }
      if (INPUTS.includes(method)) {
        if (['typeText', 'pressKey'].includes(method) && state.background) throw Object.assign(new Error('exact foreground window required'), { code: 'FOREGROUND_REQUIRED', inputDispatched: false, actionApplied: false });
        state.inputs.push({ method, params });
        if (state.inputHook) return state.inputHook(method, params, options);
        if (state.failInput) throw state.failInput;
        return { dispatched: true, verified: false };
      }
      throw new Error('Unexpected method ' + method);
    }, async close() { client.closed = true; } };
    state.clients.push(client); return client;
  } });
  const context = (overrides = {}) => ({ botId: 'bot-one', runId: 'run-one', guard: () => {}, approve: async () => true, ...overrides });
  async function list(options = context()) { return (await driver.invoke({ operation: 'list' }, options)).targets[0].targetId; }
  async function observe(targetId, options = context()) { return driver.invoke({ operation: 'observe', targetId }, options); }
  return { driver, state, context, list, observe };
}
test('cached status neither starts nor probes native; public targets conceal native authority', async t => {
  const f = fixture(); t.after(() => f.driver.close());
  assert.equal((await f.driver.invoke({ operation: 'status' }, f.context())).permissions.accessibility, null);
  assert.equal(f.state.clients.length, 0);
  const targets = await f.driver.invoke({ operation: 'list' }, f.context());
  assert.deepEqual(Object.keys(targets.targets[0]).sort(), ['application', 'targetId', 'window']);
  assert.equal(f.driver.status().permissions.accessibility, true);
  await assert.rejects(f.driver.invoke({ operation: 'list', botId: 'other' }, f.context()), { code: 'MAC_COMPUTER_INVALID_ARGS' });
});
test('list query filters names and titles without accepting PID scope', async t => {
  const f = fixture(); t.after(() => f.driver.close());
  assert.equal((await f.driver.invoke({ operation: 'list', query: 'ＦＩＸＴＵＲＥ' }, f.context())).total, 1);
  const empty = await f.driver.invoke({ operation: 'list', query: '44' }, f.context());
  assert.equal(empty.total, 0); assert.equal(empty.targets.length, 0);
});
test('observation denial performs no AX read, capture or input', async t => {
  const f = fixture(); t.after(() => f.driver.close()); const id = await f.list();
  await assert.rejects(f.observe(id, f.context({ approve: async () => false })), { code: 'DENIED' });
  assert.equal(f.state.calls.some(c => ['getState', 'screenshot', ...INPUTS].includes(c.method)), false);
});
test('activation requires approval, clears old snapshots and targets one exact native window', async t => {
  const f = fixture(); t.after(() => f.driver.close()); const targetId = await f.list(), before = await f.observe(targetId); let approval;
  const activated = await f.driver.invoke({ operation: 'activate', targetId }, f.context({ approve: async r => { approval = r; return true; } }));
  assert.equal(approval.args.operation.operation, 'activate'); assert.match(approval.desc, /前台/);
  assert.equal(activated.verified, false); assert.equal(activated.requiresObservation, true); assert.equal(activated.foregroundObserved, true);
  assert.equal(f.state.activationCalls.length, 1); assert.equal(f.state.activationCalls[0].windowId, 7);
  await assert.rejects(f.driver.invoke({ operation: 'key', targetId, snapshotId: before.snapshotId, key: 'Enter' }, f.context()), { code: 'MAC_COMPUTER_STALE' });
  assert.equal(f.state.inputs.length, 0);
  const after = await f.observe(targetId); await f.driver.invoke({ operation: 'key', targetId, snapshotId: after.snapshotId, key: 'Enter' }, f.context());
  assert.equal(f.state.inputs.length, 1);
});
test('activation denial performs no foreground operation and does not acquire a lease', async t => {
  const f = fixture(); t.after(() => f.driver.close()); const targetId = await f.list();
  await assert.rejects(f.driver.invoke({ operation: 'activate', targetId }, f.context({ approve: async () => false })), { code: 'DENIED' });
  assert.equal(f.state.activationCalls.length, 0);
  const other = f.context({ botId: 'bot-two', runId: 'run-two' }), otherTarget = await f.list(other);
  await f.driver.invoke({ operation: 'activate', targetId: otherTarget }, other);
  assert.equal(f.state.activationCalls.length, 1);
});
test('mismatched foreground receipt remains unknown and never retries activation or sends keyboard input', async t => {
  const f = fixture(); t.after(() => f.driver.close()); const targetId = await f.list(); f.state.wrongForeground = true;
  await assert.rejects(f.driver.invoke({ operation: 'activate', targetId }, f.context()), e => e.code === 'FOREGROUND_REQUIRED' && e.actionApplied && e.resultStatus === 'unknown');
  assert.equal(f.state.activationCalls.length, 1); assert.equal(f.state.inputs.length, 0);
});
test('foreign non-key overlay ordering does not override exact system keyboard focus', async t => {
  const f = fixture(); t.after(() => f.driver.close()); const targetId = await f.list();
  f.state.foregroundAfter = { frontWindowPid: 99, frontWindowId: 999 };
  const result = await f.driver.invoke({ operation: 'activate', targetId }, f.context());
  assert.equal(result.foregroundObserved, true); assert.equal(result.requiresObservation, true);
  assert.equal(f.state.activationCalls.length, 1); assert.equal(f.state.inputs.length, 0);
});
test('activation rejects same-PID wrong window, other system recipient and unknown target evidence', async t => {
  const invalid = [{ focusedWindowId: 8 }, { targetWindowId: 8 }, { systemFocusedPid: 99 }, { frontPid: 99 }, { targetWindowPid: 99 },
    { systemFocusedPid: null }, { focusedWindowId: null }, { targetWindowId: undefined }, { targetWindowPid: null },
    { targetWindowIsOnScreen: null }, { targetWindowIsOnScreen: false }, { targetWindowOnCurrentSpace: null }, { targetWindowOnCurrentSpace: false }];
  for (const foregroundAfter of invalid) {
    const f = fixture(); t.after(() => f.driver.close()); const targetId = await f.list(); f.state.foregroundAfter = foregroundAfter;
    await assert.rejects(f.driver.invoke({ operation: 'activate', targetId }, f.context()), { code: 'FOREGROUND_REQUIRED' });
    assert.equal(f.state.activationCalls.length, 1); assert.equal(f.state.inputs.length, 0);
  }
});
test('background keyboard refusal sends no input and never implicitly activates the app', async t => {
  const f = fixture(); t.after(() => f.driver.close()); const targetId = await f.list(); f.state.background = true;
  const shot = await f.observe(targetId), actionState = { actionApplied: false };
  await assert.rejects(f.driver.invoke({ operation: 'key', targetId, snapshotId: shot.snapshotId, key: 'Meta+A' }, f.context({ actionState })), e => e.code === 'FOREGROUND_REQUIRED' && e.actionApplied === false);
  assert.equal(actionState.actionApplied, false); assert.equal(f.state.inputs.length, 0); assert.equal(f.state.activationCalls.length, 0);
});
test('observation does not publish a snapshot when AX state changes during capture', async t => {
  const f = fixture(); t.after(() => f.driver.close()); const id = await f.list();
  f.state.screenshotHook = () => { f.state.tree = 'layout changed during screenshot'; };
  await assert.rejects(f.observe(id), { code: 'MAC_COMPUTER_STALE' }); assert.equal(f.state.inputs.length, 0);
});
test('observed tree pixels map back to the same native point without mutating the raw AX state', async t => {
  const f = fixture(); t.after(() => f.driver.close());
  const raw = AX_HEADER + '\n- [1] AXButton "Fixture" bounds=[20.25,40.25,0.5,0.25]';
  f.state.tree = raw;
  const targetId = await f.list(), observed = await f.observe(targetId);
  assert.equal(observed.coordinateSpace, 'image-pixels');
  assert.equal(observed.tree, 'AX scope=window offsets=UTF-16 bounds=image-pixels\n- [1] AXButton "Fixture" bounds=[0.5,0.5,1,0.5]');
  assert.equal(f.state.tree, raw);
  await f.driver.invoke({ operation: 'click', targetId, snapshotId: observed.snapshotId, x: 1, y: 0.75 }, f.context());
  assert.equal(f.state.inputs[0].params.x, 0.5); assert.equal(f.state.inputs[0].params.y, 0.375);
});
test('snapshot invalidation still compares raw AX bounds even when displayed pixel rounding matches', async t => {
  const f = fixture(); t.after(() => f.driver.close());
  f.state.tree = AX_HEADER + '\n- [1] AXButton bounds=[20.25,40.25,0.5,0.25]';
  const targetId = await f.list(), observed = await f.observe(targetId);
  f.state.tree = f.state.tree.replace('20.25', '20.25001');
  assert.equal(axTreeInImagePixels(f.state.tree, f.state.window.bounds, 2, 1), observed.tree);
  await assert.rejects(f.driver.invoke({ operation: 'click', targetId, snapshotId: observed.snapshotId, x: 1, y: 0.75 }, f.context()), { code: 'MAC_COMPUTER_STALE' });
  assert.equal(f.state.inputs.length, 0);
});
test('single-use snapshots map image pixels to window points and never claim application verification', async t => {
  const f = fixture(); t.after(() => f.driver.close()); const targetId = await f.list(), shot = await f.observe(targetId);
  const action = { operation: 'click', targetId, snapshotId: shot.snapshotId, x: 1, y: 0.5 };
  const result = await f.driver.invoke(action, f.context());
  assert.equal(result.actionApplied, true); assert.equal(result.verified, false); assert.equal(result.requiresObservation, true);
  assert.equal(f.state.inputs.length, 1); assert.equal(f.state.inputs[0].params.x, 0.5); assert.equal(f.state.inputs[0].params.y, 0.25);
  await assert.rejects(f.driver.invoke(action, f.context()), { code: 'MAC_COMPUTER_STALE' });
  assert.equal(f.state.inputs.length, 1);
});
test('keyboard and line scroll route one action with exact window expectations', async t => {
  const f = fixture(); t.after(() => f.driver.close()); const targetId = await f.list();
  for (const extra of [{ operation: 'type', text: '你好 Mac' }, { operation: 'key', key: 'Meta+Shift+A' }, { operation: 'scroll', direction: 'down', x: 1, y: 0.5 }]) {
    const shot = await f.observe(targetId); await f.driver.invoke({ targetId, snapshotId: shot.snapshotId, ...extra }, f.context());
  }
  assert.deepEqual(f.state.inputs.map(x => x.method), ['typeText', 'pressKey', 'scroll']);
  assert.equal(f.state.inputs[0].params.expectedWindowId, 7); assert.equal(f.state.inputs[1].params.expectedWindowId, 7);
  assert.deepEqual(f.state.inputs[1].params.modifiers, ['command', 'shift']);
  assert.equal(f.state.inputs[2].params.deltaLinesY, -3); assert.equal(f.state.inputs[2].params.deltaLinesX, 0);
  assert.throws(() => keyChord('Meta+command+A'), { code: 'INVALID_PARAMS' });
});
test('DOM arrow key aliases reach native input as supported names with modifiers intact', async t => {
  const f = fixture(); t.after(() => f.driver.close()); const targetId = await f.list();
  for (const [alias, expected] of [['ArrowDown', 'down'], ['ARROWUP', 'up'], ['ArrowLeft', 'left'], ['ArrowRight', 'right']]) {
    const shot = await f.observe(targetId);
    await f.driver.invoke({ operation: 'key', targetId, snapshotId: shot.snapshotId, key: 'Alt+' + alias }, f.context());
    const call = f.state.inputs.at(-1);
    assert.equal(call.method, 'pressKey');
    assert.equal(call.params.key, expected);
    assert.deepEqual(call.params.modifiers, ['option']);
    assert.equal(call.params.expectedWindowId, 7);
  }
  assert.deepEqual(keyChord('Meta+Shift+A'), { key: 'A', modifiers: ['command', 'shift'] });
  assert.equal(keyChord('PageDown').key, 'PageDown');
  assert.equal(keyChord('NotAKey').key, 'NotAKey');
});
test('targets cannot cross turns and physical lease remains exclusive until cleanup', async t => {
  const f = fixture(); t.after(() => f.driver.close()); const targetId = await f.list(); await f.observe(targetId);
  const other = f.context({ botId: 'bot-two', runId: 'run-two' });
  await assert.rejects(f.observe(targetId, other), { code: 'MAC_COMPUTER_TARGET' });
  const second = await f.list(other);
  await assert.rejects(f.observe(second, other), { code: 'MAC_COMPUTER_BUSY' });
  await f.driver.closeTurn({ botId: 'bot-one', runId: 'run-one' });
  assert.equal(f.state.clients[0].closed, true); await f.observe(second, other);
});
test('geometry, window content, unknown focus, revoked permissions and expired approval fail before input', async t => {
  for (const [change, code] of [
    [f => { f.state.window.bounds.x++; }, 'MAC_COMPUTER_STALE'],
    [f => { f.state.tree = 'changed'; }, 'MAC_COMPUTER_STALE'],
    [f => { f.state.focusedWindowId = null; }, 'MAC_COMPUTER_STALE'],
    [f => { f.state.permissions = { accessibility: false, screenRecording: true }; }, 'MAC_COMPUTER_PERMISSION'],
    [f => { f.state.now += 60001; }, 'MAC_COMPUTER_STALE'],
    [f => { f.state.window = null; }, 'MAC_COMPUTER_WINDOW']
  ]) {
    const f = fixture(); t.after(() => f.driver.close()); const targetId = await f.list(), shot = await f.observe(targetId);
    await assert.rejects(f.driver.invoke({ operation: 'type', targetId, snapshotId: shot.snapshotId, text: 'test' }, f.context({ approve: async () => { change(f); return true; } })), { code });
    assert.equal(f.state.inputs.length, 0);
  }
  const f = fixture(); t.after(() => f.driver.close()); const targetId = await f.list(); f.state.focusedWindowId = 8;
  const shot = await f.observe(targetId);
  await assert.rejects(f.driver.invoke({ operation: 'key', targetId, snapshotId: shot.snapshotId, key: 'Enter' }, f.context()), { code: 'MAC_COMPUTER_FOCUS' });
  assert.equal(f.state.inputs.length, 0);
});
test('guard revocation after approval prevents dispatch', async t => {
  const f = fixture(); t.after(() => f.driver.close()); const targetId = await f.list(), shot = await f.observe(targetId); let allowed = true;
  await assert.rejects(f.driver.invoke({ operation: 'click', targetId, snapshotId: shot.snapshotId, x: 1, y: 0.5 }, f.context({ guard: () => { if (!allowed) throw new Error('revoked'); }, approve: async () => { allowed = false; return true; } })), /revoked/);
  assert.equal(f.state.inputs.length, 0);
});
test('native uncertain input is never replayed and preserves actionApplied', async t => {
  const f = fixture(); t.after(() => f.driver.close()); const targetId = await f.list(), shot = await f.observe(targetId);
  f.state.failInput = Object.assign(new Error('native failure after partial input'), { code: 'WINDOW_CHANGED' });
  await assert.rejects(f.driver.invoke({ operation: 'type', targetId, snapshotId: shot.snapshotId, text: 'text' }, f.context()), e => e.code === 'WINDOW_CHANGED' && e.actionApplied && e.resultStatus === 'unknown');
  assert.equal(f.state.inputs.length, 1);
});
test('native proof of no input is kept distinct from uncertain partial dispatch', async t => {
  const f = fixture(); t.after(() => f.driver.close()); const targetId = await f.list(), shot = await f.observe(targetId), actionState = { actionApplied: false };
  f.state.failInput = Object.assign(new Error('focus mismatch before input'), { code: 'WINDOW_CHANGED', inputDispatched: false, actionApplied: false });
  await assert.rejects(f.driver.invoke({ operation: 'type', targetId, snapshotId: shot.snapshotId, text: 'text' }, f.context({ actionState })), e => e.actionApplied === false && e.resultStatus === 'not-dispatched');
  assert.equal(actionState.actionApplied, false);
});
test('turn cancellation waits for native input cleanup before releasing the Mac', async t => {
  const f = fixture(); t.after(() => f.driver.close()); const turn = new AbortController(), options = f.context({ turnSignal: turn.signal });
  const targetId = await f.list(options), shot = await f.observe(targetId, options); let enter, finish;
  const entered = new Promise(r => { enter = r; });
  f.state.inputHook = async (_method, _params, { signal }) => { enter(); await new Promise(r => { finish = r; }); assert.equal(signal.aborted, true); throw Object.assign(new Error('cancelled after cleanup'), { code: 'ABORTED' }); };
  const action = f.driver.invoke({ operation: 'key', targetId, snapshotId: shot.snapshotId, key: 'Enter' }, options); action.catch(() => {});
  await entered; turn.abort(); const closing = f.driver.closeTurn(options);
  assert.equal(f.driver.status().busy, true); assert.equal(f.state.clients[0].closed, false);
  finish(); await closing; await assert.rejects(action); assert.equal(f.state.clients[0].closed, true); assert.equal(f.driver.status().busy, false);
});
test('finished operation child signal does not close the parent turn session', async t => {
  const f = fixture(); t.after(() => f.driver.close()); const turn = new AbortController(), child = new AbortController();
  const targetId = await f.list(f.context({ signal: child.signal, turnSignal: turn.signal })); child.abort();
  await f.observe(targetId, f.context({ turnSignal: turn.signal }));
  assert.equal(f.state.clients.length, 1); assert.equal(f.state.clients[0].closed, false);
  await f.driver.invoke({ operation: 'release' }, f.context()); assert.equal(f.state.clients[0].closed, true);
});

test('canvas pixel change with unchanged AX invalidates and consumes the old observation', async t => {
  const f = fixture(); t.after(() => f.driver.close()); const id = await f.list(), shot = await f.observe(id);
  f.state.png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAADklEQVR4nGNgYPj/H4QBDfsD/Yde1YcAAAAASUVORK5CYII=', 'base64'); // Valid 2x1 blue image, unchanged AX.
  const args = { operation: 'click', targetId: id, snapshotId: shot.snapshotId, x: 1, y: 0.5 };
  await assert.rejects(f.driver.invoke(args, f.context()), { code: 'MAC_COMPUTER_STALE' });
  f.state.png = undefined;
  await assert.rejects(f.driver.invoke(args, f.context()), { code: 'MAC_COMPUTER_STALE' });
  assert.equal(f.state.inputs.length, 0);
});
