'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { DesktopSteering, FILE_NAME } = require('../src/desktop-steering');
const { DesktopBotServiceOwner } = require('../src/bot-service-desktop-owner');
const { BotServiceFacade } = require('../src/bot-service-facade');
const contract = require('../src/bot-service-contract');
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
async function waitFor(predicate) {
  const deadline = Date.now() + 2000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('fixture condition did not settle');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const scope = 'personal:test', namespace = 'desktop:test', caller = { actorRef: 'user:test', authorityRef: 'auth:test', scopeRef: scope };
const kindFor = scopeRef => contract.resolveOwnerKind({ schemaVersion: 1, routerVersion: contract.ROUTER_VERSION, entrypoint: 'chat', scopeRef, kind: 'submit' });
function plan(intent) { return { schemaVersion: 1, entrypoint: 'chat', adapterId: 'dsh', runtimeKind: 'dsh',
  cwdIdentity: 'dir:' + intent.botId, bindingSource: 'bot', resumePolicy: 'explicit-new', contextPolicyRevision: 'v1', authorityRevision: 1,
  budgetPolicy: contract.createBudgetPolicy({ startedAtWallMs: 1, deadlineAtWallMs: 600001, monotonicStartMs: 0, clockKind: 'continuous', epoch: 'test' }), intent }; }
function envelope({ botId = 'alpha', key = 'key-1', ns = namespace, scopeRef = scope, instruction = 'hello' } = {}) {
  const intent = { botId, sourceMessageId: 'message:' + botId, instruction };
  return { schemaVersion: 1, routerVersion: contract.ROUTER_VERSION, entrypoint: 'chat', requestId: 'request-1', idempotencyKey: key,
    scopeRef, logicalTarget: 'bot:' + botId, ownerNamespace: ns, caller: { ...caller, scopeRef },
    command: { kind: 'submit', planHash: contract.validateExecutionPlan(plan(intent)).planHash, intent } };
}
async function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-desktop-bot-service-'));
  const steering = new DesktopSteering({ dir }); await steering.ready();
  let integrity = true, bindingRevision = 1, allowed = true, authorityRevision = 1, starts = 0;
  const control = { integrity(value) { integrity = value; }, binding(value) { bindingRevision = value; },
    authority(value) { allowed = value; }, revision(value) { authorityRevision = value; }, starts: () => starts };
  const authentic = new Set();
  const port = steering.createBotServicePort({ assertIntegrity: () => integrity, verifyEvidence: event => authentic.has(event.evidenceRef) });
  const makeOwner = (scopeRef, override = {}) => new DesktopBotServiceOwner({ ownerKind: kindFor(scopeRef), scopeRef, port: override.port || port,
    getBot: id => ['alpha', 'beta'].includes(id) ? { id, bindingRevision } : null,
    buildPlan: ({ intent }) => plan(intent),
    prepareAdmission: ({ intent }) => ({ sourceMessageId: intent.sourceMessageId, instructionHash: hash(intent.instruction),
      ...((override.preferredStreamId ?? options.preferredStreamId) === undefined ? {} : { preferredStreamId: override.preferredStreamId ?? options.preferredStreamId }),
      ...((override.requestId ?? options.requestId) === undefined ? {} : { requestId: override.requestId ?? options.requestId }),
      executor: async turn => { starts++; if (options.executor) await options.executor(turn); } }),
    checkAdmission: ({ bot, authority }) => { if (!allowed || authority.revision !== authorityRevision || bot.bindingRevision !== 1) throw Object.assign(new Error('revoked'), { code: 'AUTHORITY_REVOKED' }); return true; },
    checkControl: () => { if (!allowed) throw Object.assign(new Error('revoked'), { code: 'AUTHORITY_REVOKED' }); return true; } });
  let authorityChecks = 0;
  const authority = { check: async () => { authorityChecks++; return allowed ? { allowed: true, revision: authorityRevision } : { allowed: false, code: 'AUTHORITY_REVOKED' }; } };
  const owners = new Map();
  const facade = new BotServiceFacade({ authority, getOwner: req => { if (!owners.has(req.scopeRef)) owners.set(req.scopeRef, makeOwner(req.scopeRef)); return owners.get(req.scopeRef); } });
  t.after(async () => { await steering.close().catch(() => {}); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, steering, port, facade, makeOwner, authority, authentic, control, authorityChecks: () => authorityChecks,
    disk: () => JSON.parse(fs.readFileSync(path.join(dir, FILE_NAME), 'utf8')) };
}
const read = (f, ref, scopeRef = scope) => f.facade.inspect({ entrypoint: 'chat', caller: { ...caller, scopeRef }, runRef: ref });

 test('real desktop journal atomically owns full-domain dedup across concurrency and restart', async t => {
  const done = deferred(), entered = deferred();
  const f = await fixture(t, { executor: async () => { entered.resolve(); await done.promise; } });
  const e = envelope(), [a, b] = await Promise.all([f.facade.submit(e), f.facade.submit(e)]);
  assert.deepEqual([a.status, b.status].sort(), ['accepted', 'duplicate']); assert.deepEqual(a.acceptedRunRef, b.acceptedRunRef);
  await entered.promise; assert.equal(f.control.starts(), 1);
  await assert.rejects(f.facade.submit(envelope({ instruction: 'different' })), { code: 'IDEMPOTENCY_CONFLICT' });
  const saved = f.disk().records[0];
  assert.equal(saved.acceptedCommand.scopeRef, scope); assert.equal(saved.acceptedCommand.logicalTarget, 'bot:alpha');
  assert.equal(saved.acceptedCommand.ownerNamespace, namespace); assert.equal(saved.acceptedCommand.idempotencyKey, 'key-1');
  assert.equal(saved.acceptedCommand.planHash, e.command.planHash); assert.equal(saved.streamId, a.acceptedRunRef.runId);
  assert.equal('acceptedCommand' in f.steering.snapshot().records[0], false, 'private acceptance metadata is not sent to renderer snapshots');
  done.resolve(); await tick(); await tick();
  await f.steering.close();
  const reopened = new DesktopSteering({ dir: f.dir }); await reopened.ready();
  const port2 = reopened.createBotServicePort({ assertIntegrity: () => true, verifyEvidence: () => true });
  const found = await port2.findAccepted({ scopeRef: scope, logicalTarget: 'bot:alpha', ownerNamespace: namespace, kind: 'submit', idempotencyKey: 'key-1' });
  assert.equal(found.status, 'found'); assert.equal(found.record.streamId, a.acceptedRunRef.runId); assert.equal(f.control.starts(), 1);
  await reopened.close();
});

test('same key in other target, namespace, or scope is a distinct durable domain', async t => {
  const f = await fixture(t);
  const settled = ref => waitFor(() => f.disk().records.find(row => row.streamId === ref.runId)?.status === 'succeeded');
  const one = await f.facade.submit(envelope()); await settled(one.acceptedRunRef);
  const two = await f.facade.submit(envelope({ ns: 'desktop:other' })); await settled(two.acceptedRunRef);
  const three = await f.facade.submit(envelope({ botId: 'beta' })); await settled(three.acceptedRunRef);
  const four = await f.facade.submit(envelope({ scopeRef: 'personal:other' })); await settled(four.acceptedRunRef);
  assert([one, two, three, four].every(value => value.status === 'accepted'));
  assert.equal(new Set([one, two, three, four].map(value => value.acceptedRunRef.runId)).size, 4);
  await waitFor(() => f.control.starts() === 4);
  assert.equal(f.control.starts(), 4);
});

test('save-after-rename uncertainty fences repeats and restart never replays persisted queued turn', async t => {
  const f = await fixture(t), original = f.steering._save.bind(f.steering); let injected = true;
  f.steering._save = async (...args) => { await original(...args); if (injected) { injected = false; throw new Error('after rename'); } };
  const a = await f.facade.submit(envelope());
  assert.equal(a.status, 'acceptance-unknown'); assert.equal(f.control.starts(), 0);
  assert.equal((await f.facade.submit(envelope())).status, 'acceptance-unknown');
  const reopened = new DesktopSteering({ dir: f.dir }); await reopened.ready();
  const port = reopened.createBotServicePort({ assertIntegrity: () => true, verifyEvidence: () => true });
  const found = await port.findAccepted({ scopeRef: scope, logicalTarget: 'bot:alpha', ownerNamespace: namespace, kind: 'submit', idempotencyKey: 'key-1' });
  assert.equal(found.status, 'found'); assert.equal(found.record.status, 'interrupted'); assert.equal(f.control.starts(), 0);
  const replacement = new BotServiceFacade({ authority: f.authority, getOwner: () => f.makeOwner(scope, { port }) });
  const b = await replacement.submit(envelope()); assert.equal(b.status, 'duplicate'); assert.equal(b.acceptedRunRef.runId, found.record.streamId);
  await reopened.close();
});

test('permission revoked between preview and final check prevents acceptance and execution', async t => {
  const f = await fixture(t); let checks = 0;
  const authority = { check: async () => ++checks === 1 ? { allowed: true, revision: 1 } : { allowed: false, code: 'AUTHORITY_REVOKED' } };
  const facade = new BotServiceFacade({ authority, getOwner: () => f.makeOwner(scope) });
  await assert.rejects(facade.submit(envelope()), { code: 'AUTHORITY_REVOKED' });
  assert.equal(f.steering.snapshot().records.length, 0); assert.equal(f.control.starts(), 0);
});

test('binding change after initial check is rejected inside serialized admission', async t => {
  const f = await fixture(t), altered = { ...f.port, accept: async input => { f.control.binding(2); return f.port.accept(input); } };
  const facade = new BotServiceFacade({ authority: f.authority, getOwner: () => f.makeOwner(scope, { port: altered }) });
  await assert.rejects(facade.submit(envelope()), { code: 'AUTHORITY_REVOKED' });
  assert.equal(f.steering.snapshot().records.length, 0); assert.equal(f.control.starts(), 0);
});

test('queued turn rechecks permission at actual launch and sends no prompt after revocation', async t => {
  const f = await fixture(t), schedule = f.steering._schedule.bind(f.steering); let lane;
  f.steering._schedule = value => { lane = value; };
  const accepted = await f.facade.submit(envelope()); assert.equal(accepted.status, 'accepted');
  f.control.authority(false); f.steering._schedule = schedule; schedule(lane);
  await waitFor(() => f.disk().records[0].status === 'failed');
  assert.equal(f.control.starts(), 0); assert.equal(f.disk().records[0].status, 'failed');
  f.control.authority(true);
  assert.equal((await f.facade.submit(envelope())).status, 'duplicate'); assert.equal(f.control.starts(), 0);
});

test('revision CAS stops only requested run; cancellation is not terminal proof', async t => {
  const done = deferred(), entered = deferred(); let aborted = false;
  const f = await fixture(t, { executor: async turn => { turn.signal.addEventListener('abort', () => { aborted = true; }); entered.resolve(); await done.promise; } });
  const accepted = await f.facade.submit(envelope()); await entered.promise;
  const ref = accepted.acceptedRunRef, state = await read(f, ref);
  const cancel = revision => ({ schemaVersion: 1, routerVersion: contract.ROUTER_VERSION, entrypoint: 'chat', requestId: 'cancel-1',
    idempotencyKey: 'cancel-key', scopeRef: scope, logicalTarget: 'bot:alpha', ownerNamespace: namespace, caller, expectedRevision: revision,
    command: { kind: 'cancel', runId: ref.runId, generation: ref.generation, revision } });
  const stale = await f.facade.cancel({ runRef: ref, envelope: cancel(0) }); assert.equal(stale.status, 'stale'); assert.equal(aborted, false);
  for (const change of [{ logicalTarget: 'bot:beta' }, { ownerNamespace: 'desktop:other' }]) {
    await assert.rejects(f.facade.cancel({ runRef: ref, envelope: { ...cancel(state.runRef.revision), ...change } }), { code: 'OWNER_SCOPE_MISMATCH' });
  }
  assert.equal(aborted, false);
  const ok = await f.facade.cancel({ runRef: ref, envelope: cancel(state.runRef.revision) });
  assert.equal(ok.status, 'requested'); assert.equal(ok.terminalConfirmed, false); assert.equal(aborted, true);
  const observed = await read(f, ref); assert.notEqual(observed.state.outcome.nativeTerminal, 'canceled');
  done.resolve(); await tick(); await tick();
});

test('trusted run and turn evidence is persisted; stale old-run evidence cannot settle another run', async t => {
  const oneDone = deferred(), oneEntered = deferred(), twoDone = deferred(), twoEntered = deferred(); let calls = 0;
  const f = await fixture(t, { executor: async () => { calls++; if (calls === 1) { oneEntered.resolve(); await oneDone.promise; } else { twoEntered.resolve(); await twoDone.promise; } } });
  const one = await f.facade.submit(envelope()); await oneEntered.promise;
  let run = await read(f, one.acceptedRunRef); const ref1 = one.acceptedRunRef;
  const evidence = (kind, ref, turnId, evidenceRef, state) => ({ kind, trusted: true, ownerRef: ref.ownerRef,
    runId: ref.runId, generation: ref.generation, turnId, evidenceRef, ...(state ? { state } : {}) });
  f.authentic.add('binding:1'); f.authentic.add('terminal:1'); f.authentic.add('delivery:1');
  let out = await f.port.recordEvidence({ runRef: ref1, expectedRevision: run.runRef.revision, event: evidence('native-binding', ref1, 'turn-1', 'binding:1') });
  out = await f.port.recordEvidence({ runRef: ref1, expectedRevision: out.record.revision, event: evidence('native-terminal', ref1, 'turn-1', 'terminal:1', 'completed') });
  out = await f.port.recordEvidence({ runRef: ref1, expectedRevision: out.record.revision, event: evidence('delivery', ref1, 'turn-1', 'delivery:1', 'committed') });
  run = await read(f, ref1); assert.equal(run.state.outcome.nativeTerminal, 'completed'); assert.equal(run.state.outcome.hostDelivery, 'committed');
  oneDone.resolve(); await tick(); await tick();
  const two = await f.facade.submit(envelope({ key: 'key-2' })); await twoEntered.promise;
  const before = await read(f, two.acceptedRunRef);
  await assert.rejects(f.port.recordEvidence({ runRef: two.acceptedRunRef, expectedRevision: before.runRef.revision,
    event: evidence('native-terminal', ref1, 'turn-1', 'terminal:1', 'completed') }), { code: 'DESKTOP_EVIDENCE_MISMATCH' });
  const after = await read(f, two.acceptedRunRef); assert.equal(after.state.outcome.nativeTerminal, 'pending');
  assert.equal(after.runRef.revision, before.runRef.revision); assert.equal(f.control.starts(), 2);
  twoDone.resolve();
  await waitFor(() => f.disk().records.find(row => row.streamId === two.acceptedRunRef.runId)?.status === 'succeeded');
  await f.steering.close();
  const reopened = new DesktopSteering({ dir: f.dir }); await reopened.ready();
  const port = reopened.createBotServicePort({ assertIntegrity: () => true, verifyEvidence: () => true });
  const restored = new BotServiceFacade({ authority: f.authority, getOwner: () => f.makeOwner(scope, { port }) });
  const restoredRun = await restored.inspect({ entrypoint: 'chat', caller, runRef: ref1 });
  assert.equal(restoredRun.state.outcome.nativeTerminal, 'completed'); assert.equal(restoredRun.state.outcome.hostDelivery, 'committed');
  await reopened.close();
});

test('unknown integrity and unsupported controls fail closed without constructing alternate runs', async t => {
  const f = await fixture(t); f.control.integrity(false);
  assert.equal((await f.facade.submit(envelope())).status, 'acceptance-unknown'); assert.equal(f.control.starts(), 0);
  f.control.integrity(true); const a = await f.facade.submit(envelope());
  const result = await f.facade.steer({ entrypoint: 'chat', runRef: a.acceptedRunRef, envelope: {
    ...envelope(), expectedRevision: 0, command: { kind: 'steer', commandId: 's1', runId: a.acceptedRunRef.runId,
      generation: 0, inputHash: 'a'.repeat(64) } } });
  assert.equal(result.status, 'unsupported'); assert.equal(result.promptCount, 0);
});

test('canceling an old active run does not cancel a newer pending correction', async t => {
  const done = deferred(), entered = deferred(); let replacementCalls = 0;
  const f = await fixture(t, { executor: async () => { entered.resolve(); await done.promise; } });
  const old = await f.facade.submit(envelope()); await entered.promise;
  const replacement = await f.steering.steer({ botId: 'alpha', streamId: 'newer-run', expectedStreamId: old.acceptedRunRef.runId,
    requestId: 'newer-request', sourceMessageId: 'message:newer' }, async () => { replacementCalls++; });
  const current = await read(f, old.acceptedRunRef);
  const e = { schemaVersion: 1, routerVersion: contract.ROUTER_VERSION, entrypoint: 'chat', requestId: 'cancel-old',
    idempotencyKey: 'cancel-old-key', scopeRef: scope, logicalTarget: 'bot:alpha', ownerNamespace: namespace, caller,
    expectedRevision: current.runRef.revision, command: { kind: 'cancel', runId: old.acceptedRunRef.runId, generation: 0, revision: current.runRef.revision } };
  assert.equal((await f.facade.cancel({ runRef: old.acceptedRunRef, envelope: e })).status, 'requested');
  const pending = f.steering.snapshot().records.find(row => row.streamId === 'newer-run');
  assert.equal(pending.status, 'queued'); done.resolve();
  assert.equal((await replacement.completion).status, 'succeeded'); assert.equal(replacementCalls, 1);
});

test('legacy records are not promoted into BotService acceptance, and explicit integrity is mandatory', async t => {
  const f = await fixture(t);
  assert.throws(() => f.steering.createBotServicePort(), { code: 'DESKTOP_OWNER_PORT_REQUIRED' });
  const legacy = await f.steering.start({ botId: 'alpha', streamId: 'legacy-run', requestId: 'legacy-key', sourceMessageId: 'legacy-message' }, async () => {});
  await legacy.completion;
  const found = await f.port.findAccepted({ scopeRef: scope, logicalTarget: 'bot:alpha', ownerNamespace: namespace, kind: 'submit', idempotencyKey: 'legacy-key' });
  assert.equal(found.status, 'absent');
  assert.equal('acceptedCommand' in f.disk().records.find(row => row.streamId === 'legacy-run'), false);
});

test('unverified evidence and mismatched turn are refused before writing', async t => {
  const done = deferred(), entered = deferred(); const f = await fixture(t, { executor: async () => { entered.resolve(); await done.promise; } });
  const accepted = await f.facade.submit(envelope()); await entered.promise;
  const ref = accepted.acceptedRunRef, state = await read(f, ref);
  const binding = { kind: 'native-binding', trusted: true, ownerRef: ref.ownerRef, runId: ref.runId, generation: 0,
    turnId: 'turn-1', evidenceRef: 'not-authenticated' };
  await assert.rejects(f.port.recordEvidence({ runRef: ref, expectedRevision: state.runRef.revision, event: binding }), { code: 'DESKTOP_AUTHORITY_CHANGED' });
  f.authentic.add('binding:valid');
  let saved = await f.port.recordEvidence({ runRef: ref, expectedRevision: state.runRef.revision, event: { ...binding, evidenceRef: 'binding:valid' } });
  f.authentic.add('terminal:wrong-turn');
  await assert.rejects(f.port.recordEvidence({ runRef: ref, expectedRevision: saved.record.revision, event: { ...binding,
    kind: 'native-terminal', turnId: 'turn-2', evidenceRef: 'terminal:wrong-turn', state: 'completed' } }), { code: 'DESKTOP_EVIDENCE_MISMATCH' });
  assert.equal((await read(f, ref)).state.outcome.nativeTerminal, 'pending');
  done.resolve(); await tick(); await tick();
});

test('uncertain acceptance cannot be overwritten by closing or another live turn finishing', async t => {
  const f = await fixture(t), done = deferred(), entered = deferred();
  const running = await f.steering.start({ botId: 'beta', streamId: 'other-live', requestId: 'other-request', sourceMessageId: 'message:beta' },
    async () => { entered.resolve(); await done.promise; });
  await entered.promise;
  const original = f.steering._save.bind(f.steering); let injected = true;
  f.steering._save = async (...args) => { await original(...args); if (injected) { injected = false; throw new Error('after rename'); } };
  assert.equal((await f.facade.submit(envelope())).status, 'acceptance-unknown');
  assert(f.disk().records.some(row => row.acceptedCommand));
  await assert.rejects(f.steering.close(), { code: 'DESKTOP_JOURNAL_WRITE_FAILED' });
  done.resolve(); await running.completion; await tick();
  assert(f.disk().records.some(row => row.acceptedCommand), 'faulted close or finish must not erase accepted record');
  assert.equal(f.control.starts(), 0);
});

test('queued port calls snapshot domain and native evidence before asynchronous waits', async t => {
  const done = deferred(), entered = deferred(), block = deferred(), locked = deferred();
  const f = await fixture(t, { executor: async () => { entered.resolve(); await done.promise; } });
  const a = await f.facade.submit(envelope()); await entered.promise;
  const state = await read(f, a.acceptedRunRef);
  const hold = f.steering._serialize(async () => { locked.resolve(); await block.promise; }); await locked.promise;
  const domain = { scopeRef: scope, logicalTarget: 'bot:alpha', ownerNamespace: namespace, kind: 'submit', idempotencyKey: 'key-1' };
  const pendingLookup = f.port.findAccepted(domain);
  const event = { kind: 'native-binding', trusted: true, ownerRef: a.acceptedRunRef.ownerRef, runId: a.acceptedRunRef.runId,
    generation: 0, turnId: 'turn-original', evidenceRef: 'binding:owned' };
  f.authentic.add('binding:owned');
  const pendingEvidence = f.port.recordEvidence({ runRef: a.acceptedRunRef, expectedRevision: state.runRef.revision, event });
  domain.logicalTarget = 'bot:beta'; event.turnId = 'turn-forged'; event.evidenceRef = 'not-authenticated';
  block.resolve(); await hold;
  assert.equal((await pendingLookup).status, 'found');
  assert.equal((await pendingEvidence).record.nativeBinding.turnId, 'turn-original');
  done.resolve(); await tick(); await tick();
});

test('racing different requests in one idempotency domain admit only one run', async t => {
  const done = deferred(), entered = deferred();
  const f = await fixture(t, { executor: async () => { entered.resolve(); await done.promise; } });
  const results = await Promise.allSettled([f.facade.submit(envelope()), f.facade.submit(envelope({ instruction: 'different' }))]);
  assert.equal(results.filter(row => row.status === 'fulfilled' && row.value.status === 'accepted').length, 1);
  assert.equal(results.filter(row => row.status === 'rejected' && row.reason.code === 'IDEMPOTENCY_CONFLICT').length, 1);
  await entered.promise; assert.equal(f.control.starts(), 1); assert.equal(f.disk().records.length, 1);
  done.resolve(); await tick(); await tick();
});

test('host-prepared stream and request IDs remain unchanged and private receipt tracks the original completion across restart', async t => {
  const done = deferred(), entered = deferred();
  const f = await fixture(t, { preferredStreamId: 'renderer-stream-1', requestId: 'renderer-request-1',
    executor: async turn => { assert.equal(turn.runRef.runId, 'renderer-stream-1'); entered.resolve(); await done.promise; } });
  const a = await f.facade.submit(envelope()); await entered.promise;
  assert.equal(a.acceptedRunRef.runId, 'renderer-stream-1');
  const receipt = await f.port.getReceipt(a.acceptedRunRef);
  const secondReceipt = await f.port.getReceipt(a.acceptedRunRef);
  assert.equal(receipt.streamId, 'renderer-stream-1'); assert.equal(receipt.requestId, 'renderer-request-1');
  assert.strictEqual(receipt.completion, secondReceipt.completion);
  const retryFacade = new BotServiceFacade({ authority: f.authority, getOwner: () => f.makeOwner(scope, { preferredStreamId: 'another-stream' }) });
  const duplicate = await retryFacade.submit(envelope());
  assert.equal(duplicate.status, 'duplicate'); assert.equal(duplicate.acceptedRunRef.runId, 'renderer-stream-1');
  done.resolve(); assert.equal((await receipt.completion).status, 'succeeded'); assert.equal(f.control.starts(), 1);
  await f.steering.close();
  const reopened = new DesktopSteering({ dir: f.dir }); await reopened.ready();
  const port = reopened.createBotServicePort({ assertIntegrity: () => true, verifyEvidence: () => true });
  const restored = await port.getReceipt(a.acceptedRunRef);
  assert.equal(restored.streamId, 'renderer-stream-1'); assert.equal(restored.requestId, 'renderer-request-1');
  assert.equal((await restored.completion).status, 'succeeded'); await reopened.close();
});

test('distinct domains cannot reuse a BotService or legacy stream or request ID', async t => {
  const f = await fixture(t);
  const makeFacade = override => new BotServiceFacade({ authority: f.authority, getOwner: () => f.makeOwner(scope, override) });
  const first = await makeFacade({ preferredStreamId: 'renderer-1', requestId: 'request-1' }).submit(envelope());
  assert.equal((await (await f.port.getReceipt(first.acceptedRunRef)).completion).status, 'succeeded');
  await assert.rejects(makeFacade({ preferredStreamId: 'renderer-1', requestId: 'request-other' }).submit(envelope({ botId: 'beta', ns: 'desktop:other' })),
    { code: 'DESKTOP_STREAM_CONFLICT' });
  await assert.rejects(makeFacade({ preferredStreamId: 'renderer-2', requestId: 'request-1' }).submit(envelope({ ns: 'desktop:other' })),
    { code: 'DESKTOP_REQUEST_CONFLICT' });
  const legacy = await f.steering.start({ botId: 'beta', streamId: 'legacy-stream', requestId: 'legacy-request', sourceMessageId: 'legacy-source' }, async () => {});
  await legacy.completion;
  await assert.rejects(makeFacade({ preferredStreamId: 'legacy-stream', requestId: 'new-request' }).submit(envelope({ botId: 'beta', key: 'key-legacy' })),
    { code: 'DESKTOP_STREAM_CONFLICT' });
  await assert.rejects(makeFacade({ preferredStreamId: 'unused-stream', requestId: 'legacy-request' }).submit(envelope({ botId: 'beta', key: 'key-legacy' })),
    { code: 'DESKTOP_REQUEST_CONFLICT' });
  assert.equal(f.control.starts(), 1); assert.equal(f.disk().records.length, 2);
});

test('control authority revoked during journal save never aborts and leaves outcome unknown', async t => {
  const done = deferred(), entered = deferred(); let aborted = false;
  const f = await fixture(t, { executor: async turn => { turn.signal.addEventListener('abort', () => { aborted = true; }); entered.resolve(); await done.promise; } });
  const a = await f.facade.submit(envelope()); await entered.promise;
  const state = await read(f, a.acceptedRunRef), original = f.steering._save.bind(f.steering); let revoked = false;
  f.steering._save = async (...args) => { await original(...args); if (!revoked && args[0].some(row => row.streamId === a.acceptedRunRef.runId && row.status === 'canceling')) { revoked = true; f.control.authority(false); } };
  const request = { schemaVersion: 1, routerVersion: contract.ROUTER_VERSION, entrypoint: 'chat', requestId: 'cancel-revoked',
    idempotencyKey: 'cancel-revoked-key', scopeRef: scope, logicalTarget: 'bot:alpha', ownerNamespace: namespace, caller,
    expectedRevision: state.runRef.revision, command: { kind: 'cancel', runId: a.acceptedRunRef.runId, generation: 0, revision: state.runRef.revision } };
  const result = await f.facade.cancel({ runRef: a.acceptedRunRef, envelope: request });
  assert.equal(result.status, 'unknown'); assert.equal(result.code, 'DESKTOP_CONTROL_UNCERTAIN'); assert.equal(aborted, false);
  assert.equal(f.disk().records[0].status, 'canceling'); assert.equal(f.steering.fault.code, 'DESKTOP_CONTROL_UNCERTAIN');
  done.resolve(); await tick(); await tick();
});
