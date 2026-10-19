'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { NodeBrowserWindows } = require('../src/node-browser-window');

const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function contextFixture() {
  const page = new EventEmitter();
  Object.assign(page, { mainFrame: () => ({}), url: () => 'about:blank', title: async () => '',
    goto: async () => {}, evaluate: async () => {}, screenshot: async () => Buffer.alloc(24) });
  const context = new EventEmitter();
  let closeCalls = 0, closeImpl = async () => { context.emit('close'); };
  Object.assign(context, { pages: () => [page], newPage: async () => page,
    clearPermissions: async () => {}, route: async () => {},
    newCDPSession: async () => ({ send: async () => {} }),
    close: () => { closeCalls++; return closeImpl(); } });
  return { page, context, count: () => closeCalls, setClose(fn) { closeImpl = fn; } };
}
function fixture(t, launch) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-close-owned-'));
  const contexts = [], calls = [];
  const browser = new NodeBrowserWindows({ dir, executablePath: process.execPath,
    chromium: { launchPersistentContext(profile) {
      calls.push(profile);
      if (launch) return launch(profile);
      const next = contextFixture(); contexts.push(next); return Promise.resolve(next.context);
    } } });
  t.after(async () => {
    for (const next of contexts) next.setClose(async () => { next.context.emit('close'); });
    await browser.closeAll().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { browser, contexts, calls };
}

test('logical close establishes one shared acknowledgement and retains ownership until actual close', async t => {
  const f = fixture(t), window = f.browser.createWindow('alpha'); await window._ready;
  const gate = deferred(); f.contexts[0].setClose(() => gate.promise);
  let eventAck, confirmed = 0;
  window.on('closed', () => { eventAck = window.whenClosed(); });
  window.on('close-confirmed', () => { confirmed++; });
  const closing = window.destroy();
  assert.equal(window.destroy(), closing);
  assert.equal(window.whenClosed(), closing);
  assert.equal(eventAck, closing, 'early logical event can already read the actual close promise');
  assert.equal(window.isDestroyed(), true);
  await tick();
  assert.equal(f.contexts[0].count(), 1);
  assert.equal(f.browser.windows.get('alpha'), window);
  assert.equal(f.browser.closing.get('alpha'), closing);
  assert.equal(confirmed, 0);
  assert.throws(() => f.browser.createWindow('alpha'), error => error.code === 'BROWSER_CLOSING');
  assert.equal(f.calls.length, 1);
  gate.resolve(); await closing;
  assert.equal(confirmed, 1);
  assert.equal(f.browser.windows.size, 0);
  assert.equal(f.browser.closing.size, 0);
});

test('failed close is visible and holds the profile until an explicit successful retry', async t => {
  const f = fixture(t), window = f.browser.createWindow('alpha'); await window._ready;
  f.contexts[0].setClose(async () => { throw Error('owned close blocked'); });
  const first = window.destroy(); await assert.rejects(first, /owned close blocked/);
  assert.equal(window.whenClosed(), first);
  assert.equal(f.browser.windows.get('alpha'), window);
  assert.equal(f.browser.closing.get('alpha'), first);
  assert.match(f.browser.describe().lastError, /owned close blocked/);
  assert.throws(() => f.browser.createWindow('alpha'), error => error.code === 'BROWSER_CLOSE_FAILED');
  assert.equal(f.calls.length, 1);
  f.contexts[0].setClose(async () => { f.contexts[0].context.emit('close'); });
  const second = window.destroy(); assert.notEqual(second, first);
  await second;
  assert.equal(f.contexts[0].count(), 2);
  assert.equal(f.browser.windows.size, 0);
  assert.equal(f.browser.closing.size, 0);
  const reopened = f.browser.createWindow('alpha'); await reopened._ready;
  assert.notEqual(reopened, window);
  assert.equal(f.calls.length, 2);
});

test('closeAll attempts every window, aggregates failures and retries the failed window explicitly', async t => {
  const f = fixture(t), first = f.browser.createWindow('alpha'), second = f.browser.createWindow('beta');
  await Promise.all([first._ready, second._ready]);
  f.contexts[0].setClose(async () => { throw Error('alpha held'); });
  await assert.rejects(f.browser.closeAll(), error => error.code === 'BROWSER_CLOSE_FAILED' && error.errors.length === 1);
  assert.equal(f.contexts[0].count(), 1); assert.equal(f.contexts[1].count(), 1);
  assert.deepEqual([...f.browser.windows.keys()], ['alpha']);
  assert.deepEqual([...f.browser.closing.keys()], ['alpha']);
  f.contexts[0].setClose(async () => { f.contexts[0].context.emit('close'); });
  await f.browser.closeAll();
  assert.equal(f.contexts[0].count(), 2);
  assert.equal(f.browser.windows.size, 0); assert.equal(f.browser.closing.size, 0);
});

test('close during launch waits for both launch and delayed physical cleanup without a promise cycle', async t => {
  const launch = deferred(), gate = deferred(), context = contextFixture();
  context.setClose(() => gate.promise);
  const f = fixture(t, () => launch.promise), window = f.browser.createWindow('alpha');
  const closing = window.destroy();
  assert.equal(window.destroy(), closing);
  await tick(); assert.equal(context.count(), 0);
  launch.resolve(context.context);
  await tick(); assert.equal(context.count(), 1);
  assert.equal(f.browser.closing.size, 1);
  gate.resolve(); await closing;
  await assert.rejects(window._ready, error => error.code === 'SCREEN_CLOSED');
  assert.equal(f.browser.windows.size, 0); assert.equal(f.browser.closing.size, 0);
});

test('startup failure without a context confirms absence of resources and permits a later fresh launch', async t => {
  let attempts = 0;
  const f = fixture(t, () => { attempts++; return Promise.reject(Error('launch unavailable')); });
  const window = f.browser.createWindow('alpha'), absence = window.whenClosed();
  await assert.rejects(window._ready, /launch unavailable/); await absence;
  assert.equal(f.browser.windows.size, 0); assert.equal(f.browser.closing.size, 0);
  const next = f.browser.createWindow('alpha'); await assert.rejects(next._ready, /launch unavailable/);
  assert.equal(attempts, 2);
});

test('setup failure plus cleanup failure retains failed ownership for explicit retry', async t => {
  const context = contextFixture();
  context.context.clearPermissions = async () => { throw Error('setup failed'); };
  context.setClose(async () => { throw Error('cleanup failed'); });
  const f = fixture(t, async () => context.context), window = f.browser.createWindow('alpha');
  await assert.rejects(window._ready, /setup failed/);
  await assert.rejects(window.whenClosed(), /cleanup failed/);
  assert.equal(f.browser.windows.get('alpha'), window); assert.equal(f.browser.closing.size, 1);
  assert.throws(() => f.browser.createWindow('alpha'), error => error.code === 'BROWSER_CLOSE_FAILED');
  context.setClose(async () => { context.context.emit('close'); });
  await f.browser.closeAll();
  assert.equal(context.count(), 2);
  assert.equal(f.browser.windows.size, 0); assert.equal(f.browser.closing.size, 0);
});

test('an early real context close event does not bypass an in-flight close acknowledgement', async t => {
  const f = fixture(t), window = f.browser.createWindow('alpha'); await window._ready;
  const gate = deferred(); f.contexts[0].setClose(() => gate.promise);
  const closing = window.destroy(); await tick();
  f.contexts[0].context.emit('close');
  await tick();
  assert.equal(f.browser.windows.get('alpha'), window);
  assert.equal(f.browser.closing.get('alpha'), closing);
  assert.throws(() => f.browser.createWindow('alpha'), error => error.code === 'BROWSER_CLOSING');
  gate.resolve(); await closing;
  assert.equal(f.browser.windows.size, 0); assert.equal(f.browser.closing.size, 0);
});

test('a reliable context close event can confirm exit when the close method then rejects', async t => {
  const f = fixture(t), window = f.browser.createWindow('alpha'); await window._ready;
  f.contexts[0].setClose(async () => { f.contexts[0].context.emit('close'); throw Error('ack lost after exit'); });
  await window.destroy();
  assert.equal(f.browser.windows.size, 0); assert.equal(f.browser.closing.size, 0);
});

test('a later natural exit can confirm a previously failed close without retrying native close', async t => {
  const f = fixture(t), window = f.browser.createWindow('alpha'); await window._ready;
  f.contexts[0].setClose(async () => { throw Error('close timed out before exit'); });
  const failed = window.destroy(); await assert.rejects(failed, /timed out/);
  assert.equal(f.browser.closing.get('alpha'), failed);
  f.contexts[0].context.emit('close');
  await window.whenClosed();
  assert.equal(f.contexts[0].count(), 1);
  assert.equal(f.browser.windows.size, 0); assert.equal(f.browser.closing.size, 0);
  const next = f.browser.createWindow('alpha'); await next._ready;
  assert.notEqual(next, window);
});

test('natural context exit resolves active waiters and late old callbacks cannot release a new instance', async t => {
  const f = fixture(t), first = f.browser.createWindow('alpha'); await first._ready;
  let logical = 0; first.on('closed', () => { logical++; });
  const exit = first.whenClosed();
  await tick(); assert.equal(f.contexts[0].count(), 0, 'whenClosed must not initiate close');
  f.contexts[0].context.emit('close'); await exit;
  assert.equal(logical, 1); assert.equal(first.isDestroyed(), true);
  const next = f.browser.createWindow('alpha'); await next._ready;
  const gate = deferred(); f.contexts[1].setClose(() => gate.promise);
  const closing = next.destroy(); await tick();
  f.contexts[0].context.emit('close'); await tick();
  assert.equal(f.browser.windows.get('alpha'), next);
  assert.equal(f.browser.closing.get('alpha'), closing);
  gate.resolve(); await closing;
});

test('fire-and-forget page close does not lose a failed acknowledgement or emit an unhandled rejection', async t => {
  const f = fixture(t), window = f.browser.createWindow('alpha'); await window._ready;
  const unhandled = [];
  const onUnhandled = reason => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled); t.after(() => process.off('unhandledRejection', onUnhandled));
  f.contexts[0].setClose(async () => { throw Error('owned failure'); });
  f.contexts[0].page.emit('close');
  await tick(); await tick();
  await assert.rejects(window.whenClosed(), /owned failure/);
  assert.deepEqual(unhandled, []);
  assert.equal(f.browser.closing.size, 1);
});

test('concurrent closeAll calls share each in-flight native close', async t => {
  const f = fixture(t), window = f.browser.createWindow('alpha'); await window._ready;
  const gate = deferred(); f.contexts[0].setClose(() => gate.promise);
  const first = f.browser.closeAll(), second = f.browser.closeAll(); await tick();
  assert.equal(f.contexts[0].count(), 1);
  gate.resolve(); await Promise.all([first, second]);
  assert.equal(f.browser.windows.size, 0); assert.equal(f.browser.closing.size, 0);
});

test('a close-confirmed notification error cannot reverse successful physical cleanup', async t => {
  const f = fixture(t), window = f.browser.createWindow('alpha'); await window._ready;
  window.on('close-confirmed', () => { throw Error('listener failure'); });
  await window.destroy();
  assert.equal(f.contexts[0].count(), 1);
  assert.equal(f.browser.windows.size, 0); assert.equal(f.browser.closing.size, 0);
  assert.match(f.browser.describe().lastError, /已退出/);
});

test('a logical-close notification error cannot hide the physical close acknowledgement', async t => {
  const f = fixture(t), window = f.browser.createWindow('alpha'); await window._ready;
  window.on('closed', () => { throw Error('logical listener failure'); });
  const closing = window.destroy();
  assert.equal(window.whenClosed(), closing);
  await closing;
  assert.equal(f.contexts[0].count(), 1);
  assert.equal(f.browser.windows.size, 0); assert.equal(f.browser.closing.size, 0);
  assert.match(f.browser.describe().lastError, /通知未送达/);
});
