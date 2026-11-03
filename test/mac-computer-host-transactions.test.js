'use strict';
const test = require('node:test'), assert = require('node:assert/strict'), crypto = require('node:crypto');
const { createDesktopComputerHost } = require('../src/desktop-plugin-computer-host');
const { createMacComputerLease } = require('../src/mac-computer-lease');
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const tick = () => new Promise(resolve => setImmediate(resolve));
const watchAuthority = (f, botId = 'one', watch = {}, overrides = {}) => f.passiveAuthority(botId, {
  bindingId: 'binding-' + botId, bindingRevision: 1,
  passive: { selectTarget: candidates => candidates[0]?.targetId, watch: { deadline: 100000, minimumClock: 0, bootId: 'boot-fixture', immediateReadiness: false, ...watch } }, ...overrides
});
function fixture(t, { passiveTimeoutMs = 10000, passiveHandoffTestTiming, clockOperationTestTimeoutMs, clockCleanupReportTestTimeoutMs, approvedPureClockHelperHashes = ['f'.repeat(64)], useDefaultSupport = false, approvedStructuredEvidenceHelperHashes } = {}) {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==', 'base64');
  let binding = { pluginId: 'mac-computer', epoch: 1, releaseDigest: 'a'.repeat(64), record: { release: { manifest: { nativeHelpers: [{ id: 'computer', sha256: 'f'.repeat(64) }] } } } }, host, next = 0;
  const state = { calls: [], clients: [], approvals: [], resources: [], input: [], closeHook: null, requestHook: null, ocrHook: null, features: { ocr: { supported: true }, continuousClock: { supported: true }, passiveScreenshot: { supported: true }, passiveReadiness: { supported: true } }, readinessHook: null, clockHook: null, permissions: { accessibility: true, screenRecording: true }, passiveHook: null };
  state.bundleId = 'app.fixture'; state.authorizationId = 'b'.repeat(64); state.processBirth = { seconds: '1000', microseconds: '25' };
  const window = { windowId: 7, pid: 44, title: 'Owned fixture', bounds: { x: 20, y: 40, width: 2, height: 1 }, isOnScreen: true, onCurrentSpace: true };
  state.window = window;
  const service = {
    binding: () => binding,
    async invoke(_plugin, _method, input, context) {
      if (state.serviceInvokeHook) await state.serviceInvokeHook(input, context);
      const b = binding;
      const assertCurrent = () => { context.guard(); if (binding !== b) throw new Error('plugin revoked'); };
      return host.broker['computer.execute'].invoke(input, { scope: context.scope, pluginId: 'mac-computer', contributionId: 'computer.execute', epoch: b.epoch, releaseDigest: b.releaseDigest,
        assertCurrent, own: cleanup => state.resources.push(cleanup) });
    }
  };
  host = createDesktopComputerHost({ getService: () => service, resolveBot: id => ['one', 'two', 'three'].includes(id), nativeOptions: { platform: 'darwin', passiveTimeoutMs, passiveHandoffTestTiming, clockOperationTestTimeoutMs, clockCleanupReportTestTimeoutMs }, ...(useDefaultSupport ? {} : { approvedPureClockHelperHashes }), ...(approvedStructuredEvidenceHelperHashes ? { approvedStructuredEvidenceHelperHashes } : {}), verifyHelper: () => { if (state.verifyHook) state.verifyHook(); return '/fixture'; }, createClient: () => {
    const appHandle = 'app-' + ++next;
    const client = { closed: false, async start() { if (state.startHook) await state.startHook(client); }, async close() { if (state.closeHook) await state.closeHook(client); client.closed = true; }, async request(method, params, options) {
      state.calls.push({ method, params, options, client });
      if (state.requestHook) await state.requestHook(method, params, options, client);
      if (options.signal.aborted) throw Object.assign(new Error('aborted native'), { code: 'ABORTED' });
      if (method === 'getCapabilities') return { platform: 'macos', permissions: state.permissions, sessionLocked: false, features: state.features, semanticTextInput: state.semanticTextInput };
      if (method === 'getContinuousClock') { const clock = { source: 'mach_continuous_time', includesSleep: true, continuousMilliseconds: 1000, bootId: 'boot-fixture', sessionId: appHandle }; state.clockHook?.(clock); return clock; }
      if (method === 'listApps') return [{ pid: 44, name: 'Fixture' }];
      if (method === 'getApp') return { pid: 44, appHandle, name: 'Fixture', bundleId: state.bundleId, authorization: { id: state.authorizationId, executablePath: '/fixture.app/Contents/MacOS/fixture', persistable: true } };
      assert.equal(params.appHandle, appHandle);
      if (method === 'passiveReadiness') {
        const hint = { kind: 'passive-readiness', mode: 'passive', inputEligible: false, ready: true, reason: 'READY', observationNonce: params.observationNonce, target: { windowId: 7, pid: 44, processBirth: { ...state.processBirth }, authorizationId: state.authorizationId }, clock: { source: 'mach_continuous_time', includesSleep: true, continuousMilliseconds: 1000, bootId: 'boot-fixture', sessionId: appHandle } };
        state.readinessHook?.(hint); return hint;
      }
      if (method === 'listWindows') return [structuredClone(window)];
      if (method === 'getState') { const value = { appHandle, pid: 44, windowId: 7, snapshotId: 'native-' + state.calls.length, tree: 'fixture', focusedWindowId: 7, truncated: false, windows: [structuredClone(window)] }; state.stateHook?.(value, params, client); return value; }
      if (method === 'screenshot' || method === 'passiveScreenshot') {
        const result = { mimeType: 'image/png', windowId: 7, coordinateSpace: 'window-points', bounds: window.bounds, pixelWidth: 2, pixelHeight: 1, data: png.toString('base64') };
        if (params.includeOCR) {
          const imageSha256 = crypto.createHash('sha256').update(png).digest('hex');
          Object.assign(result, { observationNonce: params.observationNonce, imageSha256, ocr: { observationNonce: params.observationNonce, imageSha256, coordinateSpace: 'image-pixels', origin: 'top-left', pixelWidth: 2, pixelHeight: 1, complete: true, truncated: false, lines: [{ text: 'Fixture', confidence: 0.99, bounds: { x: 0, y: 0, width: 2, height: 1 } }] } });
          state.ocrHook?.(result);
        }
        if (method === 'passiveScreenshot') {
          Object.assign(result, { mode: 'passive', inputEligible: false, passiveObservationId: 'passive:' + params.observationNonce, capturedAt: new Date().toISOString(),
            provenance: { source: 'cg-window+sck', windowId: 7, pid: 44, frontPid: 44, authorizationId: state.authorizationId, processBirth: { ...state.processBirth }, onCurrentSpace: true, isOnScreen: true, spaceType: 0, visibility: 'frontmost-unoccluded-window', occlusionCheck: 'conservative-cg-rectangles', scope: 'currently-visible-window-only' } });
          state.passiveHook?.(result);
        }
        return result;
      }
      if (['typeText', 'setSemanticText', 'pressKey', 'click', 'scroll'].includes(method)) { state.input.push({ method, params }); return Object.hasOwn(state, 'inputResult') ? state.inputResult : { dispatched: true, verified: false, ...(method === 'setSemanticText' ? { inputDispatched: true, outcomeUnknown: true, kind: 'ax-value-empty-v1' } : {}) }; }
      throw new Error('Unexpected method ' + method);
    } }; state.clients.push(client); return client;
  } });
  t.after(() => host.close().catch(() => {}));
  const authority = (botId = 'one', overrides = {}) => ({ botId, runId: 'parent-' + botId, guard() {}, approve: async request => { state.approvals.push(request); return { ok: true, id: request.id }; },
    transaction: { selectTarget: candidates => candidates.length === 1 ? candidates[0].targetId : null, operations: [{ operation: 'observe' }] }, ...overrides });
  const passiveAuthority = (botId = 'one', overrides = {}) => authority(botId, { passive: { selectTarget: candidates => candidates[0]?.targetId }, ...overrides });
  return { host, state, authority, passiveAuthority, changeHelperHash: hash => { binding.record.release.manifest.nativeHelpers[0].sha256 = hash; }, revoke: () => { binding = { ...binding, epoch: binding.epoch + 1 }; } };
}
test('short transactions preapprove outside the lease and serialize two BOTs until exact client close', async t => {
  const f = fixture(t), entered = deferred(), finish = deferred(), closing = deferred(), closed = deferred(), events = [];
  f.state.closeHook = async client => { if (client === f.state.clients[0]) { closing.resolve(); await closed.promise; } };
  const first = f.host.withTransaction(f.authority(), async tx => { events.push('one'); await tx.invoke({ operation: 'observe' }); entered.resolve(); await finish.promise; });
  await entered.promise;
  const second = f.host.withTransaction(f.authority('two'), async tx => { events.push('two'); assert.equal(f.state.clients[0].closed, true); await tx.invoke({ operation: 'observe' }); });
  while (f.state.approvals.length < 2) await tick();
  assert.deepEqual(events, ['one']); assert.equal(f.state.approvals.length, 2);
  finish.resolve(); await closing.promise; await tick(); assert.deepEqual(events, ['one']);
  closed.resolve(); await Promise.all([first, second]); assert.deepEqual(events, ['one', 'two']);
  assert.equal(f.state.clients.every(client => client.closed), true);
  assert.equal(f.state.calls.some(call => call.method === 'activate'), false);
});
test('FIFO abort removes only its queued request and a regular turn cannot jump the queue', async t => {
  const f = fixture(t), entered = deferred(), finish = deferred(), abort = new AbortController(), events = [];
  const first = f.host.withTransaction(f.authority(), async () => { events.push('one'); entered.resolve(); await finish.promise; }); await entered.promise;
  const second = f.host.withTransaction(f.authority('two', { signal: abort.signal }), async () => events.push('two')); second.catch(() => {});
  while (f.state.approvals.length < 2) await tick();
  const third = f.host.withTransaction(f.authority('three'), async tx => { events.push('three'); await tx.invoke({ operation: 'observe' }); });
  while (f.state.approvals.length < 3) await tick();
  abort.abort(); await assert.rejects(second);
  const ordinary = { botId: 'two', runId: 'ordinary', guard() {}, approve: async () => true };
  const list = await f.host.invoke({ operation: 'list' }, ordinary);
  await assert.rejects(f.host.invoke({ operation: 'observe', targetId: list.targets[0].targetId }, ordinary), { code: 'MAC_COMPUTER_BUSY' });
  finish.resolve(); await Promise.all([first, third]); assert.deepEqual(events, ['one', 'three']);
});
test('parent close cancels a child but awaits native pending request and actual close', async t => {
  const f = fixture(t), entered = deferred(), nativeFinish = deferred(), closeEntered = deferred(), closeFinish = deferred();
  f.state.requestHook = async method => { if (method === 'screenshot' || method === 'passiveScreenshot') { entered.resolve(); await nativeFinish.promise; } };
  f.state.closeHook = async () => { closeEntered.resolve(); await closeFinish.promise; };
  const result = f.host.withTransaction(f.authority(), tx => tx.invoke({ operation: 'observe' })); result.catch(() => {}); await entered.promise;
  let done = false; const close = f.host.closeTurn({ botId: 'one', runId: 'parent-one' }).then(() => { done = true; });
  await tick(); assert.equal(done, false); nativeFinish.resolve(); await closeEntered.promise; assert.equal(done, false);
  closeFinish.resolve(); await close; await assert.rejects(result); assert.equal(f.state.clients[0].closed, true);
});
test('native cleanup failure fuses new generations and does not admit a second desktop writer', async t => {
  const f = fixture(t);
  f.state.closeHook = async () => { throw new Error('cleanup unproven'); };
  await assert.rejects(f.host.withTransaction(f.authority(), tx => tx.invoke({ operation: 'observe' })), /cleanup/);
  f.revoke();
  assert.equal(f.host.status().fused, true); assert.equal(f.host.status().busy, true);
  await assert.rejects(f.host.withTransaction(f.authority('two'), tx => tx.invoke({ operation: 'observe' })), /清理|cleanup/);
  assert.equal(f.state.calls.filter(call => call.method === 'screenshot').length, 1);
});
test('ordered immutable approvals reject changed text, reordered input, extra operations and native authority', async t => {
  const f = fixture(t), operations = [{ operation: 'observe' }, { operation: 'type', text: 'exact text' }, { operation: 'observe' }, { operation: 'key', key: 'Enter' }];
  await f.host.withTransaction(f.authority('one', { transaction: { selectTarget: candidates => candidates[0].targetId, operations } }), async tx => {
    assert.deepEqual(Object.keys(tx.targetIdentity).sort(), ['authorizationId', 'bundleId', 'executablePath', 'persistable']);
    const shot = await tx.invoke({ operation: 'observe' });
    await assert.rejects(tx.invoke({ operation: 'key', key: 'Enter', snapshotId: shot.snapshotId }), { code: 'MAC_COMPUTER_APPROVAL' });
  });
  assert.equal(f.state.input.length, 0);
  await f.host.withTransaction(f.authority('two'), async tx => {
    await assert.rejects(tx.invoke({ operation: 'activate' }));
    await assert.rejects(tx.invoke({ operation: 'observe', targetId: 'a'.repeat(32) }));
    await tx.invoke({ operation: 'observe' });
    await assert.rejects(tx.invoke({ operation: 'observe' }), { code: 'MAC_COMPUTER_APPROVAL' });
  });
  assert.equal(f.state.approvals.length, 5);
  assert.equal(new Set(f.state.approvals.map(approval => approval.id)).size, 5);
});
test('trusted OCR binds the exact PNG digest and nonce; raw model arguments cannot request it', async t => {
  const f = fixture(t);
  const result = await f.host.withTransaction(f.authority('one', { includeOCR: true }), async tx => {
    const clock = await tx.getContinuousClock(); assert.equal(clock.includesSleep, true);
    return tx.invoke({ operation: 'observe' });
  });
  assert.equal(result.ocr.lines[0].text, 'Fixture');
  f.state.ocrHook = shot => { shot.ocr.imageSha256 = 'c'.repeat(64); };
  await assert.rejects(f.host.withTransaction(f.authority('two', { includeOCR: true }), tx => tx.invoke({ operation: 'observe' })), { code: 'MAC_COMPUTER_OCR_UNSUPPORTED' });
  await assert.rejects(f.host.invoke({ operation: 'observe', targetId: 'a'.repeat(32), includeOCR: true }, f.authority()), { code: 'MAC_COMPUTER_INVALID_ARGS' });
});
test('parent revision or plugin epoch revocation after native receipt stops later input', async t => {
  const f = fixture(t), operations = [{ operation: 'observe' }, { operation: 'type', text: 'approved' }, { operation: 'observe' }, { operation: 'key', key: 'Enter' }];
  let allowed = true;
  const context = f.authority('one', { guard() { if (!allowed) throw new Error('binding revision revoked'); }, transaction: { selectTarget: candidates => candidates[0].targetId, operations } });
  f.state.requestHook = async method => { if (method === 'typeText') allowed = false; };
  await assert.rejects(f.host.withTransaction(context, async tx => {
    const shot = await tx.invoke({ operation: 'observe' }); await tx.invoke({ operation: 'type', text: 'approved', snapshotId: shot.snapshotId });
    await tx.invoke({ operation: 'key', key: 'Enter', snapshotId: shot.snapshotId });
  }), error => /revoked/.test(error.message) && error.actionApplied === true && error.resultStatus === 'unknown');
  assert.deepEqual(f.state.input.map(input => input.method), ['typeText']);
  assert.equal(f.state.clients[0].closed, true);
  allowed = true; f.state.requestHook = async method => { if (method === 'screenshot') f.revoke(); };
  await assert.rejects(f.host.withTransaction(f.authority('two'), tx => tx.invoke({ operation: 'observe' })));
});
test('lease ownership uses exact tokens and queued cancellation cannot release another owner', async () => {
  const lease = createMacComputerLease(), first = {}, second = {}, third = {}, abort = new AbortController();
  await lease.acquire(first); const queued = lease.acquire(second, { queue: true, signal: abort.signal }); queued.catch(() => {});
  const next = lease.acquire(third, { queue: true }); abort.abort(); await assert.rejects(queued);
  assert.throws(() => lease.release(second), { code: 'MAC_COMPUTER_SCOPE' }); assert.equal(lease.owns(first), true);
  lease.release(first); await next; assert.equal(lease.owns(third), true); lease.release(third);
});
test('approved concrete text executes once, changed text fails closed, and later cleanup keeps unknown', async t => {
  const f = fixture(t), transaction = { selectTarget: candidates => candidates[0].targetId, operations: [{ operation: 'observe' }, { operation: 'type', text: 'exact text' }, { operation: 'observe' }, { operation: 'key', key: 'Enter' }, { operation: 'observe' }] };
  await f.host.withTransaction(f.authority('one', { transaction, callId: 'same-parent-call' }), async tx => {
    const first = await tx.invoke({ operation: 'observe' }); await tx.invoke({ operation: 'type', text: 'exact text', snapshotId: first.snapshotId });
    const second = await tx.invoke({ operation: 'observe' }); await tx.invoke({ operation: 'key', key: 'Enter', snapshotId: second.snapshotId });
    await tx.invoke({ operation: 'observe' });
  });
  assert.deepEqual(f.state.input.map(input => input.method), ['typeText', 'pressKey']);
  assert.equal(new Set(f.state.approvals.map(approval => approval.id)).size, 5);
  await f.host.withTransaction(f.authority('two', { transaction }), async tx => {
    const shot = await tx.invoke({ operation: 'observe' });
    await assert.rejects(tx.invoke({ operation: 'type', text: 'changed text', snapshotId: shot.snapshotId }), { code: 'MAC_COMPUTER_APPROVAL' });
  });
  assert.equal(f.state.input.length, 2);
  f.state.closeHook = async () => { throw new Error('cleanup unproven'); };
  await assert.rejects(f.host.withTransaction(f.authority('three', { transaction }), async tx => {
    const shot = await tx.invoke({ operation: 'observe' }); await tx.invoke({ operation: 'type', text: 'exact text', snapshotId: shot.snapshotId });
  }), error => error.actionApplied === true && error.resultStatus === 'unknown');
});
test('waiting or denying approval holds no desktop lease and denied transactions close their helper', async t => {
  const f = fixture(t), approving = deferred(), approve = deferred(), events = [];
  const first = f.host.withTransaction(f.authority('one', { approve: async () => { approving.resolve(); return approve.promise; } }), async () => events.push('one')); first.catch(() => {});
  await approving.promise;
  await f.host.withTransaction(f.authority('two'), async tx => { events.push('two'); await tx.invoke({ operation: 'observe' }); });
  assert.deepEqual(events, ['two']); approve.resolve(false); await assert.rejects(first, { code: 'DENIED' });
  assert.equal(f.state.clients.every(client => client.closed), true);
  assert.equal(f.state.calls.filter(call => call.method === 'screenshot').length, 1);
});
test('older helper feature negotiation reports explicit OCR and continuous clock unsupported', async t => {
  const f = fixture(t); f.state.features = {};
  await assert.rejects(f.host.withTransaction(f.authority('one', { includeOCR: true }), tx => tx.invoke({ operation: 'observe' })), { code: 'MAC_COMPUTER_OCR_UNSUPPORTED' });
  await assert.rejects(f.host.withTransaction(f.authority('two'), tx => tx.getContinuousClock()), { code: 'MAC_COMPUTER_CLOCK_UNSUPPORTED' });
  assert.equal(f.state.calls.some(call => ['screenshot', 'getContinuousClock'].includes(call.method)), false);
});
test('a new plugin generation shares FIFO and waits for the old generation native cleanup', async t => {
  const f = fixture(t), entered = deferred(), finish = deferred(), closing = deferred(), close = deferred(), events = [];
  f.state.closeHook = async client => { if (client === f.state.clients[0]) { closing.resolve(); await close.promise; } };
  const first = f.host.withTransaction(f.authority(), async tx => { await tx.invoke({ operation: 'observe' }); entered.resolve(); await finish.promise; }); first.catch(() => {});
  await entered.promise; f.revoke(); finish.resolve(); await closing.promise;
  const second = f.host.withTransaction(f.authority('two'), async tx => { events.push('new generation entered'); assert.equal(f.state.clients[0].closed, true); await tx.invoke({ operation: 'observe' }); });
  while (f.state.approvals.length < 2) await tick(); await tick(); assert.deepEqual(events, []);
  close.resolve(); await assert.rejects(first); await second;
  assert.deepEqual(events, ['new generation entered']);
});
test('OCR receipts enforce native line and cumulative character caps with nonempty coherent results', async t => {
  const f = fixture(t), line = text => ({ text, confidence: 0.99, bounds: { x: 0, y: 0, width: 2, height: 1 } });
  for (const lines of [[line('x'.repeat(262144))], Array.from({ length: 2048 }, () => line('x'))]) {
    f.state.ocrHook = shot => { shot.ocr.lines = lines; };
    const result = await f.host.withTransaction(f.authority('one', { includeOCR: true }), tx => tx.invoke({ operation: 'observe' }));
    assert.equal(result.ocr.lines.length, lines.length);
  }
  const invalid = [
    ocr => { ocr.lines = Array.from({ length: 2049 }, () => line('x')); },
    ocr => { ocr.lines = [line('x'.repeat(150000)), line('y'.repeat(112145))]; },
    ocr => { ocr.lines = [line('x'.repeat(262145))]; },
    ocr => { ocr.complete = true; ocr.truncated = true; },
    ocr => { ocr.lines = [line('')]; },
    ocr => { ocr.lines = [null]; }
  ];
  for (const mutate of invalid) {
    f.state.ocrHook = shot => mutate(shot.ocr);
    await assert.rejects(f.host.withTransaction(f.authority('two', { includeOCR: true }), tx => tx.invoke({ operation: 'observe' })), { code: 'MAC_COMPUTER_OCR_UNSUPPORTED' });
  }
  assert.equal(f.state.input.length, 0); assert.equal(f.state.clients.every(client => client.closed), true);
});
test('passive screenshots work without AX permission and return no active input authority or native identity', async t => {
  const f = fixture(t); f.state.permissions.accessibility = false;
  const result = await f.host.readPassiveObservation(f.passiveAuthority());
  const { observation } = result;
  assert.equal(observation.mode, 'passive'); assert.equal(observation.inputEligible, false);
  assert.equal(observation.passiveObservationId, 'passive:' + observation.observationNonce);
  assert.equal(observation.ocr.imageSha256, observation.imageSha256);
  assert.equal('tree' in observation, false); assert.equal('snapshotId' in observation, false);
  assert.equal(/"(?:pid|frontPid|windowId|processBirth|appHandle)":/.test(JSON.stringify(result)), false);
  assert.equal(f.state.calls.some(call => ['getState', 'screenshot', 'activate', 'show', 'launch', 'typeText', 'pressKey', 'click', 'scroll'].includes(call.method)), false);
  assert.equal(f.state.input.length, 0); assert.equal(f.state.clients.every(client => client.closed), true);
  const capture = f.state.calls.find(call => call.method === 'passiveScreenshot');
  assert.deepEqual(Object.keys(capture.params).sort(), ['appHandle', 'includeOCR', 'observationNonce', 'windowId']);
  assert.equal(capture.options.timeoutMs <= 10000, true);
  assert.equal(f.state.calls.find(call => call.method === 'passiveReadiness').options.timeoutMs <= 1000, true);
  assert.equal(f.state.calls.find(call => call.method === 'getContinuousClock').options.timeoutMs <= 1000, true);
  const approval = f.state.approvals[0];
  assert.equal(approval.args.operation.operation, 'passive_observe'); assert.equal(approval.args.operation.observationNonce, observation.observationNonce);
  const selected = await f.host.selectAppUseTarget(f.passiveAuthority('two'));
  assert.equal('observation' in selected, false); assert.equal(selected.targetIdentity.persistable, true);
  assert.equal(f.state.calls.filter(call => call.method === 'passiveScreenshot').length, 1); assert.equal(f.state.approvals.length, 1);
});
test('passive refuses retained parent list/active snapshots before queuing and explicit release clears them', async t => {
  const f = fixture(t), authority = f.authority(), targets = await f.host.invoke({ operation: 'list' }, authority), targetId = targets.targets[0].targetId;
  await assert.rejects(f.host.readPassiveObservation(f.passiveAuthority()), { code: 'MAC_COMPUTER_RELEASE_REQUIRED' });
  assert.equal(f.state.clients.length, 1); assert.equal(f.state.approvals.length, 0);
  const snapshot = await f.host.invoke({ operation: 'observe', targetId }, authority);
  await assert.rejects(f.host.readPassiveObservation(f.passiveAuthority()), { code: 'MAC_COMPUTER_RELEASE_REQUIRED' });
  await f.host.invoke({ operation: 'release' }, authority); assert.equal(f.state.clients[0].closed, true);
  const { observation } = await f.host.readPassiveObservation(f.passiveAuthority());
  await assert.rejects(f.host.invoke({ operation: 'type', targetId, snapshotId: observation.passiveObservationId, text: 'forbidden' }, authority), { code: 'MAC_COMPUTER_INVALID_ARGS' });
  await assert.rejects(f.host.invoke({ operation: 'type', targetId, snapshotId: snapshot.snapshotId, text: 'stale' }, authority), { code: 'MAC_COMPUTER_TARGET' });
  await assert.rejects(f.host.readPassiveObservation(f.passiveAuthority('two', { passive: { selectTarget: candidates => candidates[0]?.targetId, snapshotId: snapshot.snapshotId } })));
  assert.equal(f.state.input.length, 0);
});
test('passive requires negotiated feature and rejects active IDs/state in native passive responses', async t => {
  const f = fixture(t); delete f.state.features.passiveScreenshot;
  await assert.rejects(f.host.readPassiveObservation(f.passiveAuthority()), { code: 'MAC_COMPUTER_PASSIVE_UNSUPPORTED' });
  assert.equal(f.state.calls.some(call => ['getState', 'screenshot', 'passiveScreenshot'].includes(call.method)), false);
  assert.equal(f.state.approvals.length, 0);
  f.state.features.passiveScreenshot = { supported: true };
  for (const mutate of [shot => { shot.passiveObservationId = 'a'.repeat(32); }, shot => { shot.snapshotId = 'a'.repeat(32); }, shot => { shot.ocr.snapshotId = 'native-snapshot'; }, shot => { shot.provenance.frontPid = 999; }, shot => { shot.provenance.isOnScreen = false; }, shot => { shot.inputEligible = true; }]) {
    f.state.passiveHook = mutate;
    await assert.rejects(f.host.readPassiveObservation(f.passiveAuthority('two')), { code: 'MAC_COMPUTER_NATIVE_RESULT' });
  }
  assert.equal(f.state.input.length, 0); assert.equal(f.state.clients.every(client => client.closed), true);
});
test('active and passive share FIFO while each BOT has at most one cross-mode queued request', async t => {
  const f = fixture(t), activeEntered = deferred(), finish = deferred(), events = [];
  const first = f.host.withTransaction(f.authority(), async () => { events.push('active-one'); activeEntered.resolve(); await finish.promise; }); await activeEntered.promise;
  const second = f.host.readPassiveObservation(f.passiveAuthority('two')).then(result => { events.push('passive-two'); return result; });
  while (f.state.approvals.length < 2) await tick(); await tick();
  await assert.rejects(f.host.withTransaction(f.authority('two', { runId: 'another-parent' }), async () => { events.push('forbidden'); }), { code: 'MAC_COMPUTER_QUEUE_LIMIT' });
  const third = f.host.readPassiveObservation(f.passiveAuthority('three')).then(result => { events.push('passive-three'); return result; });
  while (f.state.approvals.length < 4) await tick(); assert.deepEqual(events, ['active-one']);
  finish.resolve(); await Promise.all([first, second, third]); assert.deepEqual(events, ['active-one', 'passive-two', 'passive-three']);
});
test('passive timeout waits for native request and helper reap before releasing shared lease', async t => {
  const f = fixture(t, { passiveTimeoutMs: 25 }), entered = deferred(), finish = deferred(), closeEntered = deferred(), closeFinish = deferred(), events = [];
  f.state.requestHook = async (method, _params, { signal }) => { if (method === 'passiveScreenshot') { entered.resolve(); await finish.promise; assert.equal(signal.aborted, true); } };
  f.state.closeHook = async client => { if (client === f.state.clients[0]) { closeEntered.resolve(); await closeFinish.promise; } };
  let settled = false;
  const first = f.host.readPassiveObservation(f.passiveAuthority()); first.finally(() => { settled = true; }).catch(() => {}); await entered.promise;
  const second = f.host.withTransaction(f.authority('two'), async tx => { events.push('second entered'); await tx.invoke({ operation: 'observe' }); });
  await new Promise(resolve => setTimeout(resolve, 40)); assert.equal(settled, false); assert.deepEqual(events, []);
  finish.resolve(); await closeEntered.promise; assert.equal(settled, false); assert.deepEqual(events, []);
  closeFinish.resolve(); await assert.rejects(first, { code: 'MAC_COMPUTER_PASSIVE_TIMEOUT' }); await second;
  assert.deepEqual(events, ['second entered']); assert.equal(f.state.clients[0].closed, true);
});
test('passive parent cancel awaits native cleanup, denied approval takes no lease, and cleanup failure fuses', async t => {
  const f = fixture(t), entered = deferred(), finish = deferred(), abort = new AbortController();
  f.state.requestHook = async method => { if (method === 'passiveScreenshot') { entered.resolve(); await finish.promise; } };
  const first = f.host.readPassiveObservation(f.passiveAuthority('one', { signal: abort.signal })); first.catch(() => {}); await entered.promise;
  abort.abort(); let closed = false; const parentClose = f.host.closeTurn({ botId: 'one', runId: 'parent-one' }).then(() => { closed = true; });
  await tick(); assert.equal(closed, false); finish.resolve(); await parentClose; await assert.rejects(first); assert.equal(f.state.clients[0].closed, true);
  f.state.requestHook = null;
  await assert.rejects(f.host.readPassiveObservation(f.passiveAuthority('two', { approve: async () => false })), { code: 'DENIED' });
  await f.host.readPassiveObservation(f.passiveAuthority('three'));
  f.state.closeHook = async () => { throw new Error('reap not proven'); };
  await assert.rejects(f.host.readPassiveObservation(f.passiveAuthority('one')), /cleanup/);
  await assert.rejects(f.host.readPassiveObservation(f.passiveAuthority('two')), { code: 'MAC_COMPUTER_FUSED' });
});
test('manual handoff probes are serial outside FIFO and another BOT can operate while the user switches', async t => {
  const f = fixture(t, { passiveHandoffTestTiming: { budgetMs: 300, intervalMs: 5, rpcTimeoutMs: 100, maxProbes: 4 } }), entered = deferred(), finish = deferred();
  const starts = [], completions = []; let probes = 0;
  f.state.requestHook = async method => { if (method === 'passiveReadiness') { starts.push(performance.now()); if (starts.length === 1) { entered.resolve(); await finish.promise; } } };
  f.state.readinessHook = hint => { probes++; hint.ready = probes === 3; hint.reason = hint.ready ? 'READY' : probes === 1 ? 'FOREGROUND_REQUIRED' : 'OCCLUDED'; completions.push(performance.now()); };
  const passive = f.host.readPassiveObservation(f.passiveAuthority()); await entered.promise;
  let otherEntered = false;
  await f.host.withTransaction(f.authority('two'), async tx => { otherEntered = true; await tx.invoke({ operation: 'observe' }); });
  assert.equal(otherEntered, true); assert.equal(f.state.calls.some(call => call.method === 'passiveScreenshot'), false);
  finish.resolve(); const result = await passive; assert.equal(result.observation.mode, 'passive');
  assert.equal(probes, 3); assert.equal(starts[1] - completions[0] >= 5, true); assert.equal(starts[2] - completions[1] >= 5, true);
  assert.equal(f.state.calls.filter(call => call.method === 'passiveScreenshot').length, 1);
  for (const call of f.state.calls.filter(call => call.method === 'passiveReadiness')) {
    assert.deepEqual(Object.keys(call.params).sort(), ['appHandle', 'observationNonce', 'windowId']); assert.equal(call.options.timeoutMs <= 100, true);
    assert.equal(call.params.observationNonce, result.observation.observationNonce);
  }
  assert.match(f.state.approvals[0].desc, /自行切换/);
});
test('one passive child per BOT is reserved before discovery and spans other runs and plugin generations', async t => {
  const f = fixture(t), entered = deferred(), finish = deferred(), closing = deferred(), close = deferred(); let first = true;
  f.state.requestHook = async method => { if (method === 'getCapabilities' && first) { first = false; entered.resolve(); await finish.promise; } };
  f.state.closeHook = async client => { if (client === f.state.clients[0]) { closing.resolve(); await close.promise; } };
  const pending = f.host.readPassiveObservation(f.passiveAuthority()); pending.catch(() => {}); await entered.promise;
  await assert.rejects(f.host.readPassiveObservation(f.passiveAuthority('one', { runId: 'different-run' })), { code: 'MAC_COMPUTER_PASSIVE_BUSY' });
  assert.equal(f.state.clients.length, 1); f.revoke(); finish.resolve(); await closing.promise;
  await assert.rejects(f.host.readPassiveObservation(f.passiveAuthority('one', { runId: 'new-generation' })), { code: 'MAC_COMPUTER_PASSIVE_BUSY' });
  close.resolve(); await assert.rejects(pending); await f.host.readPassiveObservation(f.passiveAuthority('one', { runId: 'new-generation' }));
  assert.equal(f.state.calls.filter(call => call.method === 'passiveScreenshot').length, 1);
});
test('readiness shape, nonce, target, reasons and clocks fail closed without capturing', async t => {
  const cases = [
    hint => { hint.ready = false; hint.reason = 'WINDOW_UNAVAILABLE'; },
    hint => { hint.observationNonce = 'wrong'; }, hint => { hint.data = 'unexpected pixels'; },
    hint => { hint.ready = true; hint.reason = 'OCCLUDED'; }, hint => { hint.target.pid = 999; },
    hint => { hint.target.authorizationId = 'c'.repeat(64); }, hint => { hint.target.snapshotId = 'active'; },
    hint => { hint.clock.source = 'Date.now'; }, hint => { hint.clock.includesSleep = false; },
    hint => { hint.target.processBirth.seconds = 1000; }
  ];
  for (const mutate of cases) {
    const f = fixture(t); f.state.readinessHook = mutate;
    await assert.rejects(f.host.readPassiveObservation(f.passiveAuthority()));
    assert.equal(f.state.calls.filter(call => call.method === 'passiveReadiness').length, 1);
    assert.equal(f.state.calls.some(call => ['passiveScreenshot', 'getState', 'activate'].includes(call.method)), false);
    assert.equal(f.state.clients.every(client => client.closed), true);
  }
});
test('readiness rejects reboot, helper change, clock regression and process birth change between probes', async t => {
  for (const mutate of [hint => { hint.clock.bootId = 'different'; }, hint => { hint.clock.sessionId = 'different'; },
    hint => { hint.clock.continuousMilliseconds = 999; }, hint => { hint.target.processBirth.microseconds = '26'; }]) {
    const f = fixture(t, { passiveHandoffTestTiming: { budgetMs: 100, intervalMs: 1, maxProbes: 3 } }); let count = 0;
    f.state.readinessHook = hint => { if (++count === 1) { hint.ready = false; hint.reason = 'FOREGROUND_REQUIRED'; } else mutate(hint); };
    await assert.rejects(f.host.readPassiveObservation(f.passiveAuthority()));
    assert.equal(count, 2); assert.equal(f.state.calls.some(call => call.method === 'passiveScreenshot'), false);
  }
});
test('sleep-inclusive native elapsed expiry defeats a READY edge and is rechecked after queued acquisition', async t => {
  const edge = fixture(t, { passiveHandoffTestTiming: { budgetMs: 100, intervalMs: 1, maxProbes: 3 } }); let count = 0;
  edge.state.readinessHook = hint => { if (++count === 1) { hint.ready = false; hint.reason = 'OCCLUDED'; } else hint.clock.continuousMilliseconds = 1100; };
  await assert.rejects(edge.host.readPassiveObservation(edge.passiveAuthority()), { code: 'MAC_COMPUTER_PASSIVE_HANDOFF_TIMEOUT' });
  assert.equal(edge.state.calls.some(call => call.method === 'passiveScreenshot'), false);
  const queued = fixture(t, { passiveHandoffTestTiming: { budgetMs: 100, intervalMs: 1 } }), entered = deferred(), finish = deferred();
  const active = queued.host.withTransaction(queued.authority(), async () => { entered.resolve(); await finish.promise; }); await entered.promise;
  queued.state.clockHook = clock => { clock.continuousMilliseconds = 1100; };
  const passive = queued.host.readPassiveObservation(queued.passiveAuthority('two')); passive.catch(() => {});
  while (!queued.state.calls.some(call => call.method === 'passiveReadiness')) await tick(); await tick(); finish.resolve(); await active;
  await assert.rejects(passive, { code: 'MAC_COMPUTER_PASSIVE_HANDOFF_TIMEOUT' });
  assert.equal(queued.state.calls.some(call => call.method === 'getContinuousClock'), true);
  assert.equal(queued.state.calls.some(call => call.method === 'passiveScreenshot'), false);
});
test('handoff queue deadline removes only its own request and never captures after expiry', async t => {
  const f = fixture(t, { passiveHandoffTestTiming: { budgetMs: 35, intervalMs: 1 } }), entered = deferred(), finish = deferred(), events = [];
  const active = f.host.withTransaction(f.authority(), async () => { entered.resolve(); await finish.promise; }); await entered.promise;
  const passive = f.host.readPassiveObservation(f.passiveAuthority('two')); passive.catch(() => {});
  while (!f.state.calls.some(call => call.method === 'passiveReadiness')) await tick();
  const third = f.host.withTransaction(f.authority('three'), async tx => { events.push('third'); await tx.invoke({ operation: 'observe' }); });
  await assert.rejects(passive, { code: 'MAC_COMPUTER_PASSIVE_HANDOFF_TIMEOUT' }); assert.deepEqual(events, []);
  assert.equal(f.state.calls.some(call => call.method === 'passiveScreenshot'), false);
  finish.resolve(); await Promise.all([active, third]); assert.deepEqual(events, ['third']);
});
test('cancel during readiness waits native completion and reap before freeing the BOT slot', async t => {
  const f = fixture(t), entered = deferred(), finish = deferred(), closing = deferred(), close = deferred(), abort = new AbortController();
  f.state.requestHook = async method => { if (method === 'passiveReadiness') { entered.resolve(); await finish.promise; } };
  f.state.closeHook = async client => { if (client === f.state.clients[0]) { closing.resolve(); await close.promise; } };
  const pending = f.host.readPassiveObservation(f.passiveAuthority('one', { signal: abort.signal })); pending.catch(() => {}); await entered.promise;
  abort.abort(); let settled = false; pending.finally(() => { settled = true; }).catch(() => {}); await tick(); assert.equal(settled, false);
  await assert.rejects(f.host.readPassiveObservation(f.passiveAuthority('one', { runId: 'other' })), { code: 'MAC_COMPUTER_PASSIVE_BUSY' });
  finish.resolve(); await closing.promise; assert.equal(settled, false);
  close.resolve(); await assert.rejects(pending); assert.equal(f.state.calls.some(call => call.method === 'passiveScreenshot'), false);
});
test('handoff bounds probe count and never retries a capture when foreground changes after READY', async t => {
  const f = fixture(t, { passiveHandoffTestTiming: { budgetMs: 100, intervalMs: 1, rpcTimeoutMs: 20, maxProbes: 3 } });
  f.state.readinessHook = hint => { hint.ready = false; hint.reason = 'OCCLUDED'; };
  await assert.rejects(f.host.readPassiveObservation(f.passiveAuthority()), { code: 'MAC_COMPUTER_PASSIVE_HANDOFF_LIMIT' });
  assert.equal(f.state.calls.filter(call => call.method === 'passiveReadiness').length, 3);
  assert.equal(f.state.calls.some(call => call.method === 'passiveScreenshot'), false);
  f.state.readinessHook = null;
  f.state.requestHook = async method => { if (method === 'passiveScreenshot') throw Object.assign(new Error('foreground changed'), { code: 'FOREGROUND_REQUIRED' }); };
  await assert.rejects(f.host.readPassiveObservation(f.passiveAuthority('two')), { code: 'FOREGROUND_REQUIRED' });
  assert.equal(f.state.calls.filter(call => call.method === 'passiveScreenshot').length, 1);
  assert.equal(f.state.calls.some(call => call.method === 'activate'), false);
});
test('readiness capability absence is unsupported and cleanup failure permanently blocks its BOT slot', async t => {
  const f = fixture(t); delete f.state.features.passiveReadiness;
  await assert.rejects(f.host.readPassiveObservation(f.passiveAuthority()), { code: 'MAC_COMPUTER_PASSIVE_UNSUPPORTED' });
  assert.equal(f.state.approvals.length, 0); f.state.features.passiveReadiness = { supported: true };
  f.state.closeHook = async () => { throw new Error('cleanup not proved'); };
  await assert.rejects(f.host.readPassiveObservation(f.passiveAuthority()), /cleanup/);
  await assert.rejects(f.host.readPassiveObservation(f.passiveAuthority('one', { runId: 'other-generation' })), { code: 'MAC_COMPUTER_FUSED' });
  assert.equal(f.host.status().fused, true);
});
test('explicit cancellation while waiting in FIFO closes only that passive child', async t => {
  const f = fixture(t), entered = deferred(), finish = deferred(), abort = new AbortController();
  const owner = f.host.withTransaction(f.authority(), async () => { entered.resolve(); await finish.promise; }); await entered.promise;
  const passive = f.host.readPassiveObservation(f.passiveAuthority('two', { signal: abort.signal })); passive.catch(() => {});
  while (!f.state.calls.some(call => call.method === 'passiveReadiness')) await tick(); await tick();
  abort.abort(); await assert.rejects(passive); assert.equal(f.state.clients[0].closed, false); assert.equal(f.state.clients[1].closed, true);
  assert.equal(f.state.calls.some(call => call.method === 'passiveScreenshot'), false);
  const next = f.host.readPassiveObservation(f.passiveAuthority('three'));
  finish.resolve(); await owner; assert.equal((await next).observation.mode, 'passive');
});
test('binding selector owns the same per-BOT passive slot until cleanup, while another BOT remains free', async t => {
  const f = fixture(t), selecting = deferred(), selected = deferred(), closing = deferred(), close = deferred();
  f.state.closeHook = async client => { if (client === f.state.clients[0]) { closing.resolve(); await close.promise; } };
  const binding = f.host.selectAppUseTarget(f.passiveAuthority('one', { passive: { selectTarget: async candidates => { selecting.resolve(); await selected.promise; return candidates[0].targetId; } } }));
  await selecting.promise;
  await assert.rejects(f.host.readPassiveObservation(f.passiveAuthority('one', { runId: 'different' })), { code: 'MAC_COMPUTER_PASSIVE_BUSY' });
  await assert.rejects(f.host.selectAppUseTarget(f.passiveAuthority('one', { runId: 'different' })), { code: 'MAC_COMPUTER_PASSIVE_BUSY' });
  assert.equal((await f.host.readPassiveObservation(f.passiveAuthority('two'))).observation.mode, 'passive');
  selected.resolve(); await closing.promise;
  await assert.rejects(f.host.readPassiveObservation(f.passiveAuthority()), { code: 'MAC_COMPUTER_PASSIVE_BUSY' });
  close.resolve(); await binding; await f.host.readPassiveObservation(f.passiveAuthority());
});
test('binding-selector cleanup failure keeps the shared slot fused', async t => {
  const f = fixture(t); f.state.closeHook = async () => { throw new Error('selector cleanup failed'); };
  await assert.rejects(f.host.selectAppUseTarget(f.passiveAuthority()), /cleanup/);
  await assert.rejects(f.host.readPassiveObservation(f.passiveAuthority('one', { runId: 'other' })), { code: 'MAC_COMPUTER_FUSED' });
});
const manualTransaction = (f, botId = 'one', operations = [{ operation: 'observe' }], extra = {}) => f.authority(botId, {
  includeOCR: true, transaction: { selectTarget: candidates => candidates[0].targetId, operations, requireManualReadiness: true }, ...extra
});
test('manual active plans join the shared FIFO after ordered approvals and never activate', async t => {
  const f = fixture(t), entered = deferred(), finish = deferred(), events = [];
  const owner = f.host.withTransaction(f.authority('two'), async () => { entered.resolve(); await finish.promise; }); await entered.promise;
  const manual = f.host.withTransaction(manualTransaction(f), async tx => { events.push('manual'); await tx.invoke({ operation: 'observe' }); });
  while (!f.state.calls.some(call => call.method === 'passiveReadiness')) await tick(); await tick();
  const later = f.host.withTransaction(f.authority('three'), async () => { events.push('later'); });
  assert.deepEqual(events, []); finish.resolve(); await Promise.all([owner, manual, later]); assert.deepEqual(events, ['manual', 'later']);
  assert.equal(f.state.calls.some(call => call.method === 'activate'), false);
  const ready = f.state.calls.findIndex(call => call.method === 'passiveReadiness'), activeRead = f.state.calls.findIndex(call => call.method === 'getState');
  assert.equal(ready < activeRead, true); assert.match(f.state.approvals[1].desc, /读取 AX/);
  assert.equal(f.state.approvals[1].args.handoffNonce, f.state.calls[ready].params.observationNonce);
});
test('manual active child shares the passive slot from discovery through cleanup', async t => {
  const f = fixture(t), selecting = deferred(), finish = deferred();
  const context = manualTransaction(f, 'one', [{ operation: 'observe' }]);
  context.transaction.selectTarget = async candidates => { selecting.resolve(); await finish.promise; return candidates[0].targetId; };
  const pending = f.host.withTransaction(context, tx => tx.invoke({ operation: 'observe' })); await selecting.promise;
  await assert.rejects(f.host.selectAppUseTarget(f.passiveAuthority('one', { runId: 'other' })), { code: 'MAC_COMPUTER_PASSIVE_BUSY' });
  await assert.rejects(f.host.withTransaction(manualTransaction(f, 'one', [{ operation: 'observe' }], { runId: 'other' }), () => {}), { code: 'MAC_COMPUTER_PASSIVE_BUSY' });
  finish.resolve(); await pending;
  f.state.closeHook = async () => { throw new Error('active cleanup failed'); };
  await assert.rejects(f.host.withTransaction(manualTransaction(f), tx => tx.invoke({ operation: 'observe' })), /cleanup/);
  await assert.rejects(f.host.readPassiveObservation(f.passiveAuthority()), { code: 'MAC_COMPUTER_FUSED' });
});
test('trusted manual flag rejects WeChat and unknown plan fields while legacy transactions stay unchanged', async t => {
  const f = fixture(t); f.state.bundleId = 'com.tencent.xinWeChat';
  await assert.rejects(f.host.withTransaction(manualTransaction(f), () => {}), { code: 'WECHAT_COMPATIBILITY_UNVERIFIED' });
  assert.equal(f.state.approvals.length, 0); assert.equal(f.state.calls.some(call => call.method === 'passiveReadiness'), false);
  await f.host.withTransaction(f.authority('two'), tx => tx.invoke({ operation: 'observe' }));
  const bad = manualTransaction(f); bad.transaction.requireManualReadiness = 'true'; await assert.rejects(f.host.withTransaction(bad, () => {}));
  const extra = manualTransaction(f); extra.transaction.targetId = 'a'.repeat(32); await assert.rejects(f.host.withTransaction(extra, () => {}));
});
test('observation scope is private, exact PNG/frame/birth authority and expires with its transaction snapshot', async t => {
  const f = fixture(t); let saved, first;
  const operations = [{ operation: 'observe' }, { operation: 'type', text: 'approved' }, { operation: 'observe' }];
  await f.host.withTransaction(manualTransaction(f, 'one', operations), async tx => {
    saved = tx; const before = await tx.invoke({ operation: 'observe' }); first = tx.getObservationScope(before.snapshotId);
    const digest = crypto.createHash('sha256').update(require('../src/desktop-plugin-contract').canonical({ pid: 44, processBirth: f.state.processBirth, authorizationId: f.state.authorizationId, windowId: 7 })).digest('hex');
    assert.deepEqual(first, { schema: 1, windowIdentityDigest: digest, bounds: { x: 20, y: 40, width: 2, height: 1 }, width: 2, height: 1, scaleX: 1, scaleY: 1, imageSha256: before.imageSha256 });
    assert.equal('windowIdentityDigest' in before, false); first.bounds.x = 999; assert.equal(tx.getObservationScope(before.snapshotId).bounds.x, 20);
    await tx.invoke({ operation: 'type', text: 'approved', snapshotId: before.snapshotId }, { dispatchDeadline: performance.now() + 1000 });
    assert.throws(() => tx.getObservationScope(before.snapshotId), { code: 'MAC_COMPUTER_STALE' });
    const after = await tx.invoke({ operation: 'observe' }); assert.equal(tx.getObservationScope(after.snapshotId).imageSha256, before.imageSha256);
  });
  assert.throws(() => saved.getObservationScope('a'.repeat(32)));
  f.state.processBirth.microseconds = '26'; f.state.window.bounds.x = 21; f.state.window.bounds.width = 4; f.state.window.bounds.height = 2;
  await f.host.withTransaction(manualTransaction(f, 'two'), async tx => {
    const shot = await tx.invoke({ operation: 'observe' }), scope = tx.getObservationScope(shot.snapshotId);
    assert.notEqual(scope.windowIdentityDigest, first.windowIdentityDigest); assert.equal(scope.bounds.x, 21); assert.equal(scope.bounds.width, 4); assert.equal(scope.scaleX, 0.5); assert.equal(scope.scaleY, 0.5); assert.equal(scope.imageSha256, first.imageSha256);
  });
  await f.host.withTransaction(f.authority('three'), async tx => { const shot = await tx.invoke({ operation: 'observe' }); assert.throws(() => tx.getObservationScope(shot.snapshotId), { code: 'MAC_COMPUTER_STALE' }); });
});
test('manual inputs require a host dispatch deadline and reject expired or oversized windows with zero input', async t => {
  const f = fixture(t), operations = [{ operation: 'observe' }, { operation: 'key', key: 'Enter' }];
  await f.host.withTransaction(manualTransaction(f, 'one', operations), async tx => {
    const before = await tx.invoke({ operation: 'observe' });
    await assert.rejects(tx.invoke({ operation: 'key', key: 'Enter', snapshotId: before.snapshotId }), { code: 'MAC_COMPUTER_DISPATCH_DEADLINE_REQUIRED' });
    await assert.rejects(tx.invoke({ operation: 'key', key: 'Enter', snapshotId: before.snapshotId }, { dispatchDeadline: performance.now() + 5000 }));
    await assert.rejects(tx.invoke({ operation: 'key', key: 'Enter', snapshotId: before.snapshotId }, { dispatchDeadline: performance.now() - 1 }), error => error.code === 'MAC_COMPUTER_DISPATCH_DEADLINE' && error.actionApplied === false);
  });
  assert.equal(f.state.input.length, 0);
});
test('deadline consumed by a guard prevents input and late native input remains unknown without retry', async t => {
  const before = fixture(t), operations = [{ operation: 'observe' }, { operation: 'type', text: 'approved' }];
  let delay = false;
  await before.host.withTransaction(manualTransaction(before, 'one', operations, { guard: async () => { if (delay) { delay = false; await new Promise(resolve => setTimeout(resolve, 15)); } } }), async tx => {
    const shot = await tx.invoke({ operation: 'observe' }); delay = true;
    await assert.rejects(tx.invoke({ operation: 'type', text: 'approved', snapshotId: shot.snapshotId }, { dispatchDeadline: performance.now() + 5 }), error => error.code === 'MAC_COMPUTER_DISPATCH_DEADLINE' && error.actionApplied === false);
  });
  assert.equal(before.state.input.length, 0);
  const after = fixture(t);
  after.state.requestHook = async method => { if (method === 'typeText') await new Promise(resolve => setTimeout(resolve, 15)); };
  await assert.rejects(after.host.withTransaction(manualTransaction(after, 'one', operations), async tx => {
    const shot = await tx.invoke({ operation: 'observe' }); await tx.invoke({ operation: 'type', text: 'approved', snapshotId: shot.snapshotId }, { dispatchDeadline: performance.now() + 5 });
  }), error => error.code === 'MAC_COMPUTER_DISPATCH_DEADLINE' && error.actionApplied === true && error.resultStatus === 'unknown');
  assert.equal(after.state.input.length, 1); const inputCall = after.state.calls.find(call => call.method === 'typeText'); assert.equal(inputCall.options.timeoutMs <= 5, true);
});

test('pure clock child makes one clock RPC without capabilities, lease or permission checks and waits close', async t => {
  const f = fixture(t), entered = deferred(), release = deferred(), closing = deferred(), closed = deferred();
  const active = f.host.withTransaction(f.authority('one'), async () => { entered.resolve(); await release.promise; }); await entered.promise;
  f.state.permissions = { accessibility: false, screenRecording: false };
  const before = f.state.calls.length;
  f.state.closeHook = async client => { if (client === f.state.clients[1]) { closing.resolve(); await closed.promise; } };
  let done = false;
  const clock = f.host.readContinuousClock(f.authority('two')).then(value => { done = true; return value; });
  await closing.promise; assert.equal(done, false);
  assert.deepEqual(f.state.calls.slice(before).map(call => call.method), ['getContinuousClock']);
  assert.equal(f.state.calls.at(-1).options.timeoutMs <= 1000, true);
  closed.resolve(); assert.equal((await clock).includesSleep, true); assert.equal(f.state.clients[1].closed, true);
  assert.equal(f.state.clients[0].closed, false); release.resolve(); await active;
});
test('clock startup and operation deadline never return before startup and native cleanup finish', async t => {
  const f = fixture(t, { clockOperationTestTimeoutMs: 15 }), started = deferred(), startDone = deferred(), closing = deferred(), closeDone = deferred();
  f.state.startHook = async () => { started.resolve(); await startDone.promise; };
  f.state.closeHook = async () => { closing.resolve(); await closeDone.promise; };
  let settled = false; const result = f.host.readContinuousClock(f.authority()).finally(() => { settled = true; }); result.catch(() => {});
  await started.promise; await new Promise(resolve => setTimeout(resolve, 25)); assert.equal(settled, false);
  startDone.resolve(); await closing.promise; assert.equal(settled, false); assert.equal(f.state.calls.length, 0);
  closeDone.resolve(); await assert.rejects(result, { code: 'MAC_COMPUTER_CLOCK_TIMEOUT' });
});
test('parent clock cancellation drains owned pending RPC and close; failed cleanup fuses even without a lease', async t => {
  const f = fixture(t), entered = deferred(), finish = deferred(), closing = deferred(), closeDone = deferred();
  f.state.requestHook = async method => { if (method === 'getContinuousClock') { entered.resolve(); await finish.promise; } };
  f.state.closeHook = async () => { closing.resolve(); await closeDone.promise; };
  const result = f.host.readContinuousClock(f.authority()); result.catch(() => {}); await entered.promise;
  let stopped = false; const stop = f.host.closeTurn({ botId: 'one', runId: 'parent-one' }).then(() => { stopped = true; });
  await tick(); assert.equal(stopped, false); finish.resolve(); await closing.promise; assert.equal(stopped, false);
  closeDone.resolve(); await stop; await assert.rejects(result); assert.equal(f.state.clients[0].closed, true);
  f.state.closeHook = async () => { throw Object.assign(new Error('clock cleanup unknown'), { code: 'NATIVE_CLEANUP_TIMEOUT' }); };
  await assert.rejects(f.host.readContinuousClock(f.authority()), { code: 'NATIVE_CLEANUP_TIMEOUT' });
  assert.equal(f.host.status().fused, true);
  await assert.rejects(f.host.readContinuousClock(f.authority()), { code: 'MAC_COMPUTER_FUSED' });
});
test('watch capture returns a private pin and exact scope only after close; continuation never chooses or lists replacement apps', async t => {
  const f = fixture(t), authority = watchAuthority(f);
  const first = await f.host.readPassiveObservation(authority);
  assert.equal(Object.isFrozen(first.pinnedTarget), true);
  assert.deepEqual(Object.keys(first.pinnedTarget), []);
  assert.equal(first.passiveScope.windowIdentityDigest.length, 64);
  assert.equal(first.passiveScope.imageSha256, first.observation.imageSha256);
  assert.deepEqual(first.passiveScope.bounds, f.state.window.bounds);
  assert.equal(first.passiveScope.captureClockBefore.bootId, 'boot-fixture');
  assert.equal(first.passiveScope.captureClockAfter.sessionId, first.passiveScope.captureClockBefore.sessionId);
  assert.equal(f.state.clients[0].closed, true);
  assert.equal('pinnedTarget' in first.observation || 'passiveScope' in first.observation || 'snapshotId' in first.observation, false);
  const before = f.state.calls.length;
  f.state.window.title = 'same owned window, changed title';
  const continuation = { ...authority, passive: { watch: { ...authority.passive.watch, immediateReadiness: true, pinnedTarget: first.pinnedTarget } } };
  const next = await f.host.readPassiveObservation(continuation);
  assert.equal(next.pinnedTarget, first.pinnedTarget); assert.equal(next.passiveScope.windowIdentityDigest, first.passiveScope.windowIdentityDigest);
  assert.equal(f.state.calls.slice(before).some(call => call.method === 'listApps'), false);
  assert.equal(f.state.calls.some(call => ['getState', 'activate', 'click', 'typeText', 'pressKey', 'scroll'].includes(call.method)), false);
  await assert.rejects(f.host.readPassiveObservation({ ...continuation, passive: { ...continuation.passive, selectTarget() { assert.fail('no chooser'); } } }));
  assert.deepEqual(f.host.releasePassiveTarget({ ...authority, signal: AbortSignal.abort() }, first.pinnedTarget), { released: true });
  await assert.rejects(f.host.readPassiveObservation(continuation), { code: 'APP_USE_WATCH_TARGET_INVALID' });
});
test('private passive pins reject copies, cross owner/run/revision, generation and changed process birth', async t => {
  const f = fixture(t), authority = watchAuthority(f), first = await f.host.readPassiveObservation(authority);
  const next = (pin = first.pinnedTarget, extra = {}) => ({ ...authority, ...extra, passive: { watch: { ...authority.passive.watch, pinnedTarget: pin, immediateReadiness: true } } });
  for (const candidate of [next({}), next({ wrapped: first.pinnedTarget }), next(first.pinnedTarget, { botId: 'two' }), next(first.pinnedTarget, { runId: 'other' }), next(first.pinnedTarget, { bindingRevision: 2 })]) {
    const count = f.state.calls.length; await assert.rejects(f.host.readPassiveObservation(candidate), { code: 'APP_USE_WATCH_TARGET_INVALID' }); assert.equal(f.state.calls.length, count);
  }
  f.state.processBirth.seconds = '1001';
  await assert.rejects(f.host.readPassiveObservation(next()), { code: 'MAC_COMPUTER_NATIVE_RESULT' });
  assert.equal(f.state.calls.filter(call => call.method === 'passiveScreenshot').length, 1);
  f.revoke(); await assert.rejects(f.host.readPassiveObservation(next()), { code: 'APP_USE_WATCH_TARGET_INVALID' });
});
test('watch immediate foreground/occlusion and known lease contention pause without capture or retry', async t => {
  const f = fixture(t);
  for (const reason of ['FOREGROUND_REQUIRED', 'OCCLUDED']) {
    f.state.readinessHook = hint => { hint.ready = false; hint.reason = reason; };
    const before = f.state.calls.length;
    await assert.rejects(f.host.readPassiveObservation(watchAuthority(f, 'one', { immediateReadiness: true })), error => error.code === 'APP_USE_WATCH_PAUSED' && error.reason === reason);
    assert.equal(f.state.calls.slice(before).filter(call => call.method === 'passiveReadiness').length, 1);
  }
  f.state.readinessHook = null;
  const entered = deferred(), release = deferred();
  const active = f.host.withTransaction(f.authority('two'), async () => { entered.resolve(); await release.promise; }); await entered.promise;
  await assert.rejects(f.host.readPassiveObservation(watchAuthority(f)), error => error.code === 'APP_USE_WATCH_PAUSED' && error.reason === 'MAC_BUSY');
  assert.equal(f.state.calls.some(call => call.method === 'passiveScreenshot'), false);
  release.resolve(); await active;
});
test('watch deadline/boot/clock-regression fail closed and parent close invalidates the original pin', async t => {
  const f = fixture(t), authority = watchAuthority(f), first = await f.host.readPassiveObservation(authority);
  const next = { ...authority, passive: { watch: { ...authority.passive.watch, pinnedTarget: first.pinnedTarget, immediateReadiness: true } } };
  await f.host.closeTurn({ botId: 'one', runId: 'parent-one' });
  await assert.rejects(f.host.readPassiveObservation(next), { code: 'APP_USE_WATCH_TARGET_INVALID' });
  f.state.clockHook = clock => { clock.continuousMilliseconds = 2000; };
  await assert.rejects(f.host.readPassiveObservation(watchAuthority(f, 'one', { deadline: 2000 })), { code: 'APP_USE_WATCH_EXPIRED' });
  f.state.clockHook = clock => { clock.bootId = 'other-boot'; };
  await assert.rejects(f.host.readPassiveObservation(watchAuthority(f)), { code: 'APP_USE_WATCH_CLOCK_INVALID' });
  f.state.clockHook = clock => { clock.continuousMilliseconds = 999; };
  // The readiness sample is 1000, so the following pre-FIFO clock regresses.
  await assert.rejects(f.host.readPassiveObservation(watchAuthority(f)), { code: 'APP_USE_WATCH_CLOCK_INVALID' });
  assert.equal(f.state.calls.filter(call => call.method === 'passiveScreenshot').length, 1);
});

test('watch admission race stays FIFO and rechecks sleep-inclusive deadline after the queue', async t => {
  const f = fixture(t), atAdmission = deferred(), admit = deferred(), entered = deferred(), release = deferred();
  let clockCalls = 0, postClockGuards = 0;
  f.state.clockHook = clock => { clockCalls++; if (clockCalls >= 3) clock.continuousMilliseconds = 100000; };
  const watch = watchAuthority(f, 'one', {}, { guard: async () => {
    // After the pre-FIFO clock returned: one request postflight guard, then the
    // explicit admission guard. Allow another BOT to acquire in that interval.
    if (clockCalls === 2 && ++postClockGuards === 2) { atAdmission.resolve(); await admit.promise; }
  } });
  const result = f.host.readPassiveObservation(watch); result.catch(() => {}); await atAdmission.promise;
  const active = f.host.withTransaction(f.authority('two'), async () => { entered.resolve(); await release.promise; }); await entered.promise;
  admit.resolve(); await tick();
  assert.equal(f.state.calls.some(call => call.method === 'passiveScreenshot'), false);
  release.resolve(); await active;
  await assert.rejects(result, { code: 'APP_USE_WATCH_EXPIRED' });
  assert.equal(f.state.calls.some(call => call.method === 'passiveScreenshot'), false);
});
test('watch missing original window never selects a replacement and pure clock rejects malformed receipt', async t => {
  const f = fixture(t), authority = watchAuthority(f), first = await f.host.readPassiveObservation(authority);
  f.state.window.windowId = 8;
  await assert.rejects(f.host.readPassiveObservation({ ...authority, passive: { watch: { ...authority.passive.watch, pinnedTarget: first.pinnedTarget, immediateReadiness: true } } }), { code: 'APP_USE_WATCH_TARGET_INVALID' });
  assert.equal(f.state.calls.filter(call => call.method === 'passiveScreenshot').length, 1);
  f.state.clockHook = clock => { clock.extra = 'untrusted'; };
  await assert.rejects(f.host.readContinuousClock(f.authority()), { code: 'MAC_COMPUTER_CLOCK_UNSUPPORTED' });
  assert.equal(f.state.clients.at(-1).closed, true);
});

test('pinned birth remains fixed across a new approval and a failed watch cleanup remains fused', async t => {
  const f = fixture(t), authority = watchAuthority(f), first = await f.host.readPassiveObservation(authority);
  const continuation = { ...authority, passive: { watch: { ...authority.passive.watch, pinnedTarget: first.pinnedTarget, immediateReadiness: true } },
    approve: async () => { f.state.processBirth.seconds = '1001'; return { ok: true }; } };
  await assert.rejects(f.host.readPassiveObservation(continuation), { code: 'MAC_COMPUTER_NATIVE_RESULT' });
  assert.equal(f.state.calls.filter(call => call.method === 'passiveScreenshot').length, 1);
  f.state.closeHook = async () => { throw Object.assign(new Error('watch cleanup unknown'), { code: 'NATIVE_CLEANUP_TIMEOUT' }); };
  await assert.rejects(f.host.readPassiveObservation(watchAuthority(f)), { code: 'NATIVE_CLEANUP_TIMEOUT' });
  assert.equal(f.host.status().fused, true);
  await assert.rejects(f.host.readPassiveObservation(watchAuthority(f)), { code: 'MAC_COMPUTER_FUSED' });
});

test('clock children reserve the shared BOT slot before startup across runs without blocking other BOT clocks', async t => {
  const f = fixture(t), started = deferred(), finish = deferred();
  f.state.startHook = async client => { if (client === f.state.clients[0]) { started.resolve(); await finish.promise; } };
  const clock = f.host.readContinuousClock(f.authority()); await started.promise;
  await assert.rejects(f.host.readContinuousClock(f.authority('one', { runId: 'another-run' })), { code: 'MAC_COMPUTER_PASSIVE_BUSY' });
  await assert.rejects(f.host.readPassiveObservation(watchAuthority(f)), { code: 'MAC_COMPUTER_PASSIVE_BUSY' });
  assert.equal((await f.host.readContinuousClock(f.authority('two'))).bootId, 'boot-fixture');
  finish.resolve(); await clock;
});

test('watch-only options are strict and cannot smuggle a null pin or malformed watch into ordinary reads', async t => {
  const f = fixture(t);
  for (const watch of [false, null, [], { deadline: 2000, minimumClock: 0, bootId: 'boot-fixture', immediateReadiness: true, extra: true }]) {
    await assert.rejects(f.host.readPassiveObservation(f.passiveAuthority('one', { bindingId: 'binding-one', bindingRevision: 1, passive: { selectTarget: () => null, watch } })));
  }
  await assert.rejects(f.host.readPassiveObservation({ ...watchAuthority(f), passive: { watch: { deadline: 2000, minimumClock: 0, bootId: 'boot-fixture', immediateReadiness: true, pinnedTarget: null } } }), { code: 'APP_USE_WATCH_TARGET_INVALID' });
  assert.equal(f.state.clients.length, 0);
});

test('pure clock/watch helper SHA gate is pre-start, snapshotted and independent of ordinary passive reads', async t => {
  const denied = fixture(t, { approvedPureClockHelperHashes: [] });
  await assert.rejects(denied.host.readContinuousClock(denied.authority()), { code: 'APP_USE_WATCH_NATIVE_UNVERIFIED' });
  await assert.rejects(denied.host.readPassiveObservation(watchAuthority(denied)), { code: 'APP_USE_WATCH_NATIVE_UNVERIFIED' });
  assert.equal(denied.state.clients.length, 0); assert.equal(denied.state.calls.length, 0);
  assert.equal((await denied.host.readPassiveObservation(denied.passiveAuthority())).observation.mode, 'passive');
  const hashes = ['f'.repeat(64)], allowed = fixture(t, { approvedPureClockHelperHashes: hashes });
  hashes.splice(0, 1, 'e'.repeat(64));
  assert.equal((await allowed.host.readContinuousClock(allowed.authority())).includesSleep, true);
  allowed.changeHelperHash('e'.repeat(64));
  const clients = allowed.state.clients.length;
  await assert.rejects(allowed.host.readContinuousClock(allowed.authority()), { code: 'APP_USE_WATCH_NATIVE_UNVERIFIED' });
  assert.equal(allowed.state.clients.length, clients);
  const changed = fixture(t); let checks = 0;
  changed.state.verifyHook = () => { if (++checks === 2) throw Object.assign(new Error('sealed bytes changed'), { code: 'DESKTOP_PLUGIN_HELPER' }); };
  await assert.rejects(changed.host.readContinuousClock(changed.authority()), { code: 'DESKTOP_PLUGIN_HELPER' });
  assert.equal(changed.state.clients.length, 0);
});
test('watch minimumClock rejects cross-child regression before approval or capture and capture clocks retain full native schema', async t => {
  const f = fixture(t);
  await assert.rejects(f.host.readPassiveObservation(watchAuthority(f, 'one', { minimumClock: 1001 })), { code: 'APP_USE_WATCH_CLOCK_INVALID' });
  assert.equal(f.state.approvals.length, 0); assert.equal(f.state.calls.some(call => call.method === 'passiveScreenshot'), false);
  const baseline = await f.host.readPassiveObservation(watchAuthority(f, 'one', { minimumClock: 1000 }));
  for (const key of ['captureClockBefore', 'captureClockAfter']) assert.deepEqual(Object.keys(baseline.passiveScope[key]).sort(), ['bootId', 'continuousMilliseconds', 'includesSleep', 'sessionId', 'source']);
  const pin = baseline.pinnedTarget;
  const authority = watchAuthority(f, 'one', { minimumClock: 1001, pinnedTarget: pin, immediateReadiness: true }); delete authority.passive.selectTarget;
  await assert.rejects(f.host.readPassiveObservation(authority), { code: 'APP_USE_WATCH_CLOCK_INVALID' });
  assert.equal(f.state.calls.filter(call => call.method === 'passiveScreenshot').length, 1);
});
test('hung clock startup reports finite failure, retains exact child/client/cleanup for explicit retry, and never auto unfuses or dispatches late', async t => {
  const f = fixture(t, { clockOperationTestTimeoutMs: 15, clockCleanupReportTestTimeoutMs: 20 });
  const entered = deferred(), startDone = deferred(), closeDone = deferred(); let closes = 0;
  f.state.startHook = async () => { entered.resolve(); await startDone.promise; };
  f.state.closeHook = async () => { closes++; await closeDone.promise; };
  const result = f.host.readContinuousClock(f.authority()); result.catch(() => {}); await entered.promise;
  await assert.rejects(result, error => error.code === 'NATIVE_CLEANUP_TIMEOUT' && error.cleanupConfirmed === false);
  assert.equal(f.state.clients.length, 1); assert.equal(f.state.clients[0].closed, false); assert.equal(closes, 1);
  assert.equal(f.host.status().fused, true); assert.equal(f.host.busy, true);
  await assert.rejects(f.host.readContinuousClock(f.authority('two')), { code: 'MAC_COMPUTER_FUSED' });
  await assert.rejects(f.host.invoke({ operation: 'list' }, f.authority('two')), { code: 'MAC_COMPUTER_FUSED' });
  await assert.rejects(f.host.closeTurn({ botId: 'one', runId: 'parent-one' }), error => error.code === 'NATIVE_CLEANUP_TIMEOUT' && error.cleanupConfirmed === false);
  assert.equal(closes, 1); assert.equal(f.state.clients.length, 1);
  closeDone.resolve(); startDone.resolve(); await tick(); await tick();
  await f.host.closeTurn({ botId: 'one', runId: 'parent-one' });
  assert.equal(f.state.clients[0].closed, true); assert.equal(closes, 1);
  assert.equal(f.state.calls.length, 0); assert.equal(f.host.status().fused, true);
  await assert.rejects(f.host.readContinuousClock(f.authority()), { code: 'MAC_COMPUTER_FUSED' });
});
test('clock host-entry deadline also retains blocked broker work and forbids a late native start', async t => {
  const f = fixture(t, { clockOperationTestTimeoutMs: 15, clockCleanupReportTestTimeoutMs: 20 }), entered = deferred(), release = deferred();
  f.state.serviceInvokeHook = async input => { if (input.operation === 'status') { entered.resolve(); await release.promise; } };
  const result = f.host.readContinuousClock(f.authority()); result.catch(() => {}); await entered.promise;
  await assert.rejects(result, error => error.code === 'NATIVE_CLEANUP_TIMEOUT' && error.cleanupConfirmed === false);
  assert.equal(f.state.clients.length, 0);
  await assert.rejects(f.host.closeTurn({ botId: 'one', runId: 'parent-one' }), { code: 'NATIVE_CLEANUP_TIMEOUT' });
  release.resolve(); await tick(); await tick();
  await f.host.closeTurn({ botId: 'one', runId: 'parent-one' });
  assert.equal(f.state.clients.length, 0); assert.equal(f.host.status().fused, true);
});

test('core support lists only both verified pure helpers and denies the actual old v7 hash before startup', async t => {
  const { PURE_CLOCK_HELPER_SHA256 } = require('../src/app-use-native-support');
  assert.equal(Object.isFrozen(PURE_CLOCK_HELPER_SHA256), true);
  assert.deepEqual(PURE_CLOCK_HELPER_SHA256, [
    '00bba08aef1de844b13b8f0b41694499988b7c7f98ad420df1525d627e1fa2f8',
    'e9dc41a00d2b1c3ceb11958d6ee0569708dbeddf2d424d1b15b173c3d17f732d'
  ]);
  const f = fixture(t, { useDefaultSupport: true });
  f.changeHelperHash('d708571bc43023d68199839c9a6e4304a282adb6f420ec3bd3f07e765d26d211');
  await assert.rejects(f.host.readContinuousClock(f.authority()), { code: 'APP_USE_WATCH_NATIVE_UNVERIFIED' });
  await assert.rejects(f.host.readPassiveObservation(watchAuthority(f)), { code: 'APP_USE_WATCH_NATIVE_UNVERIFIED' });
  assert.equal(f.state.clients.length, 0);
  for (const reviewed of PURE_CLOCK_HELPER_SHA256) {
    f.changeHelperHash(reviewed);
    assert.equal((await f.host.readContinuousClock(f.authority())).source, 'mach_continuous_time');
  }
});

test('EOF cleanup timeout reports failure without a healthy clock and retries only the original cleanup', async t => {
  const f = fixture(t, { clockCleanupReportTestTimeoutMs: 15 }), closing = deferred(), done = deferred(); let closes = 0;
  f.state.closeHook = async () => { closes++; closing.resolve(); await done.promise; };
  const result = f.host.readContinuousClock(f.authority()); result.catch(() => {}); await closing.promise;
  await assert.rejects(result, error => error.code === 'NATIVE_CLEANUP_TIMEOUT' && error.cleanupConfirmed === false);
  assert.equal(f.state.calls.filter(call => call.method === 'getContinuousClock').length, 1);
  await assert.rejects(f.host.closeTurn({ botId: 'one', runId: 'parent-one' }), { code: 'NATIVE_CLEANUP_TIMEOUT' });
  assert.equal(closes, 1);
  done.resolve(); await tick(); await tick();
  await f.host.closeTurn({ botId: 'one', runId: 'parent-one' });
  assert.equal(closes, 1); assert.equal(f.host.status().fused, true);
});
test('generation revocation during clock startup cannot issue a late native RPC', async t => {
  const f = fixture(t), started = deferred(), done = deferred();
  f.state.startHook = async () => { started.resolve(); await done.promise; };
  const result = f.host.readContinuousClock(f.authority()); result.catch(() => {}); await started.promise;
  f.revoke(); done.resolve(); await assert.rejects(result);
  assert.equal(f.state.calls.length, 0); assert.equal(f.state.clients[0].closed, true);
});
test('failed passive and active child cleanup remains indexed so explicit parent close retries the same retained client', async t => {
  for (const mode of ['passive', 'active']) {
    const f = fixture(t); let allowClose = false, closes = 0;
    f.state.closeHook = async () => { closes++; if (!allowClose) throw Object.assign(new Error('same child cleanup unknown'), { code: 'NATIVE_CLEANUP_TIMEOUT' }); };
    const result = mode === 'passive' ? f.host.readPassiveObservation(watchAuthority(f)) : f.host.withTransaction(f.authority(), tx => tx.invoke({ operation: 'observe' }));
    await assert.rejects(result, { code: 'NATIVE_CLEANUP_TIMEOUT' });
    const clients = f.state.clients.length, inputs = f.state.input.length, nativeCalls = f.state.calls.length;
    await assert.rejects(f.host.closeTurn({ botId: 'one', runId: 'parent-one' }), { code: 'NATIVE_CLEANUP_TIMEOUT' });
    assert.equal(closes >= 2, true); assert.equal(f.state.clients.length, clients);
    allowClose = true;
    await f.host.closeTurn({ botId: 'one', runId: 'parent-one' });
    assert.equal(f.state.clients.every(client => client.closed), true);
    assert.equal(f.state.calls.length, nativeCalls); assert.equal(f.state.input.length, inputs);
    assert.equal(f.host.status().fused, true);
    await assert.rejects(f.host.readContinuousClock(f.authority()), { code: 'MAC_COMPUTER_FUSED' });
  }
});

const structuredRaw = require('./fixtures/mac-computer-structured-evidence.cjs');
function structuredFixture(t, options = {}) {
  const f = fixture(t, options);
  f.state.features.structuredAXEvidence = { schema: 1, supported: true, hostOnly: true };
  f.state.stateHook = (value, params) => { if (params.includeStructuredEvidence) value.structuredEvidence = structuredRaw({ appHandle: value.appHandle, snapshotId: value.snapshotId, processBirth: f.state.processBirth, authorizationId: f.state.authorizationId, bounds: f.state.window.bounds }); };
  const authority = f.authority(); authority.transaction.requireManualReadiness = true;
  return { ...f, semanticAuthority: authority };
}
test('structured evidence production default denies unknown helper despite feature and raw options cannot opt in', async t => {
  const { STRUCTURED_AX_HELPER_SHA256 } = require('../src/app-use-native-support');
  assert.deepEqual(STRUCTURED_AX_HELPER_SHA256, []); assert(Object.isFrozen(STRUCTURED_AX_HELPER_SHA256));
  const f = structuredFixture(t); f.semanticAuthority.includeStructuredEvidence = true;
  await f.host.withTransaction(f.semanticAuthority, async tx => {
    await assert.rejects(tx.observeSemanticEvidence(), { code: 'MAC_COMPUTER_STRUCTURED_EVIDENCE_UNSUPPORTED' });
    const ordinary = await tx.invoke({ operation: 'observe' }); assert.equal('structuredEvidence' in ordinary, false);
  });
  assert.equal(f.state.calls.some(c => c.params.includeStructuredEvidence), false); assert.equal(f.state.input.length, 0);
});
test('private structured observer consumes one approved observe through broker and binds native A/B provenance after cleanup', async t => {
  const support = ['f'.repeat(64)], f = structuredFixture(t, { approvedStructuredEvidenceHelperHashes: support }); support[0] = 'e'.repeat(64);
  let pluginObserve = 0;
  f.state.serviceInvokeHook = (input, context) => { assert.equal(Object.getOwnPropertySymbols(input).length, 0); assert.equal(Object.getOwnPropertySymbols(context).length, 0); assert.deepEqual(Object.keys(context.scope).sort(), ['botId', 'jobId', 'runId']); if (input.operation === 'observe') { pluginObserve++; assert.deepEqual(Object.keys(input).sort(), ['operation', 'targetId']); } };
  const value = await f.host.withTransaction(f.semanticAuthority, async tx => { const result = await tx.observeSemanticEvidence(); await assert.rejects(tx.observeSemanticEvidence(), { code: 'MAC_COMPUTER_APPROVAL' }); return result; });
  assert.equal(pluginObserve, 2); // The second broker call cannot consume an additional approved observe.
  assert.equal(f.state.approvals.length, 1); assert.equal(f.state.approvals[0].args.operation.operation, 'observe');
  assert.equal(value.observation.ocr.observationNonce, value.observation.observationNonce);
  assert.equal('structuredEvidence' in value.observation, false); assert.equal(value.structuredEvidence.snapshotId, value.scope.structuredEvidence.afterSnapshotId);
  assert.notEqual(value.scope.structuredEvidence.beforeSnapshotId, value.scope.structuredEvidence.afterSnapshotId);
  assert.equal(value.scope.nativeProvenance.helperSha256, 'f'.repeat(64)); assert.equal(value.scope.nativeProvenance.sessionId, value.structuredEvidence.sessionId);
  assert.deepEqual(value.scope.nativeProvenance.processBirth, value.structuredEvidence.target.processBirth); assert.equal(value.scope.nativeProvenance.authorizationId, value.structuredEvidence.windowEvidence.authorizationId);
  assert.equal(value.scope.imageSha256, value.observation.imageSha256); assert.equal(value.scope.stateEvidence.window.onCurrentSpace, true);
  assert.equal(f.state.calls.filter(c => c.method === 'getState' && c.params.includeStructuredEvidence).length, 2); assert.equal(f.state.clients.every(c => c.closed), true);
});
test('reviewed hash with missing or incompatible optional feature sends no new getState field', async t => {
  for (const feature of [undefined, { schema: 2, supported: true, hostOnly: true }, { schema: 1, supported: true, hostOnly: false }]) {
    const f = structuredFixture(t, { approvedStructuredEvidenceHelperHashes: ['f'.repeat(64)] }); f.state.features.structuredAXEvidence = feature;
    await assert.rejects(f.host.withTransaction(f.semanticAuthority, tx => tx.observeSemanticEvidence()), { code: 'MAC_COMPUTER_STRUCTURED_EVIDENCE_UNSUPPORTED' });
    assert.equal(f.state.calls.some(c => c.params.includeStructuredEvidence), false); assert.equal(f.state.clients.every(c => c.closed), true);
  }
});
test('raw status drift with unchanged formatted tree between A and B rejects the semantic observation', async t => {
  const f = structuredFixture(t, { approvedStructuredEvidenceHelperHashes: ['f'.repeat(64)] }), project = f.state.stateHook; let reads = 0;
  f.state.stateHook = (value, params) => { project(value, params); if (params.includeStructuredEvidence && ++reads === 2) value.structuredEvidence.nodes[0].attributes.AXTitle.status = 'no_value'; };
  await assert.rejects(f.host.withTransaction(f.semanticAuthority, tx => tx.observeSemanticEvidence()), { code: 'MAC_COMPUTER_STALE' });
  assert.equal(f.state.input.length, 0); assert.equal(f.state.clients.every(c => c.closed), true);
});
test('input rechecks raw composition, visible-child membership and read status without a private marker', async t => {
  for (const mutate of [r => { r.nodes[0].attributes.AXTextInputMarkedRange = { status: 'value', type: 'range', value: { location: '0', length: '1' } }; }, r => { r.nodes[0].attributes.AXVisibleChildren = { status: 'value', type: 'element_array', value: [] }; }, r => { r.nodes[0].attributes.AXEnabled = { status: 'read_error', errorCode: -25205 }; }]) {
    const f = structuredFixture(t, { approvedStructuredEvidenceHelperHashes: ['f'.repeat(64)] }), project = f.state.stateHook; let reads = 0;
    f.semanticAuthority.transaction.operations.push({ operation: 'key', key: 'Enter' });
    f.state.stateHook = (value, params) => { project(value, params); if (params.includeStructuredEvidence && ++reads === 3) mutate(value.structuredEvidence); };
    await assert.rejects(f.host.withTransaction(f.semanticAuthority, async tx => { const { observation } = await tx.observeSemanticEvidence(); await tx.invoke({ operation: 'key', snapshotId: observation.snapshotId, key: 'Enter' }, { dispatchDeadline: performance.now() + 1000 }); }), { code: 'MAC_COMPUTER_STALE' });
    assert.equal(f.state.input.length, 0); assert.equal(reads, 3);
  }
});
test('stable semantic observation retains independent key path and snapshot is consumed', async t => {
  const f = structuredFixture(t, { approvedStructuredEvidenceHelperHashes: ['f'.repeat(64)] });
  f.semanticAuthority.transaction.operations.push({ operation: 'key', key: 'Enter' });
  await f.host.withTransaction(f.semanticAuthority, async tx => { const { observation, scope } = await tx.observeSemanticEvidence(); assert.deepEqual(tx.getObservationScope(observation.snapshotId), scope); await tx.invoke({ operation: 'key', snapshotId: observation.snapshotId, key: 'Enter' }, { dispatchDeadline: performance.now() + 1000 }); await assert.rejects(tx.invoke({ operation: 'key', snapshotId: observation.snapshotId, key: 'Enter' }, { dispatchDeadline: performance.now() + 1000 }), { code: 'MAC_COMPUTER_STALE' }); });
  assert.equal(f.state.input.length, 1); assert.equal(f.state.input[0].method, 'pressKey'); assert.equal(f.state.calls.filter(c => c.method === 'getState' && c.params.includeStructuredEvidence).length, 3);
});
test('semantic evidence rejects wrong native snapshot, birth, session and window authorization before capture', async t => {
  for (const mutate of [r => { r.snapshotId = 'wrong'; }, r => { r.target.processBirth.microseconds = '26'; }, r => { r.sessionId = 'other'; }, r => { r.windowEvidence.authorizationId = 'c'.repeat(64); }]) {
    const f = structuredFixture(t, { approvedStructuredEvidenceHelperHashes: ['f'.repeat(64)] }), project = f.state.stateHook;
    f.state.stateHook = (value, params) => { project(value, params); if (params.includeStructuredEvidence) mutate(value.structuredEvidence); };
    await assert.rejects(f.host.withTransaction(f.semanticAuthority, tx => tx.observeSemanticEvidence()), { code: 'MAC_COMPUTER_STRUCTURED_EVIDENCE_INVALID' });
    assert.equal(f.state.calls.some(c => c.method === 'screenshot'), false); assert.equal(f.state.input.length, 0);
  }
});
test('canceling semantic read keeps FIFO blocked until the same native child cleanup finishes', async t => {
  const f = structuredFixture(t, { approvedStructuredEvidenceHelperHashes: ['f'.repeat(64)] }), reading = deferred(), finishRead = deferred(), closing = deferred(), finishClose = deferred(), abort = new AbortController();
  f.semanticAuthority.signal = abort.signal;
  f.state.requestHook = async (method, params) => { if (method === 'getState' && params.includeStructuredEvidence) { reading.resolve(); await finishRead.promise; } };
  f.state.closeHook = async client => { if (client === f.state.clients[0]) { closing.resolve(); await finishClose.promise; } };
  const first = f.host.withTransaction(f.semanticAuthority, tx => tx.observeSemanticEvidence()); first.catch(() => {}); await reading.promise;
  let secondEntered = false; const second = f.host.withTransaction(f.authority('two'), async tx => { secondEntered = true; await tx.invoke({ operation: 'observe' }); });
  while (f.state.approvals.length < 2) await tick(); abort.abort(); finishRead.resolve(); await closing.promise; await tick(); assert.equal(secondEntered, false);
  finishClose.resolve(); await assert.rejects(first); await second; assert.equal(secondEntered, true); assert.equal(f.state.input.length, 0);
});

test('semantic recheck consumes only remaining dispatch time and cannot extend the final input fence', async t => {
  const f = structuredFixture(t, { approvedStructuredEvidenceHelperHashes: ['f'.repeat(64)] }); let rechecking = false;
  f.semanticAuthority.transaction.operations.push({ operation: 'key', key: 'Enter' });
  f.state.requestHook = async (method, params, options) => { if (rechecking && method === 'getState' && params.includeStructuredEvidence) { assert(options.timeoutMs <= 5); await new Promise(resolve => setTimeout(resolve, 15)); } };
  await assert.rejects(f.host.withTransaction(f.semanticAuthority, async tx => { const { observation } = await tx.observeSemanticEvidence(); rechecking = true; await tx.invoke({ operation: 'key', key: 'Enter', snapshotId: observation.snapshotId }, { dispatchDeadline: performance.now() + 5 }); }), error => error.code === 'MAC_COMPUTER_DISPATCH_DEADLINE' && error.inputDispatched === false);
  assert.equal(f.state.input.length, 0);
});

test('structured facade accepts no options and an escaped method cannot outlive its exact child', async t => {
  const f = structuredFixture(t, { approvedStructuredEvidenceHelperHashes: ['f'.repeat(64)] }); let escaped;
  await f.host.withTransaction(f.semanticAuthority, async tx => {
    escaped = tx.observeSemanticEvidence;
    await assert.rejects(tx.observeSemanticEvidence({ includeStructuredEvidence: true }), { code: 'DESKTOP_PLUGIN_COMPUTER_SCOPE' });
    await tx.observeSemanticEvidence();
  });
  const count = f.state.calls.length; await assert.rejects(escaped()); assert.equal(f.state.calls.length, count);
});
test('semantic cleanup failure stays indexed and fused until exact child close is retried', async t => {
  const f = structuredFixture(t, { approvedStructuredEvidenceHelperHashes: ['f'.repeat(64)] }); let allowClose = false;
  f.state.closeHook = () => { if (!allowClose) throw Object.assign(new Error('same semantic child unreaped'), { code: 'NATIVE_CLEANUP_TIMEOUT' }); };
  await assert.rejects(f.host.withTransaction(f.semanticAuthority, tx => tx.observeSemanticEvidence()), { code: 'NATIVE_CLEANUP_TIMEOUT' });
  const count = f.state.calls.length, clients = f.state.clients.length;
  await assert.rejects(f.host.closeTurn({ botId: 'one', runId: 'parent-one' }), { code: 'NATIVE_CLEANUP_TIMEOUT' });
  allowClose = true; await f.host.closeTurn({ botId: 'one', runId: 'parent-one' });
  assert.equal(f.state.calls.length, count); assert.equal(f.state.clients.length, clients); assert.equal(f.state.clients[0].closed, true); assert.equal(f.host.status().fused, true); assert.equal(f.state.input.length, 0);
});


function literalFixture(t) {
  const f = structuredFixture(t, { approvedStructuredEvidenceHelperHashes: ['f'.repeat(64)] });
  f.state.features.semanticTextInsertion = { supported: true, hostOnly: true, schema: 1, kind: 'ax-value-empty-v1' };
  const project = f.state.stateHook;
  f.state.stateHook = (value, params) => {
    project(value, params); if (!params.includeStructuredEvidence) return;
    const raw = value.structuredEvidence, root = raw.nodes[0];
    const attr = (type, value) => ({ status: 'value', type, value });
    for (const [id, role, title] of [['account', 'AXStaticText', 'owned account'], ['conversation', 'AXStaticText', 'owned conversation'], ['type', 'AXStaticText', 'direct'], ['composer', 'AXTextArea', '']]) {
      const node = { id, parentId: root.id, children: [], attributes: structuredClone(root.attributes) };
      Object.assign(node.attributes, { AXRole: attr('string', role), AXTitle: attr('string', title), AXValue: attr('string', ''), AXFocused: attr('boolean', id === 'composer'), AXEnabled: attr('boolean', true), AXTextInputMarkedRange: attr('range', { location: '0', length: '0' }) });
      raw.nodes.push(node); root.children.push(id);
    }
    root.attributes.AXChildren.value = [...root.children]; raw.traversal.nodeCount = raw.nodes.length; raw.traversal.readCalls = raw.nodes.length * 3;
  };
  f.semanticAuthority.transaction.operations = [{ operation: 'observe' }, { operation: 'type', text: 'line1\r\nline2\t👩🏽‍💻é' }, { operation: 'observe' }, { operation: 'key', key: 'Enter' }, { operation: 'observe' }];
  f.selection = observation => ({ snapshotId: observation.snapshotId, composerNodeId: 'composer', identityAnchors: ['account', 'conversation', 'type'].map(kind => ({ kind, nodeId: kind, attribute: 'AXTitle' })) });
  return f;
}
test('private literal insertion derives frozen approved bytes, consumes one type job, and forwards fresh native snapshot only', async t => {
  const f = literalFixture(t), body = f.semanticAuthority.transaction.operations[1].text;
  const original = f.semanticAuthority.transaction.operations;
  f.state.serviceInvokeHook = (input, context) => {
    assert.equal(Object.getOwnPropertySymbols(input).length, 0); assert.equal(Object.getOwnPropertySymbols(context).length, 0);
    assert.deepEqual(Object.keys(context.scope).sort(), ['botId', 'jobId', 'runId']);
    if (input.operation === 'list') original[1].text = 'caller mutated after transaction creation';
    if (input.operation === 'type') { assert.equal(input.text, body); assert.equal('composerNodeId' in input, false); assert.equal('identityAnchors' in input, false); }
  };
  await f.host.withTransaction(f.semanticAuthority, async tx => {
    const { observation, structuredEvidence } = await tx.observeSemanticEvidence();
    await tx.insertSemanticText(f.selection(observation), { dispatchDeadline: performance.now() + 1000 });
    const setter = f.state.input[0], recheck = f.state.calls.filter(c => c.method === 'getState' && c.params.includeStructuredEvidence).at(-1);
    assert.equal(setter.method, 'setSemanticText'); assert.equal(setter.params.text, body); assert(Number.isSafeInteger(setter.params.dispatchBudgetMs) && setter.params.dispatchBudgetMs > 0 && setter.params.dispatchBudgetMs <= 1000);
    assert.equal(setter.params.snapshotId, 'native-' + (f.state.calls.indexOf(recheck) + 1));
    assert.notEqual(setter.params.snapshotId, structuredEvidence.snapshotId); assert.notEqual(setter.params.snapshotId, observation.snapshotId);
    assert.deepEqual(setter.params.identityAnchors, f.selection(observation).identityAnchors);
    assert.deepEqual(Object.keys(setter.params).sort(), ['appHandle', 'composerNodeId', 'dispatchBudgetMs', 'expectedWindowId', 'identityAnchors', 'snapshotId', 'text']);
    await assert.rejects(tx.insertSemanticText(f.selection(observation), { dispatchDeadline: performance.now() + 1000 }), { code: 'MAC_COMPUTER_STALE' });
  });
  assert.equal(f.state.approvals.length, 5); assert.equal(f.state.approvals[1].args.operation.text, body); assert.equal(f.state.input.length, 1); assert(f.state.clients.every(c => c.closed));
});
test('semantic ordinary type has zero keyboard fallback while ordinary Mac contracts remain separate', async t => {
  const f = literalFixture(t);
  await assert.rejects(f.host.withTransaction(f.semanticAuthority, async tx => {
    const { observation } = await tx.observeSemanticEvidence();
    await tx.invoke({ operation: 'type', snapshotId: observation.snapshotId, text: f.semanticAuthority.transaction.operations[1].text }, { dispatchDeadline: performance.now() + 1000 });
  }), { code: 'MAC_COMPUTER_SEMANTIC_TEXT_UNSUPPORTED' });
  assert.equal(f.state.input.length, 0);
});
test('literal API rejects free text, extra fields, reordered anchors, old scopes and malformed finite plans', async t => {
  for (const mutation of [r => { r.text = 'override'; }, r => { r.body = 'override'; }, r => { r.digest = 'a'.repeat(64); }, r => { r.identityAnchors.reverse(); }, r => { r.identityAnchors.push(r.identityAnchors[0]); }, r => { r.identityAnchors[0].expectedValue = 'override'; }, r => { r.snapshotId = 'old-host-snapshot'; }, r => { r.composerNodeId = 'other-session:composer'; }, r => { r.identityAnchors[0].nodeId = 'other-session:account'; }]) {
    const f = literalFixture(t);
    await assert.rejects(f.host.withTransaction(f.semanticAuthority, async tx => { const { observation } = await tx.observeSemanticEvidence(); const selected = f.selection(observation); mutation(selected); await tx.insertSemanticText(selected, { dispatchDeadline: performance.now() + 1000 }); }));
    assert.equal(f.state.input.length, 0); assert(f.state.clients.every(c => c.closed));
  }
  const f = literalFixture(t); f.semanticAuthority.transaction.operations.push({ operation: 'type', text: 'second body' });
  await assert.rejects(f.host.withTransaction(f.semanticAuthority, async tx => { const { observation } = await tx.observeSemanticEvidence(); await tx.insertSemanticText(f.selection(observation), { dispatchDeadline: performance.now() + 1000 }); }));
  assert.equal(f.state.input.length, 0);
});
test('old or incompatible literal feature cannot route semantic text to any native input', async t => {
  for (const feature of [undefined, { supported: true, hostOnly: true, schema: 1, kind: 'unknown' }, { supported: true, hostOnly: false, schema: 1, kind: 'ax-value-empty-v1' }, { supported: true, hostOnly: true, schema: 1, kind: 'ax-value-empty-v1', extra: true }]) {
    const f = literalFixture(t); f.state.features.semanticTextInsertion = feature;
    await assert.rejects(f.host.withTransaction(f.semanticAuthority, async tx => { const { observation } = await tx.observeSemanticEvidence(); await tx.insertSemanticText(f.selection(observation), { dispatchDeadline: performance.now() + 1000 }); }), { code: 'MAC_COMPUTER_SEMANTIC_TEXT_UNSUPPORTED' });
    assert.equal(f.state.input.length, 0);
  }
});
test('literal capture rejects nonempty, unknown IME, focus and identity anchor failures before setter', async t => {
  for (const mutate of [r => { r.nodes[4].attributes.AXValue.value = 'draft'; }, r => { r.nodes[4].attributes.AXTextInputMarkedRange = { status: 'unsupported' }; }, r => { r.nodes[4].attributes.AXTextInputMarkedRange.value.length = '1'; }, r => { r.nodes[4].attributes.AXFocused.value = false; }, r => { r.nodes[4].attributes.AXEnabled = { status: 'no_value' }; }, r => { r.nodes[1].attributes.AXTitle = { status: 'read_error' }; }]) {
    const f = literalFixture(t), project = f.state.stateHook;
    f.state.stateHook = (value, params) => { project(value, params); if (params.includeStructuredEvidence) mutate(value.structuredEvidence); };
    await assert.rejects(f.host.withTransaction(f.semanticAuthority, async tx => { const { observation } = await tx.observeSemanticEvidence(); await tx.insertSemanticText(f.selection(observation), { dispatchDeadline: performance.now() + 1000 }); }), { code: 'MAC_COMPUTER_SEMANTIC_TEXT_SCOPE' });
    assert.equal(f.state.input.length, 0);
  }
});
test('literal recheck detects same-composer recipient drift and returned raw mutation cannot replace retained facts', async t => {
  const f = literalFixture(t), project = f.state.stateHook; let reads = 0;
  f.state.stateHook = (value, params) => { project(value, params); if (params.includeStructuredEvidence && ++reads === 3) value.structuredEvidence.nodes[2].attributes.AXTitle.value = 'other recipient'; };
  await assert.rejects(f.host.withTransaction(f.semanticAuthority, async tx => {
    const { observation, structuredEvidence } = await tx.observeSemanticEvidence();
    structuredEvidence.nodes[2].attributes.AXTitle.value = 'other recipient';
    await tx.insertSemanticText(f.selection(observation), { dispatchDeadline: performance.now() + 1000 });
  }), { code: 'MAC_COMPUTER_STALE' });
  assert.equal(f.state.input.length, 0);
});
test('literal setter post-dispatch cancellation/timeout remains unknown and never issues Enter or fallback', async t => {
  for (const phase of ['before', 'attempted', 'postcheck']) {
    const f = literalFixture(t); let wrote = false;
    f.state.requestHook = async method => {
      if (method === 'setSemanticText') { if (phase !== 'postcheck') throw Object.assign(new Error('native failure'), { code: 'NATIVE_FAILED', inputDispatched: phase === 'attempted' }); wrote = true; }
      if (phase === 'postcheck' && wrote && method === 'listWindows') throw Object.assign(new Error('post setter expired'), { code: 'MAC_COMPUTER_DISPATCH_DEADLINE', inputDispatched: false });
    };
    await assert.rejects(f.host.withTransaction(f.semanticAuthority, async tx => { const { observation } = await tx.observeSemanticEvidence(); await tx.insertSemanticText(f.selection(observation), { dispatchDeadline: performance.now() + 1000 }); }), e => phase === 'before' ? e.actionApplied === false && e.resultStatus === 'not-dispatched' : e.actionApplied === true && e.resultStatus === 'unknown');
    assert.equal(f.state.calls.filter(c => c.method === 'setSemanticText').length, 1); assert.equal(f.state.calls.some(c => ['typeText', 'pressKey'].includes(c.method)), false);
  }
});
test('literal final fence is not renewed and cleanup failures retain the same child under the shared fuse', async t => {
  const f = literalFixture(t); let closeAllowed = false;
  f.state.closeHook = () => { if (!closeAllowed) throw Object.assign(new Error('same retained native client'), { code: 'NATIVE_CLEANUP_TIMEOUT' }); };
  await assert.rejects(f.host.withTransaction(f.semanticAuthority, async tx => { const { observation } = await tx.observeSemanticEvidence(); await tx.insertSemanticText(f.selection(observation), { dispatchDeadline: performance.now() - 1 }); }), { code: 'NATIVE_CLEANUP_TIMEOUT' });
  assert.equal(f.state.input.length, 0); assert.equal(f.host.status().fused, true); const count = f.state.calls.length;
  await assert.rejects(f.host.closeTurn({ botId: 'one', runId: 'parent-one' }), { code: 'NATIVE_CLEANUP_TIMEOUT' });
  closeAllowed = true; await f.host.closeTurn({ botId: 'one', runId: 'parent-one' }); assert(f.state.clients.every(c => c.closed)); assert.equal(f.state.calls.length, count); assert.equal(f.host.status().fused, true);
});

test('literal capability consumption cannot skip the next approved key after a fresh observation', async t => {
  const f = literalFixture(t);
  await f.host.withTransaction(f.semanticAuthority, async tx => {
    const before = await tx.observeSemanticEvidence();
    await tx.insertSemanticText(f.selection(before.observation), { dispatchDeadline: performance.now() + 1000 });
    const typed = await tx.observeSemanticEvidence();
    await assert.rejects(tx.insertSemanticText(f.selection(typed.observation), { dispatchDeadline: performance.now() + 1000 }), { code: 'MAC_COMPUTER_APPROVAL' });
  });
  assert.equal(f.state.input.length, 1); assert.equal(f.state.input[0].method, 'setSemanticText');
});
test('cancelled literal RPC keeps the same FIFO owner until actual native cleanup finishes', async t => {
  const f = literalFixture(t), entered = deferred(), finishInput = deferred(), closing = deferred(), finishClose = deferred(), controller = new AbortController();
  f.semanticAuthority.signal = controller.signal;
  f.state.requestHook = async (method, _params, options) => { if (method === 'setSemanticText') { assert(options.timeoutMs <= 1000); entered.resolve(); await finishInput.promise; } };
  f.state.closeHook = async client => { if (client === f.state.clients[0]) { closing.resolve(); await finishClose.promise; } };
  const first = f.host.withTransaction(f.semanticAuthority, async tx => { const { observation } = await tx.observeSemanticEvidence(); await tx.insertSemanticText(f.selection(observation), { dispatchDeadline: performance.now() + 1000 }); }); first.catch(() => {});
  await entered.promise; let nextEntered = false;
  const second = f.host.withTransaction(f.authority('two'), async tx => { nextEntered = true; await tx.invoke({ operation: 'observe' }); });
  while (f.state.approvals.length < 6) await tick(); controller.abort(); await tick(); assert.equal(nextEntered, false);
  finishInput.resolve(); await closing.promise; await tick(); assert.equal(nextEntered, false);
  finishClose.resolve(); await assert.rejects(first, e => e.actionApplied === true && e.resultStatus === 'unknown'); await second;
  assert.equal(nextEntered, true); assert.equal(f.state.calls.filter(c => c.method === 'setSemanticText').length, 1); assert.equal(f.state.calls.some(c => c.method === 'typeText' || c.method === 'pressKey'), false); assert(f.state.clients.every(c => c.closed));
});
test('literal native budget is remaining original deadline and cannot be supplied or renewed by callers', async t => {
  for (const offset of [-1, 0, 0.5, NaN, Infinity, 2000]) {
    const f = literalFixture(t);
    await assert.rejects(f.host.withTransaction(f.semanticAuthority, async tx => { const { observation } = await tx.observeSemanticEvidence(); await tx.insertSemanticText(f.selection(observation), { dispatchDeadline: performance.now() + offset }); }));
    assert.equal(f.state.calls.some(c => c.method === 'setSemanticText'), false); assert.equal(f.state.input.length, 0);
  }
  const f = literalFixture(t); let inputPhase = false;
  f.state.requestHook = async (method, params) => { if (inputPhase && method === 'getState' && params.includeStructuredEvidence) await new Promise(resolve => setTimeout(resolve, 25)); };
  await f.host.withTransaction(f.semanticAuthority, async tx => {
    const { observation } = await tx.observeSemanticEvidence();
    await assert.rejects(tx.insertSemanticText(f.selection(observation), { dispatchDeadline: performance.now() + 1000, dispatchBudgetMs: 1000 }), { code: 'DESKTOP_PLUGIN_COMPUTER_SCOPE' });
    inputPhase = true; const deadline = performance.now() + 1000;
    await tx.insertSemanticText(f.selection(observation), { dispatchDeadline: deadline });
    const setter = f.state.calls.find(c => c.method === 'setSemanticText'); assert(setter.params.dispatchBudgetMs > 0 && setter.params.dispatchBudgetMs <= 980); assert(setter.options.timeoutMs <= 980);
  });
});

// Union 0.3.0: advertising both features never merges their grants.
test('union helper cannot use a structured AppUse snapshot as ComputerUse text authority', async t => {
  const f = literalFixture(t);
  f.state.semanticTextInput = { version: 1, keys: ['left', 'right'], modifiers: [] };
  await assert.rejects(f.host.withTransaction(f.semanticAuthority, async tx => {
    const { observation } = await tx.observeSemanticEvidence();
    assert.equal(observation.semanticTextTargets, undefined);
    await tx.invoke({ operation: 'type', snapshotId: observation.snapshotId, elementIndex: 0,
      text: f.semanticAuthority.transaction.operations[1].text }, { dispatchDeadline: performance.now() + 1000 });
  }));
  assert.equal(f.state.input.length, 0);
});
test('union semantic rebind invalidates retained scopes without setter or keyboard fallback', async t => {
  const f = literalFixture(t);
  await assert.rejects(f.host.withTransaction(f.semanticAuthority, async tx => {
    const { observation } = await tx.observeSemanticEvidence(); f.revoke();
    await tx.insertSemanticText(f.selection(observation), { dispatchDeadline: performance.now() + 1000 });
  }));
  assert.equal(f.state.input.length, 0);
});

test('union AppUse unknown setter receipts consume authority with no Enter or ComputerUse fallback', async t => {
  for (const inputResult of [null, {}, { dispatched: true, verified: false }, { dispatched: true, verified: false, inputDispatched: true, outcomeUnknown: true, kind: 'other' }]) {
    const f = literalFixture(t); f.state.inputResult = inputResult;
    await assert.rejects(f.host.withTransaction(f.semanticAuthority, async tx => {
      const { observation } = await tx.observeSemanticEvidence();
      await tx.insertSemanticText(f.selection(observation), { dispatchDeadline: performance.now() + 1000 });
    }), error => error.resultStatus === 'unknown');
    assert.equal(f.state.input.length, 1); assert.equal(f.state.input[0].method, 'setSemanticText');
    assert.equal(f.state.calls.some(c => ['typeText','pressKey','click'].includes(c.method)), false);
  }
});
