'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { commitProfile, recoverProfileTransaction } = require('../src/meta-profile-transaction');

const JOURNAL = '.meta-profile-transaction.json';
const SECRET = 'fixture-only-old-provider-key';
const OLD_BOTS = Buffer.from('{ "bots": [{"id":"old_bot"}], "unknown": true }\r\n');
const OLD_CONFIG = Buffer.from('{\n "apiKey": "' + SECRET + '", "defaultProvider":"old"\n}\n');
const PAYLOAD = { state: { bots: [{ id: 'new_bot' }], primaryBotId: 'new_bot' },
  configData: { providers: [{ id: 'new', apiKey: 'fixture-only-new-key' }] } };
const moduleFile = path.resolve(__dirname, '../src/meta-profile-transaction.js');
const encoded = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function fixture(t, presence = [true, true]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-profile-tx-'));
  fs.chmodSync(root, 0o700);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  if (presence[0]) fs.writeFileSync(path.join(root, 'bots.json'), OLD_BOTS, { mode: 0o600 });
  if (presence[1]) fs.writeFileSync(path.join(root, 'config.json'), OLD_CONFIG, { mode: 0o600 });
  return root;
}

function assertOld(root, presence = [true, true]) {
  for (const [index, name] of ['bots.json', 'config.json'].entries()) {
    if (presence[index]) assert.deepEqual(fs.readFileSync(path.join(root, name)), index ? OLD_CONFIG : OLD_BOTS);
    else assert.equal(fs.existsSync(path.join(root, name)), false, name + ' remains absent');
  }
}

function assertNew(root) {
  assert.deepEqual(fs.readFileSync(path.join(root, 'bots.json')), encoded(PAYLOAD.state));
  assert.deepEqual(fs.readFileSync(path.join(root, 'config.json')), encoded(PAYLOAD.configData));
}

function privateArtifacts(root) { return fs.readdirSync(root).filter(name => name.startsWith('.meta-profile-')); }

function assertSanitizedError(run, code) {
  assert.throws(run, error => {
    assert.equal(error.code, code);
    assert.equal(String(error).includes(SECRET), false);
    assert.equal(String(error).includes('fixture-only-new-key'), false);
    assert.equal(Object.hasOwn(error, 'cause'), false);
    return true;
  });
}

function crashAt(root, point) {
  const script = `
    const { commitProfile } = require(process.argv[1]);
    const payload = ${JSON.stringify(PAYLOAD)};
    commitProfile(process.argv[2], payload, { fault(point) {
      if (point === process.argv[3]) process.exit(73);
    }});
    process.exit(74);
  `;
  const child = spawnSync(process.execPath, ['-e', script, moduleFile, root, point],
    { encoding: 'utf8', timeout: 10000, maxBuffer: 16384 });
  assert.equal(child.status, 73, 'child reached the crash checkpoint: ' + child.stderr);
  assert.equal(child.stdout.includes(SECRET), false);
  assert.equal(child.stderr.includes(SECRET), false);
}

function readJournal(root) { return JSON.parse(fs.readFileSync(path.join(root, JOURNAL), 'utf8')); }

function rewriteJournal(root, mutate, recompute = true) {
  const journal = readJournal(root);
  mutate(journal);
  if (recompute) {
    const { checksum, ...core } = journal;
    journal.checksum = sha(JSON.stringify(core));
  }
  fs.writeFileSync(path.join(root, JOURNAL), JSON.stringify(journal), { mode: 0o600 });
}

test('successful two-file commit is private, sanitized, and leaves existing backups unchanged', t => {
  const root = fixture(t);
  fs.writeFileSync(path.join(root, 'bots.json.bak'), 'old bots backup');
  fs.writeFileSync(path.join(root, 'config.json.bak'), 'old config backup');
  const input = structuredClone(PAYLOAD);
  const checkpoints = [];
  const result = commitProfile(root, input, { fault(point) {
    checkpoints.push(point);
    if (point === 'before-publish:bots.json') {
      const journal = readJournal(root);
      assert.equal(journal.status, 'pending');
      for (const name of privateArtifacts(root)) {
        assert.equal(fs.statSync(path.join(root, name)).mode & 0o777, 0o600);
      }
      assert.equal(privateArtifacts(root).filter(name => name.endsWith('.stage')).length, 2);
      assertOld(root);
    }
  } });
  assert.deepEqual(result, { ok: true, committed: true, cleanupPending: false });
  assert.deepEqual(input, PAYLOAD, 'input is not mutated');
  assertNew(root);
  assert.deepEqual(privateArtifacts(root), []);
  for (const name of ['bots.json', 'config.json']) assert.equal(fs.statSync(path.join(root, name)).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(path.join(root, 'bots.json.bak'), 'utf8'), 'old bots backup');
  assert.equal(fs.readFileSync(path.join(root, 'config.json.bak'), 'utf8'), 'old config backup');
  assert.ok(checkpoints.indexOf('after-stage:config.json') < checkpoints.indexOf('before-publish:bots.json'));
  assert.equal(JSON.stringify(result).includes('key'), false);
});

for (const point of ['before-stage', 'after-stage:bots.json', 'after-publish:bots.json',
  'after-publish:config.json', 'before-commit-marker']) {
  test('failure at ' + point + ' restores exact original bytes', t => {
    const root = fixture(t);
    assertSanitizedError(() => commitProfile(root, PAYLOAD, { fault(at) {
      if (at === point) throw new Error(SECRET);
    } }), 'META_PROFILE_TRANSACTION_FAILED');
    assertOld(root);
    assert.deepEqual(privateArtifacts(root), []);
    assert.deepEqual(recoverProfileTransaction(root), { ok: true, recovered: false });
  });
}

test('failure before journal reservation has no side effects and sanitizes caller errors', t => {
  const root = fixture(t);
  assertSanitizedError(() => commitProfile(root, PAYLOAD, { fault(point) {
    if (point === 'before-journal') throw new Error(SECRET);
  } }), 'META_PROFILE_INVALID_INPUT');
  assertOld(root);
  assert.deepEqual(privateArtifacts(root), []);
});

for (const presence of [[false, false], [true, false], [false, true]]) {
  test('rollback preserves prior file existence ' + JSON.stringify(presence), t => {
    const root = fixture(t, presence);
    assertSanitizedError(() => commitProfile(root, PAYLOAD, { fault(point) {
      if (point === 'after-publish:bots.json') throw new Error('stop');
    } }), 'META_PROFILE_TRANSACTION_FAILED');
    assertOld(root, presence);
    assert.deepEqual(privateArtifacts(root), []);
  });
}

test('missing profile directory is harmless on startup and is created privately on commit', t => {
  const parent = fixture(t, [false, false]);
  const root = path.join(parent, 'new-profile');
  assert.deepEqual(recoverProfileTransaction(root), { ok: true, recovered: false });
  assert.equal(fs.existsSync(root), false);
  assert.equal(commitProfile(root, PAYLOAD).ok, true);
  assertNew(root);
  assert.equal(fs.statSync(root).mode & 0o777, 0o700);
});

for (const point of ['after-journal', 'after-stage:bots.json', 'after-publish:bots.json',
  'after-publish:config.json', 'before-commit-marker']) {
  test('actual process crash at ' + point + ' recovers before loading files', t => {
    const root = fixture(t);
    crashAt(root, point);
    assert.equal(readJournal(root).status, 'pending');
    assertSanitizedError(() => commitProfile(root, PAYLOAD), 'META_PROFILE_TRANSACTION_PENDING');
    assert.deepEqual(recoverProfileTransaction(root), { ok: true, recovered: true, status: 'rolled-back' });
    assertOld(root);
    assert.deepEqual(privateArtifacts(root), []);
    assert.deepEqual(recoverProfileTransaction(root), { ok: true, recovered: false });
  });
}

test('crash recovery restores absence even after both files were published', t => {
  const root = fixture(t, [false, false]);
  crashAt(root, 'before-commit-marker');
  assertNew(root);
  assert.equal(recoverProfileTransaction(root).status, 'rolled-back');
  assertOld(root, [false, false]);
});

test('durable committed crash recovers by verification and cleanup, without undoing import', t => {
  const root = fixture(t);
  crashAt(root, 'after-commit-marker');
  assert.equal(readJournal(root).status, 'committed');
  assertNew(root);
  assert.deepEqual(recoverProfileTransaction(root), { ok: true, recovered: true, status: 'committed' });
  assertNew(root);
  assert.deepEqual(privateArtifacts(root), []);
});

test('cleanup failure after durable commit is explicit success and blocks another import until recovery', t => {
  const root = fixture(t);
  const result = commitProfile(root, PAYLOAD, { fault(point) {
    if (point === 'before-cleanup') throw new Error(SECRET);
  } });
  assert.deepEqual(result, { ok: true, committed: true, cleanupPending: true });
  assertNew(root);
  assert.equal(readJournal(root).status, 'committed');
  assertSanitizedError(() => commitProfile(root, PAYLOAD), 'META_PROFILE_TRANSACTION_PENDING');
  assert.equal(recoverProfileTransaction(root).status, 'committed');
  assertNew(root);
});

test('committed recovery refuses changed target and keeps the journal without rolling back', t => {
  const root = fixture(t);
  crashAt(root, 'after-commit-marker');
  const changed = Buffer.from('{"externallyChanged":true}');
  fs.writeFileSync(path.join(root, 'config.json'), changed);
  assertSanitizedError(() => recoverProfileTransaction(root), 'META_PROFILE_RECOVERY_REQUIRED');
  assert.deepEqual(fs.readFileSync(path.join(root, 'config.json')), changed);
  assert.deepEqual(fs.readFileSync(path.join(root, 'bots.json')), encoded(PAYLOAD.state));
  assert.equal(fs.existsSync(path.join(root, JOURNAL)), true);
});

test('rollback failure leaves durable journal, blocks import, and can recover on a later startup', t => {
  const root = fixture(t);
  assertSanitizedError(() => commitProfile(root, PAYLOAD, { fault(point) {
    if (point === 'after-publish:bots.json' || point === 'before-rollback:config.json') throw new Error(SECRET);
  } }), 'META_PROFILE_RECOVERY_REQUIRED');
  assert.equal(readJournal(root).status, 'pending');
  assertSanitizedError(() => commitProfile(root, PAYLOAD), 'META_PROFILE_TRANSACTION_PENDING');
  assert.equal(recoverProfileTransaction(root).status, 'rolled-back');
  assertOld(root);
  assert.deepEqual(privateArtifacts(root), []);
});

test('recovery failure remains fail-closed and retry is idempotent after a partially completed rollback', t => {
  const root = fixture(t);
  crashAt(root, 'before-commit-marker');
  assertSanitizedError(() => recoverProfileTransaction(root, { fault(point) {
    if (point === 'after-rollback:bots.json') throw new Error(SECRET);
  } }), 'META_PROFILE_RECOVERY_REQUIRED');
  assert.equal(fs.existsSync(path.join(root, JOURNAL)), true);
  assert.equal(recoverProfileTransaction(root).status, 'rolled-back');
  assertOld(root);
});

test('partial disposable stage and rollback files from a crash are safely discarded', t => {
  const root = fixture(t);
  crashAt(root, 'after-journal');
  const journal = readJournal(root);
  fs.writeFileSync(path.join(root, `.meta-profile-${journal.id}-bots.json.stage`), 'partial', { mode: 0o600 });
  fs.writeFileSync(path.join(root, `.meta-profile-${journal.id}-config.json.rollback`), 'partial', { mode: 0o600 });
  assert.equal(recoverProfileTransaction(root).status, 'rolled-back');
  assertOld(root);
  assert.deepEqual(privateArtifacts(root), []);
});

test('staged hash mismatch never publishes and original bytes survive', t => {
  const root = fixture(t);
  assertSanitizedError(() => commitProfile(root, PAYLOAD, { fault(point) {
    if (point === 'after-stage:config.json') {
      const journal = readJournal(root);
      fs.writeFileSync(path.join(root, `.meta-profile-${journal.id}-bots.json.stage`), 'tampered');
    }
  } }), 'META_PROFILE_TRANSACTION_FAILED');
  assertOld(root);
  assert.deepEqual(privateArtifacts(root), []);
});

test('corrupt JSON journal is preserved and never copied into error text', t => {
  const root = fixture(t);
  fs.writeFileSync(path.join(root, JOURNAL), '{' + SECRET, { mode: 0o600 });
  assertSanitizedError(() => recoverProfileTransaction(root), 'META_PROFILE_JOURNAL_INVALID');
  assertOld(root);
  assert.equal(fs.readFileSync(path.join(root, JOURNAL), 'utf8'), '{' + SECRET);
  assertSanitizedError(() => commitProfile(root, PAYLOAD), 'META_PROFILE_TRANSACTION_PENDING');
});

for (const kind of ['checksum', 'before-hash', 'target-path', 'transaction-id', 'unknown-property']) {
  test('journal validation rejects ' + kind + ' without changing any target', t => {
    const root = fixture(t);
    crashAt(root, 'after-publish:bots.json');
    const beforeBots = fs.readFileSync(path.join(root, 'bots.json'));
    const beforeConfig = fs.readFileSync(path.join(root, 'config.json'));
    rewriteJournal(root, journal => {
      if (kind === 'checksum') journal.status = 'committed';
      if (kind === 'before-hash') journal.files[0].before.bytes = Buffer.from(SECRET).toString('base64');
      if (kind === 'target-path') journal.files[0].name = '../outside.json';
      if (kind === 'transaction-id') journal.id = '../../outside';
      if (kind === 'unknown-property') journal.files[0].stage = '../outside.json';
    }, kind !== 'checksum');
    assertSanitizedError(() => recoverProfileTransaction(root), 'META_PROFILE_JOURNAL_INVALID');
    assert.deepEqual(fs.readFileSync(path.join(root, 'bots.json')), beforeBots);
    assert.deepEqual(fs.readFileSync(path.join(root, 'config.json')), beforeConfig);
    assert.equal(fs.existsSync(path.join(root, JOURNAL)), true);
  });
}

for (const name of ['bots.json', 'config.json', JOURNAL]) {
  test('symlink ' + name + ' is rejected without touching its external target', t => {
    const root = fixture(t);
    const outside = path.join(root, 'outside');
    fs.writeFileSync(outside, SECRET, { mode: 0o600 });
    fs.rmSync(path.join(root, name), { force: true });
    fs.symlinkSync(outside, path.join(root, name));
    assertSanitizedError(() => recoverProfileTransaction(root), 'META_PROFILE_UNSAFE_PATH');
    assertSanitizedError(() => commitProfile(root, PAYLOAD), 'META_PROFILE_UNSAFE_PATH');
    assert.equal(fs.readFileSync(outside, 'utf8'), SECRET);
    assert.equal(fs.lstatSync(path.join(root, name)).isSymbolicLink(), true);
  });
}

test('symlink transaction directory is rejected', t => {
  const root = fixture(t);
  const alias = path.join(root, 'profile-alias');
  fs.symlinkSync(root, alias, 'dir');
  assertSanitizedError(() => recoverProfileTransaction(alias), 'META_PROFILE_UNSAFE_PATH');
  assertSanitizedError(() => commitProfile(alias, PAYLOAD), 'META_PROFILE_UNSAFE_PATH');
  assertOld(root);
});

test('hostile symlink at a staged pathname blocks recovery and keeps external content untouched', t => {
  const root = fixture(t);
  crashAt(root, 'after-journal');
  const journal = readJournal(root);
  const outside = path.join(root, 'outside');
  fs.writeFileSync(outside, SECRET, { mode: 0o600 });
  fs.symlinkSync(outside, path.join(root, `.meta-profile-${journal.id}-bots.json.stage`));
  assertSanitizedError(() => recoverProfileTransaction(root), 'META_PROFILE_UNSAFE_PATH');
  assert.equal(fs.existsSync(path.join(root, JOURNAL)), true);
  assert.equal(fs.readFileSync(outside, 'utf8'), SECRET);
  assertOld(root);
});

test('world-readable journal is rejected and retained', t => {
  const root = fixture(t);
  crashAt(root, 'after-journal');
  fs.chmodSync(path.join(root, JOURNAL), 0o644);
  assertSanitizedError(() => recoverProfileTransaction(root), 'META_PROFILE_UNSAFE_PATH');
  assertOld(root);
  assert.equal(fs.existsSync(path.join(root, JOURNAL)), true);
});

test('oversized targets and oversized journals are rejected before unbounded reads', t => {
  const root = fixture(t);
  fs.truncateSync(path.join(root, 'bots.json'), 32 * 1024 * 1024 + 1);
  assertSanitizedError(() => commitProfile(root, PAYLOAD), 'META_PROFILE_UNSAFE_PATH');
  assert.equal(fs.existsSync(path.join(root, JOURNAL)), false);
  fs.writeFileSync(path.join(root, JOURNAL), '', { mode: 0o600 });
  fs.truncateSync(path.join(root, JOURNAL), 90 * 1024 * 1024);
  assertSanitizedError(() => recoverProfileTransaction(root), 'META_PROFILE_UNSAFE_PATH');
  assert.equal(fs.existsSync(path.join(root, JOURNAL)), true);
});

test('invalid documents and relative directory cannot change files or disclose data', t => {
  const root = fixture(t);
  for (const invalid of [null, { state: [], configData: {} }, { state: {}, configData: null },
    { state: { toJSON() { throw new Error(SECRET); } }, configData: {} },
    { state: { toJSON() {} }, configData: {} }]) {
    assertSanitizedError(() => commitProfile(root, invalid), 'META_PROFILE_INVALID_INPUT');
    assertOld(root);
    assert.deepEqual(privateArtifacts(root), []);
  }
  assertSanitizedError(() => commitProfile('relative-profile', PAYLOAD), 'META_PROFILE_INVALID_INPUT');
});
