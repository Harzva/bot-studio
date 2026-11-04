'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { prepare } = require('../scripts/prepare-cua-runtime');
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
function fixture(t) {
  assert(process.env.TMPDIR && path.isAbsolute(process.env.TMPDIR), 'Set TMPDIR to the verified external run tmp');
  const root = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR), 'cua-distribution-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'source');
  const scratch = path.join(root, 'runs', 'run');
  fs.mkdirSync(path.join(source, 'vendor/cua-driver'), { recursive: true });
  fs.mkdirSync(scratch, { recursive: true });
  const binary = Buffer.from('fixture binary');
  const archive = Buffer.from('fixture archive');
  const target = path.join(source, 'vendor/cua-driver/cua-driver');
  const calls = [];
  const options = {
    source, managedRoots: [path.join(root, 'runs')],
    pin: { repository: 'https://github.com/trycua/cua', tag: 'fixed', asset: 'fixed.tar.gz', archiveSha256: sha(archive), binarySha256: sha(binary), teamId: 'YCK386LBJ7' },
    fetch(url, fd) { calls.push('fetch'); fs.writeSync(fd, archive); },
    extract(file, fd) { calls.push('extract'); fs.writeSync(fd, binary); },
    verifySignature() { calls.push('signature'); }
  };
  return { root, scratch, target, options, calls, binary };
}
test('verified existing binary is checked without fetching', t => {
  const f = fixture(t); fs.writeFileSync(f.target, f.binary, {mode:0o755});
  assert.equal(prepare(f.scratch, f.options).status, 'verified');
  assert.deepEqual(f.calls, ['signature']);
});
test('missing binary is fetched, hash-gated, signature-checked and atomically published', t => {
  const f = fixture(t); const result = prepare(f.scratch, f.options);
  assert.equal(result.status, 'installed');
  assert.deepEqual(fs.readFileSync(f.target), f.binary);
  assert.deepEqual(f.calls, ['fetch', 'extract', 'signature']);
  assert.equal(fs.statSync(f.target).mode & 0o777, 0o755);
  assert.equal(JSON.parse(fs.readFileSync(path.join(result.evidence, 'preparation.json'))).status, 'installed');
});
test('tampered existing binary is preserved and never downloads', t => {
  const f = fixture(t); fs.writeFileSync(f.target, 'tampered', {mode:0o755});
  assert.throws(() => prepare(f.scratch, f.options), /SHA-256/);
  assert.equal(fs.readFileSync(f.target, 'utf8'), 'tampered'); assert.deepEqual(f.calls, []);
});
test('symlink target rejected even when its bytes match', t => {
  const f = fixture(t); const elsewhere = path.join(f.root, 'binary'); fs.writeFileSync(elsewhere, f.binary); fs.symlinkSync(elsewhere, f.target);
  assert.throws(() => prepare(f.scratch, f.options)); assert.deepEqual(f.calls, []);
});
test('archive mismatch stops before extraction and retains evidence', t => {
  const f = fixture(t); f.options.pin.archiveSha256 = '0'.repeat(64);
  assert.throws(() => prepare(f.scratch, f.options), /Archive SHA-256/);
  assert.deepEqual(f.calls, ['fetch']); assert(!fs.existsSync(f.target));
  const run = path.join(f.scratch, fs.readdirSync(f.scratch)[0]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(run, 'preparation.json'))).status, 'failed');
  assert(fs.existsSync(path.join(run, 'fixed.tar.gz')));
});
test('binary hash and signature failures never publish', t => {
  for (const mode of ['hash', 'signature']) {
    const f = fixture(t);
    if (mode === 'hash') f.options.pin.binarySha256 = '0'.repeat(64);
    else f.options.verifySignature = () => { throw new Error('bad signer'); };
    assert.throws(() => prepare(f.scratch, f.options)); assert(!fs.existsSync(f.target));
  }
});
test('scratch must be physical, absolute and below managed root', t => {
  const f = fixture(t);
  assert.throws(() => prepare('.', f.options), /absolute/);
  assert.throws(() => prepare(f.root, f.options), /managed/);
  const link = path.join(f.root, 'runs', 'alias'); fs.symlinkSync(f.scratch, link);
  assert.throws(() => prepare(link, f.options), /symlinks/); assert.deepEqual(f.calls, []);
});
test('concurrent target appearance is preserved', t => {
  const f = fixture(t);
  f.options.verifySignature = () => fs.writeFileSync(f.target, 'concurrent writer');
  assert.throws(() => prepare(f.scratch, f.options), /EEXIST/);
  assert.equal(fs.readFileSync(f.target, 'utf8'), 'concurrent writer');
});

test('nonexecutable or writable runtime is rejected before download',t=>{
 for(const mode of [0o644,0o777]) { const f=fixture(t);fs.writeFileSync(f.target,f.binary,{mode});fs.chmodSync(f.target,mode);assert.throws(()=>prepare(f.scratch,f.options),/executable/);assert.deepEqual(f.calls,[]); }
});
