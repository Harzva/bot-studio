'use strict';

// Development-only local CA. No trust-store changes and no network access.
// Mechanism references WB dev-cert.mjs; its WIP implementation is not copied.
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { execFileSync } = require('node:child_process');
const { X509Certificate, createPrivateKey, randomBytes } = require('node:crypto');
const { createSecureContext } = require('node:tls');
const fail = message => { throw Object.assign(new Error(message), { code: 'PREVIEW_TLS_REFUSED' }); };
function ipv4(host) {
  if (typeof host !== 'string' || net.isIP(host) !== 4 || Number(host.split('.')[0]) === 0 || Number(host.split('.')[0]) >= 224)
    fail('Use one explicit unicast IPv4 address; wildcard, DNS and IPv6 are not accepted.');
  return host;
}
function privateDirectory(dir) {
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o777) !== 0o700 || (process.getuid && stat.uid !== process.getuid()))
    fail('TLS directory must be a real owner-only directory (0700).');
}
function outsideGit(dir) {
  for (let parent = dir; ; parent = path.dirname(parent)) {
    if (fs.existsSync(path.join(parent, '.git'))) fail('TLS material must be outside a Git workspace.');
    if (parent === path.dirname(parent)) break;
  }
}
function readPrivate(file) {
  let fd;
  try {
    privateDirectory(path.dirname(file));
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600 || stat.size > 32768 ||
        (process.getuid && stat.uid !== process.getuid())) fail('TLS material must be a private regular file (0600).');
    return fs.readFileSync(fd);
  } catch (_) { fail('Cannot safely read TLS material: ' + path.basename(file)); }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}
function loadPreviewTls({ certFile, keyFile, host } = {}) {
  ipv4(host);
  if (typeof certFile !== 'string' || typeof keyFile !== 'string') fail('Both certFile and keyFile are required.');
  const cert = readPrivate(path.resolve(certFile)), key = readPrivate(path.resolve(keyFile));
  try {
    const pem = cert.toString('utf8'), blocks = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g);
    if (blocks?.length !== 2 || pem.replace(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g, '').trim())
      fail('Certificate file must contain exactly the server certificate followed by its local CA.');
    const leaf = new X509Certificate(blocks[0]), ca = new X509Certificate(blocks[1]);
    const now = Date.now();
    if ([leaf, ca].some(value => !(Date.parse(value.validFrom) <= now && Date.parse(value.validTo) > now)))
      fail('TLS certificate or CA is expired or not yet valid.');
    if (!ca.ca || !ca.checkIssued(ca) || !ca.verify(ca.publicKey) || leaf.ca || !leaf.checkIssued(ca) || !leaf.verify(ca.publicKey))
      fail('TLS material is not a valid server certificate and self-signed local CA chain.');
    if (leaf.checkIP(host) !== host || leaf.subjectAltName !== 'IP Address:' + host || !leaf.keyUsage?.includes('1.3.6.1.5.5.7.3.1'))
      fail('Server certificate needs serverAuth and exactly the selected IPv4 SAN.');
    if (!leaf.checkPrivateKey(createPrivateKey(key))) fail('TLS certificate and private key do not match.');
    createSecureContext({ cert, key, minVersion: 'TLSv1.2' });
    return { tls: { cert, key }, metadata: { host, fingerprint256: leaf.fingerprint256,
      caFingerprint256: ca.fingerprint256, caSubject: ca.subject, subjectAltName: leaf.subjectAltName,
      validFrom: new Date(leaf.validFrom).toISOString(), validTo: new Date(leaf.validTo).toISOString(),
      caValidTo: new Date(ca.validTo).toISOString() } };
  } catch (error) {
    if (error.code === 'PREVIEW_TLS_REFUSED') throw error;
    fail('TLS certificate or key is invalid; inspect the private material without replacing it.');
  }
}
function ensurePreviewCertificate({ dir, host, days = 7 } = {}) {
  ipv4(host);
  if (typeof dir !== 'string' || !dir || !Number.isInteger(days) || days < 1 || days > 30)
    fail('Use --dir PRIVATE_DIR and a lifetime from 1 to 30 days.');
  dir = path.resolve(dir);
  // Keep development signing identities outside Git, including ignored folders.
  outsideGit(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  privateDirectory(dir);
  dir = fs.realpathSync(dir);
  outsideGit(dir);
  const names = ['ca-cert.pem', 'ca-key.pem', 'server-key.pem', 'server-chain.pem', 'preview.json'];
  const [caCertFile, caKeyFile, keyFile, certFile, markerFile] = names.map(name => path.join(dir, name));
  const present = fs.readdirSync(dir);
  const result = created => ({ created, dir, host, certFile, keyFile, caCertFile, ...loadPreviewTls({ certFile, keyFile, host }) });
  if (present.length) {
    if (present.length !== names.length || names.some(name => !present.includes(name))) fail('TLS directory contains unknown or incomplete material; nothing was overwritten.');
    let marker;
    try { marker = JSON.parse(readPrivate(markerFile)); } catch (_) { fail('TLS directory marker is invalid.'); }
    if (marker.kind !== 'openbot-preview-ca-v1' || marker.host !== host) fail('TLS directory belongs to another address or format; use a new directory.');
    const value = result(false), root = new X509Certificate(readPrivate(caCertFile));
    if (root.fingerprint256 !== value.metadata.caFingerprint256 || !root.checkPrivateKey(createPrivateKey(readPrivate(caKeyFile))))
      fail('Stored CA material differs from the server chain; nothing was overwritten.');
    return value;
  }
  const config = path.join(dir, 'extensions.cnf'), csr = path.join(dir, 'server.csr'), leaf = path.join(dir, 'server-cert.pem');
  const write = (file, bytes) => fs.writeFileSync(file, bytes, { mode: 0o600, flag: 'wx' });
  write(config, '[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ca\n[dn]\nCN=OpenBot Preview Local CA\n[ca]\nbasicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\n[server]\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:' + host + '\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid,issuer\n');
  const run = args => {
    try { execFileSync('openssl', args, { stdio: 'ignore', timeout: 30000 }); }
    catch (_) { fail('OpenSSL certificate generation failed; partial private material was retained for inspection.'); }
  };
  run(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-keyout', caKeyFile, '-out', caCertFile,
    '-days', '31', '-config', config]);
  run(['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-keyout', keyFile, '-out', csr, '-subj', '/CN=OpenBot LAN Preview']);
  run(['x509', '-req', '-in', csr, '-CA', caCertFile, '-CAkey', caKeyFile, '-set_serial', '0x' + randomBytes(16).toString('hex'),
    '-out', leaf, '-days', String(days), '-sha256', '-extfile', config, '-extensions', 'server']);
  for (const file of [caCertFile, caKeyFile, keyFile, csr, leaf]) fs.chmodSync(file, 0o600);
  write(certFile, Buffer.concat([fs.readFileSync(leaf), fs.readFileSync(caCertFile)]));
  write(markerFile, JSON.stringify({ kind: 'openbot-preview-ca-v1', host, days }) + '\n');
  for (const file of [config, csr, leaf]) fs.unlinkSync(file);
  return result(true);
}
function exportPreviewCa({ certFile, keyFile, host, exportFile } = {}) {
  if (typeof exportFile !== 'string' || !exportFile) fail('A public CA export filename is required.');
  const loaded = loadPreviewTls({ certFile, keyFile, host });
  const parent = path.dirname(path.resolve(exportFile));
  privateDirectory(parent);
  const targetDir = fs.realpathSync(parent);
  outsideGit(targetDir);
  if (targetDir === fs.realpathSync(path.dirname(path.resolve(certFile))))
    fail('Export the public CA to a separate private directory, preserving the signing identity directory.');
  const caInstallFile = path.join(targetDir, path.basename(path.resolve(exportFile)));
  const blocks = loaded.tls.cert.toString('utf8').match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g);
  const der = new X509Certificate(blocks[1]).raw;
  let caInstallCreated = true;
  try { fs.writeFileSync(caInstallFile, der, { flag: 'wx', mode: 0o600 }); }
  catch (error) {
    if (error.code !== 'EEXIST') fail('Cannot create the public CA export.');
    if (!readPrivate(caInstallFile).equals(der)) fail('Public CA export already contains different material; nothing was overwritten.');
    caInstallCreated = false;
  }
  return { caInstallFile, caInstallFormat: 'DER', caInstallCreated };
}
module.exports = { loadPreviewTls, ensurePreviewCertificate, exportPreviewCa };
