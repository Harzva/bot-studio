'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { Store } = require('../src/store');
const delegation = require('../src/delegation');
const { DesktopSteering } = require('../src/desktop-steering');
const { createProfileOwnerStore } = require('../src/profile-owner-integrity');
const { createLocalBotServiceHost } = require('../src/bot-service-local-host');
const { endpointDigest, resolveModelCapability, rememberModelCapabilities, clearModelCapabilities } = require('../src/model-capabilities');

const mainSource = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
const fixtureDriver = id => ({ id: id || 'dsh', name: 'Owned framework', version: '0.2.1-rc.2', adapterVersion: '0.6.0' });
const api = { apiKey: 'PRIVATE_MODEL_GATEWAY_KEY', baseUrl: 'http://127.0.0.1:9/v1', model: 'owned-model', providerId: 'owned' };

// Real owner integration: a DesktopSteering coordinator (its port awaits ready
// itself) and a profile owner store with no marker or owner file yet, in a
// per-fixture scratch home. Nothing here writes owner state.
function realSteering() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-dsh-owner-'));
  const service = new DesktopSteering({ dir: path.join(home, 'desktop-steering') });
  const ownerStore = createProfileOwnerStore({ home: path.join(home, 'profile-owner'), owner: 'desktop-steering', file: 'desktop-steering/desktop-steering.json' });
  return { home, service, ownerStore };
}

function sliceMain(startMarker, endMarker) {
  const start = mainSource.indexOf(startMarker);
  const end = mainSource.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `Missing slice ${startMarker} .. ${endMarker}`);
  return mainSource.slice(start, end);
}

function desktopChatFixture({ harness, agent, streamChat, auto = false } = {}) {
  const owner = realSteering();
  // One stable source timestamp per fixture: the plan hash must not drift between preview and submit.
  const sourceTs = Date.now();
  const bot = { id: 'alpha', providerId: 'owned', harness, agent, model: auto ? 'auto' : api.model, toolsEnabled: false, messages: [{ id: 'm1', role: 'user', text: 'Owned input' }] };
  const streams = new Map(), pending = [], sent = [], dispatches = [], calls = [];
  let handler, nativeCalls = 0;
  const runStream = streamChat || (async request => {
    request.onDelta?.('part ');
    request.onDelta?.('two');
    return { text: 'part two', content: 'part two', usage: { total_tokens: 3 } };
  });
  const globals = {
    Buffer, AbortController, Date, Set, Map, crypto, fs, path,
    // Main slices lazily require owned ./src modules; resolve them from the repo root.
    require: name => require(name.startsWith('./') ? path.join(__dirname, '..', name) : name),
    streams, currentState: { bots: [bot], primaryBotId: bot.id },
    // The same factory main.js calls at startup; the chat admission requires it.
    localBotServiceHost: createLocalBotServiceHost(),
    desktopOwnerStore: owner.ownerStore, taskOwnerStore: null,
    SETTINGS_TOOL_NAMES: [], HARNESS_CODING_TOOL_NAMES: [], FEISHU_PHONE_TOOLS: [], APP_CONNECTION_TOOLS: [],
    DSH_HUB_TOOL_NAMES: [], APP_RPA_TOOL_NAMES: [], LOCAL_AGENT_TOOL_NAMES: [],
    marketKnowledgeContext: { lookup: () => null },
    getAppRpaEngine: () => ({ buildBotAppRpaPromptBlock: () => '' }),
    desktopWemediaScope: () => false,
    appRpaToolDependencies: () => ({}),
    smartRouteEngine: { ...require('../src/smart-route-engine'), normalizeRoutingPolicy: () => ({ fallbackEnabled: false }) },
    resolveModelCapability, endpointDigest,
    validBotId: value => value === 'alpha',
    botById: id => globals.currentState.bots.find(row => row.id === id),
    isNodeBot: () => false,
    superbotEnabled: () => false,
    // Saved-chat admission requires the source timestamp; a fresh stable one keeps the run budget open.
    desktopChatSource: (_bot, req) => ({ id: 'm1', role: 'user', text: req.messages?.at(-1)?.content || 'Owned input', ts: sourceTs }),
    desktopConversationMessages: (_bot, msgs) => msgs,
    appObservationHistory: () => [],
    appRecordingHistory: () => [],
    appObservationDeps: () => ({}),
    androidPhoneDeps: () => ({}),
    appDemoDependencies: () => ({}),
    bindAppDemoTurn: () => null,
    closeAppDemoTurn: async () => {},
    closeBrowserRecordingTurn: async () => {},
    closeAndroidPhoneTurn: async () => {},
    browserRecordingHost: null,
    desktopPluginHost: null, screens: null,
    hardwareRuntime: null,
    assertHardwareAdmission: () => {},
    // Saved-chat admission re-checks execution openness on every authority snapshot.
    assertExecutionOpen: () => {},
    assertDesktopTurn: controller => { if (controller?.signal?.aborted) throw Object.assign(new Error('Cancelled fixture'), { code: 'ABORTED' }); },
    desktopTurnCanPublish: () => true,
    desktopChildDrainRequired: () => false,
    harnessCodingAvailable: () => false,
    apiRuntimeContext: () => 'Owned runtime context',
    compactModelMessages: messages => messages,
    settingsDependencies: () => ({}),
    settingsToolEvent: () => {},
    feishuPhoneForBot: () => undefined,
    requestToolPermission: async () => true,
    app: { getPath: () => owner.home },
    agentPluginManager: { inspect: async () => ({ allowedTools: [] }) },
    toolHistory: { begin: () => {}, finish: () => {} },
    withBotActivity: async ({ bot: activeBot, source }, fn) => {
      calls.push({ botId: activeBot.id, source });
      return fn();
    },
    executorService: {
      inspect: () => ({ busy: false, state: { status: 'idle' } }),
      // Explicit binding projection of the Bot's own harness/agent selection.
      binding: () => ({ schema: 1, executorId: agent ? 'agent:' + agent.id : (harness || 'dsh'),
        transport: agent ? 'cli' : null, model: api.model, revision: 0, generation: 0 }),
      run: async (_opts, fn) => fn({ bot, binding: { executorId: harness || 'dsh' }, guard: () => {}, acknowledgeAuthorityChange: () => {} })
    },
    executorDispatch: { withLease: async (_lease, fn) => fn() },
    desktopSteering: {
      ready: async () => {},
      snapshot: () => ({ records: [], lanes: [] }),
      // Admission uses the real DesktopSteering port; the legacy start stub is not on that path.
      createBotServicePort: options => owner.service.createBotServicePort(options),
      start: async ({ streamId, requestId }, executor) => {
        const turn = {
          controller: new AbortController(),
          isCurrent: () => true,
          trackDependency: p => p,
          drainDependencies: async () => {}
        };
        const completion = Promise.resolve().then(() => executor(turn)).then(
          result => ({ status: 'succeeded', streamId, requestId, result }),
          error => ({ status: error?.code === 'ABORTED' ? 'canceled' : 'failed', streamId, requestId, error })
        );
        return { status: 'running', streamId, requestId: requestId || streamId, duplicate: false, completion };
      }
    },
    publishDesktopCompletion: () => {},
    guardDesktopTerminal: (_controller, _channel, payload) => payload,
    stageDesktopTerminal: (event, controller, channel, payload, notificationKind) => {
      controller.desktopTerminal = { channel, payload, notificationKind };
      event.sender.send(channel, payload);
    },
    // Admission digests the Bot's space identity and reads the durable Bot; both are fixture-owned.
    store: { save: () => ({ ok: true }), spaceDir: id => '/owned-dsh-space/' + id, load: () => globals.currentState },
    replaceCurrentState: next => { globals.currentState = next; },
    jevAdvice: () => ({ observeMessage: () => {} }),
    assertWorkspaceDispatch: require('../src/agent-workspace-binding').assertWorkspaceDispatch,
    recordBotCall: (botId, source) => calls.push({ botId, source }),
    botDirectoryContext: { prepend: messages => messages }, desktopContextOptions: () => ({}),
    config: { effective: () => api, view: () => ({ profiles: [{ id: api.providerId }] }) },
    agentDriver: { describeAgentDriver: fixtureDriver },
    organization: { isOrganizationTurn: () => false },
    runDesktopToolChat: () => { throw new Error('Plain chat must not enter the browser tool path.'); },
    runAgentChat: (event, streamId, _req, turn) => {
      nativeCalls++;
      const controller = turn ? turn.controller : new AbortController();
      if (turn) {
        controller.execution = Promise.resolve({ native: true });
        globals.stageDesktopTerminal(event, controller, 'llm:done', { streamId, text: 'native ok', model: 'native' }, 'completed');
      }
      return { ok: true, native: true, streamId };
    },
    trackExecution: task => { const wrapped = Promise.resolve(task).catch(() => {}); pending.push(wrapped); return task; },
    executionTarget: () => ({}),
    finishCompanionRun: (id, controller) => { if (streams.get(id) === controller) streams.delete(id); },
    llm: {
      chatOnce: async request => {
        const res = await runStream({
          ...request,
          onDelta: text => sent.push({ name: 'llm:delta', payload: { streamId: 'owned-stream', text } })
        });
        return { content: res.content ?? res.text, text: res.text ?? res.content, usage: res.usage };
      }
    },
    executionHost: { describe: () => ({ id: 'local' }), runAgentTask: async (options, engine, target) => {
      dispatches.push({ options, engine, target });
      const result = await options.callModel({ messages: options.messages, tools: [], signal: options.signal });
      return { text: result.content ?? result.text, usage: result.usage, calls: [], stop: 'done' };
    } },
    handle: (name, fn) => { if (name === 'llm:chat') handler = fn; }
  };
  const code = sliceMain('function botApiModel(', '\nfunction currentApiDispatch(')
    + '\n' + sliceMain('function launchDesktopChat(', '\nasync function acceptDesktopChat(')
    + '\n' + sliceMain('async function acceptDesktopChat(', '\n\nfunction runLocalQueuedTask(')
    + '\n' + sliceMain("  handle('llm:chat',", "\n  handle('llm:abort',");
  vm.runInNewContext(code, globals, { filename: 'main.js:llm:chat' });
  return { owner, bot, streams, pending, dispatches, sent, calls, nativeCalls: () => nativeCalls,
    call: req => handler({ sender: { isDestroyed: () => false, send: (name, payload) => sent.push({ name, payload }) } },
      { streamId: 'owned-stream', botId: bot.id, messages: [{ role: 'user', content: 'Owned input' }], ...req }) };
}

test('ordinary desktop chat uses the BOT framework and preserves streamed delta/done messages', async () => {
  const f = desktopChatFixture();
  const initial = await f.call();
  assert.equal(initial.ok, true);
  await Promise.all(f.pending);
  assert.equal(f.dispatches.length, 1, JSON.stringify({ sent: f.sent, owner: f.owner.service.snapshot() }));
  const { options, engine } = f.dispatches[0];
  assert.equal(engine, 'dsh');
  assert.equal(options.botId, 'alpha');
  assert.equal(options.context.botId, 'alpha');
  assert.equal(options.context.runId, 'owned-stream');
  assert.equal(Array.isArray(options.allowedTools), true);
  assert.equal(options.maxSteps, 8);
  assert.equal(JSON.stringify(options).includes(api.apiKey), false);
  assert.deepEqual(f.sent.map(item => item.name), ['llm:delta', 'llm:delta', 'llm:done']);
  assert.equal(f.sent.at(-1).payload.text, 'part two');
  assert.equal(f.sent.at(-1).payload.model, api.model);
  assert.equal(f.streams.size, 0);
  assert.deepEqual(f.calls, [{ botId: 'alpha', source: 'chat' }]);
});

test('explicit Pi and native CLI bindings retain their selected routes', async () => {
  const pi = desktopChatFixture({ harness: 'pi' });
  await pi.call(); await Promise.all(pi.pending);
  assert.equal(pi.dispatches[0].engine, 'pi');
  const native = desktopChatFixture({ agent: { id: 'owned-cli' } });
  assert.equal((await native.call()).ok, true);
  await Promise.all(native.pending);
  assert.equal(native.nativeCalls(), 1);
  assert.equal(native.dispatches.length, 0);
  assert.deepEqual(pi.calls, [{ botId: 'alpha', source: 'chat' }]);
  assert.deepEqual(native.calls, [{ botId: 'alpha', source: 'chat' }]);
});

test('desktop Auto DSH chat uses the verified model output ceiling and leaves fixed routes untouched', async t => {
  t.after(clearModelCapabilities);
  for (const [settings, maxOutputTokens, expected] of [
    [{ auto: true }, null, 4096],
    [{ auto: true }, 2048, 2048],
    [{ auto: true }, 8192, 4096],
    [{}, 2048, undefined],
    [{ auto: true, harness: 'pi' }, 2048, undefined]
  ]) {
    clearModelCapabilities();
    rememberModelCapabilities({ providerId: api.providerId, endpoint: api.baseUrl,
      accountIdentityDigest: endpointDigest(api.apiKey), models: [{ id: api.model, maxOutputTokens }] });
    const requests = [];
    const f = desktopChatFixture({ ...settings, streamChat: async request => {
      requests.push(request);
      return { content: 'owned reply' };
    } });
    t.after(() => fs.rmSync(f.owner.home, { recursive: true, force: true }));
    await f.call();
    await Promise.all(f.pending);
    assert.equal(f.sent.at(-1)?.name, 'llm:done', JSON.stringify(f.sent));
    assert.equal(requests.length, 1);
    assert.equal(requests[0].maxTokens, expected);
  }
});

test('ordinary desktop chat cancellation retains the existing error event and stream cleanup', async () => {
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  const f = desktopChatFixture({ streamChat: ({ signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(Object.assign(new Error('Cancelled fixture'), { code: 'ABORTED' })), { once: true });
    entered();
  }) });
  await f.call(); await started;
  f.streams.get('owned-stream').abort();
  await Promise.all(f.pending);
  assert.deepEqual(f.sent.map(item => item.name), ['llm:error']);
  assert.equal(f.sent[0].payload.code, 'ABORTED');
  assert.equal(f.streams.size, 0);
});

test('desktop model health identity is diagnostic: botHealthPlan exposes the exact BOT identity and never reaches the DSH host', () => {
  // Current main: botHealthPlan only describes identity. Probes run through the
  // managed BotHealthCenter path (see test/bot-health.test.js), not an
  // executionHost probe. The binding seam is an explicit fixed binding.
  const source = [sliceMain('function botHealthPlan(bot) {', '\n// The single D20 admission path'),
    sliceMain('function botHealthBinding(bot) {', '\nfunction botHealthDescribe(')].join('\n');
  let hostCalls = 0;
  const { botHealthPlan } = vm.runInNewContext(source + '\n({ botHealthPlan });', {
    crypto, agentDriver: { describeAgentDriver: fixtureDriver }, config: { effective: () => api }, botApiSettings: () => api,
    executorService: { binding: () => ({ executorId: 'dsh', transport: '', model: '' }) },
    executionHost: { runAgentTask: async () => { hostCalls += 1; throw new Error('health must not reach the DSH host'); } }
  });
  const plan = botHealthPlan({ id: 'alpha', providerId: 'owned' });
  assert.equal(plan.limited, false);
  assert.equal(plan.identity.harness, 'dsh');
  assert.equal(plan.identity.providerId, 'owned');
  assert.equal(plan.identity.model, api.model);
  assert.equal(plan.probe, undefined);
  assert.equal(hostCalls, 0);
});

function runtimeFixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-dsh-route-'));
  return { home, store: new Store(home), log: () => {},
    state: { bots: [{ id: 'alpha', name: 'Alpha', providerId: 'owned', model: api.model, harness: 'dsh', toolsEnabled: true, messages: [] }], shared: {}, primaryBotId: 'alpha' },
    config: { effective: () => api } };
}

test('Node and external host entry points inject their owned runtime home', async t => {
  const { NodeExecution } = require('../node/execution');
  const { ExternalExecutor } = require('../src/external-executor');
  const runtime = runtimeFixture(), calls = [];
  const run = async (options, engine) => { calls.push({ options, engine }); return { text: 'owned result', calls: [], stop: 'done' }; };
  const screens = { describe: () => ({ id: 'owned-screen-driver' }), bindHost: () => {}, closeAll: () => {} };
  const node = new NodeExecution({ runtime, screens, runAgentTask: run });
  const external = new ExternalExecutor({ runtime, runAgentTools: run });
  t.after(async () => { await node.close(); external.close(); fs.rmSync(runtime.home, { recursive: true, force: true }); });
  for (const host of [node.host, external.host]) await host.runAgentTask({ context: { botId: 'alpha' },
    dshRuntimeRoot: '/untrusted-root', dshRuntimeModule: '/untrusted-module.mjs', dshPluginCatalog: [{ id: 'untrusted' }] }, 'dsh');
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.engine, 'dsh');
    assert.equal(call.options.context.botId, 'alpha');
    assert.equal(call.options.dshRuntimeRoot, path.join(runtime.home, 'dsh'));
    assert.equal(call.options.dshRuntimeModule, '@openbot/bot-agent-runtime');
    assert.deepEqual(call.options.dshPluginCatalog, []);
  }
});

test('text delegation preserves the receiving BOT identity and DSH selection', async () => {
  const bot = { id: 'alpha', providerId: 'owned' }, driver = fixtureDriver();
  const task = { id: 'owned-task', botId: bot.id, prompt: 'Owned delegated input', ...delegation.planApiDispatch(bot, api, driver) };
  let captured;
  const result = await delegation.runApiDispatch(task, { signal: new AbortController().signal }, {
    api, driver, llm: { chatOnce: async () => ({ text: 'delivered' }) },
    executionHost: { runAgentTask: async (options, engine) => {
      captured = { options, engine };
      const reply = await options.callModel({ messages: options.messages, tools: [], signal: options.signal });
      return { text: reply.text, calls: [], stop: 'done' };
    } }
  });
  assert.equal(result.text, 'delivered');
  assert.equal(captured.engine, 'dsh');
  assert.equal(captured.options.botId, bot.id);
  assert.equal(captured.options.context.botId, bot.id);
  assert.deepEqual(captured.options.allowedTools, []);
  assert.equal(JSON.stringify(task).includes(api.apiKey), false);
});
