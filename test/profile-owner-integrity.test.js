'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { prepareUnifiedProfile, preflightUnifiedProfile, archiveUnifiedProfileOnClose, waitForProfileArchive, MARKER } = require('../src/unified-workspace-profile');
const { OWNER_FILES, createProfileOwnerStore, readProfileMarker, digest } = require('../src/profile-owner-integrity');
const { atomicWrite } = require('../src/unified-thread-store');
const { verifyArchive } = require('../src/unified-workspace-recovery');
const { acquireNodeInstanceLock } = require('../src/node-instance-lock');
const { BotHealthScheduler } = require('../src/bot-health-scheduler');
const { openBotHealthHistory } = require('../src/bot-health-history');

function fixture(t, seed = true) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-owner-migration-')));
  const home = path.join(base, 'profile');
  fs.mkdirSync(home, { mode: 0o700 });
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const at = Date.now();
  const payloads = {
    'health-scheduler': { version: 3, config: { enabled: false }, state: { dayKey: '2026-11-12', spentToday: 3, requests: {
      ['1'.repeat(32)]: { status: 'unknown', at, dayKey: '2026-11-11', requestId: 'unknown-before-upgrade' },
      ['2'.repeat(32)]: { status: 'reserved', at, dayKey: '2026-11-12', requestId: 'reserved-before-upgrade' },
      ['3'.repeat(32)]: { status: 'sent', at, dayKey: '2026-11-12', requestId: 'sent-before-upgrade' },
    } } },
    'health-history': { version: 1, events: [{ botId: 'bot', layer: 'model', source: 'unknown', status: 'down',
      at, modelIdentityKey: 'identity', runId: 'run-prior', httpStatus: 429, observationId: 'observation-prior' }],
      runs: { '["bot","model","identity","unknown"]': { status: 'down', count: 1, signature: 'prior' } } },
    taskboard: { version: 1, tasks: [{ id: 'accepted-task', botId: 'bot', runId: 'accepted-task', status: 'queued',
      acceptedCommand: { schema: 1, routerVersion: 'openbot.bot-route.v1', scopeRef: 'desktop', logicalTarget: 'bot:bot', ownerNamespace: 'taskboard', kind: 'submit',
        idempotencyKey: 'accepted-before-upgrade', requestDigest: 'a'.repeat(64), planHash: 'a'.repeat(64), acceptedAt: at,
        acceptedRunRef: { ownerRef: 'taskboard:owner', ownerKind: 'dsh', runId: 'accepted-task', generation: 0, revision: 0 } } }] },
    'desktop-steering': { schema: 'openbot.desktop-steering/1', records: [{ kind: 'start', scope: 'desktop:bot', botId: 'bot', streamId: 'accepted-desktop',
      requestId: 'request-prior', sourceMessageId: 'message-prior', status: 'interrupted', createdAt: at, updatedAt: at, revision: 0,
      acceptedCommand: { schema: 1, routerVersion: 'openbot.bot-route.v1', scopeRef: 'desktop', logicalTarget: 'bot:bot', ownerNamespace: 'desktop', kind: 'submit',
        idempotencyKey: 'desktop-before-upgrade', requestDigest: 'b'.repeat(64), planHash: 'b'.repeat(64),
        acceptedRunRef: { ownerRef: 'desktop-chat:owner', ownerKind: 'dsh', runId: 'accepted-desktop', generation: 0, revision: 0 } } }], blockedLanes: [] },
  };
  const originalMarker = Buffer.from('{\n "schema": "openbot.unified-profile/1", "original": "原标记", "minReaderVersion": 99\n}\n');
  if (seed) {
    fs.writeFileSync(path.join(home, MARKER), originalMarker, { mode: 0o600 });
    for (const [owner, file] of Object.entries(OWNER_FILES)) {
      fs.mkdirSync(path.dirname(path.join(home, file)), { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(home, file), JSON.stringify(payloads[owner], null, 2) + '\n', { mode: 0o600 });
    }
  }
  return { home, base, payloads, originalMarker };
}
const migrate = (home, extra = {}) => prepareUnifiedProfile({ home, isBoundaryHeld: () => true, upgradeOwnerStores: true, ...extra });
const ownerStore = (home, owner, extra = {}) => createProfileOwnerStore({ home, owner, ...extra });
const envelope = (home, owner) => JSON.parse(fs.readFileSync(path.join(home, OWNER_FILES[owner]), 'utf8'));

test('owner migration archives a health-only profile, keeps original marker bytes and all owner facts', async t => {
  const { home, payloads, originalMarker } = fixture(t);
  assert.equal(fs.existsSync(path.join(home, 'unified-workspace/workspace.db')), false);
  const result = await migrate(home);
  assert.equal(result.marker.schema, 'openbot.unified-profile/2');
  assert.equal(result.marker.state, 'ready');
  assert.equal((await verifyArchive({ archiveDirectory: result.marker.preUpgradeArchive })).valid, true);
  const receipt = JSON.parse(fs.readFileSync(result.marker.ownerReceipt.file, 'utf8'));
  assert.equal(digest(fs.readFileSync(result.marker.ownerReceipt.file)), result.marker.ownerReceipt.sha256);
  assert.deepEqual(Buffer.from(receipt.originalMarker.base64, 'base64'), originalMarker);
  assert.equal(receipt.originalMarker.sha256, digest(originalMarker));
  for (const owner of Object.keys(OWNER_FILES)) {
    assert.deepEqual(ownerStore(home, owner).read(), payloads[owner]);
    assert.equal(envelope(home, owner).revision, 0);
    assert.equal(receipt.plan[owner].before.exists, true);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(receipt.archiveDirectory, 'data/profile', OWNER_FILES[owner]), 'utf8')), payloads[owner]);
  }
  assert.equal(preflightUnifiedProfile({ home }).recoveryAllowed, true);
  const closed = await archiveUnifiedProfileOnClose({ home, isBoundaryHeld: () => true });
  assert.ok(closed.archiveDirectory, 'health-only required profiles also receive a shutdown archive');
});

test('an originally absent owner can be initialized, but a required owner missing after ready cannot fall back', async t => {
  const { home } = fixture(t, false);
  await migrate(home);
  assert.deepEqual(ownerStore(home, 'taskboard').read(), { version: 1, tasks: [] });
  const file = path.join(home, OWNER_FILES.taskboard);
  fs.copyFileSync(file, file + '.bak');
  fs.unlinkSync(file);
  assert.throws(() => preflightUnifiedProfile({ home }), { code: 'UW_OWNER_INTEGRITY_REQUIRED' });
  assert.throws(() => ownerStore(home, 'taskboard').read(), { code: 'UW_OWNER_INTEGRITY_REQUIRED' });
  assert.equal(fs.existsSync(file), false);
});

test('health-only required profiles cannot report an absent shutdown archive as unused', async t => {
  const { home } = fixture(t, false); await migrate(home);
  await assert.rejects(waitForProfileArchive({ home, timeoutMs: 1 }), { code: 'UW_PROFILE_ARCHIVE_PENDING' });
});

test('legacy corrupt primary, corrupt backup and absent-primary/backup combinations never become fresh owners', async t => {
  for (const variant of ['corrupt-primary', 'missing-primary-valid-backup', 'missing-primary-corrupt-backup']) {
    const { home } = fixture(t, false), file = path.join(home, OWNER_FILES.taskboard);
    if (variant === 'corrupt-primary') fs.writeFileSync(file, '{broken');
    fs.writeFileSync(file + '.bak', variant.endsWith('corrupt-backup') ? '{also broken' : '{"version":1,"tasks":[]}');
    await assert.rejects(migrate(home), { code: 'UW_OWNER_INTEGRITY_REQUIRED' });
    assert.equal(fs.existsSync(path.join(home, MARKER)), false);
    assert.throws(() => ownerStore(home, 'taskboard').read(), { code: 'UW_OWNER_INTEGRITY_REQUIRED' });
  }
});

test('legacy task array and unversioned wrapper migrate without losing accepted rows', async t => {
  for (const array of [true, false]) {
    const { home, payloads } = fixture(t);
    fs.writeFileSync(path.join(home, OWNER_FILES.taskboard), JSON.stringify(array ? payloads.taskboard.tasks : { tasks: payloads.taskboard.tasks }));
    await migrate(home);
    assert.deepEqual(ownerStore(home, 'taskboard').read(), payloads.taskboard);
  }
});

test('migration reuses real task and desktop validators and never seals a broken accepted record', async t => {
  for (const owner of ['taskboard', 'desktop-steering']) {
    const { home, payloads, originalMarker } = fixture(t);
    const payload = payloads[owner];
    const row = owner === 'taskboard' ? payload.tasks[0] : payload.records[0];
    row.acceptedCommand.acceptedRunRef.runId = 'wrong-binding';
    const file = path.join(home, OWNER_FILES[owner]), original = JSON.stringify(payload);
    fs.writeFileSync(file, original);
    await assert.rejects(migrate(home), { code: 'UW_OWNER_INTEGRITY_REQUIRED' });
    assert.equal(fs.readFileSync(file, 'utf8'), original);
    assert.deepEqual(fs.readFileSync(path.join(home, MARKER)), originalMarker);
  }
});

const interruptions = [
  ['before-archive'], ['after-archive'], ['before-migrating'], ['after-migrating'],
  ['before-owner', 'health-scheduler'], ['after-owner', 'health-scheduler'], ['after-owner', 'health-history'],
  ['after-owner', 'taskboard'], ['after-owner', 'desktop-steering'], ['before-ready'], ['after-ready'],
];
for (const [phase, selectedOwner] of interruptions) test('interrupted migration resumes exact facts at ' + phase + (selectedOwner ? ':' + selectedOwner : ''), async t => {
  const { home, payloads } = fixture(t);
  await assert.rejects(migrate(home, { fault: point => {
    if (point.phase === phase && point.owner === selectedOwner) throw Object.assign(new Error('simulated interruption'), { code: 'INJECTED_STOP' });
  } }), { code: 'INJECTED_STOP' });
  const prior = readProfileMarker(home);
  const preflight = preflightUnifiedProfile({ home });
  assert.equal(preflight.migrationPending, prior?.state === 'migrating');
  assert.equal(preflight.recoveryAllowed, prior?.state !== 'migrating');
  await migrate(home);
  for (const owner of Object.keys(OWNER_FILES)) assert.deepEqual(ownerStore(home, owner).read(), payloads[owner]);
});

for (const target of ['migrating', ...Object.keys(OWNER_FILES), 'ready']) test('rename committed but write reported failure: ' + target, async t => {
  const { home, payloads } = fixture(t);
  let failed = false;
  await assert.rejects(migrate(home, { write: (file, doc) => {
    atomicWrite(file, doc);
    if (!failed && (doc.owner === target || file === path.join(home, MARKER) && doc.state === target)) {
      failed = true; throw Object.assign(new Error('post rename failure'), { code: 'POST_RENAME' });
    }
  } }), { code: 'POST_RENAME' });
  await migrate(home);
  for (const owner of Object.keys(OWNER_FILES)) assert.deepEqual(ownerStore(home, owner).read(), payloads[owner]);
});

test('interrupted migration refuses third content, deleted existing owners and undeclared backups', async t => {
  for (const mode of ['changed', 'deleted', 'new-backup']) {
    const { home } = fixture(t, mode !== 'new-backup');
    await assert.rejects(migrate(home, { fault: ({ phase }) => { if (phase === 'after-migrating') throw new Error('pause'); } }), /pause/);
    const file = path.join(home, OWNER_FILES.taskboard);
    if (mode === 'changed') fs.writeFileSync(file, '{"version":1,"tasks":[]}');
    if (mode === 'deleted') fs.unlinkSync(file);
    if (mode === 'new-backup') fs.writeFileSync(file + '.bak', '{"version":1,"tasks":[]}');
    const before = fs.existsSync(file) ? fs.readFileSync(file) : null;
    await assert.rejects(migrate(home), { code: 'UW_PROFILE_RECOVERY_REQUIRED' });
    assert.deepEqual(fs.existsSync(file) ? fs.readFileSync(file) : null, before);
    assert.equal(readProfileMarker(home).state, 'migrating');
  }
});

test('preflight precedes legacy recovery and forbids a new meta transaction during owner migration', async t => {
  const { home } = fixture(t);
  const journal = path.join(home, '.meta-profile-transaction.json');
  fs.writeFileSync(journal, 'legacy pending');
  assert.equal(preflightUnifiedProfile({ home }).recoveryAllowed, true);
  await assert.rejects(migrate(home), { code: 'UW_PROFILE_RECOVERY_REQUIRED' });
  fs.unlinkSync(journal);
  await assert.rejects(migrate(home, { fault: ({ phase }) => { if (phase === 'after-migrating') throw new Error('pause'); } }), /pause/);
  fs.writeFileSync(journal, 'third-party pending');
  assert.throws(() => preflightUnifiedProfile({ home }), { code: 'UW_PROFILE_RECOVERY_REQUIRED' });
  assert.equal(fs.readFileSync(journal, 'utf8'), 'third-party pending');
  fs.unlinkSync(journal);
  await migrate(home);
  fs.writeFileSync(journal, 'valid owner barrier first');
  assert.equal(preflightUnifiedProfile({ home }).recoveryAllowed, true);
  fs.unlinkSync(path.join(home, OWNER_FILES.taskboard));
  assert.throws(() => preflightUnifiedProfile({ home }), { code: 'UW_OWNER_INTEGRITY_REQUIRED' });
  assert.equal(fs.readFileSync(journal, 'utf8'), 'valid owner barrier first');
});

test('a live health writer excludes migration and no owner file is rewritten', async t => {
  const { home, originalMarker } = fixture(t);
  const lock = await acquireNodeInstanceLock(path.join(home, 'health-probe-writer'));
  try { await assert.rejects(migrate(home), { code: 'NODE_HOME_LOCKED' }); }
  finally { await lock.release(); }
  assert.deepEqual(fs.readFileSync(path.join(home, MARKER)), originalMarker);
});

test('read-only preflight rejects a live old helper before even legacy meta recovery is allowed', async t => {
  const { home, originalMarker } = fixture(t), root = home + '.unified-recovery';
  fs.mkdirSync(root, { mode: 0o700 });
  const boot = process.platform === 'darwin' ? execFileSync('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], { encoding: 'utf8' }).trim()
    : fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  const started = process.platform === 'darwin' ? execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(process.pid)], {
    encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } }).trim()
    : fs.readFileSync('/proc/' + process.pid + '/stat', 'utf8').split(') ').at(-1).split(' ')[19];
  const pending = { schema: 'openbot.shutdown-archive/1', home, nonce: 'a'.repeat(48), status: 'archiving',
    parent: { pid: 99999999, boot, started }, helper: { pid: process.pid, boot, started } };
  const file = path.join(root, 'shutdown-pending.json'); fs.writeFileSync(file, JSON.stringify(pending), { mode: 0o600 });
  const journal = path.join(home, '.meta-profile-transaction.json'); fs.writeFileSync(journal, 'pending meta bytes');
  assert.throws(() => preflightUnifiedProfile({ home }), { code: 'UW_PROFILE_ARCHIVE_PENDING' });
  await assert.rejects(migrate(home), { code: 'UW_PROFILE_ARCHIVE_PENDING' });
  assert.deepEqual(fs.readFileSync(path.join(home, MARKER)), originalMarker);
  assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify(pending));
  assert.equal(fs.readFileSync(journal, 'utf8'), 'pending meta bytes');
});

test('independently preserved original-marker receipt must remain intact at every startup', async t => {
  const { home } = fixture(t); await migrate(home);
  const marker = readProfileMarker(home), receipt = JSON.parse(fs.readFileSync(marker.ownerReceipt.file, 'utf8'));
  receipt.originalMarker.base64 = Buffer.from('stripped').toString('base64');
  fs.writeFileSync(marker.ownerReceipt.file, JSON.stringify(receipt));
  assert.throws(() => preflightUnifiedProfile({ home }), { code: 'UW_PROFILE_RECOVERY_REQUIRED' });
});

test('stale owner handles and altered intact-schema files become sticky faults', async t => {
  const { home } = fixture(t); await migrate(home);
  const first = ownerStore(home, 'taskboard'), stale = ownerStore(home, 'taskboard');
  const value = first.read(); stale.read();
  first.write({ ...value, tasks: [...value.tasks, { id: 'new', botId: 'bot' }] });
  assert.equal(envelope(home, 'taskboard').revision, 1);
  assert.throws(() => stale.assertCurrent(), { code: 'UW_OWNER_INTEGRITY_REQUIRED' });
  assert.throws(() => stale.write(value), { code: 'UW_OWNER_INTEGRITY_REQUIRED' });
  const file = path.join(home, OWNER_FILES.taskboard), doc = envelope(home, 'taskboard');
  delete doc.payload.tasks[0].acceptedCommand;
  fs.writeFileSync(file, JSON.stringify(doc));
  assert.throws(() => first.read(), { code: 'UW_OWNER_INTEGRITY_REQUIRED' });
  assert.throws(() => ownerStore(home, 'taskboard').read(), { code: 'UW_OWNER_INTEGRITY_REQUIRED' });
});

test('uncertain runtime owner write cannot be retried by that handle, even after its rename committed', async t => {
  const { home } = fixture(t); await migrate(home);
  const store = ownerStore(home, 'taskboard', { write: (file, doc) => { atomicWrite(file, doc); throw new Error('uncertain'); } });
  const value = store.read();
  await assert.rejects(async () => store.write({ ...value, tasks: [...value.tasks, { id: 'committed', botId: 'bot' }] }), /uncertain/);
  assert.throws(() => store.write(value), /uncertain/);
  assert.throws(() => store.read(), /uncertain/);
  assert.equal(ownerStore(home, 'taskboard').read().tasks.at(-1).id, 'committed');
});

test('scheduler reconfirm, automatic and manual admission cannot override a stripped unknown ledger', async t => {
  const { home } = fixture(t); await migrate(home);
  let calls = 0;
  const scheduler = new BotHealthScheduler({ dir: home, listBots: async () => [], checkBot: async () => { calls++; } });
  try {
  assert.equal(await scheduler.ready, true);
  const file = path.join(home, OWNER_FILES['health-scheduler']), doc = envelope(home, 'health-scheduler');
  delete doc.payload.state.requests['1'.repeat(32)];
  const broken = JSON.stringify(doc); fs.writeFileSync(file, broken);
  assert.equal(scheduler.configure({ enabled: true, reconfirm: true }).reason, 'integrity_required');
  assert.throws(() => scheduler.manualAdmission().requestBoundary.reserve(), { code: 'HEALTH_PROBE_FENCED' });
  assert.equal(scheduler.canAdmit(), false);
  await scheduler.tick();
  assert.equal(calls, 0);
  assert.equal(scheduler.publicState().integrityBlocked, true);
  assert.equal(fs.readFileSync(file, 'utf8'), broken);
  } finally { await scheduler.dispose(); }
});

test('history preserves correlation facts, detects old-writer replacement and does not claim a lost record', async t => {
  const { home, payloads } = fixture(t); await migrate(home);
  const history = openBotHealthHistory(home);
  assert.equal(history.events[0].runId, 'run-prior');
  assert.equal(history.events[0].source, 'unknown');
  const sample = { botId: 'bot', layer: 'model', status: 'ok', source: 'manual', at: Date.now() };
  assert.equal(history.record(sample).recorded, true);
  assert.equal(envelope(home, 'health-history').revision, 1);
  const file = path.join(home, OWNER_FILES['health-history']);
  const oldWriter = JSON.stringify(payloads['health-history']); fs.writeFileSync(file, oldWriter);
  assert.equal(history.record(sample).reason, 'integrity_required');
  assert.equal(fs.readFileSync(file, 'utf8'), oldWriter);
  assert.throws(() => openBotHealthHistory(home), { code: 'UW_OWNER_INTEGRITY_REQUIRED' });
});

test('the existing history file cap includes the required integrity envelope', async t => {
  const { home } = fixture(t, false); await migrate(home);
  const file = path.join(home, OWNER_FILES['health-history']), before = fs.readFileSync(file);
  const history = openBotHealthHistory(home, { maxFileBytes: 100 });
  assert.ok(Buffer.byteLength(JSON.stringify(history.serialize(), null, 2) + '\n') < 100);
  assert.equal(history.persist().reason, 'file_too_large');
  assert.deepEqual(fs.readFileSync(file), before, 'a tiny raw payload cannot bypass the cap with a larger envelope');
});

test('required scheduler uncertainty stays fenced through reconfirm and reopens reserved facts as unknown', async t => {
  const { home } = fixture(t); await migrate(home);
  const scheduler = new BotHealthScheduler({ dir: home, persist: (file, doc) => { atomicWrite(file, doc); throw new Error('after rename'); } });
  try {
    assert.equal(await scheduler.ready, true);
    assert.throws(() => scheduler.manualAdmission().requestBoundary.reserve(), { code: 'HEALTH_PERSIST_FAILED' });
    assert.equal(scheduler.configure({ enabled: true, reconfirm: true }).reason, 'integrity_required');
    assert.equal(scheduler.stop().ok, false);
    assert.equal(Object.keys(envelope(home, 'health-scheduler').payload.state.requests).length, 4);
  } finally { await scheduler.dispose(); }
  const reopened = new BotHealthScheduler({ dir: home });
  try {
    assert.equal(await reopened.ready, true);
    assert.equal(Object.keys(reopened.state.requests).length, 4);
    assert.equal(reopened.publicState().unknownRequests, 3);
    assert.equal(reopened.publicState().enabled, false);
  } finally { await reopened.dispose(); }
});

test('owner checksums intentionally cannot authenticate a coherent rollback before opening a new handle', async t => {
  const { home } = fixture(t); await migrate(home);
  const file = path.join(home, OWNER_FILES.taskboard), before = fs.readFileSync(file);
  const store = ownerStore(home, 'taskboard'), payload = store.read();
  store.write({ ...payload, tasks: [...payload.tasks, { id: 'later', botId: 'bot' }] });
  fs.writeFileSync(file, before);
  assert.throws(() => store.assertCurrent(), { code: 'UW_OWNER_INTEGRITY_REQUIRED' });
  // No second durable authority exists. A new process cannot distinguish a
  // coherent old envelope from an old legitimate profile; this is a stated
  // limit, not a claim of adversarial rollback protection.
  assert.deepEqual(ownerStore(home, 'taskboard').read(), payload);
});
