'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');
async function fixture(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bot-relations-')));
  const bots = ['a', 'b'].map(id => ({ id, name: 'Same name', files: [], skills: [], messages: [] }));
  const snapshot = { bots, spaces: [{ id: 'team', name: 'Team', memberBotIds: ['a'] }], instances: [], legacyTasks: [] };
  const service = new UnifiedWorkspaceService({ dir: path.join(home, 'profile'), getSnapshot: () => snapshot,
    getBot: ({ botId }) => bots.find(bot => bot.id === botId), getLegacyMessages: () => [],
    describeExecution: () => ({}), execute: () => {}, fileOptions: { watch: false } });
  await service.files.ready();
  t.after(async () => { await service.close(); fs.rmSync(home, { recursive: true, force: true }); });
  const scope = { spaceId: 'personal', scopeRevision: 1 };
  service.state(scope); service.state({ ...scope, spaceId: 'team' });
  return { service, bots, home, scope, ref: service.botReference('personal', 'a'),
    command(action, operationId, input = {}) { return service.command({ ...scope, action, operationId, ...input }); },
    detail(ref = service.botReference('personal', 'a'), spaceId = 'personal') { return service.detail({ ...scope, spaceId, ref }); } };
}
test('Bot detail lists multiple stable-identity sessions and explicit participants without same-name or cross-space leakage', async t => {
  const f = await fixture(t);
  for (const id of ['one', 'two']) f.command('createThread', id, { title: 'Same title', botRef: f.ref });
  const other = f.service.botReference('personal', 'b');
  const participating = f.command('createThread', 'participant', { botRef: other, participatingBotRef: f.ref }).entity;
  f.service.bindThreadExecution = () => ({ label: 'Owned fixture execution', transport: 'cli' });
  const project = f.command('createProject', 'project', { name: 'Project' }).entity;
  const executionThread = f.command('createThread', 'executor-participant', { primaryProjectId: project.id, participatingBotRef: f.ref }).entity;
  assert.notEqual(executionThread.botRef.id, f.ref.id);
  const foreign = f.command('createThread', 'foreign', { botRef: other }).entity;
  f.service.command({ ...f.scope, spaceId: 'team', action: 'createThread', operationId: 'team-one', botRef: f.service.botReference('team', 'a') });
  const detail = await f.detail();
  assert.equal(detail.threads.length, 5); // daily plus two tasks plus two explicit participant sessions
  assert(detail.threads.some(thread => thread.id === participating.id));
  assert(detail.threads.some(thread => thread.id === executionThread.id));
  assert(!detail.threads.some(thread => thread.id === foreign.id));
  assert(detail.threads.every(thread => thread.spaceId === 'personal'));
  const team = await f.detail(f.service.botReference('team', 'a'), 'team');
  assert.equal(team.threads.length, 2);
  await assert.rejects(f.detail(f.ref, 'team'));
  f.bots.splice(0, 1);
  await assert.rejects(f.detail(), error => ['UW_BOT_REVOKED', 'SCOPE_DENIED'].includes(error.code));
});
test('Bot files require explicit live root ownership and omit revoked roots', async t => {
  const f = await fixture(t);
  const dir = path.join(f.home, 'owned'); fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'result.txt'), 'owned');
  const root = f.service.bindRoot({ ...f.scope, operationId: 'root' }, dir).entity;
  assert.deepEqual((await f.detail()).roots, []);
  f.service.relate({ ...f.scope, operationId: 'relate', subjectRef: f.ref, predicate: 'bot_owns_root', objectRef: { type: 'RootBinding', id: root.id } });
  const detail = await f.detail();
  assert.deepEqual(detail.roots.map(item => item.id), [root.id]);
  assert.deepEqual(detail.files, []); // directory ownership never invents FileRefs or scans bodies
  await f.service.files.startIndex({ ...f.scope, rootId: root.id });
  const hits = await f.service.files.search({ ...f.scope, rootId: root.id, queryId: 'owned-search', query: 'owned', kind: 'content' });
  const indexed = hits.items[0];
  assert(indexed);
  const task = f.command('createTask', 'task', { goal: 'Owned artifact', ownerBotRef: f.ref }).entity;
  await f.command('attachArtifact', 'artifact', { taskId: task.id, rootId: root.id, fileId: indexed.fileId, revision: indexed.revision });
  assert.deepEqual((await f.detail()).files.map(file => file.id), [indexed.fileId]);
  fs.unlinkSync(path.join(dir, 'result.txt'));
  assert.equal((await f.detail()).files[0].verificationStatus, 'registered-unverified');
  await assert.rejects(f.detail({ type: 'FileRef', id: indexed.fileId }));
  assert.deepEqual((await f.detail(f.service.botReference('personal', 'b'))).roots, []);
  f.command('revokeRoot', 'revoke', { rootId: root.id });
  assert.deepEqual((await f.detail()).roots, []);
  assert.deepEqual((await f.detail()).files, []);
});
test('Bot metadata listing caps registered files at 50 without worker reads and drops ended ownership', async t => {
  const f = await fixture(t), dir = path.join(f.home, 'many'); fs.mkdirSync(dir);
  const root = f.service.bindRoot({ ...f.scope, operationId: 'many-root' }, dir).entity;
  const relation = f.service.relate({ ...f.scope, operationId: 'many-owns', subjectRef: f.ref, predicate: 'bot_owns_root', objectRef: { type: 'RootBinding', id: root.id } });
  // Trusted repository fixture: registered metadata need not imply files exist
  // now. No worker operation is permitted merely to open this navigation list.
  for (let index = 0; index < 70; index++) f.service.ensure('personal', {
    type: 'FileRef', id: 'registered-' + index, rootId: root.id, relativePath: index + '.txt', fileRevision: 'old' });
  let resolves = 0;
  f.service.files.resolve = async () => { resolves++; throw new Error('unexpected bulk file read'); };
  const detail = await f.detail();
  assert.equal(detail.files.length, 50); assert.equal(detail.filesTotal, 70); assert.equal(detail.filesTruncated, true);
  assert(detail.files.every(file => file.verificationStatus === 'registered-unverified'));
  assert.equal(resolves, 0);
  f.command('endRelation', 'end-ownership', { relationId: relation.id });
  const ended = await f.detail();
  assert.deepEqual(ended.files, []); assert.deepEqual(ended.roots, []); assert.equal(ended.filesTotal, 0);
  assert.equal(resolves, 0);
  f.service.relate({ ...f.scope, operationId: 'restore-owns', subjectRef: f.ref, predicate: 'bot_owns_root', objectRef: { type: 'RootBinding', id: root.id } });
  f.command('revokeRoot', 'revoke-many', { rootId: root.id });
  assert.deepEqual((await f.detail()).files, []); assert.equal(resolves, 0);
});
