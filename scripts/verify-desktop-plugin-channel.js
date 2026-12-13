'use strict';

// Offline verification for the exact upload directory. No private keys,
// network calls, plugin execution or writes to the installed user's store.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const semver = require('semver');
const { isDeepStrictEqual } = require('node:util');
const { canonical, verifyCatalog, MAX_DATA_BYTES } = require('../src/desktop-plugin-contract');
const { listOptionalUiPluginPacks } = require('../src/optional-runtime-packs');

const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const checksumName = 'SHA256SUMS.txt';
const root = path.resolve(__dirname, '..');

function readFile(directory, name, max) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name)) throw Error('Unsafe plugin asset name');
  const file = path.join(directory, name);
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > max || fs.realpathSync(file) !== file) throw Error('Invalid plugin asset: ' + name);
  return fs.readFileSync(file);
}

function verifyDesktopPluginChannel(directory, {
  trust = require('../src/desktop-plugin-trust.json'),
  runtime = require('../src/optional-runtime-packs-release.json'),
  plugins = path.join(root, 'plugins'),
  uiPacks = listOptionalUiPluginPacks(),
} = {}) {
  const folder = fs.realpathSync(directory);
  const files = new Set(fs.readdirSync(folder));
  const sums = new Map();
  const include = (name, bytes) => {
    if (sums.has(name)) throw Error('Duplicate plugin asset: ' + name);
    sums.set(name, sha(bytes));
  };
  const checkPackage = (name, size, digest) => {
    const buffer = readFile(folder, name, size);
    if (buffer.length !== size || sha(buffer) !== digest) throw Error('Pinned archive mismatch: ' + name);
    include(name, buffer);
  };
  const catalogs = [], releases = [], approved = new Set();
  const candidates = fs.readdirSync(plugins).filter(id => fs.existsSync(path.join(plugins, id, 'desktop-plugin.json')));
  if (!candidates.length || !trust.catalogs.length) throw Error('Empty plugin release');
  const prefix = 'https://github.com/' + runtime.repository + '/releases/';
  for (const channel of trust.catalogs) {
    const name = path.basename(channel.url);
    if (channel.url !== prefix + 'latest/download/' + name) throw Error('Unexpected catalog source: ' + name);
    const bytes = readFile(folder, name, MAX_DATA_BYTES);
    include(name, bytes);
    const { checkpoint, releases: versions, catalog } = verifyCatalog(JSON.parse(bytes), trust);
    if (checkpoint.publisher !== channel.publisher || checkpoint.channel !== channel.channel) {
      throw Error('Catalog identity mismatch: ' + name);
    }
    catalogs.push({ name, ...checkpoint, expiresAt: catalog.payload.expiresAt, sha256: sha(bytes) });
    for (const { manifest, packageName, artifact } of versions) {
      const { id, version } = manifest;
      if (!candidates.includes(id)) throw Error('No reviewed source for ' + id);
      const dir = path.join(plugins, id);
      const local = JSON.parse(readFile(dir, 'desktop-plugin.json', MAX_DATA_BYTES));
      const pkg = JSON.parse(readFile(dir, 'package.json', MAX_DATA_BYTES));
      const current = version === local.version;
      if (semver.gt(version, local.version)) throw Error('Catalog ahead of reviewed source for ' + id);
      const archive = path.basename(artifact.url);
      // Historical releases retain their original immutable URLs. A compatibility
      // archive copied forward must still match that release's signed bytes.
      if (current || files.has(archive)) checkPackage(archive, artifact.bytes, artifact.sha256);
      if (!current) continue;
      if (approved.has(id) || pkg.name !== packageName || pkg.version !== version ||
          canonical(local) !== canonical(manifest) || !artifact.url.startsWith(prefix + 'download/')) {
        throw Error('Reviewed plugin identity mismatch: ' + id);
      }
      approved.add(id);
      releases.push({ id, version, publisher: channel.publisher, archive, sha256: artifact.sha256,
        bundleSha256: artifact.bundleSha256 });
    }
  }
  for (const id of candidates) if (!approved.has(id)) throw Error('Missing signed release for ' + id);

  const runtimeName = 'optional-runtime-packs-release.json';
  const indexName = 'optional-runtime-packs-catalog.json';
  for (const [name, expected] of [[runtimeName, runtime], [indexName, { ...runtime, uiPluginPacks: uiPacks }]]) {
    const bytes = readFile(folder, name, MAX_DATA_BYTES);
    if (!isDeepStrictEqual(JSON.parse(bytes), expected)) throw Error('Optional runtime metadata mismatch: ' + name);
    include(name, bytes);
  }
  for (const pack of Object.values(runtime.packs)) {
    checkPackage(pack.archiveName, pack.archiveBytes, pack.archiveSha256);
  }
  for (const file of files) {
    if (!sums.has(file) && file !== checksumName) throw Error('Unexpected upload file: ' + file);
  }
  const expected = [...sums.keys()].sort().map(name => sums.get(name) + '  ' + name + '\n').join('');
  const checksums = readFile(folder, checksumName, MAX_DATA_BYTES);
  if (!checksums.equals(Buffer.from(expected))) throw Error('Plugin upload checksum list mismatch');
  return { catalogs, releases, runtimePacks: Object.keys(runtime.packs), files: files.size, checksumsSha256: sha(checksums) };
}

if (require.main === module) {
  try {
    if (process.argv.length !== 3) throw Error('Usage: node scripts/verify-desktop-plugin-channel.js UPLOAD_DIRECTORY');
    console.log(JSON.stringify(verifyDesktopPluginChannel(process.argv[2]), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
module.exports = { verifyDesktopPluginChannel };
