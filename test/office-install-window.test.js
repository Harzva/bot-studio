'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { assertOfficeInstallWindow, sourceRoot, canonicalApp, ownerName } = require('./office-install-window');
const nonce = '75bd4976-1380-4c35-9e3f-98a1483c36b1';
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'office-window-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lockPath = path.join(dir, 'lock'), file = path.join(lockPath, 'owner.json');
  fs.mkdirSync(lockPath, { mode: 0o700 });
  const owner = { owner: ownerName, nonce, canonicalApp, next: { version: '0.14.1', sourceTree: sourceRoot } };
  const write = value => fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
  write(owner);
  return { dir, lockPath, file, owner, write, options: { lockPath, env: { OPENBOT_OFFICE_INSTALL_NONCE: nonce } } };
}
test('absent reservation permits the ordinary isolated acceptance path', t => {
  const f = fixture(t); fs.rmSync(f.lockPath, { recursive: true });
  assert.deepEqual(assertOfficeInstallWindow(sourceRoot, { lockPath: f.lockPath, env: {} }), { reserved: false });
});
for (const env of [{ OPENBOT_OFFICE_INSTALL_NONCE: nonce }, { OPENBOT_OFFICE_FORMAL_ACCEPTANCE: '1' }]) {
  test('a vanished expected reservation cannot fall back to an unreserved GUI launch: ' + Object.keys(env)[0], t => {
    const f = fixture(t); fs.rmSync(f.lockPath, { recursive: true });
    assert.throws(() => assertOfficeInstallWindow(sourceRoot, { lockPath: f.lockPath, env }), /disappeared/);
  });
}
test('exact Office owner, private physical file and explicit UUID admit the reserved window without mutation', t => {
  const f = fixture(t), before = fs.readFileSync(f.file);
  assert.deepEqual(assertOfficeInstallWindow(sourceRoot, f.options), { reserved: true, owner: ownerName, nonce });
  assert.deepEqual(fs.readFileSync(f.file), before);
});
test('later formal release version retains the same exact source/owner boundary', t => {
  const f = fixture(t); f.owner.next.version = '0.14.2'; f.write(f.owner);
  assert.equal(assertOfficeInstallWindow(sourceRoot, f.options).reserved, true);
});
for (const [label, change] of [
  ['other owner', o => o.owner = 'ZHITRO-NATIVE-INTEGRATION-20261023'],
  ['empty owner', o => o.owner = ''],
  ['different UUID', o => o.nonce = 'cfffb843-8ab1-46af-a88c-23a5c2c71d1c'],
  ['empty nonce', o => o.nonce = ''],
  ['different canonical path', o => o.canonicalApp = '/Applications/OpenBot.app'],
  ['different source tree', o => o.next.sourceTree = sourceRoot + '/..'],
  ['missing next', o => delete o.next],
  ['invalid release version', o => o.next.version = '0.14.2/other']
]) test('reject reserved window with ' + label, t => {
  const f = fixture(t); change(f.owner); f.write(f.owner);
  assert.throws(() => assertOfficeInstallWindow(sourceRoot, f.options));
});
for (const value of [undefined, '', ' ', 'not-a-uuid', nonce + ' ']) test('reject absent or malformed explicit nonce: ' + JSON.stringify(value), t => {
  const f = fixture(t); f.options.env = { OPENBOT_OFFICE_INSTALL_NONCE: value };
  assert.throws(() => assertOfficeInstallWindow(sourceRoot, f.options), /explicit|Explicit/);
});
test('reject a different caller source tree even when owner metadata matches', t => {
  const f = fixture(t); assert.throws(() => assertOfficeInstallWindow('/other/source', f.options), /exact Office/);
});
test('reject non-private owner file', t => {
  const f = fixture(t); fs.chmodSync(f.file, 0o644);
  assert.throws(() => assertOfficeInstallWindow(sourceRoot, f.options), /0600/);
});
test('reject symlinked owner file', t => {
  const f = fixture(t), target = path.join(f.dir, 'owner-real.json');
  fs.renameSync(f.file, target); fs.symlinkSync(target, f.file);
  assert.throws(() => assertOfficeInstallWindow(sourceRoot, f.options), /physical regular file/);
});
test('reject symlinked reservation directory', t => {
  const f = fixture(t), alias = path.join(f.dir, 'alias'); fs.symlinkSync(f.lockPath, alias);
  assert.throws(() => assertOfficeInstallWindow(sourceRoot, { ...f.options, lockPath: alias }), /physical directory/);
});
test('reject hard-linked owner file', t => {
  const f = fixture(t); fs.linkSync(f.file, path.join(f.dir, 'owner-link.json'));
  assert.throws(() => assertOfficeInstallWindow(sourceRoot, f.options), /hard-linked/);
});
test('reject missing owner file instead of treating reservation as absent', t => {
  const f = fixture(t); fs.unlinkSync(f.file); assert.throws(() => assertOfficeInstallWindow(sourceRoot, f.options));
});
for (const value of ['', '{broken', ' '.repeat(16384)]) test('reject empty, malformed or oversized owner document: ' + value.length, t => {
  const f = fixture(t); fs.writeFileSync(f.file, value);
  assert.throws(() => assertOfficeInstallWindow(sourceRoot, f.options));
});
