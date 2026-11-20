'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { scanLocalDiscovery } = require('../src/local-discovery');
const { previewDiscoveryProjects, applyDiscoveryProjects } = require('../src/discovery-project-import');
const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');

const scope = { spaceId: 'personal', scopeRevision: 5 };
const denied = code => error => error.code === code;

async function fixture(t) {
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
  const snapshot = { bots: [{ id: 'owner', name: 'Project owner' }, { id: 'helper', name: 'Engineering helper' }], legacyTasks: [] };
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
    get workspace() { return workspace; }, home, checkout, sibling, unrelated, nested, group, second, inventory, snapshot,
    preview: () => previewDiscoveryProjects(input()),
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
  const result = f.apply(selection);
  const [project] = result.projects;
  assert.equal(project.roots[0].path, f.checkout);
  assert.equal(f.list('Project').length, 1);
  assert.equal(f.list('RootBinding').length, 1);
  assert.deepEqual(f.relations('bot_participates_project').map(edge => edge.subjectRef.id), [f.bot('helper').id]);
  assert.deepEqual(f.relations('bot_links_project_root').map(edge => edge.objectRef.id), [project.roots[0].id]);
  assert.equal(f.list('Run').length, 0);
  const importedRevision = revision();
  assert.deepEqual(f.apply(selection), result);
  assert.equal(revision(), importedRevision);
  assert.throws(() => f.apply([{ ...selection[0], rootPaths: [f.sibling] }]), denied('DPI_OPERATION_CONFLICT'));
  const sameName = f.apply([{ projectId: f.second.id, rootPaths: [f.unrelated] }], 'second');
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
  assert.deepEqual(preview.roots.find(row => row.path === f.checkout).existingProjects, [{ id: created.id, name: created.name, rootId: root.id }]);
  assert.throws(() => f.apply([{ projectId: f.group.id, rootPaths: [f.sibling] }]), denied('DPI_PROJECT_TARGET_REQUIRED'));
  assert.throws(() => f.apply([{ projectId: f.group.id, rootPaths: [f.checkout], existingProjectId: null }]), denied('DPI_PROJECT_TARGET_CONFLICT'));
  const same = f.apply([{ projectId: f.group.id, rootPaths: [f.checkout] }], 'reuse');
  assert.equal(same.projects[0].id, created.id);
  assert.equal(same.projects[0].roots[0].id, root.id);
  const joined = f.apply([{ projectId: f.group.id, rootPaths: [f.sibling], existingProjectId: created.id, botRef: f.bot('helper') }], 'join');
  assert.equal(joined.projects[0].id, created.id);
  assert.deepEqual(new Set(f.workspace.projectRoots(scope.spaceId, created.id)), new Set([root.id, joined.projects[0].roots[0].id]));
  assert.equal(f.list('Project').length, 1);
  assert.deepEqual(f.relations('bot_owns_project').map(edge => edge.subjectRef.id), [f.bot('owner').id]);
});

test('stale scans, mutated directories and cross-scope selections fail before any writes', async t => {
  const f = await fixture(t);
  const first = { projectId: f.group.id, rootPaths: [f.checkout] };
  const second = { projectId: f.second.id, rootPaths: [f.unrelated] };
  assert.throws(() => f.apply([first, { ...second, rootPaths: [f.nested] }]), denied('DPI_INVALID_SELECTION'));
  assert.throws(() => f.apply([first], 'stale', { scanId: 'other-scan' }), denied('DPI_SCAN_STALE'));
  assert.throws(() => f.apply([first], 'other-space', { scope: { ...scope, spaceId: 'team' } }), denied('DPI_SCOPE'));
  assert.throws(() => f.apply([first], 'revoked', { guard: () => false }), denied('DPI_SCOPE'));
  const replacedBirthtime = structuredClone(f.inventory);
  const prior = replacedBirthtime.projects.find(project => project.id === f.second.id).checkoutIdentities[0];
  prior.birthtime = String(BigInt(prior.birthtime) + 1n);
  assert.throws(() => f.apply([first, second], 'same-inode-new-dir', { inventory: replacedBirthtime }), denied('DPI_CHECKOUT_CHANGED'));
  fs.renameSync(f.unrelated, f.unrelated + '-previous');
  fs.mkdirSync(f.unrelated);
  assert.throws(() => f.apply([first, second]), denied('DPI_CHECKOUT_CHANGED'));
  assert.equal(f.list('Project').length, 0);
  assert.equal(f.list('RootBinding').length, 0);
});

test('Git common directory changes and a root replacement during binding cannot grant access', async t => {
  const f = await fixture(t);
  const pointer = path.join(f.sibling, '.git');
  const initial = fs.readFileSync(pointer);
  fs.writeFileSync(pointer, 'gitdir: ' + path.join(f.unrelated, '.git') + '\n');
  assert.throws(() => f.apply([{ projectId: f.group.id, rootPaths: [f.sibling] }], 'different-common-directory'),
    denied('DPI_CHECKOUT_CHANGED'));
  assert.equal(f.list('Project').length, 0);
  fs.writeFileSync(pointer, initial);

  const original = f.workspace.bindRoot.bind(f.workspace);
  f.workspace.bindRoot = (...args) => {
    fs.renameSync(f.unrelated, f.unrelated + '-previous');
    fs.mkdirSync(f.unrelated);
    return original(...args);
  };
  assert.throws(() => f.apply([{ projectId: f.second.id, rootPaths: [f.unrelated] }], 'replace-during-binding'),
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
  assert.throws(() => f.apply(selection), denied('FIXTURE_INTERRUPTED'));
  const [priorBinding] = f.list('RootBinding');
  const [priorProject] = f.list('Project');
  assert.ok(priorBinding);
  assert.ok(priorProject);
  await f.restart();
  const result = f.apply(selection);
  assert.equal(f.list('Project').length, 1);
  assert.equal(result.projects[0].id, priorProject.id);
  assert.equal(f.list('RootBinding').length, 2);
  assert.ok(result.projects[0].roots.some(row => row.id === priorBinding.id));
  assert.equal(f.relations('bot_links_project_root').length, 2);
  assert.deepEqual(f.apply(selection), result);
});
