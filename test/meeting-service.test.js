'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openMeetingService, FILE_NAME, SCHEMA, LIMITS, normalizeDocument } = require('../src/meeting-service');
const { createOrgWorkspaceExecutor } = require('../src/org-workspace-executor');
const copy = value => JSON.parse(JSON.stringify(value));
const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function bots() {
  return [{ id: 'alpha', name: 'Alpha', title: '研究员', description: '公开研究职责', persona: 'ALPHA_PRIVATE_PERSONA',
    model: 'alpha-model', providerId: 'alpha-provider', harness: 'dsh', temperature: 0.2 },
  { id: 'beta', name: 'Beta', title: '审阅员', description: '公开审阅职责', persona: 'BETA_PRIVATE_PERSONA',
    model: 'beta-model', providerId: 'beta-provider', harness: 'pi', temperature: 0.7 },
  { id: 'other', name: 'Other', persona: 'OTHER_PRIVATE_PERSONA', model: 'other-model', harness: 'legacy' }];
}
async function fixture(t, runText = async input => ({ text: input.bot.id + '_ANSWER' }), extras = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-meetings-')), home = path.join(root, 'meetings');
  const host = { bots: bots(), calls: [], notifications: 0 };
  const options = { home, getBots: () => host.bots,
    runText: async input => { host.calls.push(input); return runText(input); }, onChanged: () => host.notifications++, ...extras };
  let service = await openMeetingService(options);
  const result = { root, home, host, options, get service() { return service; },
    async reopen() { await service.close(); service = await openMeetingService(options); return service; } };
  t.after(async () => { await service.close(); fs.rmSync(root, { force: true, recursive: true }); });
  return result;
}
function make(service, requestId = 'create_one', title = '产品会议', participantBotIds = ['alpha', 'beta']) {
  return service.create({ title, topic: '讨论产品方向', participantBotIds, chairBotId: participantBotIds[0], requestId });
}
function send(service, meetingId, requestId = 'round_one', text = 'QUESTION') { return service.send({ meetingId, requestId, text }); }
const content = input => input.messages.map(message => message.content).join('\n');
const transcript = input => JSON.parse(input.messages.at(-1).content).transcript;

test('personal groups are explicitly typed, persist separately from legacy meetings and create without model calls', async t => {
  const f = await fixture(t);
  const meeting = await make(f.service);
  const request = { kind: 'group-chat', participantBotIds: ['beta', 'alpha'], requestId: 'group_create' };
  const [group, retry] = await Promise.all([f.service.create(request), f.service.create(request)]);
  assert.deepEqual(retry, { meetingId: group.meetingId, duplicate: true });
  await assert.rejects(f.service.create({ ...request, title: 'Different' }), { code: 'MEETING_REQUEST_CONFLICT' });
  await assert.rejects(make(f.service, request.requestId), { code: 'MEETING_REQUEST_CONFLICT' });
  const persisted = saved(f);
  assert.equal(Object.hasOwn(persisted.meetings[0], 'kind'), false);
  assert.equal(persisted.meetings[1].kind, 'group-chat');
  assert.deepEqual(persisted.meetings[1].messages, []);
  const expectedTitle = [f.host.bots[1].name, f.host.bots[0].name].join('、');
  f.host.bots[1].name = 'Renamed';
  await f.reopen();
  const state = f.service.state();
  assert.deepEqual(state.meetings.map(room => room.id), [meeting.meetingId]);
  assert.deepEqual(state.groupChats.map(room => room.id), [group.meetingId]);
  assert.deepEqual(f.service.view({ meetingId: group.meetingId }).meeting, state.groupChats[0]);
  assert.equal(state.groupChats[0].title, expectedTitle);
  assert.deepEqual(state.groupChats[0].participantBotIds, ['beta', 'alpha']);
  assert.deepEqual(await f.service.create(request), retry);
  assert.equal(f.host.calls.length, 0);
});

test('personal group turns retain only group history, can stop and continue, and never auto-finish', async t => {
  const pending = deferred();
  const f = await fixture(t, input => {
    assert.equal(input.scope.orgSpaceId, null);
    assert.deepEqual(input.bot.messages, []);
    assert.doesNotMatch(content(input), /UNRELATED_PRIVATE_HISTORY/);
    assert.match(input.messages[0].content, /个人群聊.*禁止调用工具/);
    assert(input.messages[0].content.includes(require('../src/group-chat-turn').GROUP_CHAT_STYLE));
    if (transcript(input).at(-1).text === 'WAIT') return pending.promise;
    return { text: 'reply from ' + input.bot.id };
  });
  f.host.bots[0].messages = [{ content: 'UNRELATED_PRIVATE_HISTORY' }];
  const group = await f.service.create({ kind: 'group-chat', participantBotIds: ['alpha', 'beta'],
    title: '讨论组', requestId: 'group_create' });
  const meetingId = group.meetingId;
  const waitingRun = send(f.service, meetingId, 'first', 'WAIT');
  await tick();
  f.service.stop({ meetingId, runId: waitingRun.runId });
  pending.resolve({ text: 'LATE' });
  assert.equal((await f.service.wait(waitingRun.runId)).status, 'cancelled');
  assert.equal(f.host.calls.length, 1);
  for (let turn = 0; turn < 4; turn++) {
    const run = send(f.service, meetingId, 'turn_' + turn, 'message ' + turn);
    assert.equal((await f.service.wait(run.runId)).status, 'done');
    assert.equal(send(f.service, meetingId, 'turn_' + turn, 'message ' + turn).duplicate, true);
  }
  assert.deepEqual(f.host.calls.slice(1).map(call => call.bot.id), Array(4).fill(['alpha', 'beta']).flat());
  assert.equal(transcript(f.host.calls.at(-1)).length, 12);
  assert.throws(() => f.service.finish({ meetingId, requestId: 'finish_group' }), { code: 'GROUP_FINISH_UNSUPPORTED' });
  assert.throws(() => f.service.finish({ meetingId, requestId: 'finish_manually', proposalText: 'manual' }), { code: 'GROUP_FINISH_UNSUPPORTED' });
  assert.throws(() => f.service.joinTemporary({ meetingId, botId: 'other', sessionId: 'guest' }), { code: 'GROUP_FIXED_MEMBERS' });
  await f.reopen();
  const view = f.service.view({ meetingId });
  assert.equal(view.meeting.kind, 'group-chat');
  assert.equal(view.meeting.title, '讨论组');
  assert.equal(view.meeting.status, 'open');
  assert.equal(view.proposal, null);
  assert.equal(view.messages.length, 13);
  assert(!view.messages.some(message => message.text === 'LATE'));
});

test('sidebar drag is scoped, concurrent duplicates are idempotent and independently created chats stay separate', async t => {
  let visible = ['alpha', 'beta', 'other'];
  const f = await fixture(t, undefined, { getSidebarDropBotIds: () => visible });
  const create = { sourceBotId: 'beta', targetBotId: 'alpha', requestId: 'drag-one' };
  const [one, retry] = await Promise.all([f.service.groupDrop(create), f.service.groupDrop(create)]);
  assert.equal(one.meetingId, retry.meetingId);
  assert.equal(retry.duplicate, true);
  const independent = await f.service.groupDrop({ ...create, requestId: 'drag-two' });
  assert.notEqual(one.meetingId, independent.meetingId);
  await assert.rejects(f.service.groupDrop({ ...create, targetBotId: 'beta' }), { code: 'MEETING_INVALID_MEMBERS' });
  await assert.rejects(f.service.groupDrop({ ...create, targetBotId: 'other' }), { code: 'MEETING_REQUEST_CONFLICT' });
  const add = { sourceBotId: 'other', meetingId: one.meetingId, requestId: 'drag-add' };
  visible = ['other'];
  await assert.rejects(f.service.groupDrop(add), { code: 'GROUP_DROP_SCOPE' });
  visible = ['alpha', 'beta', 'other'];
  const [added, duplicate] = await Promise.all([f.service.groupDrop(add), f.service.groupDrop(add)]);
  assert.equal(added.duplicate, false);
  assert.equal(added.title, 'Alpha、Beta');
  assert.equal(added.memberName, 'Other');
  assert.equal(duplicate.duplicate, true);
  assert.deepEqual(f.service.view({ meetingId: one.meetingId }).meeting.participantBotIds, ['alpha', 'beta', 'other']);
  const stable = saved(f);
  await f.reopen();
  assert.equal((await f.service.groupDrop(add)).duplicate, true);
  assert.equal((await f.service.groupDrop({ ...add, requestId: 'fresh-drag-same-member' })).duplicate, true);
  await assert.rejects(f.service.groupDrop({ ...add, meetingId: independent.meetingId }), { code: 'MEETING_REQUEST_CONFLICT' });
  assert.deepEqual(saved(f), stable);
  assert.equal(f.host.calls.length, 0);
});

test('adding a Bot to an R13 group preserves old rounds and public identities, with joining-speaker-only history floor', async t => {
  const wait = deferred();
  const f = await fixture(t, async input => {
    if (transcript(input).at(-1).text === 'hold') await wait.promise;
    return { text: 'message from ' + input.bot.id };
  }, { getSidebarDropBotIds: () => ['alpha', 'beta', 'other'] });
  for (const bot of f.host.bots) {
    bot.avatar = 'avatar-' + bot.id;
    bot.messages = [{ text: 'UNRELATED_PRIVATE_CHAT_' + bot.id }];
    bot.files = [{ name: 'UNRELATED_PRIVATE_FILE_' + bot.id }];
  }
  const before = structuredClone(f.host.bots);
  const { meetingId } = await f.service.create({ kind: 'group-chat', title: 'A title',
    participantBotIds: ['alpha', 'beta'], requestId: 'old-create' });
  const old = send(f.service, meetingId, 'old-round', 'PRE_JOIN_GROUP_CANARY');
  await f.service.wait(old.runId);
  const active = send(f.service, meetingId, 'waiting-round', 'hold');
  await tick();
  const add = { meetingId, sourceBotId: 'other', requestId: 'join-now' };
  await assert.rejects(f.service.groupDrop(add), { code: 'MEETING_BUSY' });
  wait.resolve();
  await f.service.wait(active.runId);
  const original = f.service.view({ meetingId });
  await f.reopen();
  await f.service.groupDrop(add);
  await f.reopen();
  const ready = f.service.view({ meetingId });
  assert.deepEqual(ready.messages, original.messages);
  assert.deepEqual(ready.runs, original.runs);
  assert.deepEqual(ready.meeting.participants.slice(0, 2), original.meeting.participants);
  assert.equal(ready.meeting.title, 'A title');
  assert.equal(ready.meeting.participants[2].avatar, 'avatar-other');
  assert.equal(ready.meeting.chairBotId, original.meeting.chairBotId);
  const next = send(f.service, meetingId, 'new-round', 'resume');
  await f.service.wait(next.runId);
  const last = f.host.calls.slice(-3);
  assert.deepEqual(last.map(call => call.bot.id), ['alpha', 'beta', 'other']);
  assert.match(content(last[0]), /PRE_JOIN_GROUP_CANARY/);
  assert.match(content(last[1]), /PRE_JOIN_GROUP_CANARY/);
  assert.doesNotMatch(content(last[2]), /PRE_JOIN_GROUP_CANARY/);
  assert.equal(transcript(last[2])[0].text, 'resume');
  for (const call of last) {
    assert.doesNotMatch(content(call), /UNRELATED_PRIVATE_/);
    assert.deepEqual(call.bot.messages, []);
    assert.deepEqual(call.bot.files, []);
  }
  const document = saved(f);
  for (const edit of [
    join => { join.messageIndex += 1; },
    join => { join.botId = 'alpha'; },
    join => { join.requestId = 'old-round'; }
  ]) {
    const forged = copy(document);
    edit(forged.meetings[0].groupJoins[0]);
    assert.throws(() => normalizeDocument(forged), { code: 'MEETING_INVALID_INPUT' });
  }
  assert.deepEqual(f.host.bots, before);
  await f.reopen();
  assert.equal(f.service.view({ meetingId }).messages.length, original.messages.length + 4);
});

test('drag revalidates personal scope after acquiring its write lock', async t => {
  let personal = true;
  const f = await fixture(t, undefined, { getSidebarDropBotIds: () => personal ? ['alpha', 'beta'] : [] });
  const request = { sourceBotId: 'beta', targetBotId: 'alpha', requestId: 'revoked-mid-gesture' };
  const opening = f.service.groupDrop(request);
  personal = false;
  await assert.rejects(opening, { code: 'GROUP_DROP_SCOPE' });
  assert.deepEqual(f.service.state().groupChats, []);
  assert.equal(fs.existsSync(path.join(f.home, FILE_NAME)), false);
});

test('group drops reject out-of-view, ordinary meeting, unsupported and overflowing memberships without mutation', async t => {
  let visible = ['alpha', 'beta', 'other'];
  const f = await fixture(t, undefined, { getSidebarDropBotIds: () => visible });
  const ordinary = await make(f.service);
  const { meetingId } = await f.service.groupDrop({ sourceBotId: 'beta', targetBotId: 'alpha', requestId: 'build-group' });
  const before = saved(f);
  const add = { sourceBotId: 'other', meetingId, requestId: 'same-input' };
  await assert.rejects(f.service.groupDrop({ ...add, meetingId: ordinary.meetingId }), { code: 'GROUP_DROP_NOT_GROUP' });
  await assert.rejects(f.service.groupDrop({ ...add, targetBotId: 'beta' }), { code: 'MEETING_INVALID_INPUT' });
  visible = ['alpha', 'beta'];
  await assert.rejects(f.service.groupDrop(add), { code: 'GROUP_DROP_SCOPE' });
  visible.push('other');
  f.host.bots[2].executionLocation = 'remote';
  await assert.rejects(f.service.groupDrop(add), { code: 'MEETING_EXECUTOR_UNSUPPORTED' });
  assert.deepEqual(saved(f), before);
  for (let i = 0; i < LIMITS.groupParticipants - 1; i++) {
    const id = 'extra_' + i;
    f.host.bots.push({ id, name: id, harness: 'dsh' });
    visible.push(id);
    const op = f.service.groupDrop({ sourceBotId: id, meetingId, requestId: 'append_' + i });
    if (i < LIMITS.groupParticipants - 2) await op;
    else await assert.rejects(op, { code: 'MEETING_INVALID_MEMBERS' });
  }
  await f.reopen();
  assert.equal(f.service.view({ meetingId }).meeting.participants.length, LIMITS.groupParticipants);
  assert.equal(f.host.calls.length, 0);
});

test('group gesture receipts reconcile an interrupted publish without replaying a write', async t => {
  let visible = ['alpha', 'beta', 'other'];
  const f = await fixture(t, undefined, { getSidebarDropBotIds: () => visible });
  const untouched = { sourceBotId: 'other', targetBotId: 'alpha', requestId: 'untouched' };
  assert.deepEqual(await f.service.groupDrop({ ...untouched, verifyOnly: true }), { outcome: 'absent' });
  assert(!fs.existsSync(f.home), 'verifying an unknown request does not initialize storage');

  const create = { sourceBotId: 'beta', targetBotId: 'alpha', requestId: 'reconciled-create' };
  const first = f.service.groupDrop(create);
  const receipt = await f.service.groupDrop({ ...create, verifyOnly: true });
  assert.equal(receipt.meetingId, (await first).meetingId, 'a receipt waits for an in-flight write');

  const directory = fs.statSync(f.home);
  async function withSyncFault(times, op) {
    const original = fs.fsyncSync;
    let faults = 0;
    fs.fsyncSync = function(fd) {
      const stat = fs.fstatSync(fd);
      if (stat.dev === directory.dev && stat.ino === directory.ino && faults < times) {
        faults++;
        throw Object.assign(new Error('simulated sync failure after rename'), { code: 'EIO' });
      }
      return original.call(fs, fd);
    };
    try { return await op(); }
    finally { fs.fsyncSync = original; assert.equal(faults, times); }
  }
  const sibling = { ...create, requestId: 'fsync-retried' };
  const recovered = await withSyncFault(1, () => f.service.groupDrop(sibling));
  assert(recovered.meetingId);
  assert.notEqual(recovered.meetingId, receipt.meetingId);
  assert.equal((await f.service.groupDrop({ ...sibling, verifyOnly: true })).meetingId, recovered.meetingId);
  const add = { sourceBotId: 'other', meetingId: receipt.meetingId, requestId: 'two-fsync-failures' };
  assert.deepEqual(await withSyncFault(2, () => f.service.groupDrop(add)), { outcome: 'unknown', requestId: add.requestId });
  await assert.rejects(f.service.groupDrop({ ...add, verifyOnly: true }), { code: 'MEETING_RECOVERY_REQUIRED' });
  const published = saved(f);
  await f.reopen();
  const confirmed = await f.service.groupDrop({ ...add, verifyOnly: true });
  assert.equal(confirmed.meetingId, add.meetingId);
  assert.equal(confirmed.memberName, 'Other');
  visible = [];
  assert.deepEqual(await f.service.groupDrop({ ...add, verifyOnly: true }), { outcome: 'confirmed' });
  assert.deepEqual(await f.service.groupDrop({ ...create, verifyOnly: true }), { outcome: 'confirmed' });
  visible = ['alpha', 'beta', 'other'];
  f.host.bots[0].executionLocation = 'remote';
  assert.deepEqual(await f.service.groupDrop({ ...sibling, verifyOnly: true }), { outcome: 'confirmed' });
  await assert.rejects(f.service.groupDrop({ ...add, meetingId: recovered.meetingId, verifyOnly: true }),
    { code: 'MEETING_REQUEST_CONFLICT' });
  assert.deepEqual(saved(f), published);
});

test('personal group creation rejects unsupported, duplicate and unknown members, kinds and fields', async t => {
  const f = await fixture(t);
  f.host.bots[2].executionLocation = 'remote';
  const request = { kind: 'group-chat', participantBotIds: ['alpha', 'beta'], requestId: 'group_check' };
  for (const [extra, code] of [
    [{ participantBotIds: ['alpha'] }, 'MEETING_INVALID_MEMBERS'],
    [{ participantBotIds: ['alpha', 'alpha'] }, 'MEETING_INVALID_MEMBERS'],
    [{ participantBotIds: ['alpha', 'other'] }, 'MEETING_EXECUTOR_UNSUPPORTED'],
    [{ participantBotIds: ['alpha', 'missing'] }, 'MEETING_BOT_CHANGED'],
    [{ kind: 'unknown' }, 'MEETING_INVALID_INPUT'],
    [{ spaceId: 'fake' }, 'MEETING_INVALID_INPUT'],
    [{ chairBotId: 'other' }, 'MEETING_INVALID_INPUT']
  ]) await assert.rejects(f.service.create({ ...request, ...extra }), { code });
  assert.deepEqual(f.service.state().groupChats, []);
  assert.deepEqual(f.service.state().meetings, []);
  assert.equal(f.host.calls.length, 0);
});
function saved(f) { return JSON.parse(fs.readFileSync(path.join(f.home, FILE_NAME), 'utf8')); }
function rewrite(f, value) { fs.writeFileSync(path.join(f.home, FILE_NAME), JSON.stringify(value), { mode: 0o600 }); }

test('empty open/state/missing view/close do not create meeting home or execution resources', async t => {
  const f = await fixture(t);
  assert.equal(fs.existsSync(f.home), false);
  assert.deepEqual(f.service.state().meetings, []);
  assert.equal(f.service.state().revision, 0);
  assert.deepEqual(f.service.state().bots.map(bot => bot.id), ['alpha', 'beta', 'other']);
  assert.throws(() => f.service.view({ meetingId: 'missing' }), { code: 'MEETING_NOT_FOUND' });
  await f.service.close();
  assert.equal(fs.existsSync(f.home), false);
  assert.deepEqual(fs.readdirSync(f.root), []);
});

test('sequential speakers get full meeting transcript, own persona and real model/Harness, never private context', async t => {
  let f;
  f = await fixture(t, async input => {
    const disk = saved(f), room = disk.meetings[0], run = room.runs[0];
    assert.equal(run.status, 'running');
    assert.equal(run.requestId, 'round_one');
    assert.match(run.requestDigest, /^[a-f0-9]{64}$/);
    const own = input.bot.id === 'alpha' ? 'ALPHA' : 'BETA';
    assert.match(content(input), new RegExp(own + '_PRIVATE_PERSONA'));
    assert.doesNotMatch(content(input), new RegExp((own === 'ALPHA' ? 'BETA' : 'ALPHA') + '_PRIVATE_PERSONA|OTHER_PRIVATE_PERSONA|PRIVATE_CHAT|PRIVATE_MEMORY'));
    assert.deepEqual(input.bot.messages, []); assert.equal(input.bot.summary, null);
    assert.deepEqual(input.bot.files, []); assert.deepEqual(input.bot.skills, []);
    assert.deepEqual(input.bot.memory, { profile: '', journal: [] });
    assert.deepEqual(input.scope, { botId: input.bot.id, orgSpaceId: null, mode: 'private', conversationId: 'meeting:' + room.id });
    assert.match(input.messages[0].content, /禁止调用工具.*派单/);
    assert.ok(input.messages[0].content.includes(require('../src/context').RESPONSE_STYLE));
    if (input.bot.id === 'beta') {
      assert.deepEqual(transcript(input).map(message => message.text), ['QUESTION', 'alpha_ANSWER']);
      assert.equal(input.bot.model, 'beta-model'); assert.equal(input.bot.harness, 'pi');
    } else {
      assert.deepEqual(transcript(input).map(message => message.text), ['QUESTION']);
      assert.equal(input.bot.model, 'alpha-model'); assert.equal(input.bot.harness, 'dsh');
    }
    return { text: input.bot.id + '_ANSWER' };
  });
  for (const bot of f.host.bots) for (const key of ['messages', 'summary', 'memory', 'files', 'skills']) {
    Object.defineProperty(bot, key, { get() { throw new Error('PRIVATE_' + key + '_WAS_READ'); } });
  }
  const { meetingId } = await make(f.service), result = send(f.service, meetingId);
  assert.equal((await f.service.wait(result.runId)).status, 'done');
  assert.deepEqual(f.host.calls.map(input => input.bot.id), ['alpha', 'beta']);
  const view = f.service.view({ meetingId });
  assert.deepEqual(view.messages.map(message => message.speakerBotId), [null, 'alpha', 'beta']);
  const publicIdentityKeys = bot => Object.keys(bot).filter(key => !['unsupportedReason', 'groupChatUnsupportedReason'].includes(key)).sort();
  assert.deepEqual(view.meeting.participants.map(person => Object.keys(person).sort()), f.service.state().bots.slice(0, 2).map(publicIdentityKeys));
  const { limits, ...publicState } = f.service.state();
  assert.doesNotMatch(JSON.stringify(publicState) + JSON.stringify(view), /PRIVATE_PERSONA|persona|requestDigest/);
  assert.equal(fs.statSync(f.home).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(f.home, FILE_NAME)).mode & 0o777, 0o600);
});

test('independent meetings run concurrently and never receive another meeting transcript or current selection', async t => {
  const pending = new Map();
  const f = await fixture(t, input => {
    if (input.bot.id === 'beta') return { text: 'BETA_' + input.scope.conversationId };
    const item = deferred(); pending.set(input.scope.conversationId, item); return item.promise;
  });
  const first = (await make(f.service, 'create_first', 'FIRST')).meetingId;
  const second = (await make(f.service, 'create_second', 'SECOND')).meetingId;
  const a = send(f.service, first, 'send_first', 'FIRST_ONLY'), b = send(f.service, second, 'send_second', 'SECOND_ONLY');
  await tick(); assert.equal(f.host.calls.length, 2);
  f.service.view({ meetingId: second });
  pending.get('meeting:' + second).resolve({ text: 'SECOND_REPLY' });
  await f.service.wait(b.runId);
  pending.get('meeting:' + first).resolve({ text: 'FIRST_REPLY' });
  await f.service.wait(a.runId);
  for (const call of f.host.calls) {
    const other = call.scope.conversationId === 'meeting:' + first ? 'SECOND_' : 'FIRST_';
    assert.doesNotMatch(content(call), new RegExp(other + '(ONLY|REPLY)'));
  }
  assert(f.service.view({ meetingId: first }).messages.some(message => message.text === 'FIRST_REPLY'));
  assert(f.service.view({ meetingId: second }).messages.some(message => message.text === 'SECOND_REPLY'));
});

test('real executor identity accepts missing/null/empty persona and retains no-tool single-step execution', async t => {
  let executor;
  const requests = [], models = [], f = await fixture(t, input => executor.runText(input));
  executor = createOrgWorkspaceExecutor({ rootDir: path.join(f.home, 'executors'),
    getBot: botId => f.host.bots.find(bot => bot.id === botId), getEffectiveConfig: () => ({}),
    apiSettings: bot => ({ apiKey: 'fake-local-test-key', model: bot.model, temperature: bot.temperature }), assertOpen: async () => {},
    describeDriver: harness => ({ id: harness || 'dsh', version: 1, adapterVersion: 1 }),
    createHost: () => ({ async runAgentTools(request, driver) {
      requests.push({ request, driver });
      assert.deepEqual(request.allowedTools, []); assert.equal(request.maxSteps, 1);
      await request.beforeModel();
      const response = await request.callModel({ messages: request.messages, signal: request.signal });
      return { stop: 'done', text: response.content };
    } }),
    streamChat: async request => { models.push(request); return { text: 'EXECUTOR_' + request.model }; }
  });
  const { meetingId } = await make(f.service);
  for (const [index, value] of [undefined, null, ''].entries()) {
    for (const bot of f.host.bots) {
      if (value === undefined) delete bot.persona; else bot.persona = value;
    }
    const result = await f.service.wait(send(f.service, meetingId, 'persona_' + index).runId);
    assert.equal(result.status, 'done');
  }
  assert.equal(models.length, 6);
  assert.deepEqual(requests.map(item => item.driver), ['dsh', 'pi', 'dsh', 'pi', 'dsh', 'pi']);
  assert.deepEqual(models.map(item => item.model), ['alpha-model', 'beta-model', 'alpha-model', 'beta-model', 'alpha-model', 'beta-model']);
  assert.equal(f.service.view({ meetingId }).messages.length, 9);
});

test('create/send/finish persist global request deduplication, including concurrent creates and closed meetings', async t => {
  const summary = deferred();
  const f = await fixture(t, input => input.messages[0].content.includes('你是本会主持人') ? summary.promise : { text: input.bot.id + '_ANSWER' });
  const firstPromise = make(f.service), secondPromise = make(f.service);
  // Reads during the lazy asynchronous lock acquisition remain safe.
  assert.deepEqual(f.service.state().meetings, []);
  const [created, duplicate] = await Promise.all([firstPromise, secondPromise]);
  assert.equal(created.duplicate, false); assert.deepEqual(duplicate, { meetingId: created.meetingId, duplicate: true });
  await assert.rejects(make(f.service, 'create_one', 'different'), { code: 'MEETING_REQUEST_CONFLICT' });
  const run = send(f.service, created.meetingId);
  assert.deepEqual(send(f.service, created.meetingId), { runId: run.runId, duplicate: true });
  assert.throws(() => send(f.service, created.meetingId, 'round_one', 'DIFFERENT'), { code: 'MEETING_REQUEST_CONFLICT' });
  assert.throws(() => send(f.service, created.meetingId, 'create_one'), { code: 'MEETING_REQUEST_CONFLICT' });
  await f.service.wait(run.runId);
  const finish = f.service.finish({ meetingId: created.meetingId, requestId: 'finish_one' });
  assert.deepEqual(f.service.finish({ meetingId: created.meetingId, requestId: 'finish_one' }), { runId: finish.runId, duplicate: true });
  assert.throws(() => f.service.finish({ meetingId: created.meetingId, requestId: 'finish_one', proposalText: 'CHANGED' }), { code: 'MEETING_REQUEST_CONFLICT' });
  await tick(); summary.resolve({ text: 'COMPLETE_PLAN' }); await f.service.wait(finish.runId);
  await f.reopen();
  assert.equal((await make(f.service)).duplicate, true);
  assert.equal(send(f.service, created.meetingId).duplicate, true);
  assert.equal(f.service.finish({ meetingId: created.meetingId, requestId: 'finish_one' }).duplicate, true);
  assert.equal(f.host.calls.length, 3);
});

test('chair summary atomically archives complete proposal, keeps discussion unchanged, and exports historical identities', async t => {
  const f = await fixture(t, async input => ({ text: input.messages[0].content.includes('你是本会主持人') ? '完整方案\n\n1. 先验证\n2. 用户决定后执行' : input.bot.id + '_ANSWER' }));
  const { meetingId } = await make(f.service);
  await f.service.wait(send(f.service, meetingId).runId);
  const before = f.service.view({ meetingId });
  const finished = f.service.finish({ meetingId, requestId: 'finish_one' });
  assert.equal(f.service.view({ meetingId }).meeting.status, 'closing');
  assert.throws(() => send(f.service, meetingId, 'during_close'), { code: 'MEETING_NOT_OPEN' });
  assert.equal((await f.service.wait(finished.runId)).status, 'done');
  const after = f.service.view({ meetingId });
  assert.deepEqual(after.messages, before.messages);
  assert.equal(after.meeting.status, 'closed'); assert.equal(after.meeting.hasProposal, true);
  assert.equal(after.proposal.authorBotId, 'alpha'); assert.equal(after.proposal.source, 'model');
  assert.equal(after.proposal.runId, finished.runId); assert(after.meeting.closedAt > 0);
  assert.deepEqual(transcript(f.host.calls[2]).map(message => message.text), before.messages.map(message => message.text));
  assert.equal(f.host.calls[2].bot.id, 'alpha');
  assert.throws(() => send(f.service, meetingId, 'after_closed'), { code: 'MEETING_NOT_OPEN' });
  f.host.bots[0].name = 'RENAMED'; f.host.bots.splice(1, 1);
  assert.equal(f.service.state().bots[0].name, 'RENAMED');
  assert.equal(f.service.view({ meetingId }).meeting.participants[0].name, 'Alpha');
  const exported = f.service.export({ meetingId });
  assert(!exported.filename.includes('/') && !exported.filename.includes('\\'));
  for (const value of ['讨论产品方向', 'Alpha', 'Beta', 'QUESTION', 'alpha_ANSWER', 'beta_ANSWER', after.proposal.text]) assert(exported.markdown.includes(value));
  await f.reopen(); assert.deepEqual(f.service.view({ meetingId }), after);
  assert.equal(f.host.calls.length, 3);
});

test('manual proposal preserves all text exactly and archives in one commit without calling a model, even after Bot removal', async t => {
  const f = await fixture(t);
  const { meetingId } = await make(f.service);
  f.host.bots = [];
  const proposalText = '  用户完整方案\n\n' + '甲乙丙😀'.repeat(7000) + '\nEND  \n';
  const first = f.service.finish({ meetingId, requestId: 'manual', proposalText });
  assert.equal((await f.service.wait(first.runId)).status, 'done');
  assert.equal(f.host.calls.length, 0);
  const view = f.service.view({ meetingId });
  assert.equal(view.messages.length, 0); assert.equal(view.proposal.text, proposalText);
  assert.equal(view.proposal.authorBotId, null); assert.equal(view.proposal.source, 'manual');
  assert.equal(f.service.export({ meetingId }).markdown.includes(proposalText), true);
  assert.equal(f.service.finish({ meetingId, requestId: 'manual', proposalText }).duplicate, true);
  await f.reopen(); assert.equal(f.service.view({ meetingId }).proposal.text, proposalText);
  assert.equal(saved(f).meetings[0].runs[0].status, 'done');
});

test('stop before execution makes no model call; stop while running is durable but keeps the room busy until actual exit', async t => {
  const pending = deferred();
  const f = await fixture(t, () => pending.promise);
  const { meetingId } = await make(f.service);
  const before = send(f.service, meetingId, 'before');
  f.service.stop({ meetingId, runId: before.runId });
  assert.equal((await f.service.wait(before.runId)).status, 'cancelled'); assert.equal(f.host.calls.length, 0);
  const running = send(f.service, meetingId, 'during'); await tick();
  const summary = f.service.state().meetings[0].activeRun;
  assert.equal(summary.currentBotId, 'alpha'); assert.equal(summary.completedSpeakers, 0); assert.equal(summary.totalSpeakers, 2);
  f.service.stop({ meetingId, runId: running.runId });
  assert.equal(saved(f).meetings[0].runs[1].status, 'cancelled');
  assert.equal(f.host.calls[0].signal.aborted, true);
  assert.equal(f.service.state().meetings[0].activeRun.stopping, true);
  assert.throws(() => send(f.service, meetingId, 'still_busy'), { code: 'MEETING_BUSY' });
  assert.throws(() => f.service.finish({ meetingId, requestId: 'also_busy', proposalText: 'PLAN' }), { code: 'MEETING_BUSY' });
  assert.equal(send(f.service, meetingId, 'during').duplicate, true);
  pending.resolve({ text: 'LATE_IGNORED' });
  assert.equal((await f.service.wait(running.runId)).status, 'cancelled');
  assert.equal(f.host.calls.length, 1);
  assert.equal(f.service.state().meetings[0].activeRun, null);
  assert.deepEqual(f.service.view({ meetingId }).messages.map(message => message.text), ['QUESTION', 'QUESTION']);
});

test('cancellation preserves saved earlier speakers and suppresses later speakers and late answers', async t => {
  const pending = deferred();
  const f = await fixture(t, input => input.bot.id === 'alpha' ? { text: 'SAVED_FIRST' } : pending.promise);
  const { meetingId } = await make(f.service), run = send(f.service, meetingId); await tick();
  assert.equal(f.host.calls.length, 2);
  assert.equal(f.service.state().meetings[0].activeRun.completedSpeakers, 1);
  assert.equal(f.service.state().meetings[0].activeRun.currentBotId, 'beta');
  f.service.stop({ meetingId, runId: run.runId }); pending.resolve({ text: 'UNSAVED_SECOND' });
  await f.service.wait(run.runId); await f.reopen();
  assert.deepEqual(f.service.view({ meetingId }).messages.map(message => message.text), ['QUESTION', 'SAVED_FIRST']);
  assert.equal(f.service.view({ meetingId }).runs[0].status, 'cancelled');
});

test('scope-bound stop rejects a different meeting run and keeps both original destinations', async t => {
  const pending = deferred(), f = await fixture(t, () => pending.promise);
  const first = (await make(f.service)).meetingId, second = (await make(f.service, 'create_two')).meetingId;
  const run = send(f.service, first); await tick();
  assert.throws(() => f.service.stop({ meetingId: second, runId: run.runId }), { code: 'MEETING_RUN_NOT_FOUND' });
  assert.equal(f.host.calls[0].signal.aborted, false);
  f.service.stop({ meetingId: first, runId: run.runId }); pending.resolve({ text: 'IGNORE' }); await f.service.wait(run.runId);
});

test('configuration and membership guards recheck all participants before/after awaits, without changing historical snapshots', async t => {
  const pending = deferred(), f = await fixture(t, () => pending.promise);
  const { meetingId } = await make(f.service), run = send(f.service, meetingId); await tick();
  f.host.bots[1].model = 'NEW_BETA_MODEL';
  assert.throws(() => f.host.calls[0].beforeModel(), { code: 'MEETING_BOT_CHANGED' });
  pending.resolve({ text: 'OLD_CONFIG_ANSWER' });
  assert.equal((await f.service.wait(run.runId)).status, 'failed');
  assert.equal(f.host.calls.length, 1);
  assert.equal(f.service.view({ meetingId }).messages.length, 1);
  f.host.bots.splice(1, 1);
  assert.throws(() => send(f.service, meetingId, 'missing_member'), { code: 'MEETING_BOT_CHANGED' });
  assert.equal(f.service.view({ meetingId }).meeting.participants[1].model, 'beta-model');
  assert.equal(f.service.state().meetings[0].participantBotIds.includes('beta'), true);
});

test('own persona changes and configuration changes before the queued first execution stop stale output', async t => {
  const pending = deferred(), f = await fixture(t, () => pending.promise);
  const { meetingId } = await make(f.service);
  const first = send(f.service, meetingId, 'before_model'); f.host.bots[0].harness = 'legacy';
  assert.equal((await f.service.wait(first.runId)).status, 'failed'); assert.equal(f.host.calls.length, 0);
  const second = send(f.service, meetingId, 'during_model'); await tick();
  f.host.bots[0].persona = 'CHANGED_OWN_PERSONA';
  assert.throws(() => f.host.calls[0].beforeModel(), { code: 'MEETING_BOT_CHANGED' });
  pending.resolve({ text: 'IGNORED' });
  assert.equal((await f.service.wait(second.runId)).status, 'failed');
});

test('CLI, bindings, remote locations, unsupported Harness and host unavailability are explicit, with no API fallback', async t => {
  const f = await fixture(t), { meetingId } = await make(f.service);
  for (const extra of [{ agent: { id: 'codex' } }, { agent: {} }, { agent: 'codex' }, { workspaceBinding: {} },
    { workspaceBinding: false }, { executionLocation: 'remote' }, { executionLocation: 'node' },
    { executionLocation: 'cloud' }, { nodeHostId: 'host' }, { harness: 'unknown' }, { unsupportedReason: '订阅不可用' }]) {
    f.host.bots[0] = { ...bots()[0], ...extra };
    assert(f.service.state().bots[0].unsupportedReason);
    assert.throws(() => send(f.service, meetingId, 'unsupported'), { code: 'MEETING_EXECUTOR_UNSUPPORTED' });
    await assert.rejects(make(f.service, 'unsupported_create'), { code: 'MEETING_EXECUTOR_UNSUPPORTED' });
  }
  assert.equal(f.host.calls.length, 0); assert.equal(f.service.view({ meetingId }).runs.length, 0);
});

test('failed or cancelled chair summary restores open state without inventing a proposal or appending a speech', async t => {
  let mode = 'fail'; const pending = deferred();
  const f = await fixture(t, () => mode === 'fail' ? Promise.reject(Object.assign(new Error('SECRET_PROVIDER_CREDENTIAL'), { code: 'NO_KEY' })) : pending.promise);
  const { meetingId } = await make(f.service);
  const failed = f.service.finish({ meetingId, requestId: 'failed_summary' });
  assert.equal((await f.service.wait(failed.runId)).status, 'failed');
  let view = f.service.view({ meetingId });
  assert.equal(view.meeting.status, 'open'); assert.equal(view.proposal, null); assert.deepEqual(view.messages, []);
  assert.doesNotMatch(JSON.stringify(view), /SECRET_PROVIDER_CREDENTIAL/);
  mode = 'pending';
  const cancelled = f.service.finish({ meetingId, requestId: 'cancelled_summary' }); await tick();
  f.service.stop({ meetingId, runId: cancelled.runId });
  assert.equal(f.service.view({ meetingId }).meeting.status, 'open');
  assert.throws(() => send(f.service, meetingId, 'until_summary_exits'), { code: 'MEETING_BUSY' });
  pending.resolve({ text: 'LATE_PLAN' }); await f.service.wait(cancelled.runId);
  view = f.service.view({ meetingId }); assert.equal(view.proposal, null); assert.equal(view.messages.length, 0);
  f.service.finish({ meetingId, requestId: 'manual_recovery', proposalText: 'USER_PLAN' });
  assert.equal(f.service.view({ meetingId }).proposal.text, 'USER_PLAN');
});

test('restart marks running discussion/summary interrupted and reopens closing, never replaying or fabricating results', async t => {
  const f = await fixture(t);
  const first = (await make(f.service)).meetingId, second = (await make(f.service, 'create_two')).meetingId;
  const discussion = send(f.service, first); await f.service.wait(discussion.runId);
  const summary = f.service.finish({ meetingId: second, requestId: 'summary' }); await f.service.wait(summary.runId);
  await f.service.close();
  const document = saved(f), a = document.meetings[0], b = document.meetings[1];
  a.runs[0].status = 'running'; a.runs[0].endedAt = 0; a.messages = a.messages.slice(0, 2);
  b.runs[0].status = 'running'; b.runs[0].endedAt = 0; b.status = 'closing'; b.closedAt = 0; b.proposal = null;
  rewrite(f, document); await f.reopen();
  assert.equal(f.host.calls.length, 3);
  assert.equal(f.service.view({ meetingId: first }).runs[0].status, 'interrupted');
  assert.deepEqual(f.service.view({ meetingId: first }).messages.map(message => message.text), ['QUESTION', 'alpha_ANSWER']);
  assert.equal(f.service.view({ meetingId: second }).runs[0].status, 'interrupted');
  assert.equal(f.service.view({ meetingId: second }).meeting.status, 'open');
  assert.equal(f.service.view({ meetingId: second }).proposal, null);
  assert.equal(send(f.service, first).duplicate, true);
  assert.equal(f.service.finish({ meetingId: second, requestId: 'summary' }).duplicate, true);
});

test('corrupt main and missing main with backup fail closed, preserve original bytes and never restore the backup', async t => {
  const f = await fixture(t); await make(f.service);
  const original = fs.readFileSync(path.join(f.home, FILE_NAME)); await f.service.close();
  fs.writeFileSync(path.join(f.home, FILE_NAME + '.bak'), original, { mode: 0o600 });
  fs.writeFileSync(path.join(f.home, FILE_NAME), '{INVALID_JSON', { mode: 0o600 });
  await assert.rejects(openMeetingService(f.options), { code: 'MEETING_RECOVERY_REQUIRED' });
  assert.equal(fs.readFileSync(path.join(f.home, FILE_NAME), 'utf8'), '{INVALID_JSON');
  assert.deepEqual(fs.readFileSync(path.join(f.home, FILE_NAME + '.bak')), original);
  fs.unlinkSync(path.join(f.home, FILE_NAME));
  await assert.rejects(openMeetingService(f.options), { code: 'MEETING_RECOVERY_REQUIRED' });
  assert.equal(fs.existsSync(path.join(f.home, FILE_NAME)), false);
});

test('unsafe links, permissions, occupied missing documents and oversized private files are rejected without mutation', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-meeting-unsafe-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const options = { getBots: bots, runText: async () => ({ text: 'UNUSED' }) };
  const target = path.join(root, 'target'); fs.writeFileSync(target, '{}', { mode: 0o600 });
  for (const mode of ['symlink', 'hardlink', 'public', 'oversize', 'occupied']) {
    const home = path.join(root, mode); fs.mkdirSync(home, { mode: 0o700 }); const file = path.join(home, FILE_NAME);
    if (mode === 'symlink') fs.symlinkSync(target, file);
    if (mode === 'hardlink') fs.linkSync(target, file);
    if (mode === 'public') { fs.writeFileSync(file, '{}'); fs.chmodSync(file, 0o644); }
    if (mode === 'oversize') fs.writeFileSync(file, Buffer.alloc(LIMITS.bytes + 1), { mode: 0o600 });
    if (mode === 'occupied') fs.writeFileSync(path.join(home, 'lost-record.tmp'), 'ORIGINAL', { mode: 0o600 });
    const before = fs.readdirSync(home);
    await assert.rejects(openMeetingService({ ...options, home }), { code: 'MEETING_RECOVERY_REQUIRED' });
    assert.deepEqual(fs.readdirSync(home), before);
  }
  const linked = path.join(root, 'linked'); fs.symlinkSync(path.join(root, 'occupied'), linked);
  await assert.rejects(openMeetingService({ ...options, home: linked }), { code: 'MEETING_RECOVERY_REQUIRED' });
  const publicHome = path.join(root, 'public-home'); fs.mkdirSync(publicHome, { mode: 0o755 }); fs.chmodSync(publicHome, 0o755);
  await assert.rejects(openMeetingService({ ...options, home: publicHome }), { code: 'MEETING_RECOVERY_REQUIRED' });
});

test('external edits seal the service, abort the real signal and never overwrite unrecognized new bytes', async t => {
  const pending = deferred(), f = await fixture(t, () => pending.promise);
  const { meetingId } = await make(f.service), run = send(f.service, meetingId); await tick();
  const document = saved(f); document.revision += 100;
  rewrite(f, document); const external = fs.readFileSync(path.join(f.home, FILE_NAME));
  assert.throws(() => f.host.calls[0].beforeModel(), { code: 'MEETING_RECOVERY_REQUIRED' });
  assert.equal(f.host.calls[0].signal.aborted, true);
  pending.resolve({ text: 'DO_NOT_SAVE' });
  await assert.rejects(f.service.wait(run.runId), { code: 'MEETING_RECOVERY_REQUIRED' });
  assert.throws(() => f.service.state(), { code: 'MEETING_RECOVERY_REQUIRED' });
  assert.deepEqual(fs.readFileSync(path.join(f.home, FILE_NAME)), external);
  await f.service.close();
});

test('exclusive writer lock refuses a second live owner and permits reopening after actual close', async t => {
  const f = await fixture(t); await make(f.service);
  await assert.rejects(openMeetingService(f.options), { code: 'MEETING_LOCKED' });
  await f.reopen(); assert.equal(f.service.state().meetings.length, 1);
});

test('close durably cancels, waits for actual exit, times out without killing or unlocking, and can be retried', async t => {
  const pending = deferred(), f = await fixture(t, () => pending.promise);
  const { meetingId } = await make(f.service), run = send(f.service, meetingId); await tick();
  const close = f.service.close();
  assert.equal(f.host.calls[0].signal.aborted, true);
  assert.equal(saved(f).meetings[0].runs[0].status, 'cancelled');
  assert.throws(() => f.service.state(), { code: 'MEETING_CLOSED' });
  await assert.rejects(close, { code: 'MEETING_CLOSE_PENDING' });
  await assert.rejects(openMeetingService(f.options), { code: 'MEETING_LOCKED' });
  pending.resolve({ text: 'LATE_DURING_QUIT' });
  assert.equal((await f.service.wait(run.runId)).status, 'cancelled');
  await f.service.close(); await f.reopen();
  assert.equal(f.service.view({ meetingId }).messages.length, 1);
});

test('closing during initial lazy create releases any acquired lock and does not execute or persist a meeting', async t => {
  const f = await fixture(t), create = make(f.service), close = f.service.close();
  await assert.rejects(create, { code: 'MEETING_CLOSED' }); await close;
  assert.equal(f.host.calls.length, 0); assert.equal(fs.existsSync(path.join(f.home, FILE_NAME)), false);
  assert.equal(fs.existsSync(path.join(f.home, '.node-instance.lock')), false);
});

test('input data/length/member limits reject explicitly, preserve durable records and never invoke a model', async t => {
  const f = await fixture(t), { meetingId } = await make(f.service), original = fs.readFileSync(path.join(f.home, FILE_NAME));
  for (const participantBotIds of [['alpha'], ['alpha', 'alpha'], ['alpha', 'missing'], Array(9).fill('alpha')]) {
    await assert.rejects(f.service.create({ title: 'invalid', topic: 'topic', participantBotIds, chairBotId: 'alpha', requestId: 'invalid' }));
  }
  await assert.rejects(f.service.create({ title: 'invalid', topic: 'topic', participantBotIds: ['alpha', 'beta'], chairBotId: 'other', requestId: 'invalid' }),
    { code: 'MEETING_INVALID_MEMBERS' });
  assert.throws(() => send(f.service, meetingId, 'too_long', 'x'.repeat(LIMITS.input + 1)), { code: 'MEETING_INVALID_INPUT' });
  assert.throws(() => f.service.finish({ meetingId, requestId: 'too_long', proposalText: 'x'.repeat(LIMITS.proposal + 1) }), { code: 'MEETING_INVALID_INPUT' });
  assert.throws(() => f.service.finish({ meetingId, requestId: 'empty', proposalText: '  ' }), { code: 'MEETING_INVALID_INPUT' });
  assert.throws(() => f.service.send({ meetingId, requestId: 'extra', text: 'text', extra: true }), { code: 'MEETING_INVALID_INPUT' });
  assert.throws(() => f.service.send({ meetingId, requestId: 'getter', get text() { throw new Error('getter executed'); } }), { code: 'MEETING_INVALID_INPUT' });
  assert.deepEqual(fs.readFileSync(path.join(f.home, FILE_NAME)), original); assert.equal(f.host.calls.length, 0);
});

test('meeting and run retention caps explicitly refuse new writes rather than dropping old records', async t => {
  const f = await fixture(t); await make(f.service); await f.service.close();
  const document = saved(f), template = document.meetings[0];
  document.meetings = Array.from({ length: LIMITS.meetings }, (_, index) => ({ ...copy(template), id: 'meeting_' + index, createRequestId: 'create_' + index }));
  rewrite(f, document); await f.reopen();
  const before = fs.readFileSync(path.join(f.home, FILE_NAME));
  await assert.rejects(make(f.service, 'one_more'), { code: 'MEETING_LIMIT' });
  assert.deepEqual(fs.readFileSync(path.join(f.home, FILE_NAME)), before);
  await f.service.close();
  document.meetings = [copy(template)];
  document.meetings[0].runs = Array.from({ length: LIMITS.runs }, (_, index) => ({ id: 'run_' + index, runId: 'run_' + index,
    requestId: 'run_request_' + index, requestDigest: 'a'.repeat(64), kind: 'finish', status: 'failed', error: 'failed', startedAt: 1, endedAt: 2 }));
  rewrite(f, document); await f.reopen();
  assert.throws(() => f.service.finish({ meetingId: template.id, requestId: 'run_overflow', proposalText: 'KEEP' }), { code: 'MEETING_LIMIT' });
  assert.equal(f.service.view({ meetingId: template.id }).runs.length, LIMITS.runs);
});

test('normalizer rejects forged archive, wrong-speaker transcript and duplicate global request identities', async t => {
  const f = await fixture(t); const { meetingId } = await make(f.service); await f.service.wait(send(f.service, meetingId).runId);
  const original = saved(f); assert.equal(original.schema, SCHEMA);
  const forged = copy(original); forged.meetings[0].status = 'closed'; forged.meetings[0].closedAt = 1;
  assert.throws(() => normalizeDocument(forged));
  const wrong = copy(original); wrong.meetings[0].messages[1].speakerBotId = 'beta'; assert.throws(() => normalizeDocument(wrong));
  const duplicate = copy(original); duplicate.meetings[0].runs[0].requestId = duplicate.meetings[0].createRequestId;
  assert.throws(() => normalizeDocument(duplicate));
});

test('document byte cap reserves terminal metadata, refuses full requests, and persists failure when an answer cannot fit', async t => {
  const f = await fixture(t, async () => ({ text: 'MODEL_OUTPUT_'.repeat(1000) }));
  const { meetingId } = await make(f.service); await f.service.close();
  const document = saved(f), template = document.meetings[0];
  const archives = Array.from({ length: 130 }, (_, index) => {
    const runId = 'archive_run_' + index;
    return { ...copy(template), id: 'archive_' + index, createRequestId: 'archive_create_' + index,
      status: 'closed', closedAt: 2, runs: [{ id: runId, runId, requestId: 'archive_finish_' + index,
        requestDigest: 'a'.repeat(64), kind: 'finish', status: 'done', error: '', startedAt: 1, endedAt: 2 }],
      proposal: { text: 'P', at: 2, authorBotId: null, runId, source: 'manual' } };
  });
  document.meetings.push(...archives);
  let remaining = LIMITS.bytes - 900 - Buffer.byteLength(JSON.stringify(document, null, 2) + '\n');
  for (const room of archives) {
    const extra = Math.min(remaining, LIMITS.proposal - room.proposal.text.length);
    room.proposal.text += 'P'.repeat(extra); remaining -= extra;
  }
  assert.equal(remaining, 0);
  rewrite(f, document); await f.reopen();
  const before = fs.readFileSync(path.join(f.home, FILE_NAME));
  assert.throws(() => send(f.service, meetingId, 'reserved_terminal'), { code: 'MEETING_LIMIT' });
  assert.deepEqual(fs.readFileSync(path.join(f.home, FILE_NAME)), before);
  assert.equal(f.host.calls.length, 0);
  await f.service.close();
  const filler = archives.find(room => room.proposal.text.length > 1000); filler.proposal.text = filler.proposal.text.slice(1000);
  rewrite(f, document); await f.reopen();
  const run = send(f.service, meetingId, 'answer_will_not_fit');
  const final = await f.service.wait(run.runId);
  assert.equal(final.status, 'failed'); assert.match(final.error, /MEETING_LIMIT/);
  assert.equal(f.host.calls.length, 1);
  assert.deepEqual(f.service.view({ meetingId }).messages.map(message => message.text), ['QUESTION']);
  assert.equal(saved(f).meetings[0].runs[0].status, 'failed');
  assert(fs.statSync(path.join(f.home, FILE_NAME)).size <= LIMITS.bytes);
});

test('global message cap refuses a new multi-speaker round and retains every existing message', async t => {
  const f = await fixture(t), { meetingId } = await make(f.service); await f.service.close();
  const document = saved(f), room = document.meetings[0];
  for (let index = 0; index < 1666; index++) {
    const runId = 'round_' + index;
    room.runs.push({ id: runId, runId, requestId: 'request_' + index, requestDigest: 'a'.repeat(64), kind: 'discussion',
      status: 'done', error: '', startedAt: 1, endedAt: 2 });
    for (const [position, speakerBotId] of [null, 'alpha', 'beta'].entries()) room.messages.push({ id: 'message_' + index + '_' + position,
      role: position === 0 ? 'user' : 'assistant', speakerBotId, text: 'RETAIN_' + index + '_' + position, at: 1, runId });
  }
  rewrite(f, document); await f.reopen();
  const before = fs.readFileSync(path.join(f.home, FILE_NAME));
  assert.equal(f.service.view({ meetingId }).messages.length, 4998);
  assert.throws(() => send(f.service, meetingId, 'one_more'), { code: 'MEETING_LIMIT' });
  assert.deepEqual(fs.readFileSync(path.join(f.home, FILE_NAME)), before);
  assert.equal(f.host.calls.length, 0);
});

test('merging personal groups preserves histories, deduplicates stable IDs and gives each speaker only their former peers', async t => {
  const visible = ['alpha', 'beta', 'other', 'late'];
  const f = await fixture(t, undefined, { getSidebarDropBotIds: () => visible });
  f.host.bots.push({ id: 'late', name: 'Late', harness: 'legacy' });
  f.host.bots[1].name = f.host.bots[2].name = 'Same display name';
  const create = (title, ids) => f.service.create({ kind: 'group-chat', title, participantBotIds: ids, requestId: 'create-' + ids.join('-') });
  const left = (await create('Research', ['alpha', 'beta'])).meetingId;
  const right = (await create('Support', ['other', 'beta'])).meetingId;
  const run = send(f.service, left, 'source-turn', 'SOURCE_TRANSCRIPT_SECRET');
  assert.equal((await f.service.wait(run.runId)).status, 'done');
  const before = [left, right].map(meetingId => f.service.view({ meetingId }));
  const operation = { sourceRoomId: right, targetRoomId: left, requestId: 'merge-one' };
  const [first, duplicate, checked] = await Promise.all([f.service.mergeGroupChats(operation),
    f.service.mergeGroupChats(operation), f.service.mergeGroupChats({ ...operation, verifyOnly: true })]);
  assert.equal(first.duplicate, false);
  assert.deepEqual(checked, duplicate);
  assert.deepEqual(checked, { ...first, duplicate: true });
  assert.deepEqual([left, right].map(meetingId => f.service.view({ meetingId })), before);
  const fresh = f.service.view({ meetingId: first.meetingId });
  assert.deepEqual(fresh.meeting.participantBotIds, ['alpha', 'beta', 'other']);
  assert.deepEqual([fresh.messages, fresh.runs], [[], []]);
  await f.service.groupDrop({ meetingId: left, sourceBotId: 'late', requestId: 'later-admission' });
  await f.reopen();
  assert.deepEqual(f.service.view({ meetingId: first.meetingId }), fresh);
  assert.deepEqual(await f.service.mergeGroupChats(operation), duplicate);
  await assert.rejects(f.service.mergeGroupChats({ ...operation, sourceRoomId: left, targetRoomId: right }), { code: 'MEETING_REQUEST_CONFLICT' });
  f.host.calls.length = 0;
  assert.equal((await f.service.wait(send(f.service, first.meetingId, 'fresh-turn', 'Who were my former peers?').runId)).status, 'done');
  const peers = f.host.calls.map(call => {
    assert.equal(call.roomKind, 'group-chat');
    assert.doesNotMatch(content(call), /SOURCE_TRANSCRIPT_SECRET|"late"/);
    const { previousGroups } = JSON.parse(call.messages.at(-1).content).meeting;
    return [call.bot.id, previousGroups.map(group => [group.title, group.formerPeerBotIds])];
  });
  assert.deepEqual(peers, [
    ['alpha', [['Research', ['beta']]]],
    ['beta', [['Research', ['alpha']], ['Support', ['other']]]],
    ['other', [['Support', ['beta']]]]
  ]);
  visible.splice(visible.indexOf('beta'), 1);
  assert.deepEqual(await f.service.mergeGroupChats({ ...operation, verifyOnly: true }), { outcome: 'confirmed' });
  await assert.rejects(f.service.mergeGroupChats({ ...operation, requestId: 'no-longer-visible' }), { code: 'GROUP_DROP_SCOPE' });
});

test('nested group merges preserve original subgroups and freeze each source when members subsequently join', async t => {
  const visible = ['alpha', 'beta', 'other', 'later'];
  const f = await fixture(t, undefined, { getSidebarDropBotIds: () => visible });
  f.host.bots.push({ id: 'later', name: 'Later', harness: 'legacy' });
  const group = async (title, ids) => (await f.service.create({ kind: 'group-chat', title, participantBotIds: ids, requestId: 'new-' + title })).meetingId;
  const merge = async (a, b, requestId) => (await f.service.mergeGroupChats({ targetRoomId: a, sourceRoomId: b, requestId })).meetingId;
  const a = await group('A', ['alpha', 'beta']), b = await group('B', ['alpha', 'other']);
  const ab = await merge(a, b, 'ab');
  await f.service.groupDrop({ meetingId: a, sourceBotId: 'later', requestId: 'later-joins-A' });
  const next = await merge(ab, a, 'ab-a');
  await f.reopen();
  const view = f.service.view({ meetingId: next });
  assert.deepEqual(view.meeting.participantBotIds, ['alpha', 'beta', 'other', 'later']);
  assert.deepEqual(view.meeting.sourceGroups.map(g => [g.roomId, g.participantBotIds]),
    [[ab, ['alpha', 'beta', 'other']], [a, ['alpha', 'beta', 'later']], [b, ['alpha', 'other']]]);
  const result = await f.service.wait(send(f.service, next, 'nested-turn', 'Describe our team.').runId);
  assert.equal(result.status, 'done');
  const history = f.host.calls.map(call => JSON.parse(call.messages.at(-1).content).meeting.previousGroups);
  assert.deepEqual(history[3], [{ roomId: a, title: 'A', formerPeerBotIds: ['alpha', 'beta'] }]);
  const altered = saved(f);
  altered.meetings.at(-1).mergedFrom[1].participantCount--;
  assert.throws(() => normalizeDocument(altered), { code: 'MEETING_INVALID_INPUT' });
});

test('large group unions use the group-only limit, validate stored sources, and reject forged or unrelated requests atomically', async t => {
  const roster = Array.from({ length: LIMITS.groupParticipants + 1 }, (_, i) => ({ id: 'b' + i, name: 'B' + i }));
  const visible = roster.map(bot => bot.id);
  const f = await fixture(t, undefined, { getBots: () => roster, getSidebarDropBotIds: () => visible });
  const create = async (from, to, requestId) => (await f.service.create({ kind: 'group-chat', participantBotIds: visible.slice(from, to), requestId })).meetingId;
  const a = await create(0, 5, 'a'), b = await create(5, 10, 'b');
  const ordinary = (await make(f.service, 'ordinary', 'Meeting', visible.slice(0, 2))).meetingId;
  const operation = { sourceRoomId: a, targetRoomId: b, requestId: 'two-rooms' };
  const merged = (await f.service.mergeGroupChats(operation)).meetingId;
  assert.equal(f.service.view({ meetingId: merged }).meeting.participants.length, 10);
  await assert.rejects(make(f.service, 'meeting-10', 'Meeting', visible.slice(0, 10)), { code: 'MEETING_INVALID_MEMBERS' });
  const max = await create(0, LIMITS.groupParticipants, 'max'), extra = await create(LIMITS.groupParticipants - 1, visible.length, 'extra');
  const before = saved(f);
  await assert.rejects(f.service.mergeGroupChats({ ...operation, sourceRoomId: max, targetRoomId: extra, requestId: 'too-many' }),
    { code: 'MEETING_INVALID_MEMBERS' });
  await assert.rejects(f.service.mergeGroupChats({ ...operation, sourceRoomId: ordinary, requestId: 'wrong-kind' }), { code: 'GROUP_DROP_NOT_GROUP' });
  await assert.rejects(f.service.mergeGroupChats({ ...operation, sourceRoomId: b, requestId: 'itself' }), { code: 'GROUP_MERGE_SAME_ROOM' });
  await assert.rejects(f.service.mergeGroupChats({ ...operation, participantBotIds: ['forged'] }), { code: 'MEETING_INVALID_INPUT' });
  const corrupt = copy(before);
  corrupt.meetings.find(room => room.id === merged).mergedFrom[0].roomId = merged;
  assert.throws(() => normalizeDocument(corrupt), { code: 'MEETING_INVALID_INPUT' });
  const another = copy(before);
  another.meetings.find(room => room.id === merged).mergedFrom[0].roomId = ordinary;
  assert.throws(() => normalizeDocument(another), { code: 'MEETING_INVALID_INPUT' });
  assert.deepEqual(await f.service.mergeGroupChats({ ...operation, requestId: 'never-applied', verifyOnly: true }), { outcome: 'absent' });
  assert.deepEqual(saved(f), before);
});

test('merge rechecks personal scope after yielding and reconciles an interrupted publish by its original request', async t => {
  let visible = ['alpha', 'beta', 'other'];
  const f = await fixture(t, undefined, { getSidebarDropBotIds: () => visible });
  const left = await f.service.groupDrop({ targetBotId: 'alpha', sourceBotId: 'beta', requestId: 'left' });
  const right = await f.service.groupDrop({ targetBotId: 'other', sourceBotId: 'beta', requestId: 'right' });
  const request = { sourceRoomId: left.meetingId, targetRoomId: right.meetingId, requestId: 'unique-merge' };
  const inFlight = f.service.mergeGroupChats(request);
  visible = [];
  await assert.rejects(inFlight, { code: 'GROUP_DROP_SCOPE' });
  assert.deepEqual(await f.service.mergeGroupChats({ ...request, verifyOnly: true }), { outcome: 'absent' });
  visible = ['alpha', 'beta', 'other'];
  const dir = fs.statSync(f.home), original = fs.fsyncSync;
  let failures = 0;
  try {
    fs.fsyncSync = fd => {
      const stat = fs.fstatSync(fd);
      if (stat.dev === dir.dev && stat.ino === dir.ino && failures < 2) {
        failures++;
        throw Object.assign(new Error('owned simulated sync fault'), { code: 'EIO' });
      }
      return original(fd);
    };
    assert.deepEqual(await f.service.mergeGroupChats(request), { outcome: 'unknown', requestId: request.requestId });
  } finally { fs.fsyncSync = original; }
  assert.equal(failures, 2);
  await f.reopen();
  const receipt = await f.service.mergeGroupChats({ ...request, verifyOnly: true });
  assert(receipt.meetingId);
  assert.deepEqual(await f.service.mergeGroupChats(request), receipt);
  assert.equal(f.service.state().groupChats.length, 3);
  assert.equal(f.host.calls.length, 0);
});

test('a group-eligible remote Bot remains ineligible for meetings and an offline turn preserves membership', async t => {
  const visible = ['alpha', 'beta'];
  const f = await fixture(t, input => {
    if (input.bot.id === 'beta') throw Object.assign(new Error('SECRET_ENDPOINT'), { code: 'REMOTE_DISCONNECTED' });
    return { text: 'local reply' };
  }, { getSidebarDropBotIds: () => visible });
  Object.assign(f.host.bots[1], { executionLocation: 'node', nodeHostId: 'node-beta',
    unsupportedReason: '会议暂不支持远端 Bot', groupChatUnsupportedReason: '' });
  const entry = f.service.state().bots.find(bot => bot.id === 'beta');
  assert(entry.unsupportedReason);
  assert.equal(entry.groupChatUnsupportedReason, '');
  await assert.rejects(make(f.service, 'ordinary', 'Meeting', visible), { code: 'MEETING_EXECUTOR_UNSUPPORTED' });
  const { meetingId } = await f.service.groupDrop({ sourceBotId: 'beta', targetBotId: 'alpha', requestId: 'group' });
  const result = await f.service.wait(send(f.service, meetingId).runId);
  assert.equal(result.status, 'failed');
  assert.match(result.error, /远端节点未连接/);
  assert.doesNotMatch(JSON.stringify(f.service.view({ meetingId })), /SECRET_ENDPOINT/);
  assert.deepEqual(f.service.view({ meetingId }).messages.map(message => message.text), ['QUESTION', 'local reply']);
  assert.deepEqual(f.host.calls.map(call => [call.bot.id, call.roomKind]), [['alpha', 'group-chat'], ['beta', 'group-chat']]);
  await f.reopen();
  assert.deepEqual(f.service.view({ meetingId }).meeting.participantBotIds, visible);
});

test('dissolveGroupChat removes standalone chats, preserves mergedFrom lineage via tombstones, and prunes obsolete tombstones', async t => {
  const visible = ['alpha', 'beta', 'other'];
  const f = await fixture(t, undefined, { getSidebarDropBotIds: () => visible });
  const formal = (await make(f.service, 'formal', 'Formal Meeting', ['alpha', 'beta'])).meetingId;
  await assert.rejects(f.service.dissolveGroupChat({ meetingId: formal, requestId: 'reject-formal' }), { code: 'GROUP_DISSOLVE_NOT_GROUP' });

  const standalone = (await f.service.groupDrop({ sourceBotId: 'beta', targetBotId: 'alpha', requestId: 'drop-standalone' })).meetingId;
  assert.equal((await f.service.wait(send(f.service, standalone, 'hi-standalone', 'Standalone turn').runId)).status, 'done');
  const gone = await f.service.dissolveGroupChat({ meetingId: standalone, requestId: 'dissolve-standalone' });
  assert.equal(gone.ok, true);
  assert.equal(gone.dissolved, true);
  assert.equal(gone.duplicate, false);
  assert.equal(f.service.state().groupChats.some(room => room.id === standalone), false);
  assert.throws(() => f.service.view({ meetingId: standalone }), { code: 'MEETING_NOT_FOUND' });
  const retry = await f.service.dissolveGroupChat({ meetingId: standalone, requestId: 'dissolve-standalone-retry' });
  assert.equal(retry.dissolved, true);
  assert.equal(retry.duplicate, true);
  assert.deepEqual(await f.service.dissolveGroupChat({ meetingId: standalone, requestId: 'check-gone', verifyOnly: true }),
    { ok: true, outcome: 'confirmed', meetingId: standalone, dissolved: true });

  const parentA = (await f.service.create({ kind: 'group-chat', title: 'Parent A', participantBotIds: ['alpha', 'beta'], requestId: 'pa' })).meetingId;
  await f.service.groupDrop({ meetingId: parentA, sourceBotId: 'other', requestId: 'pa-join' });
  const parentB = (await f.service.create({ kind: 'group-chat', title: 'Parent B', participantBotIds: ['alpha', 'other'], requestId: 'pb' })).meetingId;
  const child = (await f.service.mergeGroupChats({ targetRoomId: parentA, sourceRoomId: parentB, requestId: 'merge-ab' })).meetingId;

  const dissolvedParent = await f.service.dissolveGroupChat({ meetingId: parentA, requestId: 'dissolve-pa' });
  assert.equal(dissolvedParent.dissolved, true);
  assert.deepEqual(f.service.state().groupChats.map(r => r.id).sort(), [child, parentB].sort());
  assert.throws(() => f.service.view({ meetingId: parentA }), { code: 'MEETING_NOT_FOUND' });
  await f.reopen();
  assert.equal(f.service.view({ meetingId: child }).meeting.sourceGroups.length, 2);

  await f.service.dissolveGroupChat({ meetingId: child, requestId: 'dissolve-child' });
  await f.reopen();
  assert.deepEqual(saved(f).meetings.filter(m => m.id === parentA || m.id === child), []);
  assert.deepEqual(f.service.state().groupChats.map(r => r.id), [parentB]);
});
