'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openOrgWorkspaceService } = require('../src/org-workspace-service');
const { createOrgWorkspaceExecutor } = require('../src/org-workspace-executor');
const { createAgentSettingsHost } = require('../src/agent-settings-host');
const { createToolPolicy, TOOLS } = require('../src/tools');
const { RSI_TOOL_NAMES } = require('../src/rsi-tools');
const copy = value => structuredClone(value);
const call = (name, args, id = name) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const reply = (name, args) => ({ message: { role: 'assistant', content: '', reasoning_content: 'PRIVATE_PROTOCOL_REASONING', tool_calls: [call(name, args)] } });
const done = () => ({ message: { role: 'assistant', content: 'TASK_COMPLETE' } });
const wire = request => request.messages.filter(message => message.role === 'system').map(message => message.content).join('\n');

async function fixture(t, engine, options = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-rsi-executor-')));
  let executor, sequence = 0, script = [], pluginRevision = null;
  const state = { primaryBotId: 'brain', bots: [{ id: 'brain', name: 'Brain' }, {
    id: 'worker', name: 'Worker', persona: 'BASE_PERSONA', model: 'fixture-model', providerId: 'fixture-api',
    temperature: 0.2, harness: engine, executionLocation: 'local', agent: null, toolsEnabled: false
  }] };
  const requests = [], approvals = [], events = [], dispatches = [], pluginCalls = [];
  const service = await openOrgWorkspaceService({ home: path.join(home, 'org'), enableRsi: true,
    getBots: () => state.bots, getPrimaryBotId: () => state.primaryBotId,
    runText: input => executor.runText({ ...input, onModelDispatch: async metadata => {
      dispatches.push(copy(metadata)); return input.onModelDispatch?.(metadata);
    } }) });
  const space = service.createSpace({ name: 'Synthetic task space', leaderBotId: 'worker', memberBotIds: ['worker'] }).spaces.at(-1);
  const pluginManager = {
    getCatalog: () => [],
    inspect: async args => { pluginCalls.push(['inspect', args]); return { revision: pluginRevision, plugins: [] }; },
    getConfiguration: async () => null,
    ensureConfiguration: async () => { throw new Error('No canonical plugin configuration should be rebuilt'); }
  };
  const settings = createAgentSettingsHost({ home, getState: () => state, commitState: () => ({ ok: true }),
    getOrganization: () => service.organizationSnapshot(), getWorkspaceService: async () => service, pluginManager });
  executor = createOrgWorkspaceExecutor({ rootDir: path.join(home, 'runtime'),
    getBot: id => state.bots.find(bot => bot.id === id), getEffectiveBot: service.effectiveBot,
    getEffectiveConfig: () => ({ profileId: 'fixture-api', source: 'fixture' }),
    apiSettings: bot => ({ apiKey: 'FIXTURE_KEY_NO_EXTERNAL_REQUEST', baseUrl: 'https://fixture.invalid/v1', model: bot.model, temperature: bot.temperature }),
    assertOpen() {}, prepareRuntime: args => settings.prepareWorkspaceRuntime(args),
    getSettingsDeps: (scope, ctx) => ({ ...settings.depsFor({ botId: scope.botId, spaceId: scope.orgSpaceId, mode: scope.mode }, ctx),
      approveTool: async request => {
        approvals.push({ ...request, signal: undefined });
        return options.approve ? options.approve(request) : { ok: true, approvalId: 'host-approval-' + approvals.length };
      } }),
    onToolEvent(event, context) { events.push(copy(event)); options.onEvent?.(event, context, f); },
    chatOnce: async request => {
      requests.push(copy({ ...request, signal: undefined }));
      assert(script.length, 'No unexpected extra model dispatch');
      const next = script.shift(); return typeof next === 'function' ? next(request) : next;
    } });
  const f = { home, state, service, space, requests, approvals, events, dispatches, pluginCalls,
    record: () => service.instance({ spaceId: space.id, botId: 'worker' }),
    setPluginRevision(value) { pluginRevision = value; },
    async run(replies) {
      script = replies.slice();
      const run = service.send({ spaceId: space.id, botId: 'worker', mode: 'private', requestId: 'task-' + ++sequence, text: 'ORIGINAL_TASK_' + sequence });
      const result = await service.wait(run.runId);
      return { ...result, runId: run.runId };
    } };
  t.after(async () => { try { await service.close(); } finally { fs.rmSync(home, { recursive: true, force: true }); } });
  return f;
}

test('static RSI tools are hidden without bound dependencies, including unrestricted global policy', () => {
  const policy = createToolPolicy({ messages: [{ role: 'user', content: 'fixture' }], callModel: async () => done() });
  assert(!policy.schemas.some(tool => RSI_TOOL_NAMES.includes(tool.function.name)));
  for (const name of RSI_TOOL_NAMES) {
    const tool = TOOLS.find(tool => tool.name === name);
    assert.equal(tool.delegatedSettings, true);
    assert.equal(tool.risk, name === 'rsi_inspect' ? 'safe' : 'confirm');
    assert.equal(tool.params.additionalProperties, false);
  }
});

for (const engine of ['dsh', 'pi', 'legacy']) {
  test(engine + ': real service and runtime refresh persona/skills after adapt and rollback in the same task', { timeout: 60000 }, async t => {
    const f = await fixture(t, engine);
    const result = await f.run([
      request => {
        assert.match(wire(request), /BASE_PERSONA/);
        assert(RSI_TOOL_NAMES.every(name => request.tools.some(tool => tool.function.name === name)));
        return reply('rsi_adapt', { actionId: 'adapt-first', expectedRevision: 1, reason: 'Need a reusable analysis method',
          set: { persona: 'ADAPTED_PERSONA' }, upsertSkills: [{ id: 'evidence', name: 'Evidence', desc: 'ADAPTED_SKILL_BODY' }] });
      },
      request => {
        assert.match(wire(request), /ADAPTED_PERSONA/); assert.match(wire(request), /ADAPTED_SKILL_BODY/);
        assert.doesNotMatch(wire(request), /BASE_PERSONA/);
        assert(request.messages.some(message => message.role === 'user' && message.content === 'ORIGINAL_TASK_1'));
        assert.equal(request.messages.find(message => message.role === 'assistant').reasoning_content, 'PRIVATE_PROTOCOL_REASONING');
        assert(request.messages.some(message => message.role === 'tool'));
        return reply('rsi_rollback', { actionId: 'rollback-first', expectedRevision: 2, sourceActionId: 'adapt-first', reason: 'Try the baseline again' });
      },
      request => {
        assert.match(wire(request), /BASE_PERSONA/); assert.doesNotMatch(wire(request), /ADAPTED_SKILL_BODY|ADAPTED_PERSONA/);
        return done();
      }
    ]);
    assert.equal(result.status, 'done', result.error);
    assert.equal(f.service.view({ spaceId: f.space.id, botId: 'worker', mode: 'private' }).messages.at(-1).text, 'TASK_COMPLETE');
    assert.equal(f.record().revision, 3); assert.equal(f.record().profile.persona, 'BASE_PERSONA');
    assert.deepEqual(f.approvals, []);
    assert.deepEqual(f.dispatches.map(item => item.bot.workspaceInstanceRevision), [1, 2, 3]);
    assert(f.pluginCalls.length > 3, 'Real canonical plugin guard runs across continuations');
    assert.deepEqual(f.service.rsiRun(result.runId).dispatches.map(item => item.revision), [1, 2, 3]);
  });

  test(engine + ': an external instance edit after a local RSI result still stops the task before another model call', { timeout: 60000 }, async t => {
    let changed = false;
    const f = await fixture(t, engine, { onEvent(event, _context, current) {
      if (!changed && event.type === 'result' && event.name === 'rsi_adapt' && event.ok) {
        changed = true;
        current.service.saveInstance({ spaceId: current.space.id, botId: 'worker', expectedRevision: current.record().revision,
          patch: { persona: 'EXTERNAL_CHANGE' } });
      }
    } });
    const result = await f.run([reply('rsi_adapt', { actionId: 'adapt-local', expectedRevision: 1, reason: 'Task adaptation', set: { persona: 'LOCAL_CHANGE' } })]);
    assert.equal(changed, true); assert.notEqual(result.status, 'done');
    assert.equal(f.requests.length, 1); assert.equal(f.record().profile.persona, 'EXTERNAL_CHANGE');
  });
}

test('a canonical plugin revision change is not accepted with an RSI instance continuation', { timeout: 60000 }, async t => {
  const f = await fixture(t, 'legacy', { onEvent(event, _context, current) {
    if (event.type === 'result' && event.name === 'rsi_adapt' && event.ok) current.setPluginRevision('external-plugin-revision');
  } });
  const result = await f.run([reply('rsi_adapt', { actionId: 'local', expectedRevision: 1, reason: 'Task adaptation', set: { persona: 'LOCAL' } })]);
  assert.equal(result.status, 'failed'); assert.equal(f.requests.length, 1);
  assert.match(result.error, /插件|配置/);
});

test('publish and adopt use approved exact material, while new instances stay unbound', { timeout: 60000 }, async t => {
  const f = await fixture(t, 'legacy');
  const first = await f.run([reply('rsi_adapt', { actionId: 'reusable-method', expectedRevision: 1, reason: 'Task needs this method',
    upsertSkills: [{ id: 'evidence', name: 'Evidence', desc: 'FULL_APPROVED_SKILL_BODY' }] }), done()]);
  assert.equal(first.status, 'done', first.error);
  f.service.recordRsiValidation({ runId: first.runId, dispatchIndex: 1, actionId: 'reusable-method', status: 'passed', validator: 'fixture-contract', cost: 1 });
  const shared = await f.run([
    reply('rsi_publish', { actionId: 'share-method', sourceActionId: 'reusable-method', expectedClassRevision: 0,
      skillIds: ['evidence'], taskFamilies: ['workspace-text'], reason: 'Verified reusable method' }),
    request => {
      assert.equal(f.approvals.length, 1); assert.equal(f.approvals[0].name, 'rsi_publish');
      assert.equal(f.approvals[0].args.skills[0].desc, 'FULL_APPROVED_SKILL_BODY');
      assert.match(f.approvals[0].args.materialDigest, /^[a-f0-9]{64}$/);
      const toolResult = JSON.parse(request.messages.filter(message => message.role === 'tool').at(-1).content);
      assert.equal(toolResult.ok, true, toolResult.error);
      return reply('rsi_adopt', { actionId: 'adopt-method', expectedRevision: 2, releaseActionId: 'share-method', reason: 'Applicable to this task family' });
    },
    request => {
      assert.equal(f.approvals.length, 2); assert.equal(f.approvals[1].name, 'rsi_adopt');
      assert.match(JSON.stringify(f.approvals[1].args.release), /FULL_APPROVED_SKILL_BODY/);
      assert.match(wire(request), /FULL_APPROVED_SKILL_BODY/); return done();
    }
  ]);
  assert.equal(shared.status, 'done', shared.error); assert.equal(f.record().sharedAssets.version, 1);
  const another = f.service.createSpace({ name: 'Unreviewed destination', leaderBotId: 'worker', memberBotIds: ['worker'] }).spaces.at(-1);
  assert.equal(f.service.instance({ spaceId: another.id, botId: 'worker' }).sharedAssets.version, 0);
});

test('denied sharing never invokes a publication or prompts again through generic tool approval', { timeout: 60000 }, async t => {
  const f = await fixture(t, 'legacy', { approve: () => ({ ok: false, reason: 'fixture-denial' }) });
  const first = await f.run([reply('rsi_adapt', { actionId: 'method', expectedRevision: 1, reason: 'Task method',
    upsertSkills: [{ id: 'method', name: 'Method', desc: 'PRIVATE_SKILL_BODY' }] }), done()]);
  assert.equal(first.status, 'done', first.error);
  f.service.recordRsiValidation({ runId: first.runId, dispatchIndex: 1, actionId: 'method', status: 'passed', validator: 'fixture-contract', cost: 1 });
  const result = await f.run([reply('rsi_publish', { actionId: 'denied', sourceActionId: 'method', expectedClassRevision: 0,
    skillIds: ['method'], taskFamilies: ['workspace-text'], reason: 'Share verified method' }), done()]);
  assert.equal(result.status, 'done', result.error); assert.equal(f.approvals.length, 1);
  assert.equal(f.service.classAssetCatalog({ botId: 'worker' }).latestVersion, 0);
  assert(f.events.some(event => event.type === 'result' && event.name === 'rsi_publish' && event.code === 'RSI_APPROVAL_DENIED'));
});

test('an external change while exact-material approval is pending prevents the approved publication', { timeout: 60000 }, async t => {
  const f = await fixture(t, 'legacy', { approve: async () => {
    await Promise.resolve();
    f.service.saveInstance({ spaceId: f.space.id, botId: 'worker', expectedRevision: f.record().revision,
      patch: { persona: 'EXTERNAL_CHANGE_DURING_APPROVAL' } });
    return { ok: true, approvalId: 'late-host-grant' };
  } });
  const first = await f.run([reply('rsi_adapt', { actionId: 'source', expectedRevision: 1, reason: 'Task method',
    upsertSkills: [{ id: 'method', name: 'Method', desc: 'REVIEWED_MATERIAL' }] }), done()]);
  assert.equal(first.status, 'done', first.error);
  f.service.recordRsiValidation({ runId: first.runId, dispatchIndex: 1, actionId: 'source', status: 'passed', validator: 'fixture-contract', cost: 1 });
  const result = await f.run([reply('rsi_publish', { actionId: 'must-not-publish', sourceActionId: 'source', expectedClassRevision: 0,
    skillIds: ['method'], taskFamilies: ['workspace-text'], reason: 'Share validated method' })]);
  assert.notEqual(result.status, 'done'); assert.equal(f.approvals.length, 1);
  assert.equal(f.service.classAssetCatalog({ botId: 'worker' }).latestVersion, 0);
  assert.equal(f.requests.length, 3, 'No new model request after the stale approval');
});
