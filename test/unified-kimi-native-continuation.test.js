'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');
const { ProjectConversationService } = require('../src/project-conversation-service');
const { ThreadExecutionProfiles } = require('../src/thread-execution-profiles');
const { ExecutorCatalog } = require('../src/executor-catalog');

const scope = { spaceId: 'personal', scopeRevision: 1 };

async function fixture(t, options = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'studio-kimi-resume-')));
  const cwd = path.join(dir, 'original-project');
  fs.mkdirSync(cwd);
  const source = { adapterId: 'kimi', sourceId: 'kimi-source-fixture', sourceThreadId: 'kimi-source-fixture:thread:source',
    nativeThreadId: 'session_986588ed-bec5-4d1b-a16a-ca606d780935', cwd, homeIdentity: '10:11',
    sessionDirectoryIdentity: '10:12', workDirKey: 'wd_example_19274c23cf33' };
  const bot = { id: 'fixture-owner', name: 'DSH owner', harness: 'dsh' };
  const profiles = new ThreadExecutionProfiles({ config: {}, executorCatalog: new ExecutorCatalog() });
  const calls = [], dispatches = [];
  const host = { dir: path.join(dir, 'profile'), getSnapshot: () => ({ bots: [bot] }), getBot: () => bot,
    getLegacyMessages: () => [], fileOptions: { watch: false },
    bindThreadExecution: input => profiles.bind(input), resolveThreadExecution: input => profiles.resolve(input),
    describeExecution: ({ bot, thread }) => ({ adapterId: bot.agent?.id, transport: thread.executionBinding.transport,
      configIdentity: 'exact-kimi-profile', hostId: 'local' }),
    execute: async input => {
      calls.push(input);
      const native = { sessionId: source.nativeThreadId, cwd, resumed: true, sessionMode: 'loaded',
        transport: 'acp', sessionEvidence: 'kimi-acp-session-load', adapterState: { capabilities: { loadSession: true } },
        ...options.receipt };
      if (!options.skipSession) await input.onSession(native);
      input.onDispatch();
      dispatches.push(input.runId);
      return { ...native, text: 'Verified original conversation' };
    } };
  let service;
  const open = async () => {
    service = new UnifiedWorkspaceService(host);
    await service.files.ready();
    service.state(scope);
    service.kimiHistoryExecutionSource = async () => source;
  };
  await open();
  t.after(async () => { await service.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const command = (action, operationId, input) => service.command({ ...scope, action, operationId, ...input });
  const project = command('createProject', 'original-project', { name: 'Original project' }).entity;
  const root = service.bindRoot({ ...scope, projectId: project.id, operationId: 'same-cwd' }, cwd).entity;
  const input = { ...scope, projectId: project.id, operationId: 'selected-session', explicitSelection: true, mode: 'resume',
    sourceId: source.sourceId, sourceThreadId: source.sourceThreadId };
  const choose = override => new ProjectConversationService({ workspace: service, authorizeScope: () => true,
    getConversationBot: () => service.botReference(scope.spaceId, bot.id) }).continueNative({ ...input, ...override });
  const settle = async (operationId, threadId, text) => {
    const { runId } = command('sendThread', operationId, { threadId, text });
    await service.active.get(runId)?.promise;
    return service.read(scope.spaceId, 'Run', runId);
  };
  return { choose, source, root, calls, dispatches, settle, command, project, get service() { return service; },
    async restart() { await service.close(); await open(); } };
}

test('Kimi selection creates one lane and resends only the new turn after reopen', async t => {
  const f = await fixture(t);
  const selected = await f.choose();
  assert.equal(selected.mode, 'native-resume-pending');
  assert.equal(selected.nativeResume, false);
  assert.equal(selected.entity.rootId, f.root.id);
  assert.equal(selected.entity.executionBinding.transport, 'acp');
  assert.equal(f.calls.length, 0);
  assert.equal((await f.choose({ operationId: 'another-click' })).threadId, selected.threadId);
  const first = await f.settle('first', selected.threadId, 'Earlier Studio message');
  assert.equal(first.status, 'done');
  assert.equal(first.nativeSessionId, f.source.nativeThreadId);
  await f.restart();
  const second = await f.settle('next', selected.threadId, 'Only the next turn');
  assert.equal(second.status, 'done');
  assert.equal(second.nativeSessionId, first.nativeSessionId);
  const link = f.service.read(scope.spaceId, 'NativeSessionLink', second.nativeSessionLinkId);
  assert.equal(link.sourceNativeThreadId, f.source.nativeThreadId);
  assert.equal(link.continuationMode, 'native-resume');
  assert.equal(link.evidence.kind, 'kimi-acp-session-load');
  const sent = JSON.stringify(f.calls[1].messages);
  assert.match(sent, /Only the next turn/);
  assert.doesNotMatch(sent, /Earlier Studio message|Verified original conversation/);
});

test('Kimi rejects different project and unsupported fork before opening a native process', async t => {
  const f = await fixture(t);
  await assert.rejects(f.choose({ mode: 'fork' }), { code: 'PC_NATIVE_MODE_UNSUPPORTED' });
  await assert.rejects(f.choose({ explicitSelection: false }), { code: 'PC_SELECTION_REQUIRED' });
  const anotherProject = f.command('createProject', 'another-project', { name: 'Other' }).entity;
  await assert.rejects(f.choose({ projectId: anotherProject.id }), { code: 'PC_NATIVE_ROOT_MISMATCH' });
  assert.equal(f.calls.length, 0);
});

for (const [description, options] of [
  ['new ID', { receipt: { sessionId: 'different' } }],
  ['wrong cwd', { receipt: { cwd: '/some-other-project' } }],
  ['missing handshake', { skipSession: true }],
]) {
  test('Kimi never dispatches without exact native evidence: ' + description, async t => {
    const f = await fixture(t, options);
    const selected = await f.choose();
    const run = await f.settle('attempt', selected.threadId, 'Do not send this');
    assert.equal(run.status, 'failed');
    assert.equal(run.error.code, 'UW_RECEIPT_IDENTITY_MISMATCH');
    assert.equal(f.dispatches.length, 0);
    assert.equal(f.service.repository.getOperation({ spaceId: 'personal', operationId: 'attempt' }).steps.some(step => step.stepId === 'dispatch'), false);
  });
}
