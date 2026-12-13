'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { scanLocalDiscovery } = require('../src/local-discovery');
const { LocalDiscoveryHost } = require('../src/local-discovery-host');
const { SCHEMA_VERSION } = require('../src/discovery-profile');
const { previewDiscoveryProjects, applyDiscoveryProjects } = require('../src/discovery-project-import');
const { recommendedStarterProfileId, recommendStarterRoles, projectWorkTags, starterRequestId } = require('../src/discovery-starter-profiles');
const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');
const { BotCreationService } = require('../src/bot-creation-service');
const { sha } = require('../src/unified-provenance');

const scope = { spaceId: 'personal', scopeRevision: 5 };
const denied = code => error => error.code === code;

async function fixture(t, { emptyBots = false } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'discovery-project-import-')));
  const dir = path.join(home, 'workspace');
  const checkout = path.join(home, 'src', 'Desk');
  const sibling = path.join(home, 'feature', 'Desk');
  const unrelated = path.join(home, 'other', 'Desk');
  const nested = path.join(checkout, 'nested');
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' });
  function createProject(root) {
    fs.mkdirSync(root, { recursive: true });
    git(root, 'init', '-q');
    git(root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '--allow-empty', '-qm', 'Fixture');
  }
  createProject(checkout);
  fs.mkdirSync(path.dirname(sibling));
  git(checkout, 'worktree', 'add', '-qb', 'fixture-sibling', sibling);
  createProject(unrelated);
  createProject(nested);
  const snapshot = { bots: emptyBots ? [] : [{ id: 'owner', name: 'Project owner' }, { id: 'helper', name: 'Engineering helper' }], legacyTasks: [] };
  const creation = new BotCreationService({ getState: () => snapshot,
    commitState: next => { Object.assign(snapshot, next); return { ok: true }; },
    executorCatalog: { preflight: async ({ executorId, model }) => ({ id: executorId, model, agent: null, harness: 'dsh', transport: 'api' }) } });
  const createProjectBot = async ({ projectId, name, guard, recommendedProfile, starterProfileId }) => {
    const requestId = starterProfileId ? 'starter_fixture_' + starterProfileId : 'fixture_' + projectId;
    const result = await creation.create({ requestId,
      name: recommendedProfile?.name || name + ' BOT', executorId: 'auto',
      ...(recommendedProfile ? { persona: recommendedProfile.persona } : {}) }, guard);
    return starterProfileId ? { ...result, botProfileApplied: true } : result;
  };
  const config = { dir, getSnapshot: () => structuredClone(snapshot), getBot: ({ botId }) => snapshot.bots.find(bot => bot.id === botId),
    getLegacyMessages: () => [], describeExecution: () => assert.fail('Discovery requires no execution setup'),
    execute: () => assert.fail('Discovery must not execute an agent'), fileOptions: { watch: false } };
  let workspace = new UnifiedWorkspaceService(config);
  await workspace.files.ready();
  workspace.state(scope);
  t.after(async () => { if (!workspace.closed) await workspace.close(); fs.rmSync(home, { recursive: true, force: true }); });
  const inventory = await scanLocalDiscovery({ roots: [path.join(home, 'src'), sibling, path.join(home, 'other')] });
  const group = inventory.projects.find(project => project.checkoutPaths.includes(checkout));
  const second = inventory.projects.find(project => project.checkoutPaths.includes(unrelated));
  assert.deepEqual(new Set(group.checkoutPaths), new Set([checkout, sibling]));
  assert.equal(group.name, second.name);
  const input = () => ({ scope, workspace, inventory, scanId: inventory.id });
  return {
    get workspace() { return workspace; }, home, checkout, sibling, unrelated, nested, group, second, inventory, snapshot, createProjectBot,
    preview: extra => previewDiscoveryProjects({ ...input(), ...extra }),
    apply(projects, operationId = 'fixture-import', extra = {}) {
      return applyDiscoveryProjects({ ...input(), guard: () => true, selection: { scanId: inventory.id, projects, operationId }, ...extra });
    },
    list: type => workspace.repository.listEntities({ spaceId: scope.spaceId, type }),
    relations: predicate => workspace.repository.queryRelations({ spaceId: scope.spaceId, predicate }),
    bot: id => workspace.botReference(scope.spaceId, id),
    async restart() { await workspace.close(); workspace = new UnifiedWorkspaceService(config); await workspace.files.ready(); },
  };
}

test('read-only preview and checked-root import keep exact distinct projects and attach only the selected BOT', async t => {
  const f = await fixture(t);
  const revision = () => f.workspace.repository.getRevision({ spaceId: scope.spaceId });
  const before = revision();
  const preview = f.preview();
  assert.equal(revision(), before);
  assert.equal(preview.projects.length, 3);
  assert.deepEqual(preview.relations, [{ parentPath: f.checkout, childPath: f.nested }]);
  assert.deepEqual(preview.bots.map(bot => bot.ref), [f.bot('owner'), f.bot('helper')]);
  const selection = [{ projectId: f.group.id, rootPaths: [f.checkout], botRef: f.bot('helper') }];
  const result = await f.apply(selection);
  const [project] = result.projects;
  assert.equal(project.roots[0].path, f.checkout);
  assert.deepEqual([project.botRef, project.botId, project.botName, project.botCreated],
    [f.bot('helper'), 'helper', 'Engineering helper', false]);
  assert.equal(f.list('Project').length, 1);
  assert.equal(f.list('RootBinding').length, 1);
  assert.deepEqual(f.relations('bot_participates_project').map(edge => edge.subjectRef.id), [f.bot('helper').id]);
  assert.deepEqual(f.relations('bot_links_project_root').map(edge => edge.objectRef.id), [project.roots[0].id]);
  assert.equal(f.list('Run').length, 0);
  const importedRevision = revision();
  assert.deepEqual(await f.apply(selection), result);
  assert.equal(revision(), importedRevision);
  await assert.rejects(f.apply([{ ...selection[0], rootPaths: [f.sibling] }]), denied('DPI_OPERATION_CONFLICT'));
  const sameName = await f.apply([{ projectId: f.second.id, rootPaths: [f.unrelated] }], 'second');
  assert.notEqual(sameName.projects[0].id, project.id);
  assert.equal(sameName.projects[0].name, project.name);
});

test('exact registered worktrees are reused and a sibling-only import requires explicit placement', async t => {
  const f = await fixture(t);
  const created = f.workspace.command({ ...scope, action: 'createProject', operationId: 'existing-project', name: 'Already registered' }).entity;
  const root = f.workspace.bindRoot({ ...scope, projectId: created.id, operationId: 'existing-root' }, f.checkout).entity;
  f.workspace.command({ ...scope, action: 'relate', operationId: 'existing-owner', predicate: 'bot_owns_project',
    subjectRef: f.bot('owner'), objectRef: { type: 'Project', id: created.id } });
  const preview = f.preview().projects.find(project => project.id === f.group.id);
  assert.deepEqual(preview.existingProjects, [{ id: created.id, name: created.name,
    bots: [{ ref: f.bot('owner'), name: 'Project owner', role: 'owner' }] }]);
  assert.equal(preview.recommendedBot.matchKind, 'binding');
  assert.deepEqual(preview.roots.find(row => row.path === f.checkout).existingProjects, [{ id: created.id, name: created.name, rootId: root.id }]);
  await assert.rejects(f.apply([{ projectId: f.group.id, rootPaths: [f.sibling] }]), denied('DPI_PROJECT_TARGET_REQUIRED'));
  await assert.rejects(f.apply([{ projectId: f.group.id, rootPaths: [f.checkout], existingProjectId: null }]), denied('DPI_PROJECT_TARGET_CONFLICT'));
  const same = await f.apply([{ projectId: f.group.id, rootPaths: [f.checkout] }], 'reuse');
  assert.equal(same.projects[0].id, created.id);
  assert.equal(same.projects[0].roots[0].id, root.id);
  const joined = await f.apply([{ projectId: f.group.id, rootPaths: [f.sibling], existingProjectId: created.id, botRef: f.bot('helper') }], 'join');
  assert.equal(joined.projects[0].id, created.id);
  assert.deepEqual(new Set(f.workspace.projectRoots(scope.spaceId, created.id)), new Set([root.id, joined.projects[0].roots[0].id]));
  assert.equal(f.list('Project').length, 1);
  assert.deepEqual(f.relations('bot_owns_project').map(edge => edge.subjectRef.id), [f.bot('owner').id]);
});

test('stale scans, mutated directories and cross-scope selections fail before any writes', async t => {
  const f = await fixture(t);
  const first = { projectId: f.group.id, rootPaths: [f.checkout] };
  const second = { projectId: f.second.id, rootPaths: [f.unrelated] };
  await assert.rejects(f.apply([first, { ...second, rootPaths: [f.nested] }]), denied('DPI_INVALID_SELECTION'));
  await assert.rejects(f.apply([first], 'stale', { scanId: 'other-scan' }), denied('DPI_SCAN_STALE'));
  await assert.rejects(f.apply([first], 'other-space', { scope: { ...scope, spaceId: 'team' } }), denied('DPI_SCOPE'));
  await assert.rejects(f.apply([first], 'revoked', { guard: () => false }), denied('DPI_SCOPE'));
  const replacedBirthtime = structuredClone(f.inventory);
  const prior = replacedBirthtime.projects.find(project => project.id === f.second.id).checkoutIdentities[0];
  prior.birthtime = String(BigInt(prior.birthtime) + 1n);
  await assert.rejects(f.apply([first, second], 'same-inode-new-dir', { inventory: replacedBirthtime }), denied('DPI_CHECKOUT_CHANGED'));
  fs.renameSync(f.unrelated, f.unrelated + '-previous');
  fs.mkdirSync(f.unrelated);
  await assert.rejects(f.apply([first, second]), denied('DPI_CHECKOUT_CHANGED'));
  assert.equal(f.list('Project').length, 0);
  assert.equal(f.list('RootBinding').length, 0);
});

test('Git common directory changes and a root replacement during binding cannot grant access', async t => {
  const f = await fixture(t);
  const pointer = path.join(f.sibling, '.git');
  const initial = fs.readFileSync(pointer);
  fs.writeFileSync(pointer, 'gitdir: ' + path.join(f.unrelated, '.git') + '\n');
  await assert.rejects(f.apply([{ projectId: f.group.id, rootPaths: [f.sibling] }], 'different-common-directory'),
    denied('DPI_CHECKOUT_CHANGED'));
  assert.equal(f.list('Project').length, 0);
  fs.writeFileSync(pointer, initial);

  const original = f.workspace.bindRoot.bind(f.workspace);
  f.workspace.bindRoot = (...args) => {
    fs.renameSync(f.unrelated, f.unrelated + '-previous');
    fs.mkdirSync(f.unrelated);
    return original(...args);
  };
  await assert.rejects(f.apply([{ projectId: f.second.id, rootPaths: [f.unrelated] }], 'replace-during-binding'),
    denied('UW_ROOT_REPLACED'));
  assert.equal(f.list('RootBinding').length, 0);
});

test('a lost root acknowledgement resumes the frozen import after workspace restart', async t => {
  const f = await fixture(t);
  const botRef = f.bot('helper');
  const original = f.workspace.bindRoot.bind(f.workspace);
  f.workspace.bindRoot = (...args) => {
    original(...args);
    throw Object.assign(new Error('Lost acknowledgement'), { code: 'FIXTURE_INTERRUPTED' });
  };
  const selection = [{ projectId: f.group.id, rootPaths: [f.checkout, f.sibling], existingProjectId: null, botRef }];
  await assert.rejects(f.apply(selection), denied('FIXTURE_INTERRUPTED'));
  const [priorBinding] = f.list('RootBinding');
  const [priorProject] = f.list('Project');
  assert.ok(priorBinding);
  assert.ok(priorProject);
  await f.restart();
  const result = await f.apply(selection);
  assert.equal(f.list('Project').length, 1);
  assert.equal(result.projects[0].id, priorProject.id);
  assert.equal(f.list('RootBinding').length, 2);
  assert.ok(result.projects[0].roots.some(row => row.id === priorBinding.id));
  assert.equal(f.relations('bot_links_project_root').length, 2);
  assert.deepEqual(await f.apply(selection), result);
});

test('initialization creates a roster BOT and links every selected worktree before acknowledging', async t => {
  const f = await fixture(t);
  const sameName = f.group.name + ' BOT';
  f.snapshot.bots.push({ id: 'same_name', name: sameName, messages: [{ text: 'owned history' }] });
  const ordinaryBot = structuredClone(f.snapshot.bots.at(-1));
  const selection = [{ projectId: f.group.id, rootPaths: [f.checkout, f.sibling], createBot: true }];
  const [project] = (await f.apply(selection, 'initialize', { createProjectBot: f.createProjectBot })).projects;
  assert.notEqual(project.botId, ordinaryBot.id);
  assert.equal(project.botName, sameName);
  assert.equal(project.botCreated, true);
  assert.deepEqual(project.botRef, f.bot(project.botId));
  const created = f.snapshot.bots.find(bot => bot.id === project.botId);
  assert.equal(created.executorBinding.executorId, 'dsh');
  assert.equal(created.model, 'auto');
  assert.equal(created.toolsEnabled, false);
  assert.equal(created.containerEnabled, false);
  assert.equal(f.snapshot.activeId, created.id);
  assert.deepEqual(f.snapshot.bots.find(bot => bot.id === ordinaryBot.id), ordinaryBot);
  assert.deepEqual(f.relations('bot_participates_project').map(({ subjectRef, objectRef }) => [subjectRef, objectRef.id]),
    [[project.botRef, project.id]]);
  assert.deepEqual(new Set(f.relations('bot_links_project_root').map(({ objectRef }) => objectRef.id)),
    new Set(project.roots.map(root => root.id)));
  assert.equal(f.list('Run').length, 0);
  assert.equal(f.list('Thread').filter(thread => thread.botRef.id === project.botRef.id).length, 1);
  await f.restart();
  const replay = await f.apply(selection, 'initialize');
  assert.deepEqual(replay.projects, [project]);

  const inventory = await scanLocalDiscovery({ roots: f.inventory.roots });
  const rerun = await applyDiscoveryProjects({ workspace: f.workspace, scope, inventory, scanId: inventory.id,
    selection: { scanId: inventory.id, operationId: 'fresh-scan', projects: selection }, guard: () => true,
    createProjectBot: f.createProjectBot });
  assert.equal(rerun.projects[0].id, project.id);
  assert.equal(rerun.projects[0].botId, project.botId);
  assert.equal(rerun.projects[0].botCreated, false);
  assert.equal(f.snapshot.bots.length, 4);
  const unrelated = await f.apply([{ projectId: f.second.id, rootPaths: [f.unrelated], createBot: true }],
    'distinct-project', { createProjectBot: f.createProjectBot });
  assert.equal(unrelated.projects[0].botName, sameName);
  assert.notEqual(unrelated.projects[0].botId, project.botId);
  assert.equal(unrelated.projects[0].botCreated, true);
});

test('unavailable creation or mutually exclusive choices fail before registering projects', async t => {
  const f = await fixture(t);
  const project = { projectId: f.group.id, rootPaths: [f.checkout], createBot: true };
  const neverCreate = () => assert.fail('Invalid import must not create a BOT');
  await assert.rejects(f.apply([project]), denied('DPI_BOT_CREATION_UNAVAILABLE'));
  await assert.rejects(f.apply([{ ...project, botRef: f.bot('owner') }], 'exclusive', { createProjectBot: neverCreate }),
    denied('DPI_INVALID_SELECTION'));
  await assert.rejects(f.apply([{ ...project, createBot: 'true' }], 'not-boolean', { createProjectBot: neverCreate }),
    denied('DPI_INVALID_SELECTION'));
  await assert.rejects(f.apply([{ ...project, createBot: false, useRecommendedProfile: true }], 'profile-without-create',
    { createProjectBot: neverCreate }), denied('DPI_INVALID_SELECTION'));
  await assert.rejects(f.apply([{ ...project, useRecommendedProfile: false }], 'profile-flag-is-not-enabled',
    { createProjectBot: neverCreate }), denied('DPI_INVALID_SELECTION'));
  await assert.rejects(f.apply([{ ...project, useRecommendedProfile: true, recommendedProfile: { persona: 'tampered' } }],
    'untrusted-profile', { createProjectBot: neverCreate }), denied('DPI_INVALID_SELECTION'));
  assert.equal(f.list('Project').length, 0);
  assert.equal(f.list('RootBinding').length, 0);
  assert.equal(f.snapshot.bots.length, 2);
});

test('fresh Vault shares one starter BOT across multiple projects and reuses it after restart', async t => {
  const f = await fixture(t, { emptyBots: true });
  const preview = f.preview();
  assert.deepEqual(preview.bots, []);
  assert.deepEqual(preview.starterProfiles.map(profile => profile.id), ['engineering', 'research', 'content', 'quality', 'release', 'general']);
  const first = preview.projects.find(project => project.id === f.group.id);
  const starter = preview.starterProfiles.find(profile => profile.id === first.recommendedStarterProfileId);
  assert.equal(starter.id, 'engineering');
  assert.equal(starter.skillSuggestionsOnly, true);
  assert.match(starter.persona, /当前工程/);
  const projectChoice = (id, root) => ({ projectId: id, rootPaths: [root], starterProfileId: starter.id });
  const selection = [projectChoice(f.group.id, f.checkout), projectChoice(f.second.id, f.unrelated)];
  let creationCalls = 0;
  const createProjectBot = async input => {
    creationCalls++;
    assert.equal(input.starterProfileId, starter.id);
    assert.deepEqual(input.recommendedProfile, starter);
    return f.createProjectBot(input);
  };
  const result = await f.apply(selection, 'shared-first', { createProjectBot });
  assert.equal(creationCalls, 1);
  const [a, b] = result.projects;
  assert.notEqual(a.id, b.id);
  assert.equal(a.botId, b.botId);
  assert.equal(a.botCreated, true);
  assert.equal(b.botCreated, false);
  assert.ok(result.projects.every(project => project.starterProfileId === starter.id && project.botProfileApplied));
  assert.deepEqual(new Set(f.relations('bot_participates_project').map(edge => edge.objectRef.id)), new Set([a.id, b.id]));
  const [bot] = f.snapshot.bots;
  assert.equal(f.snapshot.bots.length, 1);
  assert.equal(bot.persona, starter.persona);
  assert.deepEqual(bot.skills, []);
  assert.equal(bot.toolsEnabled, false);
  assert.equal(f.list('Run').length, 0);
  await f.restart();
  assert.deepEqual(await f.apply(selection, 'shared-first'), result);

  const nested = f.inventory.projects.find(project => project.checkoutPaths.includes(f.nested));
  const later = await f.apply([projectChoice(nested.id, f.nested)], 'shared-later', { createProjectBot });
  assert.equal(later.projects[0].botId, bot.id);
  assert.equal(later.projects[0].botCreated, false);
  assert.equal(creationCalls, 2);
  assert.equal(f.snapshot.bots.length, 1);
});

test('discovered BOT preview exposes only eligible metadata and recommends unambiguous exact matches', async t => {
  const f = await fixture(t);
  const checkout = f.workspace.command({ ...scope, action: 'createProject', operationId: 'discovered-existing-project', name: 'Registered' }).entity;
  f.workspace.bindRoot({ ...scope, projectId: checkout.id, operationId: 'discovered-existing-root' }, f.checkout);
  f.workspace.command({ ...scope, action: 'relate', operationId: 'discovered-existing-bot', predicate: 'bot_participates_project',
    subjectRef: f.bot('owner'), objectRef: { type: 'Project', id: checkout.id } });
  const matched = { id: 'grokbot-work', name: 'Review helper', source: 'grokbot', sourceLabel: '来自 GrokBot',
    avatar: 'orbit', projectIds: [f.group.id, f.second.id, 'not-in-scan', f.second.id], matchKind: 'path', configAvailable: true,
    reason: '工作目录匹配', config: { persona: 'PRIVATE_FIXTURE_CONFIG' }, rootPaths: ['/PRIVATE_FIXTURE_ROOT'] };
  const rosterOnly = { id: 'grokbot-roster', name: 'Roster name only', source: 'grokbot', projectIds: [f.second.id], matchKind: 'path', configAvailable: false };
  const botOrigins = new Map([['owner', { source: 'market', sourceLabel: '来自 BOT 市场', descriptor: 'PRIVATE_FIXTURE_ORIGIN' }]]);
  const preview = f.preview({ discoveredBots: [matched, rosterOnly, { ...matched, id: 'unknown-kind', source: 'unknown' }], botOrigins });
  assert.deepEqual(preview.discoveredBots, [
    { id: matched.id, name: matched.name, source: matched.source, sourceLabel: matched.sourceLabel, avatar: matched.avatar,
      projectIds: [f.group.id, f.second.id], reason: matched.reason, matchKind: 'path', configAvailable: true },
    { id: rosterOnly.id, name: rosterOnly.name, source: 'grokbot', sourceLabel: '来自 GrokBot',
      projectIds: [f.second.id], matchKind: 'path', configAvailable: false },
  ]);
  assert.doesNotMatch(JSON.stringify(preview), /PRIVATE_FIXTURE/);
  assert.equal(preview.bots.find(bot => bot.botId === 'owner').source, 'market');
  assert.equal(preview.bots.find(bot => bot.botId === 'helper').sourceLabel, '现有资料库');
  assert.equal(preview.projects.find(project => project.id === f.group.id).recommendedDiscoveredBot, undefined);
  assert.deepEqual(preview.projects.find(project => project.id === f.second.id).recommendedDiscoveredBot, preview.discoveredBots[0]);
  const ambiguous = f.preview({ discoveredBots: [matched, { ...matched, id: 'another-exact-match' }] });
  assert.equal(ambiguous.projects.find(project => project.id === f.second.id).recommendedDiscoveredBot, undefined);
  const unbound = f.preview({ discoveredBots: [{ ...matched, projectIds: [], matchKind: undefined }] });
  assert.equal(unbound.discoveredBots[0].configAvailable, true);
  assert.ok(unbound.projects.every(project => project.recommendedDiscoveredBot === undefined));
});

test('selected discovery config is prevalidated by the host before any project or BOT is written', async t => {
  const f = await fixture(t);
  const selected = { projectId: f.group.id, rootPaths: [f.checkout], discoveredBotId: 'grokbot-review' };
  const neverImport = () => assert.fail('Invalid discovery selection must not import a Bot');
  for (const extra of [{ botRef: f.bot('owner') }, { starterProfileId: 'engineering' }, { createBot: true },
    { createBot: false }, { useRecommendedProfile: true }, { profileRevision: 'a'.repeat(64) }, { config: {} }]) {
    await assert.rejects(f.apply([{ ...selected, ...extra }], 'bad-discovered', { importDiscoveredBot: neverImport }), denied('DPI_INVALID_SELECTION'));
  }
  const other = { projectId: f.second.id, rootPaths: [f.unrelated], discoveredBotId: 'grokbot-missing' };
  const resolutions = [];
  await assert.rejects(f.apply([selected, other], 'stale-discovered', {
    resolveDiscoveredBot(input) {
      resolutions.push(input);
      return { eligible: true, configAvailable: input.id !== other.discoveredBotId };
    },
    importDiscoveredBot: neverImport,
  }), denied('DPI_DISCOVERED_BOT_UNAVAILABLE'));
  for (const { id, projectId, rootPaths } of resolutions) {
    const pick = [selected, other].find(item => item.discoveredBotId === id);
    assert.deepEqual({ projectId, rootPaths }, { projectId: pick.projectId, rootPaths: pick.rootPaths });
  }
  assert.equal(f.list('Project').length, 0);
  assert.equal(f.list('RootBinding').length, 0);
  assert.equal(f.workspace.repository.listPendingOperations({ spaceId: scope.spaceId }).length, 0);
});

test('one discovered BOT is shared across projects and its confirmed identity survives interrupted attachment', async t => {
  const f = await fixture(t);
  const sourceId = 'grokbot-review';
  const selection = [{ projectId: f.group.id, rootPaths: [f.checkout], discoveredBotId: sourceId },
    { projectId: f.second.id, rootPaths: [f.unrelated], discoveredBotId: sourceId }];
  let importCount = 0;
  const resolved = [];
  const resolveDiscoveredBot = input => { resolved.push(input); return { eligible: true, config: 'PRIVATE_RESOLVED_CONFIGURATION' }; };
  const importDiscoveredBot = async ({ id, projectId, rootPaths, guard }) => {
    importCount++;
    assert.equal(id, sourceId);
    assert.deepEqual(rootPaths, selection.find(project => project.projectId === projectId).rootPaths);
    guard();
    f.snapshot.bots.push({ id: 'restored-reviewer', name: 'Reused reviewer' });
    return { ok: true, botId: 'restored-reviewer', privateSource: 'PRIVATE_IMPORTED_CONFIGURATION' };
  };
  const command = f.workspace.command.bind(f.workspace);
  f.workspace.command = req => {
    if (req.action === 'attachProfileProject') throw new Error('fixture interrupted after durable Bot import');
    return command(req);
  };
  const opId = 'shared-discovered';
  await assert.rejects(f.apply(selection, opId, { resolveDiscoveredBot, importDiscoveredBot }), /interrupted after durable Bot import/);
  assert.equal(resolved.length, 2);
  assert.equal(importCount, 1);
  assert.equal(f.relations('bot_participates_project').length, 0);
  const operation = (...parts) => 'discovery-project_' + sha(parts);
  const sourceReceipt = f.workspace.repository.getOperation({ spaceId: scope.spaceId, operationId: operation(opId, 'discovered-bot', sourceId) });
  assert.deepEqual(sourceReceipt.intent, { discoveredBotId: sourceId });
  assert.deepEqual(sourceReceipt.steps[0].receipt, { discoveredBotId: sourceId, botId: 'restored-reviewer', reused: false });
  await f.restart();
  const result = await f.apply(selection, opId);
  assert.equal(importCount, 1);
  assert.ok(result.projects.every(project => project.botId === 'restored-reviewer' && project.discoveredBotId === sourceId));
  assert.deepEqual(result.projects.map(project => project.botCreated), [true, false]);
  assert.equal(f.relations('bot_participates_project').length, 2);
  assert.equal(f.list('Run').length, 0);
  const receipt = f.workspace.repository.getOperation({ spaceId: scope.spaceId, operationId: operation('request', opId) });
  assert.doesNotMatch(JSON.stringify(receipt), /PRIVATE_(?:RESOLVED|IMPORTED)_CONFIGURATION/);
  await f.restart();
  assert.deepEqual(await f.apply(selection, opId), result);
  await assert.rejects(f.apply([{ ...selection[0], discoveredBotId: 'different-source' }, selection[1]], opId), denied('DPI_OPERATION_CONFLICT'));
});

test('initial roles use bounded project names and type, retaining a general fallback', () => {
  assert.equal(recommendedStarterProfileId({ type: 'software', name: 'Firmware Driver' }), 'engineering');
  assert.equal(recommendedStarterProfileId({ type: 'software', name: 'CIMA_ICLR_2027' }), 'research');
  assert.equal(recommendedStarterProfileId({ type: 'history-candidate', canonicalPath: '/projects/media-ops' }), 'content');
  assert.equal(recommendedStarterProfileId({ type: 'content-candidate' }), 'content');
  assert.equal(recommendedStarterProfileId({ type: 'history-candidate', canonicalPath: '/research/unknown' }), 'general');
});

test('one import can combine explicit existing Bot association with a shared initial profile', async t => {
  const f = await fixture(t);
  const existingBot = structuredClone(f.snapshot.bots.find(bot => bot.id === 'owner'));
  const result = await f.apply([{ projectId: f.group.id, rootPaths: [f.checkout], botRef: f.bot('owner') },
    { projectId: f.second.id, rootPaths: [f.unrelated], starterProfileId: 'engineering' }], 'mixed-initialization',
  { createProjectBot: f.createProjectBot });
  const explicit = result.projects.find(project => project.scanProjectId === f.group.id);
  const shared = result.projects.find(project => project.scanProjectId === f.second.id);
  assert.equal(explicit.botId, 'owner');
  assert.equal(explicit.starterProfileId, undefined);
  assert.equal(explicit.botCreated, false);
  assert.notEqual(shared.botId, 'owner');
  assert.equal(shared.starterProfileId, 'engineering');
  assert.deepEqual(f.snapshot.bots.find(bot => bot.id === 'owner'), existingBot);
  assert.deepEqual(new Set(f.relations('bot_participates_project').map(edge => edge.subjectRef.id)),
    new Set([explicit.botRef.id, shared.botRef.id]));
});

test('shared choices reject untrusted input and conflicts before creating a project or BOT', async t => {
  const f = await fixture(t);
  const selection = { projectId: f.group.id, rootPaths: [f.checkout], starterProfileId: 'engineering' };
  const createProjectBot = () => assert.fail('Must not call BOT creation');
  for (const bad of [
    { starterProfileId: 'fake' }, { starterProfileId: null }, { starterProfileId: { id: 'engineering' } },
    { botRef: f.bot('owner') }, { createBot: true }, { createBot: false }, { useRecommendedProfile: true },
    { profileRevision: 'a'.repeat(64) }, { recommendedProfile: { persona: 'untrusted' } },
  ]) {
    await assert.rejects(f.apply([{ ...selection, ...bad }], 'invalid-shared', { createProjectBot }), denied('DPI_INVALID_SELECTION'));
  }
  await assert.rejects(f.apply([selection], 'shared-unavailable'), denied('DPI_BOT_CREATION_UNAVAILABLE'));
  assert.equal(f.list('Project').length, 0);
  assert.equal(f.snapshot.bots.length, 2);
});

test('partially imported starter Bot is preserved across interrupted attachment and operation replay', async t => {
  const f = await fixture(t);
  const selection = [{ projectId: f.group.id, rootPaths: [f.checkout], starterProfileId: 'engineering' },
    { projectId: f.second.id, rootPaths: [f.unrelated], starterProfileId: 'engineering' }];
  let permitted = true;
  await assert.rejects(f.apply(selection, 'interrupted-shared', { guard: () => permitted, createProjectBot: async input => {
    const result = await f.createProjectBot(input);
    permitted = false;
    return result;
  } }), denied('DPI_SCOPE'));
  const botId = f.snapshot.activeId;
  assert.equal(f.snapshot.bots.length, 3);
  assert.equal(f.relations('bot_participates_project').length, 0);
  await f.restart();
  await assert.rejects(f.apply([{ ...selection[0], starterProfileId: 'research' }, selection[1]], 'interrupted-shared',
    { createProjectBot: f.createProjectBot }), denied('DPI_OPERATION_CONFLICT'));
  const result = await f.apply(selection, 'interrupted-shared', { createProjectBot: f.createProjectBot });
  assert.ok(result.projects.every(project => project.botId === botId && !project.botCreated));
  assert.equal(f.snapshot.bots.length, 3);
  assert.equal(f.relations('bot_participates_project').length, 2);
});

test('explicit adoption sends the displayed profile to creation and preserves the receipt on replay', async t => {
  const f = await fixture(t);
  const { recommendedBotProfile: profile } = f.preview().projects.find(project => project.id === f.group.id);
  assert.equal(profile.name, f.group.name + ' BOT');
  assert.equal(profile.role, 'software');
  assert.equal(profile.executorId, 'auto');
  assert.match(profile.persona, /工作树/);
  const selection = [{ projectId: f.group.id, rootPaths: [f.checkout, f.sibling], createBot: true,
    useRecommendedProfile: true }];
  const [project] = (await f.apply(selection, 'adopt-profile', { createProjectBot: async input => {
    assert.deepEqual(input.recommendedProfile, profile);
    const result = await f.createProjectBot(input);
    return { ...result, botProfileApplied: true };
  } })).projects;
  assert.equal(project.botProfileApplied, true);
  assert.equal(project.botCreated, true);
  const bot = f.snapshot.bots.find(row => row.id === project.botId);
  assert.equal(bot.persona, profile.persona);
  assert.equal(bot.routingPolicy.harnessMode, 'auto');
  assert.equal(bot.routingPolicy.modelMode, 'auto');
  assert.equal(f.relations('bot_links_project_root').length, 2);
  assert.equal(f.list('Run').length, 0);
  await f.restart();
  assert.deepEqual((await f.apply(selection, 'adopt-profile')).projects, [project]);
  await assert.rejects(f.apply([{ ...selection[0], useRecommendedProfile: undefined }], 'adopt-profile'),
    denied('DPI_INVALID_SELECTION'));
  await assert.rejects(f.apply([{ projectId: f.group.id, rootPaths: [f.checkout, f.sibling], createBot: true }],
    'adopt-profile'), denied('DPI_OPERATION_CONFLICT'));
});

test('validated analysis projects roles, reasons and inert suggestions by scan ID', async t => {
  const f = await fixture(t);
  const evidenceId = f.group.evidenceRefs[0];
  f.inventory.skills.push({ id: 'fixture_skill', name: 'Check the release evidence' });
  const fields = { projectIds: [f.group.id], skillIds: ['fixture_skill'], evidenceRefs: [evidenceId] };
  const analysis = { id: 'profile_fixture', bots: [
    { ...fields, id: 'recommended', action: 'create', name: 'Desk Release Reviewer', role: 'Verify the release diff and test evidence.', reason: 'Desk has a linked Git worktree.' },
    { ...fields, id: 'helper', action: 'reuse', existingBotId: 'helper', reason: 'The engineering assistant can review the change.' },
  ] };
  const preview = f.preview({ analysis });
  const main = preview.projects.find(project => project.id === f.group.id);
  const unrelatedSameName = preview.projects.find(project => project.id === f.second.id);
  const profile = main.recommendedBotProfile;
  assert.deepEqual(profile, {
    name: 'Desk Release Reviewer', executorId: 'auto', persona: 'Verify the release diff and test evidence.', role: 'software',
    source: 'analysis', reason: 'Desk has a linked Git worktree.', evidence: ['git-common-dir'],
    skills: ['Check the release evidence'], revision: profile.revision,
  });
  assert.match(profile.revision, /^[a-f0-9]{64}$/);
  assert.deepEqual(main.recommendedBot, { botRef: f.bot('helper'), botId: 'helper', botName: 'Engineering helper',
    matchKind: 'analysis', reason: 'The engineering assistant can review the change.', evidence: ['git-common-dir'],
    skills: ['Check the release evidence'] });
  assert.equal(unrelatedSameName.recommendedBotProfile.source, 'fallback');
  assert.equal(unrelatedSameName.recommendedBotProfile.revision, undefined);

  f.snapshot.hiddenBotIds = ['helper'];
  const hidden = f.preview({ analysis }).projects.find(project => project.id === f.group.id);
  assert.deepEqual(hidden.recommendedBot, main.recommendedBot);
  assert.deepEqual(hidden.recommendedBotProfile, profile);
});

test('the existing Meta Profile analysis feeds the same scan’s import preview after a host restart', async t => {
  const f = await fixture(t);
  const evidenceRefs = [f.group.evidenceRefs[0]];
  const projectIds = [f.group.id];
  let analyzed = 0;
  const options = {
    dir: path.join(f.home, 'discovery-state'), authorize: () => true, getBots: () => f.snapshot.bots,
    scanner: async () => structuredClone(f.inventory),
    analyze: async ({ messages }) => {
      analyzed++;
      const batch = JSON.parse(messages.find(message => message.role === 'user').content).metadata;
      assert.ok(batch.projects.some(project => project.id === f.group.id));
      return JSON.stringify({ schemaVersion: SCHEMA_VERSION, skills: [], continuity: [],
        workspaces: [{ id: 'fixture_space', name: 'Desktop Engineering', projectIds, botIds: ['fixture_bot'], evidenceRefs, reason: 'Related checkout' }],
        bots: [{ id: 'fixture_bot', name: 'Release Reviewer', role: 'Review release evidence', action: 'create', projectIds, skillIds: [], evidenceRefs, reason: 'Git worktree' }],
      });
    },
  };
  const original = new LocalDiscoveryHost(options);
  await original.chooseRoots(scope, f.inventory.roots);
  original.scan(scope);
  await original.job;
  original.analyze(scope);
  await original.job;
  assert.equal(original.state(scope).status, 'ready');
  assert.equal(analyzed, 1);
  const projectFor = host => host.previewProjects(scope, f.workspace).projects.find(project => project.id === f.group.id);
  const profile = projectFor(original).recommendedBotProfile;
  assert.equal(profile.source, 'analysis');
  assert.equal(profile.name, 'Release Reviewer');
  assert.equal(profile.persona, 'Review release evidence');
  const restarted = new LocalDiscoveryHost(options);
  assert.deepEqual(projectFor(restarted).recommendedBotProfile, profile);
  assert.equal(analyzed, 1);
});

test('a stale analyzed recommendation is rejected before import and accepted settings survive a retry', async t => {
  const f = await fixture(t);
  const bot = { id: 'reviewer', action: 'create', name: 'Release Review BOT', role: 'Check release tests.',
    reason: 'Git worktrees were found.', projectIds: [f.group.id], skillIds: [], evidenceRefs: [f.group.evidenceRefs[0]] };
  const analysis = { id: 'profile_old', bots: [bot] };
  const changed = { id: 'profile_new', bots: [{ ...bot, role: 'Review the changes.' }] };
  const profile = f.preview({ analysis }).projects.find(project => project.id === f.group.id).recommendedBotProfile;
  const item = { projectId: f.group.id, rootPaths: [f.checkout], createBot: true,
    useRecommendedProfile: true, profileRevision: profile.revision };
  await assert.rejects(f.apply([item], 'stale', { analysis: changed, createProjectBot: () => assert.fail('Must reject stale preview') }),
    denied('DPI_PROFILE_STALE'));
  assert.equal(f.list('Project').length, 0);
  assert.equal(f.list('RootBinding').length, 0);
  await assert.rejects(f.apply([{ ...item, useRecommendedProfile: undefined }], 'bad', { analysis, createProjectBot: f.createProjectBot }),
    denied('DPI_INVALID_SELECTION'));

  await assert.rejects(f.apply([item], 'retry-analysis', { analysis, createProjectBot: async input => {
    assert.deepEqual(input.recommendedProfile, profile);
    throw Object.assign(new Error('Interrupted before Bot creation'), { code: 'INTERRUPTED' });
  } }), denied('INTERRUPTED'));
  const created = await f.apply([item], 'retry-analysis', { analysis: changed, createProjectBot: async input => {
    assert.deepEqual(input.recommendedProfile, profile);
    return { ...await f.createProjectBot(input), botProfileApplied: true };
  } });
  assert.equal(created.projects[0].botProfileApplied, true);
  const saved = f.snapshot.bots.find(row => row.id === created.projects[0].botId);
  assert.equal(saved.name, profile.name);
  assert.equal(saved.persona, profile.persona);
  assert.deepEqual(saved.skills, []);
  assert.equal(saved.toolsEnabled, false);
  assert.deepEqual(await f.apply([item], 'retry-analysis'), created);
});

test('a revoked scope after BOT creation cannot acknowledge or bind until the same request resumes', async t => {
  const f = await fixture(t);
  const selection = [{ projectId: f.group.id, rootPaths: [f.checkout], createBot: true }];
  let authorized = true;
  await assert.rejects(f.apply(selection, 'resume', { guard: () => authorized, createProjectBot: async input => {
    const result = await f.createProjectBot(input);
    authorized = false;
    return result;
  } }), denied('DPI_SCOPE'));
  assert.equal(f.list('Project').length, 1);
  assert.equal(f.snapshot.bots.length, 3);
  const botId = f.snapshot.activeId;
  assert.equal(f.relations('bot_participates_project').length, 0);
  assert.equal(f.relations('bot_links_project_root').length, 0);
  await f.restart();
  const [project] = (await f.apply(selection, 'resume', { createProjectBot: f.createProjectBot })).projects;
  assert.equal(project.botId, botId);
  assert.equal(project.botCreated, false);
  assert.equal(f.snapshot.bots.length, 3);
  assert.deepEqual(f.relations('bot_participates_project').map(edge => edge.subjectRef), [project.botRef]);
  assert.deepEqual(f.relations('bot_links_project_root').map(edge => edge.objectRef.id), [project.roots[0].id]);
});


test('shared role discovery needs independent project evidence and preserves single-project labels', () => {
  const a = { id: 'a', name: 'Paper research', type: 'software', gitCommonDir: '/repo/a/.git',
    canonicalPath: '/repo/a', summary: { scripts: ['test:e2e'] } };
  const aWorktree = { ...a, id: 'a-worktree', canonicalPath: '/repo/a-worktree' };
  const b = { id: 'b', name: 'Content production', type: 'content-candidate',
    canonicalPath: '/repo/b', workTags: ['测试验收'] };
  assert.ok(projectWorkTags(a).includes('论文科研'));
  assert.deepEqual(recommendStarterRoles([a, aWorktree]).groups, []);
  const result = recommendStarterRoles([a, aWorktree, b]);
  assert.deepEqual(result.groups.map(group => group.profileId), ['quality']);
  assert.equal(result.byProject.get('b')[0].profileId, 'quality');
  assert.ok(result.byProject.get('a')[0].evidence[0].includes('端到端'));
});

test('sidebar visibility leaves a shared starter eligible for automatic reuse', async t => {
  const f = await fixture(t);
  f.snapshot.bots[1].creationRequest = { id: starterRequestId('engineering') };
  f.snapshot.hiddenBotIds = ['helper'];
  const preview = f.preview();
  assert.ok(preview.starterProfiles.some(profile => profile.id === 'engineering'));
  assert.equal(preview.bots.find(bot => bot.botId === 'helper').available, true);
  const result = await f.apply([{ projectId: f.group.id, rootPaths: [f.checkout], starterProfileId: 'engineering' }],
    'hidden-starter', { createProjectBot: ({ starterProfileId }) => {
      assert.equal(starterProfileId, 'engineering');
      return { ok: true, botId: 'helper', reused: true, botProfileApplied: true };
    } });
  assert.equal(result.projects[0].botId, 'helper');
  assert.equal(result.projects[0].botCreated, false);
  assert.equal(f.snapshot.bots.length, 2);
  assert.deepEqual(f.relations('bot_participates_project').map(edge => edge.subjectRef), [f.bot('helper')]);
});

test('inactive or unsupported starter roles stay unavailable irrespective of sidebar visibility', async t => {
  const f = await fixture(t);
  const helper = f.snapshot.bots[1];
  helper.creationRequest = { id: starterRequestId('engineering') };
  f.snapshot.hiddenBotIds = ['helper'];
  for (const [field, value] of Object.entries({ archivedAt: 1, deletedAt: 1, revokedAt: 1, deleted: true, unsupportedReason: 'Unavailable' })) {
    helper[field] = value;
    const preview = f.preview();
    assert.ok(!preview.starterProfiles.some(profile => profile.id === 'engineering'));
    assert.equal(preview.bots.find(bot => bot.botId === 'helper')?.available ?? false, false);
    await assert.rejects(f.apply([{ projectId: f.group.id, rootPaths: [f.checkout], starterProfileId: 'engineering' }],
      'inactive-starter-' + field, { createProjectBot: () => assert.fail('Inactive starter reached creation') }), denied('DPI_STARTER_BOT_UNAVAILABLE'));
    delete helper[field];
  }
  assert.equal(f.list('Project').length, 0);
});
