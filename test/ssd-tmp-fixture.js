'use strict';
// macOS fixtures use an explicitly configured, verified build SSD. Never create
// a mount point or silently fall back to the internal disk when it is missing.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
module.exports = function ssdTempParent() {
  const parent = fs.realpathSync(os.tmpdir());
  if (process.platform !== 'darwin') return parent;
  assert(process.env.TMPDIR, 'Set TMPDIR to an owned directory on a verified build SSD');
  const volumes = {
    '/Volumes/T7': 'B019D3F1-0252-492E-9BEB-5AB258838080',
    '/Volumes/SanDisk': 'D7B5671D-0661-4446-8AEF-08F7345F662B'
  };
  const mount = Object.keys(volumes).find(p => parent.startsWith(p + '/'));
  assert(mount, 'App demo fixtures require a configured build SSD TMPDIR');
  const plist = execFileSync('/usr/sbin/diskutil', ['info', '-plist', mount], { encoding: 'utf8' });
  const info = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], { input: plist, encoding: 'utf8' }));
  assert.equal(info.MountPoint, mount); assert.equal(info.VolumeUUID, volumes[mount]);
  assert.equal(info.FilesystemType, 'apfs'); assert.equal(fs.realpathSync(mount), mount);
  assert.equal(fs.statSync(parent).dev, fs.statSync(mount).dev);
  const space = fs.statfsSync(mount);
  assert(space.bavail * space.bsize >= 10 * 1024 ** 3, 'Build SSD needs at least 10 GiB free');
  return parent;
};
