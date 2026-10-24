'use strict';
// Controlled lifecycle contracts: no real browser, native capture or audio.
const test = require('node:test');
const assert = require('node:assert/strict');
const { BrowserRecordingHost } = require('../src/browser-recording-host');
const fail = (code, message = code) => Object.assign(new Error(message), { code });
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); promise.catch(() => {});
  return { promise, resolve, reject };
}
async function tick() { await new Promise(resolve => setImmediate(resolve)); }
async function until(check) { for (let i = 0; i < 100; i++) { if (check()) return; await tick(); } assert.fail('Expected lifecycle event did not arrive'); }
function fixture(t) {
  const state = { leases: [], records: [], events: [], ordinary: [], owned: [], otherRecording: null, acquireError: null, startError: null };
  let host, recordingOwner = null;
  const screens = { acquireRecordingLease: async (botId, options) => {
    state.events.push('acquire');
    if (state.acquireError) throw state.acquireError;
    if (options.signal.aborted) throw fail('ABORTED');
    const lease = { ok: true, botId, pageId: 'page_' + botId, window: Object.freeze({ fixtureWindowFor: botId }),
      released: false, record: null, options, guard: async () => {
        if (lease.released || options.signal.aborted) throw fail('ABORTED'); await options.guard();
      }, release: () => {
        // The independent resource owner refuses release before physical closure.
        if (lease.record) assert.equal(lease.record.physicalClosed, true, 'Browser lease released while native collection could still run');
        if (lease.released) return; lease.released = true; state.events.push('lease-release');
      } };
    state.leases.push(lease); return lease;
  } };
  const backend = { start: args => { state.ordinary.push(args); return { ordinary: true }; },
    startOwnedWindow: (window, options) => { state.owned.push({ window, options }); return { owned: true }; } };
  const recording = {
    status: () => ({ active: state.otherRecording || recordingOwner }),
    startControlled: async (botId, options) => {
      if (state.startError) throw state.startError;
      const record = { botId, recordingId: (state.records.length + 1).toString(16).padStart(32, '0'),
        options, nativeReady: deferred(), completion: deferred(), physical: deferred(), physicalClosed: false,
        unknown: false, cancelled: false, cleanupReleases: 0, stopCalls: 0, cancelCalls: 0 };
      state.records.push(record); recordingOwner = record;
      const lease = state.leases.at(-1); lease.record = record;
      record.cleanup = { recordingId: record.recordingId,
        statusExact: () => ({ recordingId: record.recordingId, state: record.physicalClosed ? 'closed' : 'stopping', physicalClosure: record.physicalClosed }),
        cancel: async () => {
          record.cancelCalls++; record.cancelled = true;
          record.nativeReady.reject(fail('ABORTED'));
          if (record.unknown) throw fail('APP_RECORDING_CLOSE_FAILED');
          await record.physical.promise; return { ok: true, cancelled: true };
        }, release: () => {
          assert.equal(record.physicalClosed, true, 'AppRecording released before physical closure');
          if (record.cleanupReleases) return; record.cleanupReleases++; state.events.push('record-release');
          if (recordingOwner === record) recordingOwner = null;
        } };
      options.signal.addEventListener('abort', () => {
        record.cancelled = true; record.nativeReady.reject(fail('ABORTED'));
      }, { once: true });
      if (options.signal.aborted) record.nativeReady.reject(fail('ABORTED'));
      // The double uses the host routing seam but owns native readiness/closure
      // independently, so host state cannot manufacture a successful shutdown.
      record.routed = host.startBackend(backend, { ...options, outputDir: '/owned-private/session', recordingId: record.recordingId });
      return { cleanup: record.cleanup, ready: record.nativeReady.promise };
    },
    getCompletion: (botId, recordingId) => {
      const record = state.records.find(row => row.botId === botId && row.recordingId === recordingId);
      assert.ok(record); return record.completion.promise;
    },
    stop: async (botId, recordingId) => {
      const record = state.records.find(row => row.botId === botId && row.recordingId === recordingId);
      if (!record) { state.events.push('foreign-stop'); return { foreign: true }; }
      record.stopCalls++; await record.physical.promise; return record.completion.promise;
    },
    cancel: async () => { state.events.push('foreign-cancel'); return { foreign: true }; }
  };
  host = new BrowserRecordingHost({ screens, recording });
  const ready = record => record.nativeReady.resolve({ ok: true, botId: record.botId, recordingId: record.recordingId, state: 'recording' });
  const closePhysical = (record, error) => {
    if (record.physicalClosed) return; record.physicalClosed = true; state.events.push('physical-close'); record.physical.resolve();
    if (error) record.completion.reject(error);
    else record.completion.resolve({ ok: true, recordingId: record.recordingId, stopReason: record.stopReason || 'manual', audio: { system: true, microphone: false } });
  };
  const startReady = async (options = {}) => {
    const previousCount = state.records.length;
    const pending = host.start('a', options); await until(() => state.records.length > previousCount);
    const record = state.records.at(-1); ready(record); return { result: await pending, record };
  };
  t.after(async () => {
    for (const record of state.records) { record.unknown = false; record.nativeReady.reject(fail('ABORTED')); closePhysical(record, fail('ABORTED')); }
    await host.close();
  });
  return { state, host, screens, recording, backend, ready, closePhysical, startReady };
}

test('browser capture defaults to global system audio and bounded duration without changing the capture engine', async t => {
  const f = fixture(t), { result, record } = await f.startReady();
  assert.equal(record.options.audioMode, 'system'); assert.equal(record.options.maxDurationSeconds, 180);
  assert.equal(f.state.leases[0].options.actor, 'human'); assert.equal(result.systemAudioScope, 'system-wide');
  assert.equal(result.kind, 'browser-playback'); assert.equal(result.pageId, 'page_a');
  assert.equal(f.state.owned.length, 1); assert.equal(f.state.ordinary.length, 0);
  const routed = f.state.owned[0]; assert.equal(routed.window, f.state.leases[0].window);
  assert.equal(Object.hasOwn(routed.options, 'source'), false); assert.equal(Object.hasOwn(routed.options, 'targetId'), false);
  assert.equal(routed.options.audioMode, 'system'); assert.equal(routed.options.guard, f.state.leases[0].guard);
  f.closePhysical(record); await tick(); assert.equal(f.host.busy, false);
});
test('invalid durations, audio modes and actors never acquire a browser resource or recording slot', async t => {
  const f = fixture(t);
  for (const maxDurationSeconds of [0, 181, 1.5, NaN, Infinity, '30']) await assert.rejects(f.host.start('a', { maxDurationSeconds }), { code: 'APP_RECORDING_INVALID' });
  for (const audioMode of ['microphone', '', null]) await assert.rejects(f.host.start('a', { audioMode }), { code: 'APP_RECORDING_INVALID' });
  await assert.rejects(f.host.start('a', { actor: 'remote' }), { code: 'APP_RECORDING_INVALID' });
  assert.equal(f.state.leases.length, 0); assert.equal(f.state.records.length, 0); assert.equal(f.host.busy, false);
  const { record } = await f.startReady({ actor: 'agent', audioMode: 'system-and-microphone', maxDurationSeconds: 1 });
  assert.equal(record.options.audioMode, 'system-and-microphone'); assert.equal(record.options.maxDurationSeconds, 1);
  f.closePhysical(record); await tick();
});
test('another existing recording, revoked guard or failed browser acquisition cannot disturb its owner', async t => {
  const f = fixture(t); f.state.otherRecording = { recordingId: 'other' };
  await assert.rejects(f.host.start('a'), { code: 'APP_RECORDING_BUSY' }); assert.equal(f.state.leases.length, 0);
  f.state.otherRecording = null;
  await assert.rejects(f.host.start('a', { guard: () => { throw fail('REVOKED'); } }), { code: 'REVOKED' });
  assert.equal(f.state.leases.length, 0); assert.equal(f.host.busy, false);
  f.state.acquireError = fail('SCREEN_CLOSED'); await assert.rejects(f.host.start('a'), { code: 'SCREEN_CLOSED' });
  assert.equal(f.state.records.length, 0); assert.equal(f.host.busy, false);
});
test('external target IDs cannot trigger the owned-window backend and bad owned source cannot fall back', async t => {
  const f = fixture(t), { record } = await f.startReady();
  const ownedCount = f.state.owned.length, external = { source: 'application', targetId: 'f'.repeat(32), audioMode: 'system', outputDir: '/external' };
  assert.deepEqual(f.host.startBackend(f.backend, external), { ordinary: true });
  assert.equal(f.state.ordinary[0], external); assert.equal(f.state.owned.length, ownedCount);
  assert.throws(() => f.host.startBackend(f.backend, { source: 'screen', targetId: record.options.targetId }), { code: 'BROWSER_RECORDING_UNAVAILABLE' });
  assert.throws(() => f.host.startBackend({ start: () => { assert.fail('Owned target must not fall back'); } },
    { source: 'application', targetId: record.options.targetId }), { code: 'BROWSER_RECORDING_UNAVAILABLE' });
  assert.equal(f.state.owned.length, ownedCount); f.closePhysical(record); await tick();
});
test('manual stop holds the browser lease and shared recording ownership until physical closure', async t => {
  const f = fixture(t), { record, result } = await f.startReady();
  let stopped = false; const stop = f.host.stop('a', result.recordingId).then(value => { stopped = true; return value; });
  await tick(); assert.equal(stopped, false); assert.equal(f.host.busy, true); assert.equal(f.state.leases[0].released, false);
  assert.equal(record.cleanupReleases, 0); await assert.rejects(f.host.start('b'), { code: 'APP_RECORDING_BUSY' });
  f.closePhysical(record); await stop;
  assert.equal(f.host.busy, false); assert.equal(f.state.leases[0].released, true);
  assert.ok(f.state.events.indexOf('physical-close') < f.state.events.indexOf('record-release'));
  assert.ok(f.state.events.indexOf('record-release') < f.state.events.indexOf('lease-release'));
});
test('visible toolbar stops its exact recording once and stale controls cannot stop a replacement', async t => {
  const f = fixture(t), { record } = await f.startReady();
  const control = f.state.leases[0].options.onStop;
  const stopping = control(); await tick(); await control();
  assert.equal(record.stopCalls, 1); assert.equal(f.state.leases[0].released, false);
  f.closePhysical(record); await stopping;
  const next = await f.startReady(); await control();
  assert.equal(next.record.stopCalls, 0); f.closePhysical(next.record); await tick();
});
test('visible toolbar cancels startup and waits for physical closure before releasing its window', async t => {
  const f = fixture(t), pending = f.host.start('a');
  const rejected = assert.rejects(pending, { code: 'ABORTED' });
  await until(() => f.state.records.length === 1);
  const record = f.state.records[0], stopping = f.state.leases[0].options.onStop();
  await until(() => record.cancelCalls > 0);
  assert.equal(f.host.busy, true); assert.equal(f.state.leases[0].released, false);
  f.closePhysical(record, fail('ABORTED')); await stopping; await rejected;
  assert.equal(f.host.busy, false); assert.equal(f.state.leases[0].released, true);
});
test('cancel while native readiness is pending waits for that exact recorder to physically close', async t => {
  const f = fixture(t), controller = new AbortController(), pending = f.host.start('a', { signal: controller.signal });
  let rejected = false; const expected = assert.rejects(pending, { code: 'ABORTED' }).then(() => { rejected = true; });
  await until(() => f.state.records.length === 1); const record = f.state.records[0];
  controller.abort(); await until(() => record.cancelCalls > 0);
  assert.equal(f.host.busy, true); assert.equal(rejected, false); assert.equal(f.state.leases[0].released, false);
  f.closePhysical(record, fail('ABORTED')); await expected;
  assert.equal(f.host.busy, false); assert.equal(record.cleanupReleases, 1); assert.equal(f.state.leases[0].released, true);
});
test('close during pending native start aborts and drains without releasing the browser presentation early', async t => {
  const f = fixture(t), pending = f.host.start('a'), expected = assert.rejects(pending, { code: 'ABORTED' });
  await until(() => f.state.records.length === 1); const record = f.state.records[0];
  let closed = false; const closing = f.host.close().then(() => { closed = true; });
  await until(() => record.cancelCalls > 0);
  assert.equal(record.options.signal.aborted, true); assert.equal(closed, false); assert.equal(f.state.leases[0].released, false);
  f.closePhysical(record, fail('ABORTED')); await expected; await closing;
  assert.equal(f.host.busy, false); assert.equal(record.cleanupReleases, 1);
});
test('explicit cancel can drain a starting recording before start has returned native-ready', async t => {
  const f = fixture(t), pending = f.host.start('a'), expected = assert.rejects(pending, { code: 'ABORTED' });
  await until(() => f.state.records.length === 1 && f.host.owns('a', f.state.records[0].recordingId));
  const record = f.state.records[0]; let cancelled = false;
  const cancelling = f.host.cancel('a', record.recordingId).then(() => { cancelled = true; });
  await tick(); assert.equal(cancelled, false); assert.equal(f.host.busy, true); assert.equal(f.state.leases[0].released, false);
  f.closePhysical(record, fail('ABORTED')); await expected; await cancelling;
  assert.equal(f.host.busy, false); assert.equal(record.cleanupReleases, 1);
});
test('unknown cleanup after startup cancellation retains busy and lease until explicit physical-close reconciliation', async t => {
  const f = fixture(t), controller = new AbortController(), pending = f.host.start('a', { signal: controller.signal });
  const expected = assert.rejects(pending, error => { assert.equal(error.code, 'ABORTED'); assert.equal(error.cleanupUnconfirmed, true);
    assert.equal(error.cleanupCode, 'APP_RECORDING_CLOSE_FAILED'); return true; });
  await until(() => f.state.records.length === 1); const record = f.state.records[0]; record.unknown = true; controller.abort(); await expected;
  assert.equal(f.host.busy, true); assert.equal(f.state.leases[0].released, false); assert.equal(record.cleanupReleases, 0);
  await assert.rejects(f.host.close(), { code: 'APP_RECORDING_CLOSE_FAILED' }); assert.equal(f.host.busy, true);
  record.unknown = false; f.closePhysical(record, fail('ABORTED')); await f.host.close();
  assert.equal(f.host.busy, false); assert.equal(f.state.leases[0].released, true); assert.equal(record.cleanupReleases, 1);
});
test('a completion failure with unconfirmed native exit cannot free the browser lease or admit a second recording', async t => {
  const f = fixture(t), { record, result } = await f.startReady(); record.unknown = true;
  record.completion.reject(fail('APP_RECORDING_CLOSE_FAILED')); await tick();
  assert.equal(f.host.busy, true); assert.equal(f.state.leases[0].released, false); assert.equal(record.cleanupReleases, 0);
  await assert.rejects(f.host.cancel('a', result.recordingId), { code: 'APP_RECORDING_CLOSE_FAILED' });
  await assert.rejects(f.host.start('a'), { code: 'APP_RECORDING_BUSY' });
  record.unknown = false; f.closePhysical(record, fail('APP_RECORDING_CLOSE_FAILED')); await f.host.close();
  assert.equal(f.host.busy, false); assert.equal(f.state.leases[0].released, true);
});
test('auto time/size completion and closed media failure release the original lease without an explicit stop', async t => {
  for (const outcome of ['time-limit', 'size-limit', 'failed-media']) await t.test(outcome, async sub => {
    const f = fixture(sub), { record, result } = await f.startReady();
    assert.equal(f.host.owns('a', result.recordingId), true);
    record.stopReason = outcome;
    f.closePhysical(record, outcome === 'failed-media' ? fail('APP_RECORDING_TARGET_LOST') : undefined); await tick();
    assert.equal(f.host.busy, false); assert.equal(record.stopCalls, 0); assert.equal(record.cleanupReleases, 1);
    assert.equal(f.state.leases[0].released, true);
  });
});
test('stopping or cancelling a foreign recording cannot release the active browser lease', async t => {
  const f = fixture(t), { record, result } = await f.startReady();
  assert.equal(f.host.owns('b', result.recordingId), false);
  assert.deepEqual(await f.host.stop('b', 'external-id'), { foreign: true });
  assert.deepEqual(await f.host.cancel('b', 'external-id'), { foreign: true });
  assert.equal(f.state.leases[0].released, false); assert.equal(record.cleanupReleases, 0); assert.equal(f.host.busy, true);
  f.closePhysical(record); await tick();
});

test('request cancellation during startup drains the exact native recorder before rejecting', async t => {
  const f = fixture(t), turn = new AbortController(), request = new AbortController();
  const pending = f.host.start('a', { actor: 'agent', signal: turn.signal, startSignal: request.signal });
  const rejected = assert.rejects(pending, { code: 'ABORTED' });
  await until(() => f.state.records.length === 1); const record = f.state.records[0];
  request.abort(); await until(() => record.cancelCalls > 0);
  assert.equal(turn.signal.aborted, false); assert.equal(f.host.busy, true);
  assert.equal(f.state.leases[0].released, false);
  f.closePhysical(record, fail('ABORTED')); await rejected;
  assert.equal(f.host.busy, false);
});

test('completed start request may end while the owning agent turn continues recording', async t => {
  const f = fixture(t), turn = new AbortController(), request = new AbortController();
  const { record } = await f.startReady({ actor: 'agent', signal: turn.signal, startSignal: request.signal });
  request.abort(); await tick();
  assert.equal(record.options.signal.aborted, false); assert.equal(record.cancelled, false);
  assert.throws(() => f.host.assertTurnFinished(turn.signal), { code: 'BROWSER_RECORDING_INCOMPLETE' });
  turn.abort(); assert.equal(record.options.signal.aborted, true);
  const closing = f.host.closeTurn(turn.signal); await until(() => record.cancelCalls > 0);
  assert.equal(f.state.leases[0].released, false);
  f.closePhysical(record, fail('ABORTED')); await closing;
  assert.doesNotThrow(() => f.host.assertTurnFinished(turn.signal));
});

test('normal turn cleanup drains its recording even when its signal was not aborted', async t => {
  const f = fixture(t), turn = new AbortController();
  const { record } = await f.startReady({ actor: 'agent', signal: turn.signal });
  const closing = f.host.closeTurn(turn.signal); await until(() => record.cancelCalls > 0);
  assert.equal(turn.signal.aborted, false); assert.equal(record.options.signal.aborted, true);
  assert.equal(f.host.busy, true); f.closePhysical(record, fail('ABORTED')); await closing;
  assert.equal(f.host.busy, false);
});

test('unrelated turn cleanup cannot close an agent or human recording', async t => {
  for (const actor of ['agent', 'human']) await t.test(actor, async sub => {
    const f = fixture(sub), owner = new AbortController(), other = new AbortController();
    const { record } = await f.startReady({ actor, signal: owner.signal });
    await f.host.closeTurn(other.signal); await f.host.closeTurn();
    assert.doesNotThrow(() => f.host.assertTurnFinished(other.signal));
    if (actor === 'human') { await f.host.closeTurn(owner.signal); assert.doesNotThrow(() => f.host.assertTurnFinished(owner.signal)); }
    assert.equal(record.cancelCalls, 0); assert.equal(record.options.signal.aborted, false);
    assert.equal(f.host.busy, true); f.closePhysical(record); await tick();
  });
});

test('turn cleanup failure retains ownership and blocks success until physical closure is confirmed', async t => {
  const f = fixture(t), turn = new AbortController();
  const { record } = await f.startReady({ actor: 'agent', signal: turn.signal }); record.unknown = true;
  await assert.rejects(f.host.closeTurn(turn.signal), { code: 'APP_RECORDING_CLOSE_FAILED' });
  assert.throws(() => f.host.assertTurnFinished(turn.signal), { code: 'BROWSER_RECORDING_INCOMPLETE' });
  assert.equal(f.state.leases[0].released, false); record.unknown = false;
  f.closePhysical(record, fail('ABORTED')); await f.host.closeTurn(turn.signal);
  assert.equal(f.host.busy, false);
});
