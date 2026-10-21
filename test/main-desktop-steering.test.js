'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { DesktopSteering } = require('../src/desktop-steering');
const { SETTINGS_TOOL_NAMES } = require('../src/agent-settings-tools');
const { OWNER_SETTING_CHANNELS } = require('../src/agent-settings-owner-actions');
const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
function deferred() { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
const slice = (start, end) => {
  const a = source.indexOf(start), b = source.indexOf(end, a);
  assert(a >= 0 && b > a, 'real main source block exists'); return source.slice(a, b);
};
async function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-main-steering-'));
  const records = [], outputs = [], calls = [], notices = [], modelCalls = [], nativeCalls = [], agentCalls = [], settingsCalls = [], ipc = new Map(), waiters = [];
  const bot = { id: 'writer', messages: [{ id: 'source-old', role: 'user', text: 'original task' }], ...options.bot };
  const state = { bots: [bot], primaryBotId: 'writer' };
  const sender = { mainFrame: {}, isDestroyed: () => false, send: (channel, payload) => { outputs.push({ channel, ...payload }); } };
  const service = new DesktopSteering({ dir: path.join(dir, 'coord'), onEvent: record => {
    records.push(record);
    for (const item of waiters.slice()) if (item.predicate(record)) { waiters.splice(waiters.indexOf(item), 1); item.resolve(record); }
  } });
  await service.ready();
  const terminal = id => {
    const predicate = record => record.streamId === id && ['succeeded', 'failed', 'canceled', 'superseded', 'blocked'].includes(record.status);
    const found = records.find(predicate); if (found) return Promise.resolve(found);
    return new Promise(resolve => waiters.push({ predicate, resolve }));
  };
  const store = { file: path.join(dir, 'bots.json'), ensureSpace: () => path.join(dir, 'workspace'),
    save(value) { fs.writeFileSync(this.file, JSON.stringify(value)); return { ok: true }; } };
  store.save(state);
  const sandbox = {
    fs, path, crypto, Buffer, console, process, AbortController, Set, Map, SETTINGS_TOOL_NAMES, OWNER_SETTING_CHANNELS,
    ownerSettingHandlers: new Map(),
    currentState: state, store, executionClosing: false, profileWriteBlocked: false,
    unifiedProfileShutdownFence: false, inFlightWorkbenchIpc: new Set(),
    win: { isDestroyed: () => false, webContents: sender }, ipcMain: { handle: (channel, handler) => ipc.set(channel, handler) },
    streams: new Map(), toolRuns: new Map(), screenClaims: new Map(), companionOutcomes: new Map(), desktopCompanion: null,
    desktopSteering: { ready: () => service.ready(), snapshot: () => service.snapshot(),
      start: (input, executor) => service.start(JSON.parse(JSON.stringify(input)), executor),
      steer: (input, executor) => service.steer(JSON.parse(JSON.stringify(input)), executor), stop: id => service.stop(id) },
    assertExecutionOpen() {}, assertWorkspaceDispatch() {}, validBotId: id => /^[a-z]+$/.test(id),
    isNodeBot: id => state.bots.some(value => value.id === id && value.executionLocation === 'node'),
    botDirectoryContext: { prepend: messages => messages }, desktopContextOptions: () => ({}),
    recordBotCall: (...args) => calls.push(args), config: { effective: () => ({ apiKey: 'owned-fixture-key' }) },
    botApiSettings: () => ({ apiKey: 'owned-fixture-key', model: 'fixture-model' }),
    botById: id => state.bots.find(value => value.id === id),
    app: { getPath: name => { assert.equal(name, 'userData'); return dir; } },
    agentPluginManager: { inspect: async request => { assert.equal(request.rootDir, path.join(dir, 'dsh')); return { revision: null, allowedTools: [] }; } },
    // This is a routing/lifecycle seam, not a settings permission-chain mock.
    settingsDependencies: (botId, scope, context) => { settingsCalls.push({ botId, scope, context }); return { settingsDescribe: async () => ({ fixture: true }) }; },
    settingsToolEvent() {},
    agentDriver: { describeAgentDriver: () => ({ id: 'fixture', version: '1', adapterVersion: '1' }) },
    organization: { isOrganizationTurn: () => false, instructions: () => '', cancelDelegatedTasks() {} },
    executionTarget: () => ({}),
    executionHost: { describe: () => ({ id: 'local' }), requireCapability() {},
      runAgentTask: async request => {
        agentCalls.push(request);
        if (options.runAgentTask) return options.runAgentTask(request);
        if (request.beforeModel) await request.beforeModel({ messages: request.messages, signal: request.signal });
        const out = await request.callModel({ messages: request.messages, signal: request.signal });
        return { text: out.text, usage: null, stop: 'done' };
      },
      runNativeTask: async request => { nativeCalls.push(request); return options.runNativeTask ? options.runNativeTask(request) : { text: 'native result' }; } },
    llm: { streamChat: async () => { throw new Error('ordinary API chat must use chatOnce through the settings loop'); },
      chatOnce: async request => { modelCalls.push(request); return options.chatOnce ? options.chatOnce(request) : { text: 'new response', usage: null }; } },
    board: { list: () => options.tasks || [], live: options.live || new Map() },
    agents: { getSpec: () => ({ id: 'fixture-native' }), composePrompt: messages => JSON.stringify(messages) },
    toolHistory: { begin() {}, finish() {}, record() {}, updateUsage() {} },
    actionLedger: { open: () => ({ id: 'action-owned' }), inspect: () => ({}), finish() {} },
    contractForMessage: () => ({}), checkActionCompletion: async () => ({ status: 'confirmed' }),
    assertScreenTarget() {}, screens: { describe: () => ({ id: 'screen' }), status: () => ({ running: false }) },
    screenRunHolds: { touch() {}, release() {} }, desktopTools: { assertScope() {}, depsFor: () => ({}) },
    delegation: { BROWSER_TOOLS: [] }, toolLib: { TOOLS: require('../src/tools').TOOLS, checkAbort: signal => { if (signal?.aborted) throw Object.assign(new Error('aborted'), { code: 'ABORTED' }); } },
    sendWorkbench: (channel, payload) => outputs.push({ channel, ...payload }), requestToolPermission() {},
    notifyAttention: (...args) => notices.push(args)
  };
  vm.createContext(sandbox);
  vm.runInContext(slice('function assertExecutionOpen()', '\n// Initialized only'), sandbox);
  sandbox.ownedBrowserTaskFiles = new (require('../src/browser-task-files').BrowserTaskFiles)({
    store, screens: sandbox.screens, getState: () => state });
  vm.runInContext(slice('const browserFileRuns =', '\nconst approvals =')
    .replace('let browserTaskFiles = null;', 'let browserTaskFiles = ownedBrowserTaskFiles;'), sandbox);
  vm.runInContext(slice('function finishCompanionRun(', '\nfunction openCompanionBot('), sandbox);
  vm.runInContext(slice('function browserToolOptions(', '\nfunction runApiQueuedTask(') + '\nthis.executionSet = executions;', sandbox);
  vm.runInContext(slice('  const handle = (channel, handler)', "  handle('app:info'," ) + '\nthis.secureHandle = handle;', sandbox);
  vm.runInContext(slice("  handle('llm:chat',", "\n  handle('llm:summarize',"), sandbox);
  const event = { sender, senderFrame: sender.mainFrame };
  t.after(async () => { await service.close().catch(() => {}); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, service, sandbox, bot, store, records, outputs, calls, notices, modelCalls, nativeCalls, agentCalls, settingsCalls, ipc, event, terminal,
    request(id, extra = {}) { const latest = bot.messages.filter(message => message.role === 'user').at(-1); return { botId: bot.id,
      streamId: id, sourceMessageId: latest.id, messages: [{ role: 'user', content: latest.text }], ...extra }; },
    appendUser(id, text, save = true) { bot.messages.push({ id, role: 'user', text }); if (save) store.save(state); },
    chat(input, ownEvent = event) { return ipc.get('llm:chat')(ownEvent, input); },
    steer(input, ownEvent = event) { return ipc.get('llm:steer')(ownEvent, input); }
  };
}

test('real IPC wrapper rejects another window or subframe for chat and steering', async t => {
  const f = await fixture(t);
  for (const name of ['llm:chat', 'llm:steer']) {
    assert.throws(() => f.ipc.get(name)({ sender: {}, senderFrame: {} }, f.request('untrusted')), /拒绝非工作台/);
    assert.throws(() => f.ipc.get(name)({ sender: f.event.sender, senderFrame: {} }, f.request('subframe')), /拒绝非工作台/);
  }
  assert.equal(f.service.snapshot().records.length, 0);
});

test('real IPC wrapper refuses chat and stop after the archive admission fence closes', async t => {
  const f = await fixture(t);
  f.sandbox.unifiedProfileShutdownFence = true;
  f.sandbox.executionClosing = true;
  for (const name of ['llm:chat', 'llm:steer', 'llm:abort']) {
    assert.throws(() => f.ipc.get(name)(f.event, f.request('fenced')), { code: 'APP_SHUTTING_DOWN' });
  }
  assert.equal(f.modelCalls.length, 0);
  assert.equal(f.sandbox.inFlightWorkbenchIpc.size, 0);
});

test('real source gate requires persisted latest user and rejects substituted model content before old abort', async t => {
  const gate = deferred(), entered = deferred();
  const f = await fixture(t, { chatOnce: async () => { entered.resolve(); return gate.promise; } });
  await f.chat(f.request('old')); await entered.promise;
  const oldController = f.sandbox.streams.get('old');
  f.appendUser('correction', 'change direction', false);
  await assert.rejects(f.steer(f.request('new', { expectedStreamId: 'old' })), { code: 'TASK_SOURCE_REQUIRED' });
  assert.equal(oldController.signal.aborted, false);
  f.store.save(f.sandbox.currentState);
  await assert.rejects(f.steer(f.request('new', { expectedStreamId: 'old', messages: [{ role: 'user', content: 'forged instruction' }] })), { code: 'TASK_SOURCE_REQUIRED' });
  await assert.rejects(f.steer(f.request('new', { sourceMessageId: 'source-old', expectedStreamId: 'old' })), { code: 'TASK_SOURCE_REQUIRED' });
  await assert.rejects(f.steer(f.request('new', { expectedStreamId: 'wrong-old' })), { code: 'DESKTOP_EXPECTED_STREAM_MISMATCH' });
  assert.equal(oldController.signal.aborted, false); gate.resolve({ text: 'old result' }); await f.terminal('old');
});

test('actual API execution stays active beyond immediate ack and its late old model result cannot publish after correction', async t => {
  const gate = deferred(), entered = deferred(); let count = 0;
  const f = await fixture(t, { chatOnce: async () => { if (++count === 1) { entered.resolve(); return gate.promise; } return { text: 'corrected result' }; } });
  const ack = await f.chat(f.request('api-old')); assert.equal(ack.ok, true); await entered.promise;
  const oldController = f.sandbox.streams.get('api-old');
  assert(oldController.execution instanceof Promise || typeof oldController.execution?.then === 'function');
  f.appendUser('api-source-new', 'please change direction');
  const correction = await f.steer(f.request('api-new', { expectedStreamId: 'api-old' }));
  assert.equal(correction.status, 'queued'); assert.equal(count, 1);
  assert.equal(f.modelCalls[0].onDelta, undefined, 'chatOnce never installs an unguarded streaming delta callback');
  assert.equal(f.sandbox.desktopTurnCanPublish(oldController), false);
  assert.equal(f.agentCalls[0].maxSteps, 8);
  assert.deepEqual(Array.from(f.agentCalls[0].allowedTools), SETTINGS_TOOL_NAMES);
  assert.equal(typeof f.agentCalls[0].deps.settingsDescribe, 'function');
  const disk = JSON.parse(fs.readFileSync(path.join(f.dir, 'coord', 'desktop-steering.json')));
  assert.equal(disk.records[1].sourceMessageId, 'api-source-new'); assert.equal(f.bot.messages.at(-1).kind, 'steering-user');
  gate.resolve({ text: 'late old success' });
  assert.equal((await f.terminal('api-old')).status, 'superseded'); assert.equal((await f.terminal('api-new')).status, 'succeeded');
  assert.equal(count, 2); assert.equal(f.outputs.some(output => output.channel === 'llm:done' && output.streamId === 'api-old'), false);
  assert.equal(f.outputs.some(output => output.channel === 'llm:error' && output.streamId === 'api-old'), false);
  assert.equal(f.outputs.find(output => output.channel === 'llm:done' && output.streamId === 'api-new').text, 'corrected result');
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.notices.map(args => [...args]), [['completed', 'writer', 'api-new']]);
});

test('actual tool entry guards beforeModel and never persists delayed superseded success; claim waits for tracked tool', async t => {
  const first = deferred(), tool = deferred(), entered = deferred(); let count = 0, oldOptions;
  const f = await fixture(t, { bot: { toolsEnabled: true }, runAgentTask: async request => {
    if (++count === 1) { oldOptions = request; request.trackDependency(tool.promise); entered.resolve(); return first.promise; }
    return { text: 'new tool result', stop: 'done' };
  } });
  await f.chat(f.request('tool-old')); await entered.promise;
  f.appendUser('tool-source-new', 'new tool direction');
  await f.steer(f.request('tool-new', { expectedStreamId: 'tool-old' }));
  await assert.rejects(oldOptions.beforeModel({ messages: [], signal: oldOptions.signal }), { code: 'ABORTED' });
  first.resolve({ text: 'old tool result', stop: 'done' }); await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.sandbox.screenClaims.get('writer'), 'tool-old'); assert.equal(count, 1);
  tool.resolve(); await f.terminal('tool-old'); await f.terminal('tool-new');
  assert.equal(f.bot.messages.some(message => message.runId === 'tool-old'), false);
  assert.equal(f.bot.messages.find(message => message.runId === 'tool-new').text, 'new tool result');
  assert.equal(f.outputs.some(output => output.channel === 'llm:done' && output.streamId === 'tool-old'), false);
});

test('actual native entry suppresses stale delta/status/done and waits for the real CLI promise', async t => {
  const gate = deferred(), entered = deferred(); let count = 0;
  const f = await fixture(t, { bot: { agent: { id: 'fixture-native' } }, runNativeTask: async () => {
    if (++count === 1) { entered.resolve(); return gate.promise; } return { text: 'new native result' };
  } });
  await f.chat(f.request('native-old')); await entered.promise;
  f.appendUser('native-source-new', 'native correction'); await f.steer(f.request('native-new', { expectedStreamId: 'native-old' }));
  f.nativeCalls[0].onDelta('old native delta'); f.nativeCalls[0].onStatus('old native status');
  assert.equal(count, 1); gate.resolve({ text: 'old native success' }); await f.terminal('native-new');
  assert.equal(f.outputs.some(output => output.streamId === 'native-old'), false);
  assert.equal(f.outputs.find(output => output.channel === 'llm:done' && output.streamId === 'native-new').text, 'new native result');
  assert.deepEqual(f.notices.map(args => [...args]), [['completed', 'writer', 'native-new']]);
});

test('actual abort IPC awaits tracked dependency exit and reports cleanup failure as unconfirmed', async t => {
  const gate = deferred(), entered = deferred(); let stopped = false;
  const f = await fixture(t, { bot: { agent: { id: 'fixture-native' } }, runNativeTask: async () => { entered.resolve(); return gate.promise; } });
  await f.chat(f.request('stop-native')); await entered.promise;
  const canceled = deferred(); f.nativeCalls[0].signal.addEventListener('abort', canceled.resolve, { once: true });
  const stopping = f.ipc.get('llm:abort')(f.event, 'stop-native').then(result => { stopped = true; return result; });
  await canceled.promise; assert.equal(stopped, false);
  gate.reject(Object.assign(new Error('cannot confirm child stopped'), { code: 'AGENT_CLEANUP_FAILED' }));
  const result = await stopping; assert.equal(result.ok, false); assert.equal(result.code, 'AGENT_CLEANUP_FAILED');
  assert.equal((await f.terminal('stop-native')).status, 'blocked');
  assert.equal(f.notices.length, 0, 'intentional stop does not send a failure notification');
});

test('Node steering and undrained delegated children are explicitly refused while preserving correction', async t => {
  const node = await fixture(t, { bot: { executionLocation: 'node' } });
  const unsupported = await node.steer(node.request('node-steer', { expectedStreamId: 'node-old' }));
  assert.equal(unsupported.ok, false); assert.equal(unsupported.code, 'STEERING_LOCAL_ONLY');
  const gate = deferred(), entered = deferred(), tasks = [];
  const f = await fixture(t, { tasks, chatOnce: async () => { entered.resolve(); return gate.promise; } });
  await f.chat(f.request('parent')); await entered.promise;
  tasks.push({ id: 'child', parentRunId: 'parent', status: 'canceled', remoteCancelPending: true });
  f.appendUser('child-correction', 'change child task direction');
  const result = await f.steer(f.request('replacement', { expectedStreamId: 'parent' }));
  assert.equal(result.ok, false); assert.equal(result.code, 'STEERING_CHILD_DRAIN_REQUIRED');
  assert.equal(f.sandbox.streams.get('parent').signal.aborted, false);
  assert.equal(JSON.parse(fs.readFileSync(f.store.file)).bots[0].messages.at(-1).id, 'child-correction');
  tasks.length = 0; gate.resolve({ text: 'parent result' }); await f.terminal('parent');
});

test('main correction-marker save failure and queued-journal failure both leave original execution current', async t => {
  const gate = deferred(), entered = deferred();
  const f = await fixture(t, { chatOnce: async () => { entered.resolve(); return gate.promise; } });
  await f.chat(f.request('save-parent')); await entered.promise;
  const controller = f.sandbox.streams.get('save-parent');
  f.appendUser('save-correction', 'durable correction');
  const save = f.store.save;
  f.store.save = () => ({ ok: false, message: 'owned disk failure' });
  await assert.rejects(f.steer(f.request('save-next', { expectedStreamId: 'save-parent' })), { code: 'TASK_SOURCE_SAVE_FAILED' });
  assert.equal(controller.signal.aborted, false); assert.equal(controller.isCurrent(), true); assert.equal(f.bot.messages.at(-1).kind, undefined);
  f.store.save = save;
  const journal = path.join(f.dir, 'coord', 'desktop-steering.json'), backup = journal + '.owned-backup';
  fs.renameSync(journal, backup); fs.mkdirSync(journal);
  await assert.rejects(f.steer(f.request('save-next', { expectedStreamId: 'save-parent' })), { code: 'DESKTOP_JOURNAL_WRITE_FAILED' });
  assert.equal(controller.signal.aborted, false); assert.equal(controller.isCurrent(), true);
  assert.equal(f.service.snapshot().records.length, 1);
  fs.rmdirSync(journal); fs.renameSync(backup, journal); gate.resolve({ text: 'still current parent' }); await f.terminal('save-parent');
});

test('child appearing while the old executor drains blocks the replacement before any new model starts', async t => {
  const gate = deferred(), entered = deferred(), tasks = []; let count = 0;
  const f = await fixture(t, { tasks, chatOnce: async () => { count++; entered.resolve(); return gate.promise; } });
  await f.chat(f.request('late-parent')); await entered.promise;
  f.appendUser('late-correction', 'new parent direction');
  assert.equal((await f.steer(f.request('late-next', { expectedStreamId: 'late-parent' }))).ok, true);
  tasks.push({ id: 'late-child', parentRunId: 'late-parent', status: 'running' });
  gate.resolve({ text: 'late parent result' });
  assert.equal((await f.terminal('late-next')).status, 'blocked'); assert.equal(count, 1);
  assert.equal(f.outputs.some(output => output.channel === 'llm:done' && output.streamId === 'late-next'), false);
  await assert.rejects(f.chat(f.request('cannot-bypass')), { code: 'DESKTOP_LANE_BLOCKED' });
});

test('host directly tracks the underlying model even if a private harness returns before that model settles', async t => {
  const gate = deferred(), entered = deferred(); let count = 0;
  const f = await fixture(t, { chatOnce: async () => { if (++count === 1) { entered.resolve(); return gate.promise; } return { text: 'new bridge result' }; },
    runAgentTask: async request => {
      const pending = request.callModel({ messages: request.messages, signal: request.signal });
      pending.catch(() => {});
      if (count === 1) throw Object.assign(new Error('private model bridge timed out'), { code: 'MODEL_TIMEOUT' });
      const out = await pending; return { text: out.text, stop: 'done' };
    } });
  await f.chat(f.request('bridge-old')); await entered.promise;
  f.appendUser('bridge-correction', 'new bridge direction');
  await f.steer(f.request('bridge-new', { expectedStreamId: 'bridge-old' }));
  assert.equal(count, 1); assert.equal(f.modelCalls[0].onDelta, undefined);
  await assert.rejects(async () => f.agentCalls[0].beforeModel(), { code: 'ABORTED' });
  assert.equal(f.outputs.some(output => output.text === 'late bridge delta'), false);
  gate.resolve({ text: 'old bridge eventually settled' });
  assert.equal((await f.terminal('bridge-new')).status, 'succeeded'); assert.equal(count, 2);
});

test('actual task notification reads the post-delivery record so a result-write failure is blocked', () => {
  const full = { id: 'owned-task', botId: 'writer', status: 'done', resultPending: false }, notices = [];
  const sandbox = { board: { get: () => full, save() {} },
    ingestTaskResult() { throw new Error('owned result-write failure'); },
    tasksLib: { publicTask: task => ({ ...task }) }, console: { warn() {} }, win: null,
    notifyAttention: (...args) => notices.push(args) };
  vm.createContext(sandbox);
  vm.runInContext(slice('function deliverTaskResult(', '\nfunction clipText('), sandbox);
  const block = slice('    notify: (task, extra) => {', '\n    runner: (task, ctx) => {').trim();
  vm.runInContext('this.notifyTask = ' + block.slice('notify: '.length).replace(/,$/, ''), sandbox);
  sandbox.notifyTask({ ...full }, { final: true });
  assert.equal(full.resultPending, true); assert.equal(notices.length, 1); assert.equal(notices[0][0], 'blocked');
  full.status = 'canceled'; sandbox.notifyTask({ ...full }, { final: true });
  assert.equal(notices.length, 1, 'intentional cancellation remains quiet even when its result needs saving');
  full.status = 'interrupted'; sandbox.notifyTask({ ...full }, { final: true });
  assert.equal(notices.length, 2); assert.equal(notices[1][0], 'blocked');
});

test('abort before dispatch returns the explicit stream-not-found code for the pending UI snapshot', async t => {
  const f = await fixture(t);
  const result = await f.ipc.get('llm:abort')(f.event, 'not-dispatched');
  assert.equal(result.ok, false); assert.equal(result.code, 'STREAM_NOT_FOUND');
});

test('current desktop failure can notify after the workbench window closes', async t => {
  const gate = deferred(), entered = deferred();
  const f = await fixture(t, { chatOnce: async () => { entered.resolve(); return gate.promise; } });
  await f.chat(f.request('closed-window-failure')); await entered.promise;
  f.event.sender.isDestroyed = () => true;
  gate.reject(Object.assign(new Error('owned model failure'), { code: 'MODEL_UNAVAILABLE' }));
  await f.terminal('closed-window-failure');
  assert.deepEqual(f.notices.map(args => [...args]), [['failed', 'writer', 'closed-window-failure']]);
  assert.equal(f.outputs.length, 0);
});

for (const outcome of ['succeeded', 'failed']) {
  test('managed ' + outcome + ' UI terminal waits for tracked physical dependencies, then permits an ordinary next chat', async t => {
    const held = deferred(), returned = deferred(); let calls = 0;
    const f = await fixture(t, { runAgentTask: async request => {
      if (++calls === 1) {
        request.trackDependency(held.promise); returned.resolve();
        if (outcome === 'failed') throw Object.assign(new Error('owned model business failure'), { code: 'OWNED_FAILURE' });
      }
      return { text: 'owned completed output', stop: 'done' };
    } });
    try {
      await f.chat(f.request('held-' + outcome)); await returned.promise; await new Promise(resolve => setImmediate(resolve));
      assert.equal(f.service.snapshot().lanes[0].activeStreamId, 'held-' + outcome);
      assert.equal(f.outputs.filter(output => ['llm:done', 'llm:error'].includes(output.channel)).length, 0, 'frontend keeps its pending turn until physical exit');
      assert.equal(f.notices.length, 0);
      held.resolve(); assert.equal((await f.terminal('held-' + outcome)).status, outcome);
      const terminal = f.outputs.filter(output => ['llm:done', 'llm:error'].includes(output.channel));
      assert.equal(terminal.length, 1); assert.equal(terminal[0].channel, outcome === 'succeeded' ? 'llm:done' : 'llm:error');
      f.appendUser('next-after-' + outcome, 'next ordinary task');
      assert.equal((await f.chat(f.request('ordinary-after-' + outcome))).ok, true);
      assert.equal((await f.terminal('ordinary-after-' + outcome)).status, 'succeeded');
    } finally { held.resolve(); }
  });
}
