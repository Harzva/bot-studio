'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const http = require('http');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { Config } = require('../src/config');
const { Store } = require('../src/store');
const { ActionLedger } = require('../src/action-ledger');
const { ToolHistory } = require('../src/tool-history');
const { contractForMessage } = require('../src/action-contract');
const { validBotId } = require('../src/persistence');
const { ScreenManager } = require('../src/screen');
const { BrowserScreenDriver } = require('../src/screen-driver');
const { ScreenRunHolds } = require('../src/screen-run-holds');
const { DesktopSteering } = require('../src/desktop-steering');
const llm = require('../src/llm');
const { ExecutorService } = require('../src/executor-service');
const { ExecutorCatalog } = require('../src/executor-catalog');
const { ExecutorDispatch } = require('../src/executor-dispatch');
const { createExecutorCheckpoint } = require('../src/executor-checkpoint');
const { assertWorkspaceDispatch } = require('../src/agent-workspace-binding');
const { SETTINGS_TOOL_NAMES, PERSONAL_SETTINGS_TOOL_NAMES } = require('../src/agent-settings-tools');
const { APP_RPA_TOOL_NAMES } = require('../src/app-rpa-tools');
const { LOCAL_AGENT_TOOL_NAMES } = require('../src/local-agent-tools');
const { createDesktopChatRunnerDomain } = require('../src/main-domains/desktop-chat-runner');
const { registerMediaToolsIpc } = require('../src/main-domains/ipc-media-tools');
const { createSupervisionAuthority, SUPERVISION_TOOLS } = require('../src/supervision-authority');
const { compactModelMessages, desktopConversationMessages } = require('../src/context-compact');
const { createProfileOwnerStore } = require('../src/profile-owner-integrity');
const { createLocalBotServiceHost } = require('../src/bot-service-local-host');
async function until(predicate) {
  const deadline = Date.now() + 2000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Owned main hold fixture timeout');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

// Execute actual main entrypoints and the real model gateway against a server
// owned by each test; no installed CLI, external account or paid model is used.
function mainHandlers(globals) {
  const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const start = source.indexOf('\nfunction botHealthPlan('), end = source.indexOf('\nconst executions =', start);
  assert(start >= 0 && end > start);
  const handlers = new Map();
  const finish = source.slice(source.indexOf('function finishCompanionRun('), source.indexOf('function openCompanionBot('));
  const directoryStart = source.indexOf('function desktopContextOptions('), directoryEnd = source.indexOf('// 独立 userData', directoryStart);
  const browserFiles = source.slice(source.indexOf('const browserFileRuns ='), source.indexOf('const approvals ='))
    .replace('let browserTaskFiles = null;', 'let browserTaskFiles = ownedBrowserTaskFiles;');
  const appToolsDeclaration = source.match(/^const APP_CONNECTION_TOOLS = \[[^\n]*\];$/m)?.[0];
  assert(appToolsDeclaration, 'production application tool list exists');
  const activityStart = source.indexOf('function withBotActivity('), activityEnd = source.indexOf('\n// An actual runner', activityStart);
  const knowledgeStart = source.indexOf('function isLocalKnowledgeCurrent('), knowledgeEnd = source.indexOf('function workspaceKnowledgeMarketBot(', knowledgeStart);
  assert(activityStart >= 0 && activityEnd > activityStart);
  assert(knowledgeStart >= 0 && knowledgeEnd > knowledgeStart);
  assert(directoryStart >= 0 && directoryEnd > directoryStart);
  const ctx = {
    protocol: { handle() {} }, fileViewerLib: require('../src/file-viewer'),
    session: { fromPartition: () => ({ protocol: { handle() {} } }) },
    PERSONAL_SETTINGS_TOOL_NAMES, APP_RPA_TOOL_NAMES, LOCAL_AGENT_TOOL_NAMES,
    nativeRuntimeContext: require('../src/harness-runtime-context').nativeRuntimeContext,
    isDeepStrictEqual: require('node:util').isDeepStrictEqual,
    botKnowledgeHost: null, localDocumentRefs: require('../src/knowledge-context').localDocumentRefs,
    marketKnowledgeContext: { lookup: () => null }, uiModelContext: { buildContextMessage: () => null },
    desktopWemediaScope: () => false, appRpaToolDependencies: () => ({}),
    getAppRpaEngine: () => ({ buildBotAppRpaPromptBlock: () => '' }),
    agSetPersonalChatAdmission: Symbol('owned-personal-chat'),
    // Capture is outside this fixture: disable its adapter, prompts and media history.
    bindAppDemoTurn: () => null, appDemoDependencies: () => ({}), closeAppDemoTurn: async () => {},
    browserRecordingHost: null, closeBrowserRecordingTurn: async () => {},
    appObservationDeps: () => ({}), appObservationStatus: () => ({ supported: false }),
    FEISHU_PHONE_TOOLS: ['feishu_phone_targets', 'feishu_phone_notify'], feishuPhoneForBot: () => undefined,
    // Owner-service adapters are outside this API-routing fixture; no host,
    // credentials or outbound authorization is constructed or validated here.
    appConnectionsForBot: () => undefined, outboundForRun: () => undefined,
    // Desktop API routing has no physical hardware turn or speech runtime.
    hardwareRuntime: null, desktopPluginHost: null, superbotEnabled: () => false, botActivityHost: null,
    androidPhoneDeps: () => ({}), androidPhoneTurns: new Map(), closeAndroidPhoneTurn: async () => {},
    bindAndroidPhoneTurn: () => ({ invoke: async () => { throw new Error('Phone tools outside routing fixture'); }, close: async () => {} }),
    appObservationPrompt: () => [], appObservationHistory: () => [], appRecordingHistory: () => [],
    desktopCompanion:null, companionOutcomes:new Map(), organization: require('../src/organization'), delegation: require('../src/delegation'), handlers, handle: (name, fn) => handlers.set(name, fn), AbortController, Buffer, validBotId, crypto,
    botDirectoryContext: require('../src/bot-directory-context'), remoteExecution: null, process, assertWorkspaceDispatch, recordBotCall() {},
    fs, path, compactModelMessages, desktopConversationMessages,
    apiRuntimeContext: require('../src/harness-runtime-context').apiRuntimeContext, harnessCodingAvailable: () => false, HARNESS_CODING_TOOL_NAMES: [],
    SETTINGS_TOOL_NAMES, SUPERVISION_TOOLS, board: null, notifyAttention() {}, assertExecutionOpen() {},
    desktopRuntimeInfo: { runtimeId: 'runtime_owned_api_routing', platform: process.platform },
    ownedBrowserTaskFiles: new (require('../src/browser-task-files').BrowserTaskFiles)({
      store: globals.store, screens: globals.screens, getState: () => globals.currentState }),
    require: name => {
      // Real admission and completion modules of the saved-chat path; no stub result is injected.
      if (name === './src/delegation-guard') return require('../src/delegation-guard');
      if (name === './src/native-computer-terminal') return require('../src/native-computer-terminal');
      if (name === './src/bot-service-chat-admission') return require('../src/bot-service-chat-admission');
      if (name === './src/bot-service-desktop-completion') return require('../src/bot-service-desktop-completion');
      assert.equal(name, './package.json'); return require('../package.json');
    }, ...globals
  };
  const shared = vm.runInNewContext([appToolsDeclaration, source.slice(activityStart, activityEnd), browserFiles,
    source.slice(directoryStart, directoryEnd), source.slice(knowledgeStart, knowledgeEnd), finish, source.slice(start, end),
    '({ APP_CONNECTION_TOOLS, executionTarget, primaryInboxRequest, followupReady, followupLaunching, followupAuthorizations, followupPreflights, followupKey })'
  ].join('\n'), ctx);
  Object.assign(ctx, shared);
  const desktop = createDesktopChatRunnerDomain(ctx);
  Object.assign(ctx, desktop);
  registerMediaToolsIpc({ ctx, ipcMain: { handle: ctx.handle }, handle: ctx.handle });
  assert.equal(typeof handlers.get('llm:chat'), 'function');
  return { ...desktop, botApiSettings: ctx.botApiSettings, botHealthPlan: ctx.botHealthPlan,
    browserToolOptions: ctx.browserToolOptions, chat: handlers.get('llm:chat') };
}
async function fixture(fn, rounds = 1) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-api-routing-')));
  const requests = [], executions = [], events = [], calls = [], agentCalls = [], settingsCalls = [];
  let claudePeerInvoke;
  let beforeReply = async () => {};
  const server = http.createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw); requests.push({ url: req.url, authorization: req.headers.authorization, ...body });
    await beforeReply(body);
    if (res.destroyed) return;
    if (body.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: 'owned answer' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'owned tool answer' }, finish_reason: 'stop' }] }));
    }
  });
  // A denied loopback listen (EPERM) must fail this fixture as a reported
  // FAIL, not crash the whole file through an unhandled server 'error'.
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  let screens, coordinator;
  try {
    const base = 'http://127.0.0.1:' + server.address().port;
    const config = new Config(dir), store = new Store(dir), ledger = new ActionLedger(dir), history = new ToolHistory(dir);
    assert(config.upsertProfile({ id: 'a', baseUrl: base + '/a/v1', apiKey: 'owned-key-a', model: 'owned-default-a' }).ok);
    assert(config.upsertProfile({ id: 'b', baseUrl: base + '/b/v1', apiKey: 'owned-key-b', model: 'owned-default-b' }).ok);
    assert(config.selectProfile('a').ok);
    const bot = { id: 'owned_bot', providerId: 'b', model: '', temperature: 0.4, toolsEnabled: false, harness: 'legacy',
      messages: [{ id: 'owned_user', role: 'user', text: '只回答这个受控测试，不执行外部操作' }] };
    const currentState = { bots: [bot], primaryBotId: bot.id }, streams = new Map(), toolRuns = new Map(), screenClaims = new Map();
    assert(store.save(currentState).ok);
    coordinator = new DesktopSteering({ dir: path.join(dir, 'desktop-steering') });
    await coordinator.ready();
    const hostId = 'local_00000000-0000-4000-8000-000000000062';
    const launches = [];
    const manager = new ScreenManager({ dir, maxScreens: 1, idleMs: 25, waitMs: 1000,
      createWindow(id) {
        launches.push(id);
        const win = new EventEmitter(), wc = new EventEmitter();
        let url = '', destroyed = false, closeAck;
        const closed = new Promise(resolve => { closeAck = resolve; });
        const image = { isEmpty: () => false, getSize: () => ({ width: 1280, height: 820 }), toPNG: () => Buffer.from('OWNED_PNG') };
        image.resize = () => image;
        Object.assign(wc, { session: new EventEmitter(), getURL: () => url, getTitle: () => id,
          capturePage: async () => image, stop() {}, setWindowOpenHandler() {},
          invalidate: () => wc.emit('paint', {}, image) });
        Object.assign(win, { webContents: wc, isDestroyed: () => destroyed, hide() {}, show() {},
          loadURL: async value => { url = value; }, whenClosed: () => closed,
          destroy() { destroyed = true; win.emit('closed'); closeAck(); return closed; } });
        return win;
      } });
    screens = new BrowserScreenDriver({ manager, hostId });
    const screenRunHolds = new ScreenRunHolds(() => screens);
    let between = () => {}, nativeCalls = 0;
    const sender = { isDestroyed: () => false, send: (channel, payload) => events.push({ channel, payload }) };
    let api;
    const replaceCurrentState = next => {
      for (const row of next.bots) {
        const existing = currentState.bots.find(b => b.id === row.id);
        if (existing) { for (const key of Object.keys(existing)) if (!(key in row)) delete existing[key]; Object.assign(existing,row); }
      }
      Object.assign(currentState,{...next,bots:next.bots.map(row=>currentState.bots.find(b=>b.id===row.id)||row)});
    };
    const spec = {id:'owned-cli',name:'Owned CLI',cli:true,defaultTransport:'cli'};
    const catalog = new ExecutorCatalog({checkApi: (_input,{purpose,bot})=>purpose==='create'||!!config.effective(bot.providerId).apiKey,runtime:{CATALOG:[spec],getSpec:id=>id===spec.id?spec:null,
      detectAgents:async()=>[{id:spec.id,installed:true,path:process.execPath}]},
      resolveApiBinding:bot=>({executorId:bot.harness||'dsh',model:api.botApiSettings(bot,config.effective(bot.providerId)).model})});
    const executorDispatch = new ExecutorDispatch();
    const executorService = new ExecutorService({catalog,getState:()=>currentState,
      commitState:next=>{const saved=store.save(next);if(saved.ok)replaceCurrentState(next);return saved;},
      authorize:()=>true,checkpoint:createExecutorCheckpoint({store,dir:path.join(dir,'checkpoints')})});
    api = mainHandlers({ config, llm, store, currentState, streams, toolRuns, screenClaims, screenRunHolds,
      executorService,executorDispatch,replaceCurrentState,
      // Real owner store (no marker, no owner file) and real host for saved-chat admission.
      desktopOwnerStore: createProfileOwnerStore({ home: path.join(dir, 'profile-owner'), owner: 'desktop-steering', file: 'desktop-steering/desktop-steering.json' }),
      localBotServiceHost: createLocalBotServiceHost(),
      win: {webContents: sender}, supervisionAuthority:createSupervisionAuthority({getState:()=>currentState,commitState:next=>{Object.assign(currentState,next);return store.save(currentState);}}),
      app: { getPath: name => { assert.equal(name, 'userData'); return dir; } },
      botById: id => currentState.bots.find(value => value.id === id),
      agentPluginManager: { inspect: async request => { assert.equal(request.rootDir, path.join(dir, 'dsh')); return { revision: null, allowedTools: [] }; } },
      // This fixture verifies main routing and gateway snapshots. The real
      // settings authorization and runtime chain have their own test suites.
      settingsDependencies: (botId, scope, context) => { settingsCalls.push({ botId, scope, context }); return { settingsDescribe: async () => ({ fixture: true }), ...(context.personalClaude && claudePeerInvoke ? { claudePeerInvoke } : {}) }; },
      settingsToolEvent() {},
      desktopSteering: { ready: () => coordinator.ready(), snapshot: () => coordinator.snapshot(),
        createBotServicePort: options => coordinator.createBotServicePort(options),
        start: (metadata, executor) => coordinator.start(JSON.parse(JSON.stringify(metadata)), executor),
        steer: (metadata, executor) => coordinator.steer(JSON.parse(JSON.stringify(metadata)), executor) },
      recordBotCall: (botId, source) => calls.push({ botId, source }),
      // Observe the current main activity boundary; durable ledger persistence
      // has its own tests. The real withBotActivity wrapper above is executed.
      botActivityHost: { run: (input, execute) => { calls.push({ botId: input.bot.id, source: input.source }); return execute(); } },
      executions: new class extends Set {
        add(promise) { executions.push(promise); return super.add(promise); }
      }(),
      agents: { ...require('../src/agents'), getSpec: id => id === spec.id ? spec : null },
      actionLedger: ledger, toolHistory: history, contractForMessage,
      checkActionCompletion: async () => ({ status: 'not-required' }),
      agentDriver: { describeAgentDriver: () => ({ id: 'legacy', version: 'owned', adapterVersion: 'owned' }) },
      executionHost: { requireCapability() {}, describe: () => ({ id: hostId }),
        runNativeTask: async opts => {
          assert.equal(opts.botId, bot.id);
          assert.equal(opts.transport, 'cli');
          assert.equal(opts.spec.id, spec.id);
          opts.beforeExecute();
          nativeCalls++;
          return { text: 'owned native completion' };
        },
        runAgentTask: async opts => {
          agentCalls.push(opts);
          for (let i = 0; i < rounds; i++) {
            // Tool execution supplies a screen guard; plain no-tool Harness chat does not.
            if (opts.beforeModel) await opts.beforeModel({ messages: opts.messages, signal: opts.signal });
            await opts.callModel({ messages: opts.messages, tools: [], signal: opts.signal });
            if (i === 0) between();
          }
          return { stop: 'done', text: 'owned complete', usage: null, steps: rounds };
        } },
      screens,
      desktopTools: { depsFor: () => ({}), assertScope() {},
        guardMemoryOutput: (id, text) => new (require('../src/desktop-tools').DesktopTools)({ store }).guardMemoryOutput(id, text) },
      toolLib: require('../src/tools'), sendWorkbench() {}, requestToolPermission() { throw new Error('No permission needed by fixture'); },
    });
    // The production handler now acknowledges a durable queued turn. These
    // model-routing tests observe its actual published terminal/error instead
    // of mistaking that immediate acknowledgement for model completion.
    const wait = async () => {
      let count = -1;
      while (count !== executions.length) { count = executions.length; await Promise.allSettled(executions); }
    };
    let requestNumber = 0;
    const chat = async (event, request) => {
      const attempt = ++requestNumber, streamId = request.streamId + '_' + attempt, beforeNative = nativeCalls;
      const latestUser = request.messages.slice().reverse().find(message => message.role === 'user');
      const source = { id: 'owned_chat_user_' + attempt, role: 'user', text: latestUser.content, ts: Date.now() };
      bot.messages.push(source); assert(store.save(currentState).ok);
      const ack = await api.chat(event, { ...request, streamId, sourceMessageId: source.id });
      await wait();
      const failed = events.find(event => event.channel === 'llm:error' && event.payload.streamId === streamId);
      if (failed) throw Object.assign(new Error(failed.payload.message), { code: failed.payload.code });
      return { ...ack, native: nativeCalls > beforeNative };
    };
    const f = { ...api, bot, config, store, ledger, history, currentState, streams, requests, events, calls, agentCalls, settingsCalls, sender, screens, manager, launches, screenRunHolds,
      event: { sender }, executions, base, setBetween: fn => { between = fn; }, nativeCalls: () => nativeCalls,
      setBeforeReply: fn => { beforeReply = fn; },
      enableClaudePeer: invoke => { claudePeerInvoke = invoke; },
      chat, wait };
    await fn(f);
  } finally {
    if (coordinator) await coordinator.close();
    if (screens) await screens.shutdown();
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
async function run() {
  const results = [];
  const check = async (name, fn, rounds) => {
    try { await fixture(fn, rounds); results.push('PASS | API模型归属：' + name); }
    catch (error) { results.push('FAIL | API模型归属：' + name + ' → ' + error.stack); }
  };
  await check('工具与健康继承同一命名连接模型，真实HTTP、审计和完成回复一致', async f => {
    f.bot.toolsEnabled = true;
    const plan = f.botHealthPlan(f.bot);
    const result = f.runDesktopToolChat(f.event, 'owned_tools_inherit', { messages: [{ role: 'user', content: 'owned prompt' }] }, f.bot, f.config.effective(f.bot.providerId));
    assert(result.ok); await f.wait();
    assert.equal(f.requests.length, 1); assert.equal(f.requests[0].model, plan.identity.model);
    assert.equal(f.requests[0].model, 'owned-default-b'); assert.equal(f.requests[0].temperature, 0.4);
    assert.equal(f.requests[0].url, '/b/v1/chat/completions'); assert.equal(f.requests[0].authorization, 'Bearer owned-key-b');
    assert.equal(f.history.data.runs[0].model, 'owned-default-b');
    assert.equal(f.events.find(e => e.channel === 'llm:done').payload.model, 'owned-default-b');
    assert.equal(f.bot.messages.find(m => m.kind === 'tool-run').model, 'owned-default-b');
  });
  await check('普通聊天继承已保存连接，忽略renderer提供的模型、温度与provider', async f => {
    assert((await f.chat(f.event, { streamId: 'owned_plain_inherit', botId: f.bot.id, model: 'renderer-wrong',
      temperature: 1.9, providerId: 'a', agent: { id: 'forged-cli' }, messages: [{ role: 'user', content: 'owned prompt' }] })).ok);
    await f.wait(); assert.equal(f.requests.length, 1);
    assert.equal(f.requests[0].model, 'owned-default-b'); assert.equal(f.requests[0].temperature, 0.4);
    assert.equal(f.requests[0].url, '/b/v1/chat/completions'); assert.equal(f.requests[0].authorization, 'Bearer owned-key-b');
    assert.equal(f.events.find(e => e.channel === 'llm:done').payload.model, 'owned-default-b'); assert.equal(f.nativeCalls(), 0);
    assert.equal(f.events.find(e => e.channel === 'llm:done').payload.text, 'owned complete');
    assert.equal(f.events.find(e => e.channel === 'llm:done').payload.outputGuard.unavailable, false);
    assert.deepEqual(f.calls, [{ botId: f.bot.id, source: 'chat' }]);
    assert.equal(f.requests[0].stream, false);
    assert.equal(f.agentCalls[0].maxSteps, 8);
    assert.deepEqual(Array.from(f.agentCalls[0].allowedTools), [...PERSONAL_SETTINGS_TOOL_NAMES, 'app_observe', 'terminal_manage', 'desktop_plugin', 'mac_computer', 'app_use', 'phone_observe', 'phone_act', 'feishu_phone_targets', 'feishu_phone_notify', 'app_connections_list', 'app_connection_call', 'outbound_deliver', 'outbound_status', ...APP_RPA_TOOL_NAMES, ...LOCAL_AGENT_TOOL_NAMES]);
    assert.equal(typeof f.agentCalls[0].deps.settingsDescribe, 'function');
    assert.equal(f.agentCalls[0].deps.appObserve, undefined, 'capture adapter remains disabled in routing fixture');
    assert.equal(f.settingsCalls[0].botId, f.bot.id); assert.equal(f.settingsCalls[0].scope.spaceId, null);
    assert.equal(f.settingsCalls[0].context.runId, f.agentCalls[0].context.runId);
  });
  await check('直接非主脑浏览器保留浏览器与设置能力，委派selfOnly仍只有原浏览器能力', async f => {
    f.currentState.bots.push({ id: 'fixture_primary', name: 'Fixture primary', messages: [] });
    f.currentState.primaryBotId = 'fixture_primary';
    const controller = new AbortController(), run = { id: 'owned_tool_scope', botId: f.bot.id };
    const input = { run, signal: controller.signal, actionTask: { id: 'owned_action' }, observations: new Map(), touched: new Set() };
    const direct = f.browserToolOptions(input);
    assert.deepEqual(Array.from(direct.allowedTools), [...require('../src/delegation').BROWSER_TOOLS, ...PERSONAL_SETTINGS_TOOL_NAMES, 'app_observe', 'terminal_manage', 'desktop_plugin', 'mac_computer', 'app_use', 'phone_observe', 'phone_act', 'feishu_phone_targets', 'feishu_phone_notify', 'app_connections_list', 'app_connection_call', 'outbound_deliver', 'outbound_status', ...APP_RPA_TOOL_NAMES, ...LOCAL_AGENT_TOOL_NAMES]);
    assert.deepEqual(PERSONAL_SETTINGS_TOOL_NAMES, SETTINGS_TOOL_NAMES.filter(name => !['settings_memory', 'settings_files'].includes(name)));
    assert.equal(typeof direct.deps.settingsDescribe, 'function');
    assert.equal(direct.deps.appObserve, undefined, 'capture adapter remains disabled in routing fixture');
    const calls = f.settingsCalls.length, delegated = f.browserToolOptions({ ...input, selfOnly: true });
    assert.deepEqual(Array.from(delegated.allowedTools), require('../src/delegation').BROWSER_TOOLS);
    assert.equal(delegated.deps.settingsDescribe, undefined);
    assert.equal(delegated.allowedTools.includes('desktop_plugin'), false, 'delegated workers never inherit desktop plugin capability');
    assert.equal(f.settingsCalls.length, calls, 'delegated workers do not bind settings adapters');
  });
  await check('仅直接个人聊天获得宿主提供的 Claude 协作，主 Bot、普通 Bot 和子任务各自校验', async f => {
    const controller = new AbortController(), run = { id:'owned_peer',botId:f.bot.id };
    const input = {run,signal:controller.signal,actionTask:{id:'owned_action'},observations:new Map(),touched:new Set()};
    const invoke = async () => { throw Error('This test only enumerates capabilities'); };
    f.currentState.primaryBotId = f.bot.id;
    assert(!f.browserToolOptions(input).allowedTools.includes('claude_bot'));
    f.enableClaudePeer(invoke);
    assert((await f.chat(f.event,{ streamId:'owned_plain_claude',botId:f.bot.id,
      messages:[{role:'user',content:'owned test'}]})).ok);
    assert.equal(f.agentCalls[0].allowedTools.filter(tool=>tool==='claude_bot').length,1);
    assert.equal(f.agentCalls[0].deps.claudePeerInvoke,invoke);
    f.currentState.bots.push({id:'another_primary',name:'Test primary',messages:[]});
    for(const primary of [f.bot.id,'another_primary']){
      f.currentState.primaryBotId=primary;
      const direct=f.browserToolOptions(input);
      assert.equal(direct.allowedTools.filter(tool=>tool==='claude_bot').length,1);
      assert.equal(direct.deps.claudePeerInvoke,invoke);
      for (const scoped of [{...input,selfOnly:true},{...input,run:{...run,sourceTaskId:'parent'}},
        {...input,run:{...run,parentTaskId:'parent'}}]){
        const nested=f.browserToolOptions(scoped);
        assert(!nested.allowedTools.includes('claude_bot'));
        assert.equal(nested.deps.claudePeerInvoke,undefined);
      }
    }
  });
  await check('顶层工具聊天只记录一次调用，多轮真实模型请求不重复计数', async f => {
    f.bot.toolsEnabled = true;
    assert((await f.chat(f.event, { streamId: 'owned_counted_tool_chat', botId: f.bot.id,
      messages: [{ role: 'user', content: 'owned no-side-effect tool fixture' }] })).ok);
    await f.wait();
    assert.equal(f.requests.length, 2);
    assert.deepEqual(f.calls, [{ botId: f.bot.id, source: 'chat' }]);
  }, 2);
  await check('Bot明确覆盖模型优先于连接默认，健康、普通与工具请求均使用覆盖值', async f => {
    f.bot.model = 'owned-bot-override';
    assert.equal(f.botHealthPlan(f.bot).identity.model, 'owned-bot-override');
    await f.chat(f.event, { streamId: 'owned_plain_override', botId: f.bot.id, model: 'renderer-wrong', messages: [{ role: 'user', content: 'owned prompt' }] });
    await f.wait(); f.bot.toolsEnabled = true;
    f.runDesktopToolChat(f.event, 'owned_tools_override', { messages: [{ role: 'user', content: 'owned prompt' }] }, f.bot, f.config.effective(f.bot.providerId));
    await f.wait(); assert.equal(f.requests.length, 2);
    assert(f.requests.every(r => r.model === 'owned-bot-override' && r.authorization === 'Bearer owned-key-b'));
  });
  await check('工具轮次在多轮模型请求间固定模型、凭据、地址和温度，记录不受中途配置变化改写', async f => {
    f.bot.toolsEnabled = true;
    f.setBetween(() => {
      f.bot.model = 'changed-bot-model'; f.bot.temperature = 1.8;
      assert(f.config.upsertProfile({ id: 'b', baseUrl: f.base + '/changed/v1', apiKey: 'owned-key-changed', model: 'changed-profile-model' }).ok);
    });
    f.runDesktopToolChat(f.event, 'owned_tools_snapshot', { messages: [{ role: 'user', content: 'owned prompt' }] }, f.bot, f.config.effective(f.bot.providerId));
    await f.wait(); assert.equal(f.requests.length, 2);
    for (const req of f.requests) {
      assert.equal(req.model, 'owned-default-b'); assert.equal(req.temperature, 0.4);
      assert.equal(req.url, '/b/v1/chat/completions'); assert.equal(req.authorization, 'Bearer owned-key-b');
    }
    assert.equal(f.history.data.runs[0].model, 'owned-default-b');
    assert.equal(f.events.find(e => e.channel === 'llm:done').payload.model, 'owned-default-b');
    assert.equal(f.bot.messages.find(m => m.kind === 'tool-run').model, 'owned-default-b');
  }, 2);
  await check('真实main在首次模型调用前持有已有屏，模型等待期间不会回收，完成后才释放给排队Bot', async f => {
    assert.equal((await f.screens.navigate(f.bot.id, 'http://owned.test/existing')).ok, true);
    let resume;
    const response = new Promise(resolve => { resume = resolve; });
    f.setBeforeReply(() => response);
    const waitingController = new AbortController();
    let waiting;
    try {
      f.runDesktopToolChat(f.event, 'owned_screen_model_wait', { messages: [{ role: 'user', content: 'owned prompt' }] }, f.bot, f.config.effective(f.bot.providerId));
      assert.equal(f.requests.length, 0, 'hold is acquired before the first model request');
      assert.equal(f.manager.resources().holders, 1);
      assert.equal(f.screenRunHolds.byRun.size, 1);
      await until(() => f.requests.length === 1);
      waiting = f.screens.navigate('queued_bot', 'http://owned.test/queued', { actor: 'agent', signal: waitingController.signal });
      await until(() => f.manager.resources().queued === 1);
      await new Promise(resolve => setTimeout(resolve, 40));
      assert.equal(f.screens.status(f.bot.id).running, true, 'model thinking survives the idle deadline');
      assert.deepEqual(f.launches, [f.bot.id], 'pressure cannot reclaim an active main run');
      resume(); await f.wait();
      assert.equal((await waiting).ok, true);
      assert.equal(f.screenRunHolds.byRun.size, 0); assert.equal(f.manager.resources().holders, 0);
      assert.deepEqual(f.launches, [f.bot.id, 'queued_bot']);
      assert(f.events.some(event => event.channel === 'llm:done'));
    } finally {
      resume(); waitingController.abort();
      await f.wait(); if (waiting) await waiting;
    }
  });
  await check('真实main取消模型等待时释放持有，未打开屏幕的工具轮次不分配执行资源', async f => {
    f.runDesktopToolChat(f.event, 'owned_no_screen', { messages: [{ role: 'user', content: 'owned prompt' }] }, f.bot, f.config.effective(f.bot.providerId));
    await f.wait();
    assert.equal(f.manager.resources().inUse, 0); assert.equal(f.manager.resources().holders, 0);
    assert.equal(f.screenRunHolds.byRun.size, 0); assert.deepEqual(f.launches, []);
    f.bot.messages.push({ id: 'owned_cancel_user', role: 'user', text: '观察已有屏幕，取消时停止' });
    assert.equal((await f.screens.navigate(f.bot.id, 'http://owned.test/existing')).ok, true);
    let resume;
    const response = new Promise(resolve => { resume = resolve; });
    f.setBeforeReply(() => response);
    try {
      f.runDesktopToolChat(f.event, 'owned_screen_cancel', { messages: [{ role: 'user', content: 'owned prompt' }] }, f.bot, f.config.effective(f.bot.providerId));
      await until(() => f.requests.length === 2);
      assert.equal(f.manager.resources().holders, 1);
      f.streams.get('owned_screen_cancel').abort(); await f.wait();
      assert.equal(f.screenRunHolds.byRun.size, 0); assert.equal(f.manager.resources().holders, 0);
      assert.equal(f.history.data.runs.find(run => run.id === 'owned_screen_cancel').status, 'canceled');
      assert.equal(f.events.some(event => ['llm:done', 'llm:error'].includes(event.channel) && event.payload.streamId === 'owned_screen_cancel'), false);
    } finally { resume(); }
  });
  await check('缺模型或占位模型在请求与执行账目前拒绝，renderer不能补造模型', async f => {
    assert(f.config.upsertProfile({ id: 'b', model: '' }).ok);
    for (const model of ['', '   ', 'custom', {}, 0]) {
      f.bot.model = model;
      assert.throws(() => f.botHealthPlan(f.bot), error => error.code === 'EXECUTOR_BINDING_INVALID');
      assert.throws(() => f.runDesktopToolChat(f.event, 'owned_invalid_tool', {}, f.bot, f.config.effective(f.bot.providerId)), error => error.code === 'INVALID_MODEL');
      await assert.rejects(f.chat(f.event, { streamId: 'owned_invalid_plain', botId: f.bot.id, model: 'renderer-fallback', messages: [{ role: 'user', content: 'owned prompt' }] }), error => ['EXECUTOR_BINDING_INVALID', 'INVALID_MODEL'].includes(error.code));
    }
    assert.equal(f.requests.length, 0); assert.equal(f.ledger.list().length, 0); assert.equal(f.history.data.runs.length, 0);
  });
  await check('未知或无凭据连接仍拒绝，绑定CLI继续独立且不要求API模型', async f => {
    for (const providerId of ['missing', 'empty']) {
      if (providerId === 'empty') assert(f.config.upsertProfile({ id: 'empty', baseUrl: f.base + '/empty/v1', model: 'empty-model' }).ok);
      f.bot.providerId = providerId;
      await assert.rejects(f.chat(f.event, { streamId: 'owned_wrong_provider', botId: f.bot.id, messages: [{ role: 'user', content: 'owned prompt' }] }));
    }
    f.bot.agent = { id: 'owned-cli', transport: 'cli' }; f.bot.model = 'custom';
    const result = await f.chat(f.event, { streamId: 'owned_native', botId: f.bot.id, messages: [{ role: 'user', content: 'owned prompt' }] });
    assert(result.native); assert.equal(f.nativeCalls(), 1); assert.equal(f.requests.length, 0);
  });
  return results;
}
module.exports = { run };
if (require.main === module) run().then(results => { console.log(results.join('\n')); console.log((results.filter(r => r.startsWith('PASS')).length) + '/' + results.length + ' passed'); if (results.some(r => r.startsWith('FAIL'))) process.exitCode = 1; });
