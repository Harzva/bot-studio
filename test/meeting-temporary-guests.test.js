'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openMeetingService, FILE_NAME } = require('../src/meeting-service');

const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
  let resolve;
  const promise = new Promise(yes => { resolve = yes; });
  return { promise, resolve };
}
async function fixture(t, runText = async ({ bot }) => ({ text: bot.id + '_ANSWER' })) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'meeting-guests-'));
  const home = path.join(root, 'private');
  const bots = [
    { id: 'alpha', name: 'Alice', model: 'a', harness: 'dsh' },
    { id: 'beta', name: 'Bob', model: 'b', harness: 'pi' },
    { id: 'guest', name: 'Guest Original', model: 'g', harness: 'legacy' },
    { id: 'fourth', name: 'Fourth', model: 'd', harness: 'dsh' },
    { id: 'fifth', name: 'Fifth', model: 'e', harness: 'dsh' },
    { id: 'sixth', name: 'Sixth', model: 'f', harness: 'dsh' },
    { id: 'seventh', name: 'Seventh', model: 'h', harness: 'dsh' },
    { id: 'eighth', name: 'Eighth', model: 'i', harness: 'dsh' },
    { id: 'ninth', name: 'Ninth', model: 'j', harness: 'dsh' }
  ];
  const calls = [];
  const options = { home, getBots: () => bots, runText: input => { calls.push(input); return runText(input); } };
  let service = await openMeetingService(options);
  t.after(async () => { await service.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { home, bots, calls, get service() { return service; },
    async reopen() { await service.close(); service = await openMeetingService(options); } };
}
async function create(f, participants = ['alpha', 'beta']) {
  return (await f.service.create({ title: 'Guest meeting', topic: 'Topic', participantBotIds: participants,
    chairBotId: 'alpha', requestId: 'create_' + participants.join('_') })).meetingId;
}
function join(f, meetingId, sessionId, botId = 'guest') {
  return f.service.joinTemporary({ meetingId, sessionId, botId });
}
function send(f, meetingId, requestId, text = requestId) {
  return f.service.send({ meetingId, requestId, text });
}
function transcript(call) { return JSON.parse(call.messages.at(-1).content).transcript; }

test('temporary guest runs retain names and roster, but invitation never restores after reopening', async t => {
  const f = await fixture(t);
  const meetingId = await create(f);
  assert.deepEqual(join(f, meetingId, 'page_1'), { ok: true, meetingId, botId: 'guest', duplicate: false, temporary: true });
  const during = f.service.view({ meetingId }).meeting;
  assert.deepEqual(during.participantBotIds, ['alpha', 'beta', 'guest']);
  assert.deepEqual(during.permanentBotIds, ['alpha', 'beta']);
  assert.deepEqual(during.temporaryBotIds, ['guest']);
  assert.equal(during.participants[2].name, 'Guest Original');
  const runId = send(f, meetingId, 'guest_round').runId;
  assert.equal((await f.service.wait(runId)).status, 'done');
  const saved = JSON.parse(fs.readFileSync(path.join(f.home, FILE_NAME), 'utf8'));
  assert.deepEqual(saved.meetings[0].participantBotIds, ['alpha', 'beta']);
  assert.deepEqual(saved.meetings[0].runs[0].participantBotIds, ['alpha', 'beta', 'guest']);
  f.bots[2].name = 'Guest Renamed';
  assert.equal(f.service.view({ meetingId }).messages.at(-1).speakerName, 'Guest Original');
  assert.match(f.service.export({ meetingId }).markdown, /Guest Original/);
  await f.reopen();
  const after = f.service.view({ meetingId });
  assert.deepEqual(after.meeting.participantBotIds, ['alpha', 'beta']);
  assert.deepEqual(after.meeting.temporaryBotIds, []);
  assert.equal(after.messages.at(-1).speakerName, 'Guest Original');
  assert.deepEqual(after.runs[0].participantBotIds, ['alpha', 'beta', 'guest']);
  assert.equal(f.calls.length, 3);
  assert.deepEqual(f.service.leaveTemporary('page_1'), { ok: true, removed: [] });
  assert.equal((await f.service.wait(send(f, meetingId, 'permanent_round').runId)).status, 'done');
  assert.deepEqual(f.calls.slice(3).map(call => call.bot.id), ['alpha', 'beta']);
});

test('every speaker receives only history since the latest present guest invitation', async t => {
  const f = await fixture(t);
  const meetingId = await create(f);
  await f.service.wait(send(f, meetingId, 'before', 'PRIVATE_BEFORE_JOIN').runId);
  join(f, meetingId, 'page_1');
  const firstStart = f.calls.length;
  await f.service.wait(send(f, meetingId, 'after_first', 'VISIBLE_FIRST').runId);
  for (const call of f.calls.slice(firstStart)) {
    const texts = transcript(call).map(message => message.text);
    assert.equal(texts.includes('PRIVATE_BEFORE_JOIN'), false);
    assert.equal(texts[0], 'VISIBLE_FIRST');
  }
  assert.deepEqual(join(f, meetingId, 'page_2'), { ok: true, meetingId, botId: 'guest', duplicate: true, temporary: true });
  const secondStart = f.calls.length;
  await f.service.wait(send(f, meetingId, 'after_second', 'VISIBLE_SECOND').runId);
  for (const call of f.calls.slice(secondStart)) {
    const texts = transcript(call).map(message => message.text);
    assert.deepEqual(texts[0], 'VISIBLE_SECOND');
    assert.equal(texts.includes('VISIBLE_FIRST'), false);
    assert.equal(texts.includes('PRIVATE_BEFORE_JOIN'), false);
  }
  assert.deepEqual(f.service.leaveTemporary('page_1'), { ok: true, removed: [] });
  assert.deepEqual(f.service.view({ meetingId }).meeting.temporaryBotIds, ['guest']);
  assert.deepEqual(f.service.leaveTemporary('page_2'), { ok: true, removed: [{ meetingId, botId: 'guest' }] });
  assert.deepEqual(f.service.view({ meetingId }).meeting.participantBotIds, ['alpha', 'beta']);
});

test('duplicate and permanent invitations preserve membership; limits and unsupported guests reject cleanly', async t => {
  const f = await fixture(t);
  const meetingId = await create(f, ['alpha', 'beta', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth']);
  assert.deepEqual(join(f, meetingId, 'page_1', 'alpha'),
    { ok: true, meetingId, botId: 'alpha', duplicate: true, temporary: false });
  assert.deepEqual(join(f, meetingId, 'page_1', 'guest').duplicate, false);
  assert.deepEqual(join(f, meetingId, 'page_1', 'guest').duplicate, true);
  assert.throws(() => join(f, meetingId, 'page_1', 'ninth'), { code: 'MEETING_LIMIT' });
  assert.deepEqual(f.service.view({ meetingId }).meeting.permanentBotIds,
    ['alpha', 'beta', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth']);
  assert.deepEqual(f.service.leaveTemporary('page_1'), { ok: true, removed: [{ meetingId, botId: 'guest' }] });
  f.bots[2].nodeHostId = 'remote';
  assert.throws(() => join(f, meetingId, 'page_2'), { code: 'MEETING_EXECUTOR_UNSUPPORTED' });
});

test('leaving an active guest aborts and terminalizes the run; late output cannot enter history', async t => {
  const pending = deferred();
  const f = await fixture(t, () => pending.promise);
  t.after(() => pending.resolve({ text: 'LATE_OUTPUT' }));
  const meetingId = await create(f);
  join(f, meetingId, 'page_1');
  const runId = send(f, meetingId, 'active').runId;
  await tick();
  assert.equal(f.calls.length, 1);
  assert.throws(() => join(f, meetingId, 'page_2', 'fourth'), { code: 'MEETING_BUSY' });
  assert.deepEqual(f.service.leaveTemporary('page_1'), { ok: true, removed: [{ meetingId, botId: 'guest' }] });
  assert.equal(f.calls[0].signal.aborted, true);
  assert.equal(f.service.view({ meetingId }).runs[0].status, 'cancelled');
  assert.throws(() => send(f, meetingId, 'too_soon'), { code: 'MEETING_BUSY' });
  pending.resolve({ text: 'LATE_OUTPUT' });
  assert.equal((await f.service.wait(runId)).status, 'cancelled');
  assert.deepEqual(f.service.view({ meetingId }).messages.map(message => message.text), ['active']);
  assert.equal(f.calls.length, 1);
  await f.reopen();
  assert.equal(f.service.view({ meetingId }).runs[0].status, 'cancelled');
  assert.deepEqual(f.service.view({ meetingId }).meeting.temporaryBotIds, []);
});

test('older records without run roster snapshots reopen with historical permanent speakers', async t => {
  const f = await fixture(t);
  const meetingId = await create(f);
  await f.service.wait(send(f, meetingId, 'legacy').runId);
  await f.service.close();
  const file = path.join(f.home, FILE_NAME), document = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete document.meetings[0].runs[0].participantBotIds;
  delete document.meetings[0].runs[0].participants;
  fs.writeFileSync(file, JSON.stringify(document), { mode: 0o600 });
  await f.reopen();
  const view = f.service.view({ meetingId });
  assert.deepEqual(view.runs[0].participantBotIds, undefined);
  assert.deepEqual(view.messages.map(message => message.speakerName), ['用户', 'Alice', 'Bob']);
  assert.equal(f.calls.length, 2);
});
