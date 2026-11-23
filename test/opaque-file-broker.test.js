'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../src/store');
const {
  OPAQUE_FILE_SCHEME,
  MAX_OPAQUE_FILE_BYTES,
  createOpaqueFileBroker,
} = require('../src/opaque-file-broker');

function setupBroker(t, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-opaque-broker-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  store.ensureSpace('bot_1');
  store.ensureSpace('bot_2');
  const broker = createOpaqueFileBroker({
    store,
    botExists: id => id === 'bot_1' || id === 'bot_2',
    ...opts,
  });
  return { dir, store, broker };
}

test('opaque URI hides real paths, enforces read-only vs writable capability, and detects rev conflict', t => {
  assert.equal(MAX_OPAQUE_FILE_BYTES, 10 * 1024 * 1024);
  const { dir, store, broker } = setupBroker(t);
  store.writeFile('bot_1', 'notes.md', '# Hello\nInitial');
  store.writeFile('bot_1', 'readonly.txt', 'fixed text');

  const roHandle = broker.issue({ viewId: 'viewer-a', botId: 'bot_1', name: 'readonly.txt', writable: false });
  assert.ok(roHandle.uri.startsWith(`${OPAQUE_FILE_SCHEME}://file/`));
  assert.equal(roHandle.capabilities.write, false);
  assert.equal(roHandle.uri.includes(dir), false);

  const roRead = broker.read(roHandle.uri, { viewId: 'viewer-a', encoding: 'utf8' });
  assert.equal(roRead.text, 'fixed text');
  assert.match(roRead.rev, /^[a-f0-9]{64}$/);
  assert.throws(() => broker.write(roHandle.uri, { viewId: 'viewer-a', text: 'mutated' }), {
    code: 'FILE_WRITE_FORBIDDEN',
  });
  assert.equal(store.readFile('bot_1', 'readonly.txt'), 'fixed text');

  const rwHandle = broker.issue({ viewId: 'viewer-a', botId: 'bot_1', name: 'notes.md', writable: true });
  assert.equal(rwHandle.capabilities.write, true);
  const firstRead = broker.read(rwHandle.uri, { viewId: 'viewer-a', encoding: 'utf8' });
  const written = broker.write(rwHandle.uri, {
    viewId: 'viewer-a',
    text: '# Hello\nUpdated',
    expectedRev: firstRead.rev,
  });
  assert.notEqual(written.rev, firstRead.rev);
  assert.equal(store.readFile('bot_1', 'notes.md'), '# Hello\nUpdated');

  // Using stale rev must fail with FILE_CONFLICT without overwriting
  assert.throws(() => broker.write(rwHandle.uri, {
    viewId: 'viewer-a',
    text: 'stale overwrite',
    expectedRev: firstRead.rev,
  }), { code: 'FILE_CONFLICT' });
  assert.equal(store.readFile('bot_1', 'notes.md'), '# Hello\nUpdated');

  // Base64 write & read roundtrip
  const b64Written = broker.write(rwHandle.uri, {
    viewId: 'viewer-a',
    blob: Buffer.from('binary-ok', 'utf8').toString('base64'),
    expectedRev: written.rev,
  });
  const b64Read = broker.read(rwHandle.uri, { viewId: 'viewer-a', encoding: 'base64' });
  assert.equal(b64Read.rev, b64Written.rev);
  assert.equal(Buffer.from(b64Read.blob, 'base64').toString('utf8'), 'binary-ok');
});

test('enforces view isolation, 10 MiB limit, symlink rejection, and immediate revocation', t => {
  const { dir, store, broker } = setupBroker(t, { maxBytes: 1024 });
  store.writeFile('bot_1', 'small.txt', 'ok');
  store.writeFile('bot_1', 'big.txt', 'a'.repeat(1025));

  const small = broker.issue({ viewId: 'view-1', botId: 'bot_1', name: 'small.txt', writable: true });
  assert.throws(() => broker.read(small.uri, { viewId: 'view-2' }), { code: 'FILE_HANDLE_NOT_FOUND' });
  assert.throws(() => broker.write(small.uri, { viewId: 'view-1', text: 'x'.repeat(1025) }), {
    code: 'FILE_TOO_LARGE',
  });

  const big = broker.issue({ viewId: 'view-1', botId: 'bot_1', name: 'big.txt', writable: false });
  assert.throws(() => broker.read(big.uri, { viewId: 'view-1' }), { code: 'FILE_TOO_LARGE' });

  // Symlink outside space must fail both at issue and post-issue
  const outside = path.join(dir, 'outside.txt');
  fs.writeFileSync(outside, 'secret');
  const linkTarget = path.join(store.spaceDir('bot_1'), 'escape.txt');
  fs.symlinkSync(outside, linkTarget);
  assert.throws(() => broker.issue({ viewId: 'view-1', botId: 'bot_1', name: 'escape.txt' }));

  const target = path.join(store.spaceDir('bot_1'), 'small.txt');
  fs.unlinkSync(target);
  fs.symlinkSync(outside, target);
  assert.throws(() => broker.read(small.uri, { viewId: 'view-1' }));

  fs.unlinkSync(target);
  store.writeFile('bot_1', 'small.txt', 'ok2');
  assert.equal(broker.read(small.uri, { viewId: 'view-1' }).text, 'ok2');

  broker.revokeView('view-1');
  assert.throws(() => broker.read(small.uri, { viewId: 'view-1' }), { code: 'FILE_HANDLE_NOT_FOUND' });

  assert.throws(() => broker.issue({ viewId: 'view-x', botId: 'bot_2', name: 'b2.txt' }));
});

test('revokeBot invalidates all handles for that bot', t => {
  const { store, broker } = setupBroker(t);
  store.writeFile('bot_1', 'a.txt', 'alpha');
  store.writeFile('bot_2', 'b.txt', 'beta');
  const h1 = broker.issue({ viewId: 'v1', botId: 'bot_1', name: 'a.txt' });
  const h2 = broker.issue({ viewId: 'v1', botId: 'bot_2', name: 'b.txt' });
  broker.revokeBot('bot_1');
  assert.throws(() => broker.read(h1.uri, { viewId: 'v1' }), { code: 'FILE_HANDLE_NOT_FOUND' });
  assert.equal(broker.read(h2.uri, { viewId: 'v1' }).text, 'beta');
});


test('openStream and resolveViewStream share single capability token, bypass IPC byte cap, enforce view isolation and symlink rejection', t => {
  const { dir, store, broker } = setupBroker(t, { maxBytes: 128 });
  const bigBuf = Buffer.alloc(256, 0x42);
  store.writeFile('bot_1', 'clip.mp4', bigBuf);
  store.writeFile('bot_1', 'swap.txt', 'original');

  const handle = broker.issue({ viewId: 'viewer-stream', botId: 'bot_1', name: 'clip.mp4', writable: false });
  assert.equal(broker.size(), 1);
  assert.ok(handle.viewUrl.startsWith('openbot-view://view/'));
  assert.throws(() => broker.read(handle.uri, { viewId: 'viewer-stream' }), { code: 'FILE_TOO_LARGE' });

  const s1 = broker.openStream(handle.uri, { viewId: 'viewer-stream' });
  try {
    assert.equal(s1.size, 256);
    assert.equal(fs.readFileSync(s1.fd).length, 256);
  } finally {
    fs.closeSync(s1.fd);
  }
  assert.throws(() => broker.openStream(handle.uri, { viewId: 'other-view' }), { code: 'FILE_HANDLE_NOT_FOUND' });

  const s2 = broker.resolveViewStream(handle.viewUrl);
  try {
    assert.ok(s2);
    assert.equal(s2.uri, handle.uri);
    assert.equal(fs.readFileSync(s2.fd).length, 256);
  } finally {
    if (s2) fs.closeSync(s2.fd);
  }
  assert.equal(broker.resolveViewStream(handle.viewUrl, { viewId: 'other-view' }), null);
  assert.equal(broker.resolveViewStream('openbot-view://view/bad-token/clip.mp4'), null);

  const swapHandle = broker.issue({ viewId: 'viewer-stream', botId: 'bot_1', name: 'swap.txt' });
  const targetPath = path.join(store.spaceDir('bot_1'), 'swap.txt');
  const outsideFile = path.join(dir, 'outside-secret.txt');
  fs.writeFileSync(outsideFile, 'secret');
  fs.unlinkSync(targetPath);
  fs.symlinkSync(outsideFile, targetPath);
  assert.throws(() => broker.openStream(swapHandle.uri, { viewId: 'viewer-stream' }));
  assert.throws(() => broker.resolveViewStream(swapHandle.viewUrl));

  broker.revokeView('viewer-stream');
  assert.equal(broker.resolveViewStream(handle.viewUrl), null);
  assert.throws(() => broker.openStream(handle.uri, { viewId: 'viewer-stream' }), { code: 'FILE_HANDLE_NOT_FOUND' });
});
