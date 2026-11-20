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

module.exports = { RECEIPT, PACKAGES, trimSnapshot, validateReceipt, verifyPrunedDistribution };
