'use strict';

// Build preparation only. Never executes the downloaded driver or an installer.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const SOURCE = path.resolve(__dirname, '..');
const ROOTS = ['/Volumes/T7/OpenBot/build-runs', '/Volumes/SanDisk/OpenBot/build-runs'];

function physicalDirectory(dir) {
  if (!path.isAbsolute(dir) || path.resolve(dir) !== dir) throw new Error('Directory must be absolute and normalized');
  if (fs.realpathSync(dir) !== dir) throw new Error('Directory must not traverse symlinks');
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.uid !== process.getuid()) throw new Error('Directory must be owned by the current user');
}
function digest(file) {
  const st = fs.lstatSync(file);
  if (!st.isFile() || st.isSymbolicLink()) throw new Error('Expected a regular non-symlink file');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error('Expected a regular file');
    const hash = crypto.createHash('sha256');
    const buffer = Buffer.alloc(1024 * 1024);
    let count;
    while ((count = fs.readSync(fd, buffer, 0, buffer.length, null))) hash.update(buffer.subarray(0, count));
    return hash.digest('hex');
  } finally { fs.closeSync(fd); }
}
function verifySignature(file, pin) {
  const { spawnSync } = require('child_process');
  execFileSync('/usr/bin/codesign', ['--verify', '--strict', file], { stdio: 'pipe' });
  const r = spawnSync('/usr/bin/codesign', ['-d', '--verbose=4', file], { encoding: 'utf8' });
  if (r.error || r.status !== 0) throw new Error('Cannot inspect driver signature');
  const lines = (r.stdout + r.stderr).split(/\r?\n/);
  if (!lines.includes(`TeamIdentifier=${pin.teamId}`) ||
      !lines.includes(`Authority=Developer ID Application: Cua AI, Inc. (${pin.teamId})`)) throw new Error('Unexpected driver signer');
}
function prepare(scratch, options = {}) {
  const source = options.source || SOURCE;
  const pin = options.pin || JSON.parse(fs.readFileSync(path.join(source, 'vendor/cua-driver/PROVENANCE.json'), 'utf8'));
  const checkSignature = options.verifySignature || verifySignature;
  const roots = options.managedRoots || ROOTS;
  physicalDirectory(scratch);
  if (!roots.some(root => scratch.startsWith(root + path.sep))) throw new Error('Scratch must be inside a verified managed build run');
  const vendor = path.join(source, 'vendor/cua-driver');
  physicalDirectory(vendor);
  const target = path.join(vendor, 'cua-driver');
  const verify = file => {
    const mode = fs.lstatSync(file).mode;
    if (!(mode & 0o100) || (mode & 0o022)) throw new Error('Driver must be executable and not group/world writable');
    if (digest(file) !== pin.binarySha256) throw new Error('Driver SHA-256 mismatch');
    checkSignature(file, pin);
  };
  if (fs.existsSync(target) || (() => { try { fs.lstatSync(target); return true; } catch (e) { if (e.code !== 'ENOENT') throw e; return false; } })()) {
    verify(target);
    return { status: 'verified', target };
  }
  const run = fs.mkdtempSync(path.join(scratch, 'cua-runtime-'));
  const archive = path.join(run, pin.asset);
  const url = `${pin.repository}/releases/download/${pin.tag}/${pin.asset}`;
  const record = { url, archiveSha256: pin.archiveSha256, binarySha256: pin.binarySha256, status: 'started' };
  const writeRecord = () => fs.writeFileSync(path.join(run, 'preparation.json'), JSON.stringify(record, null, 2) + '\n');
  writeRecord();
  let candidate;
  try {
    const fd = fs.openSync(archive, 'wx', 0o600);
    try {
      if (options.fetch) options.fetch(url, fd);
      else execFileSync('/usr/bin/curl', ['--fail', '--location', '--proto', '=https', '--proto-redir', '=https', '--max-time', '180', url], { stdio: ['ignore', fd, 'pipe'] });
    } finally { fs.closeSync(fd); }
    record.actualArchiveSha256 = digest(archive);
    writeRecord();
    if (record.actualArchiveSha256 !== pin.archiveSha256) throw new Error('Archive SHA-256 mismatch');
    // A private directory beside the destination keeps final publication atomic on the same volume.
    candidate = fs.mkdtempSync(path.join(vendor, '.cua-runtime-'));
    const binary = path.join(candidate, 'cua-driver');
    const out = fs.openSync(binary, 'wx', 0o600);
    try {
      if (options.extract) options.extract(archive, out);
      else execFileSync('/usr/bin/tar', ['-xOf', archive, 'cua-driver'], { stdio: ['ignore', out, 'pipe'] });
    } finally { fs.closeSync(out); }
    fs.chmodSync(binary, 0o755);
    verify(binary);
    // link publishes without ever replacing an existing (possibly tampered) target.
    fs.linkSync(binary, target);
    fs.rmSync(candidate, { recursive: true });
    record.status = 'installed';
    writeRecord();
    return { status: 'installed', target, evidence: run };
  } catch (error) {
    record.status = 'failed'; record.error = error.message;
    if (candidate) record.candidate = candidate;
    writeRecord();
    throw error;
  }
}
if (require.main === module) {
  try {
    if (process.argv.length !== 3) throw new Error('Usage: node scripts/prepare-cua-runtime.js MANAGED_SCRATCH_DIR');
    console.log(JSON.stringify(prepare(process.argv[2])));
  } catch (error) { console.error(`cua runtime preparation failed: ${error.message}`); process.exitCode = 1; }
}
module.exports = { prepare, digest, verifySignature };
