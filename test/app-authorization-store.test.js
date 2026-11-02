'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { AuthorizationStore, FILE_NAME, MAX_STATE_BYTES, MAX_ENVELOPE_BYTES } = require('../src/app-authorization-store');
const PASS = 'fixture-only-master';
const SECRET = 'fixture-app-access-secret';
const RECOVERY = 'APP_AUTHORIZATION_RECOVERY_REQUIRED';
const WRITE = 'APP_AUTHORIZATION_WRITE_FAILED';
function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-authorization-store-'));
  fs.chmodSync(home, 0o700);
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, 'private-authorizations'), file = path.join(dir, FILE_NAME);
  return { home, dir, file, open: options => new AuthorizationStore({ dir, passphrase: PASS, ...options }) };
}
const state = (revoked = false) => ({ schema: 1, connections: { test: { token: SECRET, revoked } }, grants: [], audit: [] });
function safeError(fn, code) {
  assert.throws(fn, error => error.code === code && !error.message.includes(SECRET) &&
    !error.message.includes(PASS) && !error.message.includes('/'));
}
function injected(methods) { return Object.assign(Object.create(fs), methods); }

test('fresh read is null without files; unavailable passphrase has only safe status', t => {
  const f = fixture(t), store = f.open();
  assert.equal(store.read(), null);
  assert.equal(fs.existsSync(f.dir), false);
  assert.deepEqual(store.status(), { ready: true, fault: false, code: null });
  const locked = f.open({ passphrase: '' });
  safeError(() => locked.read(), 'APP_AUTHORIZATION_LOCKED');
  safeError(() => locked.commit(state()), 'APP_AUTHORIZATION_LOCKED');
  assert.deepEqual(locked.status(), { ready: false, fault: false, code: 'APP_AUTHORIZATION_LOCKED' });
});

test('whole state is encrypted, private, durable and returned by value', t => {
  const f = fixture(t), store = f.open(), input = state(), saved = store.commit(input);
  assert.deepEqual(saved, input);
  input.connections.test.token = 'input changed'; saved.connections.test.token = 'return changed';
  assert.equal(store.read().connections.test.token, SECRET);
  const read = store.read(); read.audit.push({ bad: true });
  assert.deepEqual(f.open().read(), state());
  const raw = fs.readFileSync(f.file, 'utf8');
  for (const value of [SECRET, PASS, 'connections', 'revoked']) assert.equal(raw.includes(value), false);
  assert.deepEqual(Object.keys(JSON.parse(raw)).sort(), ['check', 'payload', 'salt', 'version']);
  assert.equal(fs.statSync(f.dir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(f.file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(f.dir), [FILE_NAME]);
});

test('each commit changes salt and ciphertext; latest revocation survives restart', t => {
  const f = fixture(t), store = f.open(); store.commit(state());
  const before = JSON.parse(fs.readFileSync(f.file)); store.commit(state(true));
  const after = JSON.parse(fs.readFileSync(f.file));
  assert.notEqual(before.salt, after.salt); assert.notEqual(before.payload.iv, after.payload.iv);
  assert.equal(f.open().read().connections.test.revoked, true);
});

test('wrong passphrase and tampering fail closed without leaking or changing files', t => {
  const f = fixture(t); f.open().commit(state()); const before = fs.readFileSync(f.file);
  const wrong = f.open({ passphrase: 'wrong-fixture-pass' }); safeError(() => wrong.read(), RECOVERY);
  assert.equal(wrong.status().fault, true); assert.deepEqual(fs.readFileSync(f.file), before);
  const envelope = JSON.parse(before); envelope.payload.tag = Buffer.alloc(16).toString('base64');
  fs.writeFileSync(f.file, JSON.stringify(envelope) + '\n');
  const changed = fs.readFileSync(f.file), store = f.open();
  safeError(() => store.read(), RECOVERY); safeError(() => store.commit(state()), RECOVERY);
  assert.deepEqual(fs.readFileSync(f.file), changed);
});

test('corrupt primary never restores the old authorized backup', t => {
  const f = fixture(t), store = f.open(); store.commit(state());
  const old = fs.readFileSync(f.file); store.commit(state(true));
  fs.writeFileSync(f.file + '.bak', old, { mode: 0o600 }); fs.writeFileSync(f.file, '{broken');
  const reopened = f.open(); safeError(() => reopened.read(), RECOVERY); safeError(() => reopened.commit(state()), RECOVERY);
  assert.equal(fs.readFileSync(f.file, 'utf8'), '{broken'); assert.deepEqual(fs.readFileSync(f.file + '.bak'), old);
});

test('backup-only is recovery; a valid primary always wins over a stale backup', t => {
  const f = fixture(t), store = f.open(); store.commit(state());
  const old = fs.readFileSync(f.file); store.commit(state(true));
  fs.writeFileSync(f.file + '.bak', old, { mode: 0o600 });
  assert.equal(f.open().read().connections.test.revoked, true);
  fs.unlinkSync(f.file); safeError(() => f.open().read(), RECOVERY);
  assert.deepEqual(fs.readFileSync(f.file + '.bak'), old); assert.equal(fs.existsSync(f.file), false);
});

test('uncommitted unrelated temporary files do not become recovery or authorization', t => {
  const f = fixture(t); fs.mkdirSync(f.dir, { mode: 0o700 });
  fs.writeFileSync(path.join(f.dir, '.authorizations.json.crash.tmp'), 'uncommitted', { mode: 0o600 });
  assert.equal(f.open().read(), null); f.open().commit(state());
  assert.equal(f.open().read().connections.test.token, SECRET);
});

test('missing or externally changed primary locks an already opened instance', t => {
  const f = fixture(t), first = f.open(); first.commit(state());
  f.open().commit(state(true)); safeError(() => first.commit(state()), RECOVERY);
  assert.equal(f.open().read().connections.test.revoked, true);
  const second = f.open(); second.read(); fs.unlinkSync(f.file);
  safeError(() => second.read(), RECOVERY); assert.equal(fs.existsSync(f.file), false);
});

test('strict JSON inputs reject getters, sparse arrays, cycles, nonfinite and unsupported objects', t => {
  const f = fixture(t), store = f.open(); store.commit(state()); const before = fs.readFileSync(f.file);
  const cycle = {}; cycle.self = cycle;
  let accessed = false; const getter = { get secret() { accessed = true; return SECRET; } };
  const sparse = []; sparse.length = 1;
  const extra = []; extra.extra = true;
  for (const value of [null, [], new Date(), { x: undefined }, { x: NaN }, { x: Infinity }, cycle, getter,
    { x: sparse }, { x: extra }, JSON.parse('{"__proto__":{}}'), { x: () => SECRET }]) safeError(() => store.commit(value), 'APP_AUTHORIZATION_INVALID_STATE');
  assert.equal(accessed, false); assert.deepEqual(fs.readFileSync(f.file), before); assert.equal(store.status().ready, true);
});

test('4MiB plaintext limit is independent of base64 envelope size', t => {
  const f = fixture(t), store = f.open(), big = { x: 'x'.repeat(MAX_STATE_BYTES - 8) };
  assert.equal(Buffer.byteLength(JSON.stringify(big)), MAX_STATE_BYTES);
  store.commit(big); assert.equal(f.open().read().x.length, big.x.length);
  assert(fs.statSync(f.file).size > MAX_STATE_BYTES); assert(fs.statSync(f.file).size <= MAX_ENVELOPE_BYTES);
  safeError(() => store.commit({ x: big.x + 'x' }), 'APP_AUTHORIZATION_INVALID_STATE');
});

test('invalid envelope schema and oversized files are preserved and closed', t => {
  const f = fixture(t); f.open().commit(state()); const original = fs.readFileSync(f.file);
  for (const alter of [doc => { doc.extra = SECRET; }, doc => { doc.version = 2; },
    doc => { doc.salt = 'invalid-base64'; }, doc => { doc.check.extra = true; }]) {
    const doc = JSON.parse(original); alter(doc); fs.writeFileSync(f.file, JSON.stringify(doc) + '\n');
    const before = fs.readFileSync(f.file); safeError(() => f.open().read(), RECOVERY); assert.deepEqual(fs.readFileSync(f.file), before);
  }
  fs.writeFileSync(f.file, Buffer.alloc(MAX_ENVELOPE_BYTES + 1)); safeError(() => f.open().read(), RECOVERY);
});

test('write-before-error and no-op writer preserve prior state without reporting success', t => {
  const f = fixture(t); f.open().commit(state()); const before = fs.readFileSync(f.file);
  for (const writeAtomic of [() => { throw new Error(SECRET); }, () => {}]) {
    const store = f.open({ writeAtomic }); safeError(() => store.commit(state(true)), WRITE);
    assert.equal(store.status().ready, true); assert.deepEqual(store.read(), state()); assert.deepEqual(fs.readFileSync(f.file), before);
  }
  const fresh = fixture(t), store = fresh.open({ writeAtomic: () => {} });
  safeError(() => store.commit(state()), WRITE); assert.equal(store.read(), null); assert.equal(fs.existsSync(fresh.file), false);
});

test('writer throwing after a durable revocation closes instance; restart keeps the revocation', t => {
  const f = fixture(t); f.open().commit(state());
  const store = f.open({ writeAtomic: (_, { writeDefault }) => { writeDefault(); throw new Error(SECRET); } });
  safeError(() => store.commit(state(true)), RECOVERY);
  assert.equal(store.status().fault, true); safeError(() => store.read(), RECOVERY); safeError(() => store.commit(state()), RECOVERY);
  assert.equal(f.open().read().connections.test.revoked, true);
});

test('file fsync failure before rename leaves old state and cleans only the owned temporary', t => {
  const f = fixture(t); f.open().commit(state()); const before = fs.readFileSync(f.file);
  const impl = injected({ fsyncSync(fd) { if (fs.fstatSync(fd).isFile()) throw new Error(SECRET); fs.fsyncSync(fd); } });
  const store = f.open({ fsImpl: impl }); safeError(() => store.commit(state(true)), WRITE);
  assert.deepEqual(store.read(), state()); assert.deepEqual(fs.readFileSync(f.file), before); assert.deepEqual(fs.readdirSync(f.dir), [FILE_NAME]);
});

test('directory fsync failure and rename-then-throw both close the instance', t => {
  for (const kind of ['directory-fsync', 'rename-after']) {
    const f = fixture(t); f.open().commit(state());
    const impl = injected(kind === 'directory-fsync' ? {
      fsyncSync(fd) { if (fs.fstatSync(fd).isDirectory()) throw new Error(SECRET); fs.fsyncSync(fd); }
    } : { renameSync(a, b) { fs.renameSync(a, b); throw new Error(SECRET); } });
    const store = f.open({ fsImpl: impl }); safeError(() => store.commit(state(true)), RECOVERY);
    assert.equal(store.status().fault, true); safeError(() => store.read(), RECOVERY);
    assert.equal(f.open().read().connections.test.revoked, true);
  }
});

test('directory and target symlinks, hardlinks and public permissions are rejected without altering targets', t => {
  for (const kind of ['directory-link', 'file-link', 'file-hardlink', 'public-file', 'public-directory']) {
    const f = fixture(t); f.open().commit(state()); const bytes = fs.readFileSync(f.file), outside = path.join(f.home, 'outside');
    if (kind === 'directory-link') { fs.renameSync(f.dir, outside); fs.symlinkSync(outside, f.dir); }
    if (kind === 'file-link') { fs.renameSync(f.file, outside); fs.symlinkSync(outside, f.file); }
    if (kind === 'file-hardlink') fs.linkSync(f.file, outside);
    if (kind === 'public-file') fs.chmodSync(f.file, 0o644);
    if (kind === 'public-directory') fs.chmodSync(f.dir, 0o755);
    const store = f.open(); safeError(() => store.read(), RECOVERY); safeError(() => store.commit(state(true)), RECOVERY);
    assert.deepEqual(fs.readFileSync(kind === 'directory-link' ? path.join(outside, FILE_NAME) : f.file), bytes);
  }
});

test('target swapped for a symlink immediately before open is never followed', t => {
  const f = fixture(t); f.open().commit(state()); const outside = path.join(f.home, 'outside');
  fs.writeFileSync(outside, SECRET, { mode: 0o600 }); let swapped = false, reads = 0;
  const impl = injected({
    openSync(file, ...args) {
      if (file === f.file && !swapped) { swapped = true; fs.unlinkSync(f.file); fs.symlinkSync(outside, f.file); }
      return fs.openSync(file, ...args);
    },
    readSync(...args) { reads++; return fs.readSync(...args); }
  });
  safeError(() => f.open({ fsImpl: impl }).read(), RECOVERY); assert.equal(reads, 0); assert.equal(fs.readFileSync(outside, 'utf8'), SECRET);
});

test('directory swapped before file open is detected before any bytes are read', t => {
  const f = fixture(t); f.open().commit(state()); const held = path.join(f.home, 'held'), outside = path.join(f.home, 'outside');
  fs.mkdirSync(outside, { mode: 0o700 }); fs.copyFileSync(f.file, path.join(outside, FILE_NAME));
  let swapped = false, reads = 0;
  const impl = injected({
    openSync(file, ...args) {
      if (file === f.file && !swapped) { swapped = true; fs.renameSync(f.dir, held); fs.symlinkSync(outside, f.dir); }
      return fs.openSync(file, ...args);
    },
    readSync(...args) { reads++; return fs.readSync(...args); }
  });
  safeError(() => f.open({ fsImpl: impl }).read(), RECOVERY); assert.equal(reads, 0);
  assert.equal(fs.readFileSync(path.join(outside, FILE_NAME), 'utf8').includes(SECRET), false);
});

test('file close errors never escape with raw filesystem messages', t => {
  const f = fixture(t); f.open().commit(state());
  const impl = injected({ closeSync(fd) { fs.closeSync(fd); throw new Error(SECRET); } });
  const store = f.open({ fsImpl: impl }); safeError(() => store.read(), RECOVERY);
  assert.equal(store.status().fault, true);
});

test('invalid options have stable errors without echoing their values', () => {
  for (const options of [{ dir: SECRET }, { dir: '/absolute-fixture', passphrase: 1 }, { dir: '/absolute-fixture', writeAtomic: SECRET }]) {
    safeError(() => new AuthorizationStore(options), 'APP_AUTHORIZATION_INVALID_OPTIONS');
  }
});
