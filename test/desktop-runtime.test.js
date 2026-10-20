'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFileSync, spawnSync } = require('node:child_process');
const { DesktopRuntime } = require('../desktop-runtime/runtime');
const { createDesktopServer } = require('../desktop-runtime/server');
const { LinuxDesktop, guiEnvironment } = require('../desktop-runtime/linux-desktop');
const { action, MAX_FILE_BYTES } = require('../desktop-runtime/protocol');

function deferred() {
  let resolve, reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}
const tick = () => new Promise(resolve => setImmediate(resolve));
function fixture(overrides = {}) {
  const calls = [];
  const backend = {
    async start() { calls.push('start'); },
    async close() { calls.push('close'); },
    async capture() { calls.push('capture'); return { dataUrl: 'data:image/png;base64,ZmFrZQ==' }; },
    async act(value, ctx) { calls.push(value); ctx.state.dispatched = true; return {}; },
    async launch(app, ctx) { calls.push(app); ctx.state.dispatched = true; return { app }; },
    interrupt() { calls.push('interrupt'); },
    async reset() { calls.push('reset'); },
    async files() { return []; },
    async read(name) { return { name }; },
    async write(name, data, ctx) { ctx.state.dispatched = true; calls.push(name); return { size: data.length }; },
    ...overrides
  };
  const runtime = new DesktopRuntime({ botId: 'bot_A', backend });
  const target = () => ({ botId: 'bot_A', sessionId: runtime.sessionId, runtimeGeneration: runtime.runtimeGeneration });
  const act = (requestId = 'request_0001') => ({ ...target(), requestId, action: { type: 'key', key: 'Enter' } });
  return { backend, runtime, target, act, calls };
}

test('runtime opens lazily, keeps identity, closes and renews session identity', async () => {
  const f = fixture();
  assert.equal(f.runtime.health().ready, false);
  const a = await f.runtime.open({ botId: 'bot_A' });
  assert.equal(a.ready, true);
  assert.equal(a.protocol, 1);
  assert.equal(a.width, 1280);
  assert.equal(a.height, 820);
  const b = await f.runtime.open({ botId: 'bot_A' });
  assert.equal(a.sessionId, b.sessionId);
  assert.equal(f.calls.filter(x => x === 'start').length, 1);
  await f.runtime.close(f.target());
  const c = await f.runtime.open({ botId: 'bot_A' });
  assert.notEqual(c.sessionId, a.sessionId);
  assert.equal(c.runtimeId, a.runtimeId);
  assert(c.runtimeGeneration > a.runtimeGeneration);
});

test('cross Bot, unknown fields, stale sessions and stale generations fail before dispatch', async () => {
  const f = fixture();
  await assert.rejects(f.runtime.open({ botId: 'bot_B' }), { code: 'DESKTOP_BOT_MISMATCH' });
  await f.runtime.open({ botId: 'bot_A' });
  assert.throws(() => f.runtime.mutate({ ...f.act(), botId: 'bot_B' }, 'act'), { code: 'DESKTOP_BOT_MISMATCH' });
  assert.throws(() => f.runtime.mutate({ ...f.act(), sessionId: 'old' }, 'act'), { code: 'DESKTOP_SESSION_STALE' });
  assert.throws(() => f.runtime.mutate({ ...f.act(), runtimeGeneration: 0 }, 'act'), { code: 'DESKTOP_GENERATION_STALE' });
  assert.throws(() => f.runtime.mutate({ ...f.act(), shell: 'pwd' }, 'act'), { code: 'BAD_DESKTOP_REQUEST' });
  assert.equal(f.calls.length, 1);
});

test('duplicate input receipts never replay and conflicting request IDs fail', async () => {
  const f = fixture();
  await f.runtime.open({ botId: 'bot_A' });
  const body = f.act();
  const [a, b] = await Promise.all([f.runtime.mutate(body, 'act'), f.runtime.mutate(body, 'act')]);
  assert.equal(a, b);
  assert.equal(a.actionOutcome, 'applied');
  assert.equal(f.calls.filter(x => typeof x === 'object').length, 1);
  assert.throws(() => f.runtime.mutate({ ...body, action: { type: 'key', key: 'Tab' } }, 'act'), { code: 'DESKTOP_REQUEST_CONFLICT' });
});

test('reset invalidates immediately but drains physical input before allowing new owner', async () => {
  const entered = deferred(), released = deferred();
  let activeSignal, executions = 0;
  const f = fixture({
    async act(_value, ctx) {
      executions++;
      ctx.state.dispatched = true;
      if (executions === 1) {
        activeSignal = ctx.signal; entered.resolve();
        await released.promise;
        if (ctx.signal.aborted) throw Object.assign(new Error('cancelled'), { code: 'ABORTED' });
      }
      return {};
    }
  });
  await f.runtime.open({ botId: 'bot_A' });
  const first = f.runtime.mutate(f.act('request_first'), 'act');
  await entered.promise;
  const queued = f.runtime.mutate(f.act('request_queued'), 'act');
  const old = f.target();
  let resetDone = false;
  const reset = f.runtime.reset(old).then(value => { resetDone = true; return value; });
  assert.equal(activeSignal.aborted, true);
  assert(f.runtime.runtimeGeneration > old.runtimeGeneration);
  const newer = f.runtime.mutate(f.act('request_newer'), 'act');
  await tick();
  assert.equal(resetDone, false);
  assert.equal(executions, 1);
  released.resolve();
  const outcome = await first;
  assert.equal(outcome.actionApplied, true);
  assert.equal(outcome.actionOutcome, 'unknown');
  assert.equal(outcome.requiresObservation, true);
  await assert.rejects(queued, { code: 'DESKTOP_GENERATION_STALE' });
  await reset;
  assert.equal((await newer).actionOutcome, 'applied');
  assert.equal(executions, 2);
});

test('reset rejects a late capture and stale input without silently recapturing/retrying', async () => {
  const capture = deferred(), entered = deferred();
  const f = fixture({ async capture() { entered.resolve(); await capture.promise; return {}; } });
  await f.runtime.open({ botId: 'bot_A' });
  const old = f.target();
  const pending = f.runtime.capture({ botId: old.botId, sessionId: old.sessionId });
  await entered.promise;
  const reset = f.runtime.reset(old);
  capture.resolve();
  await assert.rejects(pending, { code: 'DESKTOP_GENERATION_STALE' });
  await reset;
  assert.throws(() => f.runtime.mutate({ ...old, requestId: 'request_stale', action: { type: 'key', key: 'Enter' } }, 'act'), { code: 'DESKTOP_GENERATION_STALE' });
});

test('unexpected display exit invalidates input but still permits closing the retained session', async () => {
  const f = fixture();
  await f.runtime.open({ botId: 'bot_A' });
  const old = f.act();
  f.backend.onExit();
  assert.equal(f.runtime.health().ready, false);
  assert.throws(() => f.runtime.mutate(old, 'act'), { code: 'DESKTOP_SESSION_STALE' });
  assert.equal(f.runtime.health().sessionId, old.sessionId);
  await f.runtime.close(f.target());
  assert.equal(f.runtime.health().sessionId, null);
  assert.equal(f.calls.filter(value => value === 'close').length, 1);
});

test('failed close retains session identity and permits a fresh-generation close retry', async () => {
  let attempts = 0;
  const f = fixture({
    async close() {
      if (++attempts === 1) throw Object.assign(new Error('process exit unconfirmed'), { code: 'DESKTOP_CLOSE_UNCONFIRMED' });
    }
  });
  await f.runtime.open({ botId: 'bot_A' });
  await f.runtime.mutate(f.act(), 'act');
  const before = f.target();
  await assert.rejects(f.runtime.close(before), { code: 'DESKTOP_CLOSE_UNCONFIRMED' });
  assert.equal(f.runtime.health().ready, false);
  assert.equal(f.runtime.health().sessionId, before.sessionId);
  assert.equal(f.runtime.closing, false);
  assert.equal(f.runtime.requests.size, 1);
  assert.throws(() => f.runtime.mutate(f.act('request_after_close'), 'act'), { code: 'DESKTOP_SESSION_STALE' });
  await assert.rejects(f.runtime.capture({ botId: before.botId, sessionId: before.sessionId }), { code: 'DESKTOP_SESSION_STALE' });
  assert.throws(() => f.runtime.close(before), { code: 'DESKTOP_GENERATION_STALE' });
  assert.equal(attempts, 1);
  await f.runtime.close(f.target());
  assert.equal(attempts, 2);
  assert.equal(f.runtime.health().sessionId, null);
  assert.equal(f.runtime.requests.size, 0);
  const reopened = await f.runtime.open({ botId: 'bot_A' });
  assert.notEqual(reopened.sessionId, before.sessionId);
});

test('input bounds and shortcut whitelist reject arbitrary commands', () => {
  assert.equal(action({ type: 'key', key: 'Ctrl+S' }).key, 'Ctrl+S');
  assert.equal(action({ type: 'type', text: '中文\nTest & $HOME `literal`' }).text, '中文\nTest & $HOME `literal`');
  for (const value of [
    { type: 'key', key: 'Return;touch /tmp/pwn' },
    { type: 'key', key: 'Enter', args: ['shell'] },
    { type: 'click', x: 1280, y: 0 },
    { type: 'click', x: 0, y: 820 },
    { type: 'click', x: -0.1, y: 0 },
    { type: 'click', x: 0, y: 0, button: 'shell' },
    { type: 'type', text: 'x'.repeat(2001) },
    { type: 'type', text: 'a\0b' },
    { type: 'scroll', dy: Infinity }
  ]) assert.throws(() => action(value));
});

test('GUI environment does not forward runtime tokens or host integration', () => {
  const previous = process.env.OPENBOT_TOKEN;
  process.env.OPENBOT_TOKEN = 'private-test-token';
  try {
    const env = guiEnvironment('/home/desktop', '/tmp/session', ':99', '/tmp/auth');
    assert.equal(env.OPENBOT_TOKEN, undefined);
    assert.equal(env.SSH_AUTH_SOCK, undefined);
    assert.equal(env.NODE_OPTIONS, undefined);
    assert.equal(env.DISPLAY, ':99');
    assert.equal(env.HOME, '/home/desktop');
  } finally {
    if (previous === undefined) delete process.env.OPENBOT_TOKEN;
    else process.env.OPENBOT_TOKEN = previous;
  }
});

test('workspace files reject traversal, symlinks, hardlinks, overwrite and oversized files', async t => {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ob-desk-files-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, 'Workspace'));
  const b = new LinuxDesktop({ home });
  const state = { dispatched: false };
  const bytes = Buffer.from('中文附件\nhello');
  await b.write('note.txt', bytes, { state });
  assert.equal(state.dispatched, true);
  const read = await b.read('note.txt');
  assert.deepEqual(Buffer.from(read.dataBase64, 'base64'), bytes);
  assert.equal(read.sha256.length, 64);
  await assert.rejects(b.write('note.txt', Buffer.from('replace'), { state: {} }), { code: 'EEXIST' });
  await assert.rejects(b.read('../note.txt'), { code: 'BAD_DESKTOP_FILE' });
  fs.writeFileSync(path.join(home, 'private.txt'), 'private');
  fs.symlinkSync(path.join(home, 'private.txt'), path.join(home, 'Workspace', 'link.txt'));
  fs.linkSync(path.join(home, 'private.txt'), path.join(home, 'Workspace', 'hard.txt'));
  await assert.rejects(b.read('link.txt'));
  await assert.rejects(b.read('hard.txt'), { code: 'BAD_DESKTOP_FILE' });
  fs.writeFileSync(path.join(home, 'Workspace', 'huge.txt'), Buffer.alloc(MAX_FILE_BYTES + 1));
  await assert.rejects(b.read('huge.txt'), { code: 'BAD_DESKTOP_FILE' });
  assert.deepEqual((await b.files()).map(file => file.name), ['note.txt']);
});

test('a workspace FIFO is rejected without blocking the runtime queue', { skip: process.platform === 'win32' }, t => {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ob-desk-fifo-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, 'Workspace'));
  execFileSync('mkfifo', [path.join(home, 'Workspace', 'pipe.txt')]);
  fs.writeFileSync(path.join(home, 'Workspace', 'note.txt'), 'after fifo');
  // A child process bounds the regression: a blocking FIFO open must fail
  // this test without leaving the test runner's libuv worker stuck forever.
  const result = spawnSync(process.execPath, ['-e', `
    const assert = require('node:assert/strict');
    const { LinuxDesktop } = require(process.argv[1]);
    const { DesktopRuntime } = require(process.argv[2]);
    const desktop = new LinuxDesktop({ home: process.argv[3] });
    const runtime = new DesktopRuntime({ botId: 'bot_A', backend: {
      async start() {},
      read: name => desktop.read(name)
    } });
    (async () => {
      const opened = await runtime.open({ botId: 'bot_A' });
      const target = { botId: 'bot_A', sessionId: opened.sessionId };
      await assert.rejects(runtime.read({ ...target, name: 'pipe.txt' }), { code: 'BAD_DESKTOP_FILE' });
      const read = await runtime.read({ ...target, name: 'note.txt' });
      assert.equal(Buffer.from(read.dataBase64, 'base64').toString(), 'after fifo');
    })().catch(error => { console.error(error); process.exitCode = 1; });
  `, require.resolve('../desktop-runtime/linux-desktop'), require.resolve('../desktop-runtime/runtime'), home],
  { encoding: 'utf8', timeout: 2000 });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, result.stderr);
});

function request(socketPath, method, url, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, method, path: url, headers: { 'content-type': 'application/json' } }, res => {
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}
test('Unix HTTP server exposes bounded routes with identity-bearing failures and graceful stop', async t => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ob-desk-sock-'));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const f = fixture(), socketPath = path.join(dir, 'control.sock');
  const app = createDesktopServer({ runtime: f.runtime, socketPath });
  await app.listen();
  assert.equal(fs.statSync(socketPath).mode & 0o777, 0o600);
  const health = await request(socketPath, 'GET', '/health');
  assert.equal(health.body.botId, 'bot_A');
  const wrong = await request(socketPath, 'POST', '/open', { botId: 'bot_B' });
  assert.equal(wrong.status, 409);
  assert.equal(wrong.body.code, 'DESKTOP_BOT_MISMATCH');
  assert.equal(wrong.body.runtimeId, health.body.runtimeId);
  const missing = await request(socketPath, 'POST', '/exec', { command: 'id' });
  assert.equal(missing.status, 404);
  await request(socketPath, 'POST', '/open', { botId: 'bot_A' });
  assert.equal((await request(socketPath, 'POST', '/act', f.act())).body.actionOutcome, 'applied');
  await app.stop();
  assert.equal(fs.existsSync(socketPath), false);
});

test('Unix HTTP server does not unlink another active control socket', async t => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ob-desk-occupied-'));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const socketPath = path.join(dir, 'control.sock');
  const a = createDesktopServer({ runtime: fixture().runtime, socketPath });
  await a.listen();
  const b = createDesktopServer({ runtime: fixture().runtime, socketPath });
  await assert.rejects(b.listen(), { code: 'DESKTOP_SOCKET_EXISTS' });
  assert.equal((await request(socketPath, 'GET', '/health')).body.ok, true);
  await a.stop();
});
