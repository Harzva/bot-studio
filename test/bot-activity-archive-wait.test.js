'use strict';
// Fixture for the archive-settle gate added to test/bot-activity-native.e2e.js.
// It extracts the real close()/waitForCloseArchive()/helperIdentityComplete()
// functions plus the ARCHIVE_SETTLE_MS constant straight out of the edited e2e
// source and executes them in a node:vm context with boundary substitutes for
// gracefulClose / waitForProfileArchive / verifyArchive. It runs
// the real changed code, not a mirrored implementation, and never launches the
// native App, never touches the network, and never leaves the owned tree.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const E2E_PATH = path.join(__dirname, 'bot-activity-native.e2e.js');
const E2E = fs.readFileSync(E2E_PATH, 'utf8');

// Brace-matching extractor that understands strings and comments, so the
// function text is taken verbatim from the edited e2e file.
function extractFunction(source, name) {
  const asyncNeedle = 'async function ' + name + '(', plainNeedle = 'function ' + name + '(';
  const start = source.includes(asyncNeedle) ? source.indexOf(asyncNeedle) : source.indexOf(plainNeedle);
  assert.notEqual(start, -1, 'expected ' + name + ' in edited e2e source');
  const open = source.indexOf('{', start);
  assert.notEqual(open, -1, 'expected a body for ' + name);
  let depth = 0, quote = null, line = false, block = false;
  for (let i = open; i < source.length; i++) {
    const ch = source[i], next = source[i + 1];
    if (line) { if (ch === '\n') line = false; continue; }
    if (block) { if (ch === '*' && next === '/') { block = false; i++; } continue; }
    if (quote) { if (ch === '\\') { i++; continue; } if (ch === quote) quote = null; continue; }
    if (ch === '/' && next === '/') { line = true; i++; continue; }
    if (ch === '/' && next === '*') { block = true; i++; continue; }
    if (ch === '\'' || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) return source.slice(start, i + 1); }
  }
  throw new Error('unbalanced braces while extracting ' + name);
}

const SETTLE = (() => {
  const match = E2E.match(/const ARCHIVE_SETTLE_MS = (\d+);/);
  assert(match, 'ARCHIVE_SETTLE_MS constant missing from edited e2e source');
  assert.equal(Number(match[1]), 60000, 'shared archive wait must stay at 60s');
  return Number(match[1]);
})();

const EXTRACTED = {
  helperIdentityComplete: extractFunction(E2E, 'helperIdentityComplete'),
  waitForCloseArchive: extractFunction(E2E, 'waitForCloseArchive'),
  close: extractFunction(E2E, 'close'),
};
assert.match(EXTRACTED.close, /gracefulClose\(closing, out, \{ timeoutMs: 45000 \}\)/, 'graceful close 45s must be preserved');
assert.match(EXTRACTED.close, /waitForCloseArchive\(proof\)/, 'close must settle the archive before returning');
assert.match(EXTRACTED.waitForCloseArchive, /waitForProfileArchive\(\{ home: owned\.profile, timeoutMs: ARCHIVE_SETTLE_MS \}\)/, 'shared waitForProfileArchive wiring changed');

function loadExtracted(sandbox) {
  sandbox.ARCHIVE_SETTLE_MS = SETTLE;
  const context = vm.createContext(sandbox);
  const script = new vm.Script([
    EXTRACTED.helperIdentityComplete, EXTRACTED.waitForCloseArchive, EXTRACTED.close,
    'this.__helperIdentityComplete = helperIdentityComplete; this.__waitForCloseArchive = waitForCloseArchive; this.__close = close;',
  ].join('\n'));
  script.runInContext(context);
  return {
    helperIdentityComplete: context.__helperIdentityComplete,
    waitForCloseArchive: context.__waitForCloseArchive, close: context.__close,
  };
}

function completeArchive(overrides = {}) {
  return { status: 'complete', parent: { pid: 4242, boot: 'bootP', started: 'startP' },
    helper: { pid: 7777, boot: 'bootA', started: 'startA' }, archiveDirectory: '/archives/complete-1', ...overrides };
}

function makeWorld(options = {}) {
  const events = [];
  const calls = { gracefulClose: [], waitForProfileArchive: [], verifyArchive: [] };
  const alivePids = new Set(options.alivePids || []);
  const identities = new Map(Object.entries(options.processIdentities || {}).map(([pid, value]) => [Number(pid), value]));
  const proof = options.proof || { pid: 4242, graceful: true };
  const quitProof = options.quitProof || { graceful: false, error: 'quit failed' };
  const world = {
    events, calls, proof, alivePids,
    app: options.app === undefined ? { fake: 'app' } : options.app,
    page: { fake: 'page' },
    exits: [], archiveWaits: [], out: '/owned/evidence',
    owned: { profile: '/owned/profile' },
    process: {
      kill(pid) {
        if (alivePids.has(pid)) return 0;
        const error = new Error('no such process: ' + pid); error.code = 'ESRCH'; throw error;
      },
    },
    gracefulClose: async (closing, outArg, opts) => {
      calls.gracefulClose.push({ closing, out: outArg, opts });
      events.push('gracefulClose:start');
      if (options.gracefulError) { const error = options.gracefulError; error.quitProof = quitProof; events.push('gracefulClose:error'); throw error; }
      events.push('gracefulClose:end');
      return proof;
    },
    waitForProfileArchive: async ({ home, timeoutMs }) => {
      calls.waitForProfileArchive.push({ home, timeoutMs });
      events.push('waitForProfileArchive:start');
      if (options.waitError) { events.push('waitForProfileArchive:error'); throw options.waitError; }
      const result = typeof options.waitResult === 'function' ? options.waitResult() : options.waitResult;
      // Model the shared contract from contracts/unified-workspace-profile.js:
      // waitForProfileArchive only reports 'complete' while the full helper
      // identity (boot/PID/start) is not alive; any other state stays pending
      // until its deadline and then throws UW_PROFILE_ARCHIVE_PENDING.
      if (result && result.status === 'complete' && result.helper) {
        const current = identities.get(result.helper.pid);
        if (current && current.boot === result.helper.boot && current.started === result.helper.started) {
          const error = new Error('modeled archive deadline: helper identity still alive'); error.code = 'UW_PROFILE_ARCHIVE_PENDING';
          events.push('waitForProfileArchive:pending'); throw error;
        }
      }
      events.push('waitForProfileArchive:end');
      return result;
    },
    verifyArchive: async ({ archiveDirectory }) => {
      calls.verifyArchive.push({ archiveDirectory });
      events.push('verifyArchive:start');
      if (options.verifyError) { events.push('verifyArchive:error'); throw options.verifyError; }
      events.push('verifyArchive:end');
      return options.verifyResult;
    },
  };
  world.api = loadExtracted(world);
  return world;
}

test('positive: complete archive from the just-exited parent settles close before seed/reopen', async () => {
  const world = makeWorld({ waitResult: completeArchive(), verifyResult: { valid: true, files: 3, bytes: 120 } });
  await world.api.close();
  assert.equal(world.app, null, 'app handle must be cleared');
  assert.equal(world.page, null, 'page handle must be cleared');
  assert.deepEqual(world.exits, [world.proof], 'graceful proof recorded');
  assert.equal(world.calls.gracefulClose.length, 1);
  assert.equal(world.calls.gracefulClose[0].opts.timeoutMs, 45000, 'graceful close keeps the 45s budget');
  assert.equal(world.calls.gracefulClose[0].out, '/owned/evidence');
  assert.deepEqual(world.calls.waitForProfileArchive, [{ home: '/owned/profile', timeoutMs: 60000 }], 'shared archive wait gets 60s on the owned profile');
  assert.deepEqual(world.calls.verifyArchive, [{ archiveDirectory: '/archives/complete-1' }]);
  assert.equal(world.archiveWaits.length, 1);
  const entry = world.archiveWaits[0];
  assert.equal(entry.pid, 4242); assert.equal(entry.status, 'complete'); assert.equal(entry.valid, true);
  assert.equal(entry.verification.files, 3); assert.equal(entry.verification.bytes, 120); assert.equal(typeof entry.waitedMs, 'number');
  assert.equal(entry.pending.helper.boot, 'bootA'); assert.equal(entry.ok, true);
  assert.equal(entry.helperExitConfirmedBy, 'waitForProfileArchive: boot/PID/start');
  assert.deepEqual(world.events, ['gracefulClose:start', 'gracefulClose:end', 'waitForProfileArchive:start', 'waitForProfileArchive:end', 'verifyArchive:start', 'verifyArchive:end'],
    'strict wait ordering: graceful quit -> archive wait -> archive verify, all before close returns');
});

test('no app: close stays a no-op', async () => {
  const world = makeWorld({ app: null });
  await world.api.close();
  assert.equal(world.calls.gracefulClose.length, 0);
  assert.equal(world.archiveWaits.length, 0);
});

test('graceful quit failure still surfaces its quit proof and skips the archive wait', async () => {
  const world = makeWorld({ gracefulError: Object.assign(new Error('quit timeout'), { code: 'QUIT_TIMEOUT' }) });
  await assert.rejects(() => world.api.close(), error => error.code === 'QUIT_TIMEOUT');
  assert.deepEqual(world.exits, [{ graceful: false, error: 'quit failed' }]);
  assert.equal(world.calls.waitForProfileArchive.length, 0, 'archive wait must not run after a failed quit');
});

test('pending archive blocks seed/reopen and is recorded', async () => {
  const world = makeWorld({ waitError: Object.assign(new Error('archive still pending'), { code: 'UW_PROFILE_ARCHIVE_PENDING' }) });
  await assert.rejects(() => world.api.close(), error => error.code === 'UW_PROFILE_ARCHIVE_PENDING');
  assert.deepEqual(world.exits, [world.proof], 'quit proof still recorded when the archive gate blocks');
  assert.equal(world.archiveWaits.length, 1);
  assert.match(world.archiveWaits[0].error.message, /archive still pending/);
  assert.equal(world.archiveWaits[0].error.code, 'UW_PROFILE_ARCHIVE_PENDING');
  assert.equal(world.calls.verifyArchive.length, 0, 'an unverified archive must not be accepted');
});

test('failed archive blocks seed/reopen', async () => {
  const world = makeWorld({ waitError: Object.assign(new Error('helper failed'), { code: 'UW_ARCHIVE_HELPER_FAILED' }) });
  await assert.rejects(() => world.api.close(), error => error.code === 'UW_ARCHIVE_HELPER_FAILED');
  assert.equal(world.archiveWaits.length, 1);
  assert.equal(world.calls.verifyArchive.length, 0);
});

test('wrong parent identity blocks: receipt from a different exited pid is rejected', async () => {
  const world = makeWorld({ waitResult: completeArchive({ parent: { pid: 9999, boot: 'bootP', started: 'startP' } }), verifyResult: { valid: true } });
  await assert.rejects(() => world.api.close(), error => error.code === 'UW_PROFILE_RECOVERY_REQUIRED' && /9999/.test(error.message));
  assert.equal(world.calls.verifyArchive.length, 0, 'wrong-parent receipt must not reach verification');
  assert.equal(world.archiveWaits.length, 1);
  assert.match(world.archiveWaits[0].error.message, /9999/);
});

test('invalid archive blocks, whether verifyArchive reports invalid or throws', async () => {
  const invalid = makeWorld({ waitResult: completeArchive(), verifyResult: { valid: false } });
  await assert.rejects(() => invalid.api.close(), error => error.code === 'UW_PROFILE_RECOVERY_REQUIRED');
  assert.equal(invalid.archiveWaits[0].valid, undefined, 'invalid result must not be recorded as valid');
  const thrown = makeWorld({ waitResult: completeArchive(), verifyError: Object.assign(new Error('digest mismatch'), { code: 'DIGEST_MISMATCH' }) });
  await assert.rejects(() => thrown.api.close(), error => error.code === 'DIGEST_MISMATCH');
  assert.equal(thrown.calls.verifyArchive.length, 1);
  assert.equal(thrown.archiveWaits[0].error.code, 'DIGEST_MISMATCH');
});

test('live matching helper identity blocks in the shared waiter before archive verification', async () => {
  const world = makeWorld({ waitResult: completeArchive(), verifyResult: { valid: true },
    processIdentities: { 7777: { boot: 'bootA', started: 'startA' } } });
  await assert.rejects(() => world.api.close(), error => error.code === 'UW_PROFILE_ARCHIVE_PENDING');
  assert.equal(world.calls.verifyArchive.length, 0);
  assert.equal(world.archiveWaits[0].ok, false);
});

test('numeric PID reuse with different boot/start does not block a settled helper', async () => {
  const world = makeWorld({ waitResult: completeArchive(), verifyResult: { valid: true }, alivePids: [7777],
    processIdentities: { 7777: { boot: 'bootB', started: 'startB' } } });
  await world.api.close();
  assert.equal(world.archiveWaits[0].ok, true);
  assert.equal(world.calls.verifyArchive.length, 1);
});

test('incomplete helper identity blocks close before verification', async () => {
  const world = makeWorld({ waitResult: completeArchive({ helper: { pid: 7777, boot: 'bootA' } }), verifyResult: { valid: true } });
  await assert.rejects(() => world.api.close(), error => error.code === 'UW_PROFILE_RECOVERY_REQUIRED');
  assert.equal(world.calls.verifyArchive.length, 0);
  assert.equal(world.api.helperIdentityComplete({ pid: '7777', boot: 'bootA', started: 'startA' }), false);
  assert.equal(world.api.helperIdentityComplete({ pid: 7777, boot: '', started: 'startA' }), false);
  assert.equal(world.api.helperIdentityComplete(null), false);
});

test('missing archive receipt remains a recorded failure', async () => {
  const world = makeWorld({ waitResult: null });
  await assert.rejects(() => world.api.close(), error => error.code === 'UW_PROFILE_ARCHIVE_PENDING');
  assert.equal(world.archiveWaits[0].ok, false);
  assert.equal(world.calls.verifyArchive.length, 0);
});

test('invalid quit PID cannot match an incomplete archive parent', async () => {
  const world = makeWorld({ proof: { graceful: true }, waitResult: completeArchive({ parent: {} }) });
  await assert.rejects(() => world.api.close(), error => error.code === 'UW_PROFILE_RECOVERY_REQUIRED');
  assert.equal(world.calls.verifyArchive.length, 0);
});

test('original business assertions, source/candidate guards and 45s close remain intact', () => {
  const records = [
    'actual default 7d dashboard reads leave absent ledger absent and legacy bytes unchanged',
    'real IPC verifies class and captured instance counts, range, partner dedup/direction and deleted-peer exclusion',
    'real rendered controls change range, reset instance on Bot switch and fit 1440/980 windows',
    'production chat host and worker persist one real terminal attempt; prompt absent and legacy frozen',
    'normal quit/reopen retains analytics without replay, and source/harness remain frozen',
  ];
  for (const line of records) assert(E2E.includes("record('" + line + "')"), 'missing business assertion: ' + line);
  assert(E2E.includes('OPENBOT_ACTIVITY_CANDIDATE_APP'), 'candidate mode guard missing');
  assert(E2E.includes("asar.extractFile(archive, 'build-info.json')"), 'ASAR identity guard missing');
  assert.match(E2E, /gracefulClose\(closing, out, \{ timeoutMs: 45000 \}\)/, 'graceful close must keep timeoutMs 45000');
  assert.match(E2E, /waitForProfileArchive\(\{ home: owned\.profile, timeoutMs: ARCHIVE_SETTLE_MS \}\)/);
  assert.equal(SETTLE, 60000);
});
