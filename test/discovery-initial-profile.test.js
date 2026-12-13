'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { scanLocalDiscovery } = require('../src/local-discovery');
const { previewDiscoveryProjects, applyDiscoveryProjects } = require('../src/discovery-project-import');
const { buildReportData } = require('../src/discovery-template-report');
const { projectWorkTags, recommendedStarterProfileId, getStarterProfile, starterRequestId } = require('../src/discovery-starter-profiles');
const { createDiscoveryProfile, SCHEMA_VERSION, buildAnalysisBatches } = require('../src/discovery-profile');
const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');
const { BotCreationService } = require('../src/bot-creation-service');
const { projectMetadata } = require('../src/desktop-plugin-contextstudio-broker');

test('the report and starter preview agree on role evidence, including ordinary test scripts', () => {
  for (const [script, name, expected] of [
    ['test', 'Starbridge', 'engineering'],
    ['test:unit', 'Latest', 'engineering'],
    ['pretest', 'Contest', 'engineering'],
    ['test', 'Acceptance-suite', 'quality'],
    ['test:e2e', 'Starbridge', 'quality'],
    ['test:acceptance', 'Starbridge', 'quality'],
    ['test:regression', 'Starbridge', 'quality'],
    ['test', 'research-notes', 'research']
  ]) {
    const projects = ['east', 'west'].map(id => ({
      id, name: name + '-' + id, canonicalPath: '/workspace/' + id, type: 'software',
      existingProjects: [], manifests: ['package.json'], summary: { scripts: [script] },
      recommendedBotProfile: { id: 'profile-' + id, name: id + ' BOT', executorId: 'auto' },
      metrics: { sessionCount: 4, mainSessions: 4, activeAgents: [{ runtime: 'codex', sessions: 4, main: 4 }] }
    }));
    const data = buildReportData({
      deviceName: 'Example', deviceId: 'example', scanId: 'scan_roles_01',
      inventory: { status: 'complete', roots: [], agentSources: [] },
      preview: { projects }, isSmokeFixture: true
    });
    assert.equal(data.rows.length, 2);
    for (const row of data.rows) {
      const project = projects.find(p => p.id === row.id);
      assert.equal(recommendedStarterProfileId(project), expected);
      assert.deepEqual(row.workTags, projectWorkTags(project), name + ' ' + script);
      assert.equal(row.initialProfile?.id, expected, name + ' ' + script);
      assert.equal(row.profile.title, row.id + ' BOT');
    }
  }
});

test('only explicitly selected projects get a shared Bot and a metadata-only ContextStudio view', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'profile-projection-'));
  const make = name => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  };
  const write = (dir, file, body) => fs.writeFileSync(path.join(dir, file), body, { flag: 'wx', mode: 0o600 });
  const state = { bots: [], legacyTasks: [], spaces: [], instances: [] };
  const scope = { spaceId: 'personal', scopeRevision: 5 };
  const config = {
    dir: make('workspace'), fileOptions: { watch: false },
    getSnapshot: () => structuredClone(state), getBot: ({ botId }) => state.bots.find(b => b.id === botId),
    getLegacyMessages: () => [], execute: () => assert.fail('unexpected execution'),
    describeExecution: () => assert.fail('unexpected session')
  };
  let workspace = new UnifiedWorkspaceService(config);
  t.after(async () => {
    await workspace.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  await workspace.files.ready();
  workspace.state(scope);
  const roots = ['starbridge', 'tideboard', 'unselected'].map(name => {
    const dir = make('projects/' + name);
    write(dir, 'package.json', JSON.stringify({ name, scripts: { test: 'test-command' } }));
    write(dir, 'AGENTS.md', 'PRIVATE_RULE_BODY');
    write(dir, 'README.md', 'PRIVATE_README_BODY');
    return dir;
  });
  const agentHomes = ['codex', 'claude'].map(runtime => {
    const dir = make('agents/' + runtime);
    write(dir, runtime === 'codex' ? 'AGENTS.md' : 'CLAUDE.md', 'PRIVATE_AGENT_BODY');
    return { runtime, id: runtime + '-sample', path: dir };
  });
  const inventory = await scanLocalDiscovery({ roots, agentHomes });
  assert.equal(inventory.status, 'complete');
  assert.equal(inventory.agentSources.length, 2);
  assert(inventory.agentSources.every(s => !s.bodyRead && !s.historyCapabilities.nativeResume));
  assert.doesNotMatch(JSON.stringify(buildAnalysisBatches(inventory)), /PRIVATE_/);
  const scanId = inventory.id;
  const preview = previewDiscoveryProjects({ workspace, scope, scanId, inventory });
  assert(preview.starterRoleGroups.some(g => g.profileId === 'engineering'));
  assert.equal(state.bots.length, 0);
  const selected = inventory.projects.filter(p => p.name !== 'unselected');
  assert.equal(inventory.projects.length, 3);
  assert.equal(selected.length, 2);
  const projectIds = selected.map(p => p.id);
  const evidenceRefs = [...new Set(selected.flatMap(p => p.evidenceRefs))].slice(0, 4);
  const profile = getStarterProfile('engineering');
  const recommendation = {
    schemaVersion: SCHEMA_VERSION,
    workspaces: [{ id: 'selected', name: '工程协作', projectIds, botIds: ['draft'], reason: '两个软件工程。', evidenceRefs }],
    bots: [{ id: 'draft', action: 'create', name: profile.name, role: profile.persona, projectIds,
      skillIds: [], reason: '共享开发职责。', evidenceRefs }], skills: [], continuity: []
  };
  const draft = createDiscoveryProfile({ inventory, recommendation });
  assert.equal(draft.canApply, true);
  assert.doesNotMatch(JSON.stringify(draft.recommendations), /PRIVATE_|unselected/);
  for (const change of [{ autoApprove: true }, { apiKey: 'invalid' }, { projectIds: ['missing'] }, { evidenceRefs: ['missing'] }]) {
    const invalid = structuredClone(recommendation);
    Object.assign(invalid.bots[0], change);
    assert.equal(createDiscoveryProfile({ inventory, recommendation: invalid }).canApply, false);
  }
  assert.equal(createDiscoveryProfile({ inventory: { ...inventory, status: 'aborted' }, recommendation }).canApply, false);
  assert.equal(state.bots.length, 0);
  let preflights = 0;
  const service = new BotCreationService({
    getState: () => state, commitState: next => { Object.assign(state, next); return { ok: true }; },
    executorCatalog: { preflight: async ({ executorId, model }) => {
      preflights++;
      return { id: executorId, model, agent: null, harness: 'dsh', transport: 'api' };
    } }
  });
  const createProjectBot = async ({ starterProfileId, recommendedProfile, guard }) => {
    assert.equal(starterProfileId, 'engineering');
    const { name, avatar, executorId, persona } = recommendedProfile;
    const result = await service.create({ requestId: starterRequestId(starterProfileId), name, avatar, executorId, persona }, guard);
    return { ...result, botProfileApplied: true };
  };
  const selection = { scanId, operationId: 'import-profile', projects: selected.map(p =>
    ({ projectId: p.id, rootPaths: p.checkoutPaths, starterProfileId: 'engineering' })) };
  let allowed = false;
  const apply = () => applyDiscoveryProjects({
    workspace, scope, inventory, scanId, selection, createProjectBot,
    guard: () => { if (!allowed) throw new Error('selection revoked'); return true; }
  });
  await assert.rejects(apply(), /selection revoked/);
  assert.equal(state.bots.length, 0);
  allowed = true;
  assert.equal((await apply()).projects.length, 2);
  const bot = state.bots[0];
  assert.equal(bot.persona, profile.persona);
  assert.equal(bot.toolsEnabled, false);
  assert.deepEqual(bot.messages, []);
  assert.equal((await apply()).projects.length, 2);
  assert.equal(state.bots.length, 1);
  assert.equal(state.bots[0].id, bot.id);
  assert.equal(preflights, 1);
  allowed = false;
  await assert.rejects(apply(), /selection revoked/);
  const botScope = { botId: bot.id, cwd: make('bot-work') };
  const verifyProjection = () => {
    const { snapshot } = projectMetadata(workspace, botScope, {});
    assert.doesNotMatch(snapshot, /PRIVATE_|unselected/);
    assert(!snapshot.includes(root));
    const view = JSON.parse(snapshot);
    assert.equal(view.entities.filter(e => e.type === 'Project').length, 2);
    assert(view.entities.every(e => e.visibility === 'metadata'));
  };
  verifyProjection();
  await workspace.close();
  workspace = new UnifiedWorkspaceService(config);
  await workspace.files.ready();
  workspace.state(scope);
  verifyProjection();
});
