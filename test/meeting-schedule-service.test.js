'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openMeetingScheduleService, normalizeDocument, FILE_NAME, LIMITS } = require('../src/meeting-schedule-service');
const { writeJson } = require('../src/persistence');
const { LOCK_NAME } = require('../src/node-instance-lock');

const start = Date.parse('2026-10-20T00:00:00.000Z');
const botList = () => [{ id: 'writer', harness: 'dsh' }, { id: 'critic', harness: 'pi' }];
function deferred() { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
function input(extra = {}) { return { title: 'Weekly review', topic: 'Discuss the product plan.', participantBotIds: ['writer', 'critic'],
  chairBotId: 'writer', startsAt: '2026-10-20T00:01:00.000Z', timeZone: 'Asia/Shanghai', repeat: 'once', requestId: 'create:owned', ...extra }; }
async function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-meeting-schedules-')); fs.chmodSync(root, 0o700);
  const home = path.join(root, 'plans'); let time = start, service, calls = [];
  const complete = async ({ update }) => { await update({ meetingId: 'meeting_owned' }); await update({ discussionRunId: 'run_discussion' });
    await update({ finishRunId: 'run_finish' }); return { status: 'completed' }; };
  const settings = { home, getBots: botList, now: () => time, runMeeting: async args => { calls.push(args); return complete(args); }, ...options };
  service = await openMeetingScheduleService(settings);
  t.after(async () => { await service?.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, home, settings, get service() { return service; }, setTime(value) { time = typeof value === 'number' ? value : Date.parse(value); },
    calls, complete, file: path.join(home, FILE_NAME),
    async reopen(extra = {}) { await service.close(); service = await openMeetingScheduleService({ ...settings, ...extra }); return service; } };
}
function occurrence(f) { return f.service.state().schedules[0].occurrences.at(-1); }
async function executeDue(f) { const tick = await f.service.tick(); assert.equal(tick.started.length, 1); return f.service.wait(tick.started[0]); }

// These are semantic persistence/dispatch tests. No application, model provider,
// original user profile, browser, official account or wall-clock wait is used.
test('an unused state/tick/close remains lazy and does not create the home or lock', async t => {
  const f = await fixture(t);
  assert.deepEqual(f.service.state().schedules, []); assert.deepEqual(await f.service.tick(), { started: [], missed: [] });
  await f.service.close(); assert.equal(fs.existsSync(f.home), false); assert.equal(f.calls.length, 0);
});

test('creation is durable, private, idempotent and never dispatches before the future time', async t => {
  const f = await fixture(t), first = await f.service.create(input());
  assert.equal(first.duplicate, false); assert.equal(f.calls.length, 0);
  assert.deepEqual(await f.service.create(input()), { scheduleId: first.scheduleId, duplicate: true });
  await assert.rejects(f.service.create(input({ title: 'Different payload' })), { code: 'MEETING_SCHEDULE_REQUEST_CONFLICT' });
  assert.equal(fs.statSync(f.home).mode & 0o777, 0o700); assert.equal(fs.statSync(f.file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.join(f.home, LOCK_NAME)).mode & 0o777, 0o600);
  assert(!Object.hasOwn(f.service.state().schedules[0], 'createRequestId'));
  f.setTime(start + 59999); assert.deepEqual(await f.service.tick(), { started: [], missed: [] }); assert.equal(f.calls.length, 0);
  f.setTime(start + 60000); assert.equal((await executeDue(f)).status, 'completed');
  assert.equal(f.calls.length, 1); assert.equal(f.service.state().schedules[0].status, 'completed');
  assert.equal(occurrence(f).meetingId, 'meeting_owned'); assert.deepEqual(await f.service.tick(), { started: [], missed: [] });
});

test('simultaneous due ticks reserve one stable occurrence before invoking its callback', async t => {
  const gate = deferred(); let f;
  f = await fixture(t, { runMeeting: async args => {
    f.calls.push(args); const disk = JSON.parse(fs.readFileSync(f.file));
    assert.equal(disk.schedules[0].occurrences[0].status, 'running'); assert.equal(disk.schedules[0].nextAt, null);
    await gate.promise; return f.complete(args);
  } });
  await f.service.create(input()); f.setTime(start + 60000);
  const results = await Promise.all(Array.from({ length: 8 }, () => f.service.tick()));
  assert.equal(new Set(results.map(r => r.started[0])).size, 1); assert.equal(f.calls.length, 1);
  const key = f.calls[0].occurrence.requestPrefix;
  assert.match(key, /^schedule:schedule_[A-Za-z0-9-]+:1792454460000$/);
  gate.resolve(); assert.equal((await f.service.wait(results[0].started[0])).status, 'completed');
});

test('weekly recurrence retains local wall time and gives each occurrence a new room request identity', async t => {
  const f = await fixture(t); await f.service.create(input({ repeat: 'weekly' })); f.setTime(start + 60000);
  await executeDue(f); assert.equal(f.service.state().schedules[0].nextAt, '2026-10-27T00:01:00.000Z');
  f.setTime('2026-10-27T00:01:00.000Z'); await executeDue(f);
  assert.equal(f.calls.length, 2); assert.notEqual(f.calls[0].occurrence.id, f.calls[1].occurrence.id);
  assert.notEqual(f.calls[0].occurrence.requestPrefix, f.calls[1].occurrence.requestPrefix);
  assert.equal(f.service.state().schedules[0].occurrences.length, 2);
});

test('monthly 31 skips missing dates and monthly leap-day remains a real calendar date', async t => {
  const f = await fixture(t); await f.service.create(input({ repeat: 'monthly', startsAt: '2026-10-31T01:00:00.000Z' }));
  f.setTime('2026-10-31T01:00:00.000Z'); await executeDue(f);
  assert.equal(f.service.state().schedules[0].nextAt, '2026-12-31T01:00:00.000Z');
  await f.service.create(input({ requestId: 'leap', startsAt: '2028-01-29T01:00:00.000Z', repeat: 'monthly' }));
  f.setTime('2028-01-29T01:00:00.000Z'); const due = await f.service.tick(); await Promise.all(due.started.map(id => f.service.wait(id)));
  assert.equal(f.service.state().schedules[1].nextAt, '2028-02-29T01:00:00.000Z');
});

test('DST gaps are skipped and overlap schedules do not run twice for one local wall time', async t => {
  const f = await fixture(t); await f.service.create(input({ requestId: 'spring', repeat: 'weekly', timeZone: 'America/New_York', startsAt: '2027-03-07T07:30:00.000Z' }));
  f.setTime('2027-03-07T07:30:00.000Z'); await executeDue(f);
  assert.equal(f.service.state().schedules[0].nextAt, '2027-03-21T06:30:00.000Z');
  await f.service.create(input({ requestId: 'fall', repeat: 'weekly', timeZone: 'America/New_York', startsAt: '2027-10-31T05:30:00.000Z' }));
  f.setTime('2027-10-31T05:30:00.000Z'); let tick = await f.service.tick(); await Promise.all(tick.started.map(id => f.service.wait(id)));
  assert.equal(f.service.state().schedules[1].nextAt, '2027-11-07T05:30:00.000Z');
  f.setTime('2027-11-07T05:30:00.000Z'); tick = await f.service.tick(); await Promise.all(tick.started.map(id => f.service.wait(id)));
  assert.equal(f.service.state().schedules[1].nextAt, '2027-11-14T06:30:00.000Z');
});

test('late live wake records one missed marker and advances instead of replaying a backlog', async t => {
  const f = await fixture(t); await f.service.create(input({ repeat: 'weekly' }));
  f.setTime('2027-03-01T00:00:00.000Z'); const result = await f.service.tick();
  assert.equal(result.started.length, 0); assert.equal(result.missed.length, 1); assert.equal(f.calls.length, 0);
  assert.equal(occurrence(f).status, 'missed'); assert.equal(f.service.state().schedules[0].nextAt, '2027-03-02T00:01:00.000Z');
  assert.equal(f.service.state().schedules[0].occurrences.length, 1);
});

test('clock changes during the lock await are checked again before claiming or dispatching', async t => {
  const f = await fixture(t); await f.service.create(input()); f.setTime(start + 60000);
  const pending = f.service.tick();
  f.setTime(start + 120001);
  const result = await pending;
  assert.equal(result.started.length, 0); assert.equal(result.missed.length, 1);
  assert.equal(f.calls.length, 0); assert.equal(occurrence(f).status, 'missed');
});

test('API Bot empty agent metadata matches immediate meetings but a real CLI binding remains unsupported', async t => {
  let bots = botList().map(bot => ({ ...bot, agent: {} }));
  const f = await fixture(t, { getBots: () => bots });
  await f.service.create(input()); f.setTime(start + 60000);
  assert.equal((await executeDue(f)).status, 'completed');
  bots = bots.map(bot => ({ ...bot, agent: { id: 'cli-owned' } }));
  await assert.rejects(f.service.create(input({ startsAt: '2026-10-21T00:01:00.000Z', requestId: 'cli-rejected' })),
    { code: 'MEETING_SCHEDULE_EXECUTOR_UNSUPPORTED' });
});

test('startup never fires overdue plans, even within the live grace interval', async t => {
  const f = await fixture(t); await f.service.create(input()); f.setTime(start + 60001); await f.reopen();
  assert.equal(f.calls.length, 0); assert.equal(occurrence(f).status, 'missed'); assert.equal(f.service.state().schedules[0].status, 'completed');
  assert.deepEqual(await f.service.tick(), { started: [], missed: [] });
});

test('restart converts a previously claimed running occurrence to interrupted without resuming its callback', async t => {
  const f = await fixture(t); await f.service.create(input({ repeat: 'weekly' })); f.setTime(start + 60000); await executeDue(f); await f.service.close();
  const doc = JSON.parse(fs.readFileSync(f.file)); const o = doc.schedules[0].occurrences[0];
  o.status = 'running'; o.endedAt = 0; writeJson(f.file, doc);
  const previous = f.calls.length; await f.reopen(); assert.equal(f.calls.length, previous); assert.equal(occurrence(f).status, 'interrupted');
  assert.equal(f.service.state().schedules[0].nextAt, '2026-10-27T00:01:00.000Z');
});

test('cancelling a plan is persistent, idempotent and does not interrupt its already-running independent meeting', async t => {
  const gate = deferred(); let f;
  f = await fixture(t, { runMeeting: async args => { f.calls.push(args); await gate.promise; assert.equal(args.signal.aborted, false); return f.complete(args); } });
  const created = await f.service.create(input({ repeat: 'weekly' })); f.setTime(start + 60000); const tick = await f.service.tick();
  assert.equal((await f.service.cancel({ scheduleId: created.scheduleId })).duplicate, false);
  assert.equal((await f.service.cancel({ scheduleId: created.scheduleId })).duplicate, true);
  gate.resolve(); assert.equal((await f.service.wait(tick.started[0])).status, 'completed');
  assert.equal(f.service.state().schedules[0].status, 'cancelled'); await f.reopen(); f.setTime('2027-01-01T00:00:00.000Z');
  assert.deepEqual(await f.service.tick(), { started: [], missed: [] }); assert.equal(f.calls.length, 1);
});

test('one automatic meeting holds the global lane until actual callback exit', async t => {
  const gate = deferred(); let f;
  f = await fixture(t, { runMeeting: async args => { f.calls.push(args); if (f.calls.length === 1) await gate.promise; return f.complete(args); } });
  await f.service.create(input()); await f.service.create(input({ requestId: 'second' })); f.setTime(start + 60000);
  const first = await f.service.tick(); assert.equal(first.started.length, 1); assert.equal(f.calls.length, 1);
  assert.deepEqual(await f.service.tick(), { started: [], missed: [] });
  gate.resolve(); await f.service.wait(first.started[0]); const second = await f.service.tick();
  assert.equal(second.started.length, 1); await f.service.wait(second.started[0]); assert.equal(f.calls.length, 2);
});

test('callback failure preserves checkpoint IDs, sanitizes diagnostics and never retries', async t => {
  const f = await fixture(t, { runMeeting: async ({ update }) => { await update({ meetingId: 'owned_room' }); throw Object.assign(new Error('SECRET_PROVIDER_TOKEN'), { code: 'OWNED_FAILURE' }); } });
  await f.service.create(input()); f.setTime(start + 60000); const done = await executeDue(f);
  assert.equal(done.status, 'failed'); assert.equal(done.meetingId, 'owned_room'); assert.match(done.error, /OWNED_FAILURE/);
  assert(!fs.readFileSync(f.file, 'utf8').includes('SECRET_PROVIDER_TOKEN')); assert.deepEqual(await f.service.tick(), { started: [], missed: [] });
});

test('invalid callbacks cannot claim completed without the durable room and run checkpoints', async t => {
  const f = await fixture(t, { runMeeting: async () => ({ status: 'completed' }) }); await f.service.create(input()); f.setTime(start + 60000);
  assert.equal((await executeDue(f)).status, 'failed'); assert.equal(occurrence(f).meetingId, null);
});

test('writer lock rejects a second live owner and closes permit reopening', async t => {
  const f = await fixture(t); await f.service.create(input()); await assert.rejects(openMeetingScheduleService(f.settings), { code: 'MEETING_SCHEDULE_LOCKED' });
  await f.reopen(); assert.equal(f.service.state().schedules.length, 1);
});

test('foreign bytes seal the writer and abort its actual running signal without overwriting the file', async t => {
  const gate = deferred(); let signal; const f = await fixture(t, { runMeeting: async args => { signal = args.signal; await gate.promise; return { status: 'failed' }; } });
  await f.service.create(input()); f.setTime(start + 60000); const tick = await f.service.tick();
  const changed = fs.readFileSync(f.file, 'utf8') + '\n'; fs.writeFileSync(f.file, changed);
  assert.throws(() => f.service.state(), { code: 'MEETING_SCHEDULE_RECOVERY_REQUIRED' }); assert.equal(signal.aborted, true);
  gate.resolve(); await assert.rejects(f.service.wait(tick.started[0]), { code: 'MEETING_SCHEDULE_RECOVERY_REQUIRED' });
  assert.equal(fs.readFileSync(f.file, 'utf8'), changed);
});

test('write failure before claim starts no callback; failed checkpoint aborts and seals without retry', async t => {
  let failWrite = false; const f = await fixture(t, { write: (file, value) => { if (failWrite) throw new Error('owned write failure'); writeJson(file, value); } });
  await f.service.create(input()); failWrite = true; f.setTime(start + 60000);
  await assert.rejects(f.service.tick(), { code: 'MEETING_SCHEDULE_RECOVERY_REQUIRED' }); assert.equal(f.calls.length, 0);
});

test('a checkpoint write failure aborts the callback and remains uncertain until inspected', async t => {
  let failWrite = false, actualSignal;
  const f = await fixture(t, { write: (file, value) => { if (failWrite) throw new Error('owned write failure'); writeJson(file, value); },
    runMeeting: async ({ update, signal }) => { actualSignal = signal; failWrite = true; await update({ meetingId: 'owned_room' }); return { status: 'completed' }; } });
  await f.service.create(input()); f.setTime(start + 60000); const tick = await f.service.tick();
  await assert.rejects(f.service.wait(tick.started[0]), { code: 'MEETING_SCHEDULE_RECOVERY_REQUIRED' });
  assert.equal(actualSignal.aborted, true); assert.throws(() => f.service.state(), { code: 'MEETING_SCHEDULE_RECOVERY_REQUIRED' });
});

test('close marks interrupted, aborts and holds the writer until the real callback exits', async t => {
  const gate = deferred(); let aborted = false;
  const f = await fixture(t, { closeMs: 25, runMeeting: async ({ signal }) => { signal.addEventListener('abort', () => { aborted = true; }); await gate.promise; return { status: 'failed' }; } });
  await f.service.create(input()); f.setTime(start + 60000); const tick = await f.service.tick();
  await assert.rejects(f.service.close(), { code: 'MEETING_SCHEDULE_CLOSE_PENDING' }); assert.equal(aborted, true);
  await assert.rejects(openMeetingScheduleService(f.settings), { code: 'MEETING_SCHEDULE_LOCKED' });
  gate.resolve(); assert.equal((await f.service.wait(tick.started[0])).status, 'interrupted'); await f.service.close();
  assert.equal(fs.existsSync(path.join(f.home, LOCK_NAME)), false); await f.reopen(); assert.equal(occurrence(f).status, 'interrupted');
});

test('malformed, unsafe and missing-primary records never recover a backup or create an empty replacement', async t => {
  const f = await fixture(t); await f.service.create(input()); await f.service.close();
  const before = fs.readFileSync(f.file); fs.writeFileSync(f.file + '.bak', before, { mode: 0o600 }); fs.writeFileSync(f.file, '{ broken');
  await assert.rejects(f.reopen(), { code: 'MEETING_SCHEDULE_RECOVERY_REQUIRED' }); assert.equal(fs.readFileSync(f.file, 'utf8'), '{ broken');
  fs.writeFileSync(f.file, before); fs.chmodSync(f.file, 0o644);
  await assert.rejects(f.reopen(), { code: 'MEETING_SCHEDULE_RECOVERY_REQUIRED' });
  fs.chmodSync(f.file, 0o600); fs.unlinkSync(f.file);
  await assert.rejects(f.reopen(), { code: 'MEETING_SCHEDULE_RECOVERY_REQUIRED' }); assert.equal(fs.existsSync(f.file), false);
});

test('invalid first time, zone, participants and non-data inputs reject without creating storage', async t => {
  const f = await fixture(t);
  for (const patch of [{ startsAt: '2026-10-20T00:00:00.000Z' }, { startsAt: '2026-10-20T00:01:01.000Z' }, { timeZone: 'Invalid/Zone' },
    { repeat: 'daily' }, { participantBotIds: ['writer', 'writer'] }, { participantBotIds: ['writer', 'absent'] }, { chairBotId: 'absent' }]) {
    await assert.rejects(f.service.create(input(patch)));
  }
  await assert.rejects(f.service.create({ ...input(), unknown: 'data' }));
  const bad = input(); Object.defineProperty(bad, 'title', { get() { throw new Error('must not execute'); } }); await assert.rejects(f.service.create(bad));
  assert.equal(fs.existsSync(f.home), false);
});

test('storage normalization rejects duplicate slots and global request identity changes', async t => {
  const f = await fixture(t); await f.service.create(input()); f.setTime(start + 60000); await executeDue(f);
  const doc = JSON.parse(fs.readFileSync(f.file)); doc.schedules[0].occurrences.push(doc.schedules[0].occurrences[0]);
  assert.throws(() => normalizeDocument(doc), { code: 'MEETING_SCHEDULE_INVALID_INPUT' });
  const other = JSON.parse(fs.readFileSync(f.file)); other.schedules[0].title = 'forged';
  assert.throws(() => normalizeDocument(other), { code: 'MEETING_SCHEDULE_INVALID_INPUT' });
});
