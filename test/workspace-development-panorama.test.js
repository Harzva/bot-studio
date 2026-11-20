'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');
const { ProjectConversationService } = require('../src/project-conversation-service');

const scope = { spaceId: 'personal', scopeRevision: 1 };
const sourceId = 'kimi-source-fixture';
const sourceThreadId = 'kimi-source-fixture:thread:previous-task';

test('panorama joins existing authorized projects, separate history and real dispatch receipts', async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-panorama-')));
  const cwd = path.join(dir, 'existing-repo');
  fs.mkdirSync(cwd);
  const bot = { id: 'owner', name: 'Engineering owner', harness: 'dsh', model: 'deepseek-flash' };
  const workspace = new UnifiedWorkspaceService({ dir: path.join(dir, 'profile'), getSnapshot: () => ({ bots: [bot] }), getBot: () => bot,
    getLegacyMessages: () => [], bindThreadExecution: () => ({ label: 'Kimi', executorId: 'agent:kimi' }),
    resolveThreadExecution: ({ thread }) => ({ id: 'thread_exec_' + thread.id }),
    describeExecution: () => ({ adapterId: 'kimi', transport: 'acp', hostId: 'test-host', configIdentity: 'kimi-binding' }),
    execute: async input => {
      const result = { transport: 'acp', sessionId: 'test-kimi-native', sessionMode: 'new', text: 'Reviewed the project',
        reportedModel: 'kimi-test', adapterState: { capabilities: { loadSession: true } } };
      await input.onSession(result);
      input.onDispatch();
      return result;
    }, fileOptions: { watch: false } });
  t.after(async () => { await workspace.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  await workspace.files.ready();
  workspace.state(scope);
  const command = (action, operationId, payload = {}) => workspace.command({ ...scope, action, operationId, ...payload });
  const project = command('createProject', 'panorama-project', { name: 'Studio project name' }).entity;
  const subject = { type: 'Project', id: project.id };
  const owner = workspace.botReference(scope.spaceId, bot.id);
  command('relate', 'panorama-role', { subjectRef: owner, predicate: 'bot_owns_project', objectRef: subject });
  const root = workspace.bindRoot({ ...scope, projectId: project.id, operationId: 'panorama-root' }, cwd).entity;
  let calls = [];
  const source = { id: sourceId, sourceType: 'kimi', status: 'available', projectCount: 1, threadCount: 2 };
  const readPage = async input => {
    calls.push(input.action);
    if (input.action === 'sources') return { sources: [source] };
    if (input.action === 'projects') return { source, unassigned: { threadCount: 0, archivedThreadCount: 0 }, projects: [
      { id: `${sourceId}:project:native`, sourceId, name: 'Kimi records it under another name', roots: [cwd], threadCount: 2, archivedThreadCount: 0 },
    ] };
    return { thread: { id: sourceThreadId, sourceId, sourceType: 'kimi', title: 'Original Kimi work', cwd }, readOnly: true,
      items: [{ id: 'message-a', kind: 'user', text: 'PRIVATE_CONTEXT' }, { id: 'message-b', kind: 'assistant', text: 'PRIVATE_RESULT' }],
      coverage: { status: 'complete' } };
  };
  workspace.readAgentHistory = readPage;
  const conversations = new ProjectConversationService({ workspace, authorizeScope: () => true, getConversationBot: () => owner });
  const selected = await conversations.continueHistory({ ...scope, projectId: project.id, operationId: 'choose-native', sourceId, sourceThreadId,
    explicitSelection: true, mode: 'execute', executionChoice: 'agent:kimi' });
  const task = command('createTask', 'panorama-task', { ownerBotRef: owner, primaryProjectId: project.id, goal: 'Validate async delivery' }).entity;
  const child = command('delegateTask', 'panorama-child', { taskId: task.id, executionChoice: 'agent:kimi', rootId: root.id, goal: 'Review the change' });
  const runId = command('sendThread', 'panorama-submit', { threadId: child.thread.id, text: 'Please review' }).runId;
  await workspace.active.get(runId).promise;

  calls = [];
  const cached = await workspace.developmentPanorama(scope);
  assert.equal(cached.history.status, 'not-requested');
  assert.deepEqual(calls, []);
  const inventory = await workspace.developmentPanorama({ ...scope, includeHistory: true });
  assert.deepEqual(calls, ['sources', 'projects']);
  const kimi = inventory.history.harnesses.find(row => row.id === 'agent:kimi');
  assert.equal(kimi.sessionCount, 2);
  assert.equal(inventory.directoryFacts.directories[0].aliases[0].name, 'Kimi records it under another name');
  assert.equal(inventory.bots[0].configuredHarnessId, 'dsh');
  assert.equal(inventory.bots[0].projects[0].role, 'owner');
  assert.equal(inventory.runs.find(row => row.id === runId).observation, 'confirmed');
  assert.equal(inventory.harnesses.find(row => row.id === 'agent:kimi').runCount, 1);
  assert(!JSON.stringify(inventory).includes(cwd));
  assert.equal(Object.hasOwn(kimi.sources[0], 'relationshipProjects'), false);

  const map = await workspace.developmentPanorama({ ...scope, includeHistory: true, relationshipMap: true });
  const sourceMap = map.history.harnesses.find(row => row.id === 'agent:kimi').sources[0];
  assert.deepEqual(sourceMap.relationshipProjects, kimi.sources[0].projects);
  assert.deepEqual(sourceMap.unassigned, { threadCount: 0, archivedThreadCount: 0, unknownCount: null });
  assert.deepEqual(map.directoryFacts, inventory.directoryFacts);
  for (const options of [{ relationshipMap: true }, { includeHistory: true, relationshipMap: 'true' }]) {
    await assert.rejects(workspace.developmentPanorama({ ...scope, ...options }), { code: 'UW_INVALID_INPUT' });
  }

  const metrics = await workspace.developmentSessionMetrics({ ...scope, threadId: selected.threadId, includeHistory: true });
  assert.equal(metrics.native.userMessages, 1);
  assert.equal(metrics.native.assistantMessages, 1);
  assert.equal(metrics.native.nativeTurnCount, null);
  assert.equal(metrics.studio.userMessages, 0);
  assert(!JSON.stringify(metrics).includes('PRIVATE_CONTEXT'));

  let release, visiting;
  const pause = new Promise(resolve => { release = resolve; });
  const reading = new Promise(resolve => { visiting = resolve; });
  workspace.readAgentHistory = async query => {
    if (query.action === 'projects') { visiting(); await pause; }
    return readPage(query);
  };
  const pending = workspace.developmentPanorama({ ...scope, includeHistory: true });
  await reading;
  command('revokeRoot', 'panorama-revoke', { rootId: root.id });
  release();
  await assert.rejects(pending, { code: 'UW_SCOPE_CHANGED' });
  const revoked = await workspace.developmentPanorama(scope);
  assert.equal(revoked.directoryFacts.directories.length, 0);
  assert.equal(revoked.runs.length, 0);
  await assert.rejects(workspace.developmentPanorama({ ...scope, spaceId: 'not-a-personal-vault', includeHistory: true }),
    { code: 'AGENT_HISTORY_SCOPE_DENIED' });
  await assert.rejects(workspace.developmentPanorama({ ...scope, spaceId: 'not-a-personal-vault', includeHistory: true, relationshipMap: true }),
    { code: 'AGENT_HISTORY_SCOPE_DENIED' });
});
