'use strict';

// Regression coverage for restart-time profile fence & shutdown archive recovery.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const profile = require('../src/unified-workspace-profile');
const recovery = require('../src/unified-workspace-recovery');
const { atomicWrite } = require('../src/unified-thread-store');

const boot = process.platform === 'darwin'
  ? execFileSync('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], { encoding: 'utf8' }).trim()
  : fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();

const identity = (pid) => ({
  pid,
  boot,
  started: process.platform === 'darwin'
    ? execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], {
        encoding: 'utf8',
        env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
      }).trim()
    : fs.readFileSync('/proc/' + pid + '/stat', 'utf8').split(') ').at(-1).split(' ')[19],
});

async function spawnHolder(t) {
  const child = spawn(
    process.execPath,
    ['-e', "process.on('message', x => { if (x === 'exit') process.exit(0); }); process.send('ready');"],
    { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], env: process.env }
  );
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null && child.connected) child.send('exit');
    await exited;
  };
  t.after(stop);
  await new Promise((resolve, reject) => {
    child.once('message', resolve);
    child.once('error', reject);
  });
  return { child, identity: identity(child.pid), stop };
}

test('startup lifecycle never opens BrowserWindow splash before unifiedProfileStartupFence clears and main.js guards whenReady timer', () => {
  const lifecycleSrc = fs.readFileSync(
    path.join(__dirname, '../src/main-domains/window-lifecycle.js'),
    'utf8'
  );
  const readyIdx = lifecycleSrc.indexOf('mainCtx.app.whenReady().then(async () => {');
  const fenceClearIdx = lifecycleSrc.indexOf('mainCtx.unifiedProfileStartupFence = false;\n      mainCtx.appearance', readyIdx);
  assert.ok(readyIdx > 0 && fenceClearIdx > readyIdx, 'expected startup fence window in registerAppLifecycle');
  const fencedBlock = lifecycleSrc.slice(readyIdx, fenceClearIdx);
  assert.equal(
    fencedBlock.includes('scheduleStartupSplash('),
    false,
    'scheduleStartupSplash must NOT run while unifiedProfileStartupFence is true'
  );
  assert.ok(fencedBlock.includes('parentExitGraceMs: 20000'));
  assert.ok(fencedBlock.includes('timeoutMs: 120000'));

  const mainSrc = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const timerStart = mainSrc.indexOf('app.whenReady().then(() => {');
  const timerEnd = mainSrc.indexOf('platformSyncTimer', timerStart);
  assert.ok(timerStart > 0 && timerEnd > timerStart);
  const timerBlock = mainSrc.slice(timerStart, timerEnd);
  assert.ok(
    timerBlock.includes('unifiedProfileStartupFence'),
    'whenReady platformAccount timer must respect unifiedProfileStartupFence'
  );
});

test('preflightUnifiedProfileWhenReady with parentExitGraceMs waits for waiting_for_exit parent, while archiving + live parent stays strict', async (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-grace-')));
  const home = path.join(base, 'profile');
  const root = home + '.unified-recovery';
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  fs.mkdirSync(home, { mode: 0o700 });
  fs.writeFileSync(path.join(home, 'bots.json'), JSON.stringify({ bots: [], sentinel: 'ok' }), { mode: 0o600 });
  await profile.prepareUnifiedProfile({ home, isBoundaryHeld: () => true, upgradeOwnerStores: true });
  const initialArchive = await profile.archiveUnifiedProfileOnClose({ home, isBoundaryHeld: () => true });

  const parent = await spawnHolder(t);
  const helper = await spawnHolder(t);
  const nonce = crypto.randomBytes(24).toString('hex');
  const writePending = (patch) => {
    atomicWrite(path.join(root, profile.PENDING), {
      schema: 'openbot.shutdown-archive/1',
      home,
      nonce,
      parent: parent.identity,
      helper: helper.identity,
      helperPid: helper.identity.pid,
      status: 'waiting_for_exit',
      ...patch,
    });
  };

  // Case A: status === 'archiving' + live parent MUST still refuse immediately
  writePending({ status: 'archiving' });
  await assert.rejects(
    profile.preflightUnifiedProfileWhenReady({ home, timeoutMs: 2000, parentExitGraceMs: 3000, isBoundaryHeld: () => true }),
    { code: 'UW_PROFILE_ARCHIVE_PENDING' }
  );

  // Case B: status === 'waiting_for_exit' -> parent exits after 250ms, helper completes archive after 450ms
  writePending({ status: 'waiting_for_exit' });
  setTimeout(() => { void parent.stop(); }, 250);
  setTimeout(() => {
    writePending({ status: 'complete', archiveDirectory: initialArchive.archiveDirectory });
    void helper.stop();
  }, 450);

  const res = await profile.preflightUnifiedProfileWhenReady({
    home,
    timeoutMs: 3000,
    parentExitGraceMs: 3000,
    isBoundaryHeld: () => true,
  });
  assert.equal(res.recoveryAllowed, true);
});

test('finishPendingProfileArchive recovers a failed SOURCE_CHANGED checkpoint and retries once cleanly', async (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-recover-failed-')));
  const home = path.join(base, 'profile');
  const root = home + '.unified-recovery';
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  fs.mkdirSync(home, { mode: 0o700 });
  fs.writeFileSync(path.join(home, 'bots.json'), JSON.stringify({ bots: [], sentinel: 'recover' }), { mode: 0o600 });
  await profile.prepareUnifiedProfile({ home, isBoundaryHeld: () => true, upgradeOwnerStores: true });

  const deadParent = await spawnHolder(t);
  const deadIdentity = deadParent.identity;
  await deadParent.stop();

  const nonce = crypto.randomBytes(24).toString('hex');
  atomicWrite(path.join(root, profile.PENDING), {
    schema: 'openbot.shutdown-archive/1',
    home,
    nonce,
    parent: deadIdentity,
    status: 'failed',
    error: { code: 'SOURCE_CHANGED', message: 'simulated splash race' },
  });

  const recovered = await profile.finishPendingProfileArchive({
    home,
    archiveRoot: root,
    isBoundaryHeld: () => true,
  });
  assert.equal(recovered.status, 'complete');
  assert.ok(recovered.archiveDirectory);
  assert.equal((await recovery.verifyArchive({ archiveDirectory: recovered.archiveDirectory })).valid, true);
});
