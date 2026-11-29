'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { LocalDiscoveryHost } = require('../src/local-discovery-host');
const { createOwnerSettingsActions } = require('../src/agent-settings-owner-actions');
const { createAgentSettingsService, SETTINGS_CAPABILITIES } = require('../src/agent-settings-service');
const { computeSkillContentHashes } = require('../src/control-plane-sync');

const clone = value => structuredClone(value);

function makeTempEnv(t, prefix = 'openbot-cp-gov-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const userDataDir = path.join(root, 'userData');
  const hostDir = path.join(userDataDir, 'local-discovery');
  const homedir = path.join(root, 'home');
  const sharedPoolDir = path.join(homedir, '.agents', 'skills');
  const codexHome = path.join(homedir, '.codex');
  const claudeHome = path.join(homedir, '.claude');
  const projectDir = path.join(root, 'projects', 'alpha-app');
  const reportsDir = path.join(hostDir, 'reports');
  const handoffDir = path.join(hostDir, 'project-handoffs');

  for (const d of [
    userDataDir,
    hostDir,
    homedir,
    path.join(homedir, '.agents'),
    sharedPoolDir,
    path.join(codexHome, 'skills', 'alpha-skill'),
    path.join(claudeHome, 'skills', 'alpha-skill'),
    projectDir,
    reportsDir,
    handoffDir
  ]) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  }

  fs.writeFileSync(path.join(projectDir, 'package.json'), JSON.stringify({ name: 'alpha-app', version: '1.0.0' }));
  fs.writeFileSync(
    path.join(codexHome, 'skills', 'alpha-skill', 'SKILL.md'),
    '---\nname: alpha-skill\ndescription: Codex version\n---\n\n# Alpha\nUse codex workflow v1.\n'
  );
  fs.writeFileSync(
    path.join(claudeHome, 'skills', 'alpha-skill', 'SKILL.md'),
    '---\nname: alpha-skill\ndescription: Claude version\n---\n\n# Alpha\nUse claude workflow v2.\n'
  );

  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, userDataDir, hostDir, homedir, sharedPoolDir, codexHome, claudeHome, projectDir, reportsDir, handoffDir };
}

function makeFakeWorkspace(projectDir) {
  return {
    selection: () => ({ spaceId: 'personal', scopeRevision: 1, bots: [] }),
    repository: { listEntities: () => [], queryRelations: () => [] },
    list: () => [],
    roots: () => [{ id: 'root-1', path: projectDir, canonicalPath: fs.realpathSync(projectDir) }],
    projects: () => []
  };
}

function makeFakeHost(t, env, { bots, commitBotUpdate = null } = {}) {
  let stateBots = clone(bots || []);
  const host = new LocalDiscoveryHost({
    dir: env.hostDir,
    userDataDir: env.userDataDir,
    homedir: env.homedir,
    sharedPoolDir: env.sharedPoolDir,
    reportsDir: env.reportsDir,
    handoffDir: env.handoffDir,
    authorize: scope => {
      if (!scope || scope.spaceId !== 'personal') throw Object.assign(new Error('denied'), { code: 'DISCOVERY_SCOPE' });
      return true;
    },
    getBots: () => stateBots,
    analyze: async () => ({ recommendations: [] }),
    apply: async () => ({ ok: true }),
    agentHomes: [
      { id: 'codex-1', runtime: 'codex', path: env.codexHome },
      { id: 'claude-1', runtime: 'claude', path: env.claudeHome }
    ],
    commitBotUpdate,
    controlPlanePollMs: 60000,
    controlPlaneDebounceMs: 30
  });
  t.after(async () => {
    await host.close();
  });
  return {
    host,
    getBots: () => stateBots,
    setBots: next => { stateBots = clone(next); }
  };
}

test('LocalDiscoveryHost watches agent homes, updates revision/diff, and injects sanitized controlPlane summary', async t => {
  const env = makeTempEnv(t);
  const oldBody = '---\nname: alpha-skill\n---\n\n# Alpha\nOld pinned body.\n';
  const oldHash = computeSkillContentHashes(oldBody).canonicalHash;
  const { host } = makeFakeHost(t, env, {
    bots: [
      {
        id: 'bot-alpha',
        name: 'Alpha Bot',
        apiKey: 'SECRET_SHOULD_NOT_LEAK',
        attachedLocalSkills: [
          {
            slug: 'alpha-skill',
            syncPolicy: 'pinned',
            sourceRuntime: 'codex',
            baseContentHash: oldHash,
            pinnedContentHash: oldHash,
            pinnedBody: oldBody
          }
        ]
      }
    ]
  });

  const scope = { spaceId: 'personal', scopeRevision: 1 };
  const workspace = makeFakeWorkspace(env.projectDir);
  await host.chooseRoots(scope, [path.dirname(env.projectDir)]);
  await host.ensureInventoryForOverview(scope, workspace);
  const reportState = host.persistOverviewIfReady(scope, workspace);
  assert.equal(reportState.status, 'saved');

  const status1 = host.getControlPlaneStatus();
  assert.ok(status1.revision >= 1);
  assert.ok(status1.merkleRoot);
  assert.ok(status1.watchedDirsCount + status1.degradedDirsCount >= 2);
  assert.ok(['native-watch', 'degraded-polling'].includes(status1.watcherMode));
  assert.ok(status1.driftCount >= 1);

  const preview = host.previewProjects(scope, workspace);
  assert.ok(preview.controlPlane);
  assert.equal(preview.controlPlane.revision, status1.revision);
  assert.equal(preview.controlPlane.merkleRoot, status1.merkleRoot);
  assert.ok(preview.controlPlane.botSyncSummary.upstreamAhead >= 1);
  assert.equal(preview.controlPlane.botSyncByBot['bot-alpha'].bindings[0].state, 'UPSTREAM_AHEAD');

  const serialized = JSON.stringify(preview.controlPlane);
  assert.equal(serialized.includes('SECRET_SHOULD_NOT_LEAK'), false);
  assert.equal(serialized.includes('Old pinned body'), false);
  assert.equal(serialized.includes(env.codexHome), false);

  const events = [];
  const unsubscribe = host.subscribeControlPlane(evt => events.push(evt));
  try {
    fs.writeFileSync(
      path.join(env.codexHome, 'skills', 'alpha-skill', 'SKILL.md'),
      '---\nname: alpha-skill\ndescription: Codex version\n---\n\n# Alpha\nUse codex workflow v2.\n'
    );
    const status2 = await host.refreshControlPlane({ reason: 'test-edit' });
    assert.ok(status2.revision > status1.revision);
    assert.notEqual(status2.merkleRoot, status1.merkleRoot);
    assert.ok(events.length >= 1);

    const diff = host.getControlPlaneDiff(status1.revision);
    assert.equal(diff.currentRevision, status2.revision);
    assert.ok(diff.deltas.length >= 1);
  } finally {
    unsubscribe();
  }
});

test('proposeControlPlaneSync and applyControlPlaneSync enforce planHash, secret scan, external volume policy, idempotency, and atomic rollback', async t => {
  const env = makeTempEnv(t);
  const { host } = makeFakeHost(t, env, { bots: [{ id: 'bot-1', name: 'Bot One' }] });
  const scope = { spaceId: 'personal', scopeRevision: 1 };
  const targetSkillPath = path.join(env.sharedPoolDir, 'alpha-skill', 'SKILL.md');

  // 1. Default external-volume denial (TMPDIR is under /Volumes/SanDisk/...)
  const blockedExtPlan = await host.proposeControlPlaneSync(scope, [
    { type: 'promote-to-shared-pool', slug: 'alpha-skill', sourceRuntime: 'codex', targetPath: targetSkillPath }
  ]);
  assert.equal(blockedExtPlan.blocked, true);
  assert.ok(blockedExtPlan.blockReasons.some(r => r.startsWith('external_volume_write_denied')));
  await assert.rejects(
    host.applyControlPlaneSync(scope, {
      plan: blockedExtPlan,
      expectedPlanHash: blockedExtPlan.planHash,
      operationId: 'op-ext-denied-1',
      allowExternalVolumeWrite: false
    }),
    { code: 'EXTERNAL_VOLUME_WRITE_DENIED' }
  );
  assert.equal(fs.existsSync(targetSkillPath), false);

  // 2. Plan hash tampering check
  const allowedExtPlan = await host.proposeControlPlaneSync(scope, [
    { type: 'promote-to-shared-pool', slug: 'alpha-skill', sourceRuntime: 'codex', targetPath: targetSkillPath }
  ], { allowExternalVolumeWrite: true });
  assert.equal(allowedExtPlan.blocked, false);
  await assert.rejects(
    host.applyControlPlaneSync(scope, {
      plan: allowedExtPlan,
      expectedPlanHash: '0'.repeat(64),
      operationId: 'op-bad-hash-1',
      allowExternalVolumeWrite: true
    }),
    { code: 'PLAN_HASH_MISMATCH' }
  );

  // 3. BLOCKED_UNSAFE_UPSTREAM when skill contains secret material
  const secretSkillDir = path.join(env.codexHome, 'skills', 'leaky-skill');
  fs.mkdirSync(secretSkillDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(secretSkillDir, 'SKILL.md'),
    '---\nname: leaky-skill\n---\n\nOPENAI_API_KEY=sk-1234567890abcdefghijklmnop\n'
  );
  const unsafePlan = await host.proposeControlPlaneSync(scope, [
    { type: 'promote-to-shared-pool', slug: 'leaky-skill', sourceRuntime: 'codex' }
  ], { allowExternalVolumeWrite: true });
  assert.equal(unsafePlan.blocked, true);
  assert.ok(unsafePlan.blockReasons.some(r => r.includes('unsafe_secret_material')));
  assert.equal(JSON.stringify(unsafePlan.redactedDiff).includes('sk-1234567890'), false);
  await assert.rejects(
    host.applyControlPlaneSync(scope, {
      plan: unsafePlan,
      expectedPlanHash: unsafePlan.planHash,
      operationId: 'op-unsafe-1',
      allowExternalVolumeWrite: true
    }),
    { code: 'UNSAFE_SKILL_CONTENT' }
  );

  // 4. Actual promote-to-shared-pool + align-agent-copy + idempotency + atomic rollback
  const codexBetaDir = path.join(env.codexHome, 'skills', 'beta-skill');
  fs.mkdirSync(codexBetaDir, { recursive: true, mode: 0o700 });
  const betaBody = '---\nname: beta-skill\n---\n\n# Beta\nShared replica skill body.\n';
  fs.writeFileSync(path.join(codexBetaDir, 'SKILL.md'), betaBody);
  const sharedBetaTarget = path.join(env.sharedPoolDir, 'beta-skill', 'SKILL.md');
  const claudeBetaTarget = path.join(env.claudeHome, 'skills', 'beta-skill', 'SKILL.md');
  const betaPlan = await host.proposeControlPlaneSync(scope, [
    { type: 'promote-to-shared-pool', slug: 'beta-skill', sourceRuntime: 'codex', targetPath: sharedBetaTarget },
    { type: 'align-agent-copy', slug: 'beta-skill', sourceRuntime: 'codex', targetRuntime: 'claude', targetPath: claudeBetaTarget }
  ], { allowExternalVolumeWrite: true });
  const betaReceipt = await host.applyControlPlaneSync(scope, {
    plan: betaPlan,
    expectedPlanHash: betaPlan.planHash,
    operationId: 'op-promote-beta-0',
    allowExternalVolumeWrite: true
  });
  assert.ok(betaReceipt.statusSnapshot.replicatedSyncedCount >= 1);
  assert.ok(betaReceipt.statusSnapshot.summary.sharedSkillCount >= 1);
  assert.equal(fs.existsSync(claudeBetaTarget), true);
  await host.rollbackControlPlaneSync(scope, { operationId: 'op-promote-beta-0' });
  assert.equal(fs.existsSync(sharedBetaTarget), false);
  assert.equal(fs.existsSync(claudeBetaTarget), false);

  const applyReceipt = await host.applyControlPlaneSync(scope, {
    plan: allowedExtPlan,
    expectedPlanHash: allowedExtPlan.planHash,
    operationId: 'op-promote-alpha-1',
    allowExternalVolumeWrite: true
  });
  assert.equal(applyReceipt.ok, true);
  assert.equal(applyReceipt.status, 'committed');
  assert.equal(fs.existsSync(targetSkillPath), true);
  assert.match(fs.readFileSync(targetSkillPath, 'utf8'), /Use codex workflow v1/);
  assert.ok(applyReceipt.statusSnapshot.summary.sharedSkillCount >= 1);

  const idempotentReceipt = await host.applyControlPlaneSync(scope, {
    plan: allowedExtPlan,
    expectedPlanHash: allowedExtPlan.planHash,
    operationId: 'op-promote-alpha-1',
    allowExternalVolumeWrite: true
  });
  assert.equal(idempotentReceipt.ok, true);
  assert.equal(idempotentReceipt.operationId, applyReceipt.operationId);
  assert.equal(idempotentReceipt.planHash, applyReceipt.planHash);
  assert.equal(idempotentReceipt.appliedAt, applyReceipt.appliedAt);

  await assert.rejects(
    host.applyControlPlaneSync(scope, {
      plan: betaPlan,
      expectedPlanHash: betaPlan.planHash,
      operationId: 'op-promote-alpha-1',
      allowExternalVolumeWrite: true
    }),
    { code: 'OPERATION_ID_CONFLICT' }
  );

  const rollbackReceipt = await host.rollbackControlPlaneSync(scope, { operationId: 'op-promote-alpha-1' });
  assert.equal(rollbackReceipt.ok, true);
  assert.equal(rollbackReceipt.status, 'rolled_back');
  assert.equal(rollbackReceipt.restoredFiles, 1);
  assert.equal(fs.existsSync(targetSkillPath), false);

  // 5. Overwrite existing file & rollback restores original content
  fs.mkdirSync(path.dirname(targetSkillPath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(targetSkillPath, '---\nname: alpha-skill\n---\n\nOriginal shared body.\n');
  const overwriteReceipt = await host.applyControlPlaneSync(scope, {
    plan: allowedExtPlan,
    expectedPlanHash: allowedExtPlan.planHash,
    operationId: 'op-overwrite-alpha-2',
    allowExternalVolumeWrite: true
  });
  assert.equal(overwriteReceipt.ok, true);
  assert.match(fs.readFileSync(targetSkillPath, 'utf8'), /Use codex workflow v1/);

  await host.rollbackControlPlaneSync(scope, { operationId: 'op-overwrite-alpha-2' });
  assert.equal(fs.readFileSync(targetSkillPath, 'utf8'), '---\nname: alpha-skill\n---\n\nOriginal shared body.\n');
});

test('agent-settings-service exposes 5 control-plane capabilities with approval gate and atomic bot pin + rollback', async t => {
  const env = makeTempEnv(t);
  const oldBody = '---\nname: alpha-skill\n---\n\n# Alpha\nPinned old v0.\n';
  const oldHash = computeSkillContentHashes(oldBody).canonicalHash;
  const newCodexBody = fs.readFileSync(path.join(env.codexHome, 'skills', 'alpha-skill', 'SKILL.md'), 'utf8');
  const newCodexHash = computeSkillContentHashes(newCodexBody).canonicalHash;

  let state = {
    primaryBotId: 'owner',
    bots: [
      {
        id: 'owner',
        name: 'Owner',
        settingsRevision: 1,
        attachedLocalSkills: [
          {
            slug: 'alpha-skill',
            syncPolicy: 'pinned',
            sourceRuntime: 'codex',
            baseContentHash: oldHash,
            pinnedContentHash: oldHash,
            materializedHash: oldHash,
            pinnedBody: oldBody
          }
        ]
      }
    ],
    shared: { files: [], skills: [] }
  };

  const { host, setBots } = makeFakeHost(t, env, { bots: state.bots });
  const discoveryWorkspace = makeFakeWorkspace(env.projectDir);
  await host.chooseRoots({ spaceId: 'personal', scopeRevision: 1 }, [path.dirname(env.projectDir)]);
  await host.ensureInventoryForOverview({ spaceId: 'personal', scopeRevision: 1 }, discoveryWorkspace);

  const approvals = [];
  const audits = [];
  let approveDecision = true;
  const invoke = async () => ({ ok: true });
  invoke.supports = () => false;

  const ownerAction = createOwnerSettingsActions({
    invoke,
    getState: () => state,
    commitState: (next, ctx) => {
      ctx.assertAuthorized();
      state = clone(next);
      setBots(state.bots);
      return { ok: true };
    },
    getLocalDiscoveryHost: async () => host
  });

  const service = createAgentSettingsService({
    getState: () => state,
    ownerAction,
    approve: async detail => {
      approvals.push(detail);
      return { approved: approveDecision };
    },
    audit: async event => {
      audits.push(event);
    }
  });

  for (const [id, operation, sensitive] of [
    ['control-plane.status', 'read', false],
    ['control-plane.diff', 'read', false],
    ['control-plane.propose-sync', 'read', false],
    ['control-plane.apply-sync', 'write', true],
    ['control-plane.rollback-sync', 'write', true]
  ]) {
    const cap = SETTINGS_CAPABILITIES.find(c => c.id === id);
    assert.ok(cap, `Missing capability ${id}`);
    assert.equal(cap.domain, 'skills');
    assert.equal(cap.operation, operation);
    assert.equal(cap.sensitive, sensitive);
  }

  const ownerDeps = service.depsFor({ botId: 'owner', spaceId: null, mode: 'private' });

  // Read-only status, diff, propose-sync require zero approval
  const statusRes = await ownerDeps.settingsAction({ actionId: 'control-plane.status', args: {} });
  assert.equal(statusRes.ok, true);
  assert.ok(statusRes.status.revision >= 1);

  const diffRes = await ownerDeps.settingsAction({ actionId: 'control-plane.diff', args: { sinceRevision: 0 } });
  assert.equal(diffRes.ok, true);
  assert.ok(Array.isArray(diffRes.diff.deltas));

  const proposeRes = await ownerDeps.settingsAction({
    actionId: 'control-plane.propose-sync',
    args: {
      actions: [{ type: 'upgrade-bot-pin', botId: 'owner', slug: 'alpha-skill', sourceRuntime: 'codex' }]
    }
  });
  assert.equal(proposeRes.ok, true);
  assert.equal(proposeRes.plan.blocked, false);
  assert.ok(/^[a-f0-9]{64}$/.test(proposeRes.plan.planHash));
  assert.equal(approvals.length, 0);

  // Write action blocked when approval is denied
  approveDecision = false;
  await assert.rejects(
    ownerDeps.settingsAction({
      actionId: 'control-plane.apply-sync',
      args: {
        plan: proposeRes.plan,
        expectedPlanHash: proposeRes.plan.planHash,
        operationId: 'op-bot-pin-denied'
      }
    }),
    { code: 'SETTINGS_APPROVAL_DENIED' }
  );
  assert.equal(approvals.length, 1);
  assert.equal(state.bots[0].attachedLocalSkills[0].pinnedContentHash, oldHash);

  // Approved apply-sync updates attachedLocalSkills + settingsRevision atomically
  approveDecision = true;
  const applyRes = await ownerDeps.settingsAction({
    actionId: 'control-plane.apply-sync',
    args: {
      plan: proposeRes.plan,
      expectedPlanHash: proposeRes.plan.planHash,
      operationId: 'op-bot-pin-upgrade-1'
    }
  });
  assert.equal(applyRes.ok, true);
  assert.equal(applyRes.status, 'committed');
  assert.equal(approvals.length, 2);
  assert.equal(state.bots[0].settingsRevision, 2);
  assert.equal(state.bots[0].attachedLocalSkills[0].pinnedContentHash, newCodexHash);
  assert.equal(state.bots[0].attachedLocalSkills[0].baseContentHash, newCodexHash);
  assert.equal(state.bots[0].attachedLocalSkills[0].pinnedBody, newCodexBody);

  const previewAfterApply = host.previewProjects({ spaceId: 'personal', scopeRevision: 1 }, discoveryWorkspace);
  assert.equal(previewAfterApply.controlPlane.botSyncByBot.owner.bindings[0].state, 'IN_SYNC');

  // Approved rollback-sync restores exact prior pinned attachment
  const rollbackRes = await ownerDeps.settingsAction({
    actionId: 'control-plane.rollback-sync',
    args: { operationId: 'op-bot-pin-upgrade-1' }
  });
  assert.equal(rollbackRes.ok, true);
  assert.equal(rollbackRes.status, 'rolled_back');
  assert.equal(rollbackRes.restoredBots, 1);
  assert.equal(approvals.length, 3);
  assert.equal(state.bots[0].settingsRevision, 3);
  assert.equal(state.bots[0].attachedLocalSkills[0].pinnedContentHash, oldHash);
  assert.equal(state.bots[0].attachedLocalSkills[0].pinnedBody, oldBody);
  assert.ok(audits.some(a => a.action === 'control-plane.apply-sync' && a.phase === 'completed'));
  assert.ok(audits.some(a => a.action === 'control-plane.rollback-sync' && a.phase === 'completed'));
});

test('LocalDiscoveryHost supports selective importExternalBots, selectAgentsFromOverview, exportSelectiveMetaProfile, and synthesizeSessionAsset', async t => {
  const env = makeTempEnv(t);
  const botSourceHome = env.homedir;
  const openbotDir = path.join(botSourceHome, 'Library', 'Application Support', 'OpenBot');
  fs.mkdirSync(openbotDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(openbotDir, 'bots.json'),
    JSON.stringify({
      bots: [
        { id: 'ext-bot-a', name: 'ReleaseCoordinator', executorId: 'codex', model: 'gpt-5', description: 'Handles release checklists' },
        { id: 'ext-bot-b', name: 'DocsReviewer', executorId: 'claude', description: 'Reviews changelog PRs' }
      ]
    })
  );

  const importedCalls = [];
  const vaultImports = [];
  let botsState = [];

  const host = new LocalDiscoveryHost({
    dir: env.hostDir,
    userDataDir: env.userDataDir,
    homedir: env.homedir,
    botSourceHome,
    sharedPoolDir: env.sharedPoolDir,
    reportsDir: env.reportsDir,
    handoffDir: env.handoffDir,
    authorize: scope => {
      if (!scope || scope.spaceId !== 'personal') throw Object.assign(new Error('denied'), { code: 'DISCOVERY_SCOPE' });
      return true;
    },
    getBots: () => botsState,
    analyze: async () => ({ recommendations: [] }),
    apply: async () => ({ ok: true }),
    agentHomes: [
      { id: 'codex-1', runtime: 'codex', path: env.codexHome },
      { id: 'claude-1', runtime: 'claude', path: env.claudeHome }
    ],
    importExternalBot: async payload => {
      importedCalls.push(clone(payload));
      const newBot = {
        id: 'bot_' + payload.candidateId,
        name: payload.draft.name,
        externalSource: { sourceId: payload.sourceId, candidateId: payload.candidateId }
      };
      botsState.push(newBot);
      return { ok: true, botId: newBot.id, name: newBot.name, reused: false };
    },
    importMetaProfileToVault: async ({ bundle, vaultName }) => {
      vaultImports.push({ bundle: clone(bundle), vaultName });
      return { ok: true, vaultCreated: true, vaultId: 'vault_new_1', vaultName, botCount: bundle.bots.length };
    },
    controlPlanePollMs: 60000,
    controlPlaneDebounceMs: 30
  });
  t.after(() => host.close());

  const scope = { spaceId: 'personal', scopeRevision: 1 };
  const workspace = makeFakeWorkspace(env.projectDir);
  await host.chooseRoots(scope, [path.dirname(env.projectDir)]);
  await host.ensureInventoryForOverview(scope, workspace);
  host.persistOverviewIfReady(scope, workspace);

  // 1. selectAgentsFromOverview
  const agentSel = await host.selectAgentsFromOverview(scope, { selectedAgentIds: ['codex'] });
  assert.deepEqual(agentSel.selectedAgentIds, ['codex']);

  // 2. synthesizeSessionAsset (skill, workflow, bot)
  const skillRes = await host.synthesizeSessionAsset(scope, workspace, {
    targetType: 'skill',
    scopeKind: 'agent',
    runtime: 'codex'
  });
  assert.equal(skillRes.ok, true);
  assert.equal(skillRes.asset.kind, 'skill');
  assert.equal(skillRes.asset.safety.safe, true);
  assert.match(skillRes.asset.content, /name:/);

  const workflowRes = await host.synthesizeSessionAsset(scope, workspace, {
    targetType: 'workflow',
    scopeKind: 'session-bucket',
    runtime: 'codex',
    bucketKey: ':automated'
  });
  assert.equal(workflowRes.ok, true);
  assert.equal(workflowRes.asset.kind, 'workflow');
  assert.equal(workflowRes.asset.safety.safe, true);

  const botRes = await host.synthesizeSessionAsset(scope, workspace, {
    targetType: 'bot',
    scopeKind: 'project',
    projectId: host.previewProjects(scope, workspace).projects[0]?.id || ''
  });
  assert.equal(botRes.ok, true);
  assert.equal(botRes.asset.kind, 'bot');
  const { validateProfile } = require('../src/meta-profile');
  assert.equal(validateProfile(botRes.asset.metaProfile).ok, true);

  // 3. importExternalBots blocks unsafe secret material in synthesized draft
  await assert.rejects(
    host.importExternalBots(scope, workspace, {
      bots: [
        {
          sourceId: 'synthesized',
          draft: { name: 'UnsafeBot', persona: 'OPENAI_API_KEY=sk-1234567890abcdefghijklmnop' }
        }
      ]
    }),
    { code: 'UNSAFE_BOT_DRAFT' }
  );
  assert.equal(importedCalls.length, 0);

  // 4. importExternalBots selectively imports OpenBot candidate + synthesized draft
  const importRes = await host.importExternalBots(scope, workspace, {
    operationId: 'op-ext-import-1',
    bots: [
      { sourceId: 'openbot', candidateId: 'ext-bot-a', executorId: 'codex' },
      { sourceId: 'synthesized', draft: botRes.asset.botDraft }
    ]
  });
  assert.equal(importRes.ok, true);
  assert.equal(importRes.imported.length, 2);
  assert.equal(importedCalls.length, 2);
  assert.equal(host._fullAnalysisCache, null);

  // 5. exportSelectiveMetaProfile + createVault
  const exportRes = await host.exportSelectiveMetaProfile(scope, workspace, {
    vaultName: 'Selected Alpha Vault',
    createVault: true,
    selectedExternalBots: [{ sourceId: 'openbot', candidateId: 'ext-bot-a' }],
    generatedBots: [botRes.asset.botDraft]
  });
  assert.equal(exportRes.ok, true);
  assert.equal(validateProfile(exportRes.metaProfile).ok, true);
  assert.equal(exportRes.vaultCreated.vaultCreated, true);
  assert.equal(vaultImports.length, 1);
  assert.equal(vaultImports[0].vaultName, 'Selected Alpha Vault');
});
