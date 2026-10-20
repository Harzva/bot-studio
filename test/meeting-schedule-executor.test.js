'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createMeetingScheduleExecutor } = require('../src/meeting-schedule-executor');
const { openMeetingService } = require('../src/meeting-service');

const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function input(extras = {}) {
  return { meeting: { title: '每周评审', topic: '讨论本周方案', participantBotIds: ['alpha', 'beta'], chairBotId: 'beta' },
    occurrence: { id: 'occ_one', scheduledAt: '2026-11-01T01:00:00.000Z', requestPrefix: 'schedule:owned:one' },
    signal: new AbortController().signal, update: async () => {}, ...extras };
}
function fakeService(extras = {}) {
  const calls = [];
  const service = {
    async create(value) { calls.push(['create', value]); return { meetingId: 'room_one', duplicate: false }; },
    send(value) { calls.push(['send', value]); return { runId: 'discussion_one', duplicate: false }; },
    finish(value) { calls.push(['finish', value]); return { runId: 'finish_one', duplicate: false }; },
    async wait(runId) { calls.push(['wait', runId]); return { runId, status: 'done' }; },
    stop(value) { calls.push(['stop', value]); return { ok: true }; }, ...extras
  };
  return { service, calls };
}

test('executor checkpoints a new room and both runs before advancing, using only the shared meeting contract', async () => {
  const f = fakeService(), order = []; let acquired = 0;
  for (const name of ['create', 'send', 'wait', 'finish']) {
    const fn = f.service[name]; f.service[name] = (...args) => { order.push(name); return fn(...args); };
  }
  const request = input({ update: async value => { order.push(Object.keys(value)[0]); } });
  request.meeting.privateMemory = 'MUST_NOT_FORWARD'; request.occurrence.extra = 'MUST_NOT_FORWARD';
  const run = createMeetingScheduleExecutor({ getMeetingService: async () => { acquired++; return f.service; }, assertOpen() {} });
  assert.deepEqual(await run(request), { status: 'completed' });
  assert.equal(acquired, 1);
  assert.deepEqual(order, ['create', 'meetingId', 'send', 'discussionRunId', 'wait', 'finish', 'finishRunId', 'wait']);
  assert.deepEqual(f.calls[0][1], { title: '每周评审', topic: '讨论本周方案', participantBotIds: ['alpha', 'beta'], chairBotId: 'beta', requestId: 'schedule:owned:one:create' });
  assert.deepEqual(f.calls[1][1], { meetingId: 'room_one', text: '讨论本周方案', requestId: 'schedule:owned:one:discussion' });
  assert.deepEqual(f.calls[3][1], { meetingId: 'room_one', requestId: 'schedule:owned:one:finish' });
});

test('an already-aborted occurrence never acquires the meeting store or creates work', async () => {
  const abort = new AbortController(); abort.abort(); let acquired = 0;
  const run = createMeetingScheduleExecutor({ getMeetingService: () => { acquired++; throw new Error('must not acquire'); } });
  assert.equal((await run(input({ signal: abort.signal }))).status, 'cancelled');
  assert.equal(acquired, 0);
});

test('abort while opening the shared service never creates a room', async () => {
  const opening = deferred(), abort = new AbortController(), f = fakeService();
  const run = createMeetingScheduleExecutor({ getMeetingService: () => opening.promise });
  const result = run(input({ signal: abort.signal })); abort.abort(); opening.resolve(f.service);
  assert.equal((await result).status, 'cancelled'); assert.deepEqual(f.calls, []);
});

test('a failed room checkpoint prevents the first model round and retains the original error', async () => {
  const failure = Object.assign(new Error('owned durable failure'), { code: 'SCHEDULE_STORE_FAILED' });
  const f = fakeService(), run = createMeetingScheduleExecutor({ getMeetingService: () => f.service });
  await assert.rejects(run(input({ update: async () => { throw failure; } })), e => e === failure);
  assert.deepEqual(f.calls.map(c => c[0]), ['create']);
});

test('a failed run checkpoint stops its own run and waits for its actual exit before rejecting', async () => {
  const exited = deferred(), failure = Object.assign(new Error('owned checkpoint failure'), { code: 'SCHEDULE_STORE_FAILED' });
  let stopped = false, settled = false;
  const f = fakeService({
    stop(value) { assert.deepEqual(value, { meetingId: 'room_one', runId: 'discussion_one' }); stopped = true; },
    wait: () => exited.promise
  });
  const run = createMeetingScheduleExecutor({ getMeetingService: () => f.service });
  const promise = run(input({ update: async value => { if (value.discussionRunId) throw failure; } }));
  promise.finally(() => { settled = true; }).catch(() => {});
  await tick(); assert(stopped); assert.equal(settled, false); assert(!f.calls.some(c => c[0] === 'finish'));
  exited.resolve({ status: 'cancelled' }); await assert.rejects(promise, e => e === failure);
});

test('abort during the active discussion immediately stops that run but does not release until it exits', async () => {
  const exited = deferred(), abort = new AbortController(); let stopped = 0, settled = false;
  const f = fakeService({ wait: () => exited.promise, stop: () => { stopped++; } });
  const run = createMeetingScheduleExecutor({ getMeetingService: () => f.service });
  const promise = run(input({ signal: abort.signal })); promise.finally(() => { settled = true; }).catch(() => {});
  await tick(); abort.abort(); await tick(); assert.equal(stopped, 1); assert.equal(settled, false);
  exited.resolve({ status: 'cancelled' }); assert.equal((await promise).status, 'cancelled');
  assert(!f.calls.some(c => c[0] === 'finish'));
});

test('abort during a pending discussion checkpoint also stops immediately and never starts the chair', async () => {
  const checkpoint = deferred(), exited = deferred(), abort = new AbortController(); let stopped = 0;
  const f = fakeService({ wait: () => exited.promise, stop: () => { stopped++; } });
  const run = createMeetingScheduleExecutor({ getMeetingService: () => f.service });
  const promise = run(input({ signal: abort.signal, update: value => value.discussionRunId ? checkpoint.promise : Promise.resolve() }));
  await tick(); abort.abort(); await tick(); assert.equal(stopped, 1);
  exited.resolve({ status: 'cancelled' }); checkpoint.resolve(); assert.equal((await promise).status, 'cancelled');
  assert(!f.calls.some(c => c[0] === 'finish'));
});

test('manual cancellation, interrupted or failed discussions never receive an automatic chair summary', async () => {
  for (const status of ['failed', 'cancelled', 'interrupted', 'unexpected']) {
    const f = fakeService({ wait: async () => ({ status, error: 'DO_NOT_RETURN_PROVIDER_SECRET' }) });
    const result = await createMeetingScheduleExecutor({ getMeetingService: () => f.service })(input());
    assert.equal(result.status, status === 'cancelled' ? 'cancelled' : 'failed');
    assert(!result.error.includes('PROVIDER_SECRET'));
    assert(!f.calls.some(c => c[0] === 'finish'));
  }
});

test('host shutdown between rounds prevents finishing and still drains its owned run without asserting open', async () => {
  let open = true, stopped = 0;
  const f = fakeService({ wait: async () => { open = false; return { status: 'done' }; }, stop: () => { stopped++; } });
  const failure = Object.assign(new Error('owned closing'), { code: 'EXECUTION_CLOSING' });
  const run = createMeetingScheduleExecutor({ getMeetingService: () => f.service, assertOpen() { if (!open) throw failure; } });
  await assert.rejects(run(input()), e => e === failure); assert.equal(stopped, 1);
  assert(!f.calls.some(c => c[0] === 'finish'));
});

test('duplicates cannot resume a prior occurrence or stop a run this invocation did not start', async () => {
  const first = fakeService({ create: async () => ({ meetingId: 'old_room', duplicate: true }) });
  await assert.rejects(createMeetingScheduleExecutor({ getMeetingService: () => first.service })(input()), { code: 'MEETING_SCHEDULE_ALREADY_CLAIMED' });
  assert.deepEqual(first.calls, []);
  const second = fakeService({ send: () => ({ runId: 'other_run', duplicate: true }) });
  await assert.rejects(createMeetingScheduleExecutor({ getMeetingService: () => second.service })(input()), { code: 'MEETING_SCHEDULE_ALREADY_CLAIMED' });
  assert.deepEqual(second.calls.map(c => c[0]), ['create']);
});

test('a failed finish checkpoint stops and drains the chair, retaining the checkpoint error and safe cleanup code', async () => {
  const failure = Object.assign(new Error('owned failed finish checkpoint'), { code: 'SCHEDULE_STORE_FAILED' });
  let stopRun, waits = 0;
  const f = fakeService({
    wait: async () => { waits++; return { status: 'done' }; },
    stop(value) { stopRun = value; throw Object.assign(new Error('DO_NOT_COPY_SECRET'), { code: 'MEETING_RECOVERY_REQUIRED' }); }
  });
  const run = createMeetingScheduleExecutor({ getMeetingService: () => f.service });
  await assert.rejects(run(input({ update: async value => { if (value.finishRunId) throw failure; } })), e => e === failure);
  assert.deepEqual(stopRun, { meetingId: 'room_one', runId: 'finish_one' }); assert.equal(waits, 2);
  assert.deepEqual(failure.cleanupCodes, ['MEETING_RECOVERY_REQUIRED']);
  assert(!JSON.stringify(failure).includes('COPY_SECRET'));
});

async function actualFixture(t, provider = async request => ({ text: request.bot.id + ' result' })) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-meeting-scheduled-executor-'));
  const bots = [{ id: 'alpha', name: 'Alpha', persona: 'alpha persona', model: 'alpha-model', harness: 'dsh' },
    { id: 'beta', name: 'Beta', persona: 'beta persona', model: 'beta-model', harness: 'pi' }];
  const calls = [];
  const service = await openMeetingService({ home: path.join(root, 'meetings'), getBots: () => bots,
    runText: async request => { calls.push(request); return provider(request); } });
  t.after(async () => { await service.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const run = createMeetingScheduleExecutor({ getMeetingService: () => service });
  return { service, run, calls };
}

test('actual shared meeting service archives one complete round and chair result per distinct scheduled occurrence', async t => {
  const f = await actualFixture(t), patches = [];
  for (const slot of ['one', 'two']) {
    const result = await f.run(input({ occurrence: { id: 'occ_' + slot, requestPrefix: 'schedule:actual:' + slot }, update: async patch => { patches.push(patch); } }));
    assert.deepEqual(result, { status: 'completed' });
  }
  assert.deepEqual(f.calls.map(c => c.bot.id), ['alpha', 'beta', 'beta', 'alpha', 'beta', 'beta']);
  const state = f.service.state(); assert.equal(state.meetings.length, 2);
  assert.notEqual(state.meetings[0].id, state.meetings[1].id);
  for (const summary of state.meetings) {
    const room = f.service.view({ meetingId: summary.id });
    assert.equal(room.meeting.status, 'closed'); assert.equal(room.proposal.text, 'beta result');
    assert.deepEqual(room.messages.map(m => m.text), ['讨论本周方案', 'alpha result', 'beta result']);
    assert.deepEqual(room.runs.map(r => r.status), ['done', 'done']);
  }
  assert.equal(patches.length, 6);
});

test('actual meeting cancellation discards a late model reply and never invokes another participant or summary', async t => {
  const late = deferred(), entered = deferred(), abort = new AbortController(), patches = [];
  const f = await actualFixture(t, request => { entered.resolve(request); return late.promise; });
  let settled = false;
  const promise = f.run(input({ signal: abort.signal, update: async patch => { patches.push(patch); } }));
  promise.finally(() => { settled = true; }).catch(() => {});
  const request = await entered.promise; abort.abort(); await tick();
  assert.equal(request.signal.aborted, true); assert.equal(settled, false);
  late.resolve({ text: 'LATE_MUST_NOT_ARCHIVE' });
  assert.equal((await promise).status, 'cancelled'); assert.equal(f.calls.length, 1);
  const view = f.service.view({ meetingId: patches[0].meetingId });
  assert.equal(view.meeting.status, 'open'); assert.equal(view.proposal, null);
  assert.deepEqual(view.messages.map(m => m.text), ['讨论本周方案']);
  assert.deepEqual(view.runs.map(r => r.status), ['cancelled']);
});

test('actual failed discussion preserves its partial record without manufacturing a proposal', async t => {
  const f = await actualFixture(t, request => {
    if (request.bot.id === 'beta') throw Object.assign(new Error('OWNED_PROVIDER_SECRET'), { code: 'OWNED_FAILURE' });
    return { text: 'alpha complete' };
  });
  let meetingId;
  const result = await f.run(input({ update: async patch => { meetingId ||= patch.meetingId; } }));
  assert.equal(result.status, 'failed'); assert.equal(f.calls.length, 2);
  const view = f.service.view({ meetingId });
  assert.equal(view.meeting.status, 'open'); assert.equal(view.proposal, null);
  assert.deepEqual(view.messages.map(m => m.text), ['讨论本周方案', 'alpha complete']);
  assert.equal(view.runs[0].status, 'failed');
  assert(!JSON.stringify(result).includes('PROVIDER_SECRET'));
});
