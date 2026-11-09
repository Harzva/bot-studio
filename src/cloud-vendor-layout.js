'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { hash } = require('./build-fingerprint');

const VENDOR_LAYOUT = 'vendor-layout.json';
const VENDOR_SOURCE = 'app-root/vendor';
const CUA_BINARY = 'vendor/cua-driver/cua-driver';
const CUA_PIN = 'vendor/cua-driver/PROVENANCE.json';

function fileStat(file) {
  try { return fs.lstatSync(file); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function requireLocalArchives(pkg, lock, files) {
  const verify = value => {
    if (typeof value !== 'string' || !/^file:/i.test(value)) return;
    const name = value.slice('file:'.length);
    if (!value.startsWith('file:vendor/') ||
        !name.split('/').every(part => /^[A-Za-z0-9._-]+$/.test(part) && part !== '.' && part !== '..') ||
        !name.endsWith('.tgz') || !Object.hasOwn(files, name)) {
      throw new Error('Missing or invalid file:vendor archive: ' + name);
    }
  };
  for (const entry of [pkg, ...Object.values(lock.packages || {})]) {
    verify(entry.resolved);
    for (const section of ['dependencies', 'optionalDependencies', 'peerDependencies', 'devDependencies']) {
      for (const value of Object.values(entry[section] || {})) verify(value);
    }
  }
}

// The managed Mac build prepares the official executable, which is absent in
// Git. Keep the required inventory reproducible in both layouts. If available,
// include the same pinned executable in the payload as previous builds did.
function inventoryVendor(root, pkg, lock, onFile = () => {}) {
  const files = Object.create(null);
  let cuaPin;
  function visit(name) {
    const file = path.join(root, name), stat = fileStat(file);
    if (!stat) throw new Error('Missing vendor resource: ' + name);
    if (stat.isSymbolicLink()) throw new Error('Bundled vendor resources cannot be symbolic links: ' + name);
    if (stat.isDirectory()) {
      if (name === CUA_BINARY) throw new Error('Expected a regular vendor executable: ' + name);
      for (const child of fs.readdirSync(file).sort()) visit(path.posix.join(name, child));
      return;
    }
    if (!stat.isFile() || name === 'vendor') throw new Error('Unsupported vendor resource: ' + name);
    const bytes = fs.readFileSync(file), digest = hash(bytes);
    if (name === CUA_PIN) cuaPin = bytes;
    files[name] = digest;
    onFile(name, bytes, digest);
  }
  visit('vendor');
  requireLocalArchives(pkg, lock, files);
  if (Object.hasOwn(files, CUA_BINARY)) {
    if (!cuaPin || JSON.parse(cuaPin).binarySha256 !== files[CUA_BINARY]) {
      throw new Error('Prepared vendor executable differs from its CUA pin: ' + CUA_BINARY);
    }
    delete files[CUA_BINARY];
  }
  return { schema: 1, vendor: VENDOR_SOURCE, fileCount: Object.keys(files).length, vendorSha256: hash(JSON.stringify(files)) };
}

function readVendorLayout(resources) {
  const marker = path.join(resources, VENDOR_LAYOUT);
  if (!fileStat(resources)?.isDirectory() || !fileStat(marker)?.isFile()) {
    throw new Error('Missing or invalid ' + VENDOR_LAYOUT);
  }
  const layout = JSON.parse(fs.readFileSync(marker, 'utf8'));
  if (layout?.schema !== 1 || layout.vendor !== VENDOR_SOURCE) throw new Error('Unsupported cloud vendor layout');
  if (fileStat(path.join(resources, 'vendor'))) throw new Error('Unexpected legacy cloud vendor mirror');
  return layout;
}

module.exports = { VENDOR_LAYOUT, inventoryVendor, readVendorLayout };
