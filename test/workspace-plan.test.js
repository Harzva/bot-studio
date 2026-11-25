'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../src/store');
const { openOrgWorkspaceService } = require('../src/org-workspace-service');
const { openOrgMemoryStore } = require('../src/org-memory-store');
const { openUnifiedWorkspaceStore } = require('../src/unified-workspace-store');
const { acquireNodeInstanceLock } = require('../src/node-instance-lock');
const { commitProfile } = require('../src/meta-profile-transaction');
const { createWorkspacePlanImport, adaptWorkflow, loadLedger } = require('../src/workspace-plan-import');
const { createWorkspacePlanReset, prepareWorkspacePlanReset, loadResetSnapshot } = require('../src/workspace-plan-reset');
const { executorBindingFromBot } = require('../src/executor-catalog');
const { verifyArchive } = require('../src/unified-workspace-recovery');
const { hash, write, read, lifecycleRoot } = require('../src/workspace-plan-files');
const { directoryScope } = require('../src/workspace-plan-resources');
const copy = value => JSON.parse(JSON.stringify(value));
function bundle() {
  return { schemaVersion: 'mate.workflow-plan/0.4', subject: '示例团队', codexAudit: { secret: 'MUST_NOT_COPY' }, roles:
    ['dsh', 'pi', 'agent:codex'].map((executor, i) => ({ id: 'role_' + i, name: ['协调 BOT', '资料 BOT', '开发 BOT'][i],
      purpose: '整理获准的工作并交付结果', toolPermissions: ['all'], activation: 'enabled',
      executorRecommendation: { primaryBinding: executor, why: '职责匹配', requirements: ['先连接并验收'] } })) };
}
function benchmarkBundle() {
  const source = bundle();
  source.evidenceSources = [{ id: 'source_1', kind: 'selected-source-profile', sha256: 'a'.repeat(64) }]; source.profileEvidenceIds = [];
  source.workflows = [{ id: 'delivery', name: '获准交付', steps: source.roles.map(r => ({ actor: r.id,
    action: '核对', input: '获准版本', output: '带依据的产物', humanGate: '本人确认' })) }];
  source.benchmarkPlan = { schemaVersion: 'mate.personal-benchmark/0.1', scope: 'personal', subject: source.subject,
    profileDigest: 'a'.repeat(64), ruleVersion: 'test-v1', status: 'draft', sourceRefs: ['source_1', 'delivery:1'],
    habits: [{ id: 'version', name: '版本核对', description: '待本人确认的工作偏好', confidence: 'proposed', sourceRefs: ['source_1'], status: 'needs-subject-confirmation' }],
    cases: [{ id: 'personal_delivery', title: '一次获准交付', scenarioKind: 'workflow', workflowId: 'delivery', roleIds: source.roles.map(r => r.id),
      sourceRefs: ['delivery:1'], confidence: 'workflow-proposal', task: '核对版本后交付', inputs: ['获准版本'], expectedOutputs: ['带依据的产物'], humanGates: ['本人确认'],
      criteria: [{ id: 'version_match', label: '版本一致', check: '逐项核对产物引用与输入快照', evidence: ['输入摘要', '引用核对记录'], sourceRefs: ['delivery:1'], status: 'proposed' }],
      metrics: [{ id: 'elapsed', label: '耗时', unit: 'seconds', baseline: null, target: null, status: 'needs-baseline' }],
      status: 'not-run', approval: 'pending', sample: { status: 'not-selected', inputRefs: [], holdoutRefs: [] }, result: null }],
    acceptancePolicy: { requiresHumanReview: true, missingEvidence: 'not-evaluated', noImplicitExecution: true }, recordFields: ['inputVersion', 'outputEvidence', 'reviewer'] };
  return source;
}
async function fixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'openbot-plan-'));
  const home = path.join(root, 'profile'); fs.mkdirSync(home, { mode: 0o700 });
  let state = { bots: [{ id: 'owner', name: '原有主 BOT', harness: 'dsh', providerId: 'existing', model: 'model-existing', persona: 'KEEP',
    toolsEnabled: false, containerEnabled: false, messages: [], files: [], skills: [], memory: { profile: '', journal: [] } }], primaryBotId: 'owner', activeId: 'owner', shared: { skills: [], files: [] } };
  let config = { profiles: [{ id: 'existing', name: '原有模型', baseUrl: 'https://example.invalid/v1', model: 'model-existing', apiKey: 'SENTINEL_EXISTING_KEY' }], activeProfileId: 'existing' };
  new Store(home).save(state); state = new Store(home).load(); write(path.join(home, 'config.json'), config);
  let org;
  const openOrg = async () => org ||= await openOrgWorkspaceService({ home: path.join(home, 'org-workspaces'), getBots: () => state.bots,
    getPrimaryBotId: () => state.primaryBotId, runText: async () => { throw Error('NO_EXECUTION_AUTHORIZED'); } });
  await openOrg();
  const originalSpace = org.createSpace({ name: '原有空间', leaderBotId: 'owner', memberBotIds: ['owner'], requestId: 'existing-space' }).spaces[0];
  let idle = true, failCreate = false;
  const importer = () => createWorkspacePlanImport({ home, getState: () => state, getConfig: () => config, isIdle: () => idle,
    getOrganization: async () => { const service = await openOrg(); return { ...service, createSpace(input) { if (failCreate) { failCreate = false; throw Error('injected after bot commit'); } return service.createSpace(input); } }; },
    commit(next, nextConfig) { commitProfile(home, { state: next, configData: nextConfig }); state = next; config = nextConfig; } });
  const f = { home, root, importer, get state() { return state; }, set state(v) { state = v; }, get config() { return config; },
    get org() { return org; }, originalSpace, setIdle(v) { idle = v; }, failCreate() { failCreate = true; },
    reset: () => createWorkspacePlanReset({ home, isIdle: () => idle }),
    async apply() { const imp = importer(), preview = imp.preview(bundle()); const result = await imp.apply({ previewToken: preview.previewToken, draft: preview.draft }); return result.batch; },
    async close() { if (org) { await org.close(); org = null; } },
    async reload() { state = read(path.join(home, 'bots.json'), null); config = read(path.join(home, 'config.json'), null); await openOrg(); } };
  t.after(async () => { await f.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return f;
}
test('preview allowlists recommendations without writes, audit data or executable grants', async t => {
  const f = await fixture(t), before = fs.readFileSync(path.join(f.home, 'bots.json'));
  const p = f.importer().preview(bundle());
  assert.equal(p.draft.bots.length, 3); assert.deepEqual(p.draft.bots.map(b => b.executorId), ['dsh', 'pi', 'agent:codex']);
  assert(!JSON.stringify(p).includes('MUST_NOT_COPY')); assert(!JSON.stringify(p).includes('toolPermissions'));
  assert(fs.readFileSync(path.join(f.home, 'bots.json')).equals(before)); assert.equal(loadLedger(f.home).batches.length, 0);
});
test('personal benchmark preview preserves case links without results, grants or changed import identity', async t => {
  const f = await fixture(t), imp = f.importer(), before = fs.readFileSync(path.join(f.home, 'bots.json'));
  const identity = imp.preview(bundle()).sourceDigest, source = benchmarkBundle();
  source.benchmarkPlan.rawAudit = 'PRIVATE_BENCHMARK_BODY'; source.benchmarkPlan.cases[0].command = 'NEVER_EXECUTE';
  const p = imp.preview(source);
  assert.equal(p.sourceDigest, identity); assert.equal(p.draft.benchmarkPlan.cases[0].status, 'not-run');
  assert.deepEqual(p.draft.benchmarkPlan.cases[0].roleIds, source.roles.map(r => r.id));
  assert(!JSON.stringify(p).includes('PRIVATE_BENCHMARK_BODY')); assert(!JSON.stringify(p).includes('NEVER_EXECUTE'));
  assert(fs.readFileSync(path.join(f.home, 'bots.json')).equals(before));
  p.draft.benchmarkPlan.cases[0].result = { passed: true }; p.draft.benchmarkPlan.habits[0].status = 'confirmed';
  const applied = await imp.apply({ previewToken: p.previewToken, draft: p.draft });
  assert.equal(applied.batch.draft.benchmarkPlan.cases[0].result, null);
  assert.equal(applied.batch.draft.benchmarkPlan.habits[0].status, 'needs-subject-confirmation');
});
test('personal benchmark rejects claimed results, broken references and incomplete evidence requirements', () => {
  const corruptions = [
    s => { s.benchmarkPlan.scope = 'team'; }, s => { s.benchmarkPlan.cases[0].result = { passed: true }; },
    s => { s.benchmarkPlan.cases[0].metrics[0].baseline = 0; }, s => { s.benchmarkPlan.habits[0].status = 'confirmed'; },
    s => { s.benchmarkPlan.cases[0].criteria[0].evidence = []; }, s => { s.benchmarkPlan.cases[0].roleIds.pop(); },
    s => { s.benchmarkPlan.cases[0].sourceRefs = ['unknown']; }, s => { s.benchmarkPlan.subject = 'another-person'; },
    s => { s.benchmarkPlan.cases[0].sample.inputRefs = ['/private/person']; },
    s => { s.benchmarkPlan.acceptancePolicy.requiresHumanReview = false; },
    s => { s.benchmarkPlan.cases[0].inputs[0] = '/Users/mac/private.txt'; },
    s => { s.benchmarkPlan.cases[0].task = 'PRIVATE\nDOCUMENT BODY'; },
    s => { s.benchmarkPlan.habits[0].description = 'file:///private/private.txt'; },
    s => { s.benchmarkPlan.cases[0].habitRefs = ['unknown-preference']; },
    s => { s.benchmarkPlan.profileDigest = 'b'.repeat(64); }
  ];
  for (const corrupt of corruptions) { const s = benchmarkBundle(); corrupt(s); assert.throws(() => adaptWorkflow(s), { code: 'WORKSPACE_PLAN_INVALID' }); }
});
test('applied space receives benchmark only through explicit revision-checked supplement with old settings preserved', async t => {
  const f = await fixture(t), batch = await f.apply(), imp = f.importer();
  const botBytes = fs.readFileSync(path.join(f.home, 'bots.json')), configBytes = fs.readFileSync(path.join(f.home, 'config.json'));
  const ledgerBytes = fs.readFileSync(path.join(f.home, 'workspace-plan-imports.json'));
  const p = imp.preview(benchmarkBundle());
  assert.equal(p.existing.batchId, batch.batchId); assert.equal(p.existing.draft.benchmarkPlan, null);
  assert(p.benchmarkUpdate); assert(fs.readFileSync(path.join(f.home, 'workspace-plan-imports.json')).equals(ledgerBytes));
  p.benchmarkUpdate.benchmarkPlan.cases[0].title = 'FORGED';
  const updated = imp.updateBenchmark({ previewToken: p.previewToken, benchmarkPlan: { result: 'FORGED' } });
  assert.equal(updated.benchmarkUpdated, true); assert.equal(updated.batch.benchmarkRevision, 1);
  assert.equal(updated.batch.draft.benchmarkPlan.cases[0].title, '一次获准交付');
  assert(fs.readFileSync(path.join(f.home, 'bots.json')).equals(botBytes)); assert(fs.readFileSync(path.join(f.home, 'config.json')).equals(configBytes));
  assert.deepEqual(updated.batch.botIds, batch.botIds); assert.equal(f.state.bots.length, 4);
  assert.equal(imp.updateBenchmark({ previewToken: p.previewToken }).duplicate, true);
  const next = benchmarkBundle(); next.benchmarkPlan.cases[0].title = '更新验收说明';
  const changed = imp.preview(next); imp.updateBenchmark({ previewToken: changed.previewToken });
  const record = loadLedger(f.home).batches[0]; assert.equal(record.benchmarkRevision, 2);
  assert.equal(record.benchmarkHistory[1].plan.cases[0].title, '一次获准交付');
});
test('benchmark supplement refuses stale or resetting batches and preserves old revision', async t => {
  const f = await fixture(t), batch = await f.apply(), imp = f.importer(), p = imp.preview(benchmarkBundle());
  const ledger = loadLedger(f.home); ledger.batches[0].appliedAt += 1; write(path.join(f.home, 'workspace-plan-imports.json'), ledger);
  assert.throws(() => imp.updateBenchmark({ previewToken: p.previewToken }), { code: 'WORKSPACE_PLAN_STALE' });
  const fresh = imp.preview(benchmarkBundle()), reset = f.reset(), view = reset.preview({ batchId: batch.batchId });
  reset.schedule({ resetToken: view.resetToken, confirmation: '确认重置这个空间' });
  assert.throws(() => imp.updateBenchmark({ previewToken: fresh.previewToken }), { code: 'WORKSPACE_PLAN_BUSY' });
  assert.equal(loadLedger(f.home).batches[0].draft.benchmarkPlan, null);
});
test('re-exported benchmark metadata does not prevent resuming original interrupted initialization', async t => {
  const f = await fixture(t), imp = f.importer(), p = imp.preview(bundle()); f.failCreate();
  await assert.rejects(imp.apply({ previewToken: p.previewToken, draft: p.draft }), /injected/);
  const retry = f.importer(), enriched = retry.preview(benchmarkBundle());
  assert.equal(enriched.existing.status, 'initializing'); assert.equal(enriched.benchmarkUpdate, null);
  const result = await retry.apply({ previewToken: enriched.previewToken, draft: enriched.draft });
  assert.equal(result.batch.status, 'applied'); assert.equal(result.batch.draft.benchmarkPlan, null); assert.equal(f.state.bots.length, 4);
  const supplement = retry.preview(benchmarkBundle()); assert(supplement.benchmarkUpdate);
});
test('reset archive retains supplemented benchmark and prior revision without altering existing accounts', async t => {
  const f = await fixture(t), batch = await f.apply(), imp = f.importer(), p = imp.preview(benchmarkBundle());
  imp.updateBenchmark({ previewToken: p.previewToken });
  const configBytes = fs.readFileSync(path.join(f.home, 'config.json'));
  const reset = f.reset(), preview = reset.preview({ batchId: batch.batchId });
  reset.schedule({ resetToken: preview.resetToken, confirmation: '确认重置这个空间' }); await f.close();
  const receipt = await prepareWorkspacePlanReset({ home: f.home, isBoundaryHeld: () => true });
  assert.equal(receipt.status, 'reset'); assert.equal((await verifyArchive({ archiveDirectory: receipt.backupPath })).valid, true);
  const archived = read(path.join(receipt.backupPath, 'data/profile/workspace-plan-imports.json'), null).batches[0];
  assert.equal(archived.draft.benchmarkPlan.cases[0].status, 'not-run');
  assert.equal(archived.benchmarkRevision, 1); assert.equal(archived.benchmarkHistory[0].plan, null);
  assert.equal(read(path.join(f.home, 'bots.json'), null).bots.length, 1);
  assert(fs.readFileSync(path.join(f.home, 'config.json')).equals(configBytes));
});
test('resource brief keeps evidence and work inputs without importing skills, contents or read grants', async t => {
  const f = await fixture(t), imp = f.importer(), original = bundle(), first = imp.preview(original);
  const source = bundle(); source.roles[0].firstResult = '交付检查表'; source.roles[0].confirm = '本人批准';
  source.roles[0].resourcePlan = { skills: [{ id: 'capability', name: '规格设计', summary: '待实现的能力', sourceRefs: ['ev_1'], content: 'PRIVATE_BODY' }],
    materials: [{ id: 'material', name: '获准资料', description: '核对版本', sourceRefs: ['ev_1'], root: '/private/secret', content: 'PRIVATE_BODY' }],
    fileAccess: { status: 'granted', requestedRoots: ['/private/secret'] } };
  source.workflows = [{ id: 'flow', name: '交付流程', steps: [{ actor: 'role_0', action: '核对', input: '获准资料', output: '清单', humanGate: '本人批准' }] }];
  source.dependencyEvidence = { skills: [{ id: 'candidate', name: '流程候选技能', summary: '仅为流程证据', presence: 'observed', sourceLevel: 'file-observed' }],
    generatedWorkflows: [{ id: 'flow', reuseSkillRefs: ['candidate'] }] };
  const preview = imp.preview(source), brief = preview.draft.bots[0].brief;
  assert.equal(preview.sourceDigest, first.sourceDigest, 'resource-only enrichment must not duplicate a previously imported source');
  assert.equal(brief.firstResult, '交付检查表'); assert.equal(brief.steps[0].input, '获准资料');
  assert.deepEqual(brief.skills.map(s => s.scope), ['workflow', 'role']); assert.deepEqual(brief.skills[1].sourceRefs, ['ev_1']);
  assert.deepEqual(brief.fileAccess, { status: 'unconfigured', requestedRoots: [] });
  assert(!JSON.stringify(preview).includes('PRIVATE_BODY')); assert(!JSON.stringify(preview).includes('/private/secret'));
  preview.draft.bots[0].brief.skills = [{ name: 'FORGED_READINESS' }];
  const applied = await imp.apply({ previewToken: preview.previewToken, draft: preview.draft });
  assert.equal(applied.batch.draft.bots[0].brief.skills.length, 2);
  assert.deepEqual(f.state.bots.find(b => b.id === applied.batch.botIds[0]).skills, []);
});
test('resource inspection reports current space instance separately from original bot and omits bodies', async t => {
  const f = await fixture(t), batch = await f.apply(), botId = batch.botIds[0], key = { spaceId: batch.spaceId, botId };
  f.state.bots.find(b => b.id === botId).skills = [{ id: 'global', name: 'GLOBAL_PRIVATE_SKILL', desc: 'GLOBAL_BODY' }];
  const record = f.org.instance(key);
  f.org.saveInstance({ ...key, expectedRevision: record.revision, patch: { skills: [{ id: 'instance', name: '实例技能', desc: 'PRIVATE_SKILL_BODY' }] } });
  f.org.instanceFiles({ action: 'write', ...key, name: '需求.txt', content: 'PRIVATE_FILE_BODY', expectedRevision: 0 });
  const result = await f.importer().inspect({ batchId: batch.batchId }), details = result.botDetails[botId];
  assert.equal(details.instanceId, record.instanceId); assert.equal(details.skills[0].name, '实例技能');
  assert.equal(details.skills[0].source, 'instance'); assert.equal(details.skills[0].descriptionPresent, true);
  assert.equal(details.files[0].name, '需求.txt'); assert.equal(details.directoryScope.status, 'not-inspected');
  for (const sentinel of ['GLOBAL_PRIVATE_SKILL', 'GLOBAL_BODY', 'PRIVATE_SKILL_BODY', 'PRIVATE_FILE_BODY', 'SENTINEL_EXISTING_KEY']) assert(!JSON.stringify(result).includes(sentinel));
  assert.match(result.botDetails[batch.botIds[2]].execution.unsupportedReason, /空间会话/);
  await assert.rejects(f.importer().inspect({ batchId: 'missing' }), { code: 'WORKSPACE_PLAN_INVALID' });
});
test('directory summary separates direct and active project associations from unassociated space roots', () => {
  const rows = { BotInstanceRef: [{ id: 'ref', botId: 'bot' }], Project: [{ id: 'active' }, { id: 'old', archivedAt: 1 }],
    Thread: [{ botRef: { id: 'ref' }, primaryProjectId: 'old' }], RootBinding: [{ id: 'direct' }, { id: 'project' }, { id: 'archived' }] };
  const relation = (predicate, type, subject, target) => ({ predicate, subjectRef: { type, id: subject }, objectRef: { id: target } });
  const workspace = { repository: { listEntities: ({ type }) => rows[type] || [], queryRelations: () => [
    relation('bot_owns_root', 'BotInstanceRef', 'ref', 'direct'), relation('bot_owns_project', 'BotInstanceRef', 'ref', 'active'),
    relation('bot_owns_project', 'BotInstanceRef', 'ref', 'old'), relation('project_binds_root', 'Project', 'active', 'project'),
    relation('project_binds_root', 'Project', 'old', 'archived')] }, publicRoot: r => ({ ...r, path: '/example/' + r.id, status: 'online' }) };
  assert.deepEqual(directoryScope(workspace, 'space', 'bot').roots.map(r => r.association), ['direct', 'project', 'space-only']);
});
test('edited initialization preserves existing bots/config and imports inert mixed executors', async t => {
  const f = await fixture(t), original = copy(f.state.bots[0]), configuration = copy(f.config), imp = f.importer(), p = imp.preview(bundle());
  p.draft.bots[1].name = '知识管理员'; p.draft.bots[0].model = 'chosen-model'; p.draft.bots[2].model = 'chosen-codex';
  const r = await imp.apply({ previewToken: p.previewToken, draft: p.draft });
  assert.deepEqual(f.state.bots[0], original); assert.equal(f.state.primaryBotId, 'owner'); assert.equal(f.state.activeId, 'owner');
  assert.deepEqual(f.config.profiles[0], configuration.profiles[0]); assert.equal(f.config.activeProfileId, configuration.activeProfileId);
  assert.equal(f.config.profiles.at(-1).apiKey, '');
  const [dsh, pi, codex] = r.batch.botIds.map(id => f.state.bots.find(b => b.id === id));
  assert.equal(dsh.harness, 'dsh'); assert.equal(dsh.model, 'chosen-model'); assert.equal(pi.harness, 'pi'); assert.equal(pi.name, '知识管理员');
  assert.equal(codex.agent.id, 'codex'); assert.equal(codex.agent.transport, 'appserver'); assert.equal(codex.agent.model, 'chosen-codex'); assert.equal(codex.agentWorkspaceNeedsSetup, undefined);
  assert.throws(() => executorBindingFromBot(codex), { code: 'EXECUTOR_BINDING_INVALID' });
  for (const b of [dsh, pi, codex]) { assert.equal(b.toolsEnabled, false); assert.equal(b.containerEnabled, false); assert.equal(b.supervisionEnabled, false); assert(!b.executorBinding); }
  assert.equal(f.org.state().spaces.length, 2); assert.equal(r.batch.status, 'applied');
});
test('reimport and repeated submit return one persisted batch and space', async t => {
  const f = await fixture(t), first = await f.apply();
  await f.close(); await f.reload();
  const imp = f.importer(), p = imp.preview(bundle()); assert.equal(p.existing.batchId, first.batchId);
  const r = await imp.apply({ previewToken: p.previewToken, draft: p.draft });
  assert.equal(r.duplicate, true); assert.equal(f.state.bots.length, 4); assert.equal(f.org.state().spaces.length, 2);
});
test('partial initialization resumes with the same bots and no duplicated providers', async t => {
  const f = await fixture(t), imp = f.importer(), p = imp.preview(bundle()); f.failCreate();
  await assert.rejects(imp.apply({ previewToken: p.previewToken, draft: p.draft }), /injected/);
  assert.equal(f.state.bots.length, 4); assert.equal(loadLedger(f.home).batches[0].status, 'initializing');
  await f.close(); await f.reload();
  const resumed = f.importer(), preview = resumed.preview(bundle());
  await resumed.apply({ previewToken: preview.previewToken, draft: preview.draft });
  assert.equal(f.state.bots.length, 4); assert.equal(f.config.profiles.length, 2); assert.equal(f.org.state().spaces.length, 2);
});
test('stale preview, invalid edits and busy host never commit', async t => {
  const f = await fixture(t), imp = f.importer(), p = imp.preview(bundle());
  f.setIdle(false); await assert.rejects(imp.apply({ previewToken: p.previewToken, draft: p.draft }), { code: 'WORKSPACE_PLAN_BUSY' }); f.setIdle(true);
  const invalid = copy(p.draft); invalid.bots[0].executorId = 'agent:kimi';
  await assert.rejects(imp.apply({ previewToken: p.previewToken, draft: invalid }), { code: 'WORKSPACE_PLAN_INVALID' });
  f.state.bots[0].name = 'changed'; await assert.rejects(imp.apply({ previewToken: p.previewToken, draft: p.draft }), { code: 'WORKSPACE_PLAN_STALE' });
  assert.equal(loadLedger(f.home).batches.length, 0);
});
test('reset requires reviewed exact confirmation and refuses drift', async t => {
  const f = await fixture(t), batch = await f.apply(), reset = f.reset(), preview = reset.preview({ batchId: batch.batchId });
  assert.throws(() => reset.schedule({ resetToken: preview.resetToken }), { code: 'WORKSPACE_PLAN_CONFIRMATION' });
  assert.equal(reset.pending(), null);
  f.state.bots.at(-1).persona = 'edited'; write(path.join(f.home, 'bots.json'), f.state);
  assert.throws(() => reset.schedule({ resetToken: preview.resetToken, confirmation: '确认重置这个空间' }), { code: 'WORKSPACE_PLAN_STALE' });
});
test('reset blocks cross-space membership and external memory grants', async t => {
  const f = await fixture(t), batch = await f.apply();
  const memory = f.org.memory({ spaceId: batch.spaceId, botId: batch.botIds[0], command: { type: 'remember', record: {
    id: 'shared_memory', kind: 'shared', text: 'shared work', readerBotIds: [batch.botIds[0], 'owner'], writerBotIds: [batch.botIds[0]], allowedOrgSpaceIds: [batch.spaceId] } } });
  assert(memory);
  assert(loadResetSnapshot(f.home, batch.batchId).conflicts.some(c => c.includes('共享')));
  f.org.createSpace({ name: '另一个空间', memberBotIds: [batch.botIds[0]], leaderBotId: batch.botIds[0], requestId: 'other' });
  assert(loadResetSnapshot(f.home, batch.batchId).conflicts.some(c => c.includes('另一个空间')));
});
test('reset verifies full backup, preserves config/files/history and removes only owned identities', async t => {
  const f = await fixture(t), batch = await f.apply();
  const work = path.join(f.home, 'spaces', batch.botIds[0], 'files'); fs.mkdirSync(work, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(work, 'keep.txt'), 'KEEP_WORK', { mode: 0o600 });
  const configBefore = fs.readFileSync(path.join(f.home, 'config.json'));
  const oldOwner = copy(f.state.bots[0]), conversationBefore = fs.readFileSync(path.join(f.home, 'org-workspaces/conversations.json'));
  const reset = f.reset(), preview = reset.preview({ batchId: batch.batchId });
  reset.schedule({ resetToken: preview.resetToken, confirmation: '确认重置这个空间' }); await f.close();
  const result = await prepareWorkspacePlanReset({ home: f.home, isBoundaryHeld: () => true });
  assert.equal(result.status, 'reset'); await verifyArchive({ archiveDirectory: result.backupPath });
  assert(fs.readFileSync(path.join(f.home, 'config.json')).equals(configBefore));
  assert(fs.readFileSync(path.join(f.home, 'org-workspaces/conversations.json')).equals(conversationBefore));
  assert.equal(fs.readFileSync(path.join(work, 'keep.txt'), 'utf8'), 'KEEP_WORK');
  await f.reload(); assert.deepEqual(f.state.bots, [oldOwner]); assert.equal(f.org.state().spaces.length, 1);
  assert.equal(f.org.state().spaces[0].id, f.originalSpace.id); assert.equal(loadLedger(f.home).batches[0].status, 'reset');
  assert.equal(f.reset().pending(), null);
  const archivedLedger = JSON.parse(fs.readFileSync(path.join(result.backupPath, 'data/profile/workspace-plan-imports.json')));
  assert.equal(archivedLedger.batches[0].status, 'applied'); assert(!archivedLedger.pendingReset);
  const newBatch = await f.apply(); assert.notEqual(newBatch.batchId, batch.batchId);
  assert(newBatch.botIds.every(id => !batch.botIds.includes(id)));
});
test('backup failure prevents every destructive write', async t => {
  const f = await fixture(t), batch = await f.apply(), reset = f.reset(), p = reset.preview({ batchId: batch.batchId });
  reset.schedule({ resetToken: p.resetToken, confirmation: '确认重置这个空间' }); await f.close();
  const before = fs.readFileSync(path.join(f.home, 'bots.json'));
  fs.symlinkSync('/tmp', path.join(f.home, 'unsafe-link'));
  await assert.rejects(prepareWorkspacePlanReset({ home: f.home, isBoundaryHeld: () => true }));
  assert(fs.readFileSync(path.join(f.home, 'bots.json')).equals(before)); assert.equal(loadLedger(f.home).batches[0].status, 'applied');
});
test('reset respects the live organization lock and does not archive runtime leases', async t => {
  const f = await fixture(t), batch = await f.apply(), reset = f.reset(), p = reset.preview({ batchId: batch.batchId });
  reset.schedule({ resetToken: p.resetToken, confirmation: '确认重置这个空间' });
  await assert.rejects(prepareWorkspacePlanReset({ home: f.home, isBoundaryHeld: () => true }), { code: 'NODE_HOME_LOCKED' });
  assert.equal(f.state.bots.length, 4); await f.close();
  const rootLock = await acquireNodeInstanceLock(f.home);
  try { await assert.rejects(prepareWorkspacePlanReset({ home: f.home, isBoundaryHeld: () => true }), { code: 'NODE_HOME_LOCKED' }); }
  finally { await rootLock.release(); }
  const r = await prepareWorkspacePlanReset({ home: f.home, isBoundaryHeld: () => true });
  const manifest = read(path.join(r.backupPath, 'manifest.json'), null);
  assert(!manifest.files.some(file => file.path.endsWith('/.node-instance.lock')));
  assert.deepEqual(new Store(f.home).load().bots.map(bot => bot.id), ['owner']);
  const file = path.join(f.home, 'bots.json');
  fs.writeFileSync(file, 'CORRUPT', { mode: 0o600 });
  assert.throws(() => new Store(f.home).load(), { code: 'MEMORY_RECOVERY_REQUIRED' }, 'a backup cannot resurrect reset Bots');
  assert.equal(fs.readFileSync(file, 'utf8'), 'CORRUPT');
});
test('legacy root organization references prevent reset', async t => {
  const f = await fixture(t), batch = await f.apply();
  const legacy = await openOrgMemoryStore({ home: f.home, organization: { primaryBotId: 'owner', botIds: f.state.bots.map(b => b.id),
    spaces: [{ id: 'legacy_space', name: 'Legacy space', leaderBotId: batch.botIds[0], memberBotIds: [batch.botIds[0]], groupConversationId: 'group:legacy_space' }] } });
  try { assert(loadResetSnapshot(f.home, batch.batchId).conflicts.some(c => c.includes('兼容组织'))); } finally { await legacy.close(); }
});
test('personal project references block reset while automatic daily threads do not', async t => {
  const f = await fixture(t), batch = await f.apply(), dir = path.join(f.home, 'unified-workspace');
  fs.mkdirSync(dir, { mode: 0o700 });
  const db = openUnifiedWorkspaceStore({ file: path.join(dir, 'workspace.db'), authorize: () => true });
  const actorRef = { sourceType: 'human', storeId: 'local', nativeId: 'owner' };
  const put = entity => db.putEntity({ spaceId: 'personal', operationId: 'put-' + entity.id, actorRef, entity });
  try {
    put({ type: 'BotInstanceRef', id: 'imported_ref', botId: batch.botIds[0], personalIdentityRef: { sourceType: 'bot', storeId: 'bots', nativeId: batch.botIds[0] } });
    put({ type: 'Thread', id: 'daily', title: 'Daily', kind: 'daily', botRef: { type: 'BotInstanceRef', id: 'imported_ref' }, messageSourceRef: { sourceType: 'bot-messages', storeId: 'bots', nativeId: batch.botIds[0] } });
    assert.deepEqual(loadResetSnapshot(f.home, batch.batchId).conflicts, []);
    put({ type: 'Project', id: 'outside_project', name: 'Outside project', defaultBotRef: { type: 'BotInstanceRef', id: 'imported_ref' } });
    assert(loadResetSnapshot(f.home, batch.batchId).conflicts.some(c => c.includes('个人空间')));
  } finally { db.close(); }
});
test('name collisions are resolved in the visible preview and duplicate edited names are rejected', async t => {
  const f = await fixture(t), b = bundle(); b.roles[0].name = '原有主 BOT';
  const imp = f.importer(), p = imp.preview(b); assert.equal(p.draft.bots[0].name, '原有主 BOT 2');
  p.draft.bots[1].name = p.draft.bots[0].name;
  await assert.rejects(imp.apply({ previewToken: p.previewToken, draft: p.draft }), { code: 'WORKSPACE_PLAN_INVALID' });
  assert.equal(loadLedger(f.home).batches.length, 0);
});
test('interrupted reset recovers its journal before reopening stores', async t => {
  const f = await fixture(t), batch = await f.apply(), reset = f.reset(), p = reset.preview({ batchId: batch.batchId });
  reset.schedule({ resetToken: p.resetToken, confirmation: '确认重置这个空间' }); await f.close();
  await assert.rejects(prepareWorkspacePlanReset({ home: f.home, isBoundaryHeld: () => true, fault(name) { if (name === 'bots.json') throw Error('CRASH'); } }), /CRASH/);
  assert(fs.existsSync(path.join(lifecycleRoot(f.home), 'journal.json')));
  const r = await prepareWorkspacePlanReset({ home: f.home, isBoundaryHeld: () => true }); assert.equal(r.status, 'recovered');
  await f.reload(); assert.equal(f.state.bots.length, 1); assert.equal(f.org.state().spaces.length, 1); assert.equal(loadLedger(f.home).batches[0].status, 'reset');
});
test('reset supports retained history larger than 16 MiB without a restart loop', async t => {
  const f = await fixture(t), batch = await f.apply();
  f.state.bots[0].messages = [{ role: 'user', text: 'x'.repeat(17 * 1024 * 1024) }];
  write(path.join(f.home, 'bots.json'), f.state);
  const reset = f.reset(), p = reset.preview({ batchId: batch.batchId });
  reset.schedule({ resetToken: p.resetToken, confirmation: '确认重置这个空间' }); await f.close();
  const r = await prepareWorkspacePlanReset({ home: f.home, isBoundaryHeld: () => true });
  assert.equal(r.status, 'reset');
  assert.equal(read(path.join(f.home, 'bots.json'), null).bots[0].messages[0].text.length, 17 * 1024 * 1024);
  assert.equal(reset.pending(), null);
});
test('startup rejects missing write fence and cancels changed reset intent without deleting', async t => {
  const f = await fixture(t), batch = await f.apply(), reset = f.reset(), p = reset.preview({ batchId: batch.batchId });
  reset.schedule({ resetToken: p.resetToken, confirmation: '确认重置这个空间' }); await f.close();
  await assert.rejects(prepareWorkspacePlanReset({ home: f.home, isBoundaryHeld: () => false }), { code: 'HOST_WRITE_FENCE_REQUIRED' });
  f.state.bots.at(-1).persona = 'new work'; write(path.join(f.home, 'bots.json'), f.state);
  const before = hash(read(path.join(f.home, 'bots.json'), null));
  assert.equal((await prepareWorkspacePlanReset({ home: f.home, isBoundaryHeld: () => true })).status, 'cancelled');
  assert.equal(hash(read(path.join(f.home, 'bots.json'), null)), before); assert.equal(reset.pending(), null);
});
test('adapter refuses unsupported schemas, executors and role identity collisions', () => {
  assert.throws(() => adaptWorkflow({ ...bundle(), schemaVersion: 'openbot.meta-profile/1' }));
  const b = bundle(); b.roles[0].executorRecommendation.primaryBinding = 'agent:kimi'; assert.throws(() => adaptWorkflow(b));
  const c = bundle(); c.roles[1].id = c.roles[0].id; assert.throws(() => adaptWorkflow(c));
});

test('desktop reset refuses unconfigured storage before scheduling and uses the verified external root', async t => {
  const f = await fixture(t), batch = await f.apply();
  const reset = createWorkspacePlanReset({ home: f.home, isIdle: () => true, requireExternalBackup: true });
  assert.throws(() => reset.preview({ batchId: batch.batchId }), { code: 'UW_BACKUP_STORAGE_UNAVAILABLE' });
  assert.equal(reset.pending(), null);
  const location = require('../src/unified-backup-location'), root = path.join(f.root, 'external');
  fs.mkdirSync(root, { mode: 0o700 }); let available = true;
  const assertCurrent = () => { if (!available) throw Object.assign(Error('disk disconnected'), { code: 'UW_BACKUP_STORAGE_UNAVAILABLE' }); return true; };
  t.mock.method(location, 'resolveBackupLocation', (home, explicit) => {
    assertCurrent(); assert.equal(home, f.home); if (explicit !== undefined) assert.equal(explicit, root);
    return { home, root, configured: true, assertCurrent };
  });
  const p = reset.preview({ batchId: batch.batchId }); assert.equal(p.summary.backupRoot, root);
  reset.schedule({ resetToken: p.resetToken, confirmation: '确认重置这个空间' }); await f.close();
  const before = fs.readFileSync(path.join(f.home, 'bots.json')); available = false;
  await assert.rejects(prepareWorkspacePlanReset({ home: f.home, isBoundaryHeld: () => true, requireExternalBackup: true }), { code: 'UW_BACKUP_STORAGE_UNAVAILABLE' });
  assert.deepEqual(fs.readFileSync(path.join(f.home, 'bots.json')), before); assert.ok(reset.pending());
  assert.equal(fs.existsSync(f.home + '.unified-recovery'), false);
  available = true;
  const r = await prepareWorkspacePlanReset({ home: f.home, isBoundaryHeld: () => true, requireExternalBackup: true });
  assert.equal(r.status, 'reset'); assert.ok(r.backupPath.startsWith(root + '/'));
  await verifyArchive({ archiveDirectory: r.backupPath });
  assert.deepEqual(fs.readFileSync(path.join(r.backupPath, 'data/profile/bots.json')), before);
  await f.reload(); assert.deepEqual(f.state.bots.map(b => b.id), ['owner']);
});

test('changing backup destination invalidates a previously shown reset confirmation', async t => {
  const f = await fixture(t), batch = await f.apply(), location = require('../src/unified-backup-location');
  let root = path.join(f.root, 'external-one');
  t.mock.method(location, 'resolveBackupLocation', () => ({ home: f.home, root, configured: true, assertCurrent: () => true }));
  const reset = createWorkspacePlanReset({ home: f.home, isIdle: () => true, requireExternalBackup: true });
  const p = reset.preview({ batchId: batch.batchId }); root = path.join(f.root, 'external-two');
  assert.throws(() => reset.schedule({ resetToken: p.resetToken, confirmation: '确认重置这个空间' }), { code: 'WORKSPACE_PLAN_STALE' });
  assert.equal(reset.pending(), null);
});
