'use strict';

// Distribution verification must examine the actual image, not merely a
// separately built App and a valid but potentially unrelated disk image.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

function fileIdentity(target) {
  const stat = fs.lstatSync(target);
  if (!stat.isFile()) throw new Error('Expected a physical regular file: ' + target);
  const fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  const digest = crypto.createHash('sha256');
  try {
    const opened = fs.fstatSync(fd);
    if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size)
      throw new Error('File changed before verification: ' + target);
    let count, length = 0;
    while ((count = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      digest.update(buffer.subarray(0, count));
      length += count;
    }
    const final = fs.fstatSync(fd), current = fs.lstatSync(target);
    if (length !== stat.size || final.size !== opened.size || final.mtimeMs !== opened.mtimeMs ||
        final.ctimeMs !== opened.ctimeMs || final.mode !== opened.mode ||
        current.dev !== final.dev || current.ino !== final.ino)
      throw new Error('File changed during verification: ' + target);
    return { sha256: digest.digest('hex'), size: final.size, dev: final.dev, ino: final.ino,
      uid: final.uid, gid: final.gid, mode: final.mode, nlink: final.nlink,
      mtimeMs: final.mtimeMs, ctimeMs: final.ctimeMs };
  } finally { fs.closeSync(fd); }
}

function appTreeIdentity(app) {
  const root = path.resolve(app);
  if (!fs.lstatSync(root).isDirectory()) throw new Error('App must be a physical directory: ' + root);
  const tree = crypto.createHash('sha256');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  let files = 0, directories = 0, links = 0;
  function record(...values) { tree.update(JSON.stringify(values) + '\n'); }
  function visit(relative) {
    const target = path.join(root, relative);
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink()) {
      links++;
      record(relative, 'link', fs.readlinkSync(target));
      return;
    }
    if (stat.isDirectory()) {
      directories++;
      record(relative, 'directory', stat.mode & 0o7777);
      for (const name of fs.readdirSync(target).sort()) visit(path.join(relative, name));
      const final = fs.lstatSync(target);
      if (!final.isDirectory() || final.dev !== stat.dev || final.ino !== stat.ino ||
          final.mtimeMs !== stat.mtimeMs || final.mode !== stat.mode)
        throw new Error('App directory changed during verification: ' + relative);
      return;
    }
    if (!stat.isFile()) throw new Error('Unsupported App filesystem entry: ' + relative);
    const fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const digest = crypto.createHash('sha256');
    try {
      const opened = fs.fstatSync(fd);
      if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size)
        throw new Error('App entry changed during verification: ' + relative);
      let count, length = 0;
      while ((count = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
        digest.update(buffer.subarray(0, count));
        length += count;
      }
      const final = fs.fstatSync(fd);
      if (length !== stat.size || final.size !== opened.size || final.mtimeMs !== opened.mtimeMs ||
          final.mode !== opened.mode) throw new Error('App entry changed during verification: ' + relative);
    } finally { fs.closeSync(fd); }
    files++;
    record(relative, 'file', stat.mode & 0o7777, stat.size, digest.digest('hex'));
  }
  visit('');
  return { sha256: tree.digest('hex'), files, directories, links };
}

function assertSameAppTree(expected, actual) {
  const left = appTreeIdentity(expected);
  const right = appTreeIdentity(actual);
  if (JSON.stringify(left) !== JSON.stringify(right))
    throw new Error('DMG embedded App differs from the verified App: ' + left.sha256 + ' != ' + right.sha256);
  return left;
}

function run(command, args, options = {}) {
  return execFileSync(command, args, { stdio: 'pipe', timeout: 300000, maxBuffer: 4 * 1024 * 1024, ...options });
}

function parsePlist(bytes) {
  return JSON.parse(run('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], { input: bytes }).toString('utf8'));
}

function identifyMount(attachment, mount) {
  const entries = attachment?.['system-entities'];
  const volumes = Array.isArray(entries) ? entries.filter(x => typeof x?.['mount-point'] === 'string') : [];
  const own = volumes.filter(x => x['mount-point'] === mount && /^\/dev\/disk\d+(?:s\d+)*$/.test(x['dev-entry']));
  return { device: own.length === 1 ? own[0]['dev-entry'] : null, exact: own.length === 1 && volumes.length === 1 };
}

function assertMountedVolume(info, device, mount, readOnly = true) {
  if (info?.MountPoint !== mount || info?.DeviceNode !== device ||
      (readOnly && info.WritableVolume !== false))
    throw new Error('DMG mount device, mountpoint or read-only status could not be verified');
}

function assertUnchangedDmg(before, after) {
  if (JSON.stringify(before) !== JSON.stringify(after))
    throw new Error('DMG changed during release verification');
}

// Disk Arbitration can refuse a private mountpoint on an external volume.
// Let it allocate the mount under /Volumes and bind the returned device to
// the exact image before reading the bundle and again before detaching it.
function attachedImages() {
  const { images } = parsePlist(run('/usr/bin/hdiutil', ['info', '-plist']));
  if (!Array.isArray(images)) throw new Error('Cannot inspect existing disk images');
  return images;
}

function ownedMount(attachment, images, dmg, previous) {
  const points = attachment?.['system-entities']?.filter(x => typeof x?.['mount-point'] === 'string');
  const mount = points?.[0]?.['mount-point'];
  if (!mount || path.dirname(mount) !== '/Volumes' || path.resolve(mount) !== mount)
    throw new Error('Unexpected DMG mount location');
  const { device, exact } = identifyMount(attachment, mount);
  if (!exact) throw new Error('DMG did not attach exactly one expected volume');
  const matches = images.filter(image => image['image-path'] === dmg);
  if (matches.length !== 1 || previous.some(image => image['image-path'] === dmg ||
      image['system-entities']?.some(x => x['dev-entry'] === device || x['mount-point'] === mount)))
    throw new Error('Ambiguous or pre-existing DMG attachment');
  const owner = identifyMount(matches[0], mount);
  if (!owner.exact || owner.device !== device)
    throw new Error('Mount does not belong to the requested image');
  return { device, mount };
}

// build-on-kulang.sh archives a verified image, then replaces dist/<name>
// with a link. Resolve only the layout and receipt written by that build.
// verifyDmgIdentity itself continues to reject links.
function archivedInstaller(link, version, storage) {
  const stat = fs.lstatSync(link);
  const target = fs.readlinkSync(link);
  const build = path.basename(path.dirname(target));
  const expected = path.join(storage, 'releases', version, build, path.basename(link));
  if (!/^build\.[a-zA-Z0-9_-]+$/.test(build) || target !== expected ||
      fs.realpathSync(target) !== target || fs.realpathSync(link) !== target ||
      !fs.lstatSync(target).isFile() || fs.statSync(storage).dev !== fs.statSync(target).dev)
    throw new Error('Unexpected managed DMG archive path');
  const record = path.join(storage, 'build-runs', build, 'storage-receipt.json');
  if (fs.realpathSync(record) !== record || !fs.lstatSync(record).isFile())
    throw new Error('Expected physical DMG storage receipt');
  const identity = fileIdentity(record);
  const bytes = fs.readFileSync(record);
  const receipt = JSON.parse(bytes);
  if (identity.sha256 !== crypto.createHash('sha256').update(bytes).digest('hex') ||
      receipt.installer !== target || receipt.source_link !== link ||
      typeof receipt.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(receipt.sha256))
    throw new Error('Unexpected DMG storage receipt');
  return { target, sha256: receipt.sha256, identity, dev: stat.dev, ino: stat.ino, ctimeMs: stat.ctimeMs };
}

function verifyReleaseDmg(app, dmg, version, storage = '/Volumes/SanDisk/OpenBot') {
  const link = path.resolve(dmg);
  if (!fs.lstatSync(link).isSymbolicLink()) return verifyDmgIdentity(app, link);
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Invalid archive version');
  const before = archivedInstaller(link, version, storage);
  const result = verifyDmgIdentity(app, before.target);
  assertUnchangedDmg(before, archivedInstaller(link, version, storage));
  if (result.dmgSha256 !== before.sha256) throw new Error('DMG differs from storage receipt');
  return { ...result, archivedInstaller: before.target };
}

function verifyDmgIdentity(app, dmg) {
  dmg = path.resolve(dmg);
  const before = fileIdentity(dmg);
  // hdiutil caches the checksum in com.apple.diskimages.recentcksum,
  // changing ctime even on read-only attachment. Give it a private byte-for-
  // byte copy. Keep all original metadata checks, including ctime, intact.
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'botstudio-verify-')));
  const copy = path.join(dir, 'candidate.dmg');
  fs.copyFileSync(dmg, copy, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
  const staged = fileIdentity(copy);
  if (staged.sha256 !== before.sha256 || staged.size !== before.size)
    throw new Error('DMG verification copy differs from release artifact');
  const result = verifyMountedImage(app, copy);
  const final = fileIdentity(copy);
  // The original retains full identity checks. On the scratch copy verify
  // file, owner, permissions, modification time and bytes independent of xattrs.
  for (const field of ['dev', 'ino', 'uid', 'gid', 'mode', 'nlink', 'size', 'mtimeMs', 'sha256']) {
    if (staged[field] !== final[field]) throw new Error('DMG verification copy changed: ' + field);
  }
  assertUnchangedDmg(before, fileIdentity(dmg));
  fs.unlinkSync(copy);
  fs.rmdirSync(dir);
  return { ...result, dmgSha256: before.sha256 };
}

function verifyMountedImage(app, dmg) {
  run('/usr/bin/hdiutil', ['verify', dmg]);
  const previous = attachedImages();
  if (previous.some(image => image['image-path'] === dmg))
    throw new Error('Refusing to reuse an already mounted DMG');
  let attachment, failure, cleanupFailure, result;
  try {
    try {
      attachment = parsePlist(run('/usr/bin/hdiutil', ['attach', '-readonly', '-nobrowse',
        '-noautoopen', '-plist', dmg]));
    } catch (error) {
      // Only a positively identified partial attachment can be cleaned up.
      try { attachment = parsePlist(error.stdout); } catch (_) {}
      throw error;
    }
    const { device, mount } = ownedMount(attachment, attachedImages(), dmg, previous);
    assertMountedVolume(parsePlist(run('/usr/sbin/diskutil', ['info', '-plist', device])), device, mount);
    const names = fs.readdirSync(mount).filter(name => name.toLowerCase().endsWith('.app'));
    const expectedName = path.basename(app);
    if (names.length !== 1 || names[0] !== expectedName)
      throw new Error('DMG does not contain exactly the expected App: ' + expectedName);
    const embedded = path.join(mount, expectedName);
    const identity = assertSameAppTree(app, embedded);
    run('/usr/bin/codesign', ['--verify', '--deep', '--strict', embedded]);
    result = { ...identity, mountedReadOnly: true, embeddedSignatureVerified: true };
  } catch (error) { failure = error; }
  try {
    // Confirm ownership again before detaching; never force detach or delete
    // an unidentified mount. Retain uncertain directories for operator review.
    if (attachment) {
      const { device, mount } = ownedMount(attachment, attachedImages(), dmg, previous);
      assertMountedVolume(parsePlist(run('/usr/sbin/diskutil', ['info', '-plist', device])), device, mount, false);
      run('/usr/bin/hdiutil', ['detach', device], { timeout: 60000 });
      if (attachedImages().some(image => image['image-path'] === dmg))
        throw new Error('Could not confirm DMG detachment');
    }
  } catch (error) { cleanupFailure = error; }
  if (failure && cleanupFailure) {
    throw new AggregateError([failure, cleanupFailure], failure.message + '; cleanup: ' + cleanupFailure.message);
  }
  if (failure || cleanupFailure) throw failure || cleanupFailure;
  return result;
}

module.exports = { verifyReleaseDmg, appTreeIdentity, assertSameAppTree, verifyDmgIdentity, fileIdentity,
  identifyMount, ownedMount, assertMountedVolume, assertUnchangedDmg };
