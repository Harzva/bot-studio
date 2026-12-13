'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { verifyGuiWindow } = require('./superterminal-gui-window');

test('GUI launch guard stops on another owner, takeover, lost reservation, or symlink', t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owned-terminal-gui-guard-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const lockDir = path.join(root, 'lock');
  const expectedNonce = '11111111-1111-4111-8111-111111111111';
  assert.deepEqual(verifyGuiWindow({ lockDir, expectedNonce: '' }), { reserved: false, exclusiveOwnershipClaimed: false });
  assert.throws(() => verifyGuiWindow({ lockDir, expectedNonce }), /disappeared/);
  fs.mkdirSync(lockDir, { mode: 0o700 });
  const file = path.join(lockDir, 'owner.json');
  const owner = { owner: 'OWNED-GUI-FIXTURE', nonce: expectedNonce, canonicalApp: path.join(os.homedir(), 'Applications', 'OpenBot.app') };
  fs.writeFileSync(file, JSON.stringify(owner), { mode: 0o600 });
  assert.throws(() => verifyGuiWindow({ lockDir, expectedNonce: '' }), /explicitly coordinated nonce/);
  assert.deepEqual(verifyGuiWindow({ lockDir, expectedNonce }), { reserved: true, owner: owner.owner, nonce: expectedNonce });
  fs.writeFileSync(file, JSON.stringify({ ...owner, nonce: '22222222-2222-4222-8222-222222222222' }));
  assert.throws(() => verifyGuiWindow({ lockDir, expectedNonce }), /changed owners/);
  fs.renameSync(file, path.join(root, 'owner.json'));
  fs.symlinkSync(path.join(root, 'owner.json'), file);
  assert.throws(() => verifyGuiWindow({ lockDir, expectedNonce }), /regular single-link/);
  fs.rmSync(lockDir, { recursive: true });
  fs.mkdirSync(path.join(root, 'real'));
  fs.symlinkSync(path.join(root, 'real'), lockDir);
  assert.throws(() => verifyGuiWindow({ lockDir, expectedNonce }), /physical directory/);
});
