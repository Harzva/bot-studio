'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { AppUseWatches } = require('../src/app-use-watches');
const code = expected => error => error.code === expected;
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const tick = () => new Promise(resolve => setImmediate(resolve));
function fixture(t, patch = {}) {
  const state = { now: 1000, bootId: 'boot-a', session: 0, captures: [], clocks: [], drains: [], releases: [], sleeps: [], image: 'a'.repeat(64), frame: 0,
    context: { verified: true, accountKey: 'account', conversationKey: 'conversation', windowRole: 'main', profileId: 'synthetic-passive-test', viewportKey: 'top', complete: true, items: [{ id: 'a', text: 'identical', complete: true }] } };
  const turn = new AbortController(), call = new AbortController(), pin = Object.freeze({});
  const authority = { hostId: 'host', botId: 'bot-a', runId: 'parent-a', signal: call.signal, turnSignal: turn.signal, guard: () => true };
  const binding = { bindingId: 'binding-a', revision: 1, ownerBotId: 'bot-a', hostId: 'host', status: 'active', application: { bundleId: 'test.app', executablePath: '/test/app', authorizationId: 'a'.repeat(64), installationDigest: 'b'.repeat(64), persistable: true } };
  const captureValue = () => ({ pinnedTarget: pin, observation: { mode: 'passive', inputEligible: false, imageSha256: state.image, width: 100, height: 100,
    ocr: { complete: true, truncated: false, lines: [{ text: 'visible synthetic text' }] } }, passiveScope: { windowIdentityDigest: 'c'.repeat(64), imageSha256: state.image, width: 100, height: 100,
    bounds: { x: state.frame, y: 0, width: 100, height: 100 }, scaleX: 1, scaleY: 1,
    captureClockBefore: { source: 'mach_continuous_time', includesSleep: true, continuousMilliseconds: state.now, bootId: state.bootId, sessionId: 'capture-before' },
    captureClockAfter: { source: 'mach_continuous_time', includesSleep: true, continuousMilliseconds: state.now, bootId: state.bootId, sessionId: 'capture-after' } } });
  const hooks = {
    checkAuthority: (scoped, selected) => { if (state.denied) throw Object.assign(new Error('denied'), { code: 'APP_USE_BINDING_REVOKED' }); assert.equal(scoped.bindingId, selected.bindingId); return true; },
    clock: async scoped => { state.clocks.push(scoped); return { source: 'mach_continuous_time', includesSleep: true, continuousMilliseconds: state.now, bootId: state.bootId, sessionId: 'session-' + ++state.session }; },
    capture: async (scoped, selected, options) => { state.captures.push({ scoped, binding: selected, options }); if (state.captureGate) await state.captureGate.promise; if (state.captureError) throw state.captureError; return captureValue(); },
    releaseTarget: (scoped, target) => { state.releases.push({ scoped, target }); if (state.releaseError) throw state.releaseError; },
    drain: async scope => { state.drains.push(scope); if (state.drainGate) await state.drainGate.promise; if (state.drainError) throw state.drainError; },
    sleep: async (milliseconds, signal) => { state.sleeps.push({ milliseconds, signal }); if (state.sleepGate) await state.sleepGate.promise; if (signal.aborted) throw Object.assign(new Error('abort'), { code: 'ABORTED' }); state.now += milliseconds; },
    ...patch
  };
  const engine = new AppUseWatches(hooks);
  t.after(async () => { state.captureGate?.resolve(); state.sleepGate?.resolve(); state.drainGate?.resolve(); state.drainError = null; state.releaseError = null; await engine.close(); });
  const create = (args = {}, opts = {}) => engine.invoke(authority, binding, { watchRequestNonce: 'create-nonce', ...args }, opts);
  const next = (result, nonce = 'tick-1', opts = {}) => engine.invoke(authority, binding, { watchRef: result.watchRef, tickNonce: nonce }, opts);
  const ref = result => ({ watchRef: result.watchRef, bindingId: binding.bindingId, revision: binding.revision });
  return { engine, state, hooks, authority, binding, turn, call, pin, create, next, ref, captureValue };
}

test('create reserves synchronously, pending/completed nonce dedup has exactly one capture, no detached polling', async t => {
  const f = fixture(t); f.state.captureGate = deferred();
  const a = f.create(), duplicate = f.create(); assert.equal(a, duplicate);
  assert.throws(() => f.create({ watchRequestNonce: 'different' }), code('APP_USE_WATCH_BUSY'));
  assert.throws(() => f.create({ durationSeconds: 5 }), code('APP_USE_WATCH_NONCE_CONFLICT'));
  await tick(); assert.equal(f.state.captures.length, 1);
  const pending = await f.engine.status(f.authority, { watchRef: f.engine.snapshots({ botId: 'bot-a' })[0].watchRef, bindingId: 'binding-a', revision: 1 });
  assert.equal(pending.expiryUnchecked, true); assert.equal(pending.successfulTicks, 0);
  f.state.captureGate.resolve(); const first = await a;
  assert.match(first.watchRef, /^app-use-watch:[a-f0-9-]{36}$/); assert.equal(first.attempts, 1); assert.equal(first.successfulTicks, 1); assert.equal(first.change.change, 'baseline');
  assert.equal(first.change.messageSemantics, false); assert.equal(Object.isFrozen(first), true); assert.equal(Object.isFrozen(first.change), true);
  assert.equal(await f.create(), first); await tick(); assert.equal(f.state.captures.length, 1); assert.equal(f.state.sleeps.length, 0);
  const scope = f.state.captures[0].scoped;
  assert.notEqual(scope.runId, f.authority.runId); assert.equal(scope.bindingId, f.binding.bindingId);
  assert.ok(f.state.clocks.every(item => item.runId === scope.runId)); assert.ok(f.state.drains.every(item => item.runId === scope.runId));
  assert.equal(JSON.stringify(first).includes('parent-a'), false); assert.equal(JSON.stringify(first).includes(scope.runId), false);
});

test('explicit continuation waits without capture/lease, reserves one attempt, and dedups tick nonce', async t => {
  const f = fixture(t), first = await f.create({ intervalSeconds: 30 });
  f.state.sleepGate = deferred(); const pending = f.next(first), duplicate = f.next(first); assert.equal(pending, duplicate);
  await tick(); assert.equal(f.state.sleeps[0].milliseconds, 30000); assert.equal(f.state.captures.length, 1);
  assert.throws(() => f.next(first, 'different'), code('APP_USE_WATCH_BUSY'));
  f.state.sleepGate.resolve(); const second = await pending;
  assert.equal(second.attempts, 2); assert.equal(second.successfulTicks, 2); assert.equal(second.change.change, 'visible_window_unchanged');
  assert.equal(f.state.captures.length, 2); assert.equal(f.state.captures[1].options.pinnedTarget, f.pin); assert.equal(f.state.captures[1].options.immediateReadiness, true);
  assert.equal(await f.next(first), second); assert.equal(f.state.captures.length, 2);
});

test('native deadline is fixed before capture, same-boot sessions may differ, duration equality never captures', async t => {
  const f = fixture(t), first = await f.create({ durationSeconds: 60 });
  assert.equal(f.state.captures[0].options.deadline, 61000); assert.equal(f.state.captures[0].options.bootId, 'boot-a');
  const second = await f.next(first); assert.equal(second.state, 'canceled'); assert.equal(second.reason, 'APP_USE_WATCH_EXPIRED');
  assert.equal(second.asOf, 61000); assert.equal(second.successfulTicks, 1); assert.equal(f.state.captures.length, 1); assert.equal(f.state.releases.length, 1);
});

test('boot change, backwards clock, invalid native clock and sleep overrun terminate without catch-up', async t => {
  for (const change of ['boot', 'backward', 'overrun']) {
    const f = fixture(t), first = await f.create();
    if (change === 'boot') f.state.bootId = 'boot-b';
    else if (change === 'backward') f.state.now = 1;
    else f.engine.sleep = async () => { f.state.now += 700000; };
    const result = await f.next(first); assert.equal(result.state, 'canceled');
    assert.equal(result.reason, change === 'overrun' ? 'APP_USE_WATCH_EXPIRED' : 'APP_USE_WATCH_CLOCK_INVALID'); assert.equal(f.state.captures.length, 1);
  }
  const f = fixture(t); f.engine.clock = async () => ({ source: 'wall', includesSleep: false, continuousMilliseconds: 1, bootId: 'b', sessionId: 's' });
  const zero = await f.create(); assert.equal(zero.state, 'canceled'); assert.equal(zero.successfulTicks, 0); assert.equal(zero.reason, 'APP_USE_WATCH_CLOCK_INVALID'); assert.equal(f.state.captures.length, 0);
});

test('initial unpinned pause may cancel with zero successful ticks, while pinned pause burns attempts and expires continuously', async t => {
  const initial = fixture(t); initial.state.captureError = Object.assign(new Error('busy'), { code: 'APP_USE_WATCH_PAUSED', reason: 'MAC_BUSY' });
  const zero = await initial.create(); assert.equal(zero.state, 'canceled'); assert.equal(zero.successfulTicks, 0); assert.equal(zero.attempts, 1);
  const f = fixture(t), first = await f.create({ intervalSeconds: 30 });
  f.state.captureError = Object.assign(new Error('covered'), { code: 'APP_USE_WATCH_PAUSED', reason: 'OCCLUDED', watchPause: true });
  const paused = await f.next(first); assert.equal(paused.state, 'paused'); assert.equal(paused.pausedSince, 31000); assert.equal(paused.skippedTicks, 1);
  const again = await f.next(first, 'tick-2'); assert.equal(again.state, 'paused'); assert.equal(again.pausedSince, paused.pausedSince);
  const expired = await f.next(first, 'tick-3'); assert.equal(expired.reason, 'APP_USE_WATCH_PAUSE_EXPIRED'); assert.equal(expired.state, 'canceled');
  assert.equal(expired.attempts, 4); assert.equal(expired.successfulTicks, 1); assert.equal(f.state.captures.length, 3);
});

test('maximum attempt includes pauses, last successful delta can be returned and pin is invalidated', async t => {
  const f = fixture(t), first = await f.create({ maxAttempts: 2, intervalSeconds: 30 }); f.state.image = 'b'.repeat(64);
  const last = await f.next(first); assert.equal(last.state, 'completed'); assert.equal(last.reason, 'APP_USE_WATCH_MAX_ATTEMPTS'); assert.equal(last.change.change, 'visible_window_changed');
  assert.equal(last.attempts, 2); assert.equal(f.state.releases.length, 1); assert.throws(() => f.next(first, 'new'), code('APP_USE_WATCH_TERMINAL'));
  assert.equal(await f.next(first), last);
});

test('stop aborts idle wait, awaits in-flight cleanup and never uses the parent native run', async t => {
  const f = fixture(t), first = await f.create();
  f.state.sleepGate = deferred(); const pending = f.next(first); await tick();
  const stopping = f.engine.stop({ ...f.authority, signal: new AbortController().signal }, f.ref(first));
  let done = false; stopping.then(() => { done = true; }); await tick(); assert.equal(done, false); assert.equal(f.state.releases.length, 1);
  f.state.sleepGate.resolve(); const stopped = await stopping; await pending;
  assert.equal(stopped.state, 'canceled'); assert.equal(f.state.captures.length, 1);
  assert.ok(f.state.drains.every(scope => scope.runId !== 'parent-a')); assert.equal((await f.engine.stop(f.authority, f.ref(first))).state, 'canceled');
});

test('late capture after signal abort releases its new pin and publishes no baseline', async t => {
  const f = fixture(t); f.state.captureGate = deferred(); const pending = f.create(); await tick();
  f.call.abort(); f.state.captureGate.resolve(); const canceled = await pending;
  assert.equal(canceled.state, 'canceled'); assert.equal(canceled.successfulTicks, 0); assert.equal(canceled.change, null); assert.equal(f.state.releases.length, 1);
  assert.equal((await f.engine.stop(f.authority, f.ref(canceled))).state, 'canceled');
});

test('idle parent turn cancellation invalidates pin without a clock, and stop works after cancellation', async t => {
  const f = fixture(t), first = await f.create(), clocks = f.state.clocks.length; f.turn.abort(); await tick();
  assert.equal(f.state.releases.length, 1); assert.equal(f.state.clocks.length, clocks);
  const stopped = await f.engine.stop(f.authority, f.ref(first)); assert.equal(stopped.state, 'canceled'); assert.equal(f.state.clocks.length, clocks);
});

test('foreign host/Bot/parent run/revision/cross-binding requests cannot mutate a victim watch', async t => {
  const f = fixture(t), first = await f.create(), snapshot = f.engine.snapshots({ botId: 'bot-a' });
  for (const authority of [{ ...f.authority, hostId: 'other' }, { ...f.authority, botId: 'other' }, { ...f.authority, runId: 'other' }]) {
    await assert.rejects(f.engine.stop(authority, f.ref(first)), code('APP_USE_WATCH_SCOPE_DENIED'));
    await assert.rejects(f.engine.status(authority, f.ref(first)), code('APP_USE_WATCH_SCOPE_DENIED'));
  }
  await assert.rejects(f.engine.stop(f.authority, { ...f.ref(first), revision: 2 }), code('APP_USE_WATCH_SCOPE_DENIED'));
  assert.throws(() => f.engine.invoke(f.authority, f.binding, { watchRef: first.watchRef, tickNonce: 'x', bindingId: 'other' }), code('APP_USE_WATCH_SCOPE_DENIED'));
  assert.deepEqual(f.engine.snapshots({ botId: 'bot-a' }), snapshot); assert.equal(f.state.releases.length, 0);
});

test('pin substitution cancels and invalidates both tokens; current binding guard revocation cancels without capture', async t => {
  const f = fixture(t), first = await f.create({ intervalSeconds: 30 }), substitute = {};
  f.engine.capture = async () => ({ ...f.captureValue(), pinnedTarget: substitute }); const changed = await f.next(first);
  assert.equal(changed.reason, 'APP_USE_WATCH_TARGET_INVALID'); assert.deepEqual(f.state.releases.map(item => item.target), [substitute, f.pin]);
  const g = fixture(t), baseline = await g.create(); g.state.denied = true;
  const revoked = await g.next(baseline); assert.equal(revoked.reason, 'APP_USE_BINDING_REVOKED'); assert.equal(g.state.captures.length, 1);
});

test('window change is sampled pixels only; frame gaps and uncertain OCR do not fabricate messages', async t => {
  const f = fixture(t), first = await f.create({ intervalSeconds: 30 }); f.state.frame = 5;
  const moved = await f.next(first); assert.equal(moved.change.gap, true); assert.equal(moved.change.frameChanged, true); assert.equal(moved.change.messageSemantics, false);
  f.engine.capture = async () => { const value = f.captureValue(); value.observation.ocr.complete = false; return value; };
  const uncertain = await f.next(first, 'tick-2'); assert.equal(uncertain.change.change, 'visible_window_uncertain');
  assert.equal(Object.hasOwn(uncertain.change, 'newItems'), false);
});

const semantic = f => ({ scopeKind: 'conversation', evaluate: () => f.state.context });
test('semantic baseline emits zero items and independent markers preserve repeated text occurrences', async t => {
  const f = fixture(t), opts = semantic(f), first = await f.create({ intervalSeconds: 30 }, opts);
  assert.deepEqual(first.change.newItems, []); assert.equal(first.change.baseline, true);
  f.state.context.items.push({ id: 'b', text: 'identical', complete: true });
  const second = await f.next(first, 'tick-1', opts); assert.deepEqual(second.change.newItems, [{ id: 'b', text: 'identical' }]); assert.equal(second.change.kind, 'locally_observed_items');
  assert.equal(JSON.stringify(second).includes('delivered'), false);
});

test('semantic partial edges, duplicate IDs, scroll/viewport/frame changes and ambiguous alignment never invent items', async t => {
  for (const scenario of ['partial', 'duplicate', 'scroll', 'viewport', 'frame', 'reorder']) {
    const f = fixture(t), opts = semantic(f), first = await f.create({ intervalSeconds: 30 }, opts);
    if (scenario === 'partial') f.state.context.items.push({ id: 'b', text: 'edge', complete: false });
    else if (scenario === 'duplicate') f.state.context.items.push({ id: 'a', text: 'same marker', complete: true });
    else if (scenario === 'scroll') f.state.context.scrollChanged = true;
    else if (scenario === 'viewport') f.state.context.viewportKey = 'other';
    else if (scenario === 'frame') f.state.frame++;
    else f.state.context.items.unshift({ id: 'new-before', text: 'out of alignment', complete: true });
    const result = await f.next(first, 'tick-1', opts); assert.deepEqual(result.change.newItems, []);
    if (scenario !== 'partial') assert.equal(result.change.gap, true);
    if (scenario === 'partial') { f.state.context.items[1].complete = true; const promoted = await f.next(first, 'tick-2', opts); assert.deepEqual(promoted.change.newItems, []); }
  }
});

test('semantic identity mismatch cancels even identical PNG; incomplete known identity pauses and rebaseline follows gap', async t => {
  const f = fixture(t), opts = semantic(f), first = await f.create({ intervalSeconds: 30 }, opts); f.state.context.accountKey = 'different';
  const mismatch = await f.next(first, 'tick-1', opts); assert.equal(mismatch.reason, 'APP_USE_WATCH_IDENTITY_CHANGED'); assert.equal(mismatch.state, 'canceled');
  const g = fixture(t), context = semantic(g), baseline = await g.create({ intervalSeconds: 30 }, context); g.state.context.complete = false;
  const paused = await g.next(baseline, 'tick-1', context); assert.equal(paused.state, 'paused');
  g.state.context.complete = true; g.state.context.items.push({ id: 'b', text: 'unseen gap', complete: true });
  const resumed = await g.next(baseline, 'tick-2', context); assert.deepEqual(resumed.change.newItems, []); assert.equal(resumed.change.gap, true);
});

test('per-tick result bytes, semantic baseline bounds and stored receipts remain bounded', async t => {
  const f = fixture(t); f.engine.capture = async () => { const value = f.captureValue(); value.observation.ocr.lines = Array.from({ length: 100 }, () => ({ text: '界'.repeat(4096) })); return value; };
  const result = await f.create(); assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 16384); assert.equal(result.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(f.engine.snapshots({ botId: 'bot-a' }))) < 17000);
  const g = fixture(t), opts = semantic(g); g.state.context.items = Array.from({ length: 257 }, (_, i) => ({ id: String(i), text: 'a', complete: true }));
  assert.equal((await g.create({}, opts)).state, 'canceled');
  const h = fixture(t); h.state.context.items = Array.from({ length: 100 }, (_, i) => ({ id: String(i), text: 'a'.repeat(3000), complete: true }));
  const limited = await h.create({}, semantic(h)); assert.equal(limited.reason, 'APP_USE_WATCH_CONTEXT_LIMIT');
});

test('terminal capacity has no nonce eviction and parent close frees only its successfully cleaned records', async t => {
  const f = fixture(t);
  for (let i = 0; i < 8; i++) await f.create({ watchRequestNonce: 'nonce-' + i, maxAttempts: 1 });
  assert.equal(f.engine.snapshots({ botId: 'bot-a' }).length, 8);
  assert.throws(() => f.create({ watchRequestNonce: 'ninth', maxAttempts: 1 }), code('APP_USE_WATCH_RESOURCE_LIMIT'));
  const captures = f.state.captures.length; assert.equal((await f.create({ watchRequestNonce: 'nonce-0', maxAttempts: 1 })).attempts, 1); assert.equal(f.state.captures.length, captures);
  await f.engine.closeScope({ botId: 'bot-a', runId: 'another' }); assert.equal(f.engine.snapshots({ botId: 'bot-a' }).length, 8);
  await f.engine.closeScope({ botId: 'bot-a', runId: 'parent-a' }); assert.equal(f.engine.snapshots({ botId: 'bot-a' }).length, 0);
  assert.equal((await f.create({ watchRequestNonce: 'ninth', maxAttempts: 1 })).successfulTicks, 1);
});

test('cleanup failures retain reference, block replacement, and explicit stop retries actual watch-only cleanup', async t => {
  const f = fixture(t), first = await f.create(); f.state.drainError = Object.assign(new Error('unconfirmed'), { code: 'NATIVE_CLEANUP_FAILED' });
  await assert.rejects(f.engine.stop(f.authority, f.ref(first)), code('NATIVE_CLEANUP_FAILED'));
  assert.equal(f.engine.snapshots({ botId: 'bot-a' })[0].state, 'cleanup_failed');
  assert.throws(() => f.create({ watchRequestNonce: 'other' }), code('APP_USE_WATCH_BUSY'));
  await assert.rejects(f.engine.closeScope({ botId: 'bot-a' }), code('APP_USE_WATCH_CLEANUP_FAILED'));
  assert.equal(f.engine.snapshots({ botId: 'bot-a' }).length, 1);
  f.state.drainError = null; assert.equal((await f.engine.stop(f.authority, f.ref(first))).state, 'canceled');
  await f.engine.closeScope({ botId: 'bot-a', runId: 'parent-a' }); assert.equal(f.engine.snapshots({ botId: 'bot-a' }).length, 0);
});

test('option bounds fail before hooks; status checks expiry via clock only and never resumes capture', async t => {
  const f = fixture(t);
  for (const patch of [{ intervalSeconds: 29 }, { intervalSeconds: 61 }, { durationSeconds: 0 }, { durationSeconds: 601 }, { maxAttempts: 0 }, { maxAttempts: 21 }]) assert.throws(() => f.create(patch), code('APP_USE_WATCH_INVALID_ARGS'));
  assert.equal(f.state.clocks.length, 0);
  const first = await f.create({ durationSeconds: 1 }); f.state.now += 1000;
  const result = await f.engine.status(f.authority, f.ref(first)); assert.equal(result.reason, 'APP_USE_WATCH_EXPIRED'); assert.equal(f.state.captures.length, 1);
});

test('twenty attempted samples is a hard cap; default duration can finish earlier and no timer self-resumes', async t => {
  const f = fixture(t), first = await f.create({ intervalSeconds: 30 }); let result = first;
  for (let i = 1; i < 20; i++) result = await f.next(first, 'attempt-' + i);
  assert.equal(result.state, 'completed'); assert.equal(result.attempts, 20); assert.equal(result.successfulTicks, 20); assert.equal(f.state.captures.length, 20);
  const g = fixture(t), baseline = await g.create(); let limited;
  for (let i = 1; i <= 10; i++) limited = await g.next(baseline, 'attempt-' + i);
  assert.equal(limited.state, 'canceled'); assert.equal(limited.reason, 'APP_USE_WATCH_EXPIRED'); assert.equal(limited.attempts, 11); assert.equal(limited.successfulTicks, 10);
  assert.equal(g.state.captures.length, 10); await tick(); assert.equal(g.state.captures.length, 10);
});

test('host capacity retains all sixty-four lifecycle nonce proofs until explicit parent close', async t => {
  const f = fixture(t);
  for (let bot = 0; bot < 8; bot++) {
    const authority = { ...f.authority, botId: 'bot-' + bot, runId: 'parent-' + bot, turnSignal: new AbortController().signal };
    const binding = { ...f.binding, ownerBotId: authority.botId };
    for (let i = 0; i < 8; i++) await f.engine.invoke(authority, binding, { watchRequestNonce: 'nonce-' + i, maxAttempts: 1 });
  }
  assert.throws(() => f.engine.invoke({ ...f.authority, botId: 'ninth' }, { ...f.binding, ownerBotId: 'ninth' }, { watchRequestNonce: 'other' }), code('APP_USE_WATCH_RESOURCE_LIMIT'));
  assert.equal(f.state.captures.length, 64);
  await f.engine.closeScope({ botId: 'bot-0', runId: 'parent-0' });
  assert.equal((await f.engine.invoke({ ...f.authority, botId: 'ninth' }, { ...f.binding, ownerBotId: 'ninth' }, { watchRequestNonce: 'other', maxAttempts: 1 })).successfulTicks, 1);
});

test('cancellation during clock or cleanup prevents late successful publish and stop awaits cleanup gate', async t => {
  const f = fixture(t), gate = deferred();
  f.engine.clock = async () => { await gate.promise; return { source: 'mach_continuous_time', includesSleep: true, continuousMilliseconds: 1000, bootId: 'boot', sessionId: 'session' }; };
  const pending = f.create(); await tick(); f.call.abort(); gate.resolve(); const result = await pending;
  assert.equal(result.successfulTicks, 0); assert.equal(f.state.captures.length, 0);
  const g = fixture(t); g.state.captureGate = deferred(); const captured = g.create(); await tick();
  const ref = g.engine.snapshots({ botId: 'bot-a' })[0], stopping = g.engine.stop(g.authority, ref); let stopped = false; stopping.then(() => { stopped = true; });
  await tick(); assert.equal(stopped, false); g.state.captureGate.resolve();
  const late = await captured; await stopping; assert.equal(late.successfulTicks, 0); assert.equal(late.change, null); assert.equal(g.state.releases.length, 1);
});

test('a queued capture gets a fixed deadline and cannot cause a catch-up sample after expiry', async t => {
  const f = fixture(t), queued = deferred(); let actualSamples = 0, entries = 0;
  f.engine.capture = async (authority, binding, options) => { entries++; await queued.promise; if (f.state.now >= options.deadline) throw Object.assign(new Error('expired'), { code: 'APP_USE_WATCH_EXPIRED' }); actualSamples++; return f.captureValue(); };
  const pending = f.create({ durationSeconds: 1 }); await tick(); f.state.now += 1000; queued.resolve();
  const result = await pending; assert.equal(result.reason, 'APP_USE_WATCH_EXPIRED'); assert.equal(result.successfulTicks, 0); assert.equal(entries, 1); assert.equal(actualSamples, 0);
});

test('paused/failed calls and status never re-emit the previous tick semantic additions', async t => {
  const f = fixture(t), opts = semantic(f), first = await f.create({ intervalSeconds: 30 }, opts);
  f.state.context.items.push({ id: 'b', text: 'once', complete: true }); const delta = await f.next(first, 'added', opts); assert.equal(delta.change.newItems.length, 1);
  const status = await f.engine.status(f.authority, f.ref(first)); assert.equal(status.change, null);
  f.state.captureError = Object.assign(new Error('blocked'), { code: 'APP_USE_WATCH_PAUSED', watchPause: true, reason: 'OCCLUDED' });
  const paused = await f.next(first, 'paused', opts); assert.equal(paused.state, 'paused'); assert.equal(paused.change, null);
  assert.equal((await f.next(first, 'added', opts)), delta);
});

test('duplicate pending stop joins one cleanup; pin invalidation failure remains retryable', async t => {
  const f = fixture(t), first = await f.create(); f.state.drainGate = deferred(); const count = f.state.drains.length;
  const one = f.engine.stop(f.authority, f.ref(first)), two = f.engine.stop(f.authority, f.ref(first)); assert.equal(one, two);
  await tick(); assert.equal(f.state.drains.length, count + 1); f.state.drainGate.resolve(); const result = await one;
  assert.equal(await f.engine.stop(f.authority, f.ref(first)), result); assert.equal(f.state.drains.length, count + 1);
  const g = fixture(t), baseline = await g.create(); g.state.releaseError = Object.assign(new Error('token still held'), { code: 'APP_USE_WATCH_TARGET_INVALID' });
  await assert.rejects(g.engine.stop(g.authority, g.ref(baseline)), code('APP_USE_WATCH_TARGET_INVALID'));
  assert.throws(() => g.create({ watchRequestNonce: 'different' }), code('APP_USE_WATCH_BUSY'));
  g.state.releaseError = null; assert.equal((await g.engine.stop(g.authority, g.ref(baseline))).state, 'canceled');
});

test('normal capture and known pause preserve pin because parent drain would invalidate it', async t => {
  const f = fixture(t); let invalidated = false;
  f.engine.drain = async scope => { f.state.drains.push(scope); invalidated = true; };
  f.engine.capture = async (authority, binding, options) => {
    if (options.pinnedTarget && invalidated) throw Object.assign(new Error('invalidated'), { code: 'APP_USE_WATCH_TARGET_INVALID' });
    f.state.captures.push(options); if (f.state.captureError) throw f.state.captureError; return f.captureValue();
  };
  const first = await f.create({ intervalSeconds: 30 }); assert.equal(invalidated, false);
  const second = await f.next(first); assert.equal(second.successfulTicks, 2); assert.equal(f.state.drains.length, 0);
  f.state.captureError = Object.assign(new Error('pause'), { code: 'APP_USE_WATCH_PAUSED', reason: 'OCCLUDED' });
  assert.equal((await f.next(first, 'pause')).state, 'paused'); assert.equal(f.state.drains.length, 0);
  f.state.captureError = null; assert.equal((await f.next(first, 'resume')).successfulTicks, 3); assert.equal(invalidated, false);
  await f.engine.stop(f.authority, f.ref(first)); assert.equal(invalidated, true);
});

test('capture gets immutable review/minimum clock and both mandatory capture clocks enforce source/boot/order/deadline', async t => {
  for (const scenario of ['missing-before', 'missing-after', 'source', 'boot', 'before-minimum', 'after-backward', 'expired']) {
    const f = fixture(t);
    f.engine.capture = async (authority, binding, options) => {
      assert.equal(options.minimumClock, 1000); assert.equal(Object.isFrozen(options.review), true);
      assert.deepEqual(options.review, { intervalSeconds: 60, durationSeconds: 600, maxAttempts: 20, scopeKind: 'window' });
      const value = f.captureValue(), scope = value.passiveScope;
      if (scenario === 'missing-before') delete scope.captureClockBefore;
      else if (scenario === 'missing-after') delete scope.captureClockAfter;
      else if (scenario === 'source') scope.captureClockBefore.source = 'wall';
      else if (scenario === 'boot') scope.captureClockAfter.bootId = 'other';
      else if (scenario === 'before-minimum') scope.captureClockBefore.continuousMilliseconds = 999;
      else if (scenario === 'after-backward') scope.captureClockAfter.continuousMilliseconds = 999;
      else scope.captureClockAfter.continuousMilliseconds = options.deadline;
      return value;
    };
    const result = await f.create(); assert.equal(result.state, 'canceled'); assert.equal(result.successfulTicks, 0);
    assert.equal(result.reason, scenario === 'expired' ? 'APP_USE_WATCH_EXPIRED' : 'APP_USE_WATCH_CLOCK_INVALID'); assert.equal(f.state.releases.length, 1);
  }
});

test('projection truncation never labels omitted OCR as complete, and frame movement reports a visual gap', async t => {
  const f = fixture(t);
  f.engine.capture = async () => { const value = f.captureValue(); value.observation.ocr.lines = Array.from({ length: 101 }, () => ({ text: 'short' })); return value; };
  const first = await f.create({ intervalSeconds: 30 }); assert.equal(first.change.lines.length, 100); assert.equal(first.change.linesTruncated, true); assert.equal(first.change.complete, false); assert.equal(first.truncated, true);
  f.state.frame++; const second = await f.next(first); assert.equal(second.change.change, 'visible_window_changed'); assert.equal(second.change.gap, true);
  const g = fixture(t); g.engine.capture = async () => { const value = g.captureValue(); value.observation.ocr.lines = Array.from({ length: 100 }, () => ({ text: 'x'.repeat(4096) })); return value; };
  const bounded = await g.create(); assert.equal(bounded.truncated, true); assert.equal(bounded.change.complete, false); assert.equal(bounded.change.linesTruncated, true);
});

test('pause time starts before queued capture, so prolonged queue time consumes the continuous pause budget', async t => {
  const f = fixture(t), first = await f.create({ intervalSeconds: 30 });
  f.engine.capture = async () => { f.state.now += 60000; throw Object.assign(new Error('covered'), { code: 'APP_USE_WATCH_PAUSED', reason: 'OCCLUDED' }); };
  const result = await f.next(first); assert.equal(result.state, 'canceled'); assert.equal(result.reason, 'APP_USE_WATCH_PAUSE_EXPIRED'); assert.equal(result.successfulTicks, 1);
});

test('cancel or stop during final terminal drain wins over a staged last-attempt result', async t => {
  for (const cancellation of ['signal', 'stop']) {
    const f = fixture(t); f.state.drainGate = deferred(); const pending = f.create({ maxAttempts: 1 }); await tick();
    let stopping;
    if (cancellation === 'signal') f.call.abort();
    else stopping = f.engine.stop(f.authority, f.engine.snapshots({ botId: 'bot-a' })[0]);
    f.state.drainGate.resolve(); const result = await pending; await stopping;
    assert.equal(result.state, 'canceled'); assert.equal(result.change, null); assert.equal(f.state.releases.length, 1);
  }
});

test('creation and tick nonce namespaces cannot alias, and missing original guard never grants authority', async t => {
  const f = fixture(t), first = await f.create({ intervalSeconds: 30 });
  const second = await f.next(first, 'create'); assert.equal(second.attempts, 2); assert.equal(second.successfulTicks, 2);
  const g = fixture(t), invalid = { ...g.authority }; delete invalid.guard;
  const zero = await g.engine.invoke(invalid, g.binding, { watchRequestNonce: 'bad' });
  assert.equal(zero.state, 'canceled'); assert.equal(zero.successfulTicks, 0); assert.equal(g.state.clocks.length, 0);
});

test('cached cleanup failure receipts omit unbounded native messages and remain idempotent', async t => {
  const f = fixture(t); f.state.drainError = Object.assign(new Error('private-native-detail'.repeat(100000)), { code: 'NATIVE_CLEANUP_FAILED', attachment: 'x'.repeat(1000000) });
  let firstError, duplicateError;
  try { await f.create({ maxAttempts: 1 }); } catch (error) { firstError = error; }
  try { await f.create({ maxAttempts: 1 }); } catch (error) { duplicateError = error; }
  assert.equal(firstError, duplicateError); assert.equal(firstError.code, 'NATIVE_CLEANUP_FAILED'); assert.equal(firstError.cleanupRequired, true);
  assert.ok(firstError.message.length < 200); assert.equal(firstError.attachment, undefined); assert.equal(firstError.cause.code, 'AGENT_CLEANUP_FAILED');
});

test('stop and binding revocation retain same-run create proofs and the eight-record limit until parent close', async t => {
  const f = fixture(t), first = await f.create();
  await f.engine.closeScope({ botId: 'bot-a', bindingId: 'binding-a' });
  assert.equal(f.engine.snapshots({ botId: 'bot-a' }).length, 1); assert.equal(f.engine.snapshots({ botId: 'bot-a' })[0].state, 'canceled');
  assert.equal(await f.create(), first); assert.equal(f.state.captures.length, 1);
  const rebound = { ...f.binding, bindingId: 'new-binding', revision: 2 };
  assert.throws(() => f.engine.invoke(f.authority, rebound, { watchRequestNonce: 'create-nonce' }), code('APP_USE_WATCH_NONCE_CONFLICT'));
  for (let i = 1; i < 8; i++) {
    const record = await f.engine.invoke(f.authority, rebound, { watchRequestNonce: 'later-' + i, maxAttempts: 1 });
    await f.engine.stop(f.authority, { watchRef: record.watchRef, bindingId: rebound.bindingId, revision: 2 });
    await f.engine.closeScope({ botId: 'bot-a', bindingId: rebound.bindingId });
  }
  assert.equal(f.engine.snapshots({ botId: 'bot-a' }).length, 8);
  assert.throws(() => f.engine.invoke(f.authority, rebound, { watchRequestNonce: 'ninth', maxAttempts: 1 }), code('APP_USE_WATCH_RESOURCE_LIMIT'));
  await f.engine.closeScope({ botId: 'bot-a' }); assert.equal(f.engine.snapshots({ botId: 'bot-a' }).length, 8);
  await f.engine.closeScope({ botId: 'bot-a', runId: 'parent-a' }); assert.equal(f.engine.snapshots({ botId: 'bot-a' }).length, 0);
  assert.equal((await f.engine.invoke(f.authority, rebound, { watchRequestNonce: 'create-nonce', maxAttempts: 1 })).successfulTicks, 1);
});

test('only an explicit trusted whole-Bot forget may clear without a parent run close', async t => {
  const f = fixture(t); await f.create({ maxAttempts: 1 });
  await f.engine.closeScope({ botId: 'bot-a' }); assert.equal(f.engine.snapshots({ botId: 'bot-a' }).length, 1);
  await assert.rejects(f.engine.closeScope({ botId: 'bot-a', bindingId: 'binding-a', forget: true }), code('APP_USE_WATCH_SCOPE_DENIED'));
  await f.engine.closeScope({ botId: 'bot-a', forget: true }); assert.equal(f.engine.snapshots({ botId: 'bot-a' }).length, 0);
});

test('initial clock cleanup failure reports once and only explicit stop retries its derived run', async t => {
  for (const [nativeCode, flags] of [['NATIVE_CLEANUP_TIMEOUT', {}], ['NATIVE_IO', { cleanupConfirmed: false }],
    ['HOST_CLOCK_FAILED', { cleanupRequired: true }], ['HOST_CLOCK_FAILED', { cause: Object.assign(new Error('nested'), { cleanupConfirmed: false }) }]]) {
    await t.test(nativeCode + '-' + Object.keys(flags).join('-'), async t => {
      const f = fixture(t), scopes = [];
      f.engine.clock = async scoped => { scopes.push(scoped); throw Object.assign(new Error('private detail'.repeat(10000)), { code: nativeCode, ...flags, attachment: 'private' }); };
      const pending = f.create();
      await assert.rejects(pending, error => error.code === nativeCode && error.cleanupRequired === true && error.cause.code === 'AGENT_CLEANUP_FAILED' && error.message.length < 200 && error.attachment === undefined);
      const retained = f.engine.snapshots({ botId: 'bot-a' })[0];
      assert.equal(retained.state, 'cleanup_failed'); assert.equal(retained.reason, nativeCode); assert.equal(retained.change, null);
      assert.equal(retained.successfulTicks, 0); assert.equal(scopes.length, 1); assert.equal(f.state.captures.length, 0); assert.equal(f.state.drains.length, 0);
      assert.equal(f.create(), pending); await assert.rejects(pending, code(nativeCode));
      assert.equal((await f.engine.status(f.authority, f.ref(retained))).state, 'cleanup_failed');
      assert.equal(scopes.length, 1); assert.equal(f.state.drains.length, 0);
      assert.throws(() => f.create({ watchRequestNonce: 'replacement' }), code('APP_USE_WATCH_BUSY'));
      const stopped = await f.engine.stop(f.authority, f.ref(retained));
      assert.equal(stopped.state, 'canceled'); assert.equal(stopped.change, null); assert.equal(f.state.drains.length, 1);
      assert.deepEqual(f.state.drains[0], { botId: f.authority.botId, runId: scopes[0].runId });
      assert.notEqual(scopes[0].runId, f.authority.runId);
      assert.equal(await f.engine.stop(f.authority, f.ref(retained)), stopped); assert.equal(f.state.drains.length, 1);
    });
  }
});

test('paused capture followup clock cleanup failure retains failure without another drain until explicit stop', async t => {
  const f = fixture(t); let clocks = 0;
  f.state.captureError = Object.assign(new Error('covered'), { code: 'APP_USE_WATCH_PAUSED', reason: 'OCCLUDED', watchPause: true, pinnedTarget: f.pin });
  f.engine.clock = async scoped => {
    if (++clocks === 3) throw Object.assign(new Error('unconfirmed cleanup'), { code: 'NATIVE_CLEANUP_TIMEOUT', cleanupConfirmed: false });
    return f.hooks.clock(scoped);
  };
  await assert.rejects(f.create(), error => error.code === 'NATIVE_CLEANUP_TIMEOUT' && error.cleanupRequired === true);
  const retained = f.engine.snapshots({ botId: 'bot-a' })[0];
  assert.equal(retained.state, 'cleanup_failed'); assert.equal(retained.reason, 'NATIVE_CLEANUP_TIMEOUT'); assert.equal(retained.change, null);
  assert.equal(retained.successfulTicks, 0); assert.equal(f.state.captures.length, 1); assert.equal(clocks, 3);
  assert.equal(f.state.releases.length, 1); assert.equal(f.state.drains.length, 0);
  const stopped = await f.engine.stop(f.authority, f.ref(retained)); assert.equal(stopped.state, 'canceled');
  assert.equal(f.state.drains.length, 1); assert.equal(f.state.drains[0].runId, f.state.captures[0].scoped.runId);
});

test('status clock cleanup failure surfaces a bounded failure and never reenters parent cleanup before explicit stop', async t => {
  const f = fixture(t), first = await f.create(); let clockCalls = 0;
  f.engine.clock = async () => { clockCalls++; throw Object.assign(new Error('private native detail'.repeat(10000)), { code: 'NATIVE_CLEANUP_TIMEOUT', cleanupConfirmed: false, attachment: 'private' }); };
  await assert.rejects(f.engine.status(f.authority, f.ref(first)), error => error.code === 'NATIVE_CLEANUP_TIMEOUT' && error.cleanupRequired === true && error.cause.code === 'AGENT_CLEANUP_FAILED' && error.message.length < 200 && error.attachment === undefined);
  const retained = f.engine.snapshots({ botId: 'bot-a' })[0];
  assert.equal(retained.state, 'cleanup_failed'); assert.equal(retained.reason, 'NATIVE_CLEANUP_TIMEOUT'); assert.equal(retained.change, null);
  assert.equal(retained.successfulTicks, 1); assert.equal(f.state.captures.length, 1); assert.equal(clockCalls, 1);
  assert.equal(f.state.drains.length, 0); assert.equal(f.state.releases.length, 1);
  assert.equal((await f.engine.status(f.authority, f.ref(first))).state, 'cleanup_failed');
  assert.equal(clockCalls, 1); assert.equal(f.state.drains.length, 0);
  const stopped = await f.engine.stop(f.authority, f.ref(first)); assert.equal(stopped.state, 'canceled');
  assert.equal(f.state.drains.length, 1); assert.equal(f.state.drains[0].runId, f.state.captures[0].scoped.runId);
});
