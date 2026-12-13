'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
const preload = fs.readFileSync(path.join(root, 'preload.js'), 'utf8');
const renderer = fs.readFileSync(path.join(root, 'renderer/openbot-unified-workspace.js'), 'utf8');
const workspaceService = fs.readFileSync(path.join(root, 'src/unified-workspace-service.js'), 'utf8');
const plain = value => JSON.parse(JSON.stringify(value));
function block(start, end) {
  const first = source.indexOf(start), last = source.indexOf(end, first);
  assert(first >= 0 && last > first, 'real main source block exists: ' + start);
  return source.slice(first, last);
}

function loadWarmFunctions(context = {}) {
  const sandbox = { Object, Array, Number, String, Promise, require: () => ({}), ...context };
  vm.createContext(sandbox);
  vm.runInContext(block('function warmThreadInput(', 'async function getUnifiedWorkspaceService('), sandbox);
  return sandbox;
}

test('warm-thread IPC accepts only the four contract fields with bounded types', () => {
  const context = loadWarmFunctions();
  const input = { spaceId: 'personal', scopeRevision: 3, threadId: 'thread_1', visible: true };
  assert.deepEqual(plain(context.warmThreadInput(input)), input);
  assert.notEqual(context.warmThreadInput(input), input);
  const invalid = (value, code = 'UW_INVALID_INPUT') => assert.throws(() => context.warmThreadInput(value), error => error.code === code);
  invalid(null);
  invalid([]);
  invalid({ ...input, extra: true });
  invalid({ ...input, spaceId: '' });
  invalid({ ...input, spaceId: 'x'.repeat(201) });
  invalid({ ...input, scopeRevision: -1 });
  invalid({ ...input, scopeRevision: 1.5 });
  invalid({ ...input, threadId: '' });
  invalid({ ...input, threadId: 'x'.repeat(201) });
  invalid({ ...input, threadId: 'bad\nthread' });
  invalid({ ...input, visible: 'true' });
  invalid({ ...input, visible: undefined });
});

test('uninitialized warm-thread IPC is a silent no-op and service failures stay bounded', async () => {
  const calls = [];
  const context = loadWarmFunctions({
    unifiedWorkspaceServicePromise: null,
    getUnifiedWorkspaceService: async () => ({ warmThread: async request => { calls.push(request); return { ok: true, ...request, status: 'attached' }; } }),
    assertExecutionOpen: () => {}
  });
  const input = { spaceId: 'personal', scopeRevision: 1, threadId: 'thread_1', visible: true };
  assert.deepEqual(plain(await context.warmUnifiedWorkspaceThread(input)),
    { ok: true, spaceId: 'personal', scopeRevision: 1, status: 'skipped', reason: 'service-uninitialized' });
  assert.equal(calls.length, 0);

  context.unifiedWorkspaceServicePromise = {};
  assert.deepEqual(plain(await context.warmUnifiedWorkspaceThread({ ...input, extra: 'field' })),
    { ok: false, spaceId: 'personal', scopeRevision: 1, code: 'UW_INVALID_INPUT', message: '预热请求包含未允许的字段' });
  const attached = await context.warmUnifiedWorkspaceThread(input);
  assert.equal(attached.status, 'attached');
  assert.deepEqual(plain(calls[0]), input, 'handler forwards only the validated four fields');

  context.getUnifiedWorkspaceService = async () => ({ warmThread: async () => { throw Object.assign(new Error('revoked'), { code: 'UW_SCOPE_REVOKED' }); } });
  assert.deepEqual(plain(await context.warmUnifiedWorkspaceThread(input)),
    { ok: false, spaceId: 'personal', scopeRevision: 1, code: 'UW_SCOPE_REVOKED', message: 'revoked' });
});

test('prewarm mirrors the execute branch for explicit Home and default Home', async () => {
  const preflights = [], homeWarms = [], executorWarms = [];
  let opened = 0, executableChecks = 0;
  const pool = { id: 'shared-pool' };
  let preparedResponse = null;
  const context = loadWarmFunctions({
    executorCatalog: { preflight: async (request, options) => { preflights.push({ request, options }); return preparedResponse; } },
    assertExecutionOpen: () => { opened++; },
    assertExecutorExecutable: identity => { executableChecks++; assert.equal(identity.path, '/opt/codex'); },
    codexHomesRuntime: () => ({ prewarmThread: async options => { homeWarms.push(options); return { status: 'attached', backend: 'direct' }; } }),
    codexWarmRuntime: () => ({ pool }),
    require: spec => {
      if (spec === './src/codex-workspace-executor') return { prewarmCodexWorkspaceThread: async options => { executorWarms.push(options); return { status: 'existing', backend: 'direct' }; } };
      throw new Error('unexpected require ' + spec);
    }
  });
  const request = { spaceId: 'personal', scopeRevision: 1, threadId: 'thread_1', visible: true,
    bot: { id: 'thread_exec_thread_1', agent: { model: 'fallback-model' } },
    thread: { id: 'thread_1', botRef: { type: 'BotInstanceRef', id: 'botref_1' }, nativeContinuation: { mode: 'resume', nativeThreadId: 'native-1' },
      executionBinding: { executorId: 'agent:codex', transport: 'appserver', model: 'gpt-5.1-codex', codexHomeId: 'a'.repeat(12), codexHomeIdentity: '1:2' } },
    sessionIdentity: { identitySha256: 'b'.repeat(64) }, previousLink: { nativeSessionId: 'native-0' },
    cwd: '/tmp/project' };

  preparedResponse = { executableIdentity: { path: '/opt/codex' },
    codexHome: { id: 'a'.repeat(12), path: '/tmp/home', identity: '1:2' } };
  const explicit = await context.prewarmUnifiedWorkspaceThread(request);
  assert.equal(explicit.status, 'attached');
  assert.equal(preflights[0].options.purpose, 'run');
  assert.equal(preflights[0].request.codexHomeId, 'a'.repeat(12));
  assert.equal(homeWarms.length, 1);
  assert.equal(homeWarms[0].codexHome.id, 'a'.repeat(12));
  assert.equal(homeWarms[0].codexHomeIdentity, '1:2');
  assert.equal(homeWarms[0].warmIdentity.sessionIdentitySha256, 'b'.repeat(64));
  assert.equal(homeWarms[0].warmIdentity.spaceId, 'personal');
  assert.equal(homeWarms[0].warmIdentity.threadId, 'thread_1');
  assert.equal(homeWarms[0].warmIdentity.botRefId, 'botref_1');
  assert.equal(homeWarms[0].continuation.mode, 'resume');
  assert.equal(homeWarms[0].previousLink.nativeSessionId, 'native-0');
  assert.equal(homeWarms[0].bin, '/opt/codex');
  assert.equal(homeWarms[0].cwd, '/tmp/project');
  assert.equal(homeWarms[0].visible, true);

  preparedResponse = { executableIdentity: { path: '/opt/codex' } };
  const fallback = await context.prewarmUnifiedWorkspaceThread({ ...request, visible: false });
  assert.equal(fallback.status, 'existing');
  assert.equal(executorWarms.length, 1);
  assert.equal(executorWarms[0].sessionPool, pool);
  assert.equal(executorWarms[0].visible, false);
  assert.equal(executorWarms[0].warmIdentity.threadId, 'thread_1');
  assert.equal(opened, 4, 'each prewarm rechecks execution admission before and after preflight');
  assert.equal(executableChecks, 2);

  const skipped = await context.prewarmUnifiedWorkspaceThread({ ...request,
    thread: { ...request.thread, executionBinding: { ...request.thread.executionBinding, transport: 'cli' } } });
  assert.deepEqual(plain(skipped), { status: 'skipped', reason: 'not-codex-appserver' });
  assert.equal(preflights.length, 2, 'non appserver never reaches preflight');
});

test('default Home prewarm is unavailable without the shared pool', async () => {
  let preflights = 0, executorWarms = 0;
  const context = loadWarmFunctions({
    executorCatalog: { preflight: async () => { preflights++; return { executableIdentity: { path: '/opt/codex' } }; } },
    assertExecutionOpen: () => {}, assertExecutorExecutable: () => {},
    codexHomesRuntime: () => ({ prewarmThread: async () => assert.fail('explicit Home only') }),
    codexWarmRuntime: () => null
  });
  const result = await context.prewarmUnifiedWorkspaceThread({
    spaceId: 'personal', threadId: 'thread_1', visible: true, cwd: '/tmp/project',
    bot: { id: 'bot' }, thread: { id: 'thread_1', botRef: { id: 'botref' },
      executionBinding: { executorId: 'agent:codex', transport: 'appserver', model: 'm' } },
    sessionIdentity: { identitySha256: 'b'.repeat(64) }
  });
  assert.equal(preflights, 1);
  assert.equal(executorWarms, 0);
  assert.deepEqual(plain(result), { status: 'skipped', reason: 'warm-unavailable' });
});

test('Home runtime receives the shared pool, stop/reset invalidate it, and quit closes the warm runtime', async () => {
  const invalidations = [];
  let captures = null, closed = 0;
  const pool = {
    invalidateHome: (id, reason) => invalidations.push(['home', id, reason]),
    invalidateBot: (id, reason) => invalidations.push(['bot', id, reason])
  };
  class FakeRuntime {
    constructor(options) { captures = options; }
    async stopHome(id) { captures.sessionPool.invalidateHome(id, 'home-stop'); }
    async resetBot(botId) { captures.sessionPool.invalidateBot(botId, 'bot-reset'); }
  }
  let opened = 0;
  const sandbox = {
    path, Object, Promise, Date,
    app: { getPath: () => '/tmp/openbot-user-data' },
    codexHomeRuntime: undefined,
    multiCodexHomes: () => ({ resolveHome: id => ({ id }), prepareRuntime: async id => ({ id }) }),
    assertExecutionOpen: () => { opened++; },
    require: spec => {
      if (spec === './src/codex-home-runtime') return { CodexHomeRuntime: FakeRuntime };
      if (spec === './src/codex-workspace-executor') return { codexWarmRuntime: () => ({ pool, close: async () => { closed++; } }) };
      throw new Error('unexpected require ' + spec);
    }
  };
  vm.createContext(sandbox);
  vm.runInContext(block('function codexWarmRuntime(', 'function multiCodexBotBusy('), sandbox);
  const runtime = sandbox.codexHomesRuntime();
  assert(runtime instanceof FakeRuntime);
  assert.equal(captures.sessionPool, pool, 'CodexHomeRuntime receives the same pool used by warm');
  assert.equal(captures.dir, path.join('/tmp/openbot-user-data', 'codex-home-sessions'));
  assert.equal(captures.assertOpen, sandbox.assertExecutionOpen);
  await runtime.stopHome('home-a');
  await runtime.resetBot('bot-a');
  assert.deepEqual(invalidations, [['home', 'home-a', 'home-stop'], ['bot', 'bot-a', 'bot-reset']]);
  await sandbox.closeCodexWarmRuntime();
  assert.equal(closed, 1);
});

test('real main/preload/renderer contain the narrow wiring and silent fire-and-forget triggers', () => {
  assert.match(source, /handle\('unified-workspace:warm-thread', \(_event, input\) => warmUnifiedWorkspaceThread\(input\)\)/);
  assert.match(source, /prewarm: typeof prewarmUnifiedWorkspaceThread === 'function' \? prewarmUnifiedWorkspaceThread : null/);
  assert.match(source, /closeCodexWarmRuntime\(\)/);
  assert.match(source, /\.\.\.\(warmRuntime\?\.pool \? \{ sessionPool: warmRuntime\.pool \} : \{\}\)/);
  assert.match(source, /Object\.assign\(threadOptions, \{ sessionPool: warmRuntime\.pool, visible: true,/);
  assert.match(source, /warmIdentity: \{ spaceId: options\.spaceId, threadId: options\.thread\.id, botRefId: options\.thread\.botRef\?\.id,/);
  assert.match(workspaceService, /sessionKey: runtime\.identity\.sessionKey, sessionIdentity: clone\(runtime\.dispatchIdentity\), descriptor/);
  assert.match(source, /if \(thread\.nativeContinuation\?\.vaultAgentConnectionId\) return \{ status: 'skipped', reason: 'vault-agent-explicit-send' \}/);
  assert.match(preload, /unifiedWorkspaceWarmThread: input => ipcRenderer\.invoke\('unified-workspace:warm-thread', input\)/);
  assert.match(renderer, /if \(page\.ref\.type === 'Thread'\) warmThreadFor\(page\.ref\.id, true, result\.entity\);/);
  assert.match(renderer, /warmThreadFor\(oldThreadId, false\);/);
  assert.match(renderer, /if \(composerState\.threadId\) warmThreadFor\(composerState\.threadId, true\);/);
  assert.match(renderer, /\.catch\(function \(\) \{ return null; \}\)/, 'renderer warm failures are swallowed');
  assert.doesNotMatch(renderer, /已准备|预热中|warm(?:ed|ing)?[^\n]*toast/i, 'warm-up state must not become user-facing copy');
});
