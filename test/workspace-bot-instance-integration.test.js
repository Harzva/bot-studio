'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { openOrgWorkspaceService } = require('../src/org-workspace-service');

const tick = () => new Promise(resolve => setImmediate(resolve));
const wire = request => request.messages.map(item => item.content).join('\n');
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function templates() {
  return [{ id: 'brain', name: 'Harvis', persona: 'BRAIN_CLASS_PERSONA' },
    { id: 'analyst', name: 'Class analyst', persona: 'CLASS_ANALYST_DEFAULT', model: 'class-model', providerId: 'main-api',
      harness: 'legacy', temperature: 0.3, executionLocation: 'local', agent: null,
      skills: [{ id: 'class-skill', name: 'Class private skill', desc: 'CLASS_PRIVATE_SKILL' }],
      messages: [{ role: 'user', text: 'CLASS_PRIVATE_CHAT' }], summary: { text: 'CLASS_PRIVATE_SUMMARY' },
      files: [{ name: 'private.txt', text: 'CLASS_PRIVATE_FILE' }],
      memory: { profile: 'CLASS_PRIVATE_MEMORY', journal: ['CLASS_PRIVATE_JOURNAL'] }, apiKey: 'CLASS_PRIVATE_KEY' },
    { id: 'reviewer', name: 'Reviewer', persona: 'REVIEWER_CLASS_PERSONA', model: 'review-model', harness: 'legacy' }];
}
async function fixture(t, executor = async () => ({ text: 'OK' })) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-instance-integration-'));
  const host = { bots: templates(), calls: [], pending: [] };
  const options = { home, getBots: () => host.bots, getPrimaryBotId: () => 'brain',
    runText(input) { host.calls.push(input); return executor(input, host); } };
  let service = await openOrgWorkspaceService(options);
  t.after(async () => {
    for (const pending of host.pending) pending.resolve({ text: 'TEST_CLEANUP' });
    await service.close(); fs.rmSync(home, { recursive: true, force: true });
  });
  return { home, host, get service() { return service; },
    async reopen() { await service.close(); service = await openOrgWorkspaceService(options); } };
}
function hold(input, host) {
  const gate = deferred(); host.pending.push(gate); gate.input = input; return gate.promise;
}
function create(f, name = 'A') {
  return f.service.createSpace({ name, leaderBotId: 'reviewer', memberBotIds: ['analyst', 'reviewer'] }).spaces.at(-1);
}
function scene(space, botId = 'analyst', mode = 'private') { return { spaceId: space.id, botId, mode }; }
function send(f, space, requestId, botId = 'analyst', mode = 'private') {
  return f.service.send({ ...scene(space, botId, mode), text: requestId, requestId });
}
function save(f, space, patch, caller) {
  const current = f.service.instance({ spaceId: space.id, botId: 'analyst' });
  return f.service.saveInstance({ spaceId: space.id, botId: 'analyst', expectedRevision: current.revision, patch }, caller);
}
function remember(f, space, id, kind = 'bot-space', extra = {}, botId = 'analyst') {
  return f.service.memory({ spaceId: space.id, botId,
    command: { type: 'remember', record: { id, kind, text: id + '_MEMORY', ...extra } } });
}
async function done(f, run) {
  const result = await f.service.wait(run.runId);
  assert.equal(result.status, 'done', result.error || 'Expected a completed workspace run');
  return result;
}

test('workspace instances independently consume settings and explicit skills, keep class private data out and survive restart', async t => {
  const f = await fixture(t), a = create(f, 'A'), b = create(f, 'B');
  const originalClass = JSON.stringify(f.host.bots), firstA = f.service.instance({ spaceId: a.id, botId: 'analyst' });
  const firstB = f.service.instance({ spaceId: b.id, botId: 'analyst' });
  assert.notEqual(firstA.instanceId, firstB.instanceId); assert.deepEqual(firstA.profile.skills, []);
  const aSkill = [{ id: 'a-evidence', name: 'A evidence', desc: 'A_SKILL_ONLY: validate the source.' }];
  const bSkill = [{ id: 'b-evidence', name: 'B evidence', desc: 'B_SKILL_ONLY: verify the timeframe.' }];
  const savedA = save(f, a, { name: 'A analyst', persona: 'A_PERSONA_ONLY', role: 'A_ROLE_ONLY', style: 'A_STYLE_ONLY',
    model: 'a-model', temperature: 0.1, skills: aSkill });
  const savedB = save(f, b, { name: 'B analyst', persona: 'B_PERSONA_ONLY', role: 'B_ROLE_ONLY', style: 'B_STYLE_ONLY',
    model: 'b-model', temperature: 0.9, skills: bSkill });
  assert.equal(JSON.stringify(f.host.bots), originalClass);
  assert.deepEqual(f.service.effectiveBot(a.id, 'analyst').skills, aSkill);
  assert.deepEqual(f.service.effectiveBot(b.id, 'analyst').skills, bSkill);
  for (const [space, marker, excluded, skills, model] of [[a, 'A_', 'B_', aSkill, 'a-model'], [b, 'B_', 'A_', bSkill, 'b-model']]) {
    const run = send(f, space, 'request_' + space.name); await done(f, run);
    const input = f.host.calls.at(-1), text = wire(input);
    assert.match(text, new RegExp(marker + 'PERSONA_ONLY')); assert.match(text, new RegExp(marker + 'ROLE_ONLY'));
    assert.match(text, new RegExp(marker + 'STYLE_ONLY')); assert.match(text, new RegExp(marker + 'SKILL_ONLY'));
    assert.doesNotMatch(text, new RegExp(excluded + '(?:PERSONA|ROLE|STYLE|SKILL)_ONLY'));
    assert.doesNotMatch(text, /CLASS_PRIVATE_|BRAIN_CLASS_PERSONA|REVIEWER_CLASS_PERSONA/);
    assert.equal(input.bot.model, model); assert.deepEqual(input.bot.skills, skills);
    assert.equal(input.bot.id, 'analyst'); assert.equal(input.bot.orgSpaceId, space.id);
    assert.deepEqual(input.bot.memory, { profile: '', journal: [] }); assert.deepEqual(input.bot.messages, []);
    assert.deepEqual(input.bot.files, []); assert.equal(input.bot.summary, null);
  }
  f.host.bots[1].persona = 'NEW_CLASS_DEFAULT'; f.host.bots[1].model = 'new-class-model';
  f.host.bots[1].skills = [{ id: 'new-class', name: 'New class', desc: 'NEW_CLASS_SKILL' }];
  await f.reopen();
  assert.deepEqual(f.service.instance({ spaceId: a.id, botId: 'analyst' }), savedA);
  assert.deepEqual(f.service.instance({ spaceId: b.id, botId: 'analyst' }), savedB);
  assert.equal(f.service.effectiveBot(a.id, 'analyst').persona, 'A_PERSONA_ONLY');
  const run = send(f, a, 'after_restart'); await done(f, run);
  assert.match(wire(f.host.calls.at(-1)), /A_SKILL_ONLY/); assert.doesNotMatch(wire(f.host.calls.at(-1)), /NEW_CLASS_/);
  const visibleA = f.service.state().instances.find(item => item.instanceId === firstA.instanceId);
  assert.equal(visibleA.name, 'A analyst'); assert.equal(visibleA.model, 'a-model');
});

test('frozen API instance continues through later class CLI or Node changes while newly joined instances never silently fall back', async t => {
  const f = await fixture(t, hold), a = create(f, 'A');
  const before = f.service.instance({ spaceId: a.id, botId: 'analyst' });
  assert.equal(before.execution.kind, 'api');
  const pending = send(f, a, 'old_api_running'); await tick(); const oldRequest = f.host.calls[0];
  f.host.bots[1].agent = { id: 'codex', transport: 'cli', auth: 'CLI_PRIVATE_AUTH' };
  f.host.bots[1].workspaceBinding = { installationId: 'CLI_PRIVATE_INSTALL', login: 'CLI_PRIVATE_LOGIN' };
  assert.doesNotThrow(() => oldRequest.beforeModel()); assert.equal(oldRequest.signal.aborted, false);
  f.host.pending[0].resolve({ text: 'OLD_API_COMPLETED' });
  assert.equal((await f.service.wait(pending.runId)).status, 'done');
  assert.equal(f.service.effectiveBot(a.id, 'analyst').agent, null);
  const native = create(f, 'Native new space'), nativeRecord = f.service.instance({ spaceId: native.id, botId: 'analyst' });
  assert.equal(nativeRecord.execution.kind, 'native'); assert.equal(nativeRecord.execution.agentId, 'codex');
  assert.doesNotMatch(JSON.stringify(nativeRecord), /CLI_PRIVATE_|workspaceBinding|auth|login|installationId/);
  assert.throws(() => send(f, native, 'native_must_not_fallback'), { code: 'ORG_EXECUTOR_UNSUPPORTED' });
  f.host.bots[1].executionLocation = 'node'; f.host.bots[1].nodeHostId = 'host:node-one';
  const node = create(f, 'Node new space'), nodeRecord = f.service.instance({ spaceId: node.id, botId: 'analyst' });
  assert.equal(nodeRecord.execution.kind, 'node'); assert.equal(nodeRecord.execution.nodeHostId, 'host:node-one');
  assert.throws(() => send(f, node, 'node_must_not_fallback'), { code: 'ORG_EXECUTOR_UNSUPPORTED' });
  const stillApi = f.service.effectiveBot(a.id, 'analyst');
  assert.equal(stillApi.executionLocation, 'local'); assert.equal(stillApi.agent, null); assert.equal(stillApi.nodeHostId, '');
  assert.equal(f.service.instance({ spaceId: a.id, botId: 'analyst' }).instanceId, before.instanceId);
  assert.equal(f.host.calls.length, 1); // Native/Node joins did not start the API executor.
  const again = send(f, a, 'api_after_class_became_node'); await tick();
  assert.equal(f.host.calls.length, 2); assert.equal(f.host.calls.at(-1).bot.agent, null);
  assert.equal(f.host.calls.at(-1).bot.executionLocation, 'local');
  assert.doesNotMatch(JSON.stringify(f.host.calls.at(-1).bot), /CLI_PRIVATE_/);
  f.host.pending.at(-1).resolve({ text: 'API_INSTANCE_STILL_WORKS' }); await done(f, again);
});

test('instance memory excludes global Bot memory and other spaces while preserving explicit shared grants after restart', async t => {
  const f = await fixture(t), a = create(f, 'A'), b = create(f, 'B');
  remember(f, a, 'GLOBAL_BOT_PRIVATE', 'bot');
  remember(f, a, 'A_INSTANCE_PRIVATE'); remember(f, b, 'B_INSTANCE_PRIVATE');
  remember(f, a, 'A_SPACE_SHARED', 'space', { readerBotIds: ['analyst', 'reviewer'], writerBotIds: ['analyst'] });
  remember(f, a, 'A_EXPLICIT_SHARED', 'shared', { readerBotIds: ['analyst', 'reviewer'],
    writerBotIds: ['analyst'], allowedOrgSpaceIds: [a.id] });
  const idsA = f.service.view(scene(a)).memories.map(item => item.id).sort();
  const idsB = f.service.view(scene(b)).memories.map(item => item.id).sort();
  assert.deepEqual(idsA, ['A_EXPLICIT_SHARED', 'A_INSTANCE_PRIVATE', 'A_SPACE_SHARED']);
  assert.deepEqual(idsB, ['B_INSTANCE_PRIVATE']);
  await f.reopen();
  const cases = [[a, 'analyst', 'private', /A_INSTANCE_PRIVATE_MEMORY/, /B_INSTANCE_PRIVATE|GLOBAL_BOT_PRIVATE|CLASS_PRIVATE_/],
    [b, 'analyst', 'private', /B_INSTANCE_PRIVATE_MEMORY/, /A_INSTANCE_PRIVATE|A_SPACE_SHARED|A_EXPLICIT_SHARED|GLOBAL_BOT_PRIVATE|CLASS_PRIVATE_/],
    [a, 'reviewer', 'private', /A_SPACE_SHARED_MEMORY/, /A_INSTANCE_PRIVATE|B_INSTANCE_PRIVATE|GLOBAL_BOT_PRIVATE|CLASS_PRIVATE_/],
    [a, 'analyst', 'group', /A_EXPLICIT_SHARED_MEMORY/, /A_INSTANCE_PRIVATE|B_INSTANCE_PRIVATE|GLOBAL_BOT_PRIVATE|CLASS_PRIVATE_/]];
  for (let index = 0; index < cases.length; index++) {
    const [space, botId, mode, included, excluded] = cases[index];
    const run = send(f, space, 'memory_case_' + index, botId, mode); await done(f, run);
    const request = wire(f.host.calls.at(-1)); assert.match(request, included); assert.doesNotMatch(request, excluded);
  }
});

test('self instance edit publishes one committed receipt, cancels its other old turns and keeps cross-space or other-Bot work alive', async t => {
  const f = await fixture(t, hold), a = create(f, 'A'), b = create(f, 'B');
  const own = send(f, a, 'a_self'), otherTurn = send(f, a, 'a_group', 'analyst', 'group');
  const crossSpace = send(f, b, 'b_analyst'), otherBot = send(f, a, 'a_reviewer', 'reviewer');
  await tick(); assert.equal(f.host.calls.length, 4);
  const ownRequest = f.host.calls.find(input => input.runId === own.runId);
  const otherRequest = f.host.calls.find(input => input.runId === otherTurn.runId);
  const crossRequest = f.host.calls.find(input => input.runId === crossSpace.runId);
  const otherBotRequest = f.host.calls.find(input => input.runId === otherBot.runId);
  const saved = save(f, a, { persona: 'NEXT_TURN_ONLY' }, { runId: own.runId }); assert.equal(saved.revision, 2);
  await tick();
  assert.equal(ownRequest.signal.aborted, true); assert.equal(otherRequest.signal.aborted, true);
  assert.equal(crossRequest.signal.aborted, false); assert.equal(otherBotRequest.signal.aborted, false);
  assert.throws(() => ownRequest.beforeModel(), { code: 'ORG_CANCELLED' });
  assert.doesNotThrow(() => crossRequest.beforeModel()); assert.doesNotThrow(() => otherBotRequest.beforeModel());
  assert.throws(() => send(f, a, 'no_new_before_real_old_exit'), { code: 'ORG_CONVERSATION_BUSY' });
  const receiptBeforeExit = f.service.view(scene(a)).messages.filter(item => item.role === 'assistant');
  assert.equal(receiptBeforeExit.length, 1); assert.match(receiptBeforeExit[0].text, /实例配置已保存.*v2/);
  for (const gate of f.host.pending) gate.resolve({ text: gate.input.runId === own.runId ? 'STALE_SELF_OUTPUT' :
    gate.input.runId === otherTurn.runId ? 'STALE_OTHER_TURN' : gate.input.runId === crossSpace.runId ? 'B_VALID_OUTPUT' : 'REVIEWER_VALID_OUTPUT' });
  assert.equal((await f.service.wait(own.runId)).status, 'done');
  assert.equal((await f.service.wait(otherTurn.runId)).status, 'cancelled');
  assert.equal((await f.service.wait(crossSpace.runId)).status, 'done');
  assert.equal((await f.service.wait(otherBot.runId)).status, 'done');
  const finalOwn = f.service.view(scene(a)).messages.filter(item => item.role === 'assistant'); assert.equal(finalOwn.length, 1);
  assert.doesNotMatch(JSON.stringify(f.service.view(scene(a))), /STALE_SELF_OUTPUT|STALE_OTHER_TURN/);
  assert.match(JSON.stringify(f.service.view(scene(b))), /B_VALID_OUTPUT/);
  assert.match(JSON.stringify(f.service.view(scene(a, 'reviewer'))), /REVIEWER_VALID_OUTPUT/);
});

test('a leader editing another instance preserves its own pending turn while only the edited instance is cancelled', async t => {
  const f = await fixture(t, hold), a = create(f, 'A'), b = create(f, 'B');
  const leader = send(f, a, 'leader_configures_member', 'reviewer'), target = send(f, a, 'target_old_request');
  const elsewhere = send(f, b, 'same_class_other_space'); await tick();
  const leaderRequest = f.host.calls.find(input => input.runId === leader.runId);
  const targetRequest = f.host.calls.find(input => input.runId === target.runId);
  const elsewhereRequest = f.host.calls.find(input => input.runId === elsewhere.runId);
  save(f, a, { name: 'Optimized A only' }, { runId: leader.runId });
  assert.equal(leaderRequest.signal.aborted, false); assert.equal(targetRequest.signal.aborted, true);
  assert.equal(elsewhereRequest.signal.aborted, false); assert.doesNotThrow(() => leaderRequest.beforeModel());
  assert.deepEqual(f.service.view(scene(a, 'reviewer')).messages.filter(item => item.role === 'assistant'), []);
  for (const gate of f.host.pending) gate.resolve({ text: gate.input.runId === target.runId ? 'TARGET_OLD_OUTPUT' :
    gate.input.runId === leader.runId ? 'LEADER_CONFIRMED_CONFIGURATION' : 'OTHER_SPACE_COMPLETED' });
  assert.equal((await f.service.wait(leader.runId)).status, 'done');
  assert.equal((await f.service.wait(target.runId)).status, 'cancelled');
  assert.equal((await f.service.wait(elsewhere.runId)).status, 'done');
  assert.match(JSON.stringify(f.service.view(scene(a, 'reviewer'))), /LEADER_CONFIRMED_CONFIGURATION/);
  assert.doesNotMatch(JSON.stringify(f.service.view(scene(a))), /TARGET_OLD_OUTPUT/);
  assert.equal(f.service.effectiveBot(b.id, 'analyst').name, 'Class analyst');
});
