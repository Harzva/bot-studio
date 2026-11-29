'use strict';

// Node-only startup handoff regressions. Real private profile/archive files and
// exact OS child identities; no Electron, provider, or production profile.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const vm = require('node:vm');
const { spawn, execFileSync } = require('node:child_process');
const profile = require('../src/unified-workspace-profile');
const { verifyArchive } = require('../src/unified-workspace-recovery');
const { atomicWrite } = require('../src/unified-thread-store');

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const boot = process.platform === 'darwin'
  ? execFileSync('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], { encoding: 'utf8' }).trim()
  : fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
const identity = pid => ({ pid, boot, started: process.platform === 'darwin'
  ? execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], {
    encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } }).trim()
  : fs.readFileSync('/proc/' + pid + '/stat', 'utf8').split(') ').at(-1).split(' ')[19] });

async function holder(t) {
  const child = spawn(process.execPath, ['-e', "process.on('message', x => { if (x === 'exit') process.exit(0); }); process.send('ready');"],
    { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], env: process.env });
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null && child.connected) child.send('exit');
    assert.deepEqual(await exited, { code: 0, signal: null });
  };
  t.after(stop);
  await new Promise((resolve, reject) => { child.once('message', resolve); child.once('error', reject); });
  return { child, identity: identity(child.pid), stop };
}

async function fixture(t, { liveParent = false } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-startup-handoff-')));
  const home = path.join(base, 'profile'), root = home + '.unified-recovery';
  fs.mkdirSync(home, { mode: 0o700 });
  fs.writeFileSync(path.join(home, 'bots.json'), JSON.stringify({ bots: [], sentinel: 'original-owned-by-fixture' }), { mode: 0o600 });
  await profile.prepareUnifiedProfile({ home, isBoundaryHeld: () => true, upgradeOwnerStores: true });
  const archived = await profile.archiveUnifiedProfileOnClose({ home, isBoundaryHeld: () => true });
  assert(archived.archiveDirectory);
  assert.equal((await verifyArchive({ archiveDirectory: archived.archiveDirectory })).valid, true);
  const original = fs.readFileSync(path.join(home, 'bots.json'));
  const marker = fs.readFileSync(path.join(home, profile.MARKER));
  const parent = await holder(t), helper = await holder(t);
  if (!liveParent) await parent.stop();
  let pending = { schema: 'openbot.shutdown-archive/1', home, nonce: crypto.randomBytes(24).toString('hex'),
    parent: parent.identity, helper: helper.identity, helperPid: helper.identity.pid, status: 'archiving' };
  const write = change => { pending = { ...pending, ...change }; atomicWrite(path.join(root, profile.PENDING), pending); };
  write({});
  t.diagnostic('Owned startup fixture: ' + base);
  t.after(() => {
    assert.deepEqual(fs.readFileSync(path.join(home, 'bots.json')), original, 'startup handoff never writes business data');
    assert.deepEqual(fs.readFileSync(path.join(home, profile.MARKER)), marker, 'observer never rewrites profile marker');
  });
  return { base, home, root, parent, helper, archive: archived.archiveDirectory, write,
    pending: () => pending, originalDigest: digest(original),
    publish: () => write({ status: 'complete', archiveDirectory: archived.archiveDirectory }),
    async complete() { this.publish(); await helper.stop(); } };
}

function begin(f, options = {}) {
  let entered, done = false;
  const enteredWait = new Promise(resolve => { entered = resolve; });
  const progress = [];
  const promise = profile.preflightUnifiedProfileWhenReady({ home: f.home, timeoutMs: 2000,
    isBoundaryHeld: () => true, ...options,
    onProgress: row => { progress.push(row); if (row.phase === 'waiting') entered(); options.onProgress?.(row); } });
  // Observe rejection immediately, while callers arrange the owned transition.
  promise.then(() => { done = true; }, () => { done = true; });
  return { promise, enteredWait, progress, settled: () => done };
}

test('startup waits for the exact helper, validates its archive, then permits recovery; old sync guards stay strict', async t => {
  const f = await fixture(t);
  assert.throws(() => profile.preflightUnifiedProfile({ home: f.home }), { code: 'UW_PROFILE_ARCHIVE_PENDING' });
  await assert.rejects(profile.prepareUnifiedProfile({ home: f.home, isBoundaryHeld: () => true }), { code: 'UW_PROFILE_ARCHIVE_PENDING' });
  const running = begin(f); await running.enteredWait;
  await delay(25); assert.equal(running.settled(), false);
  f.publish(); await delay(25); assert.equal(running.settled(), false, 'complete alone cannot release a live helper');
  await f.helper.stop();
  const result = await running.promise;
  assert.equal(result.recoveryAllowed, true); assert.equal(result.marker.schema, 'openbot.unified-profile/2');
  assert.equal(running.progress.filter(row => row.phase === 'waiting').length, 1);
});

test('a live old parent is refused without entering a wait', async t => {
  const f = await fixture(t, { liveParent: true });
  const running = begin(f);
  await assert.rejects(running.promise, { code: 'UW_PROFILE_ARCHIVE_PENDING' });
  assert.equal(running.progress.length, 0);
});

for (const [name, change] of [
  ['nonce', f => ({ nonce: 'b'.repeat(48) })],
  ['parent start identity', f => ({ parent: { ...f.pending().parent, started: f.pending().parent.started + '-changed' } })],
  ['helper start identity', f => ({ helper: { ...f.pending().helper, started: f.pending().helper.started + '-changed' } })],
  ['helperPid', f => ({ helperPid: f.pending().helperPid + 1 })],
]) test('waiting rejects changed ' + name + ' without adopting another lease', async t => {
  const f = await fixture(t), running = begin(f); await running.enteredWait;
  f.write(change(f));
  await assert.rejects(running.promise, { code: 'UW_PROFILE_RECOVERY_REQUIRED' });
});

test('waiting stops immediately at the next observation when the startup fence is revoked', async t => {
  const f = await fixture(t); let held = true;
  const running = begin(f, { isBoundaryHeld: () => held }); await running.enteredWait; held = false;
  await assert.rejects(running.promise, { code: 'HOST_WRITE_FENCE_REQUIRED' });
});

test('failed archive and timeout are failures, never successful handoff', async t => {
  const f = await fixture(t), running = begin(f); await running.enteredWait;
  f.write({ status: 'failed', error: { code: 'OWNED_ARCHIVE_FAILURE', message: 'owned fixture' } });
  await assert.rejects(running.promise, { code: 'OWNED_ARCHIVE_FAILURE' });
  f.write({ status: 'archiving' });
  await assert.rejects(begin(f, { timeoutMs: 30 }).promise, { code: 'UW_PROFILE_ARCHIVE_PENDING' });
  assert.equal(f.pending().status, 'archiving');
});

test('helper death without a completed archive does not start a replacement writer', async t => {
  const f = await fixture(t), running = begin(f, { timeoutMs: 40 }); await running.enteredWait;
  const bytes = fs.readFileSync(path.join(f.root, profile.PENDING));
  await f.helper.stop();
  await assert.rejects(running.promise, { code: 'UW_PROFILE_ARCHIVE_PENDING' });
  assert.deepEqual(fs.readFileSync(path.join(f.root, profile.PENDING)), bytes);
});

test('inconsistent helper PID and missing startup fence never enter observation', async t => {
  const f = await fixture(t);
  f.write({ helperPid: f.helper.identity.pid + 1 });
  const running = begin(f);
  await assert.rejects(running.promise, { code: 'UW_PROFILE_ARCHIVE_PENDING' });
  assert.equal(running.progress.length, 0);
  await assert.rejects(profile.preflightUnifiedProfileWhenReady({ home: f.home }), { code: 'HOST_WRITE_FENCE_REQUIRED' });
});

test('complete-but-corrupt published archive cannot release startup', async t => {
  const f = await fixture(t), running = begin(f); await running.enteredWait;
  fs.writeFileSync(path.join(f.archive, 'data/profile/bots.json'), 'CORRUPTED_OWNED_ARCHIVE');
  await f.complete();
  await assert.rejects(running.promise, { code: 'DIGEST_MISMATCH' });
});

for (const kind of ['nonce', 'fence']) test('rechecks ' + kind + ' after asynchronous archive verification', async t => {
  const f = await fixture(t); let held = true, injected = false;
  const open = fsp.open;
  t.mock.method(fsp, 'open', async (...args) => {
    const fd = await open(...args);
    if (!injected && typeof args[0] === 'string' && args[0].startsWith(f.archive + path.sep)) {
      injected = true;
      if (kind === 'nonce') f.write({ nonce: 'c'.repeat(48) }); else held = false;
    }
    return fd;
  });
  const running = begin(f, { isBoundaryHeld: () => held }); await running.enteredWait;
  await f.complete();
  await assert.rejects(running.promise, { code: kind === 'nonce' ? 'UW_PROFILE_RECOVERY_REQUIRED' : 'HOST_WRITE_FENCE_REQUIRED' });
  assert.equal(injected, true, 'fault occurred inside actual asynchronous hash verification');
});

test('main awaits startup guard before legacy recovery and clears fence on failure', async () => {
  const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const start = main.indexOf('app.whenReady().then(async () => {') + 'app.whenReady().then(async () => {'.length;
  const end = main.indexOf('  unifiedProfileStartupFence = true;', main.indexOf('    app.quit();', start));
  assert(start > 0 && end > start);
  const body = main.slice(start, end);
  const events = []; let reject;
  const gate = new Promise((_resolve, fail) => { reject = fail; });
  const context = { ownsInstanceLock: true, permissionCardSelfTest: false, unifiedProfileStartupFence: false, store: undefined, shutdownStarted: false,
    scheduleStartupSplash() {}, dismissStartupSplash() {}, profileWriteBlocked: false,
    app: { on() {}, getPath: () => '/owned/profile', quit: () => events.push('quit') },
    uiText: x => x, reportStartupProgress() {}, dialog: { showErrorBox: () => events.push('error') },
    recoverProfileTransaction: () => events.push('legacy-recovery'),
    preflightUnifiedProfileWhenReady: options => { assert.equal(options.isBoundaryHeld(), true); return gate; } };
  const run = vm.runInNewContext('(async()=>{' + body + '})()', context);
  assert.equal(context.unifiedProfileStartupFence, true); assert.deepEqual(events, []);
  reject(Object.assign(new Error('owned rejection'), { code: 'UW_PROFILE_ARCHIVE_PENDING' })); await run;
  assert.equal(context.unifiedProfileStartupFence, false); assert.equal(context.profileWriteBlocked, true);
  assert.deepEqual(events, ['error', 'quit']);
  events.length = 0; context.profileWriteBlocked = false;
  context.preflightUnifiedProfileWhenReady = async options => { assert.equal(options.isBoundaryHeld(), true); return { recoveryAllowed: true }; };
  await vm.runInNewContext('(async()=>{' + body + '})()', context);
  assert.deepEqual(events, ['legacy-recovery']);
});
