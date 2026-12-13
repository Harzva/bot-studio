'use strict';
const fs = require('fs');
const path = require('path');
const { fingerprint, hash } = require('../src/build-fingerprint');
const { checkUiBaseline } = require('./check-ui-baseline');
const root = path.resolve(__dirname, '..');
// @electron/packager excludes package-manager lockfiles at every depth.
// They are installation metadata; retain package.json and all runtime bytes.
const PACKAGER_LOCKFILES = new Set(['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml']);

// The lockfile defines package locations, including nested versions. Hash package
// contents separately so a developer's devDependencies never enter the release.
function productionFingerprint(base = root, { requireOfficeRuntime = false, requireDesktopSlimming = false } = {}) {
  const lock = JSON.parse(fs.readFileSync(path.join(base, 'package-lock.json'), 'utf8'));
  const officePackaging = require('../src/office-runtime-packaging');
  const policy = require('../src/desktop-package-policy');
  const officeRuntime = officePackaging.readReceipt(base, lock, requireOfficeRuntime);
  const slimmingPath = path.join(base, policy.SLIMMING_RECEIPT);
  if (!fs.existsSync(slimmingPath) && requireDesktopSlimming) {
    throw new Error('Missing desktop slimming receipt; rebuild before releasing');
  }
  const desktopSlimming = fs.existsSync(slimmingPath)
    ? policy.validateSlimmingReceipt(JSON.parse(fs.readFileSync(slimmingPath, 'utf8')), lock)
    : undefined;
  const omittedSlimming = new Set(Object.keys(desktopSlimming?.omittedPackages || {}));
  const productionDependencies = {}, productionFiles = {};
  for (const [name, locked] of Object.entries(lock.packages).sort(([a], [b]) => a.localeCompare(b))) {
    if (!name || locked.dev) continue;
    if (omittedSlimming.has(name)) {
      if (fs.existsSync(path.join(base, name))) throw new Error('Omitted slimmed dependency still exists on disk: ' + name);
      continue;
    }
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
        fs.readdirSync(target).sort().filter((child) => child !== 'node_modules' && !PACKAGER_LOCKFILES.has(child)).forEach((child) => visit(file + '/' + child));
      } else productionFiles[file] = hash(fs.readFileSync(target));
    };
    visit(name);
  }
  const receipt = path.join(base, policy.RECEIPT);
  const desktopPruning = fs.existsSync(receipt) ? policy.validateReceipt(JSON.parse(fs.readFileSync(receipt)), lock) : undefined;
  if (desktopPruning) policy.verifyPrunedDistribution(desktopPruning, lock, productionFiles, [], base);
  if (desktopSlimming) policy.verifySlimmedDistribution(desktopSlimming, lock, productionFiles, [], base);
  if (officeRuntime) officePackaging.verifyProduction(officeRuntime, lock, productionDependencies, productionFiles, base);
  return { productionDependencies, productionFiles, ...(desktopPruning ? { desktopPruning } : {}), ...(desktopSlimming ? { desktopSlimming } : {}), ...(officeRuntime ? { officeRuntime } : {}),
    productionSha256: hash(JSON.stringify({ productionDependencies, productionFiles })) };
}
// build-info.json is embedded before codesign runs. It records the intended
// identity, never attestation. release-check verifies the finished App and DMG.
function macSigningPlan(config) {
  if (!config) return { mode: 'ad-hoc' };
  if (!/^[0-9a-f]{64}$/i.test(config.certificateSha256 || '')) {
    throw new Error('Invalid signing certificate fingerprint');
  }
  return { mode: 'local-leaf-certificate', certificateSha256: config.certificateSha256.toLowerCase() };
}

if (require.main === module) {
  const pkg = require('../package.json');
  const signingPlan = macSigningPlan(require('./sign-mac-preserving-cua').loadLocalSigningConfig());
  fs.writeFileSync(path.join(root, 'build-info.json'), JSON.stringify({
    product: pkg.productName, version: pkg.version, builtAt: new Date().toISOString(),
    nativeHelpers: {
      'native/browser-ocr': hash(fs.readFileSync(path.join(root, 'native/browser-ocr'))),
      ...(fs.existsSync(path.join(root, 'native/app-audio-bridge'))
        ? { 'native/app-audio-bridge': hash(fs.readFileSync(path.join(root, 'native/app-audio-bridge'))) }
        : {}),
      ...(fs.existsSync(path.join(root, 'native/app-rpa-helper'))
        ? { 'native/app-rpa-helper': hash(fs.readFileSync(path.join(root, 'native/app-rpa-helper'))) }
        : {})
    },
    platform: 'darwin', arch: 'arm64', signature: signingPlan.mode, signingPlan,
    uiBaseline: checkUiBaseline(root), ...fingerprint(),
    ...productionFingerprint(root, { requireOfficeRuntime: true, requireDesktopSlimming: true })
  }, null, 2) + '\n');
}
module.exports = { fingerprint, productionFingerprint, hash, macSigningPlan };
