'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { ScreenManager } = require('../src/screen');

function deferred() { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); promise.catch(() => {}); return { promise, resolve, reject }; }
const turn = () => new Promise(resolve => setImmediate(resolve));
async function until(fn, message, ms = 800) {
  const end = Date.now() + ms;
  while (!fn()) { if (Date.now() > end) throw Error(message); await new Promise(resolve => setTimeout(resolve, 2)); }
}

function fixture(options = {}) {
  const launched = [], windows = [], physical = new Set(); let peak = 0;
  const manager = new ScreenManager({ dir: process.cwd(), idleMs: 5000, waitMs: 300, ...options,
    createWindow(id) {
      launched.push(id);
      const win = new EventEmitter(), wc = new EventEmitter();
      let url = '', destroyed = false, attempts = 0, closing;
      const natural = deferred();
      Object.assign(wc, { session: new EventEmitter(), getURL: () => url, getTitle: () => id,
        stop() {}, setWindowOpenHandler() {}, capturePage: async () => ({ isEmpty: () => true }) });
      Object.assign(win, { webContents: wc, isDestroyed: () => destroyed, hide() {}, show() {},
        loadURL: async value => { if (win.navigationGate) await win.navigationGate.promise; url = value; },
        whenClosed: () => closing || natural.promise,
        destroy() {
          if (closing && !win.closeFailed) return closing;
          destroyed = true; win.closeFailed = false; attempts++;
          closing = Promise.resolve().then(async () => {
            if (win.closeGate) await win.closeGate.promise;
            if (win.failClose && attempts === 1) throw Object.assign(Error('fixture close failed'), { code: 'FIXTURE_CLOSE_FAILED' });
            physical.delete(win); natural.resolve(); win.emit('close-confirmed');
          }).catch(error => { win.closeFailed = true; throw error; });
          closing.catch(() => {});
          win.emit('closed');
          return closing;
        } });
      physical.add(win); peak = Math.max(peak, physical.size); windows.push(win); return win;
    } });
  return { manager, launched, windows, physical, peak: () => peak };
}

test('resource defaults are bounded and holds do not allocate an environment', async () => {
  const f = fixture();
  const release = f.manager.hold('identity_only', 'run_a');
  assert.equal(f.manager.resources().maxScreens, 2); assert.equal(f.manager.resources().inUse, 0);
  assert.deepEqual(f.launched, []); release(); release();
  assert.equal(f.manager.resources().holders, 0);
  for (const options of [{ maxScreens: 0 }, { maxScreens: 65 }, { maxScreens: '2' }, { idleMs: 0 }, { waitMs: 3600001 }]) {
    assert.throws(() => fixture(options), { code: 'BAD_SCREEN_RESOURCE_OPTIONS' });
  }
  await f.manager.shutdown();
});

test('third screen waits for actual close acknowledgement and physical occupancy never exceeds two', async () => {
  const f = fixture(), a = f.manager.hold('a', 'run_a'), b = f.manager.hold('b', 'run_b');
  await f.manager.navigate('a', 'http://fixture.test/a'); await f.manager.navigate('b', 'http://fixture.test/b');
  const closeGate = f.windows[0].closeGate = deferred(), progress = [];
  const pending = f.manager.navigate('c', 'http://fixture.test/c', { actor: 'agent', onWaiting: value => progress.push(value) });
  await turn(); assert.deepEqual(f.launched, ['a', 'b']); assert.equal(f.manager.resources().queued, 1);
  a(); await until(() => f.manager.resources().closing === 1, 'a must begin closing');
  assert.equal(f.manager.status('a').running, false); assert.equal(f.manager.resources().inUse, 2);
  assert.deepEqual(f.launched, ['a', 'b']);
  closeGate.resolve(); assert.equal((await pending).ok, true);
  assert.deepEqual(f.launched, ['a', 'b', 'c']); assert.equal(f.peak(), 2); assert.deepEqual(progress, [true, false]);
  b(); await f.manager.shutdown();
});

test('same Bot callers share one creation and cancellation is per caller', async () => {
  const f = fixture({ maxScreens: 1 }), release = f.manager.hold('a', 'run_a');
  await f.manager.navigate('a', 'http://fixture.test/a');
  const first = new AbortController();
  const one = f.manager.navigate('b', 'http://fixture.test/one', { actor: 'agent', signal: first.signal });
  const two = f.manager.navigate('b', 'http://fixture.test/two', { actor: 'agent' });
  first.abort(); assert.equal((await one).code, 'ABORTED'); assert.equal(f.manager.resources().queued, 1);
  release(); assert.equal((await two).ok, true);
  assert.equal(f.launched.filter(id => id === 'b').length, 1); assert.equal(f.peak(), 1);
  await f.manager.shutdown();
});

test('all callers canceled means a queued Bot is never launched', async () => {
  const f = fixture({ maxScreens: 1 }), release = f.manager.hold('a', 'run_a');
  await f.manager.navigate('a', 'http://fixture.test/a');
  const controllers = [new AbortController(), new AbortController()];
  const jobs = controllers.map(ctrl => f.manager.navigate('b', 'http://fixture.test/b', { actor: 'agent', signal: ctrl.signal }));
  controllers.forEach(ctrl => ctrl.abort());
  assert((await Promise.all(jobs)).every(result => result.code === 'ABORTED'));
  release(); await turn(); assert.equal(f.manager.resources().queued, 0); assert.deepEqual(f.launched, ['a']);
  await f.manager.shutdown();
});

test('queued permission is checked again before factory, not by replaying beforeDispatch', async () => {
  const f = fixture({ maxScreens: 1 }), release = f.manager.hold('a', 'run_a');
  await f.manager.navigate('a', 'http://fixture.test/a');
  let allowed = true, dispatched = 0;
  const pending = f.manager.navigate('b', 'http://fixture.test/b', { actor: 'agent',
    beforeAcquire() { if (!allowed) throw Object.assign(Error('revoked'), { code: 'PERMISSION_REVOKED' }); },
    beforeDispatch() { dispatched++; } });
  allowed = false; release();
  assert.equal((await pending).code, 'PERMISSION_REVOKED'); assert.equal(dispatched, 0); assert.deepEqual(f.launched, ['a']);
  await f.manager.shutdown();
});

test('one rejected same-Bot guard does not reject another valid caller', async () => {
  const f = fixture({ maxScreens: 1 }), release = f.manager.hold('a', 'run_a');
  await f.manager.navigate('a', 'http://fixture.test/a');
  let allowed = true;
  const bad = f.manager.navigate('b', 'http://fixture.test/bad', { actor: 'agent', beforeAcquire() {
    if (!allowed) throw Object.assign(Error('revoked'), { code: 'PERMISSION_REVOKED' });
  } });
  const good = f.manager.navigate('b', 'http://fixture.test/good', { actor: 'agent' });
  allowed = false; release();
  assert.equal((await bad).code, 'PERMISSION_REVOKED'); assert.equal((await good).ok, true);
  assert.equal(f.launched.filter(id => id === 'b').length, 1);
  await f.manager.shutdown();
});

test('close cancels a queued open and never resurrects it later', async () => {
  const f = fixture({ maxScreens: 1 }), release = f.manager.hold('a', 'run_a');
  await f.manager.navigate('a', 'http://fixture.test/a');
  const pending = f.manager.navigate('b', 'http://fixture.test/b');
  f.manager.close('b'); assert.equal((await pending).code, 'SCREEN_CLOSED');
  release(); await turn(); assert.deepEqual(f.launched, ['a']);
  await f.manager.shutdown();
});

test('close failure retains a slot until an explicit close retry succeeds', async () => {
  const f = fixture({ maxScreens: 1, waitMs: 100 }), release = f.manager.hold('a', 'run_a');
  await f.manager.navigate('a', 'http://fixture.test/a'); f.windows[0].failClose = true;
  f.manager.close('a'); await assert.rejects(f.manager.whenClosed('a'), /fixture close failed/);
  assert.equal(f.manager.resources().inUse, 1); assert.equal(f.manager.resources().closeFailed, 1);
  const pending = f.manager.navigate('b', 'http://fixture.test/b');
  assert.equal(f.manager.control('b', 'takeover', { create: true }).code, 'SCREEN_CAPACITY');
  await turn(); assert.deepEqual(f.launched, ['a']);
  assert.equal((await f.manager.closeAndWait('a')).ok, true);
  assert.equal((await pending).ok, true); assert.equal(f.peak(), 1);
  release(); await f.manager.shutdown();
});

test('late old close callbacks cannot release a newer same-Bot lease', async () => {
  const f = fixture({ maxScreens: 1 }); await f.manager.navigate('a', 'http://fixture.test/a');
  const old = f.windows[0]; await f.manager.closeAndWait('a');
  await f.manager.navigate('a', 'http://fixture.test/new'); const release = f.manager.hold('a', 'new_run');
  old.emit('closed'); old.emit('close-confirmed'); await turn();
  assert.equal(f.manager.resources().inUse, 1); assert.equal(f.manager.status('a').running, true);
  release(); await f.manager.shutdown();
});

test('idle timer releases resource while holds, human takeover and expired session pin remain distinct', async () => {
  const f = fixture({ idleMs: 15 });
  const release = f.manager.hold('a', 'thinking'); await f.manager.navigate('a', 'http://fixture.test/a');
  await new Promise(resolve => setTimeout(resolve, 25)); assert.equal(f.manager.resources().inUse, 1);
  f.manager.control('a', 'takeover'); release();
  await new Promise(resolve => setTimeout(resolve, 25)); assert.equal(f.manager.resources().inUse, 1);
  assert.equal(f.manager.status('a').owner, 'human');
  f.manager.control('a', 'takeover', { invalidate: true, protectResource: false });
  assert.equal(f.manager.status('a').owner, 'human');
  await until(() => f.manager.resources().inUse === 0, 'expired human protection should become idle');
  await f.manager.shutdown();
});

test('pending native operation cannot be pressure-reclaimed between requests', async () => {
  const f = fixture({ maxScreens: 1 });
  const gate = deferred();
  const original = f.manager.createWindow;
  f.manager.createWindow = id => { const win = original(id); if (id === 'a') win.navigationGate = gate; return win; };
  const first = f.manager.navigate('a', 'http://fixture.test/a');
  await until(() => f.manager.status('a').pending > 0, 'a must enter navigation');
  const second = f.manager.navigate('b', 'http://fixture.test/b'); await turn();
  assert.deepEqual(f.launched, ['a']); assert.equal(f.manager.resources().closing, 0);
  gate.resolve(); assert.equal((await first).ok, true); assert.equal((await second).ok, true);
  assert.equal(f.peak(), 1); await f.manager.shutdown();
});

test('resource wait is bounded and detects a run already holding every slot', async () => {
  const f = fixture({ maxScreens: 1, waitMs: 15 }), release = f.manager.hold('a', 'owner');
  await f.manager.navigate('a', 'http://fixture.test/a');
  const own = await f.manager.navigate('b', 'http://fixture.test/b', { actor: 'agent', holderId: 'owner' });
  assert.equal(own.code, 'SCREEN_RESOURCE_CAPACITY');
  const progress = [];
  const timed = await f.manager.navigate('b', 'http://fixture.test/b', { actor: 'agent', onWaiting(value) { progress.push(value); throw Error('notification unavailable'); } });
  assert.equal(timed.code, 'SCREEN_RESOURCE_TIMEOUT'); assert.deepEqual(progress, [true, false]);
  assert.deepEqual(f.launched, ['a']); release(); await f.manager.shutdown();
});

test('missing capture/action never allocate and sync takeover cannot bypass capacity', async () => {
  const f = fixture({ maxScreens: 1 }), release = f.manager.hold('a', 'owner');
  await f.manager.navigate('a', 'http://fixture.test/a');
  assert.equal(f.manager.control('b', 'takeover', { create: true }).code, 'SCREEN_CAPACITY');
  assert.equal((await f.manager.capture('b')).ok, false);
  assert.equal((await f.manager.act('b', { type: 'key', key: 'Enter' })).ok, false);
  assert.deepEqual(f.launched, ['a']); release(); await f.manager.shutdown();
});

test('shutdown cancels pending acquisition and rejects later opens', async () => {
  const f = fixture({ maxScreens: 1 }), release = f.manager.hold('a', 'owner');
  await f.manager.navigate('a', 'http://fixture.test/a');
  const pending = f.manager.navigate('b', 'http://fixture.test/b');
  await f.manager.shutdown(); assert.equal((await pending).code, 'SCREEN_CLOSED');
  assert.equal((await f.manager.navigate('b', 'http://fixture.test/b')).code, 'SCREEN_RESOURCES_CLOSED');
  assert.deepEqual(f.launched, ['a']); assert.equal(f.manager.resources().inUse, 0); release();
});

test('closeAll reports failed physical cleanup and explicit retry keeps its original slot', async () => {
  const f = fixture();
  await f.manager.navigate('a', 'http://fixture.test/a'); await f.manager.navigate('b', 'http://fixture.test/b');
  f.windows[0].failClose = true;
  await assert.rejects(f.manager.closeAll(), { code: 'SCREEN_CLOSE_FAILED' });
  assert.equal(f.manager.resources().inUse, 1); assert.equal(f.manager.resources().closeFailed, 1);
  await f.manager.closeAll(); assert.equal(f.manager.resources().inUse, 0);
});

test('a backend without actual close acknowledgement cannot silently free capacity', async () => {
  const f = fixture({ maxScreens: 1 }); await f.manager.navigate('a', 'http://fixture.test/a');
  const win = f.windows[0];
  win.whenClosed = undefined; win.on = undefined; win.isDestroyed = () => false; win.destroy = () => undefined;
  f.manager.close('a'); await assert.rejects(f.manager.whenClosed('a'), { code: 'SCREEN_CLOSE_UNCONFIRMED' });
  assert.equal(f.manager.resources().inUse, 1); assert.equal(f.manager.resources().closeFailed, 1);
  assert.equal(f.manager.control('b', 'takeover', { create: true }).code, 'SCREEN_CAPACITY');
  // A later genuine backend confirmation permits explicit cleanup.
  win.whenClosed = () => Promise.resolve(); await f.manager.shutdown();
});

test('invalid and asynchronous acquire guards reject before any resource is created', async () => {
  const f = fixture();
  for (const beforeAcquire of [true, async () => { throw Error('invalid async guard'); }]) {
    const result = await f.manager.navigate('a', 'http://fixture.test/a', { actor: 'agent', beforeAcquire });
    assert.equal(result.code, 'BAD_RESOURCE_GUARD');
  }
  await turn(); assert.deepEqual(f.launched, []); assert.equal(f.manager.resources().inUse, 0);
  await f.manager.shutdown();
});

test('status polling does not renew idle time, while visible human windows stay protected', async () => {
  let now = 0;
  const f = fixture({ idleMs: 100, now: () => now }); await f.manager.navigate('a', 'http://fixture.test/a');
  now = 150;
  for (let i = 0; i < 20; i++) { f.manager.status('a'); f.manager.list(); f.manager.resources(); }
  f.manager.resourcePool.reapIdle(); await f.manager.whenClosed('a');
  assert.equal(f.manager.resources().inUse, 0);
  await f.manager.navigate('a', 'http://fixture.test/new');
  f.manager.control('a', 'takeover'); f.manager.show('a', true);
  f.manager.control('a', 'takeover', { protectResource: false });
  now = 300; f.manager.resourcePool.reapIdle(); assert.equal(f.manager.resources().inUse, 1);
  f.manager.show('a', false); now = 450; f.manager.resourcePool.reapIdle(); await f.manager.whenClosed('a');
  assert.equal(f.manager.resources().inUse, 0); await f.manager.shutdown();
});
