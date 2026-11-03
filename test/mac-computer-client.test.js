'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { DshMacClient } = require('../src/mac-computer-client');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

// A real, separate process implements the actual launch/hello/socket contract.
// It has no desktop, Accessibility or screenshot operations.
const fixture = String.raw`
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const argv = process.argv.slice(2);
const value = name => argv[argv.indexOf(name) + 1];
const dir = value('--runtime-directory');
const key = value('--runtime-key');
const ready = { type: 'ready', protocol: 1, runtimeKey: key, pid: process.pid, instanceId: 'fixture-instance' };
if (argv[0] === '--ensure-shared') {
  const child = spawn(process.execPath, [__filename, '--serve', ...argv.slice(1)], { stdio: ['ignore', 'pipe', 'ignore'] });
  child.stdout.once('data', data => { process.stdout.write(data, () => process.exit(0)); });
  child.once('error', () => process.exit(2));
} else {
  const endpoint = path.join(dir, key + '.sock');
  let sockets = 0;
  const server = net.createServer({ allowHalfOpen: true }, socket => {
    sockets++;
    let text = '', active = null, timer;
    const send = frame => socket.write(JSON.stringify(frame) + '\n');
    const finish = frame => { active = null; send(frame); };
    socket.on('data', chunk => {
      text += chunk;
      for (;;) {
        const n = text.indexOf('\n'); if (n < 0) break;
        const frame = JSON.parse(text.slice(0, n)); text = text.slice(n + 1);
        if (frame.type === 'hello') { send(ready); continue; }
        if (frame.type === 'cancel') {
          if (active?.id === frame.id && active.method !== 'ignoreCancel') {
            clearTimeout(timer);
            timer = setTimeout(() => finish({ id: frame.id, error: { code: 'NATIVE_CANCELLED', message: 'cleaned' } }), 40);
          }
          continue;
        }
        fs.appendFileSync(path.join(dir, 'requests.jsonl'), JSON.stringify(frame) + '\n');
        if (active) { send({ id: 'unexpected-concurrency', result: {} }); continue; }
        active = frame;
        if (frame.method === 'wait' || frame.method === 'ignoreCancel') {
          timer = setTimeout(() => finish({ id: frame.id, result: frame.params }), 3000);
        } else if (frame.method === 'wrongId') { send({ id: 'wrong', result: {} });
        } else if (frame.method === 'malformed') { socket.write('{broken\n');
        } else if (frame.method === 'big') { socket.write('x'.repeat(4096));
        } else if (frame.method === 'nativeError') { finish({ id: frame.id, error: { code: 'WINDOW_CHANGED', message: 'focus moved', actionApplied: null, outcomeUnknown: true } });
        } else if (frame.method === 'fragmented') {
          const bytes = Buffer.from(JSON.stringify({ id: frame.id, result: { text: '中文😀' } }) + '\n');
          active = null;
          const index = bytes.indexOf(Buffer.from('中')) + 1;
          socket.write(bytes.subarray(0, index)); setTimeout(() => socket.write(bytes.subarray(index)), 5);
        } else { timer = setTimeout(() => finish({ id: frame.id, result: frame.params }), 10); }
      }
    });
    socket.on('error', () => {});
    socket.on('end', () => { clearTimeout(timer); setTimeout(() => socket.end(), 40); });
    socket.on('close', () => { clearTimeout(timer); sockets--; if (!sockets) server.close(() => process.exit(0)); });
  });
  server.listen(endpoint, () => { fs.chmodSync(endpoint, 0o600); process.stdout.write(JSON.stringify(ready) + '\n'); });
  server.on('error', () => process.exit(3));
  setTimeout(() => process.exit(4), 15000).unref();
}
`;

async function setup(t, options = {}) {
  const root = await fs.mkdtemp('/tmp/obcm-');
  const helperPath = path.join(root, 'helper');
  const runtimeDirectory = path.join(root, 'r');
  await fs.writeFile(helperPath, `#!${process.execPath}\n${fixture}`, { mode: 0o700 });
  const client = new DshMacClient({ helperPath, runtimeDirectory, connectTimeoutMs: 2000, cleanupTimeoutMs: 500, ...options });
  t.after(async () => { await client.close().catch(() => {}); await delay(60); await fs.rm(root, { recursive: true, force: true }); });
  return { client, runtimeDirectory, root, helperPath };
}

async function requests(dir, count) {
  for (let index = 0; index < 200; index++) {
    const data = await fs.readFile(path.join(dir, 'requests.jsonl'), 'utf8').catch(() => '');
    const lines = data.trim().split('\n').filter(Boolean).map(JSON.parse);
    if (lines.length >= count) return lines;
    await delay(5);
  }
  throw new Error('Fixture request was not delivered');
}

test('requires an explicit trusted helper and short runtime path', () => {
  assert.throws(() => new DshMacClient(), { code: 'NATIVE_CONFIG' });
  assert.throws(() => new DshMacClient({ helperPath: 'relative' }), { code: 'NATIVE_CONFIG' });
  assert.throws(() => new DshMacClient({ helperPath: '/tmp/helper', runtimeDirectory: '/tmp/' + 'x'.repeat(90) }), { code: 'NATIVE_CONFIG' });
});

test('starts once, serializes concurrent operations and preserves split UTF-8', async t => {
  const { client, runtimeDirectory } = await setup(t);
  const values = await Promise.all([client.request('echo', { n: 1 }), client.request('echo', { n: 2 }), client.request('fragmented')]);
  assert.deepEqual(values, [{ n: 1 }, { n: 2 }, { text: '中文😀' }]);
  assert.equal((await requests(runtimeDirectory, 3)).length, 3);
  const start = Date.now(); await client.close();
  assert.ok(Date.now() - start >= 30, 'close awaits the peer cleanup EOF');
  await assert.rejects(client.request('echo'), { code: 'NATIVE_CLOSED' });
});

test('active abort waits for cleanup acknowledgement before next operation', async t => {
  const { client, runtimeDirectory } = await setup(t);
  const controller = new AbortController();
  const first = client.request('wait', {}, { signal: controller.signal });
  const rejection = assert.rejects(first, error => error.code === 'NATIVE_CANCELLED' && error.cleanupConfirmed && error.outcomeUnknown);
  const second = client.request('echo', { next: true });
  await requests(runtimeDirectory, 1);
  const start = Date.now(); controller.abort();
  await rejection;
  assert.ok(Date.now() - start >= 30);
  assert.deepEqual(await second, { next: true });
});

test('queued abort is never dispatched and does not cancel its predecessor', async t => {
  const { client, runtimeDirectory } = await setup(t);
  const firstController = new AbortController(), secondController = new AbortController();
  const first = client.request('wait', {}, { signal: firstController.signal });
  const firstRejection = assert.rejects(first, { code: 'NATIVE_CANCELLED' });
  const second = client.request('echo', { forbidden: true }, { signal: secondController.signal });
  const secondRejection = assert.rejects(second, error => error.code === 'NATIVE_CANCELLED' && error.requestDispatched === false);
  secondController.abort(); await secondRejection;
  await requests(runtimeDirectory, 1); firstController.abort(); await firstRejection;
  assert.equal((await requests(runtimeDirectory, 1)).length, 1);
});

test('timeout cancels without automatically retrying an unknown action', async t => {
  const { client, runtimeDirectory } = await setup(t);
  await client.request('echo');
  await assert.rejects(client.request('wait', {}, { timeoutMs: 40 }), error => error.code === 'NATIVE_TIMEOUT' && error.cleanupConfirmed);
  assert.equal((await requests(runtimeDirectory, 2)).length, 2);
  assert.deepEqual(await client.request('echo', { after: true }), { after: true });
});

test('close cancels in-flight work, rejects queue and joins cleanup', async t => {
  const { client, runtimeDirectory } = await setup(t);
  const first = client.request('wait');
  const firstRejected = assert.rejects(first, { code: 'NATIVE_CLOSED' });
  const second = client.request('echo');
  const secondRejected = assert.rejects(second, { code: 'NATIVE_CLOSED' });
  await requests(runtimeDirectory, 1);
  const closing = client.close(); assert.equal(client.close(), closing);
  await Promise.all([firstRejected, secondRejected, closing]);
});

test('missing cancellation acknowledgement poisons connection and fails close', async t => {
  const { client, runtimeDirectory } = await setup(t, { cleanupTimeoutMs: 80 });
  await client.request('echo');
  await assert.rejects(client.request('ignoreCancel', {}, { timeoutMs: 30 }), error => error.code === 'NATIVE_CLEANUP_TIMEOUT' && error.cleanupConfirmed === false);
  await assert.rejects(client.close(), { code: 'NATIVE_CLEANUP_TIMEOUT' });
  assert.equal((await requests(runtimeDirectory, 2)).length, 2);
});

for (const [method, code] of [['wrongId', 'NATIVE_PROTOCOL'], ['malformed', 'NATIVE_PROTOCOL'], ['big', 'NATIVE_RESPONSE_LIMIT']]) {
  test(`rejects ${method} response without retry`, async t => {
    const { client } = await setup(t, { maxResponseBytes: 1024 });
    await assert.rejects(client.request(method), { code });
    await assert.rejects(client.request('echo'), { code });
  });
}

test('native errors retain conservative outcome metadata and request limits fail before launch', async t => {
  const { client, runtimeDirectory } = await setup(t, { maxRequestBytes: 1024 });
  await assert.rejects(client.request('echo', { text: 'x'.repeat(2000) }), { code: 'NATIVE_REQUEST_LIMIT' });
  await assert.rejects(fs.stat(runtimeDirectory), { code: 'ENOENT' });
  await assert.rejects(client.request('nativeError'), error => error.code === 'WINDOW_CHANGED' && error.actionApplied === null && error.outcomeUnknown);
  assert.deepEqual(await client.request('echo', { usable: true }), { usable: true });
});

test('aborted-before-start requests do not create a helper process', async t => {
  const { client, runtimeDirectory } = await setup(t);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(client.request('echo', {}, { signal: controller.signal }), { code: 'NATIVE_CANCELLED' });
  await assert.rejects(fs.stat(runtimeDirectory), { code: 'ENOENT' });
});

test('refuses a symlink or permissive shared runtime before launching', async t => {
  for (const kind of ['symlink', 'permissions']) {
    const { client, root, runtimeDirectory } = await setup(t);
    if (kind === 'symlink') {
      const target = path.join(root, 'target');
      await fs.mkdir(target, { mode: 0o700 });
      await fs.symlink(target, runtimeDirectory);
    } else { await fs.mkdir(runtimeDirectory, { mode: 0o755 }); }
    await assert.rejects(client.request('echo'), { code: 'NATIVE_RUNTIME_DIRECTORY' });
    await assert.rejects(fs.stat(path.join(runtimeDirectory, 'requests.jsonl')), { code: 'ENOENT' });
  }
});

test('a missing helper fails queued requests and never retries on the client', async t => {
  const { client, helperPath, runtimeDirectory } = await setup(t);
  await fs.unlink(helperPath);
  await Promise.all([
    assert.rejects(client.request('echo'), { code: 'ENOENT' }),
    assert.rejects(client.request('echo'), { code: 'ENOENT' }),
  ]);
  await fs.writeFile(helperPath, `#!${process.execPath}\n${fixture}`, { mode: 0o700 });
  await assert.rejects(client.request('echo'), { code: 'ENOENT' });
  await assert.rejects(fs.stat(runtimeDirectory), { code: 'ENOENT' });
});

test('trusted start only preconnects and leaves the first RPC with its own timeout', async t => {
  const { client, runtimeDirectory } = await setup(t);
  await Promise.all([client.start(), client.start()]);
  await assert.rejects(fs.readFile(path.join(runtimeDirectory, 'requests.jsonl')), { code: 'ENOENT' });
  const identity = client.serviceIdentity;
  assert.deepEqual(await client.request('echo', { clock: true }, { timeoutMs: 1000 }), { clock: true });
  assert.equal(client.serviceIdentity, identity);
  const frames = await requests(runtimeDirectory, 1); assert.equal(frames.length, 1); assert.equal(frames[0].method, 'echo');
  await client.close(); await assert.rejects(client.start(), { code: 'NATIVE_CLOSED' });
});

test('closing during trusted preconnect freezes future RPCs while awaiting actual startup and EOF cleanup', async t => {
  const { client, runtimeDirectory } = await setup(t);
  const startup = client.start();
  const closed = client.close();
  await assert.rejects(client.request('echo', { late: true }), { code: 'NATIVE_CLOSED' });
  await startup; await closed;
  await assert.rejects(fs.readFile(path.join(runtimeDirectory, 'requests.jsonl')), { code: 'ENOENT' });
});
