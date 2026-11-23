'use strict';

// Exact desktop payload exclusions. Full npm archives/locks remain the source
// of truth for source installs and cloud deployment. Updating a dependency must
// review these inventories before a new desktop build can omit any of its files.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const hash = value => createHash('sha256').update(value).digest('hex');
const RECEIPT = 'desktop-pruning.json';
const SLIMMING_RECEIPT = 'desktop-slimming.json';
const SLIMMING_SCHEMA = 'openbot.desktop-slimming/1';
const OMITTED_PACKAGE_PATTERNS = Object.freeze([
  ['dsh-experimental', /^@deepseek-ai\/dsh-experimental-/],
  ['dsh-client-ui', /^@deepseek-ai\/dsh-client-ui-/],
  ['dsh-web-frontend', /^@deepseek-ai\/dsh-web-frontend$/],
  ['dsh-otel', /^@deepseek-ai\/dsh-otel$/],
  ['opentelemetry', /^@opentelemetry\//],
  ['dsh-attachment-local', /^@deepseek-ai\/dsh-attachment-local$/],
  ['sharp', /^sharp$/],
  ['sharp-native', /^@img\/sharp-/],
]);
const REQUIRED_CORE_PACKAGES = Object.freeze([
  '@openbot/bot-agent-runtime',
  '@deepseek-ai/dsh',
  '@deepseek-ai/dsh-sdk-client',
  '@deepseek-ai/dsh-sdk-minimal',
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-bash-local',
  '@deepseek-ai/dsh-fs-local',
  '@deepseek-ai/dsh-schedule',
  '@deepseek-ai/dsh-shell-env',
  '@deepseek-ai/dsh-subprocess-local',
  '@deepseek-ai/dsh-system-prompt',
  '@deepseek-ai/dsh-tool-bash',
  '@deepseek-ai/dsh-tool-fs',
  '@deepseek-ai/dsh-tools',
  '@deepseek-ai/dsh-llm',
  '@deepseek-ai/dsh-plugin-market-index',
  '@deepseek-ai/dsh-launch-environment',
  '@deepseek-ai/dsh-tool-session-query',
  '@deepseek-ai/dsh-session-reference',
]);
const REQUIRED_CORE_PATTERNS = Object.freeze([
  /^@deepseek-ai\/dsh-subagent(?:$|-)/,
  /^@deepseek-ai\/dsh-agent-team(?:$|-)/,
  /^@deepseek-ai\/dsh-tool-subagent(?:$|-)/,
  /^@deepseek-ai\/dsh-tool-agent-team(?:$|-)/,
]);
const REQUIRED_CORE_ENTRYPOINTS = Object.freeze({
  '@openbot/bot-agent-runtime': ['package.json', 'src/index.js', 'src/runner.js', 'plugins/host-bridge.js'],
  '@deepseek-ai/dsh': ['package.json', 'lib/bin.js'],
  '@deepseek-ai/dsh-sdk-client': ['package.json', 'lib/index.js'],
  '@deepseek-ai/dsh-sdk-minimal': ['package.json', 'cordis.patch.yml'],
  '@deepseek-ai/cordis': ['package.json'],
});
const SLIMMING_CATEGORIES = Object.freeze(['maps', 'dts', 'tsSources', 'docsAndTests']);
const NON_RUNTIME_EXPORT_KEYS = new Set(['types', 'typings', 'source', '@zod/source', 'standard-schema-spec']);
const TS_SOURCE_RE = /\.(?:tsx?|mts|cts)$/i;
const DTS_RE = /\.d\.(?:ts|mts|cts)$/i;
const DOC_FILE_RE = /^(?:README|CHANGELOG|HISTORY|CHANGES|CONTRIBUTING|AUTHORS|MIGRATION)(?:[._-].*)?\.(?:md|markdown|txt)$/i;
const DOC_I18N_RE = /^(?:README|CHANGELOG).*\.i18n\.ya?ml$/i;
const LICENSE_FILE_RE = /^(?:.*[-_.])?(?:LICENSE|LICENCE|NOTICE|COPYING|THIRD_PARTY|PROVENANCE)(?:[._-].*)?$/i;
const RUNTIME_CODE_RE = /\.(?:[cm]?js|node|dylib|wasm)$/i;
const REMOVABLE_TEST_DIR_RE = /^(?:__tests__|tests?)$/i;
const REMOVABLE_DOC_DIR_RE = /^docs?$/i;
const PACKAGES = Object.freeze({
  'node-bin-darwin-arm64': {
    version: '24.22.3',
    integrity: 'sha512-tjsyoDGM6Y6egt+h/tWxm53rQpAjCqiIDce/3YxdEgAQXlZDiO3uqVAT7G8f4k6lMVrso5+bh5PQ1phZFzuPZA==',
    keep: ['package.json', 'LICENSE', 'bin/node'],
    retained: [8, 123673436, '87318eaff6ffdf2e2ea411d8c2e9741c3c2f162be9c7ff25c3ee03314023b01c'],
    directories: [
      ['include', 2810, 60986259, '27845b45b306ae482123ab38007b2f27dedbafa44b9eee782c0c76fd608480db'],
    ],
  },
  'node-pty': {
    version: '1.2.0-beta.15',
    integrity: 'sha512-vORSzHXi4Ofl7HemVWpuudLqCPdaQb4LfpRCUpE5HPxhp4JYscl8zZwxh11p26v2wvW24WMwnMfLjhRLixrfxA==',
    keep: ['package.json', 'LICENSE', 'lib/index.js', 'lib/unixTerminal.js', 'prebuilds/darwin-arm64/pty.node', 'prebuilds/darwin-arm64/spawn-helper'],
    // Includes the already reviewed physical-ASAR fix in lib/unixTerminal.js.
    retained: [33, 2664156, '567f5d335600331e56a7460b3415bd5d2478be547c98b5413db09c604915d3c2'],
    directories: [
      ['prebuilds/darwin-x64', 2, 67824, 'efa9bce79ac084cee30a73e657e0cc2e3a466c49b6ba67bda4d863349ac8c9a2'],
      ['prebuilds/linux-arm64', 1, 69112, '4ffe5c71a9de6109df512b7c9aad9612725948a94ec6613050637af765f5f109'],
      ['prebuilds/linux-x64', 1, 75976, 'f15258c351d9adf346c8d62b41cbe18d6666c316a87e7851a58f801d9ba0d560'],
      ['prebuilds/win32-arm64', 6, 11768384, 'daf8f6985071d985b733aa6c3e9413a961dc40d430c2b22bd83ebe22868d8f7b'],
      ['prebuilds/win32-x64', 6, 12231824, '25cbc44b7061b7a54095e2c295f92efa4b1d6507f29aef77399cd0feb8ad41f3'],
    ],
  },
});

function physical(root, relative, directory = false) {
  const file = path.resolve(root, relative), stat = fs.lstatSync(file);
  assert(!stat.isSymbolicLink() && fs.realpathSync(file) === file, 'Physical snapshot path required: ' + relative);
  assert(directory ? stat.isDirectory() : stat.isFile(), 'Unexpected snapshot file type: ' + relative);
  return file;
}

function validateReceipt(receipt, lock) {
  assert(receipt && receipt.schema === 'openbot.desktop-pruning/1' && receipt.platform === 'darwin' && receipt.arch === 'arm64', 'Invalid desktop pruning receipt');
  assert.deepEqual(Object.keys(receipt.packages).sort(), Object.keys(PACKAGES).sort(), 'Unexpected pruned package');
  for (const [name, policy] of Object.entries(PACKAGES)) {
    const base = 'node_modules/' + name, entry = receipt.packages[name];
    assert.equal(lock.packages[base]?.version, policy.version, 'Unreviewed pruning package version');
    assert.equal(lock.packages[base]?.integrity, policy.integrity, 'Unreviewed pruning package archive');
    assert.equal(entry.version, policy.version);
    assert.equal(entry.integrity, policy.integrity);
    validateInventory(entry.retained, ...policy.retained);
    for (const relative of Object.keys(entry.retained)) assert(!policy.directories.some(([dir]) => relative === dir || relative.startsWith(dir + '/')), 'Retained and removed inventories overlap');
    assert.deepEqual(Object.keys(entry.directories), policy.directories.map(row => row[0]));
    for (const [directory, count, bytes, sha256] of policy.directories) {
      const files = entry.directories[directory];
      for (const relative of Object.keys(files)) assert(relative.startsWith(directory + '/'), 'Invalid pruned path');
      validateInventory(files, count, bytes, sha256);
    }
  }
  return receipt;
}

function validateInventory(files, count, bytes, sha256) {
  const keys = Object.keys(files);
  assert.deepEqual(keys, [...keys].sort(), 'Pruning inventory must be sorted');
  for (const [relative, record] of Object.entries(files)) {
    assert(!relative.split('/').some(part => !part || part === '.' || part === '..') && !relative.includes('\\'), 'Invalid pruned path');
    assert(Number.isSafeInteger(record.bytes) && record.bytes >= 0 && /^[a-f0-9]{64}$/.test(record.sha256), 'Invalid pruned file');
    assert.deepEqual(Object.keys(record), ['bytes', 'sha256']);
  }
  assert.equal(keys.length, count, 'Unreviewed pruning inventory count');
  assert.equal(Object.values(files).reduce((sum, file) => sum + file.bytes, 0), bytes, 'Unreviewed pruning inventory size');
  assert.equal(hash(JSON.stringify(files)), sha256, 'Unreviewed pruning inventory digest');
}

function trimSnapshot(root) {
  root = path.resolve(root);
  assert(/^openbot-src\./.test(path.basename(root)), 'Only a private managed source snapshot may be pruned');
  physical(root, '', true);
  assert(!fs.existsSync(path.join(root, '.git')) && !fs.existsSync(path.join(root, 'node_modules/electron')), 'Refuse pruning a development checkout');
  assert(!fs.existsSync(path.join(root, RECEIPT)), 'Snapshot was already pruned');
  const lock = JSON.parse(fs.readFileSync(physical(root, 'package-lock.json')));
  const receipt = { schema: 'openbot.desktop-pruning/1', platform: 'darwin', arch: 'arm64', packages: {} };
  for (const [name, policy] of Object.entries(PACKAGES)) {
    const base = 'node_modules/' + name;
    for (const file of policy.keep) physical(root, base + '/' + file);
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, base, 'package.json'))).version, policy.version);
    const entry = receipt.packages[name] = { version: policy.version, integrity: policy.integrity, directories: {}, retained: {} };
    for (const [directory] of policy.directories) {
      physical(root, base + '/' + directory, true);
      const files = {};
      const visit = relative => {
        const target = path.join(root, base, relative), stat = fs.lstatSync(target);
        physical(root, base + '/' + relative, stat.isDirectory());
        if (stat.isDirectory()) fs.readdirSync(target).sort().forEach(child => visit(relative + '/' + child));
        else files[relative] = { bytes: stat.size, sha256: hash(fs.readFileSync(target)) };
      };
      visit(directory);
      entry.directories[directory] = Object.fromEntries(Object.entries(files).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
    }
    const retain = relative => {
      if (policy.directories.some(([dir]) => relative === dir || relative.startsWith(dir + '/'))) return;
      const target = path.join(root, base, relative), stat = fs.lstatSync(target);
      physical(root, base + '/' + relative, stat.isDirectory());
      if (stat.isDirectory()) fs.readdirSync(target).sort().forEach(child => retain(relative ? relative + '/' + child : child));
      else entry.retained[relative] = { bytes: stat.size, sha256: hash(fs.readFileSync(target)) };
    };
    retain('');
    entry.retained = Object.fromEntries(Object.entries(entry.retained).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  }
  // Validate every input before deleting the first file; no partial change on
  // an updated package, missing sentinel, link, or unexpected inventory.
  validateReceipt(receipt, lock);
  for (const [name, policy] of Object.entries(PACKAGES)) {
    for (const [directory] of policy.directories) fs.rmSync(path.join(root, 'node_modules', name, directory), { recursive: true });
  }
  fs.writeFileSync(path.join(root, RECEIPT), JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx' });
  return receipt;
}

function verifyPrunedDistribution(receipt, lock, productionFiles, entries, physicalRoot) {
  validateReceipt(receipt, lock);
  const paths = new Set(entries);
  for (const [name, policy] of Object.entries(PACKAGES)) {
    const base = 'node_modules/' + name;
    for (const file of policy.keep) assert(productionFiles[base + '/' + file], 'Retained runtime file missing: ' + file);
    const expected = Object.fromEntries(Object.entries(receipt.packages[name].retained).map(([relative, record]) => [base + '/' + relative, record.sha256]));
    const actual = Object.fromEntries(Object.entries(productionFiles).filter(([file]) => file.startsWith(base + '/')).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
    assert.deepEqual(actual, expected, 'Retained package inventory mismatch: ' + name);
    const allowed = new Set([base]);
    for (const file of Object.keys(expected)) {
      let current = file;
      while (current.startsWith(base + '/')) { allowed.add(current); current = path.posix.dirname(current); }
    }
    for (const file of paths) if (file.startsWith(base + '/')) assert(allowed.has(file), 'Unexpected retained ASAR entry: ' + file);
    for (const [directory] of policy.directories) {
      const prefix = base + '/' + directory;
      assert(![...paths, ...Object.keys(productionFiles)].some(file => file === prefix || file.startsWith(prefix + '/')), 'Pruned content remains in package: ' + prefix);
      // lstat catches dangling links as well as files absent from ASAR metadata.
      if (physicalRoot) {
        let exists = true;
        try { fs.lstatSync(path.join(physicalRoot, prefix)); } catch (error) { if (error.code !== 'ENOENT') throw error; exists = false; }
        assert(!exists, 'Pruned content remains on disk: ' + prefix);
      }
    }
    if (physicalRoot) {
      const found = {};
      const walk = relative => {
        const target = path.join(physicalRoot, base, relative), stat = fs.lstatSync(target);
        physical(physicalRoot, base + '/' + relative, stat.isDirectory());
        if (stat.isDirectory()) fs.readdirSync(target).sort().forEach(child => walk(relative ? relative + '/' + child : child));
        else found[relative] = { bytes: stat.size, sha256: hash(fs.readFileSync(target)) };
      };
      walk('');
      assert.deepEqual(Object.fromEntries(Object.entries(found).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)), receipt.packages[name].retained, 'Physical retained package inventory mismatch: ' + name);
      const executable = name === 'node-bin-darwin-arm64' ? 'bin/node' : 'prebuilds/darwin-arm64/spawn-helper';
      fs.accessSync(path.join(physicalRoot, base, executable), fs.constants.X_OK);
    }
  }
  const removed = Object.values(PACKAGES).flatMap(policy => policy.directories);
  const files = removed.reduce((sum, [, count]) => sum + count, 0);
  const bytes = removed.reduce((sum, [, , size]) => sum + size, 0);
  return { files, bytes, schema: receipt.schema };
}

function classifyOmittedPackage(pkgName) {
  if (typeof pkgName !== 'string' || !pkgName) return null;
  for (const [category, pattern] of OMITTED_PACKAGE_PATTERNS) {
    if (pattern.test(pkgName)) return category;
  }
  return null;
}

function isOmittedPackage(pkgName) {
  return classifyOmittedPackage(pkgName) !== null;
}

function isRequiredCorePackage(pkgName) {
  if (typeof pkgName !== 'string' || !pkgName) return false;
  return REQUIRED_CORE_PACKAGES.includes(pkgName) ||
    REQUIRED_CORE_PATTERNS.some(pattern => pattern.test(pkgName)) ||
    Object.hasOwn(PACKAGES, pkgName) ||
    pkgName === '@trycua/cua-driver' ||
    pkgName === '@trycua/cua-driver-darwin-arm64' ||
    pkgName === '@deepseek-ai/libreoffice-kit' ||
    pkgName === '@earendil-works/pi-agent-core' ||
    pkgName === '@earendil-works/pi-ai';
}

function lockKeyPackageName(lockKey) {
  const marker = 'node_modules/';
  const index = lockKey.lastIndexOf(marker);
  return index >= 0 ? lockKey.slice(index + marker.length) : lockKey;
}

function lockKeyChain(lockKey) {
  return lockKey.split('node_modules/').filter(Boolean).map(segment => segment.replace(/\/$/, ''));
}

function normalizeEntryRelative(target) {
  if (typeof target !== 'string') return null;
  const trimmed = target.trim().replace(/^\.\//, '');
  if (!trimmed || trimmed.includes('*') || trimmed.startsWith('/') || trimmed.includes('..')) return null;
  return trimmed;
}

function analyzePackageEntrypoints(pkgJson) {
  const protectedFiles = new Set(['package.json']);
  let hasTsRuntimeEntrypoint = false;
  const recordTarget = value => {
    if (typeof value !== 'string') return;
    const cleaned = value.trim().replace(/^\.\//, '');
    if (!cleaned) return;
    if (TS_SOURCE_RE.test(cleaned) && !DTS_RE.test(cleaned)) hasTsRuntimeEntrypoint = true;
    const normalized = normalizeEntryRelative(cleaned);
    if (normalized) protectedFiles.add(normalized);
  };
  const visitExports = (value, conditionKey = '') => {
    if (NON_RUNTIME_EXPORT_KEYS.has(conditionKey)) return;
    if (typeof value === 'string') { recordTarget(value); return; }
    if (Array.isArray(value)) { for (const item of value) visitExports(item, conditionKey); return; }
    if (value && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) visitExports(child, key);
    }
  };
  recordTarget(pkgJson?.main);
  recordTarget(pkgJson?.module);
  if (typeof pkgJson?.bin === 'string') recordTarget(pkgJson.bin);
  else if (pkgJson?.bin && typeof pkgJson.bin === 'object') {
    for (const value of Object.values(pkgJson.bin)) recordTarget(value);
  }
  if (pkgJson?.exports !== undefined) visitExports(pkgJson.exports);
  return { hasTsRuntimeEntrypoint, protectedFiles };
}

function packageHasTsRuntimeEntrypoint(pkgJson) {
  return analyzePackageEntrypoints(pkgJson).hasTsRuntimeEntrypoint;
}

function directoryHasRuntimeCode(dirPath, protectedFiles, relPrefix) {
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const childAbs = path.join(dirPath, entry.name);
    const childRel = relPrefix ? relPrefix + '/' + entry.name : entry.name;
    const stat = fs.lstatSync(childAbs);
    assert(!stat.isSymbolicLink() && fs.realpathSync(childAbs) === childAbs, 'Physical snapshot path required: ' + childRel);
    if (stat.isDirectory()) {
      if (directoryHasRuntimeCode(childAbs, protectedFiles, childRel)) return true;
    } else if (stat.isFile()) {
      if (protectedFiles.has(childRel) || RUNTIME_CODE_RE.test(entry.name)) return true;
    }
  }
  return false;
}

function walkPackageTree(rootDir, pkgRel, protectedFiles, onFile, onRemovableDirCheck) {
  const visit = (absDir, relDir, insideRemovableDir) => {
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === 'node_modules') continue;
      const absPath = path.join(absDir, entry.name);
      const relPath = relDir ? relDir + '/' + entry.name : entry.name;
      const stat = fs.lstatSync(absPath);
      assert(!stat.isSymbolicLink() && fs.realpathSync(absPath) === absPath, 'Physical snapshot path required: ' + pkgRel + '/' + relPath);
      if (stat.isDirectory()) {
        const removable = insideRemovableDir || onRemovableDirCheck(absPath, relPath, entry.name, protectedFiles);
        visit(absPath, relPath, removable);
      } else if (stat.isFile()) {
        onFile(absPath, relPath, entry.name, stat.size, insideRemovableDir);
      } else {
        throw new Error('Unexpected snapshot entry type: ' + pkgRel + '/' + relPath);
      }
    }
  };
  visit(rootDir, '', false);
}

function isProtectedPackageFile(pkgName, relPath, baseName, protectedFiles, hasTsRuntimeEntrypoint) {
  if (protectedFiles.has(relPath)) return true;
  if (LICENSE_FILE_RE.test(baseName)) return true;
  if (pkgName === '@trycua/cua-driver' && (relPath === 'dist' || relPath.startsWith('dist/'))) return true;
  if (isRequiredCorePackage(pkgName) && RUNTIME_CODE_RE.test(baseName)) return true;
  if (hasTsRuntimeEntrypoint && TS_SOURCE_RE.test(baseName) && !DTS_RE.test(baseName)) return true;
  return false;
}

function classifyStrippedFile(pkgName, relPath, baseName, insideRemovableDir, protectedFiles, hasTsRuntimeEntrypoint) {
  if (isProtectedPackageFile(pkgName, relPath, baseName, protectedFiles, hasTsRuntimeEntrypoint)) return null;
  if (insideRemovableDir) return 'docsAndTests';
  if (DOC_FILE_RE.test(baseName) || DOC_I18N_RE.test(baseName)) return 'docsAndTests';
  if (baseName.endsWith('.map')) return 'maps';
  if (DTS_RE.test(baseName)) return 'dts';
  if (!hasTsRuntimeEntrypoint && TS_SOURCE_RE.test(baseName)) return 'tsSources';
  return null;
}

function pruneEmptySubdirectories(pkgDir) {
  const clean = dir => {
    let entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === 'node_modules' || !entry.isDirectory()) continue;
      clean(path.join(dir, entry.name));
    }
    if (dir !== pkgDir && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
  };
  clean(pkgDir);
}

function assertNonNegativeInt(value, label) {
  assert(Number.isSafeInteger(value) && value >= 0, 'Invalid slimming integer: ' + label);
}

function validateSlimmingReceipt(receipt, lock) {
  assert(receipt && receipt.schema === SLIMMING_SCHEMA && receipt.platform === 'darwin' && receipt.arch === 'arm64', 'Invalid desktop slimming receipt');
  assert(lock && lock.packages && typeof lock.packages === 'object', 'Package lock is required to validate slimming receipt');
  assert(receipt.omittedPackages && typeof receipt.omittedPackages === 'object' && !Array.isArray(receipt.omittedPackages), 'Invalid omitted packages map');
  const omittedKeys = Object.keys(receipt.omittedPackages);
  assert.deepEqual(omittedKeys, [...omittedKeys].sort(), 'Omitted packages inventory must be sorted');
  let omittedFiles = 0, omittedBytes = 0;
  for (const [lockKey, info] of Object.entries(receipt.omittedPackages)) {
    assert(lockKey.startsWith('node_modules/') && !lockKey.split('/').some(p => !p || p === '.' || p === '..') && !lockKey.includes('\\'), 'Invalid omitted package path: ' + lockKey);
    const locked = lock.packages[lockKey];
    assert(locked && !locked.dev, 'Unexpected omitted package not in production lockfile: ' + lockKey);
    assert.equal(info.version, locked.version, 'Omitted package version mismatch: ' + lockKey);
    assert.equal(info.integrity, locked.integrity || '', 'Omitted package integrity mismatch: ' + lockKey);
    const pkgName = lockKeyPackageName(lockKey);
    assert(!isRequiredCorePackage(pkgName), 'Safeguard violation: required runtime core cannot be omitted: ' + pkgName);
    const chain = lockKeyChain(lockKey);
    assert(chain.some(isOmittedPackage), 'Unapproved omitted package in slimming receipt: ' + lockKey);
    if (info.category === 'nested') {
      const parentIndex = lockKey.lastIndexOf('/node_modules/');
      assert(parentIndex > 0, 'Invalid nested omitted package: ' + lockKey);
      const parentKey = lockKey.slice(0, parentIndex);
      assert(Object.hasOwn(receipt.omittedPackages, parentKey), 'Nested omitted package missing omitted parent: ' + lockKey);
    } else {
      assert.equal(info.category, classifyOmittedPackage(pkgName), 'Omitted package category mismatch: ' + lockKey);
    }
    assertNonNegativeInt(info.files, lockKey + '.files');
    assertNonNegativeInt(info.bytes, lockKey + '.bytes');
    omittedFiles += info.files;
    omittedBytes += info.bytes;
  }

  const stripped = receipt.strippedArtifacts;
  assert(stripped && stripped.categories && typeof stripped.categories === 'object', 'Invalid strippedArtifacts summary');
  assert.deepEqual(Object.keys(stripped.categories), [...SLIMMING_CATEGORIES], 'Unexpected stripped artifact categories');
  let sumFiles = 0, sumBytes = 0;
  for (const category of SLIMMING_CATEGORIES) {
    const row = stripped.categories[category];
    assert(row && typeof row === 'object', 'Missing category: ' + category);
    assertNonNegativeInt(row.files, category + '.files');
    assertNonNegativeInt(row.bytes, category + '.bytes');
    sumFiles += row.files;
    sumBytes += row.bytes;
  }
  assert.equal(stripped.totalFiles, sumFiles, 'Stripped artifact file count mismatch');
  assert.equal(stripped.totalBytes, sumBytes, 'Stripped artifact byte count mismatch');
  assert(/^[a-f0-9]{64}$/.test(stripped.manifestSha256 || ''), 'Invalid stripped artifacts digest');

  assert(Array.isArray(receipt.tsEntrypointPackages), 'tsEntrypointPackages must be an array');
  assert.deepEqual(receipt.tsEntrypointPackages, [...receipt.tsEntrypointPackages].sort(), 'tsEntrypointPackages must be sorted');
  for (const key of receipt.tsEntrypointPackages) assert(lock.packages[key] && !lock.packages[key].dev, 'Unexpected tsEntrypointPackage: ' + key);

  const summary = receipt.retainedSummary;
  assert(summary && typeof summary === 'object', 'Invalid retainedSummary');
  for (const field of ['beforeFiles', 'beforeBytes', 'afterFiles', 'afterBytes', 'savedFiles', 'savedBytes']) {
    assertNonNegativeInt(summary[field], field);
  }
  assert.equal(summary.savedFiles, omittedFiles + stripped.totalFiles, 'Slimming savedFiles mismatch');
  assert.equal(summary.savedBytes, omittedBytes + stripped.totalBytes, 'Slimming savedBytes mismatch');
  assert.equal(summary.beforeFiles - summary.savedFiles, summary.afterFiles, 'Slimming before/after file count mismatch');
  assert.equal(summary.beforeBytes - summary.savedBytes, summary.afterBytes, 'Slimming before/after byte count mismatch');
  assert(Array.isArray(summary.preservedCores), 'preservedCores must be an array');
  assert.deepEqual(summary.preservedCores, [...summary.preservedCores].sort(), 'preservedCores must be sorted');
  return receipt;
}

function trimSlimmedPayload(snapshotRoot, opts = {}) {
  const { dryRun = false, requireManagedSnapshot = !dryRun } = opts || {};
  const root = path.resolve(snapshotRoot);
  physical(root, '', true);
  if (!dryRun) {
    if (requireManagedSnapshot) {
      assert(/^openbot-src\./.test(path.basename(root)), 'Only a private managed source snapshot may be slimmed');
    }
    assert(!fs.existsSync(path.join(root, '.git')) && !fs.existsSync(path.join(root, 'node_modules/electron')), 'Refuse slimming a development checkout');
    assert(!fs.existsSync(path.join(root, SLIMMING_RECEIPT)), 'Snapshot was already slimmed');
  }
  const lock = JSON.parse(fs.readFileSync(physical(root, 'package-lock.json'), 'utf8'));
  assert(lock && lock.packages && typeof lock.packages === 'object', 'Missing packages in package-lock.json');

  for (const core of REQUIRED_CORE_PACKAGES) {
    assert(!isOmittedPackage(core), 'Safeguard violation: core package matched omitted policy: ' + core);
  }

  const prodEntries = Object.entries(lock.packages)
    .filter(([lockKey, locked]) => lockKey && !locked.dev)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  const omittedPackages = {};
  const omittedDirsToRemove = [];
  const omittedLockSet = new Set();

  for (const [lockKey, locked] of prodEntries) {
    const pkgName = lockKeyPackageName(lockKey);
    const chain = lockKeyChain(lockKey);
    const ownCategory = classifyOmittedPackage(pkgName);
    const ancestorOmitted = chain.slice(0, -1).some(isOmittedPackage);
    if (!ownCategory && !ancestorOmitted) continue;
    assert(!isRequiredCorePackage(pkgName), 'Safeguard violation: required core package in omitted subtree: ' + lockKey);

    omittedLockSet.add(lockKey);
    const pkgDir = path.join(root, lockKey);
    if (!fs.existsSync(pkgDir)) continue;
    physical(root, lockKey, true);
    let files = 0, bytes = 0;
    walkPackageTree(pkgDir, lockKey, new Set(), (_abs, _rel, _base, size) => { files++; bytes += size; }, () => false);
    omittedPackages[lockKey] = {
      version: locked.version,
      integrity: locked.integrity || '',
      files,
      bytes,
      category: ownCategory || 'nested',
    };
    if (!ancestorOmitted) omittedDirsToRemove.push(pkgDir);
  }

  const categories = Object.fromEntries(SLIMMING_CATEGORIES.map(c => [c, { files: 0, bytes: 0 }]));
  const strippedManifest = [];
  const filesToDelete = [];
  const dirsToPruneEmpty = [];
  const tsEntrypointPackages = [];
  const preservedCores = new Set();
  let beforeFiles = 0, beforeBytes = 0, afterFiles = 0, afterBytes = 0;

  for (const [, info] of Object.entries(omittedPackages)) {
    beforeFiles += info.files;
    beforeBytes += info.bytes;
  }

  for (const [lockKey, locked] of prodEntries) {
    if (omittedLockSet.has(lockKey)) continue;
    const pkgDir = path.join(root, lockKey);
    if (!fs.existsSync(pkgDir)) {
      assert(locked.optional, 'Missing required production dependency: ' + lockKey);
      continue;
    }
    physical(root, lockKey, true);
    const pkgName = lockKeyPackageName(lockKey);
    const pkgJson = JSON.parse(fs.readFileSync(physical(root, lockKey + '/package.json'), 'utf8'));
    assert.equal(pkgJson.version, locked.version, 'Production dependency version mismatch: ' + lockKey);
    if (isRequiredCorePackage(pkgName)) preservedCores.add(pkgName);

    const isLegacyPinned = lockKey === 'node_modules/' + pkgName && Object.hasOwn(PACKAGES, pkgName);
    if (isLegacyPinned) {
      walkPackageTree(pkgDir, lockKey, new Set(), (_abs, _rel, _base, size) => {
        beforeFiles++; beforeBytes += size;
        afterFiles++; afterBytes += size;
      }, () => false);
      continue;
    }

    const { hasTsRuntimeEntrypoint, protectedFiles } = analyzePackageEntrypoints(pkgJson);
    if (hasTsRuntimeEntrypoint) tsEntrypointPackages.push(lockKey);

    let pkgStripped = 0;
    const removableDirCheck = (absDir, relDir, dirName, protectedSet) => {
      for (const pf of protectedSet) {
        if (pf === relDir || pf.startsWith(relDir + '/')) return false;
      }
      if (REMOVABLE_TEST_DIR_RE.test(dirName)) {
        return true;
      }
      if (REMOVABLE_DOC_DIR_RE.test(dirName)) {
        if (/^doc$/i.test(dirName)) {
          if (relDir === 'dist/doc' || relDir.startsWith('dist/') || relDir === 'browser/dist/doc' || relDir.startsWith('browser/')) {
            return false;
          }
          if (directoryHasRuntimeCode(absDir, protectedSet, relDir)) return false;
        }
        return true;
      }
      return false;
    };

    walkPackageTree(pkgDir, lockKey, protectedFiles, (absPath, relPath, baseName, size, insideRemovableDir) => {
      beforeFiles++; beforeBytes += size;
      const category = classifyStrippedFile(pkgName, relPath, baseName, insideRemovableDir, protectedFiles, hasTsRuntimeEntrypoint);
      if (category) {
        pkgStripped++;
        categories[category].files++;
        categories[category].bytes += size;
        strippedManifest.push([lockKey + '/' + relPath, size, category]);
        filesToDelete.push(absPath);
      } else {
        afterFiles++; afterBytes += size;
      }
    }, removableDirCheck);
    if (pkgStripped > 0) dirsToPruneEmpty.push(pkgDir);
  }

  const filesToDeleteSet = new Set(filesToDelete);
  for (const [core, requiredFiles] of Object.entries(REQUIRED_CORE_ENTRYPOINTS)) {
    const lockKey = 'node_modules/' + core;
    if (!lock.packages[lockKey] || lock.packages[lockKey].dev) continue;
    assert(preservedCores.has(core), 'Safeguard violation: missing required runtime core: ' + core);
    for (const rel of requiredFiles) {
      const targetRel = lockKey + '/' + rel;
      assert(!filesToDeleteSet.has(path.join(root, targetRel)), 'Safeguard violation: cannot strip required core entrypoint: ' + targetRel);
      physical(root, targetRel);
    }
  }

  strippedManifest.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const totalStrippedFiles = SLIMMING_CATEGORIES.reduce((sum, c) => sum + categories[c].files, 0);
  const totalStrippedBytes = SLIMMING_CATEGORIES.reduce((sum, c) => sum + categories[c].bytes, 0);
  const omittedFilesTotal = Object.values(omittedPackages).reduce((sum, row) => sum + row.files, 0);
  const omittedBytesTotal = Object.values(omittedPackages).reduce((sum, row) => sum + row.bytes, 0);

  const receipt = {
    schema: SLIMMING_SCHEMA,
    platform: 'darwin',
    arch: 'arm64',
    dryRun: Boolean(dryRun),
    omittedPackages: Object.fromEntries(Object.entries(omittedPackages).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
    strippedArtifacts: {
      categories,
      totalFiles: totalStrippedFiles,
      totalBytes: totalStrippedBytes,
      manifestSha256: hash(JSON.stringify(strippedManifest)),
    },
    tsEntrypointPackages: [...tsEntrypointPackages].sort(),
    retainedSummary: {
      beforeFiles,
      beforeBytes,
      afterFiles,
      afterBytes,
      savedFiles: omittedFilesTotal + totalStrippedFiles,
      savedBytes: omittedBytesTotal + totalStrippedBytes,
      preservedCores: [...preservedCores].sort(),
    },
  };

  validateSlimmingReceipt(receipt, lock);

  if (!dryRun) {
    for (const dir of omittedDirsToRemove) fs.rmSync(dir, { recursive: true, force: false });
    for (const file of filesToDelete) fs.unlinkSync(file);
    for (const pkgDir of dirsToPruneEmpty) {
      if (fs.existsSync(pkgDir)) pruneEmptySubdirectories(pkgDir);
    }
    fs.writeFileSync(path.join(root, SLIMMING_RECEIPT), JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx' });
  }

  return receipt;
}

function verifySlimmedDistribution(receipt, lock, productionFiles, entries = [], physicalRoot) {
  validateSlimmingReceipt(receipt, lock);
  assert(!entries.includes(SLIMMING_RECEIPT), 'Raw desktop slimming receipt must not ship');

  const omittedKeys = Object.keys(receipt.omittedPackages);
  const allEntrySet = new Set(entries);
  const tsEntrypointSet = new Set(receipt.tsEntrypointPackages);
  const productionKeys = Object.keys(productionFiles);

  for (const omittedKey of omittedKeys) {
    const prefix = omittedKey + '/';
    assert(!productionKeys.some(file => file === omittedKey || file.startsWith(prefix)), 'Omitted slimmed package remains in production inventory: ' + omittedKey);
    assert(!entries.some(file => file === omittedKey || file.startsWith(prefix)), 'Omitted slimmed package remains in ASAR: ' + omittedKey);
    if (physicalRoot) {
      let exists = true;
      try { fs.lstatSync(path.join(physicalRoot, omittedKey)); } catch (err) { if (err.code !== 'ENOENT') throw err; exists = false; }
      assert(!exists, 'Omitted slimmed package remains on disk: ' + omittedKey);
    }
  }

  // Verify no non-optional package matching OMITTED_PACKAGE_PATTERNS slipped into distribution without omission.
  for (const [lockKey, locked] of Object.entries(lock.packages)) {
    if (!lockKey || locked.dev || locked.optional) continue;
    const chain = lockKeyChain(lockKey);
    if (chain.some(isOmittedPackage)) {
      assert(Object.hasOwn(receipt.omittedPackages, lockKey), 'Unrecorded omitted production package: ' + lockKey);
    }
  }

  // Check every retained production file is free of stripped runtime-unused artifacts.
  const prodPkgSet = new Set(
    Object.keys(lock.packages)
      .filter(k => k.startsWith('node_modules/') && !lock.packages[k].dev)
      .sort((a, b) => b.length - a.length)
  );
  const owningLockKey = file => {
    for (const key of prodPkgSet) {
      if (file.startsWith(key + '/')) return key;
    }
    return null;
  };

  for (const file of productionKeys) {
    if (!file.startsWith('node_modules/')) continue;
    const owner = owningLockKey(file);
    if (!owner) continue;
    const pkgName = lockKeyPackageName(owner);
    if (owner === 'node_modules/' + pkgName && Object.hasOwn(PACKAGES, pkgName)) continue;
    const rel = file.slice(owner.length + 1);
    const baseName = path.posix.basename(rel);
    if (LICENSE_FILE_RE.test(baseName)) continue;
    if (pkgName === '@trycua/cua-driver' && rel.startsWith('dist/')) continue;
    assert(!baseName.endsWith('.map'), 'Unstripped source/type map remains in distribution: ' + file);
    assert(!DTS_RE.test(baseName), 'Unstripped declaration file remains in distribution: ' + file);
    if (TS_SOURCE_RE.test(baseName) && !tsEntrypointSet.has(owner)) {
      assert.fail('Unstripped TypeScript source remains in distribution: ' + file);
    }
    assert(!DOC_FILE_RE.test(baseName) && !DOC_I18N_RE.test(baseName), 'Unstripped documentation file remains in distribution: ' + file);
    const dirSegments = rel.split('/').slice(0, -1);
    assert(!dirSegments.some(seg => REMOVABLE_TEST_DIR_RE.test(seg) || /^docs$/i.test(seg)), 'Unstripped docs/test directory artifact remains in distribution: ' + file);
  }

  // Also ensure any TS entrypoint whitelisted in the receipt truly declares a .ts runtime entrypoint in package.json.
  if (physicalRoot) {
    for (const key of receipt.tsEntrypointPackages) {
      const pjPath = path.join(physicalRoot, key, 'package.json');
      if (fs.existsSync(pjPath)) {
        const pj = JSON.parse(fs.readFileSync(pjPath, 'utf8'));
        assert(packageHasTsRuntimeEntrypoint(pj), 'Forged tsEntrypointPackage without runtime .ts entrypoint: ' + key);
      }
    }
  }

  // Safeguard: verify all required runtime cores present in lockfile remain intact in productionFiles.
  for (const [lockKey, locked] of Object.entries(lock.packages)) {
    if (!lockKey || locked.dev || locked.optional || !lockKey.startsWith('node_modules/')) continue;
    const pkgName = lockKeyPackageName(lockKey);
    if (lockKey === 'node_modules/' + pkgName && isRequiredCorePackage(pkgName)) {
      assert(productionFiles[lockKey + '/package.json'], 'Required runtime core package missing from distribution: ' + pkgName);
    }
  }
  for (const [core, requiredFiles] of Object.entries(REQUIRED_CORE_ENTRYPOINTS)) {
    const lockKey = 'node_modules/' + core;
    if (!lock.packages[lockKey] || lock.packages[lockKey].dev || lock.packages[lockKey].optional) continue;
    for (const rel of requiredFiles) {
      assert(productionFiles[lockKey + '/' + rel], 'Required runtime core entrypoint missing from distribution: ' + lockKey + '/' + rel);
    }
  }

  // Ensure no leftover directory check false positive; also check ASAR entries don't hold forbidden file paths.
  for (const file of allEntrySet) {
    if (!file.startsWith('node_modules/')) continue;
    if (file.endsWith('.map') || DTS_RE.test(file)) {
      const owner = owningLockKey(file);
      if (owner) {
        const pkgName = lockKeyPackageName(owner);
        const rel = file.slice(owner.length + 1);
        if (!(owner === 'node_modules/' + pkgName && Object.hasOwn(PACKAGES, pkgName)) && !(pkgName === '@trycua/cua-driver' && rel.startsWith('dist/'))) {
          assert(productionFiles[file], 'Unexpected unstripped ASAR artifact entry: ' + file);
        }
      }
    }
  }

  return {
    schema: receipt.schema,
    omittedPackages: omittedKeys.length,
    ...receipt.retainedSummary,
  };
}

function pruneDesktopPayload(snapshotRoot, opts = {}) {
  const { requireLegacyPrune = false, skipLegacyPrune = false, ...slimmingOpts } = opts || {};
  const root = path.resolve(snapshotRoot);
  let pruning = null;
  if (!skipLegacyPrune) {
    const hasLegacyPackages = Object.keys(PACKAGES).every(name => fs.existsSync(path.join(root, 'node_modules', name)));
    if (hasLegacyPackages || requireLegacyPrune) {
      pruning = trimSnapshot(root);
    }
  }
  const slimming = trimSlimmedPayload(root, slimmingOpts);
  const legacySavedFiles = pruning
    ? Object.values(PACKAGES).flatMap(policy => policy.directories).reduce((sum, [, count]) => sum + count, 0)
    : 0;
  const legacySavedBytes = pruning
    ? Object.values(PACKAGES).flatMap(policy => policy.directories).reduce((sum, [, , bytes]) => sum + bytes, 0)
    : 0;
  return {
    pruning,
    slimming,
    totalSavedFiles: legacySavedFiles + slimming.retainedSummary.savedFiles,
    totalSavedBytes: legacySavedBytes + slimming.retainedSummary.savedBytes,
  };
}

module.exports = {
  RECEIPT,
  SLIMMING_RECEIPT,
  SLIMMING_SCHEMA,
  PACKAGES,
  OMITTED_PACKAGE_PATTERNS,
  REQUIRED_CORE_PACKAGES,
  REQUIRED_CORE_PATTERNS,
  REQUIRED_CORE_ENTRYPOINTS,
  isOmittedPackage,
  isRequiredCorePackage,
  packageHasTsRuntimeEntrypoint,
  trimSnapshot,
  validateReceipt,
  verifyPrunedDistribution,
  trimSlimmedPayload,
  validateSlimmingReceipt,
  verifySlimmedDistribution,
  pruneDesktopPayload,
};
