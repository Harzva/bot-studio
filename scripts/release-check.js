'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { fingerprint, hash, macSigningPlan } = require('./build-manifest');
const { isDeepStrictEqual } = require('node:util');
const { checkUiBaseline } = require('./check-ui-baseline');
const { loadLocalSigningConfig, pinnedDesignatedRequirement } = require('./sign-mac-preserving-cua');
const { PACKAGES } = require('../src/desktop-package-policy');
const { DSH_VERSION, DSH_RUNTIME_VERSION } = require('../src/dsh-core-compat');
const { verifyReleaseDmg } = require('./verify-dmg-identity');
const { verifyInstaller } = require('./sign-mac-installer');
const root = path.resolve(__dirname, '..');

function verifyCodexHomeDistribution(asar, archive, build) {
  const base = 'vendor/codexhome-manager/';
  const provenance = JSON.parse(asar.extractFile(archive, base + 'PROVENANCE.json').toString('utf8'));
  if (provenance.repository !== 'https://github.com/Harzva/codexhome-manager' ||
      provenance.commit !== '17d3d2b960a82f523137d5f61d54a00d084176c1' ||
      provenance.binary !== 'bin/darwin-arm64/codexhome') throw new Error('Unsupported CodexHome provenance');
  const name = base + provenance.binary;
  if (!asar.statFile(archive, name).unpacked) throw new Error('CodexHome executable is not physically unpacked');
  const physical = path.join(archive + '.unpacked', name), stat = fs.lstatSync(physical);
  if (!stat.isFile() || stat.isSymbolicLink() || fs.realpathSync(physical) !== physical || !(stat.mode & 0o111)) {
    throw new Error('CodexHome executable must be a physical executable regular file');
  }
  const digest = hash(fs.readFileSync(physical));
  if (digest !== build.files[name] || digest !== provenance.sha256) throw new Error('CodexHome executable digest mismatch');
  return { version: provenance.version, sha256: digest, unpacked: true };
}

function verifyDshDistribution(asar, archive, build, pkg = {}) {
  const required = [
    'node_modules/@openbot/bot-agent-runtime/package.json',
    'node_modules/@openbot/bot-agent-runtime/src/index.js',
    'node_modules/@openbot/bot-agent-runtime/src/runner.js',
    'node_modules/@openbot/bot-agent-runtime/src/sdk-profile.js',
    'node_modules/@openbot/bot-agent-runtime/plugins/host-bridge.js',
    'node_modules/@deepseek-ai/dsh/package.json',
    'node_modules/@deepseek-ai/dsh/lib/bin.js',
    'node_modules/@deepseek-ai/dsh/lib/profile-boot.js',
    'node_modules/@deepseek-ai/dsh-sdk-client/package.json',
    'node_modules/@deepseek-ai/dsh-sdk-client/lib/index.js',
  ];
  if (pkg.optionalDependencies?.['node-bin-darwin-arm64']) required.push('node_modules/node-bin-darwin-arm64/package.json', 'node_modules/node-bin-darwin-arm64/bin/node', 'node_modules/node-bin-darwin-arm64/LICENSE');
  for (const name of required) if (!build.productionFiles[name]) throw new Error('Required DSH core runtime missing from release: ' + name);
  const unpacked = archive + '.unpacked';
  const directory = fs.lstatSync(unpacked);
  if (!directory.isDirectory() || directory.isSymbolicLink()) throw new Error('DSH dependency directory must be physically unpacked');
  const actualRoot = fs.realpathSync(unpacked);
  // The official SDK launches a real child Node process. Verify its entire
  // dependency closure on disk, including nested packages, rather than only
  // checking virtual ASAR entries that plain Node cannot load.
  for (const [name, digest] of Object.entries(build.productionFiles)) {
    if (!name.startsWith('node_modules/')) throw new Error('Unexpected production dependency path: ' + name);
    if (!asar.statFile(archive, name).unpacked) throw new Error('DSH dependency is not unpacked: ' + name);
    const physical = path.join(actualRoot, name);
    const stat = fs.lstatSync(physical);
    if (!stat.isFile() || stat.isSymbolicLink() || fs.realpathSync(physical) !== physical) throw new Error('DSH dependency is not a physical regular file: ' + name);
    if (hash(fs.readFileSync(physical)) !== digest) throw new Error('Unpacked dependency digest mismatch: ' + name);
  }
  const readVersion = name => JSON.parse(asar.extractFile(archive, `node_modules/${name}/package.json`)).version;
  const version = readVersion('@openbot/bot-agent-runtime');
  const dshVersion = readVersion('@deepseek-ai/dsh');
  if (version !== DSH_RUNTIME_VERSION || dshVersion !== DSH_VERSION || readVersion('@deepseek-ai/dsh-sdk-client') !== DSH_VERSION) {
    throw new Error('Packaged DSH runtime version does not match the reviewed release');
  }
  const result = { version, dshVersion, unpacked: true };
  if (pkg.optionalDependencies?.['node-bin-darwin-arm64']) {
    fs.accessSync(path.join(actualRoot, 'node_modules/node-bin-darwin-arm64/bin/node'), fs.constants.X_OK);
    result.nodeVersion = readVersion('node-bin-darwin-arm64');
    if (result.nodeVersion !== PACKAGES['node-bin-darwin-arm64'].version) throw new Error('Packaged DSH Node runtime is not the pinned version');
  }
  return result;
}

function verifySigningPlan(build, config) {
  const expected = macSigningPlan(config);
  if (build.signature !== expected.mode || !isDeepStrictEqual(build.signingPlan, expected)) {
    throw new Error('Signing configuration changed after packaging. Rebuild before releasing.');
  }
}

function verifyPackagedApp(asar, archive, build, pkg, lock) {
  const embedded = JSON.parse(asar.extractFile(archive, 'build-info.json').toString('utf8'));
  if (embedded.sourceSha256 !== build.sourceSha256 || embedded.productionSha256 !== build.productionSha256) {
    throw new Error('Packaged app does not match this source/dependency build');
  }
  if (embedded.signature !== build.signature || !isDeepStrictEqual(embedded.signingPlan, build.signingPlan)) {
    throw new Error('Packaged signing plan does not match this build');
  }
  if (JSON.stringify(embedded.uiBaseline) !== JSON.stringify(build.uiBaseline)) {
    throw new Error('Packaged UI baseline record does not match this build');
  }
  if (JSON.stringify(embedded.desktopPruning) !== JSON.stringify(build.desktopPruning)) throw new Error('Packaged desktop pruning record does not match this build');
  if (JSON.stringify(embedded.desktopSlimming) !== JSON.stringify(build.desktopSlimming)) throw new Error('Packaged desktop slimming record does not match this build');
  if (JSON.stringify(embedded.officeRuntime) !== JSON.stringify(build.officeRuntime)) throw new Error('Packaged office runtime record does not match this build');
  if (build.files['src/office-runtime-packaging.js'] && !build.officeRuntime) throw new Error('Missing office runtime packaging receipt; rebuild before releasing');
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
  if (build.files['native/browser-ocr.swift']) {
    const name = 'native/browser-ocr';
    if (!build.nativeHelpers?.[name] || JSON.stringify(embedded.nativeHelpers) !== JSON.stringify(build.nativeHelpers) ||
        !asar.statFile(archive, name).unpacked || hash(asar.extractFile(archive, name)) !== build.nativeHelpers[name]) {
      throw new Error('Packaged OCR helper is missing, packed or mismatched');
    }
    fs.accessSync(path.join(archive + '.unpacked', name), fs.constants.X_OK);
  }
  if (build.files['native/app-audio-bridge.swift']) {
    const name = 'native/app-audio-bridge';
    if (!build.nativeHelpers?.[name] || JSON.stringify(embedded.nativeHelpers) !== JSON.stringify(build.nativeHelpers) ||
        !asar.statFile(archive, name).unpacked || hash(asar.extractFile(archive, name)) !== build.nativeHelpers[name]) {
      throw new Error('Packaged audio bridge helper is missing, packed or mismatched');
    }
    fs.accessSync(path.join(archive + '.unpacked', name), fs.constants.X_OK);
  }
  if (build.files['native/app-rpa-helper.swift']) {
    const name = 'native/app-rpa-helper';
    if (!build.nativeHelpers?.[name] || JSON.stringify(embedded.nativeHelpers) !== JSON.stringify(build.nativeHelpers) ||
        !asar.statFile(archive, name).unpacked || hash(asar.extractFile(archive, name)) !== build.nativeHelpers[name]) {
      throw new Error('Packaged RPA helper is missing, packed or mismatched');
    }
    fs.accessSync(path.join(archive + '.unpacked', name), fs.constants.X_OK);
  }
  const packedPkg = JSON.parse(asar.extractFile(archive, 'package.json').toString('utf8'));
  if (build.files['src/desktop-plugin-worker.js']) {
    for (const name of ['src/desktop-plugin-worker.js', 'src/desktop-plugin-contract.js']) {
      const physical = path.join(archive + '.unpacked', name);
      if (!asar.statFile(archive, name).unpacked || fs.lstatSync(physical).isSymbolicLink() ||
          hash(fs.readFileSync(physical)) !== build.files[name]) throw new Error('Desktop plugin worker closure is not physically unpacked: ' + name);
    }
  }
  if (build.files['vendor/cua-driver/cua-driver']) {
    const name = 'vendor/cua-driver/cua-driver';
    const physical = path.join(archive + '.unpacked', name);
    const stat = fs.lstatSync(physical);
    if (!asar.statFile(archive, name).unpacked || stat.isSymbolicLink() || !stat.isFile() ||
        fs.realpathSync(physical) !== physical || hash(fs.readFileSync(physical)) !== build.files[name]) {
      throw new Error('CUA native driver is not physically unpacked: ' + name);
    }
    fs.accessSync(physical, fs.constants.X_OK);
  }
  for (const name of Object.keys(build.files)) {
    if (!/^vendor\/dsh-superterminal-openbot\/.*\.mjs$/.test(name)) continue;
    const physical = path.join(archive + '.unpacked', name);
    const stat = fs.lstatSync(physical);
    if (!asar.statFile(archive, name).unpacked || stat.isSymbolicLink() || !stat.isFile() ||
        fs.realpathSync(physical) !== physical || hash(fs.readFileSync(physical)) !== build.files[name]) {
      throw new Error('SuperTerminal ESM worker is not physically unpacked: ' + name);
    }
  }
  if (packedPkg.name !== pkg.name || packedPkg.version !== pkg.version || packedPkg.main !== pkg.main ||
      JSON.stringify(packedPkg.dependencies || {}) !== JSON.stringify(pkg.dependencies || {}) ||
      JSON.stringify(packedPkg.optionalDependencies || {}) !== JSON.stringify(pkg.optionalDependencies || {})) {
    throw new Error('Packaged package.json identity/dependency mismatch: ' + packedPkg.name + '@' + packedPkg.version);
  }
  for (const [name, locked] of Object.entries(lock.packages)) {
    if (!name || locked.dev) continue;
    const item = build.productionDependencies[name];
    const slimmedOmitted = Boolean(build.desktopSlimming?.omittedPackages?.[name]);
    if (!item && (locked.optional || slimmedOmitted)) continue;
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
  const dshRuntime = pkg.dependencies?.['@openbot/bot-agent-runtime'] ? verifyDshDistribution(asar, archive, build, pkg) : undefined;
  const codexHome = build.files['vendor/codexhome-manager/PROVENANCE.json'] ? verifyCodexHomeDistribution(asar, archive, build) : undefined;
  if (build.files['src/node-pty-asar-compat.js']) {
    const compat = require('../src/node-pty-asar-compat');
    if (build.productionDependencies['node_modules/node-pty']?.version !== compat.version ||
        build.productionFiles['node_modules/node-pty/lib/unixTerminal.js'] !== compat.patchedSha256) {
      throw new Error('Packaged node-pty is missing its reviewed physical-ASAR path fix');
    }
  }
  for (const [name, digest] of Object.entries(build.productionFiles)) {
    if (hash(asar.extractFile(archive, name)) !== digest) throw new Error('Packaged dependency digest mismatch: ' + name);
  }
  const entries = asar.listPackage(archive).map((name) => name.replace(/^\//, ''));
  const officeRuntime = build.officeRuntime ?
    require('../src/office-runtime-packaging').verifyPackagedDistribution(asar, archive, build, lock, entries) : undefined;
  if (build.files['src/desktop-package-policy.js'] && !build.desktopPruning) throw new Error('Missing desktop pruning receipt; rebuild before releasing');
  if (build.files['src/desktop-package-policy.js'] && !build.desktopSlimming) throw new Error('Missing desktop slimming receipt; rebuild before releasing');
  const desktopPruning = build.desktopPruning ? require('../src/desktop-package-policy').verifyPrunedDistribution(build.desktopPruning, lock, build.productionFiles, entries, archive + '.unpacked') : undefined;
  const desktopSlimming = build.desktopSlimming ? require('../src/desktop-package-policy').verifySlimmedDistribution(build.desktopSlimming, lock, build.productionFiles, entries, archive + '.unpacked') : undefined;
  for (const name of entries) {
    if (/\.(?:node|dylib)$/.test(name)) {
      const physical = path.join(archive + '.unpacked', name);
      const stat = fs.lstatSync(physical);
      if (!asar.statFile(archive, name).unpacked || stat.isSymbolicLink() || !stat.isFile() || fs.realpathSync(physical) !== physical) {
        throw new Error('Native binary/library is not physically unpacked: ' + name);
      }
    }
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
  return { dependencyCount: Object.keys(build.productionDependencies).length, productionSha256: build.productionSha256,
    ...(dshRuntime ? { dshRuntime } : {}), ...(codexHome ? { codexHome } : {}), ...(desktopPruning ? { desktopPruning } : {}),
    ...(desktopSlimming ? { desktopSlimming } : {}),
    ...(officeRuntime ? { officeRuntime } : {}) };
}

async function main() {
  const args = process.argv.slice(2);
  const appOnly = args.includes('--app-only');
  const channels = args.filter(arg => arg.startsWith('--plugin-channel='));
  const channel = channels[0]?.slice('--plugin-channel='.length);
  if (args.length !== Number(appOnly) + channels.length || channels.length > 1 || channel === '') {
    throw new Error('Usage: release-check.js [--app-only] [--plugin-channel=UPLOAD_DIRECTORY]');
  }
  const pkg = require('../package.json');
  const uiBaseline = checkUiBaseline(root);
  // 版本号以 package.json 为准：写死会让每次升版都撞在同一句错误上
  if (!/^\d+\.\d+\.\d+$/.test(pkg.version) || pkg.productName !== 'Bot Studio') {
    throw new Error('Release identity is not Bot Studio with a semver version: ' + pkg.productName + '@' + pkg.version);
  }
  if (!pkg.dependencies?.['@openbot/bot-agent-runtime']) throw new Error('Release is missing its primary DSH runtime dependency');
  if (pkg.optionalDependencies?.['node-bin-darwin-arm64'] !== PACKAGES['node-bin-darwin-arm64'].version) throw new Error('Release is missing its pinned DSH Node runtime');
  const build = JSON.parse(fs.readFileSync(path.join(root, 'build-info.json'), 'utf8'));
  if (JSON.stringify(build.uiBaseline) !== JSON.stringify(uiBaseline)) throw new Error('Build UI baseline differs from the current approved baseline');
  if (build.sourceSha256 !== fingerprint().sourceSha256) throw new Error('Source changed after build; rebuild before releasing');
  const app = fs.readFileSync(path.join(root, 'dist/.last-app-path'), 'utf8').trim();
  const asar = await import('@electron/asar');
  const archive = path.join(app, 'Contents/Resources/app.asar');
  const dependencies = verifyPackagedApp(asar, archive, build, pkg, require('../package-lock.json'));
  // The desktop host uses the signed channel. The legacy capture descriptor
  // below remains a separate compatibility check, never a channel receipt.
  const embeddedJson = name => JSON.parse(asar.extractFile(archive, 'src/' + name).toString('utf8'));
  const pluginChannel = channel ? require('./verify-desktop-plugin-channel').verifyDesktopPluginChannel(channel, {
    trust: embeddedJson('desktop-plugin-trust.json'),
    runtime: embeddedJson('optional-runtime-packs-release.json'),
  }) : null;
  const captureRelease = embeddedJson('desktop-capture-release.json');
  const { DesktopCapturePluginManager } = require('../src/desktop-capture-plugin-manager');
  // Validate the catalog without installing, loading, or starting a plugin.
  new DesktopCapturePluginManager({ home: path.join(app, 'Contents/Resources/.unused-capture-validation'), release: captureRelease });
  const embeddedEntries = asar.listPackage(archive).map(name => name.replace(/^\//, ''));
  if (build.recordingHelper || fs.existsSync(path.join(app, 'Contents/Resources/recording-helper')) ||
      embeddedEntries.some(name => /^(?:plugins\/desktop-capture|src\/(?:app-observation-macos\.(?:js|jxa)|app-recording-native\.js|app-recording-macos\.swift)$)/.test(name) || /(?:^|\/)recording-helper$/.test(name) || name.startsWith('node_modules/@openbot/dsh-desktop-capture/'))) {
    throw new Error('Optional desktop capture implementation was bundled in the main App');
  }
  const capturePlugin = { bundled: false, version: captureRelease.version, downloadAvailable: !!captureRelease.asset.url, assetSha256: captureRelease.asset.sha256 };
  for (const key of ['NSMicrophoneUsageDescription', 'NSScreenCaptureUsageDescription', 'NSAudioCaptureUsageDescription']) {
    if (!execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Print :' + key, path.join(app, 'Contents/Info.plist')], { encoding: 'utf8' }).trim()) throw new Error('Missing capture permission purpose: ' + key);
  }
  execFileSync('codesign', ['--verify', '--deep', '--strict', app], { stdio: 'pipe' });
  const localSigning = loadLocalSigningConfig();
  verifySigningPlan(build, localSigning);
  let signature = 'ad-hoc; not notarized';
  let signingIdentity = null;
  if (localSigning) {
    const bundleId = execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleIdentifier', path.join(app, 'Contents/Info.plist')], { encoding: 'utf8' }).trim();
    if (!localSigning.bundleIdentifiers.includes(bundleId)) {
      throw new Error(`Packaged bundle identifier ${bundleId} is not authorized by pinned local signing config`);
    }
    const pinnedReq = pinnedDesignatedRequirement(localSigning, bundleId);
    execFileSync('/usr/bin/codesign', ['--verify', '--strict', '--test-requirement', '=' + pinnedReq, app], { stdio: 'pipe' });
    const reqCheck = spawnSync('/usr/bin/codesign', ['-d', '-r-', app], { encoding: 'utf8' });
    if (reqCheck.status !== 0 || reqCheck.error) {
      throw new Error('Cannot inspect packaged designated requirement');
    }
    const reqLines = `${reqCheck.stdout || ''}\n${reqCheck.stderr || ''}`.split(/\r?\n/);
    if (!reqLines.includes('designated => ' + pinnedReq)) {
      throw new Error('Packaged app does not preserve explicit pinned designated requirement (refusing ad-hoc downgrade)');
    }
    signature = `local-leaf-certificate (${localSigning.name}; ${localSigning.certificateSha1}); not notarized`;
    signingIdentity = {
      mode: 'local-leaf-certificate',
      name: localSigning.name,
      certificateSha1: localSigning.certificateSha1,
      certificateSha256: localSigning.certificateSha256,
      designatedRequirement: pinnedReq,
    };
  }
  const dmg = appOnly ? null : path.join(root, 'dist', pkg.productName + '-' + pkg.version + '-arm64.dmg');
  if (dmg && !localSigning) throw new Error('A distribution DMG requires the pinned application signing identity');
  const dmgIdentity = dmg ? verifyReleaseDmg(app, dmg, pkg.version) : null;
  if (dmgIdentity) {
    const physical = dmgIdentity.archivedInstaller || dmg;
    dmgIdentity.signature = verifyInstaller(physical, dmgIdentity.dmgSha256, localSigning);
    if (fs.realpathSync(dmg) !== fs.realpathSync(physical)) throw new Error('Installer archive changed after signature verification');
  }
  console.log(JSON.stringify({ ok: true, artifact: appOnly ? 'signed-app-candidate' : 'app-and-dmg', version: pkg.version, app, dmg,
    sourceSha256: build.sourceSha256, capturePlugin, pluginChannel, uiBaseline, ...dependencies, dmgIdentity, dmgSha256: dmgIdentity?.dmgSha256 ?? null, signature, ...(signingIdentity ? { signingIdentity } : {}) }, null, 2));
}
if (require.main === module) main().catch((e) => { console.error(e.message); process.exitCode = 1; });
module.exports = { verifyPackagedApp, verifyDshDistribution, verifyCodexHomeDistribution, verifySigningPlan };
