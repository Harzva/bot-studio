'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const crypto = require('node:crypto');
const toolLib = require('../src/tools');
const delegation = require('../src/delegation');
const agentDriver = require('../src/agent-driver');
const { HARNESS_CODING_TOOL_NAMES } = require('../src/harness-coding-tools');
const { SETTINGS_TOOL_NAMES } = require('../src/agent-settings-tools');
const { apiRuntimeContext } = require('../src/harness-runtime-context');
const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
function extract(start, end) {
  const first = source.indexOf(start), last = source.indexOf(end, first);
  assert.ok(first >= 0 && last > first);
  return source.slice(first, last);
}
function fixture(t, { primary, toolsEnabled, trusted }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'harness-chat-routing-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bot = { id: 'alpha', harness: 'dsh', toolsEnabled, providerId: 'owned', executionLocation: 'local' };
  const pending = [], dispatches = [], routes = [], sent = [];
  const api = { apiKey: 'owned-fixture-key', model: 'controlled-model', baseUrl: 'http://127.0.0.1:9' };
  const trustedDeps = trusted ? { harnessInvoke: () => { throw new Error('Routing must not execute coding effects'); },
    desktopPluginInvoke: () => { throw new Error('Routing must not activate plugins'); } } : {};
  const sandbox = {
    fs, path, crypto, Buffer, process, console, AbortController, Set, Map,
    HARNESS_CODING_TOOL_NAMES, SETTINGS_TOOL_NAMES, apiRuntimeContext, toolLib, delegation, agentDriver,
    require: id => { assert.equal(id, './src/local-delivery-tools'); return require('../src/local-delivery-tools'); },
    localDeliveryDependency() {},
    currentState: { primaryBotId: primary ? bot.id : 'other', bots: [bot] },
    SUPERVISION_TOOLS: ['supervision_start', 'supervision_status', 'supervision_stop'],
    FEISHU_PHONE_TOOLS: ['feishu_phone_targets', 'feishu_phone_notify'],
    APP_CONNECTION_TOOLS: ['app_connections_list', 'app_connection_call'],
    isNodeBot: id => sandbox.currentState.bots.find(row => row.id === id)?.executionLocation === 'node',
    assertExecutionOpen() {}, assertHardwareAdmission() {}, assertDesktopTurn(controller) { toolLib.checkAbort(controller.signal); },
    hardwareRuntime: null, compactModelMessages: messages => messages,
    marketKnowledgeContext: { lookup: () => null },
    config: { effective: () => api }, botApiSettings: () => api,
    botById: id => sandbox.currentState.bots.find(row => row.id === id),
    streams: new Map(), browserFileRuns: new Map(), browserFileFactories: new Map(),
    desktopTools: { assertScope() {}, depsFor: () => ({}) }, actionLedger: {},
    appObservationDeps: () => ({}), androidPhoneDeps: () => ({}),
    settingsDependencies: () => trustedDeps,
    feishuPhoneForBot: () => undefined, appConnectionsForBot: () => undefined, outboundForRun: () => undefined,
    bindAppDemoTurn: () => null, appDemoDependencies: () => ({}),
    closeAppDemoTurn: async () => {}, closeBrowserRecordingTurn: async () => {}, closeAndroidPhoneTurn: async () => {},
    browserRecordingHost: null, desktopPluginHost: null,
    app: { getPath: () => root },
    agentPluginManager: { inspect: async () => ({ allowedTools: [] }) },
    settingsToolEvent() {}, toolHistory: { begin() {}, finish() {} },
    organization: { isOrganizationTurn: () => false },
    requestToolPermission: () => { throw new Error('No effects require approval in routing fixture'); },
    executionTarget: () => ({}), trackExecution: promise => { pending.push(promise); return promise; },
    desktopTurnCanPublish: () => true,
    stageDesktopTerminal: (_event, _controller, channel, value) => { sent.push({ channel, value }); },
    finishCompanionRun: streamId => { sandbox.streams.delete(streamId); },
    llm: { chatOnce: async request => { assert.equal(request.apiKey, api.apiKey); return { content: 'Controlled routing reply' }; } },
    executionHost: { describe: () => ({ id: 'local' }), runAgentTask: async (options, engine) => {
      dispatches.push({ options, engine }); routes.push('api');
      const result = await options.callModel({ messages: options.messages, tools: toolLib.createToolPolicy(options).schemas, signal: options.signal });
      return { text: result.content, stop: 'done', calls: [] };
    } },
    runDesktopToolChat: (_event, streamId, request, actor) => {
      routes.push('browser');
      const options = sandbox.browserToolOptions({ run: { id: streamId, botId: actor.id }, signal: new AbortController().signal,
        actionTask: { id: 'action' }, observations: new Map(), touched: new Set(), onEvent() {} });
      dispatches.push({ options, engine: actor.harness });
      return { ok: true, streamId };
    },
    runAgentChat: () => { throw new Error('An API bot must not enter a native executor'); }
  };
  vm.createContext(sandbox);
  vm.runInContext(extract('function harnessCodingAvailable(', '\nfunction settingsDependencies('), sandbox);
  vm.runInContext(extract('function browserToolOptions(', '\n// Inspect the committed Bot owner'), sandbox);
  vm.runInContext(extract('function launchDesktopChat(', '\nasync function acceptDesktopChat('), sandbox);
  return { sandbox, bot, dispatches, routes, sent, pending,
    launch: () => sandbox.launchDesktopChat({ sender: {} }, { streamId: 'owned-stream', messages: [{ role: 'user', content: 'Controlled route' }] }, bot) };
}

for (const primary of [false, true]) for (const toolsEnabled of [false, true]) for (const trusted of [false, true]) {
  test(`actual main routing primary=${primary} toolsEnabled=${toolsEnabled} trusted=${trusted}`, async t => {
    const f = fixture(t, { primary, toolsEnabled, trusted });
    const started = f.launch();
    assert.equal(started.ok, true);
    await Promise.all(f.pending);
    assert.deepEqual(f.routes, [toolsEnabled ? 'browser' : 'api']);
    assert.equal(f.dispatches.length, 1);
    const { options, engine } = f.dispatches[0];
    assert.equal(engine, 'dsh');
    assert.ok(options.allowedTools.includes('desktop_plugin'));
    for (const name of HARNESS_CODING_TOOL_NAMES) assert.ok(options.allowedTools.includes(name));
    assert.equal(options.allowedTools.includes('desktop_open'), false);
    assert.equal(options.allowedTools.includes('desktop_launch'), false);
    const visible = toolLib.createToolPolicy({ ...options, callModel: async () => ({ content: 'unused' }) }).schemas.map(row => row.function.name);
    assert.equal(visible.includes('desktop_plugin'), trusted);
    for (const name of HARNESS_CODING_TOOL_NAMES) assert.equal(visible.includes(name), trusted);
    for (const name of require('../src/local-delivery-tools').LOCAL_DELIVERY_TOOL_NAMES) {
      assert(options.allowedTools.includes(name));
      assert(!visible.includes(name), 'No workflow authority without a trusted dependency');
    }
    if (!toolsEnabled) {
      assert.equal(options.maxSteps > 1, true, 'Ordinary API coding is an existing multi-step loop');
      assert.match(options.messages[0].content, /harness_read.*harness_write.*harness_bash/);
      assert.match(options.messages[0].content, /不依赖可选 SuperTerminal/);
      assert.equal(f.sent.at(-1).channel, 'llm:done');
    }
  });
}

test('actual host eligibility requires local personal API scope, independent of tools toggle and primary status', t => {
  const f = fixture(t, { primary: false, toolsEnabled: false, trusted: true });
  assert.equal(f.sandbox.harnessCodingAvailable(f.bot), true);
  assert.equal(f.sandbox.harnessCodingAvailable({ ...f.bot, toolsEnabled: true }), true);
  for (const executionLocation of ['node', 'remote']) assert.equal(f.sandbox.harnessCodingAvailable({ ...f.bot, executionLocation }), false);
  assert.equal(f.sandbox.harnessCodingAvailable({ ...f.bot, agent: { id: 'native-cli' } }), false);
  assert.equal(f.sandbox.harnessCodingAvailable({ ...f.bot, harness: 'agui:external' }), false);
  assert.equal(f.sandbox.harnessCodingAvailable(f.bot, { spaceId: 'team' }), false);
  assert.equal(f.sandbox.harnessCodingAvailable(f.bot, { mode: 'shared' }), false);
  assert.equal(f.sandbox.harnessCodingAvailable(null), false);
});

test('self-only browser delegation does not gain coding or plugin authority', t => {
  const f = fixture(t, { primary: true, toolsEnabled: true, trusted: true });
  const options = f.sandbox.browserToolOptions({ run: { id: 'self', botId: f.bot.id }, selfOnly: true,
    signal: new AbortController().signal, actionTask: { id: 'action' }, observations: new Map(), touched: new Set() });
  for (const name of [...HARNESS_CODING_TOOL_NAMES, 'desktop_plugin', 'desktop_open', 'desktop_launch']) assert.equal(options.allowedTools.includes(name), false);
  assert.equal(options.deps.harnessInvoke, undefined);
  assert.equal(options.deps.desktopPluginInvoke, undefined);
});
