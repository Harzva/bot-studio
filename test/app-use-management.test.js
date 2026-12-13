'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { createAppUseManagement } = require('../src/app-use-management');
const id = '71f3293a-9ac5-48bb-9385-8b061a353f98';
const deferred = () => { let resolve; const promise = new Promise(value => { resolve = value; }); return { promise, resolve }; };
const tick = () => new Promise(resolve => setImmediate(resolve));
const coded = code => Object.assign(new Error('sensitive private diagnostic'), { code });
const record = () => ({ bindingId: id, revision: 1, status: 'active', application: { bundleId: 'fixture.app', executablePath: '/private/app/executable', authorizationId: 'a'.repeat(64) },
  capabilities: ['read_visible', 'act'], adapterId: 'desktop', pid: 12345, targetId: 'native-handle', receipt: { private: true }, anchor: { private: true } });
function fixture(t, run = {}) {
  const calls = [], opens = [];
  const management = createAppUseManagement({ openTurn: async scope => {
    opens.push(scope); if (run.open) await run.open(scope);
    return { list: async () => { calls.push(['list', scope]); return run.list ? run.list(scope) : [record()]; },
      bind: async args => { calls.push(['bind', args, scope]); return run.bind ? run.bind(args, scope) : record(); },
      revoke: async args => { calls.push(['revoke', args, scope]); return run.revoke ? run.revoke(args, scope) : { ...record(), revision: 2, status: 'revoked', capabilities: [] }; },
      stop_watch: async args => { calls.push(['stop_watch', args, scope]); return run.stop_watch(args, scope); },
      receipts: async args => { calls.push(['receipts', args, scope]); return run.receipts(args, scope); },
      receipt: async args => { calls.push(['receipt', args, scope]); return run.receipt(args, scope); },
      resolve_receipt: async args => { calls.push(['resolve_receipt', args, scope]); return run.resolve_receipt(args, scope); },
      close: async () => { calls.push(['close', scope]); if (run.close) await run.close(scope); } };
  } });
  t.after(() => management.close().catch(() => {}));
  return { management, calls, opens };
}
test('strict commands reject authority/routing data before opening a host turn', async t => {
  const f = fixture(t);
  const bad = [null, [], { action: 'other', botId: 'one' }, { action: 'list', botId: '' }, { action: 'list', botId: 'x'.repeat(81) },
    { action: 'list', botId: '__proto__' }, { action: 'list', botId: 'one', runId: 'model-run' }, { action: 'bind', botId: 'one', executablePath: '/private' },
    { action: 'bind', botId: 'one', capabilities: ['act'] }, { action: 'bind', botId: 'one', capabilities: ['act', 'read_visible'] },
    { action: 'bind', botId: 'one', capabilities: ['read_visible', 'prepare_send_text'] }, { action: 'bind', botId: 'one', capabilities: ['read_visible', 'read_visible'] },
    { action: 'bind', botId: 'one', capabilities: 'read_visible' }, { action: 'bind', botId: 'one', capabilities: undefined },
    { action: 'revoke', botId: 'one', bindingId: 'not-a-uuid', revision: 1 }, { action: new String('list'), botId: 'one' },
    { action: 'revoke', botId: 'one', bindingId: { toString: () => id }, revision: 1 }, { action: 'bind', botId: 'one', capabilities: [Symbol('read_visible')] }, { action: 'revoke', botId: 'one', bindingId: id, revision: 0 },
    { action: 'revoke', botId: 'one', bindingId: id, revision: 1.1 }, { action: 'stop', botId: 'one', bindingId: id },
    Object.defineProperty({ action: 'list', botId: 'one' }, 'authority', { get() { throw new Error('accessor executed'); } }),
    { action: 'list', botId: 'one', [Symbol('scope')]: true }];
  for (const input of bad) assert.deepEqual(await f.management.invoke(input), { ok: false, code: 'APP_USE_MANAGEMENT_INVALID_REQUEST' });
  assert.equal(f.opens.length, 0);
});
test('host creates random run authority and exposes only renderer binding projections', async t => {
  const f = fixture(t);
  const list = await f.management.invoke({ action: 'list', botId: 'one' });
  const bound = await f.management.invoke({ action: 'bind', botId: 'one' });
  const revoked = await f.management.invoke({ action: 'revoke', botId: 'two', bindingId: id, revision: 1 });
  assert.equal(list.ok, true); assert.equal(bound.ok, true); assert.equal(revoked.binding.status, 'revoked');
  assert.deepEqual(bound.binding, { bindingId: id, label: 'executable', revision: 1, status: 'active', application: { bundleId: 'fixture.app' }, capabilities: ['read_visible', 'act'],
    adapter: { id: 'desktop', compatibility: 'UNVERIFIED', capabilities: ['read_visible', 'act'] } });
  assert.equal(/executablePath|authorizationId|private|targetId|anchor|receipt|12345/.test(JSON.stringify([list, bound, revoked])), false);
  assert.equal(new Set(f.opens.map(scope => scope.runId)).size, 3);
  f.opens.forEach(scope => { assert.deepEqual(Object.keys(scope).sort(), ['action', 'botId', 'runId', 'signal']); assert.match(scope.runId, /^app-use-management-[a-f0-9-]{36}$/); });
  assert.deepEqual(f.calls.find(call => call[0] === 'bind')[1], { capabilities: ['read_visible'] });
  assert.deepEqual(f.calls.find(call => call[0] === 'revoke')[1], { bindingId: id, revision: 1 });
  assert.equal(f.calls.filter(call => call[0] === 'close').length, 3);
});
test('one operation per BOT refuses revoke/list conflicts while other BOTs can proceed', async t => {
  const entered = deferred(), finish = deferred(), f = fixture(t, { bind: async () => { entered.resolve(); await finish.promise; return record(); } });
  const bind = f.management.invoke({ action: 'bind', botId: 'one', capabilities: ['read_visible', 'act'] }); await entered.promise;
  for (const input of [{ action: 'revoke', botId: 'one', bindingId: id, revision: 1 }, { action: 'list', botId: 'one' }]) assert.deepEqual(await f.management.invoke(input), { ok: false, code: 'APP_USE_MANAGEMENT_BUSY' });
  assert.equal((await f.management.invoke({ action: 'list', botId: 'two' })).ok, true);
  finish.resolve(); assert.equal((await bind).ok, true);
  assert.deepEqual(f.calls.find(call => call[0] === 'bind')[1], { capabilities: ['read_visible', 'act'] });
});
test('stop aborts and waits for operation plus close, suppressing late success', async t => {
  const entered = deferred(), finish = deferred(), closing = deferred(), closed = deferred();
  const f = fixture(t, { bind: async (_args, scope) => { entered.resolve(); await finish.promise; assert.equal(scope.signal.aborted, true); return record(); },
    close: async () => { closing.resolve(); await closed.promise; } });
  const bind = f.management.invoke({ action: 'bind', botId: 'one' }); await entered.promise;
  let stopped = false; const stop = f.management.invoke({ action: 'stop', botId: 'one' }).then(value => { stopped = true; return value; });
  await tick(); assert.equal(stopped, false); finish.resolve(); await closing.promise; assert.equal(stopped, false);
  closed.resolve(); assert.deepEqual(await bind, { ok: false, code: 'ABORTED' }); assert.deepEqual(await stop, { ok: true, stopped: true });
});
test('stop during closing also suppresses a previously computed successful result', async t => {
  const closing = deferred(), finish = deferred(), f = fixture(t, { close: async () => { closing.resolve(); await finish.promise; } });
  const bind = f.management.invoke({ action: 'bind', botId: 'one' }); await closing.promise;
  const stop = f.management.invoke({ action: 'stop', botId: 'one' }); finish.resolve();
  assert.deepEqual(await bind, { ok: false, code: 'ABORTED' }); assert.deepEqual(await stop, { ok: true, stopped: true });
});
test('cleanup failures retain failed entries, block new turns and permit explicit close retry', async t => {
  let attempts = 0; const f = fixture(t, { close: async () => { if (++attempts < 3) throw coded('NATIVE_CLEANUP_TIMEOUT'); } });
  assert.deepEqual(await f.management.invoke({ action: 'bind', botId: 'one' }), { ok: false, code: 'NATIVE_CLEANUP_TIMEOUT' });
  assert.deepEqual(await f.management.invoke({ action: 'list', botId: 'one' }), { ok: false, code: 'NATIVE_CLEANUP_TIMEOUT' });
  assert.equal(f.opens.length, 1);
  assert.deepEqual(await f.management.invoke({ action: 'stop', botId: 'one' }), { ok: false, code: 'NATIVE_CLEANUP_TIMEOUT' });
  assert.deepEqual(await f.management.invoke({ action: 'stop', botId: 'one' }), { ok: true, stopped: true });
  assert.equal((await f.management.invoke({ action: 'list', botId: 'one' })).ok, true);
});
test('stop waiting on a cleanup failure does not report stopped or discard the failed handle', async t => {
  const entered = deferred(), finish = deferred(), f = fixture(t, { bind: async () => { entered.resolve(); await finish.promise; return record(); }, close: async () => { throw coded('MAC_COMPUTER_FUSED'); } });
  const bind = f.management.invoke({ action: 'bind', botId: 'one' }); await entered.promise;
  const stop = f.management.invoke({ action: 'stop', botId: 'one' }); finish.resolve();
  assert.deepEqual(await bind, { ok: false, code: 'MAC_COMPUTER_FUSED' }); assert.deepEqual(await stop, { ok: false, code: 'MAC_COMPUTER_FUSED' });
  await assert.rejects(f.management.close(), { code: 'MAC_COMPUTER_FUSED' });
});
test('close aborts every BOT and awaits all cleanup even when one fails early', async t => {
  const entered = deferred(), slowClose = deferred(); let binds = 0;
  const f = fixture(t, { bind: async (_args, scope) => { if (++binds === 2) entered.resolve(); await new Promise(resolve => scope.signal.addEventListener('abort', resolve, { once: true })); return record(); },
    close: async scope => { if (scope.botId === 'one') throw coded('AGENT_CLEANUP_FAILED'); await slowClose.promise; } });
  const one = f.management.invoke({ action: 'bind', botId: 'one' }), two = f.management.invoke({ action: 'bind', botId: 'two' }); await entered.promise;
  let settled = false; const close = f.management.close(); close.finally(() => { settled = true; }).catch(() => {});
  await tick(); assert.equal(settled, false); slowClose.resolve(); await assert.rejects(close, { code: 'AGENT_CLEANUP_FAILED' });
  assert.deepEqual(await one, { ok: false, code: 'AGENT_CLEANUP_FAILED' }); assert.deepEqual(await two, { ok: false, code: 'ABORTED' });
  assert.deepEqual(await f.management.invoke({ action: 'list', botId: 'three' }), { ok: false, code: 'APP_USE_MANAGEMENT_CLOSED' });
});
test('ordinary errors are structured without private messages and still await cleanup', async t => {
  const f = fixture(t, { list: async () => { throw coded('APP_USE_CAPABILITY_DENIED'); } });
  assert.deepEqual(await f.management.invoke({ action: 'list', botId: 'one' }), { ok: false, code: 'APP_USE_CAPABILITY_DENIED' });
  assert.equal(f.calls.filter(call => call[0] === 'close').length, 1);
  const malformed = fixture(t, { list: async () => [{ ...record(), bindingId: 'invalid' }] });
  assert.deepEqual(await malformed.management.invoke({ action: 'list', botId: 'one' }), { ok: false, code: 'APP_USE_MANAGEMENT_INVALID_RESULT' });
  assert.equal(malformed.calls.filter(call => call[0] === 'close').length, 1);
});
test('display labels use sanitized executable basename or bounded fallback without exposing paths', async t => {
  const values = [
    { ...record(), application: { ...record().application, executablePath: '/private/nested/Controlled\nBot' } },
    { ...record(), application: { bundleId: 'fixture.app' }, label: 'Custom\t label' },
    { ...record(), application: { bundleId: 'fallback.app' } },
    { ...record(), application: { bundleId: 'com.tencent.xinWeChat', executablePath: '/private/other-name' } },
    { ...record(), application: { ...record().application, executablePath: '/private/' + 'x'.repeat(200) } }
  ];
  const f = fixture(t, { list: async () => values });
  const result = await f.management.invoke({ action: 'list', botId: 'one' });
  assert.equal(result.ok, true); assert.deepEqual(result.bindings.map(binding => binding.label), ['ControlledBot', 'Custom label', 'fallback.app', 'WeChat', 'x'.repeat(120)]);
  assert.doesNotMatch(JSON.stringify(result), /private|nested|executablePath|[\\]n/);
});
test('stop waits for turn creation and closes a late-created turn without invoking its action', async t => {
  const opening = deferred(), opened = deferred(), f = fixture(t, { open: async () => { opening.resolve(); await opened.promise; } });
  const bind = f.management.invoke({ action: 'bind', botId: 'one' }); await opening.promise;
  const stop = f.management.invoke({ action: 'stop', botId: 'one' }); await tick(); opened.resolve();
  assert.deepEqual(await bind, { ok: false, code: 'ABORTED' }); assert.deepEqual(await stop, { ok: true, stopped: true });
  assert.equal(f.calls.some(call => call[0] === 'bind'), false); assert.equal(f.calls.filter(call => call[0] === 'close').length, 1);
});
test('close retries a previously failed cleanup without opening a new turn', async t => {
  let failed = true; const f = fixture(t, { close: async () => { if (failed) throw coded('NATIVE_CLEANUP_FAILED'); } });
  assert.deepEqual(await f.management.invoke({ action: 'list', botId: 'one' }), { ok: false, code: 'NATIVE_CLEANUP_FAILED' });
  await assert.rejects(f.management.close(), { code: 'NATIVE_CLEANUP_FAILED' }); failed = false; await f.management.close();
  assert.equal(f.opens.length, 1); assert.deepEqual(await f.management.invoke({ action: 'stop', botId: 'one' }), { ok: true, stopped: true });
});
test('failed turn construction reporting cleanup uncertainty remains blocked without a close handle', async t => {
  const f = fixture(t, { open: async () => { throw coded('MAC_COMPUTER_FUSED'); } });
  assert.deepEqual(await f.management.invoke({ action: 'list', botId: 'one' }), { ok: false, code: 'MAC_COMPUTER_FUSED' });
  assert.deepEqual(await f.management.invoke({ action: 'stop', botId: 'one' }), { ok: false, code: 'MAC_COMPUTER_FUSED' });
  assert.deepEqual(await f.management.invoke({ action: 'bind', botId: 'one' }), { ok: false, code: 'MAC_COMPUTER_FUSED' });
  assert.equal(f.opens.length, 1); await assert.rejects(f.management.close(), { code: 'MAC_COMPUTER_FUSED' });
});

const exact = { journalEpoch: 1, requestId: 'app-use:1:test', digest: 'b'.repeat(64) };
function journalReceipt() {
  return { intent: { journalEpoch: 1, requestId: exact.requestId, body: '  <script>nothing()</script>\n正文\u0001  ', bindingRevision: 1,
    ownerBotId: 'one', accountEvidence: { label: 'Recorded account' + '\n' + 'x'.repeat(300), proof: { private: true } },
    conversationEvidence: { label: 'Recorded conversation', proof: { private: true } }, appIdentityDigest: 'c'.repeat(64) },
    digest: exact.digest, status: 'unknown', createdAt: 1000, updatedAt: 2000, errorCode: 'APP_USE_DISPATCH_INTERRUPTED', evidence: { private: true } };
}
test('owner receipt commands strictly validate refs and notes before opening a turn', async t => {
  const f = fixture(t), base = { action: 'resolve_receipt', botId: 'one', bindingId: id, revision: 2, ...exact, resolution: 'dismissed', statement: 'I checked.' };
  for (const overrides of [{ revision: 0 }, { bindingId: 'wrong' }, { journalEpoch: 2 }, { requestId: 'arbitrary' }, { digest: 'wrong' },
    { resolution: 'delivered' }, { statement: '' }, { statement: ' \n ' }, { statement: 'x'.repeat(1001) }, { statement: 'x\0' }, { authority: {} },
    { sourceBindingRevision: 1 }, { at: 1234 }, { journalPath: '/private' }]) {
    assert.deepEqual(await f.management.invoke({ ...base, ...overrides }), { ok: false, code: 'APP_USE_MANAGEMENT_INVALID_REQUEST' });
  }
  for (const cursor of [undefined, null, -1, '01', '-1', '4097', '../']) assert.deepEqual(await f.management.invoke({ action: 'receipts', botId: 'one', bindingId: id, revision: 2, cursor }), { ok: false, code: 'APP_USE_MANAGEMENT_INVALID_REQUEST' });
  assert.equal(f.opens.length, 0);
});
test('owner receipt projections preserve exact body and only selected human target labels', async t => {
  const rec = journalReceipt(), summary = { intentRef: exact, status: 'unknown', createdAt: 1000, updatedAt: 2000,
    errorCode: rec.errorCode, sourceBindingRevision: 1, hasUserResolution: false, private: true };
  const f = fixture(t, { receipts: async () => ({ receipts: [summary], nextCursor: null, total: 1 }), receipt: async () => rec,
    resolve_receipt: async args => ({ ...rec, userResolution: { kind: args.resolution, statement: args.statement, at: 3000 } }) });
  const base = { botId: 'one', bindingId: id, revision: 2 };
  const list = await f.management.invoke({ action: 'receipts', ...base });
  assert.equal(list.ok, true); assert.equal(list.receipts[0].sourceBindingRevision, 1);
  assert.doesNotMatch(JSON.stringify(list), /body|proof|ownerBotId|private/);
  const selected = await f.management.invoke({ action: 'receipt', ...base, ...exact });
  assert.equal(selected.ok, true); assert.equal(selected.receipt.body, rec.intent.body);
  assert.equal(selected.receipt.accountLabel, rec.intent.accountEvidence.label); assert.equal(selected.receipt.conversationLabel, 'Recorded conversation');
  assert.doesNotMatch(JSON.stringify(selected), /appIdentityDigest|ownerBotId|proof|evidence|private/);
  const resolved = await f.management.invoke({ action: 'resolve_receipt', ...base, ...exact, resolution: 'dismissed', statement: 'Owner note.' });
  assert.equal(resolved.receipt.status, 'unknown'); assert.equal(resolved.receipt.userResolution.statement, 'Owner note.');
  assert.equal(f.calls.filter(call => call[0] === 'close').length, 3);
});
test('cancel after a durable owner note hides acknowledgement and explicit readback recovers it without resubmission', async t => {
  const entered = deferred(), gate = deferred(); let saved = journalReceipt(), writes = 0;
  const f = fixture(t, { resolve_receipt: async args => { writes++; saved = { ...saved, userResolution: { kind: args.resolution, statement: args.statement, at: 3000 } }; entered.resolve(); await gate.promise; return saved; },
    receipt: async () => saved });
  const base = { botId: 'one', bindingId: id, revision: 2, ...exact };
  const resolving = f.management.invoke({ action: 'resolve_receipt', ...base, resolution: 'dismissed', statement: 'Saved note.' });
  await entered.promise; const stop = f.management.invoke({ action: 'stop', botId: 'one' }); gate.resolve();
  assert.deepEqual(await resolving, { ok: false, code: 'ABORTED' }); assert.deepEqual(await stop, { ok: true, stopped: true });
  const readback = await f.management.invoke({ action: 'receipt', ...base });
  assert.equal(readback.receipt.status, 'unknown'); assert.equal(readback.receipt.userResolution.statement, 'Saved note.'); assert.equal(writes, 1);
});

function watchRecord() {
  return { watchRef: 'app-use-watch:' + id, revision: 1, state: 'paused', scopeKind: 'window', reason: 'MAC_BUSY', attempts: 2, successfulTicks: 0, skippedTicks: 2,
    asOf: 1000, remainingMilliseconds: 599000, nextDue: 61000, pausedSince: 1000, expiryUnchecked: true, parentRunId: 'private-parent', driverRunId: 'private-driver',
    change: { private: 'application content' }, pinnedTarget: { private: true } };
}
test('watch binding is explicit and owner summaries strip private runs, content and pin authority', async t => {
  const f = fixture(t, { list: async () => [{ ...record(), revision: 4, status: 'revoked', watches: [watchRecord()] }],
    stop_watch: async () => ({ ...watchRecord(), state: 'canceled', reason: 'APP_USE_WATCH_STOPPED' }) });
  const bound = await f.management.invoke({ action: 'bind', botId: 'one', capabilities: ['read_visible', 'watch_visible'] });
  assert.equal(bound.ok, true); assert.deepEqual(f.calls.find(call => call[0] === 'bind')[1].capabilities, ['read_visible', 'watch_visible']);
  const list = await f.management.invoke({ action: 'list', botId: 'one' });
  assert.equal(list.bindings[0].watches[0].successfulTicks, 0);
  assert.equal(list.bindings[0].watches[0].expiryUnchecked, true);
  assert.doesNotMatch(JSON.stringify(list.bindings[0].watches), /private|parentRunId|driverRunId|pinnedTarget|change/);
  const stopped = await f.management.invoke({ action: 'stop_watch', botId: 'one', bindingId: id, revision: 4, watchRef: 'app-use-watch:' + id });
  assert.equal(stopped.watch.state, 'canceled'); assert.equal(stopped.watch.revision, 1);
  assert.equal(f.calls.find(call => call[0] === 'stop_watch')[1].revision, 4);
  assert.doesNotMatch(JSON.stringify(stopped), /private|parentRunId|driverRunId|pinnedTarget|change/);
});
test('owner watch stop rejects renderer run identities and reports cleanup failure instead of stopped', async t => {
  const f = fixture(t, { stop_watch: async () => { throw coded('NATIVE_CLEANUP_TIMEOUT'); } });
  const input = { action: 'stop_watch', botId: 'one', bindingId: id, revision: 4, watchRef: 'app-use-watch:' + id };
  for (const patch of [{ runId: 'forged' }, { parentRunId: 'forged' }, { watchRef: 'app-use-watch:../' }, { revision: 0 }, { watchRef: null }]) {
    assert.deepEqual(await f.management.invoke({ ...input, ...patch }), { ok: false, code: 'APP_USE_MANAGEMENT_INVALID_REQUEST' });
  }
  assert.deepEqual(await f.management.invoke(input), { ok: false, code: 'NATIVE_CLEANUP_TIMEOUT' });
});
