import test from 'node:test';
import assert from 'node:assert/strict';
import { createIdleDemoScheduler } from '../demo/idle-demo-scheduler.mjs';

const flush = async () => { await Promise.resolve(); await Promise.resolve(); };
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function setup(options = {}) {
  let time = 0;
  let id = 0;
  const timers = new Map();
  const callbacks = new Map();
  const calls = { opens: [], steps: [], cancels: [], changes: [] };
  const scheduler = createIdleDemoScheduler({
    now: () => time,
    setTimer(callback, delay) {
      const key = ++id;
      timers.set(key, { at: time + delay, callback });
      callbacks.set(key, callback);
      return key;
    },
    clearTimer: key => timers.delete(key),
    onOpen: () => calls.opens.push(time),
    onStep: value => { calls.steps.push({ ...value, at: time }); return options.reply?.(value) ?? Promise.resolve(true); },
    onCancel: epoch => calls.cancels.push({ epoch, at: time }),
    onChange: value => calls.changes.push(value),
    ...options,
  });
  async function advance(duration) {
    const target = time + duration;
    for (;;) {
      const next = [...timers.entries()].filter(([, value]) => value.at <= target)
        .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (!next) break;
      timers.delete(next[0]);
      time = next[1].at;
      next[1].callback();
      await flush();
    }
    time = target;
    await flush();
  }
  const ready = (patch = {}) => scheduler.setContext({ visible: true, expanded: true, ready: true, ...patch });
  return { scheduler, calls, advance, ready, timers, callbacks };
}

test('starts paused and requires 20 seconds since the latest activity', async () => {
  const { scheduler, calls, ready, advance } = setup();
  assert.deepEqual(scheduler.getState(), { enabled: true, phase: 'paused', epoch: 0, scene: null, reason: 'offscreen', idleMs: 20000 });
  ready();
  await advance(19999);
  assert.equal(calls.steps.length, 0);
  scheduler.activity();
  await advance(19999);
  assert.equal(calls.steps.length, 0);
  await advance(1);
  assert.equal(calls.steps[0].scene, 'brain');
  assert.equal(calls.steps[0].at, 39999);
});

test('waits seven seconds after each acknowledgement and loops scenes', async () => {
  const { calls, ready, advance } = setup();
  ready();
  await advance(20000);
  await advance(6999);
  assert.equal(calls.steps.length, 1);
  await advance(1);
  await advance(21000);
  assert.deepEqual(calls.steps.map(value => value.scene), ['brain', 'scout', 'design', 'board', 'brain']);
});

test('human activity cancels immediately and a stale acknowledgement cannot restart playback', async () => {
  const first = deferred();
  const { scheduler, calls, ready, advance, timers } = setup({ reply: () => first.promise });
  ready();
  await advance(20000);
  const playingEpoch = calls.steps[0].epoch;
  scheduler.activity();
  assert.ok(calls.cancels.at(-1).epoch > playingEpoch);
  assert.equal(scheduler.getState().phase, 'waiting');
  const activeTimer = [...timers.keys()];
  first.resolve(true);
  await flush();
  assert.deepEqual([...timers.keys()], activeTimer);
  await advance(19999);
  assert.equal(calls.steps.length, 1);
  await advance(1);
  assert.equal(calls.steps[1].scene, 'brain');
});

test('a cleared timer callback cannot fire in the new generation', async () => {
  const { scheduler, calls, ready, advance, timers, callbacks } = setup();
  ready();
  const staleTimer = callbacks.get([...timers.keys()][0]);
  await advance(15000);
  scheduler.activity();
  staleTimer();
  await advance(5000);
  assert.equal(calls.steps.length, 0);
  await advance(15000);
  assert.equal(calls.steps.length, 1);
});

test('disabled autoplay survives activity, visibility changes and reset until explicitly enabled', async () => {
  const { scheduler, calls, ready, advance, timers } = setup();
  ready();
  scheduler.setEnabled(false);
  scheduler.activity();
  scheduler.setContext({ visible: false });
  ready();
  scheduler.reset();
  scheduler.setContext({ ready: true });
  await advance(100000);
  assert.equal(calls.steps.length, 0);
  assert.equal(timers.size, 0);
  assert.equal(scheduler.getState().reason, 'disabled');
  scheduler.setEnabled(true);
  await advance(19999);
  assert.equal(calls.steps.length, 0);
  await advance(1);
  assert.equal(calls.steps.length, 1);
});

for (const property of ['visible', 'pageVisible']) {
  test(`${property} loss cancels immediately and return starts a fresh idle period`, async () => {
    const pending = deferred();
    const { scheduler, calls, ready, advance, timers } = setup({ reply: () => pending.promise });
    ready();
    await advance(20000);
    scheduler.setContext({ [property]: false });
    assert.equal(scheduler.getState().phase, 'paused');
    assert.equal(timers.size, 0);
    pending.resolve(true);
    await advance(100000);
    assert.equal(calls.steps.length, 1);
    scheduler.setContext({ [property]: true });
    await advance(19999);
    assert.equal(calls.steps.length, 1);
    await advance(1);
    assert.equal(calls.steps.length, 2);
  });
}

test('blocking a draft or modal stops playback until unblocked and idle again', async () => {
  const { scheduler, calls, ready, advance } = setup();
  ready();
  await advance(20000);
  scheduler.setContext({ blocked: true });
  const blockedEpoch = scheduler.getState().epoch;
  assert.equal(scheduler.getState().reason, 'blocked');
  await advance(100000);
  assert.equal(calls.steps.length, 1);
  scheduler.setContext({ blocked: false });
  assert.ok(scheduler.getState().epoch > blockedEpoch);
  await advance(19999);
  assert.equal(calls.steps.length, 1);
  await advance(1);
  assert.equal(calls.steps[1].scene, 'scout');
});

test('never queues overlapping automatic steps while waiting for acknowledgement', async () => {
  const first = deferred();
  const { calls, ready, advance } = setup({ reply: () => first.promise });
  ready();
  await advance(20000);
  await advance(60000);
  assert.equal(calls.steps.length, 1);
  first.resolve(true);
  await flush();
  await advance(6999);
  assert.equal(calls.steps.length, 1);
  await advance(1);
  assert.equal(calls.steps[1].at, 87000);
});

test('manual choice takes priority immediately, even when autoplay is disabled', async () => {
  const old = deferred();
  let replies = 0;
  const { scheduler, calls, ready, advance } = setup({ reply: () => replies++ === 0 ? old.promise : Promise.resolve(true) });
  ready();
  await advance(20000);
  assert.equal(scheduler.choose('design'), true);
  assert.deepEqual(calls.steps.map(value => [value.scene, value.mode]), [['brain', 'auto'], ['design', 'manual']]);
  assert.ok(calls.steps[1].epoch > calls.steps[0].epoch);
  old.resolve(true);
  await flush();
  await advance(19999);
  assert.equal(calls.steps.length, 2);
  await advance(1);
  assert.equal(calls.steps[2].scene, 'board');
  scheduler.setEnabled(false);
  assert.equal(scheduler.choose('scout'), true);
  await advance(100000);
  assert.equal(calls.steps.length, 4);
});

test('manual choice requires a ready, visible, expanded and unblocked demo', () => {
  const { scheduler, calls, ready } = setup();
  assert.equal(scheduler.choose('brain'), false);
  ready({ blocked: true });
  assert.equal(scheduler.choose('design'), false);
  ready({ blocked: false, ready: false });
  assert.equal(scheduler.choose('design'), false);
  ready({ expanded: false, allowAutoOpen: false });
  assert.equal(scheduler.choose('design'), false);
  ready({ failed: true });
  assert.equal(scheduler.choose('design'), false);
  ready({ failed: false });
  assert.equal(scheduler.choose('unknown'), false);
  assert.equal(calls.steps.length, 0);
});

test('opens a collapsed demo once after idle, waits for ready, then starts immediately', async () => {
  const { scheduler, calls, advance } = setup();
  scheduler.setContext({ visible: true });
  await advance(19999);
  assert.equal(calls.opens.length, 0);
  await advance(1);
  assert.equal(calls.opens.length, 1);
  assert.equal(scheduler.getState().phase, 'loading');
  await advance(60000);
  assert.equal(calls.opens.length, 1);
  assert.equal(calls.steps.length, 0);
  scheduler.setContext({ expanded: true });
  assert.equal(calls.steps.length, 0);
  scheduler.setContext({ ready: true });
  assert.equal(calls.steps.length, 1);
  assert.equal(calls.steps[0].at, 80000);
});

test('collapsed auto-open opt-out waits for explicit opening and respects the idle clock', async () => {
  const { scheduler, calls, advance } = setup();
  scheduler.setContext({ visible: true, allowAutoOpen: false });
  await advance(100000);
  assert.equal(calls.opens.length, 0);
  scheduler.activity();
  scheduler.setContext({ expanded: true, ready: true });
  await advance(19999);
  assert.equal(calls.steps.length, 0);
  await advance(1);
  assert.equal(calls.steps.length, 1);
});

test('failed context never auto-opens or advances until cleared', async () => {
  const { scheduler, calls, ready, advance } = setup();
  ready({ failed: true });
  await advance(100000);
  assert.equal(calls.opens.length, 0);
  assert.equal(calls.steps.length, 0);
  assert.equal(scheduler.getState().reason, 'failed');
  scheduler.setContext({ failed: false });
  await advance(20000);
  assert.equal(calls.steps.length, 1);
});

test('a blocked acknowledgement pauses and a rejected acknowledgement fails closed', async () => {
  let replies = 0;
  const { scheduler, calls, ready, advance } = setup({ reply: () => replies++ === 0 ? Promise.resolve(false) : Promise.reject(new Error('fixture unavailable')) });
  ready();
  await advance(20000);
  assert.equal(scheduler.getState().reason, 'blocked');
  await advance(100000);
  assert.equal(calls.steps.length, 1);
  scheduler.setContext({ blocked: false });
  await advance(20000);
  assert.equal(scheduler.getState().reason, 'failed');
  await advance(100000);
  assert.equal(calls.steps.length, 2);
});

test('reset cancels old work, clears ready/blocked/failed, and restarts at the first scene', async () => {
  const old = deferred();
  const { scheduler, calls, ready, advance } = setup({ reply: () => old.promise });
  ready();
  assert.equal(scheduler.choose('design'), true);
  scheduler.setContext({ blocked: true, failed: true });
  scheduler.reset();
  assert.equal(scheduler.getState().scene, null);
  assert.equal(scheduler.getState().reason, 'loading');
  old.resolve(true);
  await flush();
  await advance(30000);
  assert.equal(calls.steps.length, 1);
  scheduler.setContext({ ready: true });
  assert.equal(calls.steps[1].scene, 'brain');
});

test('destroy sends a final cancellation and prevents all future work', async () => {
  const old = deferred();
  const { scheduler, calls, ready, advance, callbacks, timers } = setup({ reply: () => old.promise });
  ready();
  await advance(20000);
  const cancellations = calls.cancels.length;
  scheduler.destroy();
  assert.equal(calls.cancels.length, cancellations + 1);
  assert.equal(timers.size, 0);
  for (const callback of callbacks.values()) callback();
  old.resolve(true);
  scheduler.activity();
  scheduler.setEnabled(false);
  scheduler.setEnabled(true);
  ready();
  scheduler.reset();
  assert.equal(scheduler.choose('board'), false);
  scheduler.destroy();
  await advance(100000);
  assert.equal(calls.steps.length, 1);
  assert.equal(calls.cancels.length, cancellations + 1);
  assert.equal(scheduler.getState().reason, 'destroyed');
});

test('snapshots cannot mutate scheduler state and custom timing/scenes remain supported', async () => {
  const { scheduler, calls, ready, advance } = setup({ scenes: ['a', 'b'], idleMs: 10, stepMs: 3 });
  const snapshot = scheduler.getState();
  snapshot.enabled = false;
  ready();
  await advance(10);
  await advance(3);
  assert.deepEqual(calls.steps.map(value => value.scene), ['a', 'b']);
  assert.equal(scheduler.getState().enabled, true);
});
