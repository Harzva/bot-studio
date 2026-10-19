'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { X509Certificate } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { ensurePreviewCertificate, loadPreviewTls } = require('../src/preview-tls');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-preview-tls-'));
const fixture = ensurePreviewCertificate({ dir: path.join(root, 'first'), host: '127.0.0.1' });
const other = ensurePreviewCertificate({ dir: path.join(root, 'second'), host: '127.0.0.2' });
after(() => fs.rmSync(root, { recursive: true, force: true }));
const options = { certFile: fixture.certFile, keyFile: fixture.keyFile, host: fixture.host };
const refused = operation => assert.throws(operation, error => error.code === 'PREVIEW_TLS_REFUSED');
function get(url, ca) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { ...(ca ? { ca } : {}), agent: false }, res => {
      let text = ''; res.setEncoding('utf8'); res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', reject); req.setTimeout(3000, () => req.destroy(Error('TLS request timed out')));
  });
}
test('explicit CA enables real verified HTTPS; default trust and a different CA both reject', async t => {
  const loaded = loadPreviewTls(options), server = https.createServer(loaded.tls, (_req, res) => res.end('OpenBot TLS verified'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = 'https://127.0.0.1:' + server.address().port;
  assert.deepEqual(await get(url, fs.readFileSync(fixture.caCertFile)), { status: 200, text: 'OpenBot TLS verified' });
  await assert.rejects(get(url), error => /CERT|SELF_SIGNED|ISSUER/.test(error.code));
  await assert.rejects(get(url, fs.readFileSync(other.caCertFile)), error => /CERT|SELF_SIGNED|ISSUER/.test(error.code));
  assert.equal(loaded.metadata.subjectAltName, 'IP Address:127.0.0.1');
  assert.match(loaded.metadata.caSubject, /OpenBot Preview Local CA/);
});
test('reuse preserves signing identity and does not overwrite files or silently change address', () => {
  const names = fs.readdirSync(fixture.dir), before = names.map(name => fs.statSync(path.join(fixture.dir, name)).mtimeMs);
  const reused = ensurePreviewCertificate({ dir: fixture.dir, host: fixture.host });
  assert.equal(reused.created, false);
  assert.equal(reused.metadata.caFingerprint256, fixture.metadata.caFingerprint256);
  assert.deepEqual(names.map(name => fs.statSync(path.join(fixture.dir, name)).mtimeMs), before);
  refused(() => ensurePreviewCertificate({ dir: fixture.dir, host: '127.0.0.2' }));
  const incomplete = path.join(root, 'incomplete'); fs.mkdirSync(incomplete, { mode: 0o700 });
  fs.writeFileSync(path.join(incomplete, 'unrecognized.pem'), 'do not overwrite', { mode: 0o600 });
  refused(() => ensurePreviewCertificate({ dir: incomplete, host: fixture.host }));
  assert.equal(fs.readFileSync(path.join(incomplete, 'unrecognized.pem'), 'utf8'), 'do not overwrite');
});
test('invalid, wildcard and hostname targets are refused; SAN and key must match exactly', () => {
  for (const host of ['0.0.0.0', '0.1.2.3', '224.1.2.3', '255.255.255.255', 'localhost', '::1', '127.0.0.01', '127.0.0.1\n'])
    refused(() => loadPreviewTls({ ...options, host }));
  refused(() => loadPreviewTls({ ...options, host: '127.0.0.2' }));
  refused(() => loadPreviewTls({ ...options, keyFile: other.keyFile }));
  const malformed = path.join(root, 'malformed.pem'); fs.writeFileSync(malformed, 'invalid', { mode: 0o600 });
  refused(() => loadPreviewTls({ ...options, certFile: malformed }));
});
test('private regular owner files are required; links and broad permissions are refused', () => {
  fs.chmodSync(fixture.certFile, 0o644);
  try { refused(() => loadPreviewTls(options)); } finally { fs.chmodSync(fixture.certFile, 0o600); }
  const symlink = path.join(root, 'symlink.pem'); fs.symlinkSync(fixture.keyFile, symlink);
  refused(() => loadPreviewTls({ ...options, keyFile: symlink }));
  const hardlink = path.join(root, 'hardlink.pem'); fs.linkSync(fixture.keyFile, hardlink);
  try { refused(() => loadPreviewTls(options)); } finally { fs.unlinkSync(hardlink); }
  fs.chmodSync(fixture.dir, 0o755);
  try { refused(() => loadPreviewTls(options)); } finally { fs.chmodSync(fixture.dir, 0o700); }
});
test('reversed, unrelated, incomplete or client-only chains cannot act as the server identity', () => {
  const chain = fs.readFileSync(fixture.certFile, 'utf8').match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g);
  const invalid = path.join(root, 'invalid-chain.pem');
  for (const bytes of [chain[0], chain.slice().reverse().join('\n'), chain[0] + '\n' + fs.readFileSync(other.caCertFile, 'utf8'), chain[1] + '\n' + chain[1]]) {
    fs.writeFileSync(invalid, bytes, { mode: 0o600 }); refused(() => loadPreviewTls({ ...options, certFile: invalid }));
  }
  const csr = path.join(root, 'client.csr'), leaf = path.join(root, 'client.pem'), config = path.join(root, 'client.cnf');
  fs.writeFileSync(config, 'basicConstraints=critical,CA:FALSE\nextendedKeyUsage=clientAuth\nsubjectAltName=IP:127.0.0.1\n', { mode: 0o600 });
  execFileSync('openssl', ['req', '-new', '-key', fixture.keyFile, '-out', csr, '-subj', '/CN=wrong-purpose'], { stdio: 'ignore' });
  execFileSync('openssl', ['x509', '-req', '-in', csr, '-CA', fixture.caCertFile, '-CAkey', path.join(fixture.dir, 'ca-key.pem'), '-set_serial', '123', '-out', leaf, '-days', '1', '-extfile', config], { stdio: 'ignore' });
  fs.writeFileSync(invalid, fs.readFileSync(leaf, 'utf8') + fs.readFileSync(fixture.caCertFile, 'utf8'), { mode: 0o600 });
  refused(() => loadPreviewTls({ ...options, certFile: invalid }));
});
test('expired and future-valid certificate material is refused without automatic regeneration', () => {
  const now = Date.now;
  try {
    Date.now = () => Date.parse(fixture.metadata.validTo) + 1; refused(() => loadPreviewTls(options));
    Date.now = () => Date.parse(fixture.metadata.validFrom) - 1; refused(() => ensurePreviewCertificate({ dir: fixture.dir, host: fixture.host }));
  } finally { Date.now = now; }
  assert.equal(loadPreviewTls(options).metadata.fingerprint256, fixture.metadata.fingerprint256);
});
test('CLI receipt contains only public trust instructions and rejects Git directories', () => {
  const text = execFileSync(process.execPath, ['scripts/android-preview-cert.mjs', '--dir', fixture.dir, '--host', fixture.host], { encoding: 'utf8', cwd: path.resolve(__dirname, '..') });
  const value = JSON.parse(text);
  assert.equal(value.trustInstalled, false); assert.equal(value.created, false);
  assert.equal(value.caCertFile, fixture.caCertFile); assert.equal(value.tls, undefined);
  assert(!text.includes('PRIVATE KEY')); assert(!text.includes(fs.readFileSync(fixture.keyFile, 'utf8')));
  const fakeRepo = path.join(root, 'repo'); fs.mkdirSync(fakeRepo, { mode: 0o700 }); fs.writeFileSync(path.join(fakeRepo, '.git'), 'worktree marker');
  refused(() => ensurePreviewCertificate({ dir: path.join(fakeRepo, 'tls'), host: fixture.host }));
  const alias = path.join(root, 'repo-alias'); fs.symlinkSync(fakeRepo, alias);
  refused(() => ensurePreviewCertificate({ dir: path.join(alias, 'tls'), host: fixture.host }));
  for (const days of [0, 31, NaN, 1.5]) refused(() => ensurePreviewCertificate({ dir: path.join(root, 'invalid-days'), host: fixture.host, days }));
});
test('CLI exports the validated CA as DER, reuses identical bytes and never overwrites unknown targets', () => {
  const exported = path.join(root, 'OpenBot-CA.cer');
  const args = ['scripts/android-preview-cert.mjs', '--dir', fixture.dir, '--host', fixture.host, '--export-ca', exported];
  const run = () => execFileSync(process.execPath, args, { encoding: 'utf8', cwd: path.resolve(__dirname, '..'), stdio: ['ignore', 'pipe', 'pipe'] });
  const first = JSON.parse(run()), der = fs.readFileSync(exported);
  assert.equal(first.caInstallFile, fs.realpathSync(exported)); assert.equal(first.caInstallFormat, 'DER'); assert.equal(first.caInstallCreated, true);
  assert.equal(new X509Certificate(der).fingerprint256, fixture.metadata.caFingerprint256);
  assert(!der.toString().includes('PRIVATE KEY')); assert.equal(fs.statSync(exported).mode & 0o777, 0o600);
  const before = fs.statSync(exported).mtimeMs;
  assert.equal(JSON.parse(run()).caInstallCreated, false); assert.equal(fs.statSync(exported).mtimeMs, before);
  fs.writeFileSync(exported, 'unknown material');
  assert.throws(run); assert.equal(fs.readFileSync(exported, 'utf8'), 'unknown material');
  fs.unlinkSync(exported); fs.symlinkSync(fixture.caCertFile, exported);
  assert.throws(run); assert(fs.lstatSync(exported).isSymbolicLink());
  fs.unlinkSync(exported); fs.mkdirSync(exported, { mode: 0o700 });
  assert.throws(run); assert(fs.lstatSync(exported).isDirectory());
});
