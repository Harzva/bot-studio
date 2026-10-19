'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { fingerprint, hash } = require('./build-manifest');
const { checkUiBaseline } = require('./check-ui-baseline');
const root = path.resolve(__dirname, '..');

function verifyPackagedApp(asar, archive, build, pkg, lock) {
  const embedded = JSON.parse(asar.extractFile(archive, 'build-info.json').toString('utf8'));
  if (embedded.sourceSha256 !== build.sourceSha256 || embedded.productionSha256 !== build.productionSha256) {
    throw new Error('Packaged app does not match this source/dependency build');
  }
  if (JSON.stringify(embedded.uiBaseline) !== JSON.stringify(build.uiBaseline)) {
    throw new Error('Packaged UI baseline record does not match this build');
  }
  if (!build.productionDependencies || !build.productionFiles || !build.productionSha256) {
    throw new Error('Missing production dependency manifest; rebuild before releasing');
  }
  if (hash(JSON.stringify({ productionDependencies: build.productionDependencies, productionFiles: build.productionFiles })) !== build.productionSha256) {
    throw new Error('Production dependency manifest digest mismatch');
  }
  // electron-packager rewrites package.json and omits the installation lockfile.
  for (const [name, digest] of Object.entries(build.files)) {
    if (name === 'package.json' || name === 'package-lock.json') continue;
    if (hash(asar.extractFile(archive, name)) !== digest) throw new Error('Packaged source digest mismatch: ' + name);
  }
  const packedPkg = JSON.parse(asar.extractFile(archive, 'package.json').toString('utf8'));
  if (packedPkg.name !== pkg.name || packedPkg.version !== pkg.version || packedPkg.main !== pkg.main ||
      JSON.stringify(packedPkg.dependencies || {}) !== JSON.stringify(pkg.dependencies || {})) {
    throw new Error('Packaged package.json identity/dependency mismatch: ' + packedPkg.name + '@' + packedPkg.version);
  }
  for (const [name, locked] of Object.entries(lock.packages)) {
    if (!name || locked.dev) continue;
    const item = build.productionDependencies[name];
    if (!item && locked.optional) continue;
    if (!item || item.version !== locked.version || item.integrity !== (locked.integrity || '')) {
      throw new Error('Packaged production dependency does not match lockfile: ' + name);
    }
  }
  for (const name of ['@earendil-works/pi-agent-core', '@earendil-works/pi-ai']) {
    const base = 'node_modules/' + name;
    if (!build.productionFiles[base + '/package.json'] || !build.productionFiles[base + '/dist/index.js']) {
      throw new Error('Required Pi runtime missing from release: ' + name);
    }
  }
  for (const [name, digest] of Object.entries(build.productionFiles)) {
    if (hash(asar.extractFile(archive, name)) !== digest) throw new Error('Packaged dependency digest mismatch: ' + name);
  }
  const entries = asar.listPackage(archive).map((name) => name.replace(/^\//, ''));
  for (const name of entries) {
    // Upstream dependencies can contain tests; only first-party development/data
    // directories are forbidden. Every dependency package must be in the manifest.
    if (!name.startsWith('node_modules/') && /(?:^|\/)(?:test|work|outputs|\.git)(?:\/|$)/.test(name)) {
      throw new Error('Development-only files found in release app: ' + name);
    }
    if (/^(?:\.env(?:\.|$)|\.npmrc$|(?:secrets|config|bots|tasks|channels|agent-sessions)\.json$)/.test(name)) {
      throw new Error('Local credentials or user data found in release app: ' + name);
    }
    if (/(?:^|\/)node_modules\/(?:@[^/]+\/)?[^/]+\/package\.json$/.test(name)) {
      const base = name.slice(0, -'/package.json'.length);
      if (!build.productionDependencies[base]) throw new Error('Unexpected dependency found in release app: ' + base);
    }
  }
  return { dependencyCount: Object.keys(build.productionDependencies).length, productionSha256: build.productionSha256 };
}

async function main() {
  const pkg = require('../package.json');
  const uiBaseline = checkUiBaseline(root);
  // 版本号以 package.json 为准：写死会让每次升版都撞在同一句错误上
  if (!/^\d+\.\d+\.\d+$/.test(pkg.version) || pkg.productName !== 'OpenBot') {
    throw new Error('Release identity is not OpenBot with a semver version: ' + pkg.productName + '@' + pkg.version);
  }
  const build = JSON.parse(fs.readFileSync(path.join(root, 'build-info.json'), 'utf8'));
  if (JSON.stringify(build.uiBaseline) !== JSON.stringify(uiBaseline)) throw new Error('Build UI baseline differs from the current approved baseline');
  if (build.sourceSha256 !== fingerprint().sourceSha256) throw new Error('Source changed after build; rebuild before releasing');
  const app = fs.readFileSync(path.join(root, 'dist/.last-app-path'), 'utf8').trim();
  const asar = await import('@electron/asar');
  const archive = path.join(app, 'Contents/Resources/app.asar');
  const dependencies = verifyPackagedApp(asar, archive, build, pkg, require('../package-lock.json'));
  execFileSync('codesign', ['--verify', '--deep', '--strict', app], { stdio: 'pipe' });
  const dmg = path.join(root, 'dist', 'OpenBot-' + pkg.version + '-arm64.dmg');
  execFileSync('hdiutil', ['verify', dmg], { stdio: 'pipe' });
  console.log(JSON.stringify({ ok: true, version: pkg.version, app, dmg,
    sourceSha256: build.sourceSha256, uiBaseline, ...dependencies, dmgSha256: hash(fs.readFileSync(dmg)), signature: 'ad-hoc; not notarized' }, null, 2));
}
if (require.main === module) main().catch((e) => { console.error(e.message); process.exitCode = 1; });
module.exports = { verifyPackagedApp };
