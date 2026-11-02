'use strict';

const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { loadPreviewTls } = require('./preview-tls');

const fail = () => { throw Object.assign(new Error('本机连接证书不可用，请检查证书目录。'), { code: 'MOBILE_CERTIFICATE_UNAVAILABLE' }); };
function directory(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid())) fail();
  return dir;
}
function read(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 32768 || (stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid())) fail();
    return fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
}
function write(file, bytes) { fs.writeFileSync(file, bytes, { mode: 0o600, flag: 'wx' }); }
function openssl(args) {
  execFileSync(process.platform === 'darwin' ? '/usr/bin/openssl' : 'openssl', args,
    { timeout: 15000, stdio: 'ignore' });
}

// Reuse the shipped TLS chain/SAN/key validator. This owns only a local CA,
// never installs trust, opens the firewall, or sends private keys to a phone.
// Keep the CA stable when DHCP changes the address; renew only the leaf.
function ensureMobileCertificate({ home, host }) {
  if (!path.isAbsolute(home || '') || net.isIP(host) !== 4 || host.startsWith('127.') || host.startsWith('0.') || Number(host.split('.')[0]) >= 224) fail();
  const base = directory(path.join(home, 'mobile-web', 'certificates'));
  const root = path.join(base, 'authority');
  if (!fs.existsSync(root)) {
    if (fs.readdirSync(base).length) fail();
    const tmp = fs.mkdtempSync(path.join(base, '.authority-')); fs.chmodSync(tmp, 0o700);
    try {
      const conf = path.join(tmp, 'root.cnf');
      write(conf, '[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ca\n[dn]\nCN=OpenBot Personal Device CA\n[ca]\nbasicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\n');
      openssl(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-keyout', path.join(tmp, 'key.pem'), '-out', path.join(tmp, 'cert.pem'), '-days', '3650', '-config', conf]);
      for (const name of ['key.pem', 'cert.pem']) fs.chmodSync(path.join(tmp, name), 0o600);
      fs.unlinkSync(conf); fs.renameSync(tmp, root);
    } catch (error) { fs.rmSync(tmp, { recursive: true, force: true }); throw error; }
  }
  directory(root);
  const caBytes = read(path.join(root, 'cert.pem')), ca = new crypto.X509Certificate(caBytes);
  if (!ca.ca || !ca.verify(ca.publicKey) || !ca.checkPrivateKey(crypto.createPrivateKey(read(path.join(root, 'key.pem')))) || Date.parse(ca.validTo) <= Date.now() + 86400000) fail();
  const leafDir = path.join(base, host);
  const material = dir => ({ certFile: path.join(dir, 'server-chain.pem'), keyFile: path.join(dir, 'server-key.pem'), host });
  if (fs.existsSync(leafDir)) {
    directory(leafDir);
    // Corruption and a changed authority fail closed. Only a known, expired or
    // soon-expiring leaf issued by this CA is eligible for automatic renewal.
    const pem = read(material(leafDir).certFile).toString('utf8');
    const blocks = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g);
    if (blocks?.length !== 2 || pem.replace(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g, '').trim()) fail();
    const leaf = new crypto.X509Certificate(blocks[0]);
    if (new crypto.X509Certificate(blocks[1]).fingerprint256 !== ca.fingerprint256 || leaf.ca || !leaf.checkIssued(ca) || !leaf.verify(ca.publicKey) || leaf.checkIP(host) !== host ||
      leaf.subjectAltName !== 'IP Address:' + host || !leaf.keyUsage?.includes('1.3.6.1.5.5.7.3.1') || !leaf.checkPrivateKey(crypto.createPrivateKey(read(material(leafDir).keyFile)))) fail();
    if (Date.parse(leaf.validTo) > Date.now() + 7 * 86400000) {
      const loaded = loadPreviewTls(material(leafDir));
      return { ...material(leafDir), metadata: loaded.metadata, publicCertificate: ca.raw };
    }
  }
  const tmp = fs.mkdtempSync(path.join(base, '.leaf-')); fs.chmodSync(tmp, 0o700);
  try {
    const config = path.join(tmp, 'extensions.cnf'), csr = path.join(tmp, 'request.csr'), cert = path.join(tmp, 'leaf.pem');
    write(config, '[server]\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:' + host + '\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid,issuer\n');
    openssl(['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-keyout', material(tmp).keyFile, '-out', csr, '-subj', '/CN=OpenBot Local Connection']);
    openssl(['x509', '-req', '-in', csr, '-CA', path.join(root, 'cert.pem'), '-CAkey', path.join(root, 'key.pem'), '-set_serial', '0x' + crypto.randomBytes(16).toString('hex'), '-out', cert, '-days', '365', '-sha256', '-extfile', config, '-extensions', 'server']);
    fs.chmodSync(material(tmp).keyFile, 0o600);
    write(material(tmp).certFile, Buffer.concat([fs.readFileSync(cert), caBytes]));
    loadPreviewTls(material(tmp));
    for (const file of [config, csr, cert]) fs.unlinkSync(file);
    if (fs.existsSync(leafDir)) fs.renameSync(leafDir, path.join(base, '.previous-' + host + '-' + crypto.randomUUID()));
    fs.renameSync(tmp, leafDir);
    const loaded = loadPreviewTls(material(leafDir));
    return { ...material(leafDir), metadata: loaded.metadata, publicCertificate: ca.raw };
  } catch (error) { fs.rmSync(tmp, { recursive: true, force: true }); throw error; }
}

module.exports = { ensureMobileCertificate };
