'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { createCuaComputerHost } = require('../src/cua-computer-host');
const { createMacComputerLease } = require('../src/mac-computer-lease');
const { validateCuaComputerArgs, createCuaComputerTool } = require('../src/cua-computer-tools');
const result = d => ({ text: '', images: [], isError: false, structuredJson: JSON.stringify(d), rawJson: '{}' });
function fixture(options = {}) {
  const calls = [], lease = options.lease || createMacComputerLease(); let exits = 0;
  const host = createCuaComputerHost({ leaseArbiter: lease, now: options.now || Date.now, resolveBot: async id => ({ id }), createClient: () => ({
    start: async () => ({ generation: 'g1', pid: 42 }),
    callTool: async (name, args) => { calls.push({ name, args }); if (options.failAction && name === 'click') throw Error('transport timeout'); if (options.call) return options.call(name, args); if (name === 'list_windows') return result({ windows: [{ pid: 5, window_id: 9, app_name: 'Fixture', title: 'Test', bounds: { x: 0, y: 0, width: 100, height: 100 } }] }); if (name === 'get_window_state') return result({ pid: 5, window_id: 9, snapshot_id: 's00000001', elements: [{ element_token: 's00000001:0' }] }); return result({}); },
    close: async () => { exits++; if (options.close) return options.close(); if (options.closeFail) throw Error('exit unknown'); return { confirmed: true, generation: 'g1', pid: 42, exit: { generation: 'g1', code: 0, success: true } }; }
  }) });
  const context = { botId: 'b', runId: 'r', hostId: 'h', guard: () => true, approve: async () => true, actionState: {} };
  async function observe() { const list = await host.invoke({ operation: 'list' }, context); const targetId = list.targets[0].targetId; const obs = await host.invoke({ operation: 'observe', targetId }, context); return { targetId, observationId: obs.observationId }; }
  return { host, lease, calls, context, observe, exits: () => exits };
}
test('strict narrow arguments reject getters, authority selectors, unsupported operations', () => {
  let read = false; const getter = Object.defineProperty({}, 'operation', { get() { read = true; return 'status'; } });
  for (const a of [getter, { operation: 'list', pid: 5 }, { operation: 'status', session: 'other' }, { operation: 'launch' }, { operation: 'type', targetId: 'a'.repeat(32), observationId: 'a'.repeat(32), text: 'x' }]) assert.throws(() => validateCuaComputerArgs(a), { code: 'CUA_INVALID_ARGS' });
  assert.equal(read, false);
});
test('tool forwards invocation context', async () => { const context = { actionState: {} }; await createCuaComputerTool().run({ operation: 'status' }, { cuaComputerInvoke: async (a, c) => assert.equal(c, context) }, context); });
test('mandatory shared lease and synchronous status does not start a daemon', async () => { assert.throws(() => createCuaComputerHost({})); const f = fixture(); assert.equal(f.host.status().activeTurns, 0); assert.equal(f.calls.length, 0); await f.host.close(); });
test('opaque observation scopes token input, consumes once and requires reobserve', async () => {
  const f = fixture(), o = await f.observe();
  const r = await f.host.invoke({ operation: 'type', ...o, elementToken: 's00000001:0', text: 'nonce' }, f.context);
  assert.equal(r.resultStatus, 'unknown'); assert.equal(f.context.actionState.actionApplied, true);
  assert.deepEqual(f.calls.at(-1), { name: 'type_text', args: { pid: 5, window_id: 9, scope: 'window', delivery_mode: 'background', element_token: 's00000001:0', text: 'nonce' } });
  await assert.rejects(f.host.invoke({ operation: 'type', ...o, elementToken: 's00000001:0', text: 'nonce' }, f.context), { code: 'CUA_STALE' });
  await f.host.close(); assert.equal(f.lease.busy, false);
});
test('cross-run handles and foreign host rejected without dispatch', async () => {
  const f = fixture(), o = await f.observe();
  await assert.rejects(f.host.invoke({ operation: 'observe', targetId: o.targetId }, { ...f.context, hostId: 'foreign' }), { code: 'CUA_SCOPE' });
  await f.host.closeTurn(f.context);
  await assert.rejects(f.host.invoke({ operation: 'observe', targetId: o.targetId }, { ...f.context, runId: 'new' }), { code: 'CUA_STALE' });
  await f.host.close();
});
test('denied approval consumes observation before await and dispatches nothing', async () => {
  const f = fixture(), o = await f.observe(); f.context.approve = async () => false;
  const args = { operation: 'click', ...o, elementToken: 's00000001:0' };
  await assert.rejects(f.host.invoke(args, f.context), { code: 'DENIED' });
  await assert.rejects(f.host.invoke(args, f.context), { code: 'CUA_STALE' });
  assert.equal(f.calls.filter(c => c.name === 'click').length, 0); await f.host.close();
});
test('close during approval revokes synchronously and prevents late dispatch', async () => {
  const f = fixture(), o = await f.observe(); let resolve, entered;
  const ready = new Promise(r => { entered = r; }); f.context.approve = () => { entered(); return new Promise(r => { resolve = r; }); };
  const job = f.host.invoke({ operation: 'click', ...o, elementToken: 's00000001:0' }, f.context); await ready;
  await f.host.closeTurn(f.context); resolve(true); await assert.rejects(job, { code: 'ABORTED' });
  assert.equal(f.calls.filter(c => c.name === 'click').length, 0); assert.equal(f.lease.busy, false);
});
test('shared legacy lease prevents reads and second Bot from launching daemon', async () => {
  const lease = createMacComputerLease(), owner = {}; await lease.acquire(owner); const f = fixture({ lease });
  await assert.rejects(f.host.invoke({ operation: 'list' }, f.context), { code: 'MAC_COMPUTER_BUSY' });
  assert.equal(f.calls.length, 0); lease.release(owner); await f.host.close();
});
test('cleanup failure fuses same arbiter and retains owner', async () => {
  const f = fixture({ closeFail: true }); await f.observe(); await assert.rejects(f.host.closeTurn(f.context), /exit unknown/); assert.equal(f.lease.fused, true); assert.equal(f.lease.busy, true);
});
test('untrusted pixel observation cannot authorize coordinates', async () => {
  const f = fixture(), o = await f.observe(); await assert.rejects(f.host.invoke({ operation: 'click', ...o, x: 1, y: 1 }, f.context), { code: 'CUA_PROVENANCE' }); assert.equal(f.calls.filter(c => c.name === 'click').length, 0); await f.host.close();
});
test('concurrent same-turn use serializes and cannot replay one observation', async () => {
  const f = fixture(), o = await f.observe();
  const a = { operation: 'click', ...o, elementToken: 's00000001:0' };
  const settled = await Promise.allSettled([f.host.invoke(a, f.context), f.host.invoke(a, f.context)]);
  assert.equal(settled.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(f.calls.filter(c => c.name === 'click').length, 1); await f.host.close();
});
test('turn cancellation closes daemon while approval remains pending', async () => {
  const f = fixture(), turn = new AbortController(); f.context.turnSignal = turn.signal; const o = await f.observe();
  let approve, entered; const ready = new Promise(r => { entered = r; }); f.context.approve = () => { entered(); return new Promise(r => { approve = r; }); };
  const job = f.host.invoke({ operation: 'click', ...o, elementToken: 's00000001:0' }, f.context);
  await ready; turn.abort(); await f.host.closeTurn(f.context); approve(true);
  await assert.rejects(job, { code: 'ABORTED' }); assert.equal(f.exits(), 1); assert.equal(f.lease.busy, false);
});
test('dispatch error remains unknown; fresh exact-target observation can reconcile after physical exit', async () => {
  const f = fixture({ failAction: true }), o = await f.observe();
  await assert.rejects(f.host.invoke({ operation: 'click', ...o, elementToken: 's00000001:0' }, f.context), e => e.resultStatus === 'unknown' && e.actionApplied === true);
  assert.equal(f.calls.filter(c => c.name === 'click').length, 1);
  await f.host.closeTurn(f.context); f.context.runId = 'new'; const fresh = await f.observe();
  assert.equal(f.host.status().uncertain, false);
  assert.equal(f.calls.filter(c => c.name === 'click').length, 1); await f.host.close();
});
test('official SDK dataBase64 image becomes dataUrl; pixel click forwards real capture only', async () => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2YasAAAAASUVORK5CYII=';
  const f = fixture({ call: async name => name === 'list_windows' ? result({ windows: [{ pid: 5, window_id: 9, app_name: 'Fixture' }] }) : name === 'get_window_state' ? { ...result({ pid: 5, window_id: 9, snapshot_id: 's00000001', capture_id: 'official-capture', screenshot_frame_valid: true, screenshot_width: 1, screenshot_height: 1, screenshot_scale: 1, window_bounds: { x: 0, y: 0, width: 1, height: 1 } }), images: [{ mimeType: 'image/png', dataBase64: png }] } : result({}) });
  const listed = await f.host.invoke({ operation: 'list' }, f.context), targetId = listed.targets[0].targetId;
  const obs = await f.host.invoke({ operation: 'observe', targetId }, f.context);
  assert.equal(obs.dataUrl, 'data:image/png;base64,' + png); assert.equal(obs.rawJson, undefined); assert.equal(obs.captureProvenance.pixelInputAvailable, true);
  await f.host.invoke({ operation: 'click', targetId, observationId: obs.observationId, x: 0, y: 0 }, f.context);
  assert.equal(f.calls.at(-1).args.capture_id, 'official-capture'); await f.host.close();
});
test('different-window observation never reconciles a previous unknown', async () => {
  const f = fixture({ call: async (name, args) => name === 'list_windows' ? result({ windows: [9, 10].map(window_id => ({ pid: 5, window_id, app_name: 'Fixture' })) }) : name === 'get_window_state' ? result({ pid: 5, window_id: args.window_id, snapshot_id: 's00000001', elements: [{ element_token: 's00000001:0' }] }) : result({}) });
  const listed = await f.host.invoke({ operation: 'list' }, f.context), [first, other] = listed.targets;
  const o = await f.host.invoke({ operation: 'observe', targetId: first.targetId }, f.context);
  await f.host.invoke({ operation: 'click', targetId: first.targetId, observationId: o.observationId, elementToken: 's00000001:0' }, f.context);
  const unrelated = await f.host.invoke({ operation: 'observe', targetId: other.targetId }, f.context);
  assert.equal(unrelated.reconciledPreviousUnknown, false); assert.equal(f.host.status().uncertain, true);
  await assert.rejects(f.host.invoke({ operation: 'click', targetId: other.targetId, observationId: unrelated.observationId, elementToken: 's00000001:0' }, f.context), { code: 'CUA_UNKNOWN' });
  const reconciled = await f.host.invoke({ operation: 'observe', targetId: first.targetId }, f.context);
  assert.equal(reconciled.reconciledPreviousUnknown, true); assert.equal(reconciled.priorActionCompletion, 'unknown'); await f.host.close();
});
test('caller abort cannot release tail or shared lease before pending native input physically exits', async () => {
  let closeResolve, closeEntered;
  const entered = new Promise(r => { closeEntered = r; });
  const f = fixture({ failAction: true, close: () => { closeEntered(); return new Promise(r => { closeResolve = r; }); } }), o = await f.observe();
  let settled = false;
  const job = f.host.invoke({ operation: 'click', ...o, elementToken: 's00000001:0' }, f.context).catch(e => { settled = true; throw e; });
  const assertion = assert.rejects(job, e => e.resultStatus === 'unknown');
  await entered; assert.equal(settled, false); assert.equal(f.lease.busy, true);
  await assert.rejects(f.host.invoke({ operation: 'observe', targetId: o.targetId }, f.context), { code: 'CUA_SCOPE' });
  const legacyOwner = {}; await assert.rejects(f.lease.acquire(legacyOwner), { code: 'MAC_COMPUTER_BUSY' });
  closeResolve({ confirmed: true, generation: 'g1', pid: 42, exit: { generation: 'g1', code: 0, success: true } }); await assertion; assert.equal(f.lease.busy, false);
  assert.equal(f.calls.filter(c => c.name === 'get_window_state').length, 1);
});
test('possibly dispatched failure with unproven cleanup fuses the shared lease', async () => {
  const f = fixture({ failAction: true, closeFail: true }), o = await f.observe();
  await assert.rejects(f.host.invoke({ operation: 'click', ...o, elementToken: 's00000001:0' }, f.context), e => e.resultStatus === 'unknown' && e.cleanupCode === 'CUA_CLEANUP_UNKNOWN');
  assert.equal(f.lease.fused, true); assert.equal(f.lease.busy, true);
});
test('terminal official SDK error is a tool failure with actual code and completed-error semantics', async () => {
  const f = fixture({ call: async (name, args) => name === 'list_windows' ? result({ windows: [{ pid: 5, window_id: 9, app_name: 'Fixture' }] }) : name === 'get_window_state' ? result({ pid: 5, window_id: 9, snapshot_id: 's00000001', elements: [{ element_token: 's00000001:0' }] }) : { ...result({ code: 'OFFICIAL_REFUSAL' }), isError: true, errorCode: 'OFFICIAL_REFUSAL', text: 'actual upstream refusal' } });
  const o = await f.observe(), r = await f.host.invoke({ operation: 'click', ...o, elementToken: 's00000001:0' }, f.context);
  assert.equal(r.ok, false); assert.equal(r.code, 'OFFICIAL_REFUSAL'); assert.equal(r.resultStatus, 'upstream-error'); assert.equal(r.error, 'actual upstream refusal'); assert.equal(f.exits(), 0); await f.host.close();
});
test('read approval discloses verified window identity, complete operation, and cancellation signal', async () => {
  const f = fixture(); let request;
  f.context.approve = async r => { request = r; return true; };
  const list = await f.host.invoke({ operation: 'list' }, f.context), targetId = list.targets[0].targetId;
  await f.host.invoke({ operation: 'observe', targetId }, f.context);
  assert.deepEqual(request.args.hostVerification, { application: 'Fixture', window: 'Test', operation: { operation: 'observe', targetId } });
  assert.match(request.desc, /Fixture/); assert.match(request.desc, /Test/); assert.ok(request.signal instanceof AbortSignal);
  await f.host.close();
});
test('per-call abort cancels a never-resolving screenshot approval without reading pixels', async () => {
  const f = fixture(), abort = new AbortController(); let entered;
  const ready = new Promise(r => { entered = r; });
  f.context.approve = () => { entered(); return new Promise(() => {}); };
  const list = await f.host.invoke({ operation: 'list' }, f.context), targetId = list.targets[0].targetId;
  const job = f.host.invoke({ operation: 'observe', targetId }, { ...f.context, signal: abort.signal });
  await ready; abort.abort(); await assert.rejects(job, { code: 'ABORTED' });
  assert.equal(f.calls.filter(c => c.name === 'get_window_state').length, 0); await f.host.close();
});
const pixelPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2YasAAAAASUVORK5CYII=';
function pixelFixture(change = {}) {
  let reads = 0;
  const bounds = { x: 10, y: 20, width: 1, height: 1 };
  return fixture({ call: async (name, args) => {
    if (name === 'list_windows') return result({ windows: [{ pid: 5, window_id: 9, app_name: 'NoAX', title: 'Canvas', bounds: change.moved ? { ...bounds, x: 11 } : bounds }] });
    if (name === 'get_window_state') { reads++; const png = change.changed && reads > 1 ? Buffer.concat([Buffer.from(pixelPng, 'base64'), Buffer.from([0])]).toString('base64') : pixelPng; return { ...result({ pid: 5, window_id: 9, elements: [], capture_id: 'actual-' + reads, screenshot_frame_valid: true, screenshot_width: 1, screenshot_height: 1, screenshot_scale: 1, window_bounds: bounds }), images: [{ mimeType: 'image/png', dataBase64: png }] }; }
    return result({});
  } });
}
test('no-AX pixel type/key use one native call, explicit chosen mode, no fake capture parameter', async () => {
  for (const [operation, deliveryMode] of [['type', 'background'], ['key', 'foreground']]) {
    const f = pixelFixture(), o = await f.observe(); let approval;
    f.context.approve = async r => { approval = r; return true; };
    const r = await f.host.invoke({ operation, ...o, x: 0, y: 0, deliveryMode, ...(operation === 'type' ? { text: 'nonce' } : { key: 'Return' }) }, f.context);
    const writes = f.calls.filter(c => ['type_text', 'press_key', 'click'].includes(c.name));
    assert.equal(writes.length, 1); assert.equal(writes[0].args.delivery_mode, deliveryMode); assert.equal(Object.hasOwn(writes[0].args, 'capture_id'), false);
    assert.equal(writes[0].args.pid, 5); assert.equal(writes[0].args.window_id, 9); assert.equal(f.calls.filter(c => c.name === 'get_window_state').length, 2);
    assert.equal(r.inputProvenance, 'host-observation/native-window-gate'); assert.equal(r.nativeCaptureConsumed, false);
    assert.equal(approval.args.hostVerification.operation.deliveryMode, deliveryMode);
    if (deliveryMode === 'foreground') assert.match(approval.desc, /切换目标窗口到前台/);
    await f.host.close();
  }
});
test('pixel keyboard refuses changed screenshot or geometry without input', async () => {
  for (const kind of ['changed', 'moved']) {
    const change = {}, f = pixelFixture(change), o = await f.observe(); change[kind] = true;
    await assert.rejects(f.host.invoke({ operation: 'type', ...o, x: 0, y: 0, text: 'nonce' }, f.context), { code: 'CUA_STALE' });
    assert.equal(f.calls.filter(c => c.name === 'type_text').length, 0); assert.equal(f.context.actionState.actionApplied, undefined); await f.host.close();
  }
});
test('all input expires after a slow approval, before dispatch', async () => {
  let time = 0; const f = fixture({ now: () => time }), o = await f.observe();
  f.context.approve = async () => { time = 60001; return true; };
  await assert.rejects(f.host.invoke({ operation: 'type', ...o, elementToken: 's00000001:0', text: 'nonce' }, f.context), { code: 'CUA_STALE' });
  assert.equal(f.calls.filter(c => c.name === 'type_text').length, 0); await f.host.close();
});
test('pixel keyboard mode and target forms are narrowly validated', () => {
  const base = { operation: 'key', targetId: 'a'.repeat(32), observationId: 'b'.repeat(32), key: 'Return' };
  for (const a of [{ ...base, elementToken: 's00000001:0', x: 0, y: 0 }, { ...base, x: 0, y: 0, deliveryMode: 'global' }, { ...base, elementToken: 's00000001:0', deliveryMode: 'foreground' }, { ...base, x: 0 }, { ...base, x: 0, y: 0, capture_id: 'fake' }, { operation: 'click', targetId: base.targetId, observationId: base.observationId, x: 0, y: 0, deliveryMode: 'foreground' }]) assert.throws(() => validateCuaComputerArgs(a), { code: 'CUA_INVALID_ARGS' });
});
test('official key modifiers forward exactly for AX and pixel targets with full approval', async () => {
  for (const pixel of [false, true]) {
    const f = pixel ? pixelFixture() : fixture(), o = await f.observe(); let approval;
    f.context.approve = async r => { approval = r; return true; };
    const args = { operation: 'key', ...o, key: 'a', modifiers: ['cmd', 'shift'], ...(pixel ? { x: 0, y: 0, deliveryMode: 'foreground' } : { elementToken: 's00000001:0' }) };
    await f.host.invoke(args, f.context);
    const native = f.calls.filter(c => c.name === 'press_key'); assert.equal(native.length, 1);
    assert.equal(native[0].args.key, 'a'); assert.deepEqual(native[0].args.modifiers, ['cmd', 'shift']);
    assert.deepEqual(approval.args.hostVerification.operation.modifiers, ['cmd', 'shift']);
    assert.equal(native[0].args.pid, 5); assert.equal(native[0].args.window_id, 9); await f.host.close();
  }
});
test('key modifiers reject duplicate/unknown/oversized/accessor/sparse and wrong-operation injection', () => {
  const base = { operation: 'key', targetId: 'a'.repeat(32), observationId: 'b'.repeat(32), elementToken: 's00000001:0', key: 'a' };
  let getterRead = false; const getter = Object.defineProperty([], '0', { get() { getterRead = true; return 'cmd'; } });
  for (const modifiers of [['cmd', 'cmd'], ['meta'], ['fn'], ['cmd', 'ctrl', 'alt', 'shift', 'cmd'], 'cmd', getter, new Array(1), Object.assign(['cmd'], { extra: 'ctrl' })]) assert.throws(() => validateCuaComputerArgs({ ...base, modifiers }), { code: 'CUA_INVALID_ARGS' });
  for (const operation of ['click', 'type', 'scroll', 'observe', 'status', 'list', 'activate', 'release']) assert.throws(() => validateCuaComputerArgs({ ...base, operation, modifiers: ['cmd'] }), { code: 'CUA_INVALID_ARGS' });
  assert.equal(getterRead, false);
  const source = ['cmd'], validated = validateCuaComputerArgs({ ...base, modifiers: source }); source[0] = 'ctrl';
  assert.deepEqual(validated.modifiers, ['cmd']); assert.equal(Object.isFrozen(validated.modifiers), true);
});
async function unavailableRecoveryFixture() {
  const state = { next: false, oldAvailable: false };
  const original = { pid: 5, window_id: 9, app_name: 'Original', title: 'Old window' }, replacement = { pid: 6, window_id: 10, app_name: 'Replacement', title: 'New window' };
  const f = fixture({ call: async (name, args) => {
    if (name === 'list_windows') return result({ windows: state.next ? [replacement, ...(!args.on_screen_only && state.oldAvailable ? [original] : [])] : [original] });
    if (name === 'get_window_state') return result({ pid: args.pid, window_id: args.window_id, snapshot_id: 's00000001', elements: [{ element_token: 's00000001:0' }] });
    return result({});
  } });
  const old = await f.observe(); await f.host.invoke({ operation: 'click', ...old, elementToken: 's00000001:0' }, f.context);
  await f.host.closeTurn(f.context); state.next = true; f.context.runId = 'next-host-owned-turn';
  const fresh = await f.observe();
  return { ...f, fresh, state };
}
test('observing a replacement window does not clear unknown or auto-dispatch recovery', async () => {
  const f = await unavailableRecoveryFixture();
  assert.equal(f.host.status().uncertain, true); assert.equal(f.calls.filter(c => c.name === 'click').length, 1);
  assert.equal(f.exits(), 1); await f.host.close();
});
test('unavailable-original recovery requires explicit augmented approval; denial retains fence and consumes observation', async () => {
  const f = await unavailableRecoveryFixture(); let approval;
  f.context.approve = async r => { approval = r; return false; };
  const a = { operation: 'click', ...f.fresh, elementToken: 's00000001:0' };
  await assert.rejects(f.host.invoke(a, f.context), { code: 'DENIED' });
  assert.deepEqual(approval.args.hostVerification.previousUnknown, { application: 'Original', window: 'Old window', result: 'unknown', daemonExited: true, originalTargetUnavailable: true });
  assert.match(approval.desc, /^上次结果未知，原窗口无法核查。仅批准下面新操作，不重发旧操作。/);
  assert.equal(Object.isFrozen(approval.args.hostVerification), true); assert.equal(Object.isFrozen(approval.args.hostVerification.previousUnknown), true);
  assert.equal(f.host.status().uncertain, true); assert.equal(f.calls.filter(c => c.name === 'click').length, 1);
  await assert.rejects(f.host.invoke(a, f.context), { code: 'CUA_STALE' }); await f.host.close();
});
test('explicit approved new operation can replace unavailable-original fence after proven old daemon exit', async () => {
  const f = await unavailableRecoveryFixture(); let approvals = 0;
  f.context.approve = async r => { approvals++; assert.equal(r.args.hostVerification.previousUnknown.daemonExited, true); return true; };
  const r = await f.host.invoke({ operation: 'click', ...f.fresh, elementToken: 's00000001:0' }, f.context);
  assert.equal(approvals, 1); assert.equal(r.recoveryApproved, true); assert.equal(r.previousUnknown.result, 'unknown');
  assert.equal(f.calls.filter(c => c.name === 'click').length, 2); assert.equal(f.calls.at(-1).args.pid, 6); assert.equal(f.calls.at(-1).args.window_id, 10);
  assert.ok(f.calls.filter(c => c.name === 'list_windows' && c.args.on_screen_only === false && !Object.hasOwn(c.args, 'app') && !Object.hasOwn(c.args, 'pid')).length >= 2);
  assert.equal(f.host.status().uncertain, true); await f.host.close();
});
test('original window reappearance during recovery approval refuses dispatch and preserves unknown', async () => {
  const f = await unavailableRecoveryFixture();
  f.context.approve = async () => { f.state.oldAvailable = true; return true; };
  await assert.rejects(f.host.invoke({ operation: 'click', ...f.fresh, elementToken: 's00000001:0' }, f.context), { code: 'CUA_UNKNOWN' });
  assert.equal(f.calls.filter(c => c.name === 'click').length, 1); assert.equal(f.host.status().uncertain, true); await f.host.close();
});
test('original off-screen target in unfiltered discovery prevents alternate-window recovery', async () => {
  const f = await unavailableRecoveryFixture(); f.state.oldAvailable = true; let approved = false;
  f.context.approve = async () => { approved = true; return true; };
  await assert.rejects(f.host.invoke({ operation: 'click', ...f.fresh, elementToken: 's00000001:0' }, f.context), { code: 'CUA_UNKNOWN' });
  assert.equal(approved, false); assert.equal(f.calls.filter(c => c.name === 'click').length, 1); await f.host.close();
});
