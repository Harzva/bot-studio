'use strict';

// Release rehearsal only. The expected manifest digest must come from the
// reviewed build, not from the candidate at launch time.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const REQUIRED = [
  'package.json',
  'web-replica/bin/botstudio-web.js',
  'web-replica/server/runtime-facade.js',
  'web-replica/public/index.html',
  'web-replica/public/styles/layout.css',
  'web-replica/public/core/app.js',
  'web-replica/public/native-handoff.html',
  'web-replica/public/core/native-handoff-preview.js'
];
const validSha = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const hash = (buffer) => createHash('sha256').update(buffer).digest('hex');
const fail = (reason, entry) => { throw new Error(entry ? reason + ': ' + entry : reason); };
function safeRelative(entry) {
  return entry && !entry.startsWith('/') && !/[\\\\\u0000-\u001f\u007f]/.test(entry) &&
    entry.split('/').every((name) => name && name !== '.' && name !== '..');
}
function verifyWebCandidate(candidate, manifest, expectedSha) {
  const root = path.resolve(candidate);
  const manifestPath = path.resolve(manifest);
  if (!validSha(expectedSha)) fail('Expected manifest SHA-256 required');
  if (!fs.lstatSync(root).isDirectory() || fs.realpathSync(root) !== root) fail('Invalid candidate root');
  const meta = fs.lstatSync(manifestPath);
  if (!meta.isFile() || meta.size > 2 * 1024 * 1024 || fs.realpathSync(manifestPath) !== manifestPath) fail('Invalid manifest file');
  const bytes = fs.readFileSync(manifestPath);
  if (hash(bytes) !== expectedSha) fail('Manifest digest mismatch');
  const envelope = JSON.parse(bytes);
  const expected = envelope?.manifest;
  if (!expected || typeof expected !== 'object' || Array.isArray(expected)) fail('Invalid manifest entries');
  for (const entry of REQUIRED) if (!Object.hasOwn(expected, entry)) fail('Missing required manifest entry', entry);
  const entries = Object.entries(expected);
  if (entries.length > 20000 || entries.some(([entry, digest]) => !safeRelative(entry) || !validSha(digest))) {
    fail('Invalid manifest entry');
  }
  const found = new Set();
  let visited = 0;
  const walk = (directory, prefix) => {
    for (const file of fs.readdirSync(directory, { withFileTypes: true })) {
      if (++visited > 40000) fail('Candidate exceeds verification limit');
      const key = prefix ? prefix + '/' + file.name : file.name;
      const actual = path.join(directory, file.name);
      if (!safeRelative(key) || file.isSymbolicLink()) fail('Unsupported candidate entry', JSON.stringify(key));
      if (file.isDirectory()) { walk(actual, key); continue; }
      if (!file.isFile() || !Object.hasOwn(expected, key)) fail('Unexpected candidate entry', key);
      if (hash(fs.readFileSync(actual)) !== expected[key]) fail('Candidate digest mismatch', key);
      found.add(key);
    }
  };
  walk(root, '');
  for (const [key] of entries) if (!found.has(key)) fail('Candidate file missing', key);
  return { files: found.size, manifestSha256: expectedSha };
}

if (require.main === module) {
  try {
    if (process.argv.length !== 5) fail('Usage: verify-web-candidate.js candidate-root manifest expected-sha256');
    const result = verifyWebCandidate(...process.argv.slice(2));
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch (error) {
    process.stderr.write('[web-candidate] ' + error.message + '\n');
    process.exitCode = 1;
  }
}
module.exports = { verifyWebCandidate, REQUIRED };
