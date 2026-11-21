'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { DiscoveryApplication } = require('../src/discovery-application');
const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');
const { openOrgWorkspaceService } = require('../src/org-workspace-service');
const { BotCreationService } = require('../src/bot-creation-service');
const scope = { spaceId: 'personal', scopeRevision: 1 };
async function fixture(t, options = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-discovery-apply-')));
  const root = path.join(home, 'selected'); fs.mkdirSync(root); const projectPath = path.join(root, 'project'); fs.mkdirSync(projectPath);
  let state = { bots: [{ id: 'existing', name: 'Existing', toolsEnabled: true, messages: [{ text: 'PRIVATE' }] }], primaryBotId: 'existing' };
  let organization, workspace, applications, authorized = true, createCalls = 0, bindCalls = 0;
  const creation = new BotCreationService({ getState: () => state, commitState: next => { state = next; return { ok: true }; },
    executorCatalog: { preflight: async ({ executorId, model }) => ({ id: executorId, model, agent: null, harness: 'dsh', transport: 'api' }) } });
  async function open() {
    organization = await openOrgWorkspaceService({ home: path.join(home, 'org'), getBots: () => state.bots, getPrimaryBotId: () => state.primaryBotId, runText: async () => { throw new Error('No model'); } });
    workspace = new UnifiedWorkspaceService({ dir: path.join(home, 'workspace'), getSnapshot: () => ({ ...organization.state(), bots: state.bots, legacyTasks: [] }),
      getBot: ({ botId }) => state.bots.find(bot => bot.id === botId), getLegacyMessages: () => [],
      describeExecution: () => { throw new Error('No execution'); }, execute: () => { throw new Error('No execution'); }, fileOptions: { watch: false } });
    await workspace.files.ready();
    applications = new DiscoveryApplication({ workspace, organization, dir: path.join(home, 'journals'), authorize: () => authorized,
      getBots: () => state.bots, createBot: async input => { createCalls++; const result = await creation.create(input); if (options.afterCreate) await options.afterCreate(result); return result; },
      bindRoot: async input => { bindCalls++; if (options.bindRoot) await options.bindRoot(input); return workspace.bindRoot({ spaceId: input.spaceId, scopeRevision: input.scopeRevision, projectId: input.projectId, operationId: input.operationId }, input.scanProject.canonicalPath); } });
  }
  await open();
  const evidence = [{ id: 'ev', kind: 'manifest' }];
  const inventory = { id: 'scan', status: 'complete', roots: [root], projects: [{ id: 'p', name: 'Project', canonicalPath: projectPath, evidenceRefs: ['ev'] }], evidence, memorySources: [], skills: [] };
  const common = { evidenceRefs: ['ev'], reason: 'An explicit proposal' };
  const proposal = { schemaVersion: 'openbot.discovery-recommendations/1', workspaces: [{ id: 'w', name: 'Workspace', projectIds: ['p'], botIds: ['new', 'existing'], ...common }],
    bots: [{ id: 'new', name: 'New discussion bot', role: 'Discuss project evidence', action: 'create', projectIds: ['p'], skillIds: [], ...common }], skills: [], continuity: [] };
  const input = { profileId: 'profile-one', inventory, proposal, scope };
  t.after(async () => { await workspace.close(); await organization.close(); fs.rmSync(home, { recursive: true, force: true }); });
  return { home, input, get state() { return state; }, get workspace() { return workspace; }, get organization() { return organization; }, get application() { return applications; },
    get createCalls() { return createCalls; }, get bindCalls() { return bindCalls; }, revoke() { authorized = false; },
    async restart() { await workspace.close(); await organization.close(); await open(); } };
}
test('applies validated plan using actual Bot, organization and workspace stores; replays across restart', async t => {
  const f = await fixture(t), before = structuredClone(f.state.bots[0]);
  const result = await f.application.apply(f.input);
  assert.equal(result.status, 'complete'); assert.equal(result.entities.workspaces.length, 1); assert.equal(result.entities.projects.length, 1);
  assert.equal(result.entities.roots.length, 1); assert.equal(result.mapping.bots.existing, 'existing');
  const created = f.state.bots.find(bot => bot.id === result.mapping.bots.new);
  assert.equal(created.executorBinding.executorId, 'dsh'); assert.equal(created.model, 'deepseek-flash'); assert.equal(created.toolsEnabled, false);
  assert.equal(created.persona, f.input.proposal.bots[0].role); assert.deepEqual(f.state.bots.find(bot => bot.id === 'existing'), before);
  assert.ok(!JSON.stringify(result.entities.bots).includes('PRIVATE'));
  await f.restart(); const again = await f.application.apply(f.input);
  assert.deepEqual(again.mapping, result.mapping); assert.equal(f.createCalls, 1); assert.equal(f.bindCalls, 1); assert.equal(f.state.bots.length, 2);
  assert.equal(f.organization.state().spaces.length, 1);
  const journal = JSON.parse(fs.readFileSync(result.journalRef)); assert.equal(journal.status, 'complete');
  assert.equal(fs.statSync(result.journalRef).mode & 0o077, 0);
});
test('organization initialization links each project to its expressly chosen Bots and reads back the roots', async t => {
  const f = await fixture(t), { inventory, proposal } = f.input;
  const otherFolder = path.join(inventory.roots[0], 'other-project');
  fs.mkdirSync(otherFolder);
  inventory.projects.push({ ...inventory.projects[0], id: 'p-other', name: 'Other project', canonicalPath: otherFolder });
  proposal.workspaces[0].projectIds.push('p-other');
  proposal.bots.push({ ...proposal.bots[0], id: 'existing', existingBotId: 'existing', action: 'reuse', name: 'Existing', projectIds: ['p-other', 'p'] });

  const result = await f.application.apply(f.input);
  const { spaceId, bots, rootIds } = result.mapping.projects.p[0];
  assert.deepEqual(bots.map(({ botId, role }) => [botId, role]), [[result.mapping.bots.new, 'owner'], ['existing', 'participant']]);
  assert.equal(f.workspace.root(spaceId, rootIds[0]).canonicalPath, inventory.projects[0].canonicalPath);
  const other = result.mapping.projects['p-other'][0];
  assert.deepEqual(other.bots.map(({ botId, role }) => [botId, role]), [['existing', 'owner']]);
  assert.equal(f.workspace.root(spaceId, other.rootIds[0]).canonicalPath, otherFolder);
  await f.restart();
  assert.deepEqual((await f.application.apply(f.input)).mapping, result.mapping);
});
test('a completed legacy first-owner journal reports its verified prior owner without changing project assignments', async t => {
  const f = await fixture(t);
  f.input.proposal.workspaces[0].botIds = ['existing', 'new'];
  const result = await f.application.apply(f.input);
  const { spaceId, projectId, bots } = result.mapping.projects.p[0];
  const workspaceScope = { ...scope, spaceId };
  const projectRef = { type: 'Project', id: projectId };
  f.workspace.command({ ...workspaceScope, action: 'endRelation', operationId: 'legacy-replace-fixture', relationId: bots[0].relationId });
  const { entity: owner } = f.workspace.command({ ...workspaceScope, action: 'relate', operationId: 'legacy-owner-fixture',
    predicate: 'bot_owns_project', objectRef: projectRef, subjectRef: f.workspace.botReference(spaceId, 'existing') });
  const journal = JSON.parse(fs.readFileSync(result.journalRef));
  delete journal.steps['project-bots:w:p'];
  journal.steps['owner:w:p'] = { status: 'done', result: { relationId: owner.id } };
  fs.writeFileSync(result.journalRef, JSON.stringify(journal));
  await f.restart();

  const replay = await f.application.apply(f.input);
  assert.deepEqual(replay.mapping.projects.p[0].bots.map(({ botId, relationId }) => [botId, relationId]), [['existing', owner.id]]);
  assert.deepEqual(replay.warnings.map(({ code }) => code), ['LEGACY_PROJECT_BOTS']);
  assert.deepEqual(f.workspace.repository.queryRelations({ spaceId, ref: projectRef, predicate: 'bot_participates_project' }), []);
});
test('duplicate scanned checkout rows reuse one verified authorized RootBinding in the same space', async t => {
  const f = await fixture(t), input = structuredClone(f.input);
  const stat = fs.statSync(input.inventory.projects[0].canonicalPath, { bigint: true });
  const checkoutIdentity = { path: input.inventory.projects[0].canonicalPath, dev: String(stat.dev), ino: String(stat.ino) };
  input.inventory.projects[0].checkoutIdentities = [checkoutIdentity];
  input.inventory.projects.push({ ...input.inventory.projects[0], id: 'p-duplicate-row', name: 'Same checkout, distinct scanned row', checkoutPaths: [checkoutIdentity.path], checkoutIdentities: [checkoutIdentity] });
  input.proposal.workspaces[0].projectIds.push('p-duplicate-row');
  const result = await f.application.apply(input);
  assert.equal(f.bindCalls, 1);
  assert.equal(result.entities.roots.length, 1);
  assert.equal(result.mapping.projects['p'].length, 1);
  assert.equal(result.mapping.projects['p-duplicate-row'].length, 1);
  assert.notEqual(result.mapping.projects['p'][0].projectId, result.mapping.projects['p-duplicate-row'][0].projectId);
  const spaceId = result.mapping.workspaces.w, root = result.entities.roots[0];
  assert.equal(f.workspace.state({ spaceId, scopeRevision: 1 }).roots.length, 1);
  for (const mapping of result.mapping.projects['p-duplicate-row']) {
    const linked = f.workspace.repository.queryRelations({ spaceId, ref: { type: 'Project', id: mapping.projectId }, predicate: 'project_binds_root' });
    assert.deepEqual(linked.map(relation => relation.objectRef.id), [root.id]);
  }
});
test('partial failure resumes without duplicating prior Bot, workspace, project or relation', async t => {
  let failing = true;
  const f = await fixture(t, { bindRoot: () => { if (failing) throw Object.assign(new Error('failure'), { code: 'BIND_UNAVAILABLE' }); } });
  await assert.rejects(f.application.apply(f.input), { code: 'BIND_UNAVAILABLE' });
  assert.equal(f.state.bots.length, 2); assert.equal(f.organization.state().spaces.length, 1);
  await f.restart(); failing = false;
  const result = await f.application.apply(f.input);
  assert.equal(result.mapping.projects.p.length, 1); assert.equal(f.createCalls, 1); assert.equal(f.bindCalls, 2);
  assert.equal(f.workspace.state({ spaceId: result.mapping.workspaces.w, scopeRevision: 1 }).projects.length, 1);
});
test('one scanned project maps to distinct workspace projects; unselected paths are never sent to binding host', async t => {
  const f = await fixture(t);
  const input = structuredClone(f.input);
  input.inventory.projects[0].canonicalPath = '/not-selected';
  input.proposal.workspaces.push({ ...input.proposal.workspaces[0], id: 'w2', name: 'Second workspace' });
  const result = await f.application.apply(input);
  assert.equal(result.mapping.projects.p.length, 2); assert.notEqual(result.mapping.projects.p[0].projectId, result.mapping.projects.p[1].projectId);
  assert.equal(f.bindCalls, 0); assert.equal(result.warnings.length, 2);
});
test('frozen profile rejects changed plan; revoked authorization and zero-member proposals create nothing', async t => {
  const f = await fixture(t); await f.application.apply(f.input);
  const changed = structuredClone(f.input); changed.proposal.workspaces[0].name = 'Changed';
  await assert.rejects(f.application.apply(changed), { code: 'DA_PLAN_CONFLICT' });
  const empty = structuredClone(f.input); empty.profileId = 'empty'; empty.proposal.workspaces[0].botIds = [];
  await assert.rejects(f.application.apply(empty), { code: 'DA_INVALID_PROPOSAL' });
  f.revoke(); await assert.rejects(f.application.apply(f.input), { code: 'DA_SCOPE_DENIED' });
  assert.equal(f.state.bots.length, 2); assert.equal(f.organization.state().spaces.length, 1);
});
test('cancellation after Bot commit journals its receipt and stops before creating a workspace', async t => {
  const controller = new AbortController();
  const f = await fixture(t, { afterCreate: () => controller.abort() });
  await assert.rejects(f.application.apply({ ...f.input, signal: controller.signal }), { code: 'DA_ABORTED' });
  assert.equal(f.state.bots.length, 2); assert.equal(f.organization.state().spaces.length, 0);
  await f.restart(); const result = await f.application.apply(f.input);
  assert.equal(result.status, 'complete'); assert.equal(f.createCalls, 1);
});
test('Bot callback interruption after durable creation retries its stable request rather than creating a second Bot', async t => {
  let failing = true;
  const f = await fixture(t, { afterCreate: () => { if (failing) throw Object.assign(new Error('config pending'), { code: 'PROVIDER_PENDING' }); } });
  await assert.rejects(f.application.apply(f.input), { code: 'PROVIDER_PENDING' });
  assert.equal(f.state.bots.length, 2); failing = false;
  const result = await f.application.apply(f.input);
  assert.equal(result.status, 'complete'); assert.equal(f.createCalls, 2); assert.equal(f.state.bots.length, 2);
});
test('organization createSpace requestId is durable, detects changed digest and preserves legacy behavior', async t => {
  const f = await fixture(t), request = { name: 'Requested', leaderBotId: 'existing', memberBotIds: ['existing'], requestId: 'stable-space-request' };
  const first = f.organization.createSpace(request).spaces[0];
  assert.match(first.id, /^space_req_/);
  await f.restart();
  assert.equal(f.organization.createSpace(request).spaces.length, 1);
  assert.equal(f.organization.createSpace(request).spaces[0].id, first.id);
  assert.throws(() => f.organization.createSpace({ ...request, name: 'Different' }), { code: 'ORG_REQUEST_CONFLICT' });
  const legacy = { name: 'Legacy', leaderBotId: 'existing', memberBotIds: ['existing'] };
  f.organization.createSpace(legacy); f.organization.createSpace(legacy);
  assert.equal(f.organization.state().spaces.length, 3);
});

test('unused suggested Bot is not created when no workspace selected it', async t => {
  const f = await fixture(t), input = structuredClone(f.input);
  input.proposal.bots.push({ ...input.proposal.bots[0], id: 'unused-draft', name: 'Unselected suggestion' });
  const result = await f.application.apply(input);
  assert.equal(f.state.bots.length, 2); assert.equal(f.createCalls, 1);
  assert.equal(result.mapping.bots['unused-draft'], undefined);
  assert.equal(f.state.bots.some(bot => bot.name === 'Unselected suggestion'), false);
});
