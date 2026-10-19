'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const root = path.resolve(__dirname, '..');
const DESKTOP_PATHS = Object.freeze(['main.js', 'preload.js', 'package.json', 'package-lock.json', 'LICENSE', 'THIRD_PARTY_LICENSES.txt', 'src', 'renderer', 'node', 'cloud-resources']);
const NODE_PATHS = Object.freeze(['package.json', 'package-lock.json', 'src', 'node']);
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

// Desktop's input order and aggregate are the existing build-manifest format.
// Node bundles have a deliberately separate scope: they contain no renderer or
// desktop entrypoint and their digest must not be compared as the same tree.
function fingerprint(base = root, kind = 'desktop', { rejectSymlinks = false } = {}) {
  const paths = kind === 'desktop' ? DESKTOP_PATHS : kind === 'node' ? NODE_PATHS : null;
  if (!paths) throw new Error('Unsupported source fingerprint scope');
  const files = {};
  const visit = name => {
    const target = path.join(base, name);
    const stat = rejectSymlinks ? fs.lstatSync(target) : fs.statSync(target);
    if (rejectSymlinks && stat.isSymbolicLink()) throw new Error('Source fingerprint cannot follow a symbolic link');
    if (stat.isDirectory()) fs.readdirSync(target).sort().forEach(child => visit(name + '/' + child));
    else files[name] = hash(fs.readFileSync(target));
  };
  paths.forEach(visit);
  return { files, sourceSha256: hash(JSON.stringify(files)) };
}

module.exports = { fingerprint, hash };
