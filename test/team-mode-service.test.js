'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openOrgWorkspaceService } = require('../src/org-workspace-service');
const { openTeamModeService, FILE_NAME } = require('../src/team-mode-service');

const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
  let resolve;
  const promise = new Promise(yes => { resolve = yes; });
  return { promise, resolve };
}
async function fixture(t, runText = async () => ({ text: 'ACTUAL_NATIVE_OUTPUT' })) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-team-native-'));
  const host = { bots: [{ id: 'brain', name: 'Brain', persona: 'BRAIN_PRIVATE' },
    { id: 'worker', name: 'Worker Bot', persona: 'WORKER_PERSONA', model: 'fixture-model', providerId: 'fixture',
      messages: [{ role: 'user', text: 'LEGACY_PRIVATE_CHAT' }], memory: { profile: 'LEGACY_MEMORY' }, files: [{ text: 'LEGACY_FILE' }] },
    { id: 'other', name: 'Other Bot', persona: 'OTHER_PERSONA' }], calls: [], notifications: 0 };
  const org = await openOrgWorkspaceService({ home: path.join(root, 'org'), getBots: () => host.bots,
    getPrimaryBotId: () => 'brain', runText: async input => { host.calls.push(input); return runText(input); } });
  const space = org.createSpace({ name: '工程', leaderBotId: 'worker', memberBotIds: ['worker', 'other'] }).spaces.at(-1);
  const elsewhere = org.createSpace({ name: '别处', leaderBotId: 'worker', memberBotIds: ['worker', 'other'] }).spaces.at(-1);
  const home = path.join(root, 'team');
  const options = { home, getOrgService: async () => org, onChanged: () => host.notifications++ };
  let service = await openTeamModeService(options);
  const f = { root, home, org, host, space, elsewhere, options, get team() { return service; },
    async reopen() { await service.close(); service = await openTeamModeService(options); return service; } };
  t.after(async () => { await service.close(); await org.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return f;
}
async function save(f, botId = 'worker', mode = 'human', name = '员工王') {
  return f.team.saveEmployee({ botId, mode, name, expectedRevision: (await f.team.state()).revision });
}
function create(f, title = '任务', extra = {}) {
  return f.team.taskCreate({ spaceId: f.space.id, title, description: '在工程空间执行', assigneeBotId: 'worker', ...extra });
}
async function until(f, id, status) {
  for (let count = 0; count < 40; count++) {
    const task = (await f.team.state()).tasks.find(task => task.id === id);
    if (task.status === status) return task;
    await tick();
  }
  assert.fail('Task did not reach ' + status);
}
function remember(f, space, id, text, kind = 'bot-space', botId = 'worker') {
  f.org.memory({ spaceId: space.id, botId, command: { type: 'remember', record: { id, kind, text } } });
}

test('sidecar associates only real native Bots, preserves revision and private files without copying legacy identities', async t => {
  const f = await fixture(t);
  const initial = await f.team.state();
  assert.equal(initial.revision, 0);
  assert.deepEqual(initial.employees, []);
  assert.equal(initial.organization.spaces.length, 2);
  await assert.rejects(f.team.saveEmployee({ botId: 'invented', name: '假员工', mode: 'ai', expectedRevision: 0 }), { code: 'TEAM_BOT_UNAVAILABLE' });
  await save(f);
  await assert.rejects(f.team.saveEmployee({ botId: 'other', name: '另一员工', mode: 'human', expectedRevision: 0 }), { code: 'TEAM_REVISION_CONFLICT' });
  assert.equal(fs.statSync(f.home).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(f.home, FILE_NAME)).mode & 0o777, 0o600);
  assert.doesNotMatch(fs.readFileSync(path.join(f.home, FILE_NAME), 'utf8'), /LEGACY_|PERSONA|BRAIN_PRIVATE/);
  await assert.rejects(openTeamModeService(f.options), { code: 'NODE_HOME_LOCKED' });
  await f.reopen();
  assert.deepEqual((await f.team.state()).employees, [{ botId: 'worker', name: '员工王', mode: 'human', available: true, unavailableReason: '' }]);
  assert.equal(f.host.calls.length, 0);
});

test('human claiming and pure human group messages never execute a model or forge an AI identity', async t => {
  const f = await fixture(t); await save(f);
  const task = await create(f, '手动完成');
  assert.equal(task.status, 'claimed');
  const human = { spaceId: f.space.id, botId: 'worker', text: '真人交办', requestId: 'human_one' };
  const receipt = await f.team.postMessage(human);
  assert.deepEqual(await f.team.postMessage(human), { ...receipt, duplicate: true });
  await assert.rejects(f.team.postMessage({ ...human, role: 'assistant' }), { code: 'TEAM_INVALID_INPUT' });
  const view = f.org.view({ spaceId: f.space.id, botId: 'worker', mode: 'group' });
  assert.deepEqual(view.messages.map(message => [message.role, message.speakerBotId, message.text]), [['user', null, '真人交办']]);
  await assert.rejects(f.team.chatSend({ ...human, requestId: 'not_ai' }), { code: 'TEAM_HUMAN_MODE' });
  assert.equal((await f.team.taskComplete({ taskId: task.id, result: '人工成果' })).status, 'done');
  assert.equal(f.host.calls.length, 0);
});

test('AI handoff uses scoped native private execution and projects only the matching real assistant output', async t => {
  const f = await fixture(t);
  remember(f, f.space, 'engineering', 'ENGINEERING_PRIVATE');
  remember(f, f.elsewhere, 'elsewhere', 'ELSEWHERE_SECRET');
  remember(f, f.space, 'other_private', 'OTHER_PRIVATE', 'bot-space', 'other');
  await save(f, 'worker', 'ai');
  const created = await create(f, '原生隔离任务');
  assert.equal(created.status, 'running');
  const review = await until(f, created.id, 'review');
  assert.equal(review.result, 'ACTUAL_NATIVE_OUTPUT');
  assert.equal(f.host.calls.length, 1);
  const call = f.host.calls[0], context = call.messages.map(message => message.content).join('\n');
  assert.deepEqual(call.scope, { botId: 'worker', orgSpaceId: f.space.id, mode: 'private', conversationId: 'private:' + f.space.id + ':worker' });
  assert.match(context, /ENGINEERING_PRIVATE|原生隔离任务/);
  assert.doesNotMatch(context, /ELSEWHERE_SECRET|OTHER_PRIVATE|OTHER_PERSONA|BRAIN_PRIVATE|LEGACY_/);
  assert.doesNotMatch(fs.readFileSync(path.join(f.home, FILE_NAME), 'utf8'), /ACTUAL_NATIVE_OUTPUT/);
  assert.deepEqual(f.org.view({ spaceId: f.space.id, botId: 'worker', mode: 'group' }).messages, []);
  await assert.rejects(f.team.taskComplete({ taskId: created.id, shareResult: true }), { code: 'TEAM_SHARE_REQUIRES_RESULT' });
  await assert.rejects(f.team.taskComplete({ taskId: created.id, shareResult: true, result: '长'.repeat(8001) }), { code: 'TEAM_SHARE_REQUIRES_RESULT' });
  const done = await f.team.taskComplete({ taskId: created.id });
  assert.equal(done.result, 'ACTUAL_NATIVE_OUTPUT');
  assert.equal(done.sharedMemoryId, null);
  assert(!f.org.view({ spaceId: f.space.id, botId: 'other', mode: 'group' }).memories.some(item => item.text === 'ACTUAL_NATIVE_OUTPUT'));
  const manual = await create(f, '另一个手动成果', { assigneeBotId: null });
  await save(f, 'other');
  await f.team.taskClaim({ taskId: manual.id, botId: 'other', as: 'human' });
  const shared = await f.team.taskComplete({ taskId: manual.id, shareResult: true, result: '明确选择的团队摘要' });
  assert(shared.sharedMemoryId);
  assert(f.org.view({ spaceId: f.space.id, botId: 'worker', mode: 'group' }).memories.some(item => item.id === shared.sharedMemoryId && item.text === '明确选择的团队摘要'));
});

test('same employee is serial across spaces; stopping a queued task does not cancel another task', async t => {
  const runs = [];
  const f = await fixture(t, input => { const pending = deferred(); runs.push({ input, ...pending }); return pending.promise; });
  await save(f, 'worker', 'ai');
  const first = await create(f, '第一项'); await tick();
  const second = await create(f, '第二项', { spaceId: f.elsewhere.id });
  const third = await create(f, '第三项', { spaceId: f.elsewhere.id });
  assert.equal(second.status, 'claimed'); assert.equal(third.status, 'claimed'); assert.equal(f.host.calls.length, 1);
  await f.team.taskStop({ taskId: second.id });
  assert.equal(runs[0].input.signal.aborted, false);
  await assert.rejects(f.team.taskRun({ taskId: third.id }), { code: 'TEAM_BOT_BUSY' });
  runs[0].resolve({ text: 'FIRST' });
  await until(f, first.id, 'review'); await until(f, third.id, 'running'); await tick();
  assert.equal(runs.length, 2); assert.equal(runs[1].input.scope.orgSpaceId, f.elsewhere.id);
  runs[1].resolve({ text: 'THIRD' });
  await until(f, third.id, 'review');
  assert.equal((await f.team.state()).tasks.find(task => task.id === second.id).operatorType, 'human');
});

test('switching to human cancels native work and invalidates late output without automatically replaying it', async t => {
  const pending = deferred();
  const f = await fixture(t, () => pending.promise); await save(f, 'worker', 'ai');
  const task = await create(f); await tick();
  const savedRun = task.runId;
  await save(f, 'worker', 'human');
  assert.equal(f.host.calls[0].signal.aborted, true);
  await assert.rejects(f.team.taskRun({ taskId: task.id }), { code: 'TEAM_BOT_BUSY' });
  pending.resolve({ text: 'LATE_PRIVATE_OUTPUT' });
  await tick(); await tick();
  const stopped = (await f.team.state()).tasks.find(item => item.id === task.id);
  assert.equal(stopped.status, 'claimed'); assert.equal(stopped.result, ''); assert.equal(stopped.requestId, null);
  assert.equal((await f.org.wait(savedRun)).status, 'cancelled');
  assert(!f.org.view({ spaceId: f.space.id, botId: 'worker', mode: 'private' }).messages.some(message => message.text === 'LATE_PRIVATE_OUTPUT'));
  assert.equal(f.host.calls.length, 1);
});

test('taskStop blocks a late result and keeps the employee queue busy until its native execution actually exits', async t => {
  const pending = deferred();
  const f = await fixture(t, () => pending.promise); await save(f, 'worker', 'ai');
  const task = await create(f); await tick();
  const expected = {spaceId: task.spaceId, assigneeBotId: task.assigneeBotId, status: task.status, runId: task.runId, updatedAt: task.updatedAt};
  await assert.rejects(f.team.taskStop({taskId: task.id, expected: {...expected, spaceId: f.elsewhere.id}}), {code:'TEAM_TASK_CONFLICT'});
  await assert.rejects(f.team.taskStop({taskId: task.id, expected: {...expected, runId: 'previous_run'}}), {code:'TEAM_TASK_CONFLICT'});
  assert.equal((await f.team.state()).tasks[0].status, 'running');
  const receipt = await f.team.taskStop({taskId: task.id, expected});
  assert.equal(receipt.status, 'claimed');
  assert.equal(receipt.operatorType, 'human');
  await assert.rejects(f.team.taskRun({ taskId: task.id }), { code: 'TEAM_BOT_BUSY' });
  pending.resolve({ text: 'STOPPED_RESULT' }); await tick(); await tick();
  assert.equal((await f.team.state()).tasks[0].status, 'claimed');
  assert.equal((await f.team.state()).tasks[0].result, '');
  assert.equal(f.host.calls.length, 1);
});

test('group AI replies share the employee execution gate, use real native group scope and cancel on human handoff', async t => {
  const pending = deferred();
  const f = await fixture(t, () => pending.promise); await save(f, 'worker', 'ai');
  remember(f, f.space, 'worker_private', 'NO_GROUP_PRIVATE');
  const input = { spaceId: f.space.id, botId: 'worker', text: 'AI群聊', requestId: 'group_one' };
  const receipt = await f.team.chatSend(input); await tick();
  assert.equal((await f.team.chatSend(input)).duplicate, true);
  await assert.rejects(f.team.chatSend({ ...input, text: '不同内容' }), { code: 'ORG_REQUEST_CONFLICT' });
  const queued = await create(f);
  assert.equal(queued.status, 'claimed'); assert.equal(f.host.calls.length, 1);
  assert.equal(f.host.calls[0].scope.mode, 'group');
  assert.doesNotMatch(f.host.calls[0].messages.map(message => message.content).join('\n'), /NO_GROUP_PRIVATE|LEGACY_/);
  await save(f, 'worker', 'human');
  pending.resolve({ text: 'LATE_GROUP' }); await tick(); await tick();
  assert.equal((await f.org.wait(receipt.runId)).status, 'cancelled');
  assert.deepEqual(f.org.view({ spaceId: f.space.id, botId: 'worker', mode: 'group' }).messages.map(message => message.role), ['user']);
  assert.equal((await f.team.state()).tasks.find(task => task.id === queued.id).operatorType, 'human');
});

test('membership/deletion and native configuration changes are authoritative; unsupported execution fails without fallback or auto retry', async t => {
  const f = await fixture(t); await save(f, 'worker', 'ai'); await save(f, 'brain', 'ai');
  await assert.rejects(create(f, '非成员', { assigneeBotId: 'brain' }), { code: 'TEAM_NOT_SPACE_MEMBER' });
  const isolated = f.org.createSpace({ name: '受限', leaderBotId: 'other', memberBotIds: ['other'] }).spaces.at(-1);
  await assert.rejects(f.team.chatSend({ spaceId: isolated.id, botId: 'worker', text: '越权', requestId: 'no_scope' }), { code: 'TEAM_NOT_SPACE_MEMBER' });
  f.host.bots[1].agent = { id: 'codex', transport: 'cli' };
  assert.equal((await f.team.state()).employees.find(employee => employee.botId === 'worker').available, true);
  const apiStillWorks = await create(f, '冻结API实例仍可用');
  await until(f, apiStillWorks.id, 'review');
  const native = f.org.createSpace({ name: '新CLI空间', leaderBotId: 'worker', memberBotIds: ['worker', 'other'] }).spaces.at(-1);
  const failed = await create(f, 'CLI不支持空间', { spaceId: native.id });
  assert.equal(failed.status, 'failed'); assert.equal(failed.errorCode, 'ORG_EXECUTOR_UNSUPPORTED');
  await assert.rejects(f.team.taskRun({ taskId: failed.id }), { code: 'ORG_EXECUTOR_UNSUPPORTED' });
  await save(f, 'worker', 'human'); await save(f, 'worker', 'ai');
  assert.equal((await f.team.state()).tasks.find(task => task.id === failed.id).status, 'failed');
  assert.equal(f.host.calls.length, 1);
  f.host.bots = f.host.bots.filter(bot => bot.id !== 'worker');
  await assert.rejects(f.team.chatSend({ spaceId: f.space.id, botId: 'worker', text: '已删Bot', requestId: 'deleted' }));
});

test('changing the actual space instance cancels its task and suppresses its stale output', async t => {
  const pending = deferred();
  const f = await fixture(t, () => pending.promise); await save(f, 'worker', 'ai');
  const task = await create(f); await tick();
  const instance = f.org.instance({ spaceId: f.space.id, botId: 'worker' });
  f.org.saveInstance({ spaceId: f.space.id, botId: 'worker', expectedRevision: instance.revision, patch: { model: 'changed-instance-model' } });
  assert.equal(f.host.calls[0].signal.aborted, true);
  pending.resolve({ text: 'STALE_CONFIGURATION_OUTPUT' });
  const failed = await until(f, task.id, 'failed');
  assert.equal(failed.result, '');
  assert(!f.org.view({ spaceId: f.space.id, botId: 'worker', mode: 'private' }).messages.some(message => message.text === 'STALE_CONFIGURATION_OUTPUT'));
});

test('native executor failure becomes an actionable task failure and manual retry is explicit', async t => {
  let attempts = 0;
  const f = await fixture(t, async () => { if (++attempts === 1) throw Object.assign(new Error('MODEL_NOT_CONFIGURED'), { code: 'NO_MODEL' }); return { text: 'REAL_RETRY' }; });
  await save(f, 'worker', 'ai');
  const task = await create(f); const failed = await until(f, task.id, 'failed');
  assert.match(failed.error, /MODEL_NOT_CONFIGURED/); assert.equal(failed.result, '');
  await save(f, 'worker', 'ai'); await tick(); assert.equal(attempts, 1);
  await f.team.taskRun({ taskId: task.id });
  assert.equal((await until(f, task.id, 'review')).result, 'REAL_RETRY'); assert.equal(attempts, 2);
});

test('editing an AI employee does not resume a human-owned task, and an explicitly cleared result stays cleared', async t => {
  const f = await fixture(t); await save(f, 'worker', 'ai');
  const aiTask = await create(f); await until(f, aiTask.id, 'review');
  const done = await f.team.taskComplete({ taskId: aiTask.id, result: '' });
  assert.equal(done.result, ''); assert.equal(done.outputMessageId, null);
  const manual = await create(f, '手动工作', { assigneeBotId: null });
  await f.team.taskClaim({ taskId: manual.id, botId: 'worker', as: 'human' });
  await save(f, 'worker', 'ai', '新显示名'); await tick();
  const state = await f.team.state();
  assert.equal(state.tasks.find(task => task.id === manual.id).operatorType, 'human');
  assert.equal(state.tasks.find(task => task.id === manual.id).status, 'claimed');
  assert.equal(f.host.calls.length, 1);
});

test('restart marks unfinished persisted runs interrupted and never replays a model call', async t => {
  const f = await fixture(t); await save(f);
  const task = await create(f); await f.team.close();
  const file = path.join(f.home, FILE_NAME), raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  raw.tasks[0].status = 'running'; raw.tasks[0].operatorType = 'ai'; raw.tasks[0].requestId = 'interrupted_request';
  fs.writeFileSync(file, JSON.stringify(raw), { mode: 0o600 });
  await f.reopen();
  const recovered = (await f.team.state()).tasks.find(item => item.id === task.id);
  assert.equal(recovered.status, 'failed'); assert.equal(recovered.errorCode, 'TEAM_INTERRUPTED');
  await save(f, 'worker', 'ai'); await tick(); assert.equal(f.host.calls.length, 0);
});

test('close aborts owned native runs, persists interruption and prevents late task updates without closing the shared org service', async t => {
  const pending = deferred();
  const f = await fixture(t, () => pending.promise); await save(f, 'worker', 'ai');
  const task = await create(f); await tick();
  const closing = f.team.close(); await tick();
  assert.equal(f.host.calls[0].signal.aborted, true);
  pending.resolve({ text: 'AFTER_CLOSE' }); await closing;
  await assert.rejects(f.team.state(), { code: 'TEAM_CLOSED' });
  assert.equal(f.org.state().spaces.length, 2);
  await f.reopen();
  const recovered = (await f.team.state()).tasks.find(item => item.id === task.id);
  assert.equal(recovered.status, 'failed'); assert.equal(recovered.errorCode, 'TEAM_INTERRUPTED'); assert.equal(recovered.result, '');
});

test('damaged documents are preserved rather than reset or restored from backup; unsafe writes fail closed', async t => {
  const f = await fixture(t); await save(f);
  await f.team.close();
  const file = path.join(f.home, FILE_NAME);
  fs.writeFileSync(file, '{broken', { mode: 0o600 });
  await assert.rejects(openTeamModeService(f.options));
  assert.equal(fs.readFileSync(file, 'utf8'), '{broken');
  // Restore the test fixture only, then create an unsafe backup to force a pre-write failure.
  fs.copyFileSync(file + '.bak', file); fs.chmodSync(file, 0o600); await f.reopen();
  fs.chmodSync(file + '.bak', 0o644);
  await assert.rejects(save(f, 'other'), { code: 'TEAM_RECOVERY_REQUIRED' });
  await assert.rejects(f.team.state(), { code: 'TEAM_RECOVERY_REQUIRED' });
  assert.equal(f.host.calls.length, 0);
});
