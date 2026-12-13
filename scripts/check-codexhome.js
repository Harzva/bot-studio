'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
function check(root = path.resolve(__dirname, '..')) {
  const dir = path.join(root, 'vendor/codexhome-manager');
  const provenance = JSON.parse(fs.readFileSync(path.join(dir, 'PROVENANCE.json'), 'utf8'));
  assert.equal(provenance.repository, 'https://github.com/Harzva/codexhome-manager');
  assert.equal(provenance.commit, '17d3d2b960a82f523137d5f61d54a00d084176c1');
  assert.equal(provenance.binary, 'bin/darwin-arm64/codexhome');
  const file = path.join(dir, provenance.binary), info = fs.lstatSync(file);
  assert(info.isFile() && !info.isSymbolicLink() && (info.mode & 0o111));
  const sha256 = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  assert.equal(sha256, provenance.sha256, 'Bundled CodexHome CLI differs from its reviewed provenance');
  for (const name of ['LICENSE', 'Cargo.lock', 'DEPENDENCIES.json', 'THIRD_PARTY_LICENSES.txt']) assert(fs.statSync(path.join(dir, name)).size > 0, name);
  return { ok: true, version: provenance.version, commit: provenance.commit, sha256 };
}
if (require.main === module) console.log(JSON.stringify(check()));
module.exports = { check };
