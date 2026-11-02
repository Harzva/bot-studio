'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DesktopSteering, FILE_NAME, SCHEMA } = require('../src/desktop-steering');

function deferred() { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
const meta = (streamId, extra = {}) => ({ botId: 'writer', streamId, requestId: 'request:' + streamId, sourceMessageId: 'message:' + streamId, ...extra });
const steer = (streamId, expectedStreamId, extra = {}) => meta(streamId, { expectedStreamId, ...extra });
const tick = () => new Promise(resolve => setImmediate(resolve));
async function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-desktop-steering-'));
  const service = new DesktopSteering({ dir, ...options });
  await service.ready();
  t.after(async () => { await service.close().catch(() => {}); fs.rmSync(dir, { recursive: true, force: true }); });
  return { service, dir, file: path.join(dir, FILE_NAME), disk: () => JSON.parse(fs.readFileSync(path.join(dir, FILE_NAME), 'utf8')) };
}

// These promises stand in for real executors/tools. No model, app, network,
// credential, original user home, or wall-clock timeout is involved.
test('queued receipt is durable before superseding/abort; late success is stale; physical drain precedes replacement', async t => {
  const f = await fixture(t), run = deferred(), entered = deferred(); let oldTurn, replacementCalls = 0, durableAtAbort;
  const first = await f.service.start(meta('old'), async turn => {
    oldTurn = turn;
    turn.signal.addEventListener('abort', () => { durableAtAbort = f.disk().records.find(record => record.streamId === 'new')?.status; });
    entered.resolve(); await run.promise;
    assert.equal(turn.isCurrent(), false, 'a late successful executor cannot publish after supersession');
  });
  await entered.promise;
  assert.equal(oldTurn.isCurrent(), true);
  const second = await f.service.steer(steer('new', 'old'), async turn => { replacementCalls++; assert.equal(turn.isCurrent(), true); });
  assert.equal(durableAtAbort, 'queued'); assert.equal(oldTurn.signal.aborted, true);
  assert.equal(second.status, 'queued'); assert.equal(replacementCalls, 0);
  assert.equal(f.service.snapshot().lanes[0].activeStreamId, 'old');
  assert.equal(f.service.snapshot().lanes[0].currentStreamId, 'new');
  run.resolve();
  assert.equal((await first.completion).status, 'superseded');
  assert.equal((await second.completion).status, 'succeeded'); assert.equal(replacementCalls, 1);
  assert.equal(fs.statSync(f.file).mode & 0o777, 0o600);
});

test('tracked noncooperating tools remain a physical dependency after the executor has returned', async t => {
  const f = await fixture(t), tool = deferred(), entered = deferred(), executorReturned = deferred(); let calls = 0;
  const first = await f.service.start(meta('tool-old'), async turn => {
    turn.trackDependency(tool.promise); entered.resolve(); executorReturned.resolve();
  });
  await entered.promise; await executorReturned.promise;
  const second = await f.service.steer(steer('tool-new', 'tool-old'), async () => { calls++; });
  await tick(); assert.equal(calls, 0); assert.equal(f.service.snapshot().lanes[0].activeStreamId, 'tool-old');
  tool.resolve();
  assert.equal((await first.completion).status, 'superseded'); assert.equal((await second.completion).status, 'succeeded');
  assert.equal(calls, 1);
});

test('host drainDependencies waits before releasing host-owned claims; ordinary rejected tools still drain', async t => {
  const f = await fixture(t), tool = deferred(), entered = deferred(); let released = false, calls = 0;
  const first = await f.service.start(meta('claim-old'), async turn => {
    turn.trackDependency(tool.promise); entered.resolve();
    try { await new Promise(resolve => turn.signal.addEventListener('abort', resolve, { once: true })); }
    finally { await turn.drainDependencies(); released = true; }
  });
  await entered.promise;
  const second = await f.service.steer(steer('claim-new', 'claim-old'), async () => { assert.equal(released, true); calls++; });
  await tick(); assert.equal(released, false); assert.equal(calls, 0);
  tool.reject(Object.assign(new Error('ordinary tool business error'), { code: 'TOOL_BAD_ARGUMENT' }));
  await first.completion; assert.equal((await second.completion).status, 'succeeded'); assert.equal(calls, 1);
});

test('newest durable pending wins while both replacements wait for the same active drain', async t => {
  const f = await fixture(t), old = deferred(), entered = deferred(); const calls = [];
  const first = await f.service.start(meta('a'), async () => { calls.push('a'); entered.resolve(); await old.promise; });
  await entered.promise;
  const second = await f.service.steer(steer('b', 'a'), async () => { calls.push('b'); });
  const third = await f.service.steer(steer('c', 'b'), async () => { calls.push('c'); });
  assert.equal((await second.completion).status, 'superseded'); assert.deepEqual(calls, ['a']);
  await assert.rejects(f.service.steer(steer('stale', 'a'), async () => {}), { code: 'DESKTOP_EXPECTED_STREAM_MISMATCH' });
  assert.equal(f.disk().records.some(record => record.streamId === 'stale'), false);
  old.resolve(); await first.completion; await third.completion; assert.deepEqual(calls, ['a', 'c']);
});

test('separate Bot lanes do not wait for a noncooperating active Bot', async t => {
  const f = await fixture(t), old = deferred(), entered = deferred(); let corrected = false;
  const first = await f.service.start(meta('writer-a'), async () => { entered.resolve(); await old.promise; });
  await entered.promise;
  const second = await f.service.steer(steer('writer-b', 'writer-a'), async () => { corrected = true; });
  const other = await f.service.start(meta('other-a', { botId: 'critic' }), async turn => { assert.equal(turn.isCurrent(), true); });
  assert.equal((await other.completion).status, 'succeeded'); assert.equal(corrected, false);
  old.resolve(); await first.completion; await second.completion;
});

test('a failed queued save leaves old current/abort and request dedup untouched', async t => {
  const f = await fixture(t), old = deferred(), entered = deferred(); let turn, calls = 0;
  const first = await f.service.start(meta('save-old'), async value => { turn = value; entered.resolve(); await old.promise; });
  await entered.promise;
  const backup = f.file + '.owned-backup'; fs.renameSync(f.file, backup); fs.mkdirSync(f.file);
  await assert.rejects(f.service.steer(steer('save-new', 'save-old'), async () => { calls++; }), { code: 'DESKTOP_JOURNAL_WRITE_FAILED' });
  assert.equal(turn.signal.aborted, false); assert.equal(turn.isCurrent(), true); assert.equal(calls, 0);
  assert.equal(f.service.snapshot().records.length, 1);
  fs.rmdirSync(f.file); fs.renameSync(backup, f.file);
  const retried = await f.service.steer(steer('save-new', 'save-old'), async () => { calls++; });
  assert.equal(retried.duplicate, false); old.resolve(); await first.completion; await retried.completion;
  assert.equal(calls, 1);
});

test('requestId duplicates are durable and conflicting payloads/stream ids reject without execution', async t => {
  const f = await fixture(t); let calls = 0;
  const input = meta('dedup', { instructionHash: 'a'.repeat(64) });
  const first = await f.service.start(input, async () => { calls++; });
  await first.completion;
  const second = await f.service.start(input, async () => { calls++; });
  assert.equal(second.duplicate, true); assert.equal((await second.completion).status, 'succeeded');
  await assert.rejects(f.service.start({ ...input, sourceMessageId: 'other-message' }, async () => {}), { code: 'DESKTOP_REQUEST_CONFLICT' });
  await assert.rejects(f.service.start({ ...input, instructionHash: 'b'.repeat(64) }, async () => {}), { code: 'DESKTOP_REQUEST_CONFLICT' });
  await assert.rejects(f.service.start({ ...input, requestId: 'other-request' }, async () => {}), { code: 'DESKTOP_STREAM_CONFLICT' });
  await f.service.close();
  const reopened = new DesktopSteering({ dir: f.dir }); await reopened.ready();
  const third = await reopened.start(input, async () => { calls++; });
  assert.equal(third.duplicate, true); assert.equal(calls, 1); await reopened.close();
});

test('capacity refuses new work and never evicts persistent request dedup', async t => {
  const f = await fixture(t, { maxRecords: 1 });
  const first = await f.service.start(meta('capacity-first'), async () => {}); await first.completion;
  await assert.rejects(f.service.start(meta('capacity-second'), async () => {}), { code: 'DESKTOP_JOURNAL_CAPACITY' });
  assert.equal((await f.service.start(meta('capacity-first'), async () => assert.fail('duplicate ran'))).duplicate, true);
  assert.equal(f.disk().records.length, 1);
});

test('stop cancels newest pending and active but waits for noncooperating tools to settle', async t => {
  const f = await fixture(t), tool = deferred(), entered = deferred(); let calls = 0, stopped = false;
  const first = await f.service.start(meta('stop-old'), async turn => { turn.trackDependency(tool.promise); entered.resolve(); });
  await entered.promise;
  const second = await f.service.steer(steer('stop-new', 'stop-old'), async () => { calls++; });
  const stopping = f.service.stop('stop-new').then(result => { stopped = true; return result; });
  assert.equal((await second.completion).status, 'canceled'); assert.equal(stopped, false);
  await tick(); assert.equal(stopped, false); assert.equal(calls, 0);
  tool.resolve(); const results = await stopping;
  assert.equal((await first.completion).status, 'canceled'); assert.equal(results.length, 2); assert.equal(calls, 0);
  const fresh = await f.service.start(meta('after-stop'), async () => {}); assert.equal((await fresh.completion).status, 'succeeded');
  assert.equal((await f.service.stop('stop-old'))[0].streamId, 'stop-old');
});

test('close prevents new work, cancels pending, and only resolves after actual active exit', async t => {
  const f = await fixture(t), old = deferred(), entered = deferred(); let closed = false, oldTurn;
  const first = await f.service.start(meta('close-old'), async turn => { oldTurn = turn; entered.resolve(); await old.promise; });
  await entered.promise;
  const second = await f.service.steer(steer('close-new', 'close-old'), async () => assert.fail('pending ran'));
  const closePromise = f.service.close();
  await closePromise.accepted;
  assert.equal(f.disk().records.find(record => record.streamId === 'close-old').status, 'canceling');
  const closing = closePromise.then(result => { closed = true; return result; });
  assert.equal((await second.completion).status, 'canceled'); assert.equal(oldTurn.isCurrent(), false);
  await assert.rejects(f.service.start(meta('after-close'), async () => {}), { code: 'DESKTOP_CLOSED' });
  assert.equal(closed, false); old.resolve(); await closing;
  assert.equal((await first.completion).status, 'canceled'); assert.equal(f.service.snapshot().closed, true);
});

test('restart marks queued/running metadata interrupted and never replays messages or execution', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-desktop-restart-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = Date.now();
  const records = [
    { ...meta('restart-old'), kind: 'start', scope: 'desktop:writer', status: 'superseding', createdAt: now, updatedAt: now },
    { ...steer('restart-new', 'restart-old'), kind: 'steer', scope: 'desktop:writer', status: 'queued', createdAt: now, updatedAt: now }
  ];
  fs.writeFileSync(path.join(dir, FILE_NAME), JSON.stringify({ schema: SCHEMA, records, blockedLanes: [] }));
  const service = new DesktopSteering({ dir }); await service.ready();
  assert.deepEqual(service.snapshot().records.map(record => record.status), ['interrupted', 'interrupted']);
  assert.equal(service.snapshot().lanes[0].activeStreamId, null); assert.equal(service.snapshot().lanes[0].pendingStreamId, null);
  const duplicate = await service.steer(steer('restart-new', 'restart-old'), async () => assert.fail('replayed'));
  assert.equal(duplicate.duplicate, true); assert.equal((await duplicate.completion).status, 'interrupted');
  const fresh = await service.start(meta('restart-fresh'), async () => {}); await fresh.completion;
  const disk = JSON.parse(fs.readFileSync(path.join(dir, FILE_NAME), 'utf8'));
  assert.equal(disk.records[1].sourceMessageId, 'message:restart-new'); await service.close();
});

test('damaged and incorrectly scoped journals fail closed without silently replacing contents', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-desktop-corrupt-')), file = path.join(dir, FILE_NAME);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const contents of ['{broken', JSON.stringify({ schema: SCHEMA, records: [{ ...meta('bad-scope'), kind: 'start',
    scope: 'channel:writer', status: 'running', createdAt: 1, updatedAt: 1 }], blockedLanes: [] })]) {
    fs.writeFileSync(file, contents);
    const service = new DesktopSteering({ dir });
    await assert.rejects(service.ready(), { code: 'DESKTOP_JOURNAL_INVALID' });
    await assert.rejects(service.start(meta('after-corrupt'), async () => {}), { code: 'DESKTOP_JOURNAL_INVALID' });
    assert.equal(fs.readFileSync(file, 'utf8'), contents);
  }
});

test('cleanup failure seals a replacement and remains blocked after restart', async t => {
  const f = await fixture(t), old = deferred(), entered = deferred(); let calls = 0;
  const first = await f.service.start(meta('cleanup-old'), async () => { entered.resolve(); await old.promise; });
  await entered.promise;
  const second = await f.service.steer(steer('cleanup-new', 'cleanup-old'), async () => { calls++; });
  old.reject(Object.assign(new Error('private cleanup detail'), { code: 'AGENT_CLEANUP_FAILED' }));
  assert.equal((await first.completion).status, 'blocked'); assert.equal((await second.completion).status, 'blocked');
  assert.equal(calls, 0); assert.equal(f.disk().blockedLanes.length, 1);
  assert.equal(fs.readFileSync(f.file, 'utf8').includes('private cleanup detail'), false);
  await assert.rejects(f.service.start(meta('after-cleanup'), async () => {}), { code: 'DESKTOP_LANE_BLOCKED' });
  await f.service.close(); const reopened = new DesktopSteering({ dir: f.dir }); await reopened.ready();
  await assert.rejects(reopened.start(meta('restart-cleanup'), async () => {}), { code: 'DESKTOP_LANE_BLOCKED' }); await reopened.close();
});

test('cleanup failure in a tracked dependency or controller is not swallowed by successful executor', async t => {
  for (const mode of ['dependency', 'controller']) {
    const f = await fixture(t), dependency = deferred(), entered = deferred();
    const first = await f.service.start(meta(mode + '-old'), async turn => {
      if (mode === 'dependency') turn.trackDependency(dependency.promise);
      entered.resolve();
      if (mode === 'controller') { turn.controller.cleanupError = new Error('cannot prove child exit'); await dependency.promise; }
    });
    await entered.promise;
    const second = await f.service.steer(steer(mode + '-new', mode + '-old'), async () => assert.fail('unsafe replacement'));
    if (mode === 'dependency') dependency.reject(Object.assign(new Error('cleanup failed'), { code: 'AGENT_CLEANUP_FAILED' }));
    else dependency.resolve();
    assert.equal((await first.completion).status, 'blocked'); assert.equal((await second.completion).status, 'blocked');
  }
});

test('ordinary executor failure allows another local turn and event callback rejection cannot break dispatch', async t => {
  const f = await fixture(t, { onEvent: () => Promise.reject(new Error('UI observer failed')) });
  const first = await f.service.start(meta('business-failure'), async () => { throw new Error('ordinary business failure'); });
  assert.equal((await first.completion).status, 'failed');
  const second = await f.service.start(meta('after-business'), async () => {});
  assert.equal((await second.completion).status, 'succeeded');
  await assert.rejects(f.service.start(meta('wrong-scope', { scope: 'channel:writer' }), async () => {}), { code: 'DESKTOP_INVALID_SCOPE' });
});

test('terminal journal write failure fails closed and cannot release a pending replacement into execution', async t => {
  const f = await fixture(t), old = deferred(), entered = deferred(); let calls = 0;
  const first = await f.service.start(meta('terminal-old'), async () => { entered.resolve(); await old.promise; });
  await entered.promise;
  const second = await f.service.steer(steer('terminal-new', 'terminal-old'), async () => { calls++; });
  const backup = f.file + '.owned-backup'; fs.renameSync(f.file, backup); fs.mkdirSync(f.file);
  old.resolve();
  const oldResult = await first.completion, nextResult = await second.completion;
  assert.equal(oldResult.status, 'blocked'); assert.equal(oldResult.durable, false);
  assert.equal(nextResult.status, 'blocked'); assert.equal(nextResult.durable, false); assert.equal(calls, 0);
  await assert.rejects(f.service.start(meta('after-terminal-write-failure'), async () => {}), { code: 'DESKTOP_JOURNAL_WRITE_FAILED' });
  fs.rmdirSync(f.file); fs.renameSync(backup, f.file);
});

test('simultaneous steering submissions accept only one matching logical predecessor', async t => {
  const f = await fixture(t), old = deferred(), entered = deferred(); let calls = 0;
  const first = await f.service.start(meta('simultaneous-old'), async () => { entered.resolve(); await old.promise; });
  await entered.promise;
  const requests = await Promise.allSettled([
    f.service.steer(steer('simultaneous-a', 'simultaneous-old'), async () => { calls++; }),
    f.service.steer(steer('simultaneous-b', 'simultaneous-old'), async () => { calls++; })
  ]);
  assert.equal(requests[0].status, 'fulfilled'); assert.equal(requests[1].status, 'rejected');
  assert.equal(requests[1].reason.code, 'DESKTOP_EXPECTED_STREAM_MISMATCH');
  assert.equal(f.disk().records.length, 2); assert.equal(calls, 0);
  old.resolve(); await first.completion; await requests[0].value.completion; assert.equal(calls, 1);
});

test('shared-journal fault blocks every pending lane but never claims another Bot active executor has exited', async t => {
  const f = await fixture(t), writer = deferred(), critic = deferred(), writerEntered = deferred(), criticEntered = deferred();
  let criticFinished = false;
  const one = await f.service.start(meta('fault-writer'), async () => { writerEntered.resolve(); await writer.promise; });
  await writerEntered.promise;
  const two = await f.service.start(meta('fault-critic', { botId: 'critic' }), async () => { criticEntered.resolve(); await critic.promise; });
  await criticEntered.promise;
  two.completion.then(() => { criticFinished = true; });
  const writerNext = await f.service.steer(steer('fault-writer-next', 'fault-writer'), async () => assert.fail('writer replacement ran'));
  const criticNext = await f.service.steer(steer('fault-critic-next', 'fault-critic', { botId: 'critic' }), async () => assert.fail('critic replacement ran'));
  const backup = f.file + '.owned-backup'; fs.renameSync(f.file, backup); fs.mkdirSync(f.file);
  writer.resolve(); await one.completion;
  assert.equal((await writerNext.completion).status, 'blocked'); assert.equal((await criticNext.completion).status, 'blocked');
  assert.equal(criticFinished, false); assert.equal(f.service.snapshot().lanes.find(lane => lane.botId === 'critic').activeStreamId, 'fault-critic');
  fs.rmdirSync(f.file); fs.renameSync(backup, f.file);
  critic.resolve(); assert.equal((await two.completion).status, 'blocked'); assert.equal(criticFinished, true);
});

test('explicit close retries a repaired precommit failure, waits actual drain, and preserves a sealed lane', async t => {
  const f = await fixture(t), entered = deferred(), executorExit = deferred(), dependency = deferred();
  const sealed = await f.service.start(meta('sealed-before-close'), async () => { throw Object.assign(new Error('owned cleanup failure'), { code: 'AGENT_CLEANUP_FAILED' }); });
  assert.equal((await sealed.completion).status, 'blocked');
  const sealedLane = f.service.snapshot().lanes.find(lane => lane.botId === 'writer').blocked;
  let turn, aborts = 0, finished = false;
  const active = await f.service.start(meta('retry-close-active', { botId: 'critic' }), async value => {
    turn = value; value.trackDependency(dependency.promise);
    value.signal.addEventListener('abort', () => { aborts++; executorExit.resolve(); }, { once: true });
    entered.resolve(); await executorExit.promise;
  });
  await entered.promise; active.completion.then(() => { finished = true; });
  const backup = f.file + '.owned-backup'; fs.renameSync(f.file, backup); fs.mkdirSync(f.file);
  let repaired = false;
  try {
    const first = f.service.close(); assert.strictEqual(f.service.close(), first, 'concurrent closes share the same attempt');
    await assert.rejects(first.accepted, { code: 'DESKTOP_JOURNAL_WRITE_FAILED' });
    await assert.rejects(first, { code: 'DESKTOP_JOURNAL_WRITE_FAILED' });
    assert.equal(f.service.snapshot().closed, false); assert.equal(f.service.snapshot().fault, null);
    assert.equal(aborts, 0); assert.equal(turn.signal.aborted, false); assert.equal(finished, false);
    assert.equal(f.service.snapshot().records.find(record => record.streamId === 'retry-close-active').status, 'running');
    fs.rmdirSync(f.file); fs.renameSync(backup, f.file); repaired = true;
    const retried = f.service.close(); assert.notStrictEqual(retried, first, 'repair permits an explicit fresh close attempt');
    await retried.accepted;
    assert.equal(aborts, 1); assert.equal(finished, false, 'durable cancellation is not proof the native dependency exited');
    assert.equal(f.disk().records.find(record => record.streamId === 'retry-close-active').status, 'canceling');
    dependency.resolve();
    const stopped = await retried;
    assert.equal(stopped.find(record => record.streamId === 'retry-close-active').status, 'canceled');
    assert.equal(f.disk().records.find(record => record.streamId === 'retry-close-active').status, 'canceled');
    assert.equal(f.service.snapshot().closed, true); assert.equal(f.service.snapshot().fault, null);
    assert.deepEqual(f.service.snapshot().lanes.find(lane => lane.botId === 'writer').blocked, sealedLane);
    const reopened = new DesktopSteering({ dir: f.dir }); await reopened.ready();
    await assert.rejects(reopened.start(meta('still-sealed-after-retry'), async () => assert.fail('sealed lane replayed')), { code: 'DESKTOP_LANE_BLOCKED' });
    await reopened.close();
  } finally {
    if (!repaired) { fs.rmdirSync(f.file); fs.renameSync(backup, f.file); }
    executorExit.resolve(); dependency.resolve(); await active.completion;
  }
});

test('failed close never reopens admission or automatically starts an already queued replacement', async t => {
  const f = await fixture(t), entered = deferred(), oldExit = deferred(); let pendingStarts = 0, pendingFinished = false;
  const active = await f.service.start(meta('closing-old'), async () => { entered.resolve(); await oldExit.promise; });
  await entered.promise;
  const pending = await f.service.steer(steer('closing-pending', 'closing-old'), async () => { pendingStarts++; });
  pending.completion.then(() => { pendingFinished = true; });
  const backup = f.file + '.owned-backup'; fs.renameSync(f.file, backup); fs.mkdirSync(f.file);
  let repaired = false;
  try {
    const first = f.service.close();
    await assert.rejects(first, { code: 'DESKTOP_JOURNAL_WRITE_FAILED' });
    await assert.rejects(first.accepted, { code: 'DESKTOP_JOURNAL_WRITE_FAILED' });
    fs.rmdirSync(f.file); fs.renameSync(backup, f.file); repaired = true;
    await assert.rejects(f.service.start(meta('closing-other', { botId: 'critic' }), async () => assert.fail('failed close reopened admission')), { code: 'DESKTOP_CLOSED' });
    oldExit.resolve(); assert.equal((await active.completion).status, 'superseded');
    await f.service.queue; await f.service.queue;
    assert.equal(pendingStarts, 0); assert.equal(pendingFinished, false);
    assert.equal(f.service.snapshot().lanes[0].pendingStreamId, 'closing-pending');
    const retried = f.service.close(); await retried.accepted; await retried;
    assert.equal((await pending.completion).status, 'canceled'); assert.equal(pendingStarts, 0);
  } finally {
    if (!repaired) { fs.rmdirSync(f.file); fs.renameSync(backup, f.file); }
    oldExit.resolve(); await active.completion;
  }
});

test('close after an uncertain post-rename commit remains sealed and cannot clear its rejected attempt', async t => {
  const f = await fixture(t), entered = deferred(), exit = deferred(); let aborts = 0;
  const active = await f.service.start(meta('post-rename-active'), async turn => {
    turn.signal.addEventListener('abort', () => { aborts++; }); entered.resolve(); await exit.promise;
  });
  await entered.promise;
  const promises = require('node:fs/promises'), originalOpen = promises.open;
  promises.open = async function(file, ...args) {
    const handle = await originalOpen.call(this, file, ...args);
    if (file === f.dir && args[0] === 'r') handle.sync = async () => { throw Object.assign(new Error('owned directory sync failure'), { code: 'EIO' }); };
    return handle;
  };
  let first;
  try {
    first = f.service.close(); await assert.rejects(first, { code: 'DESKTOP_JOURNAL_WRITE_FAILED' });
    await assert.rejects(first.accepted, { code: 'DESKTOP_JOURNAL_WRITE_FAILED' });
  } finally { promises.open = originalOpen; }
  assert.equal(f.disk().records[0].status, 'canceling', 'rename happened before the failing directory sync');
  assert.deepEqual(f.service.snapshot().fault, { code: 'DESKTOP_JOURNAL_WRITE_FAILED' });
  assert.equal(f.service.snapshot().closed, false); assert.equal(aborts, 0);
  assert.strictEqual(f.service.close(), first, 'uncertain commit never becomes retryable');
  await assert.rejects(f.service.start(meta('after-uncertain-close'), async () => assert.fail('fault reopened admission')), { code: 'DESKTOP_JOURNAL_WRITE_FAILED' });
  exit.resolve(); assert.equal((await active.completion).status, 'blocked');
});

test('a bounded dependency drain keeps its lane blocked until actual settlement and explicit host review', async t => {
  const f = await fixture(t, { dependencyDrainTimeoutMs: 15 }), held = deferred();
  const run = await f.service.start(meta('review-drain'), async turn => { turn.trackDependency(held.promise); });
  assert.equal((await run.completion).status, 'blocked');
  await assert.rejects(f.service.start(meta('must-not-run'), async()=>assert.fail('ran')), {code:'DESKTOP_LANE_BLOCKED'});
  await assert.rejects(f.service.reviewInterrupted('writer','review-drain'), {code:'EXECUTOR_DRAIN_PENDING'});
  held.resolve(); await tick();
  await assert.rejects(f.service.reviewInterrupted('writer','other-run'), {code:'DESKTOP_REVIEW_MISMATCH'});
  await f.service.reviewInterrupted('writer','review-drain');
  assert.equal(f.disk().blockedLanes.length,0);
  assert.equal(f.disk().records.find(row=>row.streamId==='review-drain').status,'blocked','historical failure is retained');
  const next = await f.service.start(meta('reviewed-next'), async()=>{});
  assert.equal((await next.completion).status,'succeeded');
});
