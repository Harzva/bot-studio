#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const { CUA_DRIVER_PINS } = require('../src/cua-driver-client');
const TEAM = 'YCK386LBJ7';
const DEFAULT_APP_BUNDLE_ID = 'app.openbot.desktop';
const SHA1_HEX_RE = /^[A-F0-9]{40}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const BUNDLE_ID_RE = /^[A-Za-z0-9.-]{1,128}$/;
const MAX_LOCAL_SIGNING_BYTES = 128 * 1024;

function DEFAULT_LOCAL_SIGNING_CONFIG() {
  return path.join(os.homedir(), 'Library/Application Support/BotStudio/signing/local-signing.json');
}

function pinnedDesignatedRequirement(config, bundleId = DEFAULT_APP_BUNDLE_ID) {
  const id = String(bundleId || '');
  const sha1 = String(config?.certificateSha1 || '');
  if (!BUNDLE_ID_RE.test(id) || !SHA1_HEX_RE.test(sha1)) {
    throw new Error('Invalid bundle identifier or leaf SHA-1 for designated requirement');
  }
  return `identifier "${id}" and certificate leaf = H"${sha1.toLowerCase()}"`;
}

function readRegularFileNoFollow(filePath, { missingReturnsNull = false, checkOwnerAndMode = false, label = 'File' } = {}) {
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (error) {
    if (missingReturnsNull && error && error.code === 'ENOENT') return null;
    if (error && error.code === 'ELOOP') {
      throw new Error(`${label} is not a regular file: ${filePath}`);
    }
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_LOCAL_SIGNING_BYTES) {
      throw new Error(`${label} is not a bounded regular file: ${filePath}`);
    }
    if (checkOwnerAndMode && ((typeof process.getuid === 'function' && stat.uid !== process.getuid()) || (stat.mode & 0o022))) {
      throw new Error(`${label} has unsafe ownership or permissions: ${filePath}`);
    }
    return fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function loadLocalSigningConfig(configPath = process.env.OPENBOT_LOCAL_SIGNING_CONFIG || DEFAULT_LOCAL_SIGNING_CONFIG()) {
  const rawConfig = readRegularFileNoFollow(configPath, {
    missingReturnsNull: true,
    checkOwnerAndMode: true,
    label: 'Local signing configuration',
  });
  if (rawConfig === null) return null;
  let value;
  try {
    value = JSON.parse(rawConfig);
  } catch (error) {
    throw new Error(`Invalid local signing JSON (${configPath}): ${error.message}`);
  }
  if (!value || typeof value !== 'object' || value.schemaVersion !== 1 ||
      typeof value.name !== 'string' || !value.name.trim() ||
      !Array.isArray(value.bundleIdentifiers) ||
      !value.bundleIdentifiers.every(id => typeof id === 'string' && BUNDLE_ID_RE.test(id)) ||
      !value.bundleIdentifiers.includes(DEFAULT_APP_BUNDLE_ID) ||
      typeof value.certificateSha1 !== 'string' || !SHA1_HEX_RE.test(value.certificateSha1) ||
      typeof value.certificateSha256 !== 'string' || !SHA256_HEX_RE.test(value.certificateSha256) ||
      typeof value.certificatePath !== 'string' || !path.isAbsolute(value.certificatePath)) {
    throw new Error('Local signing configuration failed schema validation; refusing identity fallback');
  }
  let certPem;
  try {
    certPem = readRegularFileNoFollow(value.certificatePath, {
      label: 'Pinned leaf certificate path',
    });
  } catch (error) {
    if (error && error.message && error.message.includes('not a regular file')) {
      throw error;
    }
    throw new Error(`Pinned leaf certificate file unavailable (${value.certificatePath}): ${error.message}`);
  }
  let certDer;
  try {
    certDer = new crypto.X509Certificate(certPem).raw;
  } catch (error) {
    throw new Error(`Invalid pinned X.509 PEM certificate (${value.certificatePath}): ${error.message}`);
  }
  const actualSha1 = crypto.createHash('sha1').update(certDer).digest('hex').toUpperCase();
  const actualSha256 = crypto.createHash('sha256').update(certDer).digest('hex').toLowerCase();
  if (actualSha1 !== value.certificateSha1 || actualSha256 !== value.certificateSha256) {
    throw new Error('Pinned leaf certificate digest mismatch; refusing identity fallback');
  }
  return value;
}

function readAppBundleId(app) {
  const plist = path.join(app, 'Contents', 'Info.plist');
  return execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleIdentifier', plist], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function readDesignatedRequirements(app, run) {
  if (run !== runCodesign) {
    return String(run(['-d', '-r-', app]) || '');
  }
  const result = spawnSync('/usr/bin/codesign', ['-d', '-r-', app], { encoding: 'utf8' });
  if (result.status !== 0 || result.error) {
    throw new Error(`Cannot inspect designated requirements for ${app}: ${(result.stderr || '').trim()}`);
  }
  return `${result.stdout || ''}\n${result.stderr || ''}`;
}
const OFFICIAL_FILES = Object.freeze([
  { relative: 'vendor/cua-driver/cua-driver', sha256: CUA_DRIVER_PINS.binary },
  { relative: 'node_modules/@trycua/cua-driver-darwin-arm64/cua_driver_node_runtime.node', sha256: CUA_DRIVER_PINS.nodeRuntime },
  { relative: 'node_modules/@trycua/cua-driver-darwin-arm64/libcua_driver_sdk.dylib', sha256: CUA_DRIVER_PINS.library },
]);
const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
function runCodesign(args) {
  try { return execFileSync('/usr/bin/codesign', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); }
  catch (error) {
    const detail = String(error.stderr || error.message).trim();
    throw new Error(`codesign ${args[0]} failed for ${args.at(-1)}: ${detail}`);
  }
}
function signatureDetails(file, run) {
  // codesign writes display output to stderr, including on success.
  if (run !== runCodesign) return run(['--display', '--verbose=4', file]);
  const result = require('node:child_process').spawnSync('/usr/bin/codesign', ['--display', '--verbose=4', file], { encoding: 'utf8' });
  if (result.status !== 0 || result.error) throw new Error(`Cannot inspect code signature: ${file}`);
  return result.stdout + result.stderr;
}
function trustedFile(file) {
  let cursor = path.parse(file).root;
  for (const part of file.slice(cursor.length).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part);
    if (fs.lstatSync(cursor).isSymbolicLink()) throw new Error(`Refusing linked official CUA path: ${cursor}`);
  }
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || (stat.mode & 0o022)) throw new Error(`Official CUA file must be regular and not group/world writable: ${file}`);
  return stat;
}
function verifyOfficial(root, records, run) {
  return records.map(record => {
    const file = path.join(root, record.relative), stat = trustedFile(file);
    if (!(stat.mode & 0o111) || sha256(file) !== record.sha256) throw new Error(`Official CUA digest or executable mode mismatch: ${file}`);
    const details = signatureDetails(file, run);
    if (!new RegExp(`^TeamIdentifier=${TEAM}$`, 'm').test(details) ||
        !new RegExp(`^Authority=Developer ID Application: Cua AI, Inc\\. \\(${TEAM}\\)$`, 'm').test(details)) {
      throw new Error(`Official CUA signing identity mismatch: ${file}`);
    }
    run(['--verify', '--strict', file]);
    return { path: file, sha256: record.sha256, teamIdentifier: TEAM, mode: stat.mode & 0o777 };
  });
}
function isMachO(file) {
  const fd = fs.openSync(file, 'r');
  const header = Buffer.alloc(8);
  try { if (fs.readSync(fd, header, 0, 8, 0) < 4) return false; }
  finally { fs.closeSync(fd); }
  const magic = header.readUInt32BE();
  if ([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe].includes(magic)) return true;
  if ([0xcafebabe, 0xcafebabf].includes(magic)) return header.readUInt32BE(4) > 0 && header.readUInt32BE(4) <= 32;
  if ([0xbebafeca, 0xbfbafeca].includes(magic)) return header.readUInt32LE(4) > 0 && header.readUInt32LE(4) <= 32;
  return false;
}
function insideOut(a, b) { return b.split(path.sep).length - a.split(path.sep).length || a.localeCompare(b); }
function collectSigningPlan(app, protectedFiles = []) {
  app = path.resolve(app);
  if (!app.endsWith('.app') || !fs.lstatSync(app).isDirectory() || fs.lstatSync(app).isSymbolicLink()) throw new Error('Signing target must be a real .app directory');
  const preserved = new Set(protectedFiles.map(file => path.resolve(file)));
  const machO = [], bundles = [];
  function walk(dir) {
    let hasCode = false;
    for (const name of fs.readdirSync(dir).sort()) {
      const file = path.join(dir, name), stat = fs.lstatSync(file);
      if (stat.isSymbolicLink()) continue; // Framework symlinks point to inventoried Versions/* files.
      if (stat.isDirectory()) { if (walk(file)) hasCode = true; }
      else if (stat.isFile() && isMachO(file)) { hasCode = true; if (!preserved.has(file)) machO.push(file); }
    }
    if (dir !== app && /\.(app|framework|xpc|appex|bundle)$/.test(dir) && hasCode) bundles.push(dir);
    return hasCode;
  }
  walk(app);
  return Object.freeze({ nativeFiles: machO.sort(insideOut), nestedBundles: bundles.sort(insideOut), outerBundle: app, preserved: [...preserved].sort() });
}
function pathPresent(file) {
  try { fs.lstatSync(file); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}
function signMacPreservingCua(app, { sourceRoot = path.resolve(__dirname, '..'), testHooks, localSigningConfig } = {}) {
  app = path.resolve(app);
  const run = testHooks?.run || runCodesign;
  const records = testHooks?.officialFiles || OFFICIAL_FILES;
  const signingConfig = localSigningConfig !== undefined
    ? localSigningConfig
    : (testHooks ? null : loadLocalSigningConfig());
  const bundleId = signingConfig ? (testHooks?.bundleId || readAppBundleId(app)) : '';
  if (signingConfig && (!Array.isArray(signingConfig.bundleIdentifiers) || !signingConfig.bundleIdentifiers.includes(bundleId))) {
    throw new Error(`Pinned local signing identity is scoped to ${signingConfig.bundleIdentifiers?.join(', ') || '(none)'}, refusing ${bundleId || '(unknown)'}`);
  }
  const pinnedReq = signingConfig ? pinnedDesignatedRequirement(signingConfig, bundleId) : '';
  const unpacked = path.join(app, 'Contents/Resources/app.asar.unpacked');
  const hasPackagedOfficialCua = records.some(record => pathPresent(path.join(unpacked, record.relative)));
  const externalizedCua = !testHooks?.officialFiles && !hasPackagedOfficialCua &&
    fs.existsSync(path.join(sourceRoot, 'src/optional-runtime-packs-release.json'));
  // All pins and original vendor signatures must pass before any signature mutation
  // unless optional CUA runtime packs are externalized from the main bundle.
  const sourceBefore = externalizedCua ? [] : verifyOfficial(sourceRoot, records, run);
  const before = externalizedCua ? [] : verifyOfficial(unpacked, records, run);
  const plan = collectSigningPlan(app, before.map(record => record.path));
  // Runtime resources were fingerprinted before packaging. Re-signing any of
  // these bytes would invalidate the production/native-helper manifest.
  const resourcesRoot = path.join(app, 'Contents/Resources') + path.sep;
  const resourceCode = plan.nativeFiles.filter(file => file.startsWith(resourcesRoot));
  const resourceBundles = plan.nestedBundles.filter(file => file.startsWith(resourcesRoot));
  const resourceBefore = resourceCode.map(file => ({ path: file, sha256: sha256(file), mode: fs.lstatSync(file).mode & 0o777 }));
  // Resource bundles are fingerprinted inputs too. Preserve their metadata,
  // code, and links without imposing new per-file signing requirements on
  // unrelated (including non-host-architecture) dependency payloads.
  function bundleInventory() {
    const inventory = new Map();
    function walk(file) {
      if (inventory.has(file)) return;
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink()) inventory.set(file, { path: file, link: fs.readlinkSync(file) });
      else if (stat.isFile()) inventory.set(file, { path: file, sha256: sha256(file), mode: stat.mode & 0o777 });
      else if (stat.isDirectory()) {
        inventory.set(file, { path: file, directory: true, mode: stat.mode & 0o777 });
        for (const name of fs.readdirSync(file).sort()) walk(path.join(file, name));
      } else throw new Error('Unsupported resource bundle entry: ' + file);
    }
    for (const bundle of resourceBundles) walk(bundle);
    return [...inventory.values()].sort((a, b) => a.path.localeCompare(b.path));
  }
  const resourceBundlesBefore = bundleInventory();
  function sign(file, { isOuter = false } = {}) {
    let signed = false;
    try { signatureDetails(file, run); signed = true; } catch { /* Unsigned local helper. */ }
    if (signingConfig) {
      run([
        '--force',
        '--timestamp=none',
        '--sign', signingConfig.certificateSha1,
        ...(isOuter ? ['--requirements', '=designated => ' + pinnedReq] : []),
        ...(signed ? ['--preserve-metadata=entitlements'] : []),
        file,
      ]);
      return;
    }
    run(['--force', '--sign', '-', ...(signed ? ['--preserve-metadata=entitlements'] : []), file]);
  }
  for (const file of plan.nativeFiles) if (!file.startsWith(resourcesRoot)) sign(file);
  for (const bundle of plan.nestedBundles) if (!bundle.startsWith(resourcesRoot)) sign(bundle);
  sign(plan.outerBundle, { isOuter: true });
  const after = externalizedCua ? [] : verifyOfficial(unpacked, records, run);
  const sourceAfter = externalizedCua ? [] : verifyOfficial(sourceRoot, records, run);
  if (JSON.stringify(before) !== JSON.stringify(after) || JSON.stringify(sourceBefore) !== JSON.stringify(sourceAfter)) {
    throw new Error('Official CUA files changed during enclosing App signing');
  }
  for (const record of resourceBefore) if (sha256(record.path) !== record.sha256 || (fs.lstatSync(record.path).mode & 0o777) !== record.mode) throw new Error('Fingerprint-protected runtime resource changed: ' + record.path);
  if (JSON.stringify(resourceBundlesBefore) !== JSON.stringify(bundleInventory())) throw new Error('Fingerprint-protected resource bundle changed during signing');
  run(['--verify', '--deep', '--strict', app]);
  if (signingConfig) {
    run(['--verify', '--strict', '--test-requirement', '=' + pinnedReq, app]);
    const reqOut = readDesignatedRequirements(app, run);
    if (!reqOut.split(/\r?\n/).includes('designated => ' + pinnedReq)) {
      throw new Error('App does not preserve the explicit pinned designated requirement');
    }
  }
  return {
    app,
    officialFiles: after,
    preservedRuntimeResources: resourceBefore,
    preservedResourceBundles: resourceBundles,
    signedNativeFiles: plan.nativeFiles.filter(file => !file.startsWith(resourcesRoot)),
    signedNestedBundles: plan.nestedBundles.filter(file => !file.startsWith(resourcesRoot)),
    outerSigned: true,
    verified: true,
    signing: signingConfig
      ? {
          mode: 'local-leaf-certificate',
          name: signingConfig.name,
          certificateSha1: signingConfig.certificateSha1,
          designatedRequirement: pinnedReq,
        }
      : { mode: 'adhoc' },
  };
}
module.exports = {
  OFFICIAL_FILES,
  collectSigningPlan,
  signMacPreservingCua,
  isMachO,
  DEFAULT_LOCAL_SIGNING_CONFIG,
  loadLocalSigningConfig,
  pinnedDesignatedRequirement,
};
if (require.main === module) {
  const [app, ...extra] = process.argv.slice(2);
  if (!app || extra.length) { console.error('Usage: node scripts/sign-mac-preserving-cua.js APP'); process.exitCode = 2; }
  else {
    try { console.log(JSON.stringify(signMacPreservingCua(app), null, 2)); }
    catch (error) { console.error(error.message); process.exitCode = 1; }
  }
}
