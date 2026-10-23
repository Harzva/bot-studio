'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { candidateApp, identityFile, evidenceRoot, sourceRoot, validateFullIntegrationCandidate: validate } = require('./full-integration-candidate-helper');
const output = evidenceRoot + '/package-admission';
// Deliberately no successful ASAR fixture: these tests must fail before package
// reads, hashing or launch. Real success requires the round's actual built App.
function fixture() {
  const identity = { sourceRoot, candidateApp, version: 'unknown-version', sourceSha256: 'a'.repeat(64), asarSha256: 'b'.repeat(64), uiProtectedSha256: 'c'.repeat(64) };
  const links = new Set(), foreign = new Set(), wrongTypes = new Set(), absent = new Set();
  const identityStat = { mode: 0o100600, uid: process.getuid(), nlink: 1, size: 500 };
  let reads = 0;
  const io = {
    lstatSync(file) {
      if (absent.has(file)) throw Object.assign(Error('missing path'), { code: 'ENOENT' });
      const isFile = file === identityFile;
      return { mode: 0o40700, uid: foreign.has(file) ? process.getuid() + 1 : process.getuid(), nlink: 1, size: 500,
        ...(isFile ? identityStat : {}), isSymbolicLink: () => links.has(file),
        isDirectory: () => !isFile && !wrongTypes.has(file), isFile: () => isFile && !wrongTypes.has(file) };
    },
    realpathSync(file) { return links.has(file) ? '/elsewhere' : file; },
    readFileSync(file) {
      reads++;
      if (file === identityFile) return JSON.stringify(identity);
      if (file === sourceRoot + '/package.json') return JSON.stringify({ version: 'real-version' });
      throw Error('must reject before reading package bytes: ' + file);
    }
  };
  return { identity, identityStat, links, foreign, wrongTypes, absent, io, reads: () => reads };
}
test('canonical Apps, unknown candidates and aliases are never admitted or read', () => {
  const f = fixture();
  for (const candidate of [undefined, '', path.join(os.homedir(), 'Applications', 'OpenBot.app'), '/Applications/OpenBot.app', '/tmp/OpenBot.app', '/private/tmp/any/OpenBot.app', candidateApp + '/', candidateApp.replace('/candidate/', '/candidate/./'), candidateApp.replace('/candidate/', '/other/'), candidateApp + '-other']) {
    assert.equal(validate(candidate, output, sourceRoot, f.io), false);
  }
  assert.equal(f.reads(), 0);
});
test('candidate cannot bind to another source checkout', () => {
  for (const root of ['/tmp/source', sourceRoot + '/', path.dirname(sourceRoot), undefined]) {
    if (root === undefined) continue; // omitted root intentionally uses fixed default
    assert.throws(() => validate(candidateApp, output, root, fixture().io), /fixed source checkout/);
  }
});
test('evidence must stay within fixed normalized round directory', () => {
  for (const out of [undefined, '/tmp/out', evidenceRoot + '-other/out', evidenceRoot + '/../other', 'relative/out', output + '/']) {
    assert.throws(() => validate(candidateApp, out, sourceRoot, fixture().io), /output|evidence/);
  }
});
test('rejects symlinks in candidate, identity, source, mount and output ancestry', () => {
  for (const link of ['/Users', path.dirname(candidateApp), candidateApp, identityFile, sourceRoot, '/Volumes/酷狼', '/Volumes/酷狼/Benchmark', evidenceRoot, output]) {
    const f = fixture(); f.links.add(link);
    assert.throws(() => validate(candidateApp, output, sourceRoot, f.io), /symlinks or aliases/);
  }
});
test('rejects foreign owned paths, wrong types and unsafe identity metadata', () => {
  for (const foreign of [sourceRoot, candidateApp, path.dirname(identityFile), evidenceRoot, output]) {
    const f = fixture(); f.foreign.add(foreign);
    assert.throws(() => validate(candidateApp, output, sourceRoot, f.io), /path owner/);
  }
  for (const [key, value] of [['mode', 0o100644], ['uid', process.getuid() + 1], ['nlink', 2], ['size', 16384], ['size', 0]]) {
    const f = fixture(); f.identityStat[key] = value;
    assert.throws(() => validate(candidateApp, output, sourceRoot, f.io), /identity|path owner/);
  }
  const f = fixture(); f.wrongTypes.add(identityFile);
  assert.throws(() => validate(candidateApp, output, sourceRoot, f.io), /path type/);
});
test('missing mount or unknown/missing identity fails closed', () => {
  for (const missing of ['/Volumes/酷狼', identityFile]) {
    const f = fixture(); f.absent.add(missing);
    assert.throws(() => validate(candidateApp, output, sourceRoot, f.io), /missing path/);
  }
  const f = fixture(); f.io.readFileSync = () => '{invalid-json';
  assert.throws(() => validate(candidateApp, output, sourceRoot, f.io), SyntaxError);
});
test('identity must explicitly bind candidate, source, digests and version', () => {
  for (const [key, value] of [['sourceRoot', '/other/source'], ['candidateApp', path.join(os.homedir(), 'Applications', 'OpenBot.app')], ['sourceSha256', undefined], ['sourceSha256', 'stale'], ['asarSha256', undefined], ['uiProtectedSha256', 'unknown'], ['version', 'unknown']]) {
    const f = fixture(); f.identity[key] = value;
    assert.throws(() => validate(candidateApp, output, sourceRoot, f.io), /identity/);
  }
});
test('output ENOENT is allowed until identity validation; EACCES is never ignored', () => {
  const f = fixture(); f.absent.add(output);
  assert.throws(() => validate(candidateApp, output, sourceRoot, f.io), /identity version/);
  const g = fixture(), lstat = g.io.lstatSync;
  g.io.lstatSync = file => { if (file === output) throw Object.assign(Error('access denied'), { code: 'EACCES' }); return lstat(file); };
  assert.throws(() => validate(candidateApp, output, sourceRoot, g.io), /access denied/);
});
