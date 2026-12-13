'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { ensureMobileCertificate } = require('../src/mobile-web-certificates');
const { loadPreviewTls } = require('../src/preview-tls');
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'obmc-'));
  fs.chmodSync(home, 0o700); t.after(() => fs.rmSync(home, { recursive: true, force: true })); return home;
}
function tree(dir) {
  return fs.readdirSync(dir).sort().flatMap(name => {
    const file = path.join(dir, name), stat = fs.lstatSync(file);
    return stat.isDirectory() ? tree(file).map(([child, ...rest]) => [name + '/' + child, ...rest]) : [[name, stat.mode & 0o777, stat.isSymbolicLink() ? 'link' : hash(fs.readFileSync(file))]];
  });
}
test('real local CA validates two explicit IPs, preserves the original leaf and exports only public DER', t => {
  const home = fixture(t), first = ensureMobileCertificate({ home, host: '192.168.4.10' });
  const firstChain = hash(fs.readFileSync(first.certFile)), firstKey = hash(fs.readFileSync(first.keyFile));
  const ca = new crypto.X509Certificate(first.publicCertificate);
  assert.equal(ca.ca, true); assert(ca.verify(ca.publicKey)); assert.equal(ca.fingerprint256, first.metadata.caFingerprint256);
  assert(!first.publicCertificate.toString().includes('PRIVATE KEY'));
  assert.equal(fs.statSync(first.certFile).mode & 0o777, 0o600); assert.equal(fs.statSync(first.keyFile).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(first.certFile)).mode & 0o777, 0o700);
  const second = ensureMobileCertificate({ home, host: '192.168.4.11' });
  assert.equal(second.metadata.caFingerprint256, first.metadata.caFingerprint256);
  assert.deepEqual(second.publicCertificate, first.publicCertificate);
  assert.equal(hash(fs.readFileSync(first.certFile)), firstChain); assert.equal(hash(fs.readFileSync(first.keyFile)), firstKey);
  assert.equal(loadPreviewTls({ ...first, host: '192.168.4.10' }).metadata.subjectAltName, 'IP Address:192.168.4.10');
  assert.equal(loadPreviewTls({ ...second, host: '192.168.4.11' }).metadata.subjectAltName, 'IP Address:192.168.4.11');
  const before = tree(home); ensureMobileCertificate({ home, host: '192.168.4.10' }); assert.deepEqual(tree(home), before);
});
test('unsafe addresses are refused before creating a certificate identity', t => {
  const home = fixture(t);
  for (const host of ['127.0.0.1', 'localhost', '0.0.0.0', '::1', '224.0.0.1', '192.168.4.10;touch nope'])
    assert.throws(() => ensureMobileCertificate({ home, host }), { code: 'MOBILE_CERTIFICATE_UNAVAILABLE' });
  assert.deepEqual(fs.readdirSync(home), []);
});
test('corrupt, broad-permission or linked material fails closed without overwriting original files', t => {
  const home = fixture(t), first = ensureMobileCertificate({ home, host: '192.168.4.10' });
  fs.appendFileSync(first.certFile, 'CORRUPTION');
  let before = tree(home);
  assert.throws(() => ensureMobileCertificate({ home, host: '192.168.4.10' })); assert.deepEqual(tree(home), before);
  const authority = path.join(home, 'mobile-web/certificates/authority/key.pem'); fs.chmodSync(authority, 0o644); before = tree(home);
  assert.throws(() => ensureMobileCertificate({ home, host: '192.168.4.11' })); assert.deepEqual(tree(home), before);
  fs.chmodSync(authority, 0o600);
  const backup = authority + '.original'; fs.renameSync(authority, backup); fs.symlinkSync(backup, authority); before = tree(home);
  assert.throws(() => ensureMobileCertificate({ home, host: '192.168.4.11' })); assert.deepEqual(tree(home), before);
});
test('missing CA with an existing leaf never silently creates a replacement trust identity', t => {
  const home = fixture(t), first = ensureMobileCertificate({ home, host: '192.168.4.10' });
  const root = path.join(home, 'mobile-web/certificates/authority');
  fs.renameSync(root, path.join(home, 'saved-authority'));
  const before = tree(home);
  assert.throws(() => ensureMobileCertificate({ home, host: '192.168.4.10' }), { code: 'MOBILE_CERTIFICATE_UNAVAILABLE' });
  assert.equal(fs.existsSync(root), false); assert.deepEqual(tree(home), before);
  assert.equal(loadPreviewTls({ ...first, host: '192.168.4.10' }).metadata.caFingerprint256, first.metadata.caFingerprint256);
});
