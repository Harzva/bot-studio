'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const root = path.resolve(__dirname, '..');
const hash = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
function fingerprint(base = root) {
  const files = {};
  const visit = (name) => {
    const p = path.join(base, name);
    if (fs.statSync(p).isDirectory()) {
      fs.readdirSync(p).sort().forEach((child) => visit(name + '/' + child));
    } else files[name] = hash(fs.readFileSync(p));
  };
  ['main.js', 'preload.js', 'package.json', 'package-lock.json', 'LICENSE', 'THIRD_PARTY_LICENSES.txt', 'src', 'renderer', 'node', 'cloud-resources'].forEach(visit);
  return { files, sourceSha256: hash(JSON.stringify(files)) };
}

// The lockfile defines package locations, including nested versions. Hash package
// contents separately so a developer's devDependencies never enter the release.
function productionFingerprint(base = root) {
  const lock = JSON.parse(fs.readFileSync(path.join(base, 'package-lock.json'), 'utf8'));
  const productionDependencies = {}, productionFiles = {};
  for (const [name, locked] of Object.entries(lock.packages).sort(([a], [b]) => a.localeCompare(b))) {
    if (!name || locked.dev) continue;
    const packageFile = path.join(base, name, 'package.json');
    if (!fs.existsSync(packageFile) && locked.optional) continue;
    if (!fs.existsSync(packageFile)) throw new Error('Missing production dependency: ' + name);
    const installed = JSON.parse(fs.readFileSync(packageFile, 'utf8'));
    if (installed.version !== locked.version) throw new Error('Production dependency version mismatch: ' + name);
    productionDependencies[name] = { version: locked.version, integrity: locked.integrity || '' };
    const visit = (file) => {
      const target = path.join(base, file);
      const stat = fs.lstatSync(target);
      if (stat.isSymbolicLink()) throw new Error('Unexpected dependency symlink: ' + file);
      if (stat.isDirectory()) {
        fs.readdirSync(target).sort().filter((child) => child !== 'node_modules').forEach((child) => visit(file + '/' + child));
      } else productionFiles[file] = hash(fs.readFileSync(target));
    };
    visit(name);
  }
  return { productionDependencies, productionFiles,
    productionSha256: hash(JSON.stringify({ productionDependencies, productionFiles })) };
}
if (require.main === module) {
  const pkg = require('../package.json');
  fs.writeFileSync(path.join(root, 'build-info.json'), JSON.stringify({
    product: pkg.productName, version: pkg.version, builtAt: new Date().toISOString(),
    platform: 'darwin', arch: 'arm64', signature: 'ad-hoc', ...fingerprint(), ...productionFingerprint()
  }, null, 2) + '\n');
}
module.exports = { fingerprint, productionFingerprint, hash };
