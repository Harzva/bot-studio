'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { AppUseBindings } = require('../src/app-use-bindings');
const { AppUseJournal } = require('../src/app-use-journal');
const code = expected => error => error.code === expected;
const ref = rec => ({ journalEpoch: rec.intent.journalEpoch, requestId: rec.intent.requestId, digest: rec.digest });
const approve = request => request.operation === 'create' ? { authorized: true, confirmationReceiptId: request.confirmation.receiptId } : true;
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'app-use-owner-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let guard = approve, clock = 1000;
  const store = new AppUseBindings({ dir: path.join(root, 'host'), hostId: 'test-host', assertAuthority: request => guard(request), now: () => clock });
  t.after(() => store.close());
  const binding = store.create({ ownerBotId: 'bot-a', application: { bundleId: 'test.app', executablePath: '/test/app', authorizationId: 'a'.repeat(64), installationDigest: 'b'.repeat(64), persistable: true }, capabilities: ['act', 'observe'], confirmation: { receiptId: 'confirmed' } });
  const dir = path.join(root, 'journal'), scope = { botId: 'bot-a', revision: 1 };
  const authority = () => store.journalInspectionAuthority(binding.bindingId, scope);
  const inspection = (auth = authority()) => { const j = AppUseJournal.openInspection({ dir, authority: auth, now: () => clock }); t.after(() => j.close()); return j; };
  const normal = () => { const j = new AppUseJournal({ dir, ...store.journalAuthority(binding.bindingId, scope), now: () => clock }); t.after(() => j.close()); return j; };
  const input = (nonce = 'one', patch = {}) => ({ journalEpoch: 1, nonce, ownerBotId: 'bot-a', bindingRevision: 1, appIdentityDigest: 'b'.repeat(64), accountEvidence: { account: 'test' }, conversationEvidence: { conversation: 'test' }, body: ' e\u0301\r\n你好🙂 ', expiresAt: 2000, ...patch });
  const mint = request => store.journalOwnerWriteAuthority(binding.bindingId, scope, request);
  return { root, store, binding, dir, scope, authority, inspection, normal, input, mint, time: at => { clock = at; }, guard: fn => { guard = fn; }, revoke: () => { const b = store.revoke(binding.bindingId, scope); scope.revision = b.revision; return b; } };
}
function pending(f, second = false) {
  const j = f.normal(), a = ref(j.prepare(f.input()).receipt); j.beginDispatch(a);
  let b;
  if (second) { b = ref(j.prepare(f.input('two')).receipt); j.beginDispatch(b); j.transition(b, 'dispatched_unconfirmed', { evidence: { original: 'unchanged' } }); }
  j.close(); return { a, b };
}
function recover(f, j) { const request = j.ownerRecoveryRequest(); j.applyOwnerWrite(request, f.mint(request)); return request; }

test('uninitialized inspection is explicit and never creates directories or provisions an anchor', t => {
  const f = fixture(t), before = fs.readFileSync(f.store.file), auth = f.authority();
  assert.equal(Object.isFrozen(auth), true); assert.equal(Object.isFrozen(auth.anchor), true);
  assert.throws(() => f.inspection(auth), code('APP_USE_JOURNAL_UNINITIALIZED'));
  assert.equal(fs.existsSync(f.dir), false); assert.deepEqual(fs.readFileSync(f.store.file), before);
  assert.throws(() => auth.anchor.advance({}), code('APP_USE_INSPECTION_READ_ONLY'));
  assert.throws(() => f.inspection({ ...auth }), code('APP_USE_INSPECTION_SCOPE_DENIED'));
  const ordinary = f.store.journalAuthority(f.binding.bindingId, f.scope);
  assert.throws(() => f.inspection(ordinary), code('APP_USE_INSPECTION_SCOPE_DENIED'));
  assert.throws(() => f.inspection({ ...auth, inspection: true }), code('APP_USE_INSPECTION_SCOPE_DENIED'));
});

test('revoked restart inspection retains pending and expired prepared bytes until exact negative CAS', t => {
  const f = fixture(t), j = f.normal();
  const a = ref(j.prepare(f.input()).receipt), b = ref(j.prepare(f.input('two')).receipt), expired = ref(j.prepare(f.input('expired')).receipt);
  j.beginDispatch(a); j.beginDispatch(b); j.transition(b, 'dispatched_unconfirmed', { evidence: { original: 'unchanged' } });
  const original = structuredClone(j.data); j.close(); f.revoke(); f.time(3000);
  const bytes = fs.readFileSync(j.file), hostBytes = fs.readFileSync(f.store.file), owner = f.inspection();
  assert.deepEqual(fs.readFileSync(j.file), bytes); assert.deepEqual(fs.readFileSync(f.store.file), hostBytes);
  assert.equal(owner.inspectionGet(expired).status, 'prepared');
  assert.deepEqual(owner.inspectionList().map(v => v.status), ['dispatching', 'dispatched_unconfirmed', 'prepared']);
  assert.equal(owner.inspectionGet(a).intent.body, f.input().body);
  assert.throws(() => f.normal(), code('APP_USE_BINDING_REVOKED'));
  const lock = fs.readFileSync(owner.lock), ino = fs.statSync(owner.lock).ino;
  const request = owner.ownerRecoveryRequest(), cap = f.mint(request);
  assert.equal(Object.isFrozen(request), true); assert.equal(Object.isFrozen(request.records), true);
  assert.equal(request.bindingRevision, 2); assert.deepEqual(request.records.map(v => v.sourceRevision), [1, 1]);
  const result = owner.applyOwnerWrite(request, cap);
  assert.deepEqual(result.map(v => v.status), ['unknown', 'unknown', 'prepared']);
  assert.equal(owner.ownerRecoveryRequest(), null); assert.equal(owner.data.sequence, original.sequence + 1);
  assert.deepEqual(fs.readFileSync(owner.lock), lock); assert.equal(fs.statSync(owner.lock).ino, ino);
  for (const r of [a, b]) {
    const rec = owner.inspectionGet(r), prev = original.intents[r.requestId];
    assert.deepEqual(rec.intent, prev.intent); assert.equal(rec.digest, prev.digest); assert.deepEqual(rec.evidence, prev.evidence);
    assert.equal(rec.errorCode, 'APP_USE_DISPATCH_INTERRUPTED'); assert.equal(rec.updatedAt, 3000);
  }
  assert.deepEqual(owner.data.intents[expired.requestId], original.intents[expired.requestId]);
  assert.equal(owner.data.journalEpoch, original.journalEpoch); assert.equal(owner.data.retiredEpochHighWater, original.retiredEpochHighWater);
  assert.throws(() => cap.advance({}), code('APP_USE_OWNER_CONSUMED'));
});

test('inspection denies every ordinary method, including direct persistence and v6 recovery', t => {
  const f = fixture(t), { a } = pending(f), owner = f.inspection(), before = fs.readFileSync(owner.file);
  for (const call of [() => owner.prepare(f.input('new')), () => owner.get(a), () => owner.list(), () => owner.beginDispatch(a),
    () => owner.transition(a, 'unknown'), () => owner.resolveUnknown(a, { resolution: 'dismissed', statement: 'note' }),
    () => owner.rotateEpoch(), () => owner.recoveryRequest(a), () => owner.settleUnknown(a, {}), () => owner._persist(owner.data)]) {
    assert.throws(call, code('APP_USE_INSPECTION_READ_ONLY'));
  }
  assert.deepEqual(fs.readFileSync(owner.file), before);
  assert.throws(() => f.normal(), code('APP_USE_LOCKED'));
});

test('owner resolution keeps unknown and all provenance; duplicate is zero-write, changed note conflicts', t => {
  const f = fixture(t), { a } = pending(f); f.revoke(); const owner = f.inspection(); recover(f, owner);
  const before = owner.inspectionGet(a), sequence = owner.data.sequence;
  const selection = { resolution: 'user_verified_observation', statement: '<img src=x> I checked the exact local window.' };
  f.time(4000); const request = owner.ownerResolutionRequest(a, selection), result = owner.applyOwnerWrite(request, f.mint(request));
  assert.equal(result.status, 'unknown'); assert.deepEqual(result.intent, before.intent); assert.equal(result.digest, before.digest); assert.deepEqual(result.evidence, before.evidence);
  assert.deepEqual(result.userResolution, { kind: selection.resolution, statement: selection.statement, at: 4000 });
  assert.equal(owner.data.sequence, sequence + 1);
  const journalBytes = fs.readFileSync(owner.file), hostBytes = fs.readFileSync(f.store.file);
  f.time(5000); assert.equal(owner.ownerResolutionRequest(a, selection), null);
  assert.deepEqual(owner.inspectionGet(a), result); assert.deepEqual(fs.readFileSync(owner.file), journalBytes); assert.deepEqual(fs.readFileSync(f.store.file), hostBytes);
  assert.throws(() => owner.ownerResolutionRequest(a, { ...selection, statement: 'different' }), code('APP_USE_RESOLUTION_CONFLICT'));
  assert.throws(() => owner.ownerResolutionRequest(a, { resolution: 'delivered', statement: 'different' }), code('APP_USE_RESOLUTION_INVALID'));
});

test('cross-owner/current revision, fake request and wrapped/cross-intent capability cannot write', t => {
  const f = fixture(t), { a, b } = pending(f, true), stale = f.authority();
  assert.throws(() => f.store.journalInspectionAuthority(f.binding.bindingId, { botId: 'bot-b', revision: 1 }), code('APP_USE_BINDING_SCOPE_DENIED'));
  assert.throws(() => f.store.journalInspectionAuthority(f.binding.bindingId, { botId: 'bot-a' }), code('APP_USE_BINDING_REVISION_REQUIRED'));
  f.revoke(); assert.throws(() => f.inspection(stale), code('APP_USE_BINDING_REVISION_MISMATCH'));
  const owner = f.inspection(); recover(f, owner);
  const requestA = owner.ownerResolutionRequest(a, { resolution: 'dismissed', statement: 'one' }), requestB = owner.ownerResolutionRequest(b, { resolution: 'dismissed', statement: 'two' });
  const capA = f.mint(requestA), bytes = fs.readFileSync(owner.file);
  for (const request of [structuredClone(requestA), { ...requestA, bindingRevision: 1 }, { ...requestA, records: requestB.records }]) assert.throws(() => f.mint(request), code('APP_USE_OWNER_SCOPE_DENIED'));
  assert.throws(() => owner.applyOwnerWrite(requestB, capA), code('APP_USE_OWNER_SCOPE_DENIED'));
  assert.throws(() => owner.applyOwnerWrite(requestA, { ...capA }), code('APP_USE_OWNER_SCOPE_DENIED'));
  assert.throws(() => owner.applyOwnerWrite(requestA, { request: requestA, advance: value => capA.advance(value) }), code('APP_USE_OWNER_SCOPE_DENIED'));
  assert.deepEqual(fs.readFileSync(owner.file), bytes);
  assert.equal(owner.applyOwnerWrite(requestA, capA).userResolution.statement, 'one');
  assert.equal(owner.inspectionGet(b).userResolution, undefined);
});

test('private request and capability cannot move to another inspection handle, even with same authority', t => {
  const f = fixture(t), { a } = pending(f), auth = f.authority(), first = f.inspection(auth); recover(f, first);
  const request = first.ownerResolutionRequest(a, { resolution: 'dismissed', statement: 'one' }), cap = f.mint(request);
  first.close(); const second = f.inspection(auth);
  assert.throws(() => second.applyOwnerWrite(request, cap), code('APP_USE_OWNER_SCOPE_DENIED'));
  assert.throws(() => f.mint(request), code('APP_USE_JOURNAL_CLOSED'));
  const current = second.ownerResolutionRequest(a, { resolution: 'dismissed', statement: 'one' });
  assert.notEqual(current.handleNonce, request.handleNonce);
  assert.throws(() => second.applyOwnerWrite(current, cap), code('APP_USE_OWNER_SCOPE_DENIED'));
});

test('scope and live positive guard recheck on every read and immediately before owner CAS; no cancellation bypass', t => {
  const f = fixture(t); pending(f); f.revoke(); const owner = f.inspection(), request = owner.ownerRecoveryRequest(), cap = f.mint(request);
  const before = fs.readFileSync(owner.file), host = fs.readFileSync(f.store.file); let ownerLive = true;
  f.guard(req => req.operation.startsWith('journal.owner.') ? ownerLive : approve(req)); ownerLive = false;
  assert.throws(() => owner.applyOwnerWrite(request, cap), code('APP_USE_AUTHORITY_DENIED'));
  assert.equal(owner.poisoned, true); assert.deepEqual(fs.readFileSync(owner.file), before); assert.deepEqual(fs.readFileSync(f.store.file), host);
  assert.throws(() => cap.advance({}), code('APP_USE_OWNER_CONSUMED')); owner.close();
  const second = f.inspection(); f.guard(() => false);
  assert.throws(() => second.inspectionList(), code('APP_USE_AUTHORITY_DENIED'));
  assert.throws(() => second.ownerRecoveryRequest(), code('APP_USE_AUTHORITY_DENIED'));
});

test('both owner CAS kinds reject all fence/epoch/highwater/sequence deltas and burn attempted tokens', t => {
  const changes = [value => ({ ...value, expected: null }), value => ({ ...value, expected: { ...value.expected, sequence: value.expected.sequence - 1 } }),
    value => ({ ...value, next: { ...value.next, journalEpoch: 2, retiredEpochHighWater: 1 } }),
    value => ({ ...value, next: { ...value.next, retiredEpochHighWater: 1 } }), value => ({ ...value, next: { ...value.next, sequence: value.next.sequence + 1 } }),
    value => ({ ...value, next: { ...value.next, journalDigest: 'f'.repeat(64) } })];
  for (const kind of ['interrupted', 'resolution']) for (const change of changes) {
    const f = fixture(t), { a } = pending(f), owner = f.inspection();
    if (kind === 'resolution') recover(f, owner);
    const request = kind === 'interrupted' ? owner.ownerRecoveryRequest() : owner.ownerResolutionRequest(a, { resolution: 'dismissed', statement: 'note' }), cap = f.mint(request), before = fs.readFileSync(f.store.file);
    const value = { expected: request.anchor, next: request.nextAnchor, ownerRequest: request };
    assert.throws(() => cap.advance(change(value)), code('APP_USE_OWNER_SCOPE_DENIED'));
    assert.deepEqual(fs.readFileSync(f.store.file), before); assert.throws(() => cap.advance(value), code('APP_USE_OWNER_CONSUMED')); owner.close(); f.store.close();
  }
});

test('missing initialized journal and corrupted fence fail closed, release lock and never reinitialize', t => {
  for (const corrupt of ['missing', 'fence', 'disk']) {
    const f = fixture(t); pending(f); const file = path.join(f.dir, 'app-use-intents.json'), before = fs.readFileSync(f.store.file);
    if (corrupt === 'missing') fs.unlinkSync(file);
    else if (corrupt === 'fence') f.store.data.anchors[f.binding.bindingId].value.journalDigest = 'f'.repeat(64);
    else fs.writeFileSync(file, '{}');
    assert.throws(() => f.inspection()); assert.equal(fs.existsSync(path.join(f.dir, 'app-use.lock')), false);
    assert.deepEqual(fs.readFileSync(f.store.file), before); if (corrupt === 'missing') assert.equal(fs.existsSync(file), false);
  }
});

test('inspection refuses receipts with foreign source owner or future source revision', t => {
  for (const patch of [{ ownerBotId: 'bot-b' }, { bindingRevision: 2 }]) {
    const f = fixture(t), normal = f.normal(); normal.prepare(f.input('foreign', patch)); normal.close();
    assert.throws(() => f.inspection(), code('APP_USE_OWNER_SCOPE_DENIED'));
    assert.equal(fs.existsSync(path.join(f.dir, 'app-use.lock')), false);
  }
});

test('disk or host anchor mutation while inspection held poisons and refuses every owner result', t => {
  for (const mutate of ['disk', 'fence', 'lock']) {
    const f = fixture(t); pending(f); const owner = f.inspection();
    if (mutate === 'disk') { const data = JSON.parse(fs.readFileSync(owner.file)); data.sequence++; fs.writeFileSync(owner.file, JSON.stringify(data)); }
    else if (mutate === 'fence') f.store.data.anchors[f.binding.bindingId].value.sequence++;
    else { const lock = JSON.parse(fs.readFileSync(owner.lock)); lock.nonce = 'foreign'; fs.writeFileSync(owner.lock, JSON.stringify(lock)); }
    assert.throws(() => owner.inspectionList()); assert.equal(owner.poisoned, true);
    assert.throws(() => owner.ownerRecoveryRequest(), code('APP_USE_JOURNAL_CLOSED'));
  }
});

test('journal write acknowledgement ambiguity poisons handle and retained fence prevents replay', t => {
  const f = fixture(t); pending(f); f.revoke(); const owner = f.inspection(), request = owner.ownerRecoveryRequest(), cap = f.mint(request), rename = fs.renameSync;
  fs.renameSync = (from, to) => { if (to === owner.file) throw Object.assign(new Error('injected'), { code: 'EIO' }); return rename(from, to); };
  try { assert.throws(() => owner.applyOwnerWrite(request, cap), code('EIO')); } finally { fs.renameSync = rename; }
  assert.equal(owner.poisoned, true); assert.throws(() => owner.inspectionList(), code('APP_USE_JOURNAL_CLOSED'));
  assert.deepEqual(f.store.data.anchors[f.binding.bindingId].value, request.nextAnchor);
  owner.close(); assert.throws(() => f.inspection(), code('APP_USE_PROVENANCE_MISMATCH'));
  assert.equal(fs.existsSync(path.join(f.dir, 'app-use.lock')), false);
});

test('revoked host store restart opens retained owner inspection without ordinary writer authority', t => {
  const f = fixture(t), { a } = pending(f); f.revoke(); f.store.close();
  const restarted = new AppUseBindings({ dir: path.join(f.root, 'host'), hostId: 'test-host', assertAuthority: approve, now: () => 5000 });
  t.after(() => restarted.close());
  const auth = restarted.journalInspectionAuthority(f.binding.bindingId, f.scope), owner = AppUseJournal.openInspection({ dir: f.dir, authority: auth, now: () => 5000 });
  t.after(() => owner.close());
  assert.equal(owner.inspectionGet(a).status, 'dispatching');
  const request = owner.ownerRecoveryRequest(), cap = restarted.journalOwnerWriteAuthority(f.binding.bindingId, f.scope, request);
  owner.applyOwnerWrite(request, cap); assert.equal(owner.inspectionGet(a).status, 'unknown');
  assert.throws(() => restarted.journalAuthority(f.binding.bindingId, f.scope), code('APP_USE_BINDING_REVOKED'));
  assert.equal(restarted.get(f.binding.bindingId, f.scope).status, 'revoked');
});

test('active ordinary lifecycle recognizes owner recovery sequence and read-only anchor cannot initialize a writer', t => {
  const f = fixture(t), { a } = pending(f), owner = f.inspection(), request = recover(f, owner);
  assert.equal(owner._ownerRequest, undefined); const bytes = fs.readFileSync(f.store.file), auth = f.authority();
  const otherDir = path.join(f.root, 'self-provided-writer');
  assert.throws(() => new AppUseJournal({ dir: otherDir, ...auth }), code('APP_USE_PROVENANCE_MISMATCH'));
  assert.equal(fs.existsSync(path.join(otherDir, 'app-use-intents.json')), false); assert.deepEqual(fs.readFileSync(f.store.file), bytes);
  owner.close(); const normal = f.normal();
  assert.equal(normal.data.sequence, request.nextAnchor.sequence); assert.equal(normal.get(a).status, 'unknown');
  assert.equal(normal.prepare(f.input('new')).receipt.status, 'prepared');
});

test('fresh revision invalidates every inspection read and owner write capability', t => {
  const f = fixture(t); pending(f); const owner = f.inspection(), request = owner.ownerRecoveryRequest(), cap = f.mint(request);
  f.revoke();
  for (const call of [() => owner.inspectionList(), () => owner.inspectionGet(request.records[0].intentRef), () => owner.ownerRecoveryRequest(),
    () => owner.journalEpoch, () => owner.retiredEpochHighWater, () => owner.applyOwnerWrite(request, cap)]) {
    assert.throws(call, code('APP_USE_BINDING_REVISION_MISMATCH'));
  }
  const bytes = fs.readFileSync(owner.file), host = fs.readFileSync(f.store.file);
  assert.throws(() => cap.advance({ ownerRequest: request, expected: request.anchor, next: request.nextAnchor }), code('APP_USE_BINDING_REVISION_MISMATCH'));
  assert.deepEqual(fs.readFileSync(owner.file), bytes); assert.deepEqual(fs.readFileSync(f.store.file), host);
});

test('inspection rejects a revision changed reentrantly inside the host authority callback', t => {
  for (const operation of ['journal.inspection.authority', 'journal.inspection.list', 'journal.inspection.read']) {
    const f = fixture(t); pending(f); let owner;
    if (operation !== 'journal.inspection.authority') owner = f.inspection();
    let change = true;
    f.guard(request => {
      if (change && request.operation === operation) {
        change = false; f.store.revoke(f.binding.bindingId, { botId: 'bot-a', revision: 1 });
      }
      return approve(request);
    });
    const before = fs.readFileSync(path.join(f.dir, 'app-use-intents.json'));
    assert.throws(() => owner ? owner.inspectionList() : f.authority(), code('APP_USE_BINDING_REVISION_MISMATCH'));
    assert.equal(f.store.data.bindings[f.binding.bindingId].revision, 2);
    assert.deepEqual(fs.readFileSync(path.join(f.dir, 'app-use-intents.json')), before);
  }
});

test('both owner CAS kinds recheck current revision after reentrant host assertion before advancing anchor', t => {
  for (const kind of ['interrupted', 'resolution']) {
    const f = fixture(t), { a } = pending(f), owner = f.inspection();
    if (kind === 'resolution') recover(f, owner);
    const request = kind === 'interrupted' ? owner.ownerRecoveryRequest() : owner.ownerResolutionRequest(a, { resolution: 'dismissed', statement: 'unchanged' });
    const cap = f.mint(request), journalBytes = fs.readFileSync(owner.file), anchor = structuredClone(f.store.data.anchors[f.binding.bindingId]);
    let change = true;
    f.guard(check => {
      if (change && check.operation === 'journal.owner.advance') {
        change = false; f.store.revoke(f.binding.bindingId, { botId: 'bot-a', revision: 1 });
      }
      return approve(check);
    });
    assert.throws(() => owner.applyOwnerWrite(request, cap), code('APP_USE_BINDING_REVISION_MISMATCH'));
    assert.equal(owner.poisoned, true); assert.equal(f.store.data.bindings[f.binding.bindingId].revision, 2);
    assert.deepEqual(fs.readFileSync(owner.file), journalBytes); assert.deepEqual(f.store.data.anchors[f.binding.bindingId], anchor);
    assert.throws(() => cap.advance({}), code('APP_USE_OWNER_CONSUMED'));
  }
});
