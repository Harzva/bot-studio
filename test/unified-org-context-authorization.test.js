'use strict';

// Real organization stores, scope capabilities, SQLite and transcript store.
// Execution is forbidden in this fixture; no model/provider or active profile.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openOrgWorkspaceService } = require('../src/org-workspace-service');
const { openOrgMemoryStore } = require('../src/org-memory-store');
const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');
const { assembleManifest } = require('../src/unified-provenance');
const { unifiedContextLocator, parseUnifiedContextLocator } = require('../src/unified-org-context');

async function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-context-source-'));
  const bots = [{ id: 'brain', name: 'Brain' }, { id: 'worker', name: 'Worker', persona: 'INSTANCE_PERSONA', role: 'UNIQUE_ROLE', style: 'UNIQUE_STYLE' }, { id: 'reviewer', name: 'Reviewer' }];
  const prohibited = () => { throw new Error('Fixture must never execute a model'); };
  const config = { home: path.join(home, 'org'), getBots: () => bots, getPrimaryBotId: () => 'brain', runText: prohibited };
  let org = await openOrgWorkspaceService(config), workspace, clock = 100;
  const space = org.createSpace({ name: 'Test team', leaderBotId: 'worker', memberBotIds: ['worker', 'reviewer'] }).spaces[0];
  const workspaceConfig = { dir: path.join(home, 'unified'), getSnapshot: () => org.state(), getBot: input => org.unifiedContext(input),
    getLegacyMessages: () => [], describeExecution: prohibited, execute: prohibited, startupSpaceIds: [],
    authorizeBotContextEntry: input => org.authorizeUnifiedContextSource(input), fileOptions: { watch: false } };
  workspace = new UnifiedWorkspaceService(workspaceConfig); await workspace.files.ready();
  const context = (botId = 'worker') => org.unifiedContext({ spaceId: space.id, botId });
  const source = (kind, sourceId, botId = 'worker') => {
    const bot = context(botId), entry = kind === 'workspace-persona' ? bot.unifiedPersonaEntry : bot.unifiedContextItems.find(item => item.kind === kind && (!sourceId || item.source.id === sourceId));
    assert(entry, 'Expected selected context source ' + kind + ':' + sourceId);
    return { sourceType: 'bot-context-entry', storeId: space.id + ':' + workspace.botReference(space.id, botId).id, nativeId: unifiedContextLocator(entry) };
  };
  const f = { home, bots, space, context, source, get org() { return org; }, get workspace() { return workspace; },
    authorized: sourceRef => workspace.authorize({ spaceId: space.id, sourceRef }),
    memory(command, botId = 'worker') { return org.memory({ spaceId: space.id, botId, command: { now: ++clock, ...command } }); },
    remember(id, text = 'same payload', extra = {}) { return f.memory({ type: 'remember', record: { id, kind: 'space', text, ...extra } }); },
    async reopen() { await workspace.close(); await org.close(); org = await openOrgWorkspaceService(config); workspace = new UnifiedWorkspaceService(workspaceConfig); await workspace.files.ready(); },
    publish(text) { return org.publishClassAssets({ botId: 'worker', expectedRevision: org.classAssetCatalog({ botId: 'worker' }).revision, knowledge: [{ id: 'knowledge', title: 'Test', text }], skills: [] }); },
    bind(version) { return org.bindClassAssets({ spaceId: space.id, botId: 'worker', expectedRevision: org.instance({ spaceId: space.id, botId: 'worker' }).revision, version }); },
    saveInstance(patch) { return org.saveInstance({ spaceId: space.id, botId: 'worker', expectedRevision: org.instance({ spaceId: space.id, botId: 'worker' }).revision, patch }); }
  };
  t.after(async () => { await workspace.close(); await org.close(); fs.rmSync(home, { recursive: true, force: true }); });
  return f;
}

test('source authorization survives 20-item prompt selection and 100-result query limits, duplicate texts and reopen', async t => {
  const f = await fixture(t); f.remember('old'); const ref = f.source('workspace-memory', 'old');
  assert.equal(f.authorized(ref), true);
  for (let i = 0; i < 105; i++) f.remember('new-' + i);
  assert(!f.context().unifiedContextItems.some(item => item.source.id === 'old'));
  assert(!f.org.view({ spaceId: f.space.id, botId: 'worker', mode: 'private' }).memories.some(item => item.id === 'old'));
  assert.equal(f.authorized(ref), true);
  await f.reopen(); assert.equal(f.authorized(ref), true);
  f.memory({ type: 'revise', id: 'old', text: 'changed source', expectedVersion: 1 });
  assert.equal(f.authorized(ref), false);
});

test('historical body survives payload budget eviction but changed/deleted versions cannot be authorized by a forged locator', async t => {
  const f = await fixture(t); f.remember('target', 'OLD_BODY'); const ref = f.source('workspace-memory', 'target');
  f.remember('large-one', 'x'.repeat(7500)); f.remember('large-two', 'y'.repeat(7500));
  assert(!f.context().unifiedContextItems.some(item => item.source.id === 'target')); assert.equal(f.authorized(ref), true);
  const locator = parseUnifiedContextLocator(ref.nativeId);
  assert(!ref.nativeId.includes('OLD_BODY'));
  assert.equal(f.authorized({ ...ref, nativeId: locator.token }), false);
  assert.equal(f.authorized({ ...ref, nativeId: unifiedContextLocator({ source: { ...locator.source, id: 'large-one' }, id: locator.token }) }), false);
  assert.equal(f.authorized({ ...ref, nativeId: unifiedContextLocator({ source: locator.source, id: 'workspace-memory:' + 'f'.repeat(64) }) }), false);
  f.memory({ type: 'revise', id: 'target', text: 'OLD_BODY', expectedVersion: 1 });
  assert.equal(f.authorized(ref), false, 'Even identical text at a new version is a different source');
  const current = f.source('workspace-memory', 'target'); assert.equal(f.authorized(current), true);
  f.memory({ type: 'remove', id: 'target', expectedVersion: 2 }); assert.equal(f.authorized(current), false);
});

test('real source grants and transitive provenance revoke unchanged derived memory', async t => {
  const f = await fixture(t);
  f.remember('grant', 'ORIGINAL', { kind: 'shared', readerBotIds: ['brain', 'worker', 'reviewer'], writerBotIds: ['worker'], allowedOrgSpaceIds: null });
  f.remember('derived', 'DERIVED', { sourceRefs: [{ id: 'grant', version: 1 }] });
  const original = f.source('workspace-memory', 'grant', 'reviewer'), derived = f.source('workspace-memory', 'derived', 'reviewer');
  assert.equal(f.authorized(original), true); assert.equal(f.authorized(derived), true);
  f.memory({ type: 'set-access', id: 'grant', expectedVersion: 1, readerBotIds: ['brain', 'worker'], writerBotIds: ['worker'], allowedOrgSpaceIds: null });
  assert.equal(f.authorized(original), false); assert.equal(f.authorized(derived), false);
  await f.reopen(); assert.equal(f.authorized(derived), false);
});

test('space, BOT and instance locators fail closed and a removed BOT cannot read its historical sources', async t => {
  const f = await fixture(t); f.remember('private', 'PRIVATE', { kind: 'bot-space' }); const ref = f.source('workspace-memory', 'private');
  assert.equal(f.authorized({ ...ref, storeId: f.space.id + ':' + f.workspace.botReference(f.space.id, 'reviewer').id }), false);
  assert.equal(f.workspace.authorize({ spaceId: 'personal', sourceRef: ref }), false);
  const locator = parseUnifiedContextLocator(ref.nativeId);
  assert.equal(f.authorized({ ...ref, nativeId: unifiedContextLocator({ source: { ...locator.source, instanceId: 'wrong-instance' }, id: locator.token }) }), false);
  f.bots.splice(f.bots.findIndex(bot => bot.id === 'worker'), 1); assert.equal(f.authorized(ref), false);
});

test('fixed shared release remains readable after newer publication; rebind and withdrawal deny the exact old source', async t => {
  const f = await fixture(t); f.publish('FIXED_ONE'); f.bind(1); const first = f.source('shared-knowledge', 'knowledge');
  f.publish('FIXED_TWO'); assert.equal(f.authorized(first), true); assert(f.context().sharedAssets.knowledge[0].text.includes('ONE'));
  f.bind(2); assert.equal(f.authorized(first), false); const second = f.source('shared-knowledge', 'knowledge'); assert.equal(f.authorized(second), true);
  f.org.withdrawClassAssets({ botId: 'worker', version: 2, expectedRevision: f.org.classAssetCatalog({ botId: 'worker' }).revision });
  assert.equal(f.authorized(second), false); await f.reopen(); assert.equal(f.authorized(second), false);
});

test('profile and persona/role/style use exact evidence; prompt still contains each role/style once', async t => {
  const f = await fixture(t), oldProfile = f.source('workspace-profile'), oldPersona = f.source('workspace-persona');
  const bot = f.context(), manifest = assembleManifest({ spaceId: f.space.id, thread: { id: 'fixture-thread' }, botRef: f.workspace.botReference(f.space.id, 'worker'), bot, messages: [] });
  const body = manifest.messages.map(item => item.content).join('\n');
  assert.equal(body.split('UNIQUE_ROLE').length - 1, 1); assert.equal(body.split('UNIQUE_STYLE').length - 1, 1);
  const evidence = manifest.items.find(item => item.kind === 'persona');
  assert.deepEqual(evidence.sourceRef, oldPersona); assert.equal(f.authorized(evidence.sourceRef), true);
  f.saveInstance({ role: '', style: '' }); assert.equal(f.authorized(oldPersona), false);
  const profile = f.org.profile({ spaceId: f.space.id });
  f.org.saveProfile({ spaceId: f.space.id, expectedRevision: profile.revision, profile: { ...profile.profile, instructions: 'New rules' }, bindings: profile.bindings });
  assert.equal(f.authorized(oldProfile), false); assert.equal(f.authorized(f.source('workspace-profile')), true);
});

test('SQLite immutable snapshot read/history/replay retain budget-evicted text and redact it after real source deletion', async t => {
  const f = await fixture(t); f.remember('snap-memory', 'SAVED_BODY');
  const spaceId = f.space.id, workspace = f.workspace, actorRef = { sourceType: 'test-owner', storeId: 'test', nativeId: 'fixture' };
  workspace.state({ spaceId });
  const thread = workspace.command({ spaceId, action: 'createThread', operationId: 'new-thread', botRef: workspace.botReference(spaceId, 'worker'), title: 'Snapshot fixture' }).entity;
  workspace.repository.putEntity({ spaceId, operationId: 'run', actorRef, entity: { type: 'Run', id: 'fixture-run', threadId: thread.id,
    executorBotRef: workspace.botReference(spaceId, 'worker'), hostId: 'local', adapterId: 'fixture-no-execution', status: 'done' } });
  const args = { spaceId, operationId: 'snapshot', actorRef, snapshot: { id: 'snapshot', runId: 'fixture-run', completeness: 'partial', items: [
    { sourceKind: 'workspace-memory', sourceRef: f.source('workspace-memory', 'snap-memory'), digest: 'fixture', inclusion: 'submitted', truncated: false, text: 'SAVED_BODY' }
  ] } };
  workspace.repository.appendContextSnapshot(args);
  for (let i = 0; i < 22; i++) f.remember('later-' + i);
  const read = () => workspace.repository.getEntity({ spaceId, ref: { type: 'ContextSnapshot', id: 'snapshot' } });
  assert.equal(read().items[0].text, 'SAVED_BODY');
  f.memory({ type: 'remove', id: 'snap-memory', expectedVersion: 1 });
  const results = [read(), workspace.repository.getHistory({ spaceId, ref: { type: 'ContextSnapshot', id: 'snapshot' } })[0],
    workspace.repository.appendContextSnapshot(args).results[0].entity, workspace.repository.getOperation({ spaceId, operationId: 'snapshot' }).results[0].entity];
  for (const result of results) { assert.equal(result.items[0].redacted, true); assert.equal(result.items[0].text, undefined); }
});

test('single-item memory read enforces real handles, all group readers, current membership and recursive source versions', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-memory-get-'));
  const organization = { primaryBotId: 'brain', botIds: ['brain', 'worker', 'reviewer'], spaces: [{ id: 'team', name: 'Team', leaderBotId: 'worker', memberBotIds: ['worker', 'reviewer'], groupConversationId: 'group-team' }] };
  const store = await openOrgMemoryStore({ home, organization });
  t.after(async () => { await store.close(); fs.rmSync(home, { recursive: true, force: true }); });
  const scope = (botId, mode = 'private', orgSpaceId = 'team') => store.issueScope({ botId, orgSpaceId, mode, conversationId: mode === 'group' ? 'group-team' : botId + '-private' });
  const worker = scope('worker'), reviewer = scope('reviewer'), group = scope('worker', 'group');
  store.apply(worker, { type: 'remember', record: { id: 'private', kind: 'bot-space', text: 'PRIVATE' } });
  store.apply(worker, { type: 'remember', record: { id: 'derived', kind: 'space', text: 'DERIVED', sourceRefs: [{ id: 'private', version: 1 }] } });
  assert.equal(store.get(worker, 'private').id, 'private'); assert.equal(store.get(reviewer, 'private'), null); assert.equal(store.get(group, 'private'), null);
  assert.equal(store.get(worker, 'derived').id, 'derived'); assert.equal(store.get(reviewer, 'derived'), null); assert.equal(store.get(group, 'derived'), null);
  assert.throws(() => store.get({ botId: 'worker', orgSpaceId: 'team' }, 'private'), { code: 'INVALID_SCOPE' });
  store.apply(worker, { type: 'revise', id: 'private', text: 'NEW', expectedVersion: 1 }); assert.equal(store.get(worker, 'derived'), null);
  const changed = structuredClone(organization); changed.spaces[0].memberBotIds = ['worker'];
  store.replaceOrganization(scope('brain', 'private', null), changed, store.snapshot().revision);
  assert.throws(() => store.get(reviewer, 'private'), { code: 'INVALID_SCOPE' });
  assert.equal(store.get(scope('worker'), 'missing'), null);
});
