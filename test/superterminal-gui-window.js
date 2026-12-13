'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// This observes an existing reservation; it never acquires or replaces one.
function verifyGuiWindow({
  lockDir = '/Users/mac/Applications/.OpenBot.canonical-install.lock',
  expectedNonce = process.env.OPENBOT_SUPERTERMINAL_GUI_LOCK_NONCE || ''
} = {}) {
  let directory;
  try { directory = fs.lstatSync(lockDir); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    assert.equal(expectedNonce, '', 'The expected GUI reservation disappeared; stop before launch.');
    return { reserved: false, exclusiveOwnershipClaimed: false };
  }
  assert(directory.isDirectory() && !directory.isSymbolicLink(), 'GUI reservation must be a physical directory.');
  assert.equal(fs.realpathSync(lockDir), path.resolve(lockDir), 'GUI reservation cannot follow an alias.');
  assert.equal(directory.uid, process.getuid(), 'GUI reservation belongs to another user.');
  const file = path.join(lockDir, 'owner.json');
  const stat = fs.lstatSync(file);
  assert(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1, 'GUI owner receipt must be a regular single-link file.');
  assert.equal(stat.uid, process.getuid(), 'GUI owner receipt belongs to another user.');
  const owner = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.match(expectedNonce, /^[a-f0-9-]{36}$/, 'A GUI reservation exists; supply its explicitly coordinated nonce before launching.');
  assert.equal(owner.nonce, expectedNonce, 'GUI reservation changed owners; stop before launch.');
  assert.equal(owner.canonicalApp, path.join(os.homedir(), 'Applications', 'OpenBot.app'));
  assert.equal(typeof owner.owner, 'string');
  assert(owner.owner.trim(), 'GUI reservation owner is missing.');
  return { reserved: true, owner: owner.owner, nonce: owner.nonce };
}

module.exports = { verifyGuiWindow };
