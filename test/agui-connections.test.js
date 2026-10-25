'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { AguiConnections, normalizeAguiEndpoint } = require('../src/agui-connections');

function fixture(t, overrides = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agui-'));
  const key = crypto.randomBytes(32);
  const encrypt = value => {
    const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const bytes = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), bytes]);
  };
  const decrypt = bytes => {
    const cipher = crypto.createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
    cipher.setAuthTag(bytes.subarray(12, 28));
    return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString('utf8');
  };
  const service = new AguiConnections({ directory, encrypt, decrypt, ...overrides });
  t.after(async () => { await service.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  return { service, directory, encrypt, decrypt };
}
const input = extra => ({ action: 'save', name: 'Research', endpoint: 'https://agent.example/run', enabled: true, credential: { operation: 'set', token: 'test-secret-12345678' }, ...extra });
const edit = (row, extra) => input({ id: row.id, expectedRevision: row.revision, credential: { operation: 'keep' }, ...extra });

test('only explicit HTTPS or literal loopback HTTP endpoints', () => {
  for (const endpoint of ['https://agent.example/run', 'http://127.0.0.1:9843/run', 'http://[::1]:9843/run']) assert.equal(normalizeAguiEndpoint(endpoint), endpoint);
  for (const endpoint of ['file:///etc/passwd', 'http://remote.example/run', 'http://localhost:9843',
    'http://127.1/run', 'http://2130706433/run', 'http://0x7f000001/run', 'http://0177.0.0.1/run',
    'https://u:p@agent.example', 'https://agent.example/?token=x', 'https://agent.example/#x', 'https://agent.example/\nrun']) {
    assert.throws(() => normalizeAguiEndpoint(endpoint), { code: 'AGUI_ENDPOINT_INVALID' });
  }
});
test('credential survives encrypted storage and restart but never appears in views', async t => {
  const f = fixture(t); await f.service.open();
  const saved = f.service.save(input());
  assert.equal(saved.connection.revision, 1); assert.equal(saved.connection.hasCredential, true);
  assert.equal(JSON.stringify(saved).includes('test-secret'), false);
  assert.equal(fs.readFileSync(path.join(f.directory, 'accounts.enc'), 'utf8').includes('test-secret'), false);
  assert.equal(fs.statSync(path.join(f.directory, 'accounts.enc')).mode & 0o777, 0o600);
  await f.service.close();
  const restored = new AguiConnections({ directory: f.directory, encrypt: f.encrypt, decrypt: f.decrypt });
  try {
    await restored.open();
    assert.equal(restored.resolve(saved.connection.id, 1).token, 'test-secret-12345678');
    assert.equal(restored.list().length, 1);
  } finally { await restored.close(); }
});
test('endpoint edits cannot silently forward the previous credential', async t => {
  const { service } = fixture(t); await service.open(); const row = service.save(input()).connection;
  assert.throws(() => service.save(edit(row, { endpoint: 'https://other.example/run' })), { code: 'AGUI_CREDENTIAL_REENTER_REQUIRED' });
  assert.equal(service.resolve(row.id, 1).token, 'test-secret-12345678');
  const changed = service.save(edit(row, { endpoint: 'https://other.example/run', credential: { operation: 'clear' } })).connection;
  assert.equal(changed.hasCredential, false); assert.equal(changed.revision, 2);
  assert.throws(() => service.resolve(row.id, 1), { code: 'AGUI_CONNECTION_CHANGED' });
});
test('stale saves and credential-shaped extra fields are rejected before mutation', async t => {
  const { service } = fixture(t); await service.open(); const row = service.save(input()).connection;
  assert.throws(() => service.save(edit(row, { expectedRevision: 0 })), { code: 'AGUI_CONNECTION_STALE' });
  assert.throws(() => service.save(edit(row, { headers: { Authorization: 'secret' } })), { code: 'AGUI_CONNECTION_INPUT_INVALID' });
  assert.throws(() => service.save(edit(row, { credential: { operation: 'keep', token: '••••' } })), { code: 'AGUI_CREDENTIAL_INVALID' });
  assert.equal(service.describe(row.id).revision, 1);
});
test('disable invalidates old leases and invokes only safe notifications', async t => {
  const changes = [], { service } = fixture(t, { onChange: row => changes.push(row) });
  await service.open(); const row = service.save(input()).connection;
  const disabled = service.disable({ action: 'disable', id: row.id, expectedRevision: 1 }).connection;
  assert.equal(disabled.revision, 2); assert.equal(disabled.enabled, false);
  assert.throws(() => service.resolve(row.id, 1), { code: 'AGUI_CONNECTION_DISABLED' });
  assert.equal(JSON.stringify(changes).includes('test-secret'), false);
});
test('failed or uncertain durable writes close this process to all later calls', async t => {
  const { service } = fixture(t); await service.open(); const row = service.save(input()).connection;
  service.storage.write = () => { throw Error('simulated failure'); };
  assert.throws(() => service.save(edit(row, { name: 'Changed' })), { code: 'AGUI_CONNECTION_SAVE_FAILED' });
  assert.throws(() => service.resolve(row.id, 1), { code: 'AGUI_CONNECTION_STORE_UNAVAILABLE' });
});
test('unavailable encryption has no plaintext fallback', async t => {
  const { service, directory } = fixture(t, { encrypt: () => { throw Error('no keychain'); } }); await service.open();
  assert.throws(() => service.save(input()), { code: 'AGUI_CONNECTION_SAVE_FAILED' });
  assert.equal(fs.existsSync(path.join(directory, 'accounts.enc')), false);
});
test('a notification failure does not roll back committed configuration', async t => {
  const { service } = fixture(t, { onChange: () => { throw Error('renderer closed'); } }); await service.open();
  const saved = service.save(input()); assert.equal(saved.ok, true); assert.equal(service.resolve(saved.connection.id, 1).token, 'test-secret-12345678');
});
test('authority guard denies mutations and retains the previous encrypted record', async t => {
  let allowed = true;
  const { service } = fixture(t, { assertAllowed: () => { if (!allowed) throw Object.assign(Error('denied'), { code: 'DENIED' }); } });
  await service.open(); const row = service.save(input()).connection; allowed = false;
  assert.throws(() => service.disable({ action: 'disable', id: row.id, expectedRevision: 1 }), { code: 'DENIED' });
  assert.equal(service.describe(row.id).enabled, true);
});
