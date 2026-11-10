'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');
const { sessionIdentity, sha } = require('../src/unified-provenance');
const { CodexHomeRuntime } = require('../src/codex-home-runtime');
const { CodexThreadSessionPool } = require('../src/codex-session-pool');

const scope = { spaceId: 'personal', scopeRevision: 1 };
const code = expected => error => error?.code === expected;
const codexBinding = () => ({
  schema: 1, kind: 'thread-execution', choiceId: 'codex-appserver', executorId: 'agent:codex',
  label: 'Codex', model: 'gpt-5.1-codex', transport: 'appserver', definitionDigest: sha('codex-binding')
});
const dshBinding = () => ({
  schema: 1, kind: 'thread-execution', choiceId: 'dsh', executorId: 'dsh',
  label: 'DSH', model: 'dsh-1', transport: null, providerId: '', providerSource: null, definitionDigest: sha('dsh-binding')
});

async function fixture(t, options = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-warm-integration-'));
  const dir = path.join(home, 'workspace');
  const projectRoot = path.join(home, 'project');
  fs.mkdirSync(projectRoot);
  const snapshot = { bots: [{ id: 'legacy', name: 'Existing BOT', persona: 'old' }], spaces: [], instances: [], legacyTasks: [] };
  const state = { revoked: false, executeCalls: 0, attachCount: 0, turnStarts: 0, prewarmCalls: [], changed: 0, failWarm: null };
  const service = new UnifiedWorkspaceService({
    dir,
    getSnapshot: () => {
      if (state.revoked) throw Object.assign(new Error('revoked'), { code: 'UW_SCOPE_REVOKED' });
      return structuredClone(snapshot);
    },
    getBot: ({ botId }) => snapshot.bots.find(bot => bot.id === botId),
    getLegacyMessages: () => [],
    bindThreadExecution: ({ executionChoice }) => executionChoice === 'dsh' ? dshBinding() : codexBinding(),
    resolveThreadExecution: ({ binding }) => ({ name: binding.label, persona: 'Project assistant',
      memory: { profile: '', journal: [] }, skills: [], files: [] }),
    describeExecution: ({ thread }) => {
      const binding = thread.executionBinding || {};
      const codex = binding.executorId === 'agent:codex' && binding.transport === 'appserver';
      return { adapterId: codex ? 'codex' : 'dsh', hostId: 'local', transport: codex ? 'appserver' : 'api',
        configIdentity: sha(binding), requestedModel: binding.model || null, resolvedModel: binding.model || null };
    },
    execute: async input => {
      state.executeCalls++;
      if (options.execute) return options.execute(input, state);
      throw new Error('execute must not run during warm');
    },
    prewarm: async input => {
      state.prewarmCalls.push(input);
      if (state.failWarm) throw Object.assign(new Error(state.failWarm), { code: state.failWarm });
      if (input.visible === false) return { status: 'skipped', reason: 'not-visible' };
      state.attachCount++; return { status: 'attached', backend: 'direct' };
    },
    onChanged: () => { state.changed++; },
    fileOptions: { watch: false, rescanIntervalMs: 60000 }
  });
  await service.files.ready();
  t.after(async () => { if (!service.closed) await service.close(); fs.rmSync(home, { recursive: true, force: true }); });
  const command = (action, operationId, input = {}) => service.command({ ...scope, action, operationId, ...input });
  const project = command('createProject', 'project', { name: 'Warm project' }).entity;
  const root = service.bindRoot({ ...scope, projectId: project.id, operationId: 'root' }, projectRoot).entity;
  return {
    state, service, project, root, projectRoot, snapshot,
    command,
    createThread: (operationId, input = {}) => command('createThread', operationId, { primaryProjectId: project.id, title: 'Warm thread', ...input }).entity,
    expectedIdentity(thread, binding) {
      const profile = service.read('personal', 'BotInstanceRef', thread.botRef.id);
      return sessionIdentity({ spaceId: 'personal', botInstanceId: profile.instanceId || thread.botRef.id, botId: 'thread_exec_' + thread.id,
        threadId: thread.id, adapterId: 'codex', hostId: 'local', rootId: root.id,
        locatorRevision: root.locatorRevision, configIdentity: sha(binding || thread.executionBinding),
        sessionGeneration: thread.sessionGeneration || 0 });
    }
  };
}

test('warmThread attaches through the injected prewarm without any business write', async t => {
  const f = await fixture(t);
  const thread = f.createThread('thread');
  const identity = f.expectedIdentity(thread);
  f.service.put('personal', 'link-old', { type: 'NativeSessionLink', id: 'link_old', threadId: thread.id,
    adapterId: 'codex', hostId: 'local', nativeSessionId: 'native-old', identity,
    nativeEnvironmentIdentity: 'e'.repeat(64) });
  await new Promise(resolve => setTimeout(resolve, 5));
  f.service.put('personal', 'link-new', { type: 'NativeSessionLink', id: 'link_new', threadId: thread.id,
    adapterId: 'codex', hostId: 'local', nativeSessionId: 'native-new', identity,
    nativeEnvironmentIdentity: 'e'.repeat(64) });
  const before = {
    runs: f.service.repository.listEntities({ ...scope, type: 'Run' }).length,
    links: f.service.repository.listEntities({ ...scope, type: 'NativeSessionLink' }).length,
    messages: f.service.transcripts.read({ ...scope, threadId: thread.id }).messages.length,
    changed: f.state.changed
  };

  const result = await f.service.warmThread({ ...scope, threadId: thread.id, visible: true });
  assert.equal(result.ok, true);
  assert.equal(result.status, 'attached');
  assert.equal(f.state.attachCount, 1);
  assert.equal(f.state.executeCalls, 0, 'prewarm must not enter execute');
  assert.equal(f.state.turnStarts, 0);
  assert.equal(f.state.prewarmCalls.length, 1);
  const call = f.state.prewarmCalls[0];
  assert.equal(call.visible, true);
  assert.equal(call.threadId, thread.id);
  assert.equal(call.descriptor.adapterId, 'codex');
  assert.equal(call.descriptor.transport, 'appserver');
  assert.equal(call.cwd, fs.realpathSync(f.projectRoot));
  assert.equal(call.sessionIdentity.identitySha256, identity.identitySha256);
  assert.equal(call.previousLink.id, 'link_new', 'latest matching native link is passed without rewriting it');
  assert.equal(call.previousLink.nativeSessionId, 'native-new');
  for (const forbidden of ['onSession', 'onDispatch', 'turnStart', 'execute', 'prompt', 'socketPath']) {
    assert.equal(Object.hasOwn(call, forbidden), false, forbidden + ' must not cross the prewarm boundary');
  }

  assert.equal(f.service.repository.listEntities({ ...scope, type: 'Run' }).length, before.runs);
  assert.equal(f.service.repository.listEntities({ ...scope, type: 'NativeSessionLink' }).length, before.links);
  assert.equal(f.service.transcripts.read({ ...scope, threadId: thread.id }).messages.length, before.messages);
  assert.equal(f.state.changed, before.changed, 'warmThread must not broadcast a workspace change');
  assert.equal(f.service.active.size, 0);
});

test('visible:false only updates an existing warm session and never creates one', async t => {
  const f = await fixture(t);
  const thread = f.createThread('thread-hidden');
  const result = await f.service.warmThread({ ...scope, threadId: thread.id, visible: false });
  assert.equal(result.status, 'skipped');
  assert.equal(result.reason, 'not-visible');
  assert.equal(f.state.prewarmCalls.length, 1);
  assert.equal(f.state.prewarmCalls[0].visible, false);
  assert.equal(f.state.attachCount, 0);
  assert.equal(f.service.repository.listEntities({ ...scope, type: 'Run' }).length, 0);
  assert.equal(f.service.repository.listEntities({ ...scope, type: 'NativeSessionLink' }).length, 0);
  assert.equal(f.service.transcripts.read({ ...scope, threadId: thread.id }).messages.length, 0);
});

test('non appserver Threads are skipped before any prewarm work', async t => {
  const f = await fixture(t);
  const thread = f.createThread('thread-dsh', { executionChoice: 'dsh' });
  const result = await f.service.warmThread({ ...scope, threadId: thread.id, visible: true });
  assert.deepEqual(result, { ok: true, ...scope, status: 'skipped', reason: 'not-codex-appserver' });
  assert.equal(f.state.prewarmCalls.length, 0);
  assert.equal(f.state.attachCount, 0);
  assert.equal(f.service.repository.listEntities({ ...scope, type: 'Run' }).length, 0);
});

test('a revoked scope rejects warmThread and starts no warm session', async t => {
  const f = await fixture(t);
  const thread = f.createThread('thread-stale');
  f.state.revoked = true;
  await assert.rejects(f.service.warmThread({ ...scope, threadId: thread.id, visible: true }), code('UW_SCOPE_REVOKED'));
  assert.equal(f.state.prewarmCalls.length, 0);
  assert.equal(f.state.attachCount, 0);
});

test('prewarm failures stay silent and safe at the service boundary', async t => {
  const f = await fixture(t);
  const thread = f.createThread('thread-capacity');
  const binding = structuredClone(thread.executionBinding);
  f.state.failWarm = 'CODEX_WARM_CAPACITY';
  const result = await f.service.warmThread({ ...scope, threadId: thread.id, visible: true });
  assert.deepEqual(result, { ok: true, ...scope, status: 'skipped', reason: 'CODEX_WARM_CAPACITY' });
  assert.deepEqual(f.service.thread('personal', thread.id).executionBinding, binding,
    'a warm failure must not rewrite the Thread binding or fall back to CLI');
  assert.equal(f.service.describeExecution({ spaceId: 'personal', bot: f.service.resolveThreadBot('personal', thread), thread }).transport,
    'appserver', 'the project Thread remains an App Server Thread after warm failure');
  assert.equal(f.state.executeCalls, 0);
  assert.equal(f.service.repository.listEntities({ ...scope, type: 'Run' }).length, 0);
  assert.equal(f.service.repository.listEntities({ ...scope, type: 'NativeSessionLink' }).length, 0);
});

test('App Server send failure is terminal and never silently falls back to another executor', async t => {
  const attempts = [];
  const f = await fixture(t, { execute: async input => {
    attempts.push({ descriptor: structuredClone(input.descriptor), binding: structuredClone(input.thread.executionBinding),
      bot: structuredClone(input.bot) });
    input.beforeExecute();
    throw Object.assign(new Error('App Server unavailable'), { code: 'CODEX_APP_SERVER_UNAVAILABLE', outcomeUnknown: false });
  } });
  const thread = f.createThread('thread-appserver-failure');
  const binding = structuredClone(thread.executionBinding);
  const sent = f.command('sendThread', 'appserver-failure', { threadId: thread.id, text: 'must stay on App Server' });
  await f.service.active.get(sent.runId).promise;
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(attempts.length, 1, 'a failed App Server send must not be re-dispatched');
  assert.equal(attempts[0].descriptor.adapterId, 'codex');
  assert.equal(attempts[0].descriptor.transport, 'appserver');
  assert.equal(attempts[0].binding.choiceId, 'codex-appserver');
  assert.equal(attempts[0].binding.executorId, 'agent:codex');
  assert.equal(attempts[0].binding.transport, 'appserver');
  assert.equal(attempts[0].bot.agent?.id || undefined, undefined,
    'the Thread executor must not be replaced by a persisted Bot CLI binding');

  const run = f.service.read('personal', 'Run', sent.runId);
  assert.equal(run.status, 'failed');
  assert.equal(run.outcomeUnknown, false);
  assert.equal(run.error.code, 'CODEX_APP_SERVER_UNAVAILABLE');
  assert.deepEqual(f.service.thread('personal', thread.id).executionBinding, binding);
  assert.equal(f.service.repository.listEntities({ ...scope, type: 'Run', includeArchived: true }).length, 1);
  assert.equal(f.service.repository.listEntities({ ...scope, type: 'NativeSessionLink' }).length, 0);
});

test('warmThread rejects malformed IPC-shaped input before touching the store', async t => {
  const f = await fixture(t);
  const thread = f.createThread('thread-input');
  await assert.rejects(f.service.warmThread({ ...scope, threadId: thread.id, visible: 'yes' }), code('UW_INVALID_INPUT'));
  await assert.rejects(f.service.warmThread({ ...scope, threadId: thread.id, scopeRevision: -1, visible: true }), code('UW_INVALID_INPUT'));
  assert.equal(f.state.prewarmCalls.length, 0);
});

test('unknown outcome blocks a new send before Run, transcript or turn creation', async t => {
  const f = await fixture(t, { execute: async input => {
    input.beforeExecute(); input.onDispatch();
    throw Object.assign(new Error('fixture channel lost after dispatch'), { code: 'FIXTURE_CHANNEL_LOST', outcomeUnknown: true });
  } });
  const thread = f.createThread('thread-unknown-gate');
  const first = f.command('sendThread', 'unknown-first', { threadId: thread.id, text: 'one external attempt' });
  await f.service.active.get(first.runId).promise;
  await new Promise(resolve => setImmediate(resolve));
  const run = f.service.read('personal', 'Run', first.runId);
  assert.equal(run.status, 'needs_review');
  assert.equal(run.outcomeUnknown, true);
  const before = {
    runs: f.service.repository.listEntities({ ...scope, type: 'Run', includeArchived: true }).length,
    messages: f.service.transcripts.read({ ...scope, threadId: thread.id }).messages.length,
    executeCalls: f.state.executeCalls
  };

  assert.throws(() => f.command('sendThread', 'unknown-second', { threadId: thread.id, text: 'must not send' }), code('UW_OUTCOME_UNKNOWN'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.service.repository.listEntities({ ...scope, type: 'Run', includeArchived: true }).length, before.runs);
  assert.equal(f.service.transcripts.read({ ...scope, threadId: thread.id }).messages.length, before.messages);
  assert.equal(f.state.executeCalls, before.executeCalls, 'the gate must run before execute/turn/start');
});

test('resolveUnknownRun is owner-only, thread-bound, idempotent by operation, and allows the next send', async t => {
  let failNext = true;
  const f = await fixture(t, { execute: async input => {
    input.beforeExecute();
    if (failNext) {
      failNext = false;
      input.onDispatch();
      throw Object.assign(new Error('fixture result lost'), { code: 'FIXTURE_CHANNEL_LOST', outcomeUnknown: true });
    }
    const evidence = { transport: 'appserver', sessionId: 'native-after-resolve', sessionMode: 'resumed',
      environmentIdentity: 'e'.repeat(64),
      adapterState: { capabilities: { loadSession: true } } };
    await input.onSession(evidence); input.onDispatch();
    return { ...evidence, text: 'reply after explicit unknown resolution' };
  } });
  const thread = f.createThread('thread-resolve-unknown');
  const other = f.createThread('thread-resolve-other');
  const first = f.command('sendThread', 'unknown-before-resolve', { threadId: thread.id, text: 'uncertain request' });
  await f.service.active.get(first.runId).promise;
  await new Promise(resolve => setImmediate(resolve));
  const unknown = f.service.read('personal', 'Run', first.runId);
  assert.equal(unknown.status, 'needs_review');
  assert.equal(unknown.outcomeUnknown, true);

  assert.throws(() => f.command('resolveUnknownRun', 'wrong-run', { runId: 'run_missing', threadId: thread.id }), code('NOT_FOUND'));
  assert.throws(() => f.command('resolveUnknownRun', 'cross-thread', { runId: unknown.id, threadId: other.id }), code('UW_RUN_THREAD_MISMATCH'));
  assert.throws(() => f.command('resolveUnknownRun', 'spoof-owner', { runId: unknown.id, threadId: thread.id,
    actorRef: { sourceType: 'remote', storeId: 'other', nativeId: 'not-owner' } }), code('UW_INVALID_INPUT'));

  const resolved = f.command('resolveUnknownRun', 'resolve-unknown', { runId: unknown.id, threadId: thread.id });
  assert.equal(resolved.entity.id, unknown.id);
  assert.equal(resolved.entity.threadId, thread.id);
  assert.equal(resolved.entity.status, 'failed');
  assert.equal(resolved.entity.outcomeUnknown, false);
  assert.equal(resolved.entity.resolution, 'user-confirmed-unknown');
  assert.ok(resolved.entity.endedAt);
  const same = f.command('resolveUnknownRun', 'resolve-unknown', { runId: unknown.id, threadId: thread.id });
  assert.equal(same.duplicate, true);
  assert.equal(same.entity.revision, resolved.entity.revision);
  assert.throws(() => f.command('resolveUnknownRun', 'resolve-again', { runId: unknown.id, threadId: thread.id }), code('UW_RUN_NOT_UNKNOWN'));

  const operation = f.service.repository.getOperation({ spaceId: 'personal', operationId: unknown.operationId });
  assert.equal(operation.status, 'failed');
  assert.equal(operation.steps.find(step => step.stepId === 'unknown-resolved-v1')?.status, 'failed');
  assert.equal(f.service.repository.listActivities({ spaceId: 'personal', ref: { type: 'Run', id: unknown.id } })
    .filter(event => event.action === 'run_outcome_unknown_resolved').length, 1);
  assert.equal(f.service.repository.listEntities({ ...scope, type: 'NativeSessionLink' }).length, 0);

  const second = f.command('sendThread', 'send-after-resolve', { threadId: thread.id, text: 'continue after confirmation' });
  await f.service.active.get(second.runId).promise;
  await new Promise(resolve => setImmediate(resolve));
  const next = f.service.read('personal', 'Run', second.runId);
  assert.equal(next.status, 'done', JSON.stringify(next.error));
  assert.equal(f.state.executeCalls, 2);
  assert.equal(f.service.transcripts.read({ ...scope, threadId: thread.id }).messages.length, 3);
});

function rendererWarmFixture(options = {}) {
  const source = fs.readFileSync(path.join(__dirname, '../renderer/openbot-unified-workspace.js'), 'utf8');
  const start = source.indexOf('    function warmableThread('), end = source.indexOf('    function loadDetail(', start);
  assert(start >= 0 && end > start);
  const calls = [], pageCache = new Map();
  const scope = { value: options.scope === undefined ? { spaceId: 'personal', scopeRevision: 1 } : options.scope };
  const sandbox = {
    Map, Promise, Date, String, Object, Array, Error,
    pageCache, warmThreadCache: new Map(), WARM_THREAD_DEDUPE_MS: options.dedupeMs || 30000,
    bridge: { unifiedWorkspaceWarmThread: options.warm || (async input => { calls.push(input); return { ok: true, status: 'attached' }; }) },
    getCurrentScope: () => scope.value,
    sameScope: (a, b) => !!a && !!b && a.spaceId === b.spaceId && a.scopeRevision === b.scopeRevision
  };
  vm.createContext(sandbox);
  vm.runInContext(source.slice(start, end), sandbox);
  return { sandbox, calls, pageCache, scope, flush: () => new Promise(resolve => setTimeout(resolve, 5)) };
}
const warmThread = id => ({ type: 'Thread', id, messageSourceRef: { sourceType: 'unified-thread' },
  executionBinding: { executorId: 'agent:codex', transport: 'appserver' } });

test('renderer warms once on open, silently dedupes, and keeps A/B/A visibility ordered', async () => {
  const f = rendererWarmFixture();
  f.sandbox.warmThreadFor('thread-a', true, warmThread('thread-a'));
  f.sandbox.warmThreadFor('thread-a', true, warmThread('thread-a'));
  await f.flush();
  assert.deepEqual(f.calls.map(item => [item.threadId, item.visible]), [['thread-a', true]]);

  f.sandbox.warmThreadFor('thread-a', true, warmThread('thread-a'));
  await f.flush();
  assert.equal(f.calls.length, 1, 'short completed-result window suppresses duplicate open events');

  f.sandbox.warmThreadFor('thread-a', false);
  await f.flush();
  f.sandbox.warmThreadFor('thread-b', true, warmThread('thread-b'));
  await f.flush();
  f.sandbox.warmThreadFor('thread-a', true, warmThread('thread-a'));
  await f.flush();
  assert.deepEqual(f.calls.map(item => [item.threadId, item.visible]), [
    ['thread-a', true], ['thread-a', false], ['thread-b', true], ['thread-a', true]
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(f.calls.at(-1))), { spaceId: 'personal', scopeRevision: 1, threadId: 'thread-a', visible: true });
});

test('renderer visibility downgrade needs no cached detail while upgrade requires a codex appserver Thread', async () => {
  const f = rendererWarmFixture();
  f.sandbox.warmThreadFor('thread-missing', false);
  await f.flush();
  assert.deepEqual(f.calls.map(item => [item.threadId, item.visible]), [['thread-missing', false]]);
  f.sandbox.warmThreadFor('thread-missing', true);
  f.sandbox.warmThreadFor('thread-api', true, { type: 'Thread', id: 'thread-api', messageSourceRef: { sourceType: 'unified-thread' },
    executionBinding: { executorId: 'dsh', transport: null } });
  await f.flush();
  assert.equal(f.calls.length, 1, 'no entity or non-codex Thread must not trigger an upgrade IPC');
});

test('renderer warm failures and invalid scopes stay completely silent', async () => {
  const failing = rendererWarmFixture({ warm: async () => { throw Object.assign(new Error('capacity'), { code: 'CODEX_WARM_CAPACITY' }); } });
  failing.sandbox.warmThreadFor('thread-fail', true, warmThread('thread-fail'));
  await failing.flush();
  assert.equal(failing.calls.length, 0);
  const missingScope = rendererWarmFixture({ scope: null });
  missingScope.sandbox.warmThreadFor('thread-scope', false);
  await missingScope.flush();
  assert.equal(missingScope.calls.length, 0);
});

test('real service to HomeRuntime to pool attaches a fake app-server with zero turn/start and zero business writes', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(process.env.OPENBOT_CODEX_TEST_ROOT || os.tmpdir(), 'warm-service-live-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home'), cwd = path.join(root, 'work'), bin = path.join(root, 'codex');
  fs.mkdirSync(home); fs.mkdirSync(cwd);
  fs.writeFileSync(bin, '#!' + process.execPath + '\n' +
    'require("node:fs").appendFileSync(process.env.START_LOG, JSON.stringify({pid:process.pid})+"\\n");\n' +
    'require(' + JSON.stringify(path.join(__dirname, 'fixtures/codex-app-server.cjs')) + ');\n', { mode: 0o700 });
  const homeStat = fs.statSync(home);
  const codexHome = { id: 'aaaaaaaaaaaa', path: home, identity: `${homeStat.dev}:${homeStat.ino}`, credentialStore: 'file' };
  const env = { PATH: '/usr/bin:/bin', FAKE_MODE: 'normal', FAKE_LOG: path.join(root, 'requests.jsonl'), START_LOG: path.join(root, 'starts.jsonl') };
  const read = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  const directHost = { async probe() { return { backend: 'direct', reason: 'daemon-unavailable', daemon: null, probeError: null }; },
    async ensureDaemon() { return null; } };
  const pool = new CodexThreadSessionPool({ emptyTtlMs: 5000, idleTtlMs: 10000, reapIntervalMs: 60000, closeTimeoutMs: 2000 });
  const runtime = new CodexHomeRuntime({ dir: path.join(root, 'home-runtime'), sessionPool: pool,
    resolveHome: async () => ({ ...codexHome }) });
  const snapshot = { bots: [{ id: 'legacy', name: 'Existing BOT', persona: 'old' }], spaces: [], instances: [], legacyTasks: [] };
  const service = new UnifiedWorkspaceService({
    dir: path.join(root, 'workspace'),
    getSnapshot: () => structuredClone(snapshot),
    getBot: ({ botId }) => snapshot.bots.find(bot => bot.id === botId),
    getLegacyMessages: () => [],
    bindThreadExecution: () => ({ ...codexBinding(), codexHomeId: codexHome.id, codexHomeIdentity: codexHome.identity }),
    resolveThreadExecution: ({ binding }) => ({ name: binding.label, persona: 'Project assistant', memory: { profile: '', journal: [] }, skills: [], files: [] }),
    describeExecution: ({ thread }) => ({ adapterId: 'codex', hostId: 'local', transport: 'appserver',
      configIdentity: sha(thread.executionBinding), requestedModel: thread.executionBinding.model, resolvedModel: thread.executionBinding.model }),
    prewarm: request => runtime.prewarmThread({ botId: request.bot.id, bin, cwd: request.cwd, codexHome,
      appServerHost: directHost,
      codexHomeIdentity: request.thread.executionBinding.codexHomeIdentity, previousLink: request.previousLink,
      continuation: request.thread.nativeContinuation || null,
      warmIdentity: { spaceId: request.spaceId, threadId: request.threadId, botRefId: request.thread.botRef.id,
        sessionIdentitySha256: request.sessionIdentity.identitySha256 },
      visible: request.visible, env, model: request.thread.executionBinding.model }),
    execute: async options => runtime.runThread({ botId: options.bot.id, bin, cwd: options.cwd, codexHome,
      appServerHost: directHost,
      codexHomeIdentity: options.thread.executionBinding.codexHomeIdentity,
      previousLink: options.previousNativeLink || null, continuation: options.thread.nativeContinuation || null,
      warmIdentity: { spaceId: options.spaceId, threadId: options.thread.id, botRefId: options.thread.botRef.id,
        sessionIdentitySha256: options.sessionIdentity.identitySha256 },
      visible: true, prompt: 'warm reuse request', env, model: options.thread.executionBinding.model,
      signal: options.signal, beforeExecute: options.beforeExecute, onSession: options.onSession, onDispatch: options.onDispatch }),
    fileOptions: { watch: false, rescanIntervalMs: 60000 }
  });
  await service.files.ready();
  t.after(async () => {
    if (!service.closed) await service.close();
    await runtime.closeAll().catch(() => {});
    await pool.closeAll('test-cleanup').catch(() => {});
  });
  const project = service.command({ ...scope, operationId: 'project', action: 'createProject', name: 'Live warm' }).entity;
  service.bindRoot({ ...scope, projectId: project.id, operationId: 'root' }, cwd);
  const thread = service.command({ ...scope, operationId: 'thread', action: 'createThread', primaryProjectId: project.id, title: 'Live thread' }).entity;

  const result = await service.warmThread({ ...scope, threadId: thread.id, visible: true });
  assert.equal(result.status, 'attached', JSON.stringify(result));
  const requests = read(env.FAKE_LOG), starts = read(env.START_LOG);
  assert.equal(starts.length, 1, 'exactly one fake app-server process');
  assert.equal(requests.filter(item => item.method === 'thread/start').length, 1);
  assert.equal(requests.filter(item => item.method === 'turn/start').length, 0, 'prewarm must never dispatch a turn');
  assert.equal(pool.snapshot().sessions.length, 1);
  assert.equal(pool.snapshot().sessions[0].state, 'idle');
  assert.equal(service.repository.listEntities({ ...scope, type: 'Run' }).length, 0);
  assert.equal(service.repository.listEntities({ ...scope, type: 'NativeSessionLink' }).length, 0);
  assert.equal(service.transcripts.read({ ...scope, threadId: thread.id }).messages.length, 0);

  const started = service.command({ ...scope, operationId: 'send-after-warm', action: 'sendThread', threadId: thread.id, text: 'hello after warm' });
  await service.active.get(started.runId).promise;
  const run = service.read('personal', 'Run', started.runId);
  assert.equal(run.status, 'done', JSON.stringify(run.error));
  assert.equal(read(env.START_LOG).length, 1, 'the first send must reuse the warm app-server process');
  assert.equal(read(env.FAKE_LOG).filter(item => item.method === 'thread/start').length, 1);
  assert.equal(read(env.FAKE_LOG).filter(item => item.method === 'turn/start').length, 1);
  assert.equal(service.repository.listEntities({ ...scope, type: 'NativeSessionLink' }).length, 1);
  assert.equal(pool.snapshot().sessions[0].bound, true);
});
