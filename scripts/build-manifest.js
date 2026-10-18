'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const root = path.resolve(__dirname, '..');
const hash = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
function fingerprint() {
  const files = {};
  const visit = (name) => {
    const p = path.join(root, name);
    if (fs.statSync(p).isDirectory()) {
      fs.readdirSync(p).sort().forEach((child) => visit(name + '/' + child));
    } else files[name] = hash(fs.readFileSync(p));
  };
  ['main.js', 'preload.js', 'package.json', 'package-lock.json', 'LICENSE', 'src', 'renderer'].forEach(visit);
  return { files, sourceSha256: hash(JSON.stringify(files)) };
}
if (require.main === module) {
  const pkg = require('../package.json');
  fs.writeFileSync(path.join(root, 'build-info.json'), JSON.stringify({
    product: pkg.productName, version: pkg.version, builtAt: new Date().toISOString(),
    platform: 'darwin', arch: 'arm64', signature: 'ad-hoc', ...fingerprint()
  }, null, 2) + '\n');
}
module.exports = { fingerprint, hash };
