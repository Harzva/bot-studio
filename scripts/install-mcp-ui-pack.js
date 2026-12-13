#!/usr/bin/env node
'use strict';

// Atomic CAS installer and instant symlink rollback tool for mcp-ui-pack.
// Writes to <packsRoot>/releases/<releaseDigest>/, fsyncs every file, verifies signature/digests,
// then atomically swaps <packsRoot>/current via renameSync (zero torn reads, <1ms rollback).
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
  defaultOfficialTrustKeys,
  defaultPacksRoot,
  verifyPackDirectory,
} = require('../src/mcp-ui-pack-resolver');

const HASH_RE = /^[a-f0-9]{64}$/;

function fsyncFile(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function atomicFlipCurrentSymlink(packsRoot, releaseDigest) {
  if (!HASH_RE.test(releaseDigest)) throw new Error(`Invalid releaseDigest: ${releaseDigest}`);
  const target = `releases/${releaseDigest}`;
  const tmpLink = path.join(packsRoot, `.current.${process.pid}.${crypto.randomBytes(6).toString('hex')}`);
  const currentLink = path.join(packsRoot, 'current');
  fs.symlinkSync(target, tmpLink);
  try {
    fs.renameSync(tmpLink, currentLink);
  } catch (err) {
    try { fs.unlinkSync(tmpLink); } catch (_) {}
    throw err;
  }
  return { currentLink, target };
}

function installMcpUiPack({
  fromDir,
  packsRoot = defaultPacksRoot(),
  trustKeys = defaultOfficialTrustKeys(),
} = {}) {
  const src = path.resolve(fromDir);
  const preVerified = verifyPackDirectory(src, { trustKeys });
  const digest = preVerified.releaseDigest;

  fs.mkdirSync(packsRoot, { recursive: true, mode: 0o700 });
  const releasesRoot = path.join(packsRoot, 'releases');
  fs.mkdirSync(releasesRoot, { recursive: true, mode: 0o700 });

  const finalDir = path.join(releasesRoot, digest);
  if (!fs.existsSync(finalDir)) {
    const stageDir = path.join(releasesRoot, `.stage.${digest.slice(0, 12)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}`);
    fs.mkdirSync(stageDir, { mode: 0o700 });
    try {
      const files = ['manifest.json', 'manifest.sig', ...Object.values(preVerified.cards).map(c => c.file)];
      for (const name of files) {
        const dest = path.join(stageDir, name);
        fs.copyFileSync(path.join(src, name), dest, fs.constants.COPYFILE_EXCL);
        fs.chmodSync(dest, 0o400);
        fsyncFile(dest);
      }
      verifyPackDirectory(stageDir, { expectedDigest: digest, trustKeys });
      fs.renameSync(stageDir, finalDir);
    } catch (err) {
      fs.rmSync(stageDir, { recursive: true, force: true });
      throw err;
    }
  } else {
    verifyPackDirectory(finalDir, { expectedDigest: digest, trustKeys });
  }

  let previousDigest = null;
  try {
    const prev = fs.readlinkSync(path.join(packsRoot, 'current'));
    const m = /^releases\/([a-f0-9]{64})$/.exec(prev);
    if (m) previousDigest = m[1];
  } catch (_) {}

  const flipped = atomicFlipCurrentSymlink(packsRoot, digest);
  return {
    ok: true,
    action: 'install',
    packsRoot,
    releaseDigest: digest,
    previousDigest,
    version: preVerified.version,
    currentTarget: flipped.target,
  };
}

function rollbackMcpUiPack({
  releaseDigest,
  packsRoot = defaultPacksRoot(),
  trustKeys = defaultOfficialTrustKeys(),
} = {}) {
  if (!HASH_RE.test(releaseDigest || '')) throw new Error(`Invalid rollback releaseDigest: ${releaseDigest}`);
  const targetDir = path.join(packsRoot, 'releases', releaseDigest);
  const verified = verifyPackDirectory(targetDir, { expectedDigest: releaseDigest, trustKeys });
  const flipped = atomicFlipCurrentSymlink(packsRoot, releaseDigest);
  return {
    ok: true,
    action: 'rollback',
    packsRoot,
    releaseDigest: verified.releaseDigest,
    version: verified.version,
    currentTarget: flipped.target,
  };
}

function inspectMcpUiPacks({ packsRoot = defaultPacksRoot(), trustKeys = defaultOfficialTrustKeys() } = {}) {
  const currentLink = path.join(packsRoot, 'current');
  let activeDigest = null;
  let activeValid = false;
  let activeVersion = null;
  let activeError = null;
  try {
    const link = fs.readlinkSync(currentLink);
    const m = /^releases\/([a-f0-9]{64})$/.exec(link);
    if (m) {
      activeDigest = m[1];
      try {
        const v = verifyPackDirectory(path.join(packsRoot, 'releases', activeDigest), { expectedDigest: activeDigest, trustKeys });
        activeValid = true;
        activeVersion = v.version;
      } catch (err) {
        activeError = err?.code || err?.message;
      }
    }
  } catch (_) {}

  const releasesDir = path.join(packsRoot, 'releases');
  const releases = [];
  if (fs.existsSync(releasesDir)) {
    for (const ent of fs.readdirSync(releasesDir, { withFileTypes: true })) {
      if (!ent.isDirectory() || !HASH_RE.test(ent.name)) continue;
      try {
        const v = verifyPackDirectory(path.join(releasesDir, ent.name), { expectedDigest: ent.name, trustKeys });
        releases.push({ releaseDigest: ent.name, version: v.version, builtAt: v.builtAt, valid: true, active: ent.name === activeDigest });
      } catch (err) {
        releases.push({ releaseDigest: ent.name, valid: false, error: err?.code || err?.message, active: ent.name === activeDigest });
      }
    }
  }
  return { packsRoot, activeDigest, activeVersion, activeValid, activeError, releases };
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--from') opts.fromDir = path.resolve(argv[++i]);
    else if (a === '--rollback') opts.rollbackDigest = argv[++i];
    else if (a === '--packs-root') opts.packsRoot = path.resolve(argv[++i]);
    else if (a === '--status' || a === '--list') opts.status = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

if (require.main === module) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      process.stdout.write('Usage: node scripts/install-mcp-ui-pack.js (--from <packDir> | --rollback <sha256> | --status) [--packs-root <dir>]\n');
      process.exit(0);
    }
    let result;
    if (opts.fromDir) result = installMcpUiPack({ fromDir: opts.fromDir, ...(opts.packsRoot ? { packsRoot: opts.packsRoot } : {}) });
    else if (opts.rollbackDigest) result = rollbackMcpUiPack({ releaseDigest: opts.rollbackDigest, ...(opts.packsRoot ? { packsRoot: opts.packsRoot } : {}) });
    else result = inspectMcpUiPacks({ ...(opts.packsRoot ? { packsRoot: opts.packsRoot } : {}) });
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } catch (err) {
    process.stderr.write(`install-mcp-ui-pack failed: ${err?.code ? err.code + ': ' : ''}${err?.message || err}\n`);
    process.exit(1);
  }
}

module.exports = { atomicFlipCurrentSymlink, installMcpUiPack, rollbackMcpUiPack, inspectMcpUiPacks };
