'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CodexHomeRuntime } = require('../src/codex-home-runtime');
const { runCodexWorkspaceTurn, codexHomeEnvironment } = require('../src/codex-workspace-executor');
const { createCodexToolAuthorizationScope, createNativeSettingsTools } = require('../src/native-settings-tools');
const { recoverNativeContextOverflow } = require('../src/context-recovery');
const tick = () => new Promise(resolve => setImmediate(resolve));
function fixture(t, runTurn, extra = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(process.env.OPENBOT_CODEX_TEST_ROOT || os.tmpdir(), 'runtime-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const homes = ['aaaaaaaaaaaa', 'bbbbbbbbbbbb'].map(id => {
    const home = path.join(dir, id); fs.mkdirSync(home);
    const stat = fs.statSync(home); return { id, path: home, identity: `${stat.dev}:${stat.ino}`, credentialStore: 'file' };
  });
  const bin = path.join(dir, 'codex');
  fs.writeFileSync(bin, '#!' + process.execPath + '\n' +
    'require("node:fs").appendFileSync(process.env.START_LOG, JSON.stringify({pid:process.pid,args:process.argv.slice(2),home:process.env.CODEX_HOME,sqlite:process.env.CODEX_SQLITE_HOME,api:process.env.OPENAI_API_KEY,base:process.env.OPENAI_BASE_URL})+"\\n");\n' +
    'require(' + JSON.stringify(path.join(__dirname, 'fixtures/codex-app-server.cjs')) + ');\n', { mode: 0o700 });
  const config = { dir: path.join(dir, 'index'), resolveHome: async id => homes.find(h => h.id === id), ...(runTurn ? { runTurn } : {}), ...extra };
  const runtime = new CodexHomeRuntime(config); t.after(() => runtime.closeAll());
  const opts = (n = 0, extra = {}) => ({ botId: 'bot-' + n, homeId: homes[n].id, bin, cwd: dir, sessionKey: 'chat-' + n,
    prompt: 'PRIVATE PROMPT', beforeExecute: () => true, env: { ...process.env, START_LOG: path.join(dir, 'starts.jsonl'), FAKE_LOG: path.join(dir, 'requests.jsonl'),
      OPENAI_API_KEY: 'AMBIENT PRIVATE', OPENAI_BASE_URL: 'https://ambient.invalid', CODEX_HOME: '/missing-ambient' }, ...extra });
  return { dir, homes, bin, runtime, config, opts, requests: () => fs.existsSync(path.join(dir, 'requests.jsonl')) ? fs.readFileSync(path.join(dir, 'requests.jsonl'), 'utf8').trim().split('\n').map(JSON.parse) : [] };
}
function warmPoolSpy() {
  const calls = { warm: [], invalidateHome: [], invalidateBot: [], closeAll: [] };
  return {
    calls,
    async warm(input) { calls.warm.push(input); return { status: 'attached', backend: 'direct', threadId: 'warm-native-thread' }; },
    async invalidateHome(id, reason) { calls.invalidateHome.push([id, reason]); },
    async invalidateBot(id, reason) { calls.invalidateBot.push([id, reason]); },
    async closeAll(reason) { calls.closeAll.push(reason); }
  };
}
function warmIdentity(n = 0) {
  return { spaceId: 'personal', threadId: 'warm-thread-' + n, botRefId: 'bot-' + n,
    sessionIdentitySha256: String(n).padStart(64, '0') };
}
function prewarmOptions(x, homeIndex = 0, extra = {}) {
  return { botId: 'bot-' + homeIndex, homeId: x.homes[homeIndex].id, bin: x.bin, cwd: x.dir,
    codexHome: x.homes[homeIndex], codexHomeIdentity: x.homes[homeIndex].identity,
    warmIdentity: warmIdentity(homeIndex), visible: true, beforeExecute: () => true,
    env: { ...process.env, FAKE_LOG: path.join(x.dir, 'requests.jsonl'), START_LOG: path.join(x.dir, 'starts.jsonl') }, ...extra };
}
function fakeTurn(gate) {
  return async options => {
    const receipt = { sessionId: options.previousLink?.nativeSessionId || 'native-' + options.codexHome.id,
      environmentIdentity: options.codexHome.id.padEnd(64, '0'), nativeTurnStatus: 'completed', text: 'PRIVATE OUTPUT' };
    await options.onSession(receipt); await options.onDispatch();
    if (gate) await gate(options);
    return receipt;
  };
}

test('Codex model tuning preserves the durable idle link and the live settings authority fences real changes', async t => {
  const x = fixture(t);
  const transport = 'appserver', primaryBotId = 'bot-0';
  const before = { id: 'bot-0', agent: { id: 'codex', transport, codexHomeId: x.homes[0].id, model: 'model-one' },
    executorBinding: { schema: 1, executorId: 'agent:codex', transport, codexHomeId: x.homes[0].id,
      codexHomeIdentity: x.homes[0].identity, model: 'model-one', revision: 1, generation: 0 },
    workspaceBinding: { workspaceId: 'same-workspace', agentInstanceId: 'same-instance' },
    executionLocation: 'local', settingsRevision: 2, permissionRevision: 3 };
  const after = { ...before, agent: { ...before.agent, model: 'model-two' },
    executorBinding: { ...before.executorBinding, model: 'model-two', revision: 2 }, settingsRevision: 3 };
  const make = async (bot, { appTools = false, scope = createCodexToolAuthorizationScope(bot, { transport, primaryBotId }) } = {}) => {
    const bridge = await createNativeSettingsTools({ botId: bot.id, guard: () => {}, getDeps: () => ({}), nodePath: process.execPath,
      sessionScope: scope, ...(appTools ? { appConnections: { listForBot: async () => {}, call: async () => {} } } : {}) });
    t.after(() => bridge.close());
    return { bridge, options: { mcpServers: bridge.mcpServers, nativeSettingsSessionIdentity: bridge.sessionIdentity, model: bot.agent.model } };
  };
  const firstBridge = await make(before);
  const first = await x.runtime.run(x.opts(0, firstBridge.options));
  await firstBridge.bridge.close();
  await x.runtime.resetBot(before.id, { preserveReceipts: true });
  assert.equal(x.runtime.status().sessions, 1);
  const secondBridge = await make(after);
  assert.notDeepEqual(secondBridge.options.mcpServers, firstBridge.options.mcpServers);
  const second = await x.runtime.run(x.opts(0, secondBridge.options));
  assert.equal(second.resumed, true);
  assert.equal(second.sessionId, first.sessionId);
  assert.equal(second.environmentIdentity, first.environmentIdentity);
  const issued = x.requests();
  assert.equal(issued.filter(row => row.method === 'thread/start').length, 1);
  assert.deepEqual(issued.filter(row => row.method === 'thread/resume').map(row => [row.params.threadId, row.params.model]),
    [[first.sessionId, 'model-two']]);
  const denied = { code: 'CODEX_SESSION_ENVIRONMENT_CHANGED' };
  for (const changed of [
    await make({ ...after, permissionRevision: 4 }),
    await make({ ...after, workspaceBinding: { ...after.workspaceBinding, agentInstanceId: 'another-instance' } }),
    await make(after, { appTools: true }),
    await make(after, { scope: createCodexToolAuthorizationScope(after, { transport, primaryBotId: 'another-primary' }) }),
  ]) {
    await assert.rejects(x.runtime.run(x.opts(0, changed.options)), denied);
  }
  await assert.rejects(x.runtime.run(x.opts(0, { ...secondBridge.options, homeId: x.homes[1].id })), denied);
  const newCwd = path.join(x.dir, 'different-workspace'); fs.mkdirSync(newCwd);
  await assert.rejects(x.runtime.run(x.opts(0, { ...secondBridge.options, cwd: newCwd })), denied);
  fs.appendFileSync(x.bin, '\n// changed executable provenance\n');
  await assert.rejects(x.runtime.run(x.opts(0, secondBridge.options)), denied);
  assert.deepEqual(x.requests(), issued, 'no protocol request after permission, tool scope, workspace, Home, cwd or executable changes');
  assert.equal(x.runtime.status().sessions, 1);
  assert.equal(x.runtime.status().unknown, 0);
});

test('legacy Codex MCP hashes fail closed without a new native Thread or discarded idle link', async t => {
  const x = fixture(t), transport = 'appserver', primaryBotId = 'bot-0';
  const bot = { id: primaryBotId, agent: { id: 'codex', transport, model: 'original' }, settingsRevision: 3, permissionRevision: 5 };
  const make = async sessionScope => {
    const bridge = await createNativeSettingsTools({ botId: bot.id, guard: () => {}, getDeps: () => ({}), nodePath: process.execPath, sessionScope });
    t.after(() => bridge.close());
    return { mcpServers: bridge.mcpServers, nativeSettingsSessionIdentity: bridge.sessionIdentity, model: bot.agent.model };
  };
  await x.runtime.run(x.opts(0, await make({ agent: bot.agent, workspaceBinding: bot.workspaceBinding,
    settingsRevision: bot.settingsRevision, permissionRevision: bot.permissionRevision, primaryBotId })));
  const original = x.requests();
  await assert.rejects(x.runtime.run(x.opts(0, await make(createCodexToolAuthorizationScope(bot, { transport, primaryBotId })))),
    { code: 'CODEX_SESSION_ENVIRONMENT_CHANGED' });
  assert.deepEqual(x.requests(), original);
  assert.equal(x.runtime.status().sessions, 1);
  assert.equal(x.runtime.status().unknown, 0);
});

test('tuning drains the native pool but leaves a separately unknown native receipt blocked', async t => {
  const pool = warmPoolSpy();
  const x = fixture(t, undefined, { sessionPool: pool });
  const opts = x.opts();
  await assert.rejects(x.runtime.run({ ...opts, env: { ...opts.env, FAKE_MODE: 'disconnect-after-start' } }),
    error => error?.outcomeUnknown === true);
  const nativeState = fs.readFileSync(x.runtime.file, 'utf8');
  assert.equal(x.runtime.status().unknown, 1);
  const issued = x.requests();
  assert.equal(issued.filter(row => row.method === 'turn/start').length, 1);
  // A separate executor-owner checkpoint can be idle; closing its adapters
  // for a model change is never authority to resolve this unknown outcome.
  await x.runtime.resetBot(opts.botId, { preserveReceipts: true });
  assert.equal(fs.readFileSync(x.runtime.file, 'utf8'), nativeState);
  assert.deepEqual(pool.calls.invalidateBot, [[opts.botId, 'bot-reset']]);
  await assert.rejects(x.runtime.run({ ...opts, model: 'different-model' }), { code: 'CODEX_SESSION_OUTCOME_UNKNOWN' });
  assert.deepEqual(x.requests(), issued);
});

test('two real child AppServers use explicit Homes and persisted native resume without ambient credentials', async t => {
  const x = fixture(t);
  const result = await Promise.all([x.runtime.run(x.opts(0)), x.runtime.run(x.opts(1))]);
  assert.equal(result[0].text, 'hello'); assert.equal(result[1].text, 'hello');
  const starts = fs.readFileSync(path.join(x.dir, 'starts.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(new Set(starts.map(s => s.pid)).size, 2);
  assert.deepEqual(starts.map(s => s.home).sort(), x.homes.map(h => h.path).sort());
  for (const start of starts) {
    assert.equal(start.sqlite, start.home); assert.equal(start.api, undefined); assert.equal(start.base, undefined);
    assert(start.args.includes('cli_auth_credentials_store="file"'));
  }
  const restarted = new CodexHomeRuntime(x.config); t.after(() => restarted.closeAll());
  await restarted.run(x.opts(0));
  assert.equal(x.requests().filter(r => r.method === 'thread/start').length, 2);
  assert.equal(x.requests().filter(r => r.method === 'thread/resume').length, 1);
  const saved = fs.readFileSync(x.runtime.file, 'utf8');
  assert(!saved.includes('PRIVATE')); assert(!saved.includes('prompt')); assert(!saved.includes('chat-0'));
});

test('context invalidation removes only the idle session index and the next turn starts a new thread', async t => {
  let sequence = 0;
  const x = fixture(t, async options => {
    const receipt = { sessionId: 'native-' + (++sequence), environmentIdentity: options.codexHome.id.padEnd(64, '0'),
      nativeTurnStatus: 'completed', text: 'ok' };
    await options.onSession(receipt); await options.onDispatch(); return receipt;
  });
  const first = await x.runtime.run(x.opts(0));
  await x.runtime.run(x.opts(1));
  const saved = JSON.parse(fs.readFileSync(x.runtime.file, 'utf8')).sessions;
  const key0 = Object.keys(saved).find(key => saved[key].botId === 'bot-0');
  const invalidated = await x.runtime.invalidate('chat-0', 'CONTEXT_WINDOW_EXCEEDED');
  assert.equal(invalidated.alreadyDetached, false);
  assert.equal(invalidated.previousNativeSessionId, first.sessionId);
  const after = JSON.parse(fs.readFileSync(x.runtime.file, 'utf8')).sessions;
  assert.equal(after[key0], undefined);
  assert.equal(Object.values(after).some(row => row.botId === 'bot-1'), true);
  const duplicate = await x.runtime.invalidate('chat-0', 'CONTEXT_WINDOW_EXCEEDED');
  assert.equal(duplicate.alreadyDetached, true);
  const second = await x.runtime.run(x.opts(0));
  assert.notEqual(second.sessionId, first.sessionId);
});

test('Codex Home overflow recovery reports the real prior thread and preserves other session keys', async t => {
  let sequence = 0;
  const x = fixture(t, async options => {
    const receipt = { sessionId: 'native-' + (++sequence), environmentIdentity: options.codexHome.id.padEnd(64, '0'),
      nativeTurnStatus: 'completed', text: 'ok' };
    await options.onSession(receipt); await options.onDispatch(); return receipt;
  });
  const first = await x.runtime.run(x.opts(0));
  const other = await x.runtime.run(x.opts(1));
  const error = Object.assign(new Error('resume rejected'), {
    code: 'CODEX_TURN_FAILED',
    outcomeUnknown: false,
    nativeError: { code: 'contextWindowExceeded' },
    nativeTurnStatus: 'failed',
  });
  const recovery = await recoverNativeContextOverflow(error, {
    transport: 'appserver',
    sessionKey: 'chat-0',
    runId: 'run-one',
    structured: error.nativeError,
    terminalHint: true,
    invalidateCodexHome: (key, reason) => x.runtime.invalidate(key, reason),
  });
  assert.equal(recovery.terminal, true);
  assert.equal(recovery.detached, true);
  assert.equal(recovery.previousNativeSessionId, first.sessionId);
  assert.equal(recovery.nextSessionMode, 'new-codex-thread');
  assert.equal(x.runtime.activeForHome(x.homes[0].id), 0);
  const saved = JSON.parse(fs.readFileSync(x.runtime.file, 'utf8')).sessions;
  assert.equal(Object.values(saved).some(row => row.nativeSessionId === first.sessionId), false);
  assert.equal(Object.values(saved).some(row => row.nativeSessionId === other.sessionId), true);
});

test('unknown outcomes and active turns are never auto-invalidated', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let mode = 'unknown';
  const x = fixture(t, async options => {
    if (mode === 'active') {
      await options.onSession({ sessionId: 'native-active', environmentIdentity: options.codexHome.id.padEnd(64, '0') });
      await options.onDispatch();
      await gate;
      return { sessionId: 'native-active', environmentIdentity: options.codexHome.id.padEnd(64, '0'), nativeTurnStatus: 'completed', text: 'ok' };
    }
    await options.onSession({ sessionId: 'native-unknown', environmentIdentity: options.codexHome.id.padEnd(64, '0') });
    await options.onDispatch();
    throw Object.assign(new Error('lost'), { outcomeUnknown: true });
  });
  await assert.rejects(x.runtime.run(x.opts(0)), { outcomeUnknown: true });
  await assert.rejects(x.runtime.invalidate('chat-0', 'CONTEXT_WINDOW_EXCEEDED'), { code: 'CODEX_SESSION_OUTCOME_UNKNOWN' });
  assert.equal(x.runtime.status().unknown, 1);
  await x.runtime.reset('chat-0');
  mode = 'active';
  const active = x.runtime.run(x.opts(0)); active.catch(() => {});
  while (x.runtime.active.size !== 1) await tick();
  await assert.rejects(x.runtime.invalidate('chat-0', 'CONTEXT_WINDOW_EXCEEDED'), { code: 'CODEX_SESSION_BUSY' });
  release(); await active;
  await x.runtime.invalidate('chat-0', 'CONTEXT_WINDOW_EXCEEDED');
});

test('home invalidation restores its index when persistence fails', async t => {
  const x = fixture(t, fakeTurn());
  const result = await x.runtime.run(x.opts(0));
  const key = Object.keys(x.runtime.saved)[0], row = x.runtime.saved[key];
  const save = x.runtime._save;
  x.runtime._save = () => { throw Object.assign(new Error('disk'), { code: 'CODEX_SESSION_COMMIT_UNKNOWN' }); };
  await assert.rejects(x.runtime.invalidate('chat-0', 'CONTEXT_WINDOW_EXCEEDED'), { code: 'CONTEXT_RECOVERY_PERSIST_FAILED' });
  assert.equal(x.runtime.saved[key], row);
  assert.equal(row.nativeSessionId, result.sessionId);
  x.runtime._save = save;
  await x.runtime.invalidate('chat-0', 'CONTEXT_WINDOW_EXCEEDED');
  assert.equal(x.runtime.saved[key], undefined);
});

test('different Homes and same-Home different sessions run concurrently; one cancellation owns only its lane', async t => {
  const gates = new Map();
  const x = fixture(t, fakeTurn(options => new Promise((resolve, reject) => {
    gates.set(options.sessionKey, resolve);
    options.signal.addEventListener('abort', () => reject(Object.assign(new Error('abort'), { code: 'ABORTED', outcomeUnknown: true })), { once: true });
  })));
  const ac = new AbortController();
  const a = x.runtime.run(x.opts(0, { signal: ac.signal })); a.catch(() => {});
  const b = x.runtime.run(x.opts(1)); const c = x.runtime.run(x.opts(0, { sessionKey: 'other' }));
  while (gates.size !== 3) await tick();
  assert.equal(x.runtime.activeForHome(x.homes[0].id), 2); assert.equal(x.runtime.activeForHome(x.homes[1].id), 1);
  await assert.rejects(x.runtime.run(x.opts(0)), { code: 'CODEX_SESSION_BUSY' });
  ac.abort(); await assert.rejects(a, { code: 'ABORTED' });
  gates.get('chat-1')(); gates.get('other')(); await Promise.all([b, c]);
  assert.equal(x.runtime.status().unknown, 1);
  const restarted = new CodexHomeRuntime(x.config); t.after(() => restarted.closeAll());
  await assert.rejects(restarted.run(x.opts(0)), { code: 'CODEX_SESSION_OUTCOME_UNKNOWN' });
  await restarted.reset('chat-0'); assert.equal(restarted.status().unknown, 0);
});

test('resume rejects different Home, cwd, binary metadata, MCP configuration and moved directory without a new turn', async t => {
  const x = fixture(t); await x.runtime.run(x.opts(0));
  const before = x.requests().filter(r => r.method === 'turn/start').length;
  await assert.rejects(x.runtime.run(x.opts(0, { homeId: x.homes[1].id })), { code: 'CODEX_SESSION_ENVIRONMENT_CHANGED' });
  await assert.rejects(x.runtime.run(x.opts(0, { cwd: x.homes[0].path })), { code: 'CODEX_SESSION_ENVIRONMENT_CHANGED' });
  await assert.rejects(x.runtime.run(x.opts(0, { mcpServers: [{ name: 'app_observation', command: '/usr/bin/true', args: [] }] })), { code: 'CODEX_SESSION_ENVIRONMENT_CHANGED' });
  fs.appendFileSync(x.bin, '\n// replacement\n');
  await assert.rejects(x.runtime.run(x.opts(0)), { code: 'CODEX_SESSION_ENVIRONMENT_CHANGED' });
  fs.renameSync(x.homes[0].path, x.homes[0].path + '-old'); fs.mkdirSync(x.homes[0].path);
  await assert.rejects(x.runtime.run(x.opts(0)), { code: 'CODEX_HOME_CHANGED' });
  assert.equal(x.requests().filter(r => r.method === 'turn/start').length, before);
});

test('unkeyed turns always start independently, carry no synthetic durable receipt, and resetBot drains only owned work', async t => {
  const x = fixture(t, fakeTurn());
  await Promise.all([x.runtime.run(x.opts(0, { sessionKey: undefined })), x.runtime.run(x.opts(0, { sessionKey: undefined }))]);
  assert.equal(x.runtime.status().sessions, 0); assert.equal(fs.existsSync(x.runtime.file), false);
  await x.runtime.run(x.opts(0)); await x.runtime.run(x.opts(1));
  await x.runtime.resetBot('bot-0'); assert.equal(x.runtime.status().sessions, 1);
  assert.equal(Object.values(JSON.parse(fs.readFileSync(x.runtime.file)).sessions)[0].botId, 'bot-1');
});

test('dispatch persists uncertainty before callback, restart never replays, reset explicitly permits a fresh thread', async t => {
  let calls = 0;
  const x = fixture(t, fakeTurn(async () => { calls++; throw Object.assign(new Error('lost connection'), { outcomeUnknown: true }); }));
  await assert.rejects(x.runtime.run(x.opts(0, { onDispatch: () => assert.equal(JSON.parse(fs.readFileSync(x.runtime.file)).sessions[Object.keys(x.runtime.saved)[0]].status, 'unknown') })));
  const restarted = new CodexHomeRuntime({ ...x.config, runTurn: fakeTurn() }); t.after(() => restarted.closeAll());
  await assert.rejects(restarted.run(x.opts(0)), { code: 'CODEX_SESSION_OUTCOME_UNKNOWN' }); assert.equal(calls, 1);
  await restarted.reset('chat-0'); assert.equal((await restarted.run(x.opts(0))).nativeTurnStatus, 'completed');
});

test('host guard refusal and explicit missing Home fail before child spawn with no environment fallback', async t => {
  const x = fixture(t);
  await assert.rejects(x.runtime.run(x.opts(0, { beforeExecute: () => false })), { code: 'HOST_DENIED' });
  await assert.rejects(runCodexWorkspaceTurn({ ...x.opts(0), codexHome: { ...x.homes[0], path: path.join(x.dir, 'missing') } }), { code: 'CODEX_HOME_CHANGED' });
  assert.equal(x.requests().length, 0);
  assert.deepEqual(codexHomeEnvironment({ PATH: '/bin', OPENAI_API_KEY: 'key', CODEX_AUTH_TOKEN: 'token', AZURE_OPENAI_ENDPOINT: 'url', CODEX_HOME: 'old' }, '/selected'),
    { PATH: '/bin', CODEX_HOME: '/selected', CODEX_SQLITE_HOME: '/selected' });
});

test('binding directory identity is checked at every run even with a supplied trusted descriptor', async t => {
  const x = fixture(t, fakeTurn());
  await assert.rejects(x.runtime.run(x.opts(0, { codexHomeIdentity: '0:0' })), { code: 'CODEX_HOME_CHANGED' });
  await assert.rejects(x.runtime.run(x.opts(0, { codexHome: { ...x.homes[0], identity: '0:0' } })), { code: 'CODEX_HOME_CHANGED' });
  assert.equal(x.runtime.status().sessions, 0);
});

test('resetBot drains active owned sessions and denies new work until cancellation settles', async t => {
  const release = new Map(), arrived = new Set();
  const x = fixture(t, fakeTurn(options => new Promise((resolve, reject) => {
    arrived.add(options.botId);
    release.set(options.botId, () => options.signal.aborted ? reject(Object.assign(new Error('abort'), { code: 'ABORTED', outcomeUnknown: true })) : resolve());
  })));
  const a = x.runtime.run(x.opts(0)); a.catch(() => {}); const b = x.runtime.run(x.opts(1));
  while (arrived.size !== 2) await tick();
  const reset = x.runtime.resetBot('bot-0');
  await assert.rejects(x.runtime.run(x.opts(0, { sessionKey: 'new-lane' })), { code: 'CODEX_SESSION_BUSY' });
  release.get('bot-0')(); await assert.rejects(a, { code: 'ABORTED' }); await reset;
  assert.equal(x.runtime.activeForHome(x.homes[1].id), 1);
  release.get('bot-1')(); await b;
  assert.equal(Object.values(x.runtime.saved).some(row => row.botId === 'bot-0'), false);
});

test('known protocol failure receipt permits safe resume and never stores receipt text', async t => {
  let failTurn = true;
  const x = fixture(t, fakeTurn(async options => {
    if (failTurn) throw Object.assign(new Error('terminal failure'), { code: 'CODEX_TURN_FAILED', outcomeUnknown: false, nativeTurnStatus: 'failed',
      nativeEvidence: { sessionId: 'native-' + options.codexHome.id, environmentIdentity: options.codexHome.id.padEnd(64, '0') } });
  }));
  await assert.rejects(x.runtime.run(x.opts(0)), { code: 'CODEX_TURN_FAILED' });
  assert.equal(x.runtime.status().unknown, 0); failTurn = false;
  assert.equal((await x.runtime.run(x.opts(0))).nativeTurnStatus, 'completed');
});

test('project continuation stays externally owned while Home execution is counted and scoped', async t => {
  let received;
  const x = fixture(t, fakeTurn(options => { received = options; assert.equal(x.runtime.activeForHome(x.homes[0].id), 1); }));
  const continuation = { mode: 'resume', home: x.homes[0].path, homeIdentity: x.homes[0].identity, nativeThreadId: 'project-native' };
  const previousLink = { nativeSessionId: 'project-native', nativeEnvironmentIdentity: x.homes[0].id.padEnd(64, '0') };
  await x.runtime.runThread(x.opts(0, { sessionKey: undefined, continuation, previousLink }));
  assert.deepEqual(received.continuation, continuation); assert.deepEqual(received.previousLink, previousLink);
  assert.equal(x.runtime.status().sessions, 0); assert.equal(fs.existsSync(x.runtime.file), false);
  assert.equal(x.runtime.activeForHome(x.homes[0].id), 0);
  await assert.rejects(x.runtime.runThread(x.opts(0)), { code: 'CODEX_SESSION_KEY_INVALID' });
});

test('stopping one Home drains its keyed and project runs, preserves uncertainty and leaves other Homes active', async t => {
  const release = new Map();
  const x = fixture(t, fakeTurn(options => new Promise((resolve, reject) => {
    release.set(options.botId, () => options.signal.aborted
      ? reject(Object.assign(new Error('abort'), { code: 'ABORTED', outcomeUnknown: true })) : resolve());
  })));
  const a = x.runtime.run(x.opts(0)); a.catch(() => {});
  const project = x.runtime.runThread(x.opts(0, { botId: 'project', sessionKey: undefined })); project.catch(() => {});
  const other = x.runtime.run(x.opts(1));
  while (release.size !== 3) await tick();
  const stopping = x.runtime.stopHome(x.homes[0].id);
  assert.equal(x.runtime.stopHome(x.homes[0].id), stopping);
  await assert.rejects(x.runtime.run(x.opts(0, { sessionKey: 'new' })), { code: 'CODEX_HOME_BUSY' });
  release.get('bot-0')(); release.get('project')();
  await Promise.all([assert.rejects(a, { code: 'ABORTED' }), assert.rejects(project, { code: 'ABORTED' }), stopping]);
  assert.equal(x.runtime.activeForHome(x.homes[0].id), 0);
  assert.equal(x.runtime.activeForHome(x.homes[1].id), 1);
  assert.equal(Object.values(x.runtime.saved).filter(row => row.homeId === x.homes[0].id).length, 1);
  await assert.rejects(x.runtime.run(x.opts(0)), { code: 'CODEX_SESSION_OUTCOME_UNKNOWN' });
  release.get('bot-1')(); await other;
  assert.equal(x.runtime.status().unknown, 1);
});

test('prewarmThread attaches a Home-owned warm session without an active Turn or a codex-home-sessions.json write', async t => {
  const pool = warmPoolSpy();
  const x = fixture(t, undefined, { sessionPool: pool });
  const result = await x.runtime.prewarmThread(prewarmOptions(x));
  assert.equal(result.status, 'attached');
  assert.equal(x.runtime.activeForHome(x.homes[0].id), 0);
  assert.equal(x.runtime.status().active, 0);
  assert.equal(fs.existsSync(x.runtime.file), false);
  assert.equal(pool.calls.warm.length, 1);
  assert.equal(pool.calls.warm[0].visible, true);
  assert.equal(x.requests().filter(request => request.method === 'turn/start').length, 0);
});

test('stopHome invalidates its warm Home first and rejects new prewarm while the stop is pending', async t => {
  const pool = warmPoolSpy();
  let enteredResolve;
  const entered = new Promise(resolve => { enteredResolve = resolve; });
  const gate = options => new Promise((resolve, reject) => {
    enteredResolve();
    options.signal.addEventListener('abort', () => reject(Object.assign(new Error('abort'), {
      code: 'ABORTED', outcomeUnknown: true
    })), { once: true });
  });
  const x = fixture(t, fakeTurn(gate), { sessionPool: pool });
  const running = x.runtime.run(x.opts(0)); running.catch(() => {});
  await entered;
  const stopping = x.runtime.stopHome(x.homes[0].id);
  await assert.rejects(x.runtime.prewarmThread(prewarmOptions(x)), { code: 'CODEX_HOME_BUSY' });
  assert.deepEqual(pool.calls.invalidateHome, [[x.homes[0].id, 'home-stop']]);
  await assert.rejects(running, { code: 'ABORTED' });
  await stopping;
});

test('resetBot invalidates the Bot warm sessions before reporting success', async t => {
  const pool = warmPoolSpy();
  const x = fixture(t, undefined, { sessionPool: pool });
  await x.runtime.resetBot('bot-0');
  assert.deepEqual(pool.calls.invalidateBot[0], ['bot-0', 'bot-reset']);
});

test('normal run() never enters the warm pool while project runThread() carries it', async t => {
  const pool = warmPoolSpy();
  let received;
  const x = fixture(t, async options => {
    received = options;
    const receipt = { sessionId: options.previousLink?.nativeSessionId || 'native-warm-' + options.codexHome.id,
      environmentIdentity: options.codexHome.id.padEnd(64, '0'), nativeTurnStatus: 'completed' };
    await options.onSession(receipt); await options.onDispatch(); return receipt;
  }, { sessionPool: pool });
  await x.runtime.run(x.opts(0));
  assert.equal(received.sessionPool, undefined);
  assert.equal(pool.calls.warm.length, 0);
  assert.equal(fs.existsSync(x.runtime.file), true);

  const y = fixture(t, async options => {
    received = options;
    const receipt = { sessionId: 'project-native', environmentIdentity: y.homes[0].id.padEnd(64, '0'),
      nativeTurnStatus: 'completed' };
    await options.onSession(receipt); await options.onDispatch(); return receipt;
  }, { sessionPool: pool });
  const continuation = { mode: 'resume', home: y.homes[0].path, homeIdentity: y.homes[0].identity,
    nativeThreadId: 'project-native' };
  const previousLink = { nativeSessionId: 'project-native', nativeEnvironmentIdentity: y.homes[0].id.padEnd(64, '0') };
  await y.runtime.runThread(y.opts(0, { sessionKey: undefined, continuation, previousLink,
    warmIdentity: warmIdentity(0) }));
  assert.equal(received.sessionPool, pool);
  assert.equal(fs.existsSync(y.runtime.file), false);
});

test('closeAll closes the warm pool with the runtime-close reason after draining active work', async t => {
  const pool = warmPoolSpy();
  const x = fixture(t, undefined, { sessionPool: pool });
  await x.runtime.closeAll();
  assert.deepEqual(pool.calls.closeAll, ['runtime-close']);
  await assert.rejects(x.runtime.prewarmThread(prewarmOptions(x)), { code: 'CODEX_RUNTIME_CLOSED' });
});
