'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { AppUseBindings, APP_USE_MAX_BINDINGS } = require('../src/app-use-bindings');
const { AppUseJournal } = require('../src/app-use-journal');
const modulePath = require.resolve('../src/app-use-bindings');
const coded = expected => error => error.code === expected;
const app = () => ({ bundleId: 'test.controlled.app', executablePath: '/test/controlled.app/Contents/MacOS/Controlled', authorizationId: 'b'.repeat(64), persistable: true, installationDigest: 'a'.repeat(64) });
const createInput = (patch = {}) => ({ ownerBotId: 'bot-a', application: app(), capabilities: ['observe', 'act'], adapterId: 'test-adapter', confirmation: { receiptId: 'host-approved-receipt' }, ...patch });
const approve = request => request.operation === 'create' ? { authorized: true, confirmationReceiptId: request.confirmation.receiptId } : true;
const initialFence = authority => ({ hostId: authority.hostId, bindingId: authority.bindingId, provenanceId: authority.provenanceId,
  journalEpoch: 1, retiredEpochHighWater: 0, sequence: 1, journalDigest: 'd'.repeat(64) });
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'app-use-bindings-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'host-store');
  const opts = { dir, hostId: 'test-host', assertAuthority: approve, now: () => 1000 };
  return { root, dir, opts, open: () => new AppUseBindings(opts) };
}
function journal(f, store, binding) {
  return new AppUseJournal({ dir: path.join(f.root, 'journals', binding.bindingId),
    ...store.journalAuthority(binding.bindingId, { botId: binding.ownerBotId, revision: binding.revision }), now: () => 1000 });
}
const intent = binding => ({ journalEpoch: 1, nonce: 'fixed-caller', ownerBotId: binding.ownerBotId, bindingRevision: binding.revision,
  appIdentityDigest: binding.application.installationDigest, accountEvidence: { proof: 'account' }, conversationEvidence: { proof: 'conversation' }, body: 'synthetic only', expiresAt: 2000 });
const ref = rec => ({ journalEpoch: rec.intent.journalEpoch, requestId: rec.intent.requestId, digest: rec.digest });

test('host-verified confirmation creates opaque durable binding; runtime handles never persist', t => {
  const f = fixture(t); const calls = []; f.opts.assertAuthority = request => { calls.push(request); return approve(request); };
  const store = f.open();
  assert.throws(() => store.create(createInput({ confirmation: true })), coded('APP_USE_CONFIRMATION_REQUIRED'));
  assert.throws(() => store.create(createInput({ application: { ...app(), pid: 123, windowId: 22, targetId: 'runtime' } })), coded('APP_USE_APPLICATION_INVALID'));
  assert.throws(() => store.create(createInput({ application: { ...app(), persistable: false } })), coded('APP_USE_APPLICATION_INVALID'));
  const binding = store.create(createInput({ confirmation: { receiptId: 'host-approved-receipt', runtimePID: 12345, targetId: 'confirmation-runtime-only' } }));
  assert.match(binding.bindingId, /^[a-f0-9-]{36}$/);
  assert.equal(binding.revision, 1); assert.equal(binding.bodyNormalization, 'unicode-nfc-newlines-lf-v1');
  assert.deepEqual(binding.capabilities, ['act', 'observe']);
  assert.equal(calls[0].operation, 'create'); assert.deepEqual(calls[0].application, app());
  assert.doesNotMatch(fs.readFileSync(store.file, 'utf8'), /runtimePID|targetId|windowId|12345/);
  binding.application.bundleId = 'mutated-copy';
  assert.equal(store.get(binding.bindingId, { botId: 'bot-a' }).application.bundleId, app().bundleId);
  const file = store.file; store.close();
  const reopened = f.open(); assert.equal(reopened.get(binding.bindingId, { botId: 'bot-a' }).revision, 1); reopened.close();
  assert.equal(fs.statSync(file).mode & 0o777, 0o600); assert.equal(fs.statSync(f.dir).mode & 0o777, 0o700);
});

test('bare approval booleans, unapproved receipts, asynchronous or revoked host authority deny access', t => {
  const f = fixture(t); let auth = approve; f.opts.assertAuthority = request => auth(request);
  const store = f.open(); t.after(() => store.close());
  auth = () => true;
  assert.throws(() => store.create(createInput()), coded('APP_USE_CONFIRMATION_REQUIRED'));
  auth = () => ({ authorized: true, confirmationReceiptId: 'different-receipt' });
  assert.throws(() => store.create(createInput()), coded('APP_USE_CONFIRMATION_REQUIRED'));
  auth = approve; const binding = store.create(createInput());
  auth = async () => true;
  assert.throws(() => store.get(binding.bindingId, { botId: 'bot-a' }), coded('APP_USE_AUTHORITY_DENIED'));
  auth = () => false;
  assert.throws(() => store.list({ botId: 'bot-a' }), coded('APP_USE_AUTHORITY_DENIED'));
  auth = () => { throw new Error('private host policy detail'); };
  assert.throws(() => store.journalAuthority(binding.bindingId, { botId: 'bot-a' }), error => error.code === 'APP_USE_AUTHORITY_DENIED' && !error.message.includes('private'));
});

test('owner scope isolates Bots and revisions revoke existing handles without mutating app identity', t => {
  const f = fixture(t); const store = f.open(); t.after(() => store.close());
  const a = store.create(createInput()); const b = store.create(createInput({ ownerBotId: 'bot-b' }));
  assert.deepEqual(store.list({ botId: 'bot-a' }).map(v => v.bindingId), [a.bindingId]);
  for (const op of [() => store.get(a.bindingId, { botId: 'bot-b' }), () => store.journalAuthority(a.bindingId, { botId: 'bot-b' }),
    () => store.revise(a.bindingId, { botId: 'bot-b', revision: 1, capabilities: ['observe'] }),
    () => store.revoke(a.bindingId, { botId: 'bot-b', revision: 1 })]) assert.throws(op, coded('APP_USE_BINDING_SCOPE_DENIED'));
  const stale = store.journalAuthority(a.bindingId, { botId: 'bot-a', revision: 1 });
  assert.throws(() => store.revise(a.bindingId, { botId: 'bot-a', revision: 1, capabilities: ['observe'], application: app() }), coded('APP_USE_APPLICATION_IMMUTABLE'));
  const revised = store.revise(a.bindingId, { botId: 'bot-a', revision: 1, capabilities: ['observe'] });
  assert.equal(revised.revision, 2); assert.deepEqual(revised.application, app());
  assert.throws(() => stale.anchor.read(stale), coded('APP_USE_BINDING_REVISION_MISMATCH'));
  assert.throws(() => stale.anchor.advance({ expected: null, next: initialFence(stale) }), coded('APP_USE_BINDING_REVISION_MISMATCH'));
  assert.throws(() => store.get(a.bindingId, { botId: 'bot-a', revision: 1 }), coded('APP_USE_BINDING_REVISION_MISMATCH'));
  const current = store.journalAuthority(a.bindingId, { botId: 'bot-a', revision: 2 });
  const revoked = store.revoke(a.bindingId, { botId: 'bot-a', revision: 2 });
  assert.equal(revoked.revision, 3); assert.equal(revoked.status, 'revoked'); assert.deepEqual(revoked.capabilities, []);
  assert.throws(() => current.anchor.read(current), coded('APP_USE_BINDING_REVISION_MISMATCH'));
  assert.throws(() => store.journalAuthority(a.bindingId, { botId: 'bot-a' }), coded('APP_USE_BINDING_REVOKED'));
  assert.throws(() => store.revise(a.bindingId, { botId: 'bot-a', revision: 3, capabilities: ['act'] }), coded('APP_USE_BINDING_REVOKED'));
  assert.equal(store.get(b.bindingId, { botId: 'bot-b' }).status, 'active');
  assert.ok(store.data.anchors[a.bindingId]); assert.equal(store.list({ botId: 'bot-a' })[0].status, 'revoked');
});

test('creation and anchor reservation are atomic; uninitialized reservation survives a child crash', t => {
  const f = fixture(t);
  const script = `const {AppUseBindings}=require(${JSON.stringify(modulePath)});
    const s=new AppUseBindings({dir:${JSON.stringify(f.dir)},hostId:'test-host',assertAuthority:(${approve.toString()}),now:()=>1000});
    const b=s.create(${JSON.stringify(createInput())});process.stdout.write(b.bindingId);process.exit(77);`;
  const child = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' }); assert.equal(child.status, 77, child.stderr);
  const store = f.open();
  const binding = store.get(child.stdout, { botId: 'bot-a' });
  const authority = store.journalAuthority(binding.bindingId, { botId: 'bot-a' });
  assert.equal(authority.anchor.read(authority), null);
  const j = journal(f, store, binding); assert.equal(j.journalEpoch, 1); j.close();
  assert.equal(authority.anchor.read(authority).sequence, 1);
  store.close();
  const reopened = f.open(); const again = journal(f, reopened, binding); assert.equal(again.list().length, 0); again.close(); reopened.close();
});

test('durable independent anchor CAS detects stale writes and restored journal but retains tombstones', t => {
  const f = fixture(t); const store = f.open(); const binding = store.create(createInput());
  const authority = store.journalAuthority(binding.bindingId, { botId: 'bot-a' });
  const j = journal(f, store, binding); const rec = j.prepare(intent(binding)).receipt;
  const oldJournal = fs.readFileSync(j.file);
  const prior = authority.anchor.read(authority);
  assert.throws(() => authority.anchor.advance({ expected: null, next: initialFence(authority) }), coded('APP_USE_ANCHOR_CONFLICT'));
  assert.throws(() => authority.anchor.advance({ expected: prior, next: { ...prior, sequence: prior.sequence - 1 } }), coded('APP_USE_ANCHOR_CONFLICT'));
  assert.throws(() => authority.anchor.read({ hostId: 'other', bindingId: binding.bindingId }), coded('APP_USE_ANCHOR_SCOPE_DENIED'));
  j.beginDispatch(ref(rec)); j.close();
  fs.writeFileSync(j.file, oldJournal);
  assert.throws(() => journal(f, store, binding), coded('APP_USE_PROVENANCE_MISMATCH'));
  const anchorBeforeRevoke = structuredClone(store.data.anchors[binding.bindingId]);
  store.revoke(binding.bindingId, { botId: 'bot-a', revision: 1 });
  assert.deepEqual(store.data.anchors[binding.bindingId], anchorBeforeRevoke);
  store.close();
  const reopened = f.open(); assert.equal(reopened.get(binding.bindingId, { botId: 'bot-a' }).status, 'revoked');
  assert.deepEqual(reopened.data.anchors[binding.bindingId], anchorBeforeRevoke); reopened.close();
});

test('crash after first anchor advance and before journal creation refuses reinitialization', t => {
  const f = fixture(t); const store = f.open(); const binding = store.create(createInput());
  const authority = store.journalAuthority(binding.bindingId, { botId: 'bot-a' });
  authority.anchor.advance({ expected: null, next: initialFence(authority) });
  store.close();
  const reopened = f.open();
  assert.throws(() => journal(f, reopened, binding), coded('APP_USE_PROVENANCE_MISMATCH'));
  assert.equal(reopened.data.anchors[binding.bindingId].state, 'initialized');
  const replacement = reopened.create(createInput()); assert.notEqual(replacement.bindingId, binding.bindingId);
  const newJournal = journal(f, reopened, replacement); newJournal.close(); reopened.close();
});

test('missing anchors, corrupted version and host mismatch fail closed without stale backup fallback', t => {
  for (const mutate of [data => { delete data.anchors[Object.keys(data.bindings)[0]]; }, data => { data.version = 999; },
    data => { data.hostId = 'other-host'; }, data => { data.bindings[Object.keys(data.bindings)[0]].application.pid = 123; }]) {
    const f = fixture(t); const store = f.open(); store.create(createInput()); store.close();
    const old = fs.readFileSync(store.file, 'utf8'); fs.writeFileSync(store.file + '.bak', old, { mode: 0o600 });
    const data = JSON.parse(old); mutate(data); fs.writeFileSync(store.file, JSON.stringify(data));
    assert.throws(() => f.open(), error => ['APP_USE_BINDINGS_INVALID', 'APP_USE_APPLICATION_INVALID'].includes(error.code));
  }
  const f = fixture(t); const store = f.open(); store.close(); fs.unlinkSync(store.file);
  assert.throws(() => f.open(), coded('APP_USE_BINDINGS_MISSING'));
});

test('single writer and private storage are required; lost persistence acknowledgement poisons old handles', t => {
  const f = fixture(t); const store = f.open(); const binding = store.create(createInput());
  assert.throws(() => f.open(), coded('APP_USE_LOCKED'));
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => { if (to === store.file) throw Object.assign(new Error('injected'), { code: 'EIO' }); return rename(from, to); };
  try { assert.throws(() => store.revoke(binding.bindingId, { botId: 'bot-a', revision: 1 }), coded('EIO')); } finally { fs.renameSync = rename; }
  assert.throws(() => store.get(binding.bindingId, { botId: 'bot-a' }), coded('APP_USE_BINDINGS_CLOSED'));
  store.close();
  const reopened = f.open(); assert.equal(reopened.get(binding.bindingId, { botId: 'bot-a' }).revision, 1); reopened.close();
  fs.chmodSync(f.dir, 0o755); assert.throws(() => f.open(), coded('APP_USE_STORAGE_NOT_PRIVATE'));
});

test('bounded capacity counts revoked tombstones and preserves every anchor', t => {
  const f = fixture(t); let store = f.open(); const seed = store.create(createInput()); store.close();
  const data = JSON.parse(fs.readFileSync(store.file)); data.bindings = {}; data.anchors = {};
  for (let i = 0; i < APP_USE_MAX_BINDINGS; i++) {
    const bindingId = crypto.randomUUID(); data.bindings[bindingId] = { ...seed, bindingId, status: 'revoked', revision: 2, capabilities: [] };
    data.anchors[bindingId] = { state: 'uninitialized', provisionedAt: 1000 };
  }
  fs.writeFileSync(store.file, JSON.stringify(data));
  store = f.open(); assert.equal(store.list({ botId: 'bot-a' }).length, 4096);
  assert.throws(() => store.create(createInput()), coded('APP_USE_BINDINGS_FULL'));
  assert.equal(Object.keys(store.data.anchors).length, 4096); store.close();
});

test('signed identity fields and confirmation serialization have explicit byte bounds', t => {
  const f = fixture(t); const store = f.open(); t.after(() => store.close());
  for (const patch of [{ bundleId: 'x'.repeat(256) }, { executablePath: '/' + 'x'.repeat(4096) },
    { authorizationId: 'x'.repeat(1025) }, { installationDigest: 'not-64-hex' }, { authorizationId: 'bad\0identity' },
    { executablePath: '/bad/\uD800' }, { targetId: 'runtime' }, { windowId: 42 }, { pid: 123 }]) {
    assert.throws(() => store.create(createInput({ application: { ...app(), ...patch } })), coded('APP_USE_APPLICATION_INVALID'));
  }
  assert.throws(() => store.create(createInput({ confirmation: { receiptId: 'r'.repeat(257) } })), coded('APP_USE_CONFIRMATION_REQUIRED'));
  assert.throws(() => store.create(createInput({ confirmation: { receiptId: 'host-approved-receipt', data: '界'.repeat(6000) } })), coded('APP_USE_INPUT_TOO_LARGE'));
  assert.equal(store.list({ botId: 'bot-a' }).length, 0);
});
test('revoked binding retains owner/provenance for one exact in-place negative settlement', t => {
  const f = fixture(t), calls = []; let allowed = true, operationLive = true, pinned;
  f.opts.assertAuthority = request => {
    calls.push(request);
    if (request.operation.startsWith('journal.recovery.')) return operationLive && request.ownerBotId === 'bot-a' &&
      request.sourceRevision === 1 && request.binding.revision === 2 && request.binding.status === 'revoked' &&
      JSON.stringify(request.recoveryRequest) === JSON.stringify(pinned);
    return allowed ? approve(request) : false;
  };
  const store = f.open(); t.after(() => store.close()); const binding = store.create(createInput()), j = journal(f, store, binding); t.after(() => j.close());
  const normal = j.anchor, record = j.prepare(intent(binding)).receipt, intentRef = ref(record); j.beginDispatch(intentRef);
  const request = j.recoveryRequest(intentRef); pinned = structuredClone(request);
  const lock = fs.readFileSync(j.lock), inode = fs.statSync(j.lock).ino;
  store.revoke(binding.bindingId, { botId: 'bot-a', revision: 1 }); allowed = false;
  assert.throws(() => normal.read({ hostId: store.hostId, bindingId: binding.bindingId }), coded('APP_USE_BINDING_REVISION_MISMATCH'));
  const recovery = store.journalRecoveryAuthority(binding.bindingId, { botId: 'bot-a', revision: 1 }, request);
  assert.equal(Object.isFrozen(recovery), true); assert.equal(Object.isFrozen(recovery.request), true); assert.equal(Object.isFrozen(recovery.request.anchor), true);
  request.intentRef.requestId = 'mutated-caller-copy'; assert.deepEqual(recovery.request, pinned);
  assert.equal(recovery.read, undefined); assert.equal(recovery.prepare, undefined);
  assert.throws(() => new AppUseJournal({ dir: path.join(f.root, 'no-new-writer'), hostId: 'test-host', bindingId: binding.bindingId, provenanceId: store.data.provenanceId, anchor: recovery }), coded('APP_USE_ANCHOR_REQUIRED'));
  const settled = j.settleUnknown(intentRef, recovery, { errorCode: 'BOT_DELETED' });
  assert.equal(settled.status, 'unknown'); assert.equal(j.anchor, normal); assert.deepEqual(fs.readFileSync(j.lock), lock); assert.equal(fs.statSync(j.lock).ino, inode);
  assert.equal(store.data.bindings[binding.bindingId].ownerBotId, 'bot-a'); assert.equal(store.data.bindings[binding.bindingId].status, 'revoked');
  assert.equal(store.data.anchors[binding.bindingId].value.sequence, pinned.anchor.sequence + 1);
  assert.equal(calls.filter(request => request.operation === 'journal.recovery.advance').length, 1);
  assert.throws(() => recovery.advance({ expected: pinned.anchor, next: { ...pinned.anchor, sequence: pinned.anchor.sequence + 1, journalDigest: 'f'.repeat(64) } }), coded('APP_USE_RECOVERY_CONSUMED'));
  assert.throws(() => j.settleUnknown(intentRef, recovery), coded('APP_USE_RECOVERY_STATE_INVALID'));
  operationLive = false; assert.throws(() => store.journalRecoveryAuthority(binding.bindingId, { botId: 'bot-a', revision: 1 }, pinned), coded('APP_USE_AUTHORITY_DENIED'));
});

test('recovery issuance rejects cross-Bot/revision/provenance, uninitialized or missing anchors', t => {
  const f = fixture(t), store = f.open(); t.after(() => store.close()); const binding = store.create(createInput()), j = journal(f, store, binding); t.after(() => j.close());
  const record = j.prepare(intent(binding)).receipt, intentRef = ref(record); j.beginDispatch(intentRef); const request = j.recoveryRequest(intentRef);
  for (const [scope, changed] of [
    [{ botId: 'bot-b', revision: 1 }, request],
    [{ botId: 'bot-a', revision: 2 }, request],
    [{ botId: 'bot-a', revision: 2 }, { ...request, bindingRevision: 2 }],
    [{ botId: 'bot-a', revision: 1 }, { ...request, ownerBotId: 'bot-b' }],
    [{ botId: 'bot-a', revision: 1 }, { ...request, anchor: null }],
    [{ botId: 'bot-a', revision: 1 }, { ...request, anchor: { ...request.anchor, provenanceId: crypto.randomUUID() } }],
    [{ botId: 'bot-a', revision: 1 }, { ...request, intentRef: { ...request.intentRef, journalEpoch: 2 } }]
  ]) assert.throws(() => store.journalRecoveryAuthority(binding.bindingId, scope, changed));
  const uninitialized = store.create(createInput());
  assert.throws(() => store.journalRecoveryAuthority(uninitialized.bindingId, { botId: 'bot-a', revision: 1 }, { ...request, anchor: { ...request.anchor, bindingId: uninitialized.bindingId } }), coded('APP_USE_ANCHOR_CONFLICT'));
  delete store.data.anchors[binding.bindingId];
  assert.throws(() => store.journalRecoveryAuthority(binding.bindingId, { botId: 'bot-a', revision: 1 }, request), coded('APP_USE_ANCHOR_CONFLICT'));
});

test('negative CAS denies null, stale fence, epoch/highwater/provenance changes and burns each attempted token', t => {
  const mutations = [
    ({ expected, next }) => ({ expected: null, next }),
    ({ expected, next }) => ({ expected: { ...expected, sequence: expected.sequence - 1 }, next }),
    ({ expected, next }) => ({ expected, next: { ...next, journalEpoch: next.journalEpoch + 1, retiredEpochHighWater: next.retiredEpochHighWater + 1 } }),
    ({ expected, next }) => ({ expected, next: { ...next, retiredEpochHighWater: next.retiredEpochHighWater + 1 } }),
    ({ expected, next }) => ({ expected, next: { ...next, provenanceId: crypto.randomUUID() } }),
    ({ expected, next }) => ({ expected, next: { ...next, sequence: next.sequence + 1 } })
  ];
  for (const mutate of mutations) {
    const f = fixture(t), store = f.open(), binding = store.create(createInput()), j = journal(f, store, binding);
    const intentRef = ref(j.prepare(intent(binding)).receipt); j.beginDispatch(intentRef); const request = j.recoveryRequest(intentRef);
    const capability = store.journalRecoveryAuthority(binding.bindingId, { botId: 'bot-a', revision: 1 }, request), bytes = fs.readFileSync(store.file);
    const valid = { recoveryRequest: request, expected: request.anchor, next: { ...request.anchor, sequence: request.anchor.sequence + 1, journalDigest: 'f'.repeat(64) } };
    assert.throws(() => capability.advance({ ...mutate(valid), recoveryRequest: request })); assert.deepEqual(fs.readFileSync(store.file), bytes);
    assert.throws(() => capability.advance(valid), coded('APP_USE_RECOVERY_CONSUMED')); j.close(); store.close();
  }
});
test('issued negative capabilities recheck live host Operation and exact current anchor at CAS time', t => {
  for (const revokeOperation of [true, false]) {
    const f = fixture(t); let live = true;
    f.opts.assertAuthority = request => request.operation.startsWith('journal.recovery.') ? live : approve(request);
    const store = f.open(), binding = store.create(createInput()), j = journal(f, store, binding);
    const intentRef = ref(j.prepare(intent(binding)).receipt); j.beginDispatch(intentRef);
    const request = j.recoveryRequest(intentRef), capability = store.journalRecoveryAuthority(binding.bindingId, { botId: 'bot-a', revision: 1 }, request);
    if (revokeOperation) live = false;
    else j.prepare({ ...intent(binding), nonce: 'a-later-intent' });
    const file = fs.readFileSync(j.file), bindings = fs.readFileSync(store.file);
    const value = { recoveryRequest: request, expected: request.anchor, next: { ...request.anchor, sequence: request.anchor.sequence + 1, journalDigest: 'f'.repeat(64) } };
    assert.throws(() => capability.advance(value), coded(revokeOperation ? 'APP_USE_AUTHORITY_DENIED' : 'APP_USE_ANCHOR_CONFLICT'));
    assert.deepEqual(fs.readFileSync(j.file), file); assert.deepEqual(fs.readFileSync(store.file), bindings);
    assert.throws(() => capability.advance(value), coded('APP_USE_RECOVERY_CONSUMED')); j.close(); store.close();
  }
});
test('a capability function cannot be mixed with another pending intent request at the same fence', t => {
  const f = fixture(t), store = f.open(), binding = store.create(createInput()), j = journal(f, store, binding); t.after(() => j.close()); t.after(() => store.close());
  const a = ref(j.prepare(intent(binding)).receipt), b = ref(j.prepare({ ...intent(binding), nonce: 'pending-B' }).receipt);
  j.beginDispatch(a); j.beginDispatch(b);
  const capabilityA = store.journalRecoveryAuthority(binding.bindingId, { botId: 'bot-a', revision: 1 }, j.recoveryRequest(a));
  const forged = Object.freeze({ request: j.recoveryRequest(b), advance: value => capabilityA.advance({ ...value, recoveryRequest: capabilityA.request }) });
  const bytes = fs.readFileSync(j.file), anchor = structuredClone(store.data.anchors[binding.bindingId]);
  assert.throws(() => j.settleUnknown(b, forged), coded('APP_USE_RECOVERY_SCOPE_DENIED'));
  assert.deepEqual(fs.readFileSync(j.file), bytes); assert.deepEqual(store.data.anchors[binding.bindingId], anchor);
  assert.equal(JSON.parse(bytes).intents[a.requestId].status, 'dispatching'); assert.equal(JSON.parse(bytes).intents[b.requestId].status, 'dispatching');
  assert.throws(() => j.settleUnknown(a, Object.freeze({ request: capabilityA.request, advance: capabilityA.advance })), coded('APP_USE_RECOVERY_SCOPE_DENIED'));
  assert.equal(j.settleUnknown(a, capabilityA).status, 'unknown'); assert.equal(j.get(b).status, 'dispatching');
});
