'use strict';

// The editable market lives in the multiplatform project. Desktop ships a
// deterministic, public-only snapshot; no workstation path is needed at runtime.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const target = path.resolve(__dirname, '../vendor/fleet-market');
const groups = ['src', 'templates', 'bundles', 'connectors', 'registry'];
const serverFiles = ['app', 'auth', 'catalogue', 'connections', 'oauth-tokens', 'sessions', 'store', 'views'];
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function filesIn(root) {
  const result = [];
  function walk(relative) {
    const stat = fs.lstatSync(path.join(root, relative));
    if (stat.isSymbolicLink()) throw new Error('Market snapshot cannot include symlinks: ' + relative);
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(path.join(root, relative)).sort()) walk(path.join(relative, name));
    } else if (stat.isFile()) result.push(relative.split(path.sep).join('/'));
  }
  for (const group of groups) walk(group);
  for (const name of serverFiles) {
    const file = 'server/' + name + '.mjs';
    result.push(file);
  }
  result.push('keys/official.public.json', 'revoked.json');
  return result.sort();
}

function snapshot(root) {
  const files = {};
  for (const name of filesIn(root)) {
    if (!/\.(mjs|json)$/.test(name) || /(?:private|accounts|secrets|\.cache)/i.test(name)) {
      throw new Error('Unexpected market resource: ' + name);
    }
    const file = path.join(root, name);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Market resources must be regular files: ' + name);
    const bytes = fs.readFileSync(file);
    // Source contains the words PRIVATE KEY in a leak scanner; only reject a
    // complete PEM envelope, not the scanner's own detection expression.
    if (/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]+?-----END/.test(bytes.toString('utf8'))) {
      throw new Error('Private key material must never enter a desktop artifact');
    }
    files[name] = digest(bytes);
  }
  return { schema: 'openbot.market.snapshot/1', source: 'openbot-multiplatform-start/market',
    files, sha256: digest(JSON.stringify(files)) };
}

function check(root = target) {
  const expected = JSON.parse(fs.readFileSync(path.join(root, 'snapshot.json'), 'utf8'));
  const actual = snapshot(root);
  if (JSON.stringify(expected) !== JSON.stringify(actual)) throw new Error('Bundled market snapshot is stale or changed');
  // Do not allow an unlisted extra file, especially a copied signing key.
  const expectedFiles = new Set([...Object.keys(actual.files), 'snapshot.json']);
  function visit(relative = '') {
    for (const entry of fs.readdirSync(path.join(root, relative), { withFileTypes: true })) {
      const file = relative ? relative + '/' + entry.name : entry.name;
      if (entry.isDirectory()) visit(file);
      else if (!entry.isFile() || !expectedFiles.has(file)) throw new Error('Unlisted market resource: ' + file);
    }
  }
  visit();
  return { ok: true, files: Object.keys(actual.files).length, sha256: actual.sha256 };
}

if (require.main === module) {
  const sourceArg = process.argv.find(arg => arg.startsWith('--source='));
  const source = sourceArg ? path.resolve(sourceArg.slice('--source='.length)) : null;
  if (process.argv.includes('--check')) {
    const result = check();
    if (source && snapshot(source).sha256 !== result.sha256) throw new Error('Desktop snapshot differs from the editable market');
    console.log(JSON.stringify(result));
  } else {
    if (!source) throw new Error('Use --source=<market directory> to refresh; use --check during builds');
    const manifest = snapshot(source);
    // Refuse stale leftovers rather than recursively deleting an unknown tree.
    if (fs.existsSync(target)) check();
    for (const name of Object.keys(manifest.files)) {
      const dest = path.join(target, name);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(path.join(source, name), dest);
    }
    fs.writeFileSync(path.join(target, 'snapshot.json'), JSON.stringify(manifest, null, 2) + '\n');
    console.log(JSON.stringify(check()));
  }
}

module.exports = { check, snapshot };
