'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { codexAppServerBinary } = require('../src/codex-app-server-runtime');
const { desktopCodexInstallations } = require('../src/codex-runtime-resolver');
const applicationDirs = ['/synthetic/user/Applications', '/synthetic/system/Applications'];
const installs = desktopCodexInstallations({ applicationDirs });
function select(files, env = {}, options = {}) {
  const present = new Set(files);
  return codexAppServerBinary(env, { platform: 'darwin', applicationDirs,
    exists: file => present.has(file), findBin: () => '/synthetic/path/codex', ...options });
}
test('complete later installation wins over earlier binary-only Codex', () => {
  const first = installs[0], complete = installs[2];
  assert.equal(select([first.binary, complete.binary, complete.helper]), complete.binary);
});
test('a complete system installation outranks an incomplete user installation', () => {
  const user = installs[0], system = installs[5];
  assert.equal(select([user.binary, system.binary, system.helper]), system.binary);
});
test('complete candidates keep existing installation order', () => {
  const first = installs[0], later = installs[2];
  assert.equal(select([first.binary, first.helper, later.binary, later.helper]), first.binary);
});
test('helper without its matching binary cannot complete another runtime', () => {
  const first = installs[0], other = installs[2];
  assert.equal(select([first.binary, other.helper]), first.binary);
});
test('without any complete installation binary-only fallback preserves old order', () => {
  const first = installs[0], later = installs[2];
  assert.equal(select([first.binary, later.binary]), first.binary);
});
test('without desktop binary use existing PATH fallback', () => {
  assert.equal(select([]), '/synthetic/path/codex');
});
test('explicit incomplete binary always wins over a complete desktop runtime', () => {
  const explicit = '/synthetic/explicit/codex', complete = installs[2];
  assert.equal(select([explicit, complete.binary, complete.helper], { OPENBOT_CODEX_APP_SERVER_BIN: explicit }), explicit);
});
test('invalid or missing explicit override never falls back to desktop or PATH', () => {
  const complete = installs[2], files = [complete.binary, complete.helper];
  for (const explicit of ['', 'relative/codex', '/synthetic/missing/codex', null, 42]) {
    assert.equal(select(files, { OPENBOT_CODEX_APP_SERVER_BIN: explicit }), '');
  }
});
test('non-mac automatic selection uses PATH without inspecting desktop candidates', () => {
  assert.equal(select([], { PATH: '/synthetic/path' }, { platform: 'linux',
    applicationDirs: { flatMap() { assert.fail('must not inspect desktop'); } } }), '/synthetic/path/codex');
});
