'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');

const code = expected => error => error?.code === expected;
const scope = { spaceId: 'personal', scopeRevision: 1 };
async function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-thread-exec-'));
  const dir = path.join(home, 'workspace'), projectRoot = path.join(home, 'project'); fs.mkdirSync(projectRoot);
  const snapshot = { bots: [{ id: 'legacy', name: 'Existing BOT', persona: 'old' }], spaces: [], instances: [], legacyTasks: [] };
  let defaultModel = 'dsh-1', credentialAvailable = true, calls = [], service;
  const options = { dir, getSnapshot: () => structuredClone(snapshot), getBot: ({ botId }) => snapshot.bots.find(bot => bot.id === botId),
    getLegacyMessages: () => [], bindThreadExecution: ({ executionChoice }) => ({ schema: 1, kind: 'thread-execution', choiceId: executionChoice,
      label: executionChoice === 'default' ? 'DSH' : 'Kimi', model: executionChoice === 'default' ? defaultModel : 'kimi-1' }),
    resolveThreadExecution: ({ binding }) => { if (!credentialAvailable) throw Object.assign(new Error('Connection missing'), { code: 'NO_KEY' }); return { name: binding.label, persona: 'Project assistant', memory: { profile: '', journal: [] }, skills: [], files: [] }; },
    describeExecution: ({ thread }) => ({ adapterId: 'test-cli', hostId: 'local', transport: 'cli', configIdentity: thread.executionBinding?.model || 'legacy',
      requestedModel: thread.executionBinding?.model || 'legacy', resolvedModel: thread.executionBinding?.model || 'legacy', spec: { cli: {} } }),
    execute: async input => { calls.push(input); input.beforeExecute(); await input.onSession({ sessionId: null, sessionMode: 'oneshot' }); input.onDispatch(); return { text: 'done' }; },
    fileOptions: { watch: false, rescanIntervalMs: 60000 } };
  service = new UnifiedWorkspaceService(options); await service.files.ready();
  t.after(async () => { if (!service.closed) await service.close(); fs.rmSync(home, { recursive: true, force: true }); });
  const command = (action, operationId, input = {}) => service.command({ ...scope, action, operationId, ...input });
  return { projectRoot, command, calls, get service() { return service; }, setDefault(value) { defaultModel = value; }, setCredential(value) { credentialAvailable = value; },
    async restart() { await service.close(); service = new UnifiedWorkspaceService(options); await service.files.ready(); },
    async settle(runId) { await service.active.get(runId)?.promise; return service.read('personal', 'Run', runId); } };
}

test('project Thread binds a private executor, persists its model and dispatches in the project root', async t => {
  const f = await fixture(t);
  const project = f.command('createProject', 'project', { name: 'Project' }).entity;
  const root = f.service.bindRoot({ ...scope, projectId: project.id, operationId: 'root' }, f.projectRoot).entity;
  const thread = f.command('createThread', 'thread', { primaryProjectId: project.id, title: 'Build app' }).entity;
  assert.equal(thread.executionBinding.choiceId, 'default');
  assert.equal(thread.executionBinding.model, 'dsh-1');
  assert.equal(thread.rootId, root.id);
  assert.equal(thread.primaryTaskId, null);
  assert.equal(f.command('createThread', 'thread', { primaryProjectId: project.id, title: 'Build app' }).entity.id, thread.id);
  assert.throws(() => f.command('createThread', 'thread', { primaryProjectId: project.id, title: 'Changed' }), code('OPERATION_CONFLICT'));
  assert.equal(f.service.state(scope).bots.some(bot => bot.id === thread.botRef.id), false);
  assert.throws(() => f.service.repository.putEntity({ spaceId: 'personal', operationId: 'forge-project', actorRef: { sourceType: 'test', storeId: 'test', nativeId: 'owner' },
    expectedRevision: thread.revision, entity: { ...Object.fromEntries(Object.entries(thread).filter(([key]) => !['spaceId', 'schemaVersion', 'revision', 'createdAt', 'updatedAt', 'archivedAt', 'deletedAt'].includes(key))), primaryProjectId: 'missing' } }), code('NOT_FOUND'));
  assert.equal((await f.service.detail({ ...scope, ref: { type: 'Project', id: project.id } })).threads[0].id, thread.id);
  f.setDefault('changed-global-default'); await f.restart();
  const started = f.command('sendThread', 'run', { threadId: thread.id, text: 'work' });
  const run = await f.settle(started.runId);
  assert.equal(run.status, 'done', JSON.stringify(run.error));
  assert.equal(run.projectRef.id, project.id);
  assert.equal(run.rootId, root.id);
  assert.equal(run.cwd, fs.realpathSync(f.projectRoot));
  assert.equal(run.resolvedModel, 'dsh-1');
  assert.equal(f.calls[0].bot.id, 'thread_exec_' + thread.id);
  f.setCredential(false);
  const history = await f.service.detail({ ...scope, ref: { type: 'Thread', id: thread.id } });
  assert.equal(history.messages.at(-1).text, 'done');
  assert.throws(() => f.command('sendThread', 'no-credential', { threadId: thread.id, text: 'continue' }), code('NO_KEY'));
});

test('project Thread rejects unrelated or ambiguous roots and preserves an explicit executor choice', async t => {
  const f = await fixture(t);
  const project = f.command('createProject', 'project2', { name: 'Project' }).entity;
  const other = f.command('createProject', 'other', { name: 'Other' }).entity;
  const root1 = f.service.bindRoot({ ...scope, projectId: project.id, operationId: 'root1' }, f.projectRoot).entity;
  const otherRoot = f.service.bindRoot({ ...scope, projectId: other.id, operationId: 'otherRoot' }, f.projectRoot).entity;
  assert.throws(() => f.command('createThread', 'bad-root', { primaryProjectId: project.id, rootId: otherRoot.id }), code('UW_ROOT_PROJECT_MISMATCH'));
  const another = path.join(path.dirname(f.projectRoot), 'another'); fs.mkdirSync(another);
  f.service.bindRoot({ ...scope, projectId: project.id, operationId: 'root2' }, another);
  assert.throws(() => f.command('createThread', 'ambiguous', { primaryProjectId: project.id }), code('UW_SELECT_ROOT'));
  const thread = f.command('createThread', 'kimi', { primaryProjectId: project.id, rootId: root1.id, executionChoice: 'kimi' }).entity;
  assert.equal(thread.executionBinding.model, 'kimi-1');
  assert.throws(() => f.command('sendThread', 'wrong-run', { threadId: thread.id, rootId: otherRoot.id, text: 'work' }), code('UW_ROOT_PROJECT_MISMATCH'));
  f.command('archive', 'archive-project', { ref: { type: 'Project', id: project.id } });
  assert.throws(() => f.command('sendThread', 'archived-run', { threadId: thread.id, text: 'work' }), code('UW_PROJECT_REVOKED'));
});

test('legacy BOT Thread can gain an explicit project association while bound execution stays immutable', async t => {
  const f = await fixture(t);
  const project = f.command('createProject', 'legacy-project', { name: 'Legacy project' }).entity;
  f.service.state(scope);
  const legacy = f.command('createThread', 'legacy-thread', { title: 'Existing BOT', botRef: f.service.botReference('personal', 'legacy') }).entity;
  const fields = entity => Object.fromEntries(Object.entries(entity).filter(([key]) => !['spaceId', 'schemaVersion', 'revision', 'createdAt', 'updatedAt', 'archivedAt', 'deletedAt'].includes(key)));
  const actorRef = { sourceType: 'test', storeId: 'test', nativeId: 'owner' };
  const associated = f.service.repository.putEntity({ spaceId: 'personal', operationId: 'associate-legacy', actorRef,
    expectedRevision: legacy.revision, entity: { ...fields(legacy), primaryProjectId: project.id } }).results[0].entity;
  assert.equal(associated.primaryProjectId, project.id);
  const bound = f.command('createThread', 'bound-thread', { primaryProjectId: project.id, title: 'Bound' }).entity;
  assert.throws(() => f.service.repository.putEntity({ spaceId: 'personal', operationId: 'rewrite-bound', actorRef,
    expectedRevision: bound.revision, entity: { ...fields(bound), executionBinding: { ...bound.executionBinding, model: 'different' } } }), code('IMMUTABLE'));
});
