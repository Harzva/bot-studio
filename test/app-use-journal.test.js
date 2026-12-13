'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { AppUseJournal, APP_USE_MAX_INTENTS } = require('../src/app-use-journal');
const { AppUseBindings } = require('../src/app-use-bindings');
const modulePath = require.resolve('../src/app-use-journal');
const canonical = value => value && typeof value === 'object' ?
  (Array.isArray(value) ? '[' + value.map(canonical).join(',') + ']' : '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}') : JSON.stringify(value);
const hash = value => crypto.createHash('sha256').update(canonical(value)).digest('hex');

// Deliberately outside the journal directory: an integration must supply this
// durable CAS through its host, not restore it alongside the intent backup.
function fileAnchor(file) {
  return {
    read() { return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null; },
    advance({ expected, next }) {
      assert.deepEqual(this.read(), expected);
      const fd = fs.openSync(file + '.tmp', 'w', 0o600);
      try { fs.writeFileSync(fd, JSON.stringify(next)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.renameSync(file + '.tmp', file);
      const dirFd = fs.openSync(path.dirname(file), 'r');
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    },
  };
}
function fixture(t) {
  // No external mount, actual application, user home, UI, or network is used.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'app-use-journal-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'journal');
  const anchorFile = path.join(root, 'host-anchor.json');
  const opts = { dir, hostId: 'host-test', bindingId: 'binding-test', provenanceId: 'host-install-test', anchor: fileAnchor(anchorFile), now: () => 1000 };
  return { root, dir, anchorFile, opts, open: () => new AppUseJournal(opts) };
}
const input = (patch = {}) => ({ journalEpoch: 1, nonce: 'caller-fixed-nonce', ownerBotId: 'bot-a', bindingRevision: 2,
  appIdentityDigest: 'a'.repeat(64), accountEvidence: { accountLocalKey: 'account-a', digest: 'account-proof' },
  conversationEvidence: { conversationLocalKey: 'chat-a', digest: 'conversation-proof' },
  body: '  e\u0301\r\n你好🙂\rＡ  ', expiresAt: 2000, ...patch });
const ref = rec => ({ journalEpoch: rec.intent.journalEpoch, requestId: rec.intent.requestId, digest: rec.digest });
const code = expected => error => error.code === expected;
const observe = { unique: true, newBubble: true, beforeObservationDigest: 'before', afterObservationDigest: 'after', targetDigest: 'target', conversationDigest: 'conversation' };

test('fixed caller nonce commits at most once; immutable digest covers all authority and exact text', t => {
  const f = fixture(t); const j = f.open(); t.after(() => j.close());
  const first = j.prepare(input());
  const sequence = j.data.sequence;
  assert.equal(first.duplicate, false);
  assert.equal(first.receipt.intent.requestId, 'app-use:1:caller-fixed-nonce');
  assert.equal(first.receipt.intent.body, input().body);
  assert.equal(first.receipt.intent.bodyNormalization, 'unicode-nfc-newlines-lf-v1');
  assert.equal(first.receipt.intent.canonicalBodyDigest, crypto.createHash('sha256').update('  é\n你好🙂\nＡ  ').digest('hex'));
  assert.equal(j.prepare(input()).duplicate, true);
  assert.equal(j.data.sequence, sequence);
  for (const patch of [{ ownerBotId: 'bot-b' }, { bindingRevision: 3 }, { appIdentityDigest: 'b'.repeat(64) },
    { accountEvidence: { digest: 'other' } }, { conversationEvidence: { digest: 'other' } },
    { body: input().body + ' ' }, { expiresAt: 3000 }]) assert.throws(() => j.prepare(input(patch)), code('APP_USE_INTENT_CONFLICT'));
  first.receipt.intent.body = 'tampered';
  const intentRef = ref(j.get(ref(first.receipt)));
  assert.equal(j.get(intentRef).intent.body, input().body);
  assert.equal(j.beginDispatch(intentRef).started, true);
  const after = j.data.sequence;
  assert.equal(j.beginDispatch(intentRef).started, false);
  assert.equal(j.prepare(input()).receipt.status, 'dispatching');
  assert.equal(j.data.sequence, after);
  j.transition(intentRef, 'dispatched_unconfirmed');
  assert.throws(() => j.transition(intentRef, 'observed_in_window', { evidence: { ...observe, newBubble: false } }), code('APP_USE_OBSERVATION_INVALID'));
  assert.equal(j.transition(intentRef, 'observed_in_window', { evidence: observe }).status, 'observed_in_window');
  assert.equal(j.beginDispatch(intentRef).started, false);
  assert.throws(() => j.transition(intentRef, 'dispatching'), code('APP_USE_TRANSITION_INVALID'));
  assert.equal(fs.statSync(j.file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(f.dir).mode & 0o777, 0o700);
});

test('expiry and state edges never revive a request; unknown resolution remains a user statement', t => {
  const f = fixture(t); let clock = 1000; f.opts.now = () => clock;
  const j = f.open(); t.after(() => j.close());
  const rec = j.prepare(input()).receipt; const r = ref(rec);
  assert.throws(() => j.transition(r, 'observed_in_window', { evidence: observe }), code('APP_USE_TRANSITION_INVALID'));
  assert.throws(() => j.transition(r, 'expired'), code('APP_USE_TRANSITION_INVALID'));
  clock = 2000;
  assert.equal(j.beginDispatch(r).receipt.status, 'expired');
  assert.equal(j.prepare(input()).receipt.status, 'expired');
  const next = ref(j.prepare(input({ nonce: 'second', expiresAt: 4000 })).receipt);
  j.beginDispatch(next);
  assert.throws(() => j.transition(next, 'failed'), code('APP_USE_TRANSITION_INVALID'));
  assert.throws(() => j.transition(next, 'canceled'), code('APP_USE_TRANSITION_INVALID'));
  j.transition(next, 'unknown');
  assert.throws(() => j.rotateEpoch(), code('APP_USE_EPOCH_UNRESOLVED'));
  const resolved = j.resolveUnknown(next, { resolution: 'user_verified_observation', statement: 'I checked the local window.' });
  assert.equal(resolved.status, 'unknown');
  assert.equal(resolved.userResolution.kind, 'user_verified_observation');
  assert.equal(j.beginDispatch(next).started, false);
  assert.throws(() => j.resolveUnknown(next, { resolution: 'dismissed', statement: 'other' }), code('APP_USE_RESOLUTION_CONFLICT'));
  assert.deepEqual(j.rotateEpoch(), { journalEpoch: 2, retiredEpochHighWater: 1 });
  assert.throws(() => j.prepare(input()), code('APP_USE_EPOCH_MISMATCH'));
  assert.throws(() => j.beginDispatch(next), code('APP_USE_EPOCH_MISMATCH'));
  assert.equal(j.prepare(input({ journalEpoch: 2, expiresAt: 4000 })).receipt.status, 'prepared');
});

test('real child crash after dispatching or unconfirmed recovers unknown, never restarts effect', t => {
  for (const stage of ['prepared', 'dispatching', 'dispatched_unconfirmed']) {
    const f = fixture(t);
    const script = `const fs=require('node:fs'); const assert=require('node:assert/strict'); const path=require('node:path');
      const {AppUseJournal}=require(${JSON.stringify(modulePath)}); const file=${JSON.stringify(f.anchorFile)};
      const anchor=(${fileAnchor.toString()})(file);
      const j=new AppUseJournal({dir:${JSON.stringify(f.dir)},hostId:'host-test',bindingId:'binding-test',provenanceId:'host-install-test',anchor,now:()=>1000});
      const rec=j.prepare(${JSON.stringify(input())}).receipt;
      const r={journalEpoch:1,requestId:rec.intent.requestId,digest:rec.digest};
      if(${JSON.stringify(stage)}!=='prepared') j.beginDispatch(r);
      if(${JSON.stringify(stage)}==='dispatched_unconfirmed') j.transition(r,'dispatched_unconfirmed');
      process.exit(77);`;
    const child = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
    assert.equal(child.status, 77, child.stderr);
    const j = f.open();
    const rec = j.list()[0];
    assert.equal(rec.status, stage === 'prepared' ? 'prepared' : 'unknown');
    if (stage !== 'prepared') assert.equal(j.beginDispatch(ref(rec)).started, false);
    j.close();
  }
});

test('corruption never falls back to stale backup; missing anchor or provenance refuses existing journal', t => {
  const f = fixture(t); const j = f.open(); j.prepare(input()); j.close();
  const good = fs.readFileSync(j.file);
  fs.writeFileSync(j.file + '.bak', good, { mode: 0o600 });
  fs.writeFileSync(j.file, '{truncated');
  assert.throws(() => f.open(), code('APP_USE_JOURNAL_INVALID'));
  fs.writeFileSync(j.file, good);
  assert.throws(() => new AppUseJournal({ ...f.opts, provenanceId: 'different-install' }), code('APP_USE_JOURNAL_INVALID'));
  fs.unlinkSync(f.anchorFile);
  assert.throws(() => f.open(), code('APP_USE_PROVENANCE_MISMATCH'));
  assert.throws(() => new AppUseJournal({ ...f.opts, anchor: null }), code('APP_USE_ANCHOR_REQUIRED'));
});

test('independent anchor detects journal rollback; full-domain restore is explicitly outside detection', t => {
  const f = fixture(t); let j = f.open(); const rec = j.prepare(input()).receipt;
  const oldJournal = fs.readFileSync(j.file); const oldAnchor = fs.readFileSync(f.anchorFile);
  j.beginDispatch(ref(rec)); j.close();
  fs.writeFileSync(j.file, oldJournal);
  assert.throws(() => f.open(), code('APP_USE_PROVENANCE_MISMATCH'));
  // This illustrates the documented limitation instead of claiming magical protection.
  fs.writeFileSync(f.anchorFile, oldAnchor);
  j = f.open(); assert.equal(j.list()[0].status, 'prepared'); j.close();
});

test('rename failure after durable fence poisons writer and reopening fails closed', t => {
  const f = fixture(t); const j = f.open(); const rec = j.prepare(input()).receipt;
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => { if (to === j.file) throw Object.assign(new Error('injected'), { code: 'EIO' }); return rename(from, to); };
  try { assert.throws(() => j.beginDispatch(ref(rec)), code('EIO')); } finally { fs.renameSync = rename; }
  assert.throws(() => j.beginDispatch(ref(rec)), code('APP_USE_JOURNAL_CLOSED'));
  assert.equal(JSON.parse(fs.readFileSync(j.file)).intents[rec.intent.requestId].status, 'prepared');
  j.close();
  assert.throws(() => f.open(), code('APP_USE_PROVENANCE_MISMATCH'));
});

test('live concurrent writers, stale locks, recovery guards and non-private storage fail safely', t => {
  const f = fixture(t); const j = f.open();
  assert.throws(() => f.open(), code('APP_USE_LOCKED'));
  const script = `const {AppUseJournal}=require(${JSON.stringify(modulePath)});try {new AppUseJournal({dir:${JSON.stringify(f.dir)},hostId:'host-test',bindingId:'binding-test',provenanceId:'host-install-test',anchor:{read(){return null},advance(){}}});process.exit(2)}catch(e){process.stdout.write(e.code)}`;
  const child = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
  assert.equal(child.stdout, 'APP_USE_LOCKED');
  j.close();
  fs.writeFileSync(path.join(f.dir, 'app-use.lock.recovering'), 'stale guard', { mode: 0o600 });
  assert.throws(() => f.open(), code('APP_USE_LOCK_RECOVERY_REQUIRED'));
  fs.unlinkSync(path.join(f.dir, 'app-use.lock.recovering'));
  fs.writeFileSync(path.join(f.dir, 'app-use.lock'), JSON.stringify({ pid: process.pid, host: 'foreign-host' }), { mode: 0o600 });
  assert.throws(() => f.open(), code('APP_USE_LOCKED'));
  fs.unlinkSync(path.join(f.dir, 'app-use.lock'));
  fs.chmodSync(f.dir, 0o755);
  assert.throws(() => f.open(), code('APP_USE_STORAGE_NOT_PRIVATE'));
});

test('4096 current-epoch tombstones stay until safe atomic rotation; unresolved intents block it', t => {
  const f = fixture(t); let j = f.open(); const seed = j.prepare(input()).receipt; j.close();
  const data = JSON.parse(fs.readFileSync(j.file)); data.intents = {};
  for (let i = 0; i < APP_USE_MAX_INTENTS; i++) {
    const rec = structuredClone(seed);
    rec.intent.nonce = 'nonce-' + i; rec.intent.requestId = 'app-use:1:nonce-' + i;
    rec.digest = hash(rec.intent); rec.status = 'canceled'; data.intents[rec.intent.requestId] = rec;
  }
  data.intents['app-use:1:nonce-0'].status = 'unknown';
  fs.writeFileSync(j.file, JSON.stringify(data));
  const fence = JSON.parse(fs.readFileSync(f.anchorFile)); fence.journalDigest = hash(data); fs.writeFileSync(f.anchorFile, JSON.stringify(fence));
  j = f.open();
  assert.equal(j.list().length, 4096);
  assert.throws(() => j.prepare(input({ nonce: 'overflow' })), code('APP_USE_JOURNAL_FULL'));
  assert.throws(() => j.rotateEpoch(), code('APP_USE_EPOCH_UNRESOLVED'));
  const first = j.get({ journalEpoch: 1, requestId: 'app-use:1:nonce-0' });
  assert.equal(j.prepare(input({ nonce: 'nonce-0' })).receipt.status, 'unknown');
  j.resolveUnknown(ref(first), { resolution: 'dismissed', statement: 'Discard old request; do not resend.' });
  assert.equal(j.list().length, 4096);
  j.rotateEpoch(); j.close();
  j = f.open(); assert.equal(j.journalEpoch, 2); assert.equal(j.retiredEpochHighWater, 1); assert.equal(j.list().length, 0);
  assert.throws(() => j.get(ref(first)), code('APP_USE_EPOCH_MISMATCH'));
  j.close();
});

test('lost acknowledgement after atomic rename recovers the durable dispatch as unknown', t => {
  const f = fixture(t); const j = f.open(); const rec = j.prepare(input()).receipt;
  const fsync = fs.fsyncSync;
  fs.fsyncSync = fd => {
    if (fs.fstatSync(fd).isDirectory() && fs.existsSync(j.file) &&
        JSON.parse(fs.readFileSync(j.file)).intents[rec.intent.requestId].status === 'dispatching') {
      throw Object.assign(new Error('lost directory acknowledgement'), { code: 'EIO' });
    }
    return fsync(fd);
  };
  try { assert.throws(() => j.beginDispatch(ref(rec)), code('EIO')); } finally { fs.fsyncSync = fsync; }
  assert.throws(() => j.get(ref(rec)), code('APP_USE_JOURNAL_CLOSED'));
  j.close();
  const reopened = f.open();
  assert.equal(reopened.get(ref(rec)).status, 'unknown');
  assert.equal(reopened.beginDispatch(ref(rec)).started, false);
  reopened.close();
});

test('native text and canonical UTF-8 field bounds reject invalid inputs before any durable intent', t => {
  const f = fixture(t); const j = f.open(); t.after(() => j.close());
  const before = j.data.sequence;
  for (const body of ['', 'x'.repeat(4097), 'before\0after', '\uD800', '\uDC00']) {
    assert.throws(() => j.prepare(input({ body })), codedInput);
  }
  for (const patch of [{ ownerBotId: 'a'.repeat(81) }, { ownerBotId: '__proto__' }, { appIdentityDigest: 'not-a-digest' },
    { accountEvidence: { payload: '界'.repeat(22000) } }, { conversationEvidence: { payload: 'x'.repeat(65536) } }]) {
    assert.throws(() => j.prepare(input(patch)), codedInput);
  }
  let deep = {}; for (let i = 0; i < 40; i++) deep = { next: deep };
  assert.throws(() => j.prepare(input({ accountEvidence: deep })), codedInput);
  assert.throws(() => j.prepare(input({ accountEvidence: { undefinedField: undefined } })), codedInput);
  assert.equal(j.list().length, 0); assert.equal(j.data.sequence, before);
  const boundary = j.prepare(input({ body: '🙂'.repeat(2048) })).receipt;
  assert.equal(boundary.intent.body.length, 4096);
  assert.equal(boundary.intent.body, '🙂'.repeat(2048));
  const r = ref(boundary); j.beginDispatch(r);
  assert.throws(() => j.transition(r, 'unknown', { errorCode: 'x'.repeat(129) }), codedInput);
  assert.throws(() => j.transition(r, 'unknown', { evidence: { payload: '界'.repeat(11000) } }), codedInput);
  j.transition(r, 'unknown');
  assert.throws(() => j.resolveUnknown(r, { resolution: 'dismissed', statement: 'x'.repeat(4097) }), code('APP_USE_RESOLUTION_INVALID'));
  assert.throws(() => j.resolveUnknown(r, { resolution: 'dismissed', statement: '\0' }), code('APP_USE_RESOLUTION_INVALID'));
  assert.equal(j.get(r).status, 'unknown'); assert.equal(j.get(r).userResolution, undefined);
});
function codedInput(error) { return ['APP_USE_INTENT_INVALID', 'APP_USE_INPUT_TOO_LARGE'].includes(error.code); }
const recoveryIssuers = new WeakMap();
function recoveryFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'app-use-recovery-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const control = { ordinary: true, recovery: true, calls: [] };
  const store = new AppUseBindings({ dir: path.join(root, 'host-store'), hostId: 'host-test', now: () => 1000,
    assertAuthority: request => {
      control.calls.push(request);
      if (request.operation.startsWith('journal.recovery.')) return control.recovery;
      if (!control.ordinary) return false;
      return request.operation === 'create' ? { authorized: true, confirmationReceiptId: request.confirmation.receiptId } : true;
    } });
  t.after(() => store.close());
  let binding = store.create({ ownerBotId: 'bot-a', application: { bundleId: 'fixture.app', executablePath: '/fixture.app/fixture',
    authorizationId: 'b'.repeat(64), installationDigest: 'a'.repeat(64), persistable: true }, capabilities: ['act'], adapterId: '', confirmation: { receiptId: 'confirmed' } });
  binding = store.revise(binding.bindingId, { botId: binding.ownerBotId, revision: 1, capabilities: ['act', 'observe'] });
  const dir = path.join(root, 'journal'), opts = { dir, ...store.journalAuthority(binding.bindingId, { botId: binding.ownerBotId, revision: binding.revision }), now: () => 1000 };
  return { root, dir, opts, anchorFile: store.file, store, binding, control, open() { const journal = new AppUseJournal(opts); recoveryIssuers.set(journal, { store, binding }); return journal; } };
}
function recoveryAuthority(journal, intentRef) {
  const { store, binding } = recoveryIssuers.get(journal);
  return store.journalRecoveryAuthority(binding.bindingId, { botId: binding.ownerBotId, revision: journal.get(intentRef).intent.bindingRevision }, journal.recoveryRequest(intentRef));
}

test('negative settlement keeps the same lock and normal anchor, changing only one pending record', t => {
  const f = recoveryFixture(t), j = f.open(); t.after(() => j.close());
  const first = ref(j.prepare(input()).receipt), second = ref(j.prepare(input({ nonce: 'other-intent' })).receipt);
  j.beginDispatch(first); j.beginDispatch(second);
  const lock = fs.readFileSync(j.lock), inode = fs.statSync(j.lock).ino, other = j.get(second), normalAnchor = j.anchor, originalIntent = j.get(first).intent;
  const captured = j.recoveryRequest(first), saved = structuredClone(captured);
  captured.intentRef.requestId = 'tampered-copy'; assert.deepEqual(j.recoveryRequest(first), saved);
  const capability = recoveryAuthority(j, first);
  assert.deepEqual(capability.request, saved);
  const settled = j.settleUnknown(first, capability, { errorCode: 'ABORTED_AFTER_TYPE' });
  assert.equal(settled.status, 'unknown'); assert.equal(settled.errorCode, 'ABORTED_AFTER_TYPE');
  assert.equal(j.anchor, normalAnchor); assert.equal(fs.statSync(j.lock).ino, inode); assert.deepEqual(fs.readFileSync(j.lock), lock);
  assert.deepEqual(j.get(second), other); assert.deepEqual(settled.intent, originalIntent);
  assert.throws(() => f.open(), code('APP_USE_LOCKED'));
  assert.throws(() => j.settleUnknown(first, capability), code('APP_USE_RECOVERY_STATE_INVALID'));
  assert.equal(j.beginDispatch(first).started, false);
  assert.equal(j.prepare(input()).receipt.status, 'unknown');
});

test('negative settlement rejects new IDs, other intent, changed digest, epoch and stale fence', t => {
  const f = recoveryFixture(t), j = f.open(); t.after(() => j.close());
  const first = ref(j.prepare(input()).receipt), second = ref(j.prepare(input({ nonce: 'second-pending' })).receipt);
  assert.throws(() => j.recoveryRequest(first), code('APP_USE_RECOVERY_STATE_INVALID'));
  j.beginDispatch(first); j.beginDispatch(second);
  const capability = recoveryAuthority(j, first), bytes = fs.readFileSync(j.file);
  assert.throws(() => j.settleUnknown(second, capability), code('APP_USE_RECOVERY_SCOPE_DENIED'));
  assert.throws(() => j.settleUnknown({ ...first, requestId: 'app-use:1:new-id' }, capability), code('APP_USE_INTENT_NOT_FOUND'));
  assert.throws(() => j.settleUnknown({ ...first, digest: 'b'.repeat(64) }, capability), code('APP_USE_INTENT_CONFLICT'));
  assert.throws(() => j.settleUnknown({ ...first, journalEpoch: 2 }, capability), code('APP_USE_EPOCH_MISMATCH'));
  assert.deepEqual(fs.readFileSync(j.file), bytes);
  j.prepare(input({ nonce: 'advance-the-fence' }));
  assert.throws(() => j.settleUnknown(first, capability), code('APP_USE_RECOVERY_SCOPE_DENIED'));
  assert.equal(j.get(first).status, 'dispatching');
});

test('settlement after revoked ordinary anchor uses only its negative CAS and preserves unrelated intents', t => {
  const f = recoveryFixture(t), j = f.open(); t.after(() => j.close());
  const intentRef = ref(j.prepare(input()).receipt); j.beginDispatch(intentRef); j.transition(intentRef, 'dispatched_unconfirmed');
  const capability = recoveryAuthority(j, intentRef);
  f.control.ordinary = false;
  const result = j.settleUnknown(intentRef, capability, { errorCode: 'BOT_DELETED' });
  assert.equal(result.status, 'unknown'); assert.equal(f.control.calls.filter(request => request.operation === 'journal.recovery.advance').length, 1);
  assert.throws(() => j.prepare(input({ nonce: 'no-positive-recovery-right' })), code('APP_USE_AUTHORITY_DENIED'));
  assert.equal(f.control.calls.filter(request => request.operation === 'journal.recovery.advance').length, 1);
});

test('corrupt or changed journal is preserved on in-place recovery and poisons the held writer', t => {
  for (const mutate of [() => '{truncated', data => JSON.stringify({ ...JSON.parse(data), sequence: 999 })]) {
    const f = recoveryFixture(t), j = f.open(), intentRef = ref(j.prepare(input()).receipt); j.beginDispatch(intentRef);
    const capability = recoveryAuthority(j, intentRef), anchor = fs.readFileSync(f.anchorFile);
    const corrupt = mutate(fs.readFileSync(j.file, 'utf8')); fs.writeFileSync(j.file, corrupt);
    assert.throws(() => j.settleUnknown(intentRef, capability), error => ['APP_USE_JOURNAL_INVALID', 'APP_USE_PROVENANCE_MISMATCH'].includes(error.code));
    assert.equal(fs.readFileSync(j.file, 'utf8'), corrupt); assert.deepEqual(fs.readFileSync(f.anchorFile), anchor);
    assert.throws(() => j.get(intentRef), code('APP_USE_JOURNAL_CLOSED')); j.close();
  }
});

test('negative persistence ambiguity poisons the writer without dropping its held lock', t => {
  const f = recoveryFixture(t), j = f.open(), intentRef = ref(j.prepare(input()).receipt); j.beginDispatch(intentRef);
  const capability = recoveryAuthority(j, intentRef), lock = fs.readFileSync(j.lock), rename = fs.renameSync;
  fs.renameSync = (from, to) => { if (to === j.file) throw Object.assign(new Error('negative rename failure'), { code: 'EIO' }); return rename(from, to); };
  try { assert.throws(() => j.settleUnknown(intentRef, capability), code('EIO')); } finally { fs.renameSync = rename; }
  assert.deepEqual(fs.readFileSync(j.lock), lock); assert.throws(() => j.recoveryRequest(intentRef), code('APP_USE_JOURNAL_CLOSED'));
  j.close(); assert.throws(() => f.open(), code('APP_USE_PROVENANCE_MISMATCH'));
});
