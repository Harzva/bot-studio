'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const office = require('./office-plazas-candidate-helper');
const full = require('./full-integration-candidate-helper');
const source = fs.readFileSync(path.join(__dirname, 'native-ui.e2e.js'), 'utf8');
// Evaluate only admission, ending before home creation, fixtures or the async UI.
const admission = source.slice(0, source.indexOf('const {owned,profile:data'));
assert(admission.length > 0 && !admission.includes('_electron.launch('));
function run(candidate, { rejectWindow = false, rejectCandidate = false, output = office.evidenceRoot + '/admission-test' } = {}) {
  const calls = [];
  const mocks = {
    './full-integration-candidate-helper': { candidateApp: full.candidateApp,
      validateFullIntegrationOutput: value => calls.push(['full-output', value]),
      validateFullIntegrationCandidate: (...args) => { calls.push(['full', ...args]); return true; } },
    './office-plazas-candidate-helper': { candidateApp: office.candidateApp,
      validate: (...args) => {
        calls.push(['office', ...args]);
        assert.equal(args[0], office.candidateApp, 'exact office input');
        assert.equal(args[2], office.sourceRoot);
        assert(args[1].startsWith(office.evidenceRoot + '/'), 'office evidence root');
        if (rejectCandidate) throw Error('candidate rejected');
        return { app: args[0], sourceSha256: 'fixed-source', asarSha256: 'fixed-asar' };
      } },
    './office-install-window': { assertOfficeInstallWindow: root => {
      calls.push(['window', root]); if (rejectWindow) throw Error('other GUI owner');
    } },
    './consolidation-candidate-helper': { validateConsolidatedCandidate: (...args) => {
      calls.push(['consolidated', ...args]); return { app: args[0], version: 'old-version' };
    } },
    '../src/build-fingerprint': { fingerprint: () => ({ sourceSha256: 'fixed-source' }) },
    '../package.json': { version: '0.14.2' },
    'node:fs': { mkdirSync: (...args) => calls.push(['mkdir', ...args]) },
    'playwright-core': { _electron: { launch: () => { throw Error('No test may launch Electron'); } } },
    './org-chart-fixtures': {}, './ui-helpers': {}, './unified-ui-archive-helper': {}
  };
  const context = { __dirname, process: { argv: ['node', 'native-ui.e2e.js', candidate], env: { OPENBOT_NATIVE_EVIDENCE: output } },
    require: name => Object.hasOwn(mocks, name) ? mocks[name] : require(name) };
  try {
    const result = vm.runInNewContext(admission + '\n({candidateIdentity,validateNativeCandidate});', context);
    return { calls, result };
  } catch (error) { error.calls = calls; throw error; }
}
test('exact office candidate uses reserved-window guard and office verifier, with stable version shape', () => {
  const { calls, result } = run(office.candidateApp);
  assert.equal(calls[0][0], 'window');
  assert.equal(calls.filter(c => c[0] === 'office').length, 1);
  assert(!calls.some(c => ['full', 'full-output', 'consolidated'].includes(c[0])));
  assert.equal(result.candidateIdentity.version, '0.14.2');
  assert.deepEqual(result.validateNativeCandidate(), result.candidateIdentity);
});
test('other GUI owner rejects before evidence mutation or candidate verification', () => {
  assert.throws(() => run(office.candidateApp, { rejectWindow: true }), error =>
    error.message === 'other GUI owner' && error.calls.length === 1 && error.calls[0][0] === 'window');
});
test('failed office byte verification cannot fall through to legacy admission', () => {
  assert.throws(() => run(office.candidateApp, { rejectCandidate: true }), error =>
    error.message === 'candidate rejected' && !error.calls.some(c => c[0] === 'consolidated'));
});
test('office evidence outside this round stays rejected', () => {
  assert.throws(() => run(office.candidateApp, { output: '/private/tmp/elsewhere' }), /office evidence root/);
});
test('normalizing an alias does not bypass the office exact raw-path check', () => {
  assert.throws(() => run(path.dirname(office.candidateApp) + '/other/../OpenBot.app'), /exact office input/);
});
test('legacy full-integration candidate keeps both existing verifiers and output guard', () => {
  const { calls, result } = run(full.candidateApp);
  assert.deepEqual(calls.filter(c => ['full-output', 'full', 'consolidated'].includes(c[0])).map(c => c[0]), ['full-output', 'full', 'consolidated']);
  assert(!calls.some(c => c[0] === 'window' || c[0] === 'office'));
  assert.equal(result.candidateIdentity.version, 'old-version');
});
test('unknown package path stays rejected before any byte verifier', () => {
  assert.throws(() => run('/Users/mac/Applications/OpenBot.app'), error =>
    /Only exact/.test(error.message) && !error.calls.some(c => ['office', 'consolidated'].includes(c[0])));
});
