'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { CodexHomeRuntime } = require('../src/codex-home-runtime');

const main = path.resolve(__dirname, '../main.js');
const source = fs.readFileSync(main, 'utf8');

test('desktop model tuning drains native connections while the settings and Mac bridges keep the Codex conversation', async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-codex-main-')));
  const bin = path.join(dir, 'codex'), home = path.join(dir, 'home'), log = path.join(dir, 'requests.jsonl');
  fs.mkdirSync(home);
  fs.writeFileSync(bin, '#!' + process.execPath + '\nrequire(' + JSON.stringify(path.join(__dirname, 'fixtures/codex-app-server.cjs')) + ');\n', { mode: 0o700 });
  const stat = fs.statSync(home);
  const codexHome = { id: 'aaaaaaaaaaaa', path: home, identity: stat.dev + ':' + stat.ino, credentialStore: 'file' };
  const runtime = new CodexHomeRuntime({ dir: path.join(dir, 'index'), resolveHome: id => id === codexHome.id ? codexHome : undefined });
  t.after(async () => { await runtime.closeAll(); fs.rmSync(dir, { recursive: true, force: true }); });
  const bot = { id: 'brain', agent: { id: 'codex', transport: 'appserver', codexHomeId: codexHome.id, model: 'model-one' },
    executorBinding: { schema: 1, executorId: 'agent:codex', transport: 'appserver', codexHomeId: codexHome.id,
      codexHomeIdentity: codexHome.identity, model: 'model-one', revision: 0, generation: 0 },
    permissionRevision: 0, settingsRevision: 0, executionLocation: 'local' };
  const plugin = { enabled: true, epoch: 1, releaseDigest: 'fixture-release' };
  const streams = new Map(), terminals = [], turns = [], disposed = [];
  let staleModel = false;
  const realRequire = createRequire(main);
  const runtimeRequire = name => name === './src/dsh-module' ? { resolveDshNodeExecutable: () => process.execPath } : realRequire(name);
  const context = vm.createContext({
    require: runtimeRequire, process: { execPath: process.execPath, platform: 'darwin' }, AbortController,
    currentState: { bots: [bot], primaryBotId: bot.id }, botById: id => id === bot.id ? bot : null,
    streams, executionTarget: () => ({}),
    executionHost: {
      requireCapability() {}, describe: () => ({ id: 'fixture-local' }),
      async runNativeTask(request) {
        assert.equal(request.transport, 'appserver');
        assert.deepEqual(Array.from(request.mcpServers, server => server.name).sort(), ['android_phone', 'openbot_computer', 'openbot_settings']);
        assert(request.nativeSettingsSessionIdentity && request.macComputerSessionIdentity);
        if (staleModel) {
          const agent = bot.agent;
          bot.agent = { ...agent, model: 'newer-than-this-turn' };
          try { request.beforeExecute(); assert.fail('turn guard allowed stale live model'); }
          finally { bot.agent = agent; }
        }
        const result = await runtime.run({ ...request, bin, homeId: codexHome.id, codexHomeIdentity: codexHome.identity,
          env: { PATH: '/usr/bin:/bin', FAKE_LOG: log } });
        turns.push(result);
        return result;
      },
    },
    agents: { getSpec: () => ({ id: 'codex', cli: true, appserver: true }),
      agentMcpStrategy: realRequire('./src/agents').agentMcpStrategy, composePrompt: messages => JSON.stringify(messages) },
    nativeRuntimeContext: () => '', compactModelMessages: messages => messages,
    marketKnowledgeContext: { lookup: () => null },
    organization: { instructions: () => '' }, store: { ensureSpace: () => dir },
    settingsDependencies: () => ({}), appConnectionsForBot: () => ({}), outboundForRun: () => undefined,
    desktopPluginHost: { computer: { status: () => ({ ...plugin }) } },
    bindAndroidPhoneTurn: () => ({ invoke: () => assert.fail('unexpected phone tool'), close: async () => {} }),
    macComputerDependencies: () => ({ macComputerInvoke: () => assert.fail('unexpected Mac tool') }),
    closeMacComputerTurn: async () => {}, appObservationStatus: () => ({ supported: false }), appObservationPrompt: () => [],
    hasWorkspaceBinding: () => false, browserRecordingHost: null, closeBrowserRecordingTurn: async () => {},
    assertDesktopTurn: controller => controller.signal.throwIfAborted(), assertHardwareAdmission() {},
    trackExecution: promise => promise, desktopTurnCanPublish: controller => !controller.signal.aborted,
    guardBotGeneratedOutput: (_botId, status) => ({ text: status }),
    toolHistory: { begin() {}, finish() {} }, finishCompanionRun() {},
    stageDesktopTerminal: (_event, _controller, channel, payload) => terminals.push([channel, payload.code || null]),
    agentRuntime: { sessionKeys: () => ['desktop:brain', 'desktop:other'], drainSession: async key => disposed.push(key) },
    sessionBotId: key => key.split(':')[1],
    codexHomeRuntime: runtime, superterminalManager: { disposeBot: async id => disposed.push(id) },
  });
  const runStart = source.indexOf('async function runAgentChat('), runEnd = source.indexOf('\nfunction nativeBrowserBridgeSupported(', runStart);
  assert(runStart >= 0 && runEnd > runStart);
  const runAgentChat = vm.runInContext('(' + source.slice(runStart, runEnd) + ')', context);
  const closeBlock = source.match(/^    closeSessions: (async \(id, \{ operation \} = \{\}\) => \{[\s\S]+?^    \}),$/m);
  assert(closeBlock, 'main must wire the executor session drain');
  const closeSessions = vm.runInContext('(' + closeBlock[1] + ')', context);
  const send = async id => {
    const result = await runAgentChat({ sender: { isDestroyed: () => false, send() {} } }, id,
      { botId: bot.id, agent: { ...bot.agent }, messages: [{ role: 'user', content: 'fixture' }] });
    assert.equal(result.ok, true);
    await streams.get(id).execution;
  };
  await send('initial');
  assert.equal(runtime.status().sessions, 1);
  await closeSessions(bot.id, { operation: 'switch' });
  assert.equal(runtime.status().sessions, 1);
  assert.deepEqual(disposed, ['desktop:brain', 'brain']);
  bot.agent = { ...bot.agent, model: 'model-two' };
  bot.executorBinding = { ...bot.executorBinding, model: 'model-two', revision: 1 };
  bot.settingsRevision++;
  await send('tuned');
  assert.equal(turns[1].sessionId, turns[0].sessionId);
  assert.equal(turns[1].environmentIdentity, turns[0].environmentIdentity);
  assert.equal(turns[1].resumed, true);
  const protocol = fs.readFileSync(log, 'utf8');
  const requests = protocol.trim().split('\n').map(JSON.parse);
  assert.equal(requests.filter(row => row.method === 'thread/start').length, 1);
  assert.deepEqual(requests.filter(row => row.method === 'thread/resume').map(row => [row.params.threadId, row.params.model]),
    [[turns[0].sessionId, 'model-two']]);
  bot.permissionRevision++;
  await assert.rejects(send('changed-permissions'), { code: 'CODEX_SESSION_ENVIRONMENT_CHANGED' });
  bot.permissionRevision--;
  plugin.epoch++;
  await assert.rejects(send('changed-plugin'), { code: 'CODEX_SESSION_ENVIRONMENT_CHANGED' });
  plugin.epoch--;
  staleModel = true;
  await assert.rejects(send('stale-live-turn'), { code: 'EXECUTION_TARGET_CHANGED' });
  staleModel = false;
  assert.equal(fs.readFileSync(log, 'utf8'), protocol, 'authority changes send no Codex protocol request');
  assert.deepEqual(terminals, [
    ['llm:done', null], ['llm:done', null], ['llm:error', 'CODEX_SESSION_ENVIRONMENT_CHANGED'], ['llm:error', 'CODEX_SESSION_ENVIRONMENT_CHANGED'],
    ['llm:error', 'EXECUTION_TARGET_CHANGED'],
  ]);

  const unknown = { botId: bot.id, sessionKey: 'desktop:brain:other', bin, cwd: dir, homeId: codexHome.id,
    beforeExecute: () => {}, prompt: 'separate fixture turn', env: { PATH: '/usr/bin:/bin', FAKE_LOG: log, FAKE_MODE: 'disconnect-after-start' } };
  await assert.rejects(runtime.run(unknown), error => error?.outcomeUnknown === true);
  assert.equal(runtime.status().unknown, 1);
  const saved = fs.readFileSync(runtime.file, 'utf8'), throughUnknown = fs.readFileSync(log, 'utf8');
  await closeSessions(bot.id, { operation: 'switch' });
  assert.equal(fs.readFileSync(runtime.file, 'utf8'), saved);
  await assert.rejects(runtime.run({ ...unknown, model: 'ignored-by-the-fence' }), { code: 'CODEX_SESSION_OUTCOME_UNKNOWN' });
  assert.equal(fs.readFileSync(log, 'utf8'), throughUnknown);
});
