'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

const installWindow = '/Users/mac/Applications/.OpenBot.canonical-install.lock';
const sourceRoot = require('node:path').join(require('node:os').tmpdir(), 'openbot-public-acceptance', "work/native-office-formal");
const canonicalApp = path.join(os.homedir(), 'Applications', 'OpenBot.app');
const ownerName = 'OFFICE-FORMAL-20261023';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// A reservation is shared only by its explicitly named test runner. This does
// not admit a candidate, select a profile, or authorize replacing the App.
function assertOfficeInstallWindow(root, { lockPath = installWindow, env = process.env } = {}) {
  let directory;
  try { directory = fs.lstatSync(lockPath); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    assert(!env.OPENBOT_OFFICE_INSTALL_NONCE && env.OPENBOT_OFFICE_FORMAL_ACCEPTANCE !== '1',
      'Expected Office installation/GUI reservation disappeared; stop before launch');
    return { reserved: false };
  }
  assert(directory.isDirectory() && !directory.isSymbolicLink() && fs.realpathSync(lockPath) === lockPath,
    'Shared installation/GUI reservation must be a physical directory');
  assert.equal(root, sourceRoot, 'Reservation belongs to the exact Office formal source tree');
  const nonce = env.OPENBOT_OFFICE_INSTALL_NONCE;
  assert(typeof nonce === 'string' && uuid.test(nonce), 'Explicit OPENBOT_OFFICE_INSTALL_NONCE UUID required for reserved GUI window');
  const file = path.join(lockPath, 'owner.json');
  const stat = fs.lstatSync(file);
  assert(stat.isFile() && !stat.isSymbolicLink() && fs.realpathSync(file) === file,
    'Reservation owner must be a physical regular file');
  assert.equal(stat.uid, process.getuid(), 'Reservation owner file must belong to this user');
  assert.equal(stat.mode & 0o7777, 0o600, 'Reservation owner file must be private mode 0600');
  assert.equal(stat.nlink, 1, 'Reservation owner file must not be hard-linked');
  assert(stat.size > 0 && stat.size < 16384, 'Reservation owner file size is invalid');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  let owner;
  try {
    const opened = fs.fstatSync(fd);
    assert.equal(opened.dev, stat.dev); assert.equal(opened.ino, stat.ino);
    assert.equal(opened.mode, stat.mode); assert.equal(opened.uid, stat.uid);
    assert.equal(opened.nlink, 1); assert.equal(opened.size, stat.size);
    owner = JSON.parse(fs.readFileSync(fd, 'utf8'));
  } finally { fs.closeSync(fd); }
  assert.equal(owner?.owner, ownerName, 'Respect the other installation/GUI owner');
  assert.equal(owner.nonce, nonce, 'Installation/GUI reservation nonce mismatch');
  assert.equal(owner.canonicalApp, canonicalApp, 'Installation reservation canonical App mismatch');
  assert(typeof owner.next?.version === 'string' && /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(owner.next.version),
    'Installation reservation next version must be a release version');
  assert.equal(owner.next?.sourceTree, sourceRoot, 'Installation reservation source tree mismatch');
  return { reserved: true, owner: ownerName, nonce };
}
module.exports = { assertOfficeInstallWindow, installWindow, sourceRoot, canonicalApp, ownerName };
