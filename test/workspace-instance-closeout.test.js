'use strict';

// Real organization + unified stores; deterministic executor only. All writes
// remain in the run's isolated TMPDIR. No Electron, provider or network.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { openOrgWorkspaceService } = require('../src/org-workspace-service');
const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');
const { sha } = require('../src/unified-provenance');
const { snapshotBotSettings, openWorkspaceBotInstances } = require('../src/workspace-bot-instance');
const { buildUnifiedOrgContext, unifiedContextLocator } = require('../src/unified-org-context');
const { defaultProfile } = require('../src/workspace-meta-profile');
const { mergeRoleLabels } = require('../src/bot-role-labels');
const { resolveModelCapability, resolveModelCapabilityForAdapter, endpointDigest } = require('../src/model-capabilities');

// Exercise the production composition callback without requiring main.js,
// starting Electron or reading its real profile. Delimiters fail on refactors.
function mainDescriptor(bots) {
  const source = fs.readFileSync(path.join(__dirname, '../src/main-domains/workspace-service.js'), 'utf8');
  const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const marketBot = main.indexOf('function workspaceKnowledgeMarketBot(');
  const marketEnd = main.indexOf('function knowledgeForText(', marketBot);
  assert(marketBot > 0 && marketEnd > marketBot);
  const start = source.indexOf('    const describeExecution = ({ spaceId, bot, thread }) => {', source.indexOf('async function getUnifiedWorkspaceService()'));
  const end = source.indexOf('    const apiExecutor = ', start);
  assert(start >= 0 && end > start, 'production describeExecution callback must be located');
  const dependencies = {
    executorCatalog: new (require('../src/executor-catalog').ExecutorCatalog)(),
    isNodeBot: id => bots.some(bot => bot.id === id && bot.executionLocation === 'node'),
    hasWorkspaceBinding: bot => bot.workspaceBinding != null,
    agents: require('../src/agents'),
    knowledgeSessionKey: require('../src/knowledge-context').knowledgeSessionKey,
    workspaceKnowledgeMarketBot: Function('botById', main.slice(marketBot, marketEnd) +
      '\nreturn workspaceKnowledgeMarketBot;')(id => bots.find(bot => bot.id === id)),
    botApiSettings: (bot, effective) => ({ ...effective, model: bot.model || effective.model, temperature: bot.temperature }),
    profiles: { api: () => { throw new Error('Thread override is outside this fixture'); } },
    config: { effective: providerId => ({ profileId: providerId, model: 'fixture-model', apiKey: 'synthetic-not-a-credential' }) },
    agentDriver: require('../src/agent-driver'), executionHost: { describe: () => ({ id: 'local' }) }, unifiedDigest: sha,
    // Real pure exports from src/model-capabilities.js; no catalog or network access.
    resolveModelCapability, resolveModelCapabilityForAdapter, endpointDigest,
  };
  return Function('mainCtx', 'profiles', source.slice(start, end) + '\nreturn describeExecution;')(dependencies, dependencies.profiles);
}

async function fixture(t) {
  assert(process.env.TMPDIR && path.isAbsolute(process.env.TMPDIR), 'account TMPDIR is required');
  const home = fs.mkdtempSync(path.join(process.env.TMPDIR, 'instance-closeout-'));
  fs.chmodSync(home, 0o700);
  const bots = [{ id: 'brain', name: 'Brain' }, { id: 'worker', name: 'Class worker', persona: 'INITIAL_PERSONA',
    model: 'initial-model', providerId: 'fixture', harness: 'legacy', executionLocation: 'local', agent: null,
    roleLabelOverrides: { member: { en: 'Class peer' } },
    memory: { profile: 'CLASS_PRIVATE_MEMORY', journal: ['CLASS_PRIVATE_JOURNAL'] },
    messages: [{ text: 'CLASS_PRIVATE_CHAT' }], summary: { text: 'CLASS_PRIVATE_SUMMARY' },
    skills: [{ id: 'private', name: 'Private', desc: 'CLASS_PRIVATE_SKILL' }],
    files: [{ name: 'private.txt', content: 'CLASS_PRIVATE_FILE' }], apiKey: 'CLASS_PRIVATE_KEY' }];
  const orgOptions = { home: path.join(home, 'org'), getBots: () => bots, getPrimaryBotId: () => 'brain',
    runText: () => { throw new Error('Legacy executor must not run'); } };
  let org;
  t.after(async () => {
    try { if (org) await org.close(); } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
  try { org = await openOrgWorkspaceService(orgOptions); }
  catch (error) {
    if (error.code !== 'NODE_HOME_LOCKED' || error.cause?.code !== 'EPERM') throw error;
    t.skip('BLOCKED: sandbox denies required organization lock listen (EPERM); lock is not substituted');
    return null;
  }
  const f = { bots, get org() { return org; },
    create(name) { return org.createSpace({ name, leaderBotId: 'worker', memberBotIds: ['worker'] }).spaces.at(-1); },
    record(space) { return org.instance({ spaceId: space.id, botId: 'worker' }); },
    context(space) { return org.unifiedContext({ spaceId: space.id, botId: 'worker' }); },
    save(space, patch) { return org.saveInstance({ spaceId: space.id, botId: 'worker', expectedRevision: f.record(space).revision, patch }); },
    publish(text) { return org.publishClassAssets({ botId: 'worker', expectedRevision: org.classAssetCatalog({ botId: 'worker' }).revision,
      knowledge: [{ id: 'method', title: 'Method', text }], skills: [] }); },
    async restart() { await org.close(); org = await openOrgWorkspaceService(orgOptions); },
  };
  return f;
}

test('real unified context and editable projection retain instance defaults, scoped material and pinned release through restart', async t => {
  const f = await fixture(t); if (!f) return; f.publish('SHARED_V1');
  const a = f.create('A'), b = f.create('B');
  const initialB = f.record(b);
  f.save(a, { persona: 'A_PERSONA', model: 'a-model', skills: [{ id: 'a-method', name: 'A method', desc: 'A_METHOD' }] });
  for (const [space, marker] of [[a, 'A'], [b, 'B']]) {
    f.org.memory({ spaceId: space.id, botId: 'worker', command: { type: 'remember', record: { id: marker + '-memory', kind: 'bot-space', text: marker + '_PRIVATE_MEMORY' } } });
    f.org.instanceFiles({ spaceId: space.id, botId: 'worker', action: 'write', name: 'same.txt', content: marker + '_FILE', expectedRevision: 0 });
  }
  const oldA = f.record(a), contextA = f.context(a);
  f.bots[1].persona = 'NEW_CLASS_PERSONA'; f.bots[1].model = 'new-class-model'; f.publish('SHARED_V2');
  const c = f.create('C'); await f.restart();
  assert.deepEqual(f.record(a), oldA); assert.deepEqual(f.record(b), initialB);
  assert.equal(f.record(c).profile.persona, 'NEW_CLASS_PERSONA'); assert.equal(f.record(c).sharedAssets.version, 2);
  assert.deepEqual(f.context(a), contextA);
  const projected = snapshotBotSettings(f.context(a), { includeSkills: true });
  assert.equal(projected.model, 'a-model'); assert.equal(projected.skills[0].desc, 'A_METHOD');
  assert.doesNotMatch(JSON.stringify(projected), /CLASS_PRIVATE_|NEW_CLASS_|B_PRIVATE_|SHARED_V2/);
  assert.equal(Object.hasOwn(projected, 'memory'), false); assert.equal(Object.hasOwn(projected, 'files'), false);
  const aWire = JSON.stringify(f.context(a)), bWire = JSON.stringify(f.context(b));
  assert.match(aWire, /A_PRIVATE_MEMORY/); assert.doesNotMatch(aWire, /B_PRIVATE_|CLASS_PRIVATE_|SHARED_V2/);
  assert.match(bWire, /B_PRIVATE_MEMORY/); assert.doesNotMatch(bWire, /A_PRIVATE_|A_METHOD|CLASS_PRIVATE_|SHARED_V2/);
  for (const [space, marker] of [[a, 'A'], [b, 'B']]) assert.equal(f.org.instanceFiles({ spaceId: space.id, botId: 'worker', action: 'read', name: 'same.txt' }).content, marker + '_FILE');
});

// These unit fixtures do not open the organization owner or replace its lock.
// They independently test the public instance store and pure context callback.
function unitFixture(t, cleanup = true) {
  assert(process.env.TMPDIR && path.isAbsolute(process.env.TMPDIR));
  const home = fs.mkdtempSync(path.join(process.env.TMPDIR, 'instance-closeout-unit-'));
  fs.chmodSync(home, 0o700); if (cleanup) t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const bots = [{ id: 'worker', name: 'Worker', persona: 'INITIAL', model: 'model-one', harness: 'legacy',
    roleLabelOverrides: { member: { en: 'Class peer' } }, memory: { profile: 'CLASS_PRIVATE_MEMORY' },
    files: [{ content: 'CLASS_PRIVATE_FILE' }], messages: [{ text: 'CLASS_PRIVATE_CHAT' }],
    skills: [{ id: 'private', name: 'Private', desc: 'CLASS_PRIVATE_SKILL' }] }];
  let store = openWorkspaceBotInstances({ home });
  const f = { home, bots, describe: mainDescriptor(bots), ensure: spaceId => store.ensure({ spaceId, botId: 'worker', bot: bots[0] }),
    record: spaceId => store.get(spaceId, 'worker'),
    save: (spaceId, patch) => store.save({ spaceId, botId: 'worker', expectedRevision: store.get(spaceId, 'worker').revision, patch }),
    reopen: () => { store = openWorkspaceBotInstances({ home }); },
    context: spaceId => {
      const record = store.get(spaceId, 'worker');
      return buildUnifiedOrgContext({ bot: { id: 'worker', ...record.profile,
        roleLabelOverrides: mergeRoleLabels(bots[0].roleLabelOverrides, record.profile.roleLabelOverrides),
        workspaceInstanceId: record.instanceId, workspaceInstanceRevision: record.revision,
        executionLocation: record.execution.kind === 'node' ? 'node' : 'local', agent: null, workspaceBinding: null },
      space: { id: spaceId, name: spaceId, leaderBotId: 'worker', memberBotIds: ['worker'] },
      profile: { spaceId, profile: defaultProfile(spaceId), revision: 0, bindings: {} }, memories: [] });
    } };
  return f;
}

test('real unified service discards late output after an instance-store edit and preserves the other space through restart', async t => {
  const f = unitFixture(t, false); f.ensure('space-a'); f.ensure('space-b');
  const calls = [], pending = [];
  const options = { dir: path.join(f.home, 'unified'),
    getSnapshot: () => ({ bots: f.bots, spaces: ['space-a', 'space-b'].map(id => ({ id, name: id, memberBotIds: ['worker'] })),
      instances: ['space-a', 'space-b'].map(id => f.record(id)), legacyTasks: [] }),
    getBot: ({ spaceId }) => f.context(spaceId), getLegacyMessages: () => [], describeExecution: f.describe,
    // Unit host authorizes only exact tokens from this fixture's current scope.
    // The real organization's grant/lock boundary remains the separate test.
    authorizeBotContextEntry: ({ spaceId, botId, nativeId }) => {
      if (botId !== 'worker') return false;
      const context = f.context(spaceId);
      return [...context.unifiedContextItems, context.unifiedPersonaEntry].some(entry => unifiedContextLocator(entry) === nativeId);
    },
    execute: input => { input.beforeExecute(); input.onDispatch(); calls.push(input); return new Promise(resolve => pending.push(resolve)); },
    fileOptions: { watch: false, rescanIntervalMs: 60000 }, startupSpaceIds: ['space-a', 'space-b'] };
  let workspace;
  t.after(async () => { pending.forEach(resolve => resolve({ text: 'CLEANUP' }));
    try { if (workspace) await workspace.close(); } finally { fs.rmSync(f.home, { recursive: true, force: true }); } });
  workspace = new UnifiedWorkspaceService(options); await workspace.files.ready();
  const scenes = [];
  for (const spaceId of ['space-a', 'space-b']) {
    const scope = { spaceId, scopeRevision: 1 }; workspace.state(scope);
    const thread = workspace.command({ ...scope, action: 'createThread', operationId: 'create-' + spaceId,
      botRef: workspace.botReference(spaceId, 'worker'), title: spaceId }).entity;
    const run = workspace.command({ ...scope, action: 'sendThread', operationId: 'send-' + spaceId, threadId: thread.id, text: 'Local deterministic request' });
    const runtime = workspace.active.get(run.runId); await new Promise(resolve => setImmediate(resolve));
    assert(calls.some(input => input.runId === run.runId), 'real unified service must dispatch fixture executor: ' + JSON.stringify(workspace.read(spaceId, 'Run', run.runId)));
    scenes.push({ spaceId, thread, run, runtime, call: calls.find(input => input.runId === run.runId) });
  }
  const [a, b] = scenes, identity = a.call.descriptor.configIdentity, before = f.record(a.spaceId);
  f.save(a.spaceId, { persona: 'NEXT_CONFIGURATION' });
  assert.equal(f.record(a.spaceId).instanceId, before.instanceId);
  assert.notEqual(f.describe({ spaceId: a.spaceId, bot: f.context(a.spaceId), thread: a.thread }).configIdentity, identity);
  assert.throws(a.call.beforeExecute, { code: 'UW_EXECUTION_CHANGED' }); assert.doesNotThrow(b.call.beforeExecute);
  pending[0]({ text: 'STALE_A_OUTPUT' }); pending[1]({ text: 'VALID_B_OUTPUT' });
  await Promise.all(scenes.map(scene => scene.runtime.promise));
  const resultA = workspace.read(a.spaceId, 'Run', a.run.runId), resultB = workspace.read(b.spaceId, 'Run', b.run.runId);
  assert.equal(resultA.status, 'needs_review'); assert.equal(resultA.error.code, 'UW_EXECUTION_CHANGED');
  assert.equal(resultA.outcomeUnknown, true); assert.equal(resultB.status, 'done');
  assert.doesNotMatch(JSON.stringify(workspace.messages(a.spaceId, a.thread)), /STALE_A_OUTPUT/);
  assert.match(JSON.stringify(workspace.messages(b.spaceId, b.thread)), /VALID_B_OUTPUT/);
  await workspace.close(); f.reopen(); workspace = new UnifiedWorkspaceService(options); await workspace.files.ready();
  assert.equal(workspace.read(a.spaceId, 'Run', a.run.runId).status, 'needs_review');
  assert.equal(workspace.read(b.spaceId, 'Run', b.run.runId).status, 'done');
});

test('instance projection and unified identity use frozen defaults after class changes and restart', t => {
  const f = unitFixture(t), original = f.ensure('space-a'); f.ensure('space-b');
  const first = f.describe({ spaceId: 'space-a', bot: f.context('space-a') });
  f.bots[0].persona = 'NEW_DEFAULT'; f.bots[0].model = 'new-model'; f.ensure('space-c'); f.reopen();
  assert.deepEqual(f.record('space-a'), original);
  assert.equal(f.record('space-c').profile.persona, 'NEW_DEFAULT');
  assert.equal(f.describe({ spaceId: 'space-a', bot: f.context('space-a') }).configIdentity, first.configIdentity);
  f.save('space-a', { persona: 'A_EDIT', skills: [{ id: 'a', name: 'A', desc: 'A_ONLY' }] });
  const projection = snapshotBotSettings(f.context('space-a'), { includeSkills: true });
  assert.match(JSON.stringify(projection), /A_EDIT|A_ONLY/); assert.doesNotMatch(JSON.stringify(projection), /CLASS_PRIVATE_|NEW_DEFAULT/);
  for (const key of ['memory', 'files', 'messages', 'workspaceBinding', 'execution']) assert.equal(Object.hasOwn(projection, key), false);
  assert.notEqual(f.describe({ spaceId: 'space-a', bot: f.context('space-a') }).configIdentity, first.configIdentity);
  assert.doesNotMatch(JSON.stringify(f.context('space-b')), /A_EDIT|A_ONLY/);
});

test('live cosmetic class label fallback changes neither frozen settings nor unified execution identity', t => {
  const f = unitFixture(t), original = f.ensure('space-a'); f.ensure('space-b');
  const first = f.describe({ spaceId: 'space-a', bot: f.context('space-a') }).configIdentity;
  f.save('space-b', { roleLabelOverrides: { member: { en: 'Instance peer' } } });
  f.bots[0].roleLabelOverrides = { member: { en: 'Updated class peer', zh: '类伙伴' } };
  assert.deepEqual(f.record('space-a'), original);
  assert.equal(f.context('space-a').roleLabelOverrides.member.en, 'Updated class peer');
  assert.equal(f.context('space-b').roleLabelOverrides.member.en, 'Instance peer');
  assert.equal(f.context('space-b').roleLabelOverrides.member.zh, '类伙伴');
  assert.equal(f.describe({ spaceId: 'space-a', bot: f.context('space-a') }).configIdentity, first);
  f.reopen(); assert.equal(f.context('space-a').roleLabelOverrides.member.en, 'Updated class peer');
});

test('new settings adapter read keeps private class material out of the editable projection and never evaluates private getters', t => {
  const { createWorkspaceInstanceSettings } = require('../src/workspace-instance-settings');
  const f = unitFixture(t); f.ensure('space-a');
  f.save('space-a', { skills: [{ id: 'explicit', name: 'Instance method', desc: 'INSTANCE_EXPLICIT_METHOD' }] });
  let privateReads = 0;
  for (const key of ['apiKey', 'workspaceBinding', 'skills']) Object.defineProperty(f.bots[0], key, {
    configurable: true, get() { privateReads++; throw new Error('Private class property evaluated'); },
  });
  const adapter = createWorkspaceInstanceSettings({
    organization: {
      state: () => ({ spaces: [{ id: 'space-a', memberBotIds: ['worker'] }], instances: [{ instanceId: f.record('space-a').instanceId }] }),
      instance: () => f.record('space-a'), effectiveBot: () => f.context('space-a'),
      saveInstance: () => { throw new Error('Read projection must never save'); },
    }, getBots: () => f.bots, getProviders: () => [], assertOpen: () => {},
  });
  const result = adapter.read({ spaceId: 'space-a', botId: 'worker' });
  assert.equal(privateReads, 0);
  assert.equal(result.instance.profile.skills[0].desc, 'INSTANCE_EXPLICIT_METHOD');
  assert.deepEqual(result.classDefaults.profile.skills, []);
  assert.doesNotMatch(JSON.stringify(result), /CLASS_PRIVATE_|apiKey|workspaceBinding|messages|journal/);
  assert.equal(result.execution.kind, 'api'); assert.equal(result.execution.supported, true);
});

test('unified API instance must survive a later class move to Node', t => {
  const f = unitFixture(t), before = f.ensure('space-a');
  f.bots[0].executionLocation = 'node'; f.bots[0].nodeHostId = 'fixture-node';
  assert.deepEqual(f.record('space-a'), before); assert.equal(f.context('space-a').executionLocation, 'local');
  assert.doesNotThrow(() => f.describe({ spaceId: 'space-a', bot: f.context('space-a') }));
});

test('unified descriptor must refuse a revoked pinned release before invoking any executor', t => {
  const f = unitFixture(t); f.ensure('space-a');
  const context = { ...f.context('space-a'), unsupportedReason: '引用的类共享版本已撤回或不可用，请选择可用版本或取消引用。' };
  assert.throws(() => f.describe({ spaceId: 'space-a', bot: context }));
});
