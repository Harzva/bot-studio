'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { registerDesktopWorkbench } = require('../src/desktop-workbench');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-desktop-picker-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const handlers = new Map(), calls = [];
  const frame = { hostId: 'owned_node', screenDriverId: 'linux-desktop', screenId: 'owned_screen', generation: 2, inputRevision: 3 };
  const bytes = Buffer.from('用户选择的中文文件\n');
  const source = path.join(dir, 'source.txt'), dest = path.join(dir, 'saved.txt');
  fs.writeFileSync(source, bytes);
  const connection = { connected: true, epoch: 1, host: { id: 'owned_node' } };
  const remote = { status: () => ({ ...connection }), async screen(id, operation, request) {
    calls.push({ id, operation, request });
    if (operation === 'status') return { ok: true, ...frame, running: true, owner: 'human' };
    if (operation === 'preview') return { ok: true, ...frame, dataUrl: 'data:image/png;base64,AAAA' };
    if (operation === 'file-read') return { ok: true, name: 'result.txt', size: bytes.length,
      dataBase64: bytes.toString('base64'), sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
    return { ok: true };
  } };
  const dialog = {
    showOpenDialog: async () => ({ canceled: false, filePaths: [source] }),
    showSaveDialog: async () => ({ canceled: false, filePath: dest })
  };
  registerDesktopWorkbench({ handle: (name, fn) => handlers.set(name, fn), remote,
    bot: id => { assert(['owned', 'local'].includes(id)); }, isRemote: id => id === 'owned',
    assertOpen() {}, getWindow: () => null, dialog });
  const request = (channel, body) => handlers.get(channel)(null, { botId: 'owned', ...frame, ...body });
  return { dir, source, dest, bytes, frame, calls, remote, dialog, request, connection };
}

test('desktop IPC cannot route local Bot, workspace or browser target to full desktop', async t => {
  const f = fixture(t);
  for (const [body, code] of [
    [{ botId: 'local' }, 'DESKTOP_REMOTE_REQUIRED'],
    [{ scope: 'workspace' }, 'DESKTOP_SCOPE_UNAVAILABLE'],
    [{ instanceId: 'other' }, 'DESKTOP_SCOPE_UNAVAILABLE'],
    [{ screenDriverId: 'chromium-browser' }, 'SCREEN_TARGET_MISMATCH']
  ]) assert.equal((await f.request('desktop:request', { operation: 'open', ...body })).code, code);
  assert.equal(f.calls.length, 0);
});

test('native picker is the only local import path and preserves the shown target', async t => {
  const f = fixture(t);
  assert.equal((await f.request('desktop:select-file', { path: '/etc/passwd' })).ok, true);
  const upload = f.calls.find(call => call.operation === 'file-write');
  assert.equal(upload.request.name, 'source.txt');
  assert.equal(Buffer.from(upload.request.dataBase64, 'base64').toString(), f.bytes.toString());
  assert.equal(upload.request.generation, 2);
  assert.equal(upload.request.inputRevision, 3);
  assert.equal(upload.request.path, undefined);
});

test('a stale frame refuses imports before opening the picker', async t => {
  const f = fixture(t);
  f.dialog.showOpenDialog = async () => { throw Error('must not open'); };
  assert.equal((await f.request('desktop:select-file', { generation: 1 })).code, 'STALE_SCREEN');
  assert.equal(f.calls.length, 1);
});

test('picker opened before a reconnect cannot upload to a new connection with matching frame counters', async t => {
  const f = fixture(t);
  f.dialog.showOpenDialog = async () => {
    f.connection.epoch++;
    return { canceled: false, filePaths: [f.source] };
  };
  assert.equal((await f.request('desktop:select-file')).code, 'STALE_SCREEN');
  assert(!f.calls.some(call => call.operation === 'file-write'));
});

test('picker-selected symlink and oversized input do not transfer', async t => {
  const f = fixture(t), link = path.join(f.dir, 'link.txt');
  fs.symlinkSync(f.source, link);
  f.dialog.showOpenDialog = async () => ({ filePaths: [link] });
  assert.equal((await f.request('desktop:select-file')).code, 'DESKTOP_TRANSFER_LIMIT');
  fs.writeFileSync(f.source, Buffer.alloc(1024 * 1024 + 1));
  f.dialog.showOpenDialog = async () => ({ filePaths: [f.source] });
  assert.equal((await f.request('desktop:select-file')).code, 'DESKTOP_TRANSFER_LIMIT');
  assert(!f.calls.some(call => call.operation === 'file-write'));
});

test('download validates content SHA before native save and never writes renderer path', async t => {
  const f = fixture(t);
  assert.equal((await f.request('desktop:save-file', { name: 'result.txt', path: '/do-not-write' })).ok, true);
  assert.deepEqual(fs.readFileSync(f.dest), f.bytes);
  fs.unlinkSync(f.dest);
  f.remote.screen = async () => ({ ok: true, name: 'result.txt', size: 1, dataBase64: 'QQ==', sha256: '0'.repeat(64) });
  f.dialog.showSaveDialog = async () => { throw Error('must not open'); };
  assert.equal((await f.request('desktop:save-file', { name: 'result.txt' })).code, 'DESKTOP_FILE_CHANGED');
  assert.equal(fs.existsSync(f.dest), false);
});

test('desktop:request preview is whitelisted, pinned to linux-desktop and rejects unopened fields', async t => {
  const f = fixture(t);
  assert.equal((await f.request('desktop:request', { operation: 'preview' })).ok, true);
  const preview = f.calls.find(call => call.operation === 'preview');
  assert.equal(preview.id, 'owned');
  assert.equal(preview.request.screenDriverId, 'linux-desktop');
  assert.deepEqual(Object.keys(preview.request).sort(), ['botId', 'generation', 'hostId', 'inputRevision', 'screenDriverId', 'screenId']);
  assert.equal(preview.request.hostId, f.frame.hostId);
  assert.equal(preview.request.generation, f.frame.generation);
  assert.equal(preview.request.inputRevision, f.frame.inputRevision);
  // Preview opens no socket, actor, endpoint or control surface to the renderer.
  for (const field of ['socket', 'socketPath', 'actor', 'endpoint', 'command', 'app', 'action', 'url']) {
    assert.equal((await f.request('desktop:request', { operation: 'preview', [field]: 'x' })).code, 'BAD_ARGS');
  }
  assert.equal((await f.request('desktop:request', { operation: 'preview', botId: 'local' })).code, 'DESKTOP_REMOTE_REQUIRED');
  assert.equal((await f.request('desktop:request', { operation: 'preview', screenDriverId: 'chromium-browser' })).code, 'SCREEN_TARGET_MISMATCH');
  assert.equal((await f.request('desktop:request', { operation: 'previewx' })).code, 'BAD_ARGS');
  assert.equal(f.calls.length, 1, 'rejected requests never reach the remote node');
});
