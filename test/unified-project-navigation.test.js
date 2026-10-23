'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');
const { UnifiedProjectNavigation } = require('../src/unified-project-navigation');
const scope = { spaceId: 'personal', scopeRevision: 1 };
async function fixture(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-project-nav-')));
  const directory = path.join(home, 'actual-work'); fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory, 'result.txt'), 'existing user data');
  const bots = [{ id: 'bot_one', name: 'Existing', files: [], skills: [], messages: [{ role: 'user', text: 'preserve' }] }];
  const options = { dir: path.join(home, 'profile'), getSnapshot: () => ({ bots, spaces: [], instances: [], legacyTasks: [] }),
    getBot: ({ botId }) => bots.find(bot => bot.id === botId), getLegacyMessages: () => [], describeExecution: () => ({}), execute: () => {}, fileOptions: { watch: false } };
  let workspace = new UnifiedWorkspaceService(options); await workspace.files.ready();
  let navigation = new UnifiedProjectNavigation({ workspace, getBotDirectory: () => directory });
  t.after(async () => { await workspace.close(); fs.rmSync(home, { recursive: true, force: true }); });
  workspace.state(scope);
  const project = workspace.command({ ...scope, action: 'createProject', operationId: 'project', name: 'Project' }).entity;
  const botRef = workspace.botReference('personal', 'bot_one');
  workspace.relate({ ...scope, operationId: 'owner', subjectRef: botRef, predicate: 'bot_owns_project', objectRef: { type: 'Project', id: project.id } });
  return { project, directory, bots, botRef, get workspace() { return workspace; },
    call(action, operationId, extra = {}) { return navigation.command({ ...scope, projectId: project.id, action, operationId, ...extra }); },
    state() { return navigation.decorate(workspace.state(scope)); },
    async restart() { await workspace.close(); workspace = new UnifiedWorkspaceService(options); await workspace.files.ready(); navigation = new UnifiedProjectNavigation({ workspace, getBotDirectory: () => directory }); } };
}
test('pin reuses the real Bot directory, survives restart, and unpin preserves all relationships and files', async t => {
  const f = await fixture(t), before = structuredClone(f.bots);
  const first = await f.call('pinProject', 'pin-1');
  assert.equal(first.rootIds.length, 1);
  assert.equal(f.state().roots[0].authorizationRef.sourceType, 'owner-selected-bot-directory');
  await f.call('pinProject', 'pin-2'); await f.call('pinProject', 'pin-1');
  assert.equal(f.state().roots.length, 1); assert.equal(f.state().roots[0].pinned, true);
  assert.deepEqual(f.state().navigation.projectRoots[f.project.id], first.rootIds);
  assert.deepEqual(f.state().navigation.botRoots[f.botRef.id], first.rootIds);
  await f.restart(); assert.equal(f.state().roots[0].pinned, true);
  await f.call('unpinProject', 'unpin');
  assert.equal(f.state().roots[0].pinned, false);
  assert.deepEqual((await f.call('openProjectFiles', 'open')).rootIds, first.rootIds);
  assert.equal(fs.readFileSync(path.join(f.directory, 'result.txt'), 'utf8'), 'existing user data');
  assert.deepEqual(f.bots, before);
});
test('opening Bot files reuses a project root and neither operation changes pin preferences', async t => {
  const f = await fixture(t);
  const a = await f.call('openProjectFiles', 'open-project');
  const b = await f.call('openBotFiles', 'open-bot', { botRef: f.botRef });
  assert.deepEqual(a.rootIds, b.rootIds); assert.deepEqual(f.state().preferences.pinnedProjectIds, []);
});
test('revoked roots are not resurrected; inaccessible scope and deleted Bot remain blocked', async t => {
  const f = await fixture(t), a = await f.call('pinProject', 'pin');
  f.workspace.command({ ...scope, action: 'revokeRoot', operationId: 'revoke', rootId: a.rootIds[0] });
  await f.call('pinProject', 'pin-again');
  assert.throws(() => f.workspace.root('personal', a.rootIds[0]), { code: 'UW_ROOT_REVOKED' });
  await assert.rejects(f.call('openProjectFiles', 'wrong-space', { spaceId: 'missing' }), { code: 'UW_SCOPE_REVOKED' });
  f.bots.length = 0;
  await assert.rejects(f.call('openBotFiles', 'deleted', { botRef: f.botRef }), { code: 'UW_BOT_REVOKED' });
});
