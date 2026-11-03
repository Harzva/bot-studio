'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const { ExecutorCatalog } = require('../src/executor-catalog');
const { ExecutorService } = require('../src/executor-service');
const { ExecutorDispatch } = require('../src/executor-dispatch');
const { executeAguiTurn } = require('../src/agui-host');
const { HardwareChat } = require('../src/hardware-chat');
const { projectAguiCompletion } = require('../src/agui-conversation');
const tasksLib = require('../src/tasks');
const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
const slice = (start, end) => { const at = source.indexOf(start); assert(at >= 0); const to = source.indexOf(end, at + start.length); assert(to > at); return source.slice(at, to); };
function fixture(run) {
  const row = { id: '0123456789abcdef', revision: 2, enabled: true, name: 'External', endpoint: 'http://127.0.0.1/run' };
  const binding = { schema: 1, executorId: 'agui:' + row.id, transport: 'agui', model: '', connectionId: row.id, connectionRevision: 2, generation: 3, revision: 0 };
  const state = { bots: [{ id: 'writer', harness: binding.executorId, agent: null, model: '', providerId: '', executorBinding: binding,
    persona: 'PRIVATE-PERSONA', memory: { profile: 'PRIVATE-MEMORY' }, messages: [{ role: 'user', text: 'OLD-NATIVE-PRIVATE' }, { id: 'source', role: 'user', text: 'persisted instruction' }] }] };
  const outputs = [], requests = [], events = [], dispatch = new ExecutorDispatch();
  const catalog = new ExecutorCatalog({ listAguiConnections: () => [row], resolveAguiConnection: () => row });
  const connections = { resolve: (id, revision) => { connections.assertCurrent(id, revision); return row; },
    assertCurrent(id, revision) { if (!row.enabled || row.id !== id || row.revision !== revision) throw Object.assign(new Error('changed'), { code: 'AGUI_CONNECTION_CHANGED' }); } };
  const context = { Buffer, crypto: require('node:crypto'), currentState: state, hardwareRuntime: null, executorDispatch: dispatch, aguiConnections: connections,
    superbotEnabled: () => false,
    withBotActivity: (_options, execute) => execute(),
    validBotId: () => true, assertWorkspaceDispatch() {}, desktopChatSource: bot => bot.messages.at(-1),
    botById: id => context.currentState.bots.find(bot => bot.id === id), isNodeBot: () => false, streams: new Map(),
    desktopChildDrainRequired: () => false, recordBotCall() {}, jevAdvice: () => ({ observeMessage() {} }),
    assertDesktopTurn(controller) { if (controller.signal.aborted) throw Object.assign(new Error('stopped'), { code: 'ABORTED' }); },
    desktopTurnCanPublish: controller => !controller.signal.aborted,
    companionOutcomes: new Map(), desktopCompanion: null, supervisor: null,
    stageDesktopTerminal(_event, controller, channel, payload, notificationKind) { controller.desktopTerminal = { channel, payload, notificationKind }; },
    publishDesktopCompletion(_event, controller, result) { outputs.push({ terminal: controller.desktopTerminal, result }); },
    store: { save: () => ({ ok: true }) }, replaceCurrentState: next => { context.currentState = next; },
    trackExecution: promise => { events.push(promise); promise.catch(() => {}); return promise; },
    executeAguiTurn: options => executeAguiTurn({ ...options, run: async request => {
      requests.push(request); request.onDelta?.('streamed');
      return run ? run(request, context, row) : { text: 'confirmed answer', completion: { status: 'confirmed' }, agui: { runId: request.runId, threadId: request.threadId, outcome: 'success' } };
    } }),
    desktopSteering: { ready: async () => {}, snapshot: () => ({ records: [] }),
      async start(_request, execute) {
        const turn = { controller: new AbortController(), isCurrent: () => true, drainDependencies: async () => {} };
        const completion = Promise.resolve().then(() => execute(turn)).then(() => ({ status: 'succeeded' }), () => ({ status: 'failed' }));
        return { status: 'running', completion };
      } }
  };
  context.executorService = new ExecutorService({ catalog, getState: () => context.currentState,
    commitState: next => { context.currentState = next; return { ok: true }; }, authorize: () => true,
    checkpoint: () => ({}), isBusy: id => [...context.streams.values()].some(controller => controller.botId === id), projectCompletion: projectAguiCompletion });
  vm.createContext(context);
  vm.runInContext(slice('function assertHardwareAdmission(', 'function stageDesktopTerminal(') + slice('async function stopDesktopChat(', 'function registerIpc(') + slice('function finishCompanionRun(', 'function openCompanionBot(') + slice('function launchAguiDesktopChat(', 'async function acceptDesktopChat(') + slice('async function acceptDesktopChat(', 'function runLocalQueuedTask('), context);
  return { context, outputs, requests, row, connections, events, event: { sender: { isDestroyed: () => false, send: (channel, payload) => outputs.push({ channel, payload }) } },
    request: extra => ({ botId: 'writer', streamId: 'chat-owned', sourceMessageId: 'source', messages: [{ role: 'system', content: 'UNTRUSTED-CONTEXT' }, { role: 'user', content: 'persisted instruction' }], ...extra }),
    async settle() { for (let i = 0; i < 8; i++) { const batch = [...events]; await Promise.allSettled(batch); if (events.length === batch.length) break; } } };
}

function hardwareInput(x) {
  const deltas = [], marks = [], speechStops = [];
  const chat = new HardwareChat({ getTarget: () => x.context.botById('writer'), send: () => true, onReply: async () => ({ ok: true }) });
  const delta = chat.delta.bind(chat), mark = chat.markExecution.bind(chat);
  chat.delta = (id, text) => { deltas.push({ id, text }); return delta(id, text); };
  chat.markExecution = id => { marks.push(id); return mark(id); };
  x.context.hardwareRuntime = { chat, voice: { cancelSpeech: () => speechStops.push('cancel') } };
  const ticket = chat.issue({ deviceId: 'device', sessionId: 'session', generation: 2, revision: 3, turnEpoch: 4, text: 'persisted instruction' });
  assert(ticket);
  return { chat, ticket, deltas, marks, speechStops };
}

test('hardware AG-UI admission marks the exact execution before transport and publishes deltas through the unified hardware owner', async () => {
  let input;
  const x = fixture(async (request, context) => {
    const run = context.hardwareRuntime.chat.runFor(request.runId);
    assert.equal(run.id, input.ticket); assert.equal(run.executionStarted, true); request.guard();
    return { text: 'hardware confirmed answer', completion: { status: 'confirmed' }, agui: { runId: request.runId, threadId: request.threadId, outcome: 'success' } };
  });
  input = hardwareInput(x);
  await x.context.acceptDesktopChat(x.event, x.request({ hardwareTicketId: input.ticket })); await x.settle();
  assert.deepEqual(input.marks, ['chat-owned']); assert.deepEqual(input.deltas, [{ id: 'chat-owned', text: 'streamed' }]);
  assert(x.outputs.some(output => output.channel === 'llm:delta' && output.payload.text === 'streamed'));
  assert.equal(x.context.botById('writer').aguiConversation.messages.at(-1).content, 'hardware confirmed answer');
});

test('hardware AG-UI revocation during the first readiness await cannot register an executor or call transport', async () => {
  const x = fixture(), input = hardwareInput(x); let release, entered, starts = 0;
  const held = new Promise(resolve => { release = resolve; }), ready = new Promise(resolve => { entered = resolve; });
  x.context.desktopSteering.ready = () => { entered(); return held; };
  const start = x.context.desktopSteering.start;
  x.context.desktopSteering.start = (...args) => { starts++; return start(...args); };
  const accepting = x.context.acceptDesktopChat(x.event, x.request({ hardwareTicketId: input.ticket })); await ready;
  const revoked = input.chat.invalidate(); assert.deepEqual(revoked.streamIds, ['chat-owned']);
  release(); await assert.rejects(accepting, { code: 'HARDWARE_TICKET_STALE' });
  assert.equal(starts, 0); assert.equal(x.requests.length, 0); assert.deepEqual(input.marks, []);
});

test('hardware AG-UI revocation after executor lease grant cannot enter its queued launch callback', async () => {
  const x = fixture(), input = hardwareInput(x); let entered, release;
  const granted = new Promise(resolve => { entered = resolve; }), held = new Promise(resolve => { release = resolve; });
  const withLease = x.context.executorDispatch.withLease.bind(x.context.executorDispatch);
  x.context.executorDispatch.withLease = (lease, callback) => withLease(lease, async () => { entered(); await held; return callback(); });
  await x.context.acceptDesktopChat(x.event, x.request({ hardwareTicketId: input.ticket })); await granted;
  input.chat.invalidate(); release(); await x.settle();
  assert.equal(x.requests.length, 0); assert.deepEqual(input.marks, []);
  assert.equal(x.context.botById('writer').aguiConversation, undefined);
});

test('AG-UI transport guard rejects revoked hardware after launch before any completion can commit', async () => {
  let input, rejected = false;
  const x = fixture(async (request, context) => {
    assert.equal(context.streams.get('chat-owned').signal.aborted, false);
    input.chat.invalidate();
    assert.throws(() => request.guard(), { code: 'HARDWARE_TICKET_STALE' }); rejected = true;
    return { text: 'late revoked result', completion: { status: 'confirmed' }, agui: { runId: request.runId, threadId: request.threadId, outcome: 'success' } };
  });
  input = hardwareInput(x);
  await x.context.acceptDesktopChat(x.event, x.request({ hardwareTicketId: input.ticket })); await x.settle();
  assert.equal(rejected, true); assert.equal(x.context.botById('writer').aguiConversation, undefined);
  assert.equal(x.context.botById('writer').executorState.status, 'unknown');
  assert.equal(x.outputs.at(-1).terminal.channel, 'llm:error');
});

test('public AG-UI stop awaits actual transport settlement, suppresses late deltas, and cancels only its hardware speech', async () => {
  let entered, release;
  const running = new Promise(resolve => { entered = resolve; }), held = new Promise(resolve => { release = resolve; });
  const x = fixture(async request => {
    entered(); await held; request.onDelta('late after abort');
    return { text: 'late result', completion: { status: 'confirmed' }, agui: { runId: request.runId, threadId: request.threadId, outcome: 'success' } };
  });
  const input = hardwareInput(x);
  await x.context.acceptDesktopChat(x.event, x.request({ hardwareTicketId: input.ticket })); await running;
  let stopped = false; const stop = x.context.stopDesktopChat('chat-owned').then(value => { stopped = true; return value; });
  await new Promise(resolve => setImmediate(resolve)); assert.equal(stopped, false); assert.deepEqual(input.speechStops, ['cancel']);
  assert.equal(x.context.streams.get('chat-owned').signal.aborted, true);
  release(); assert.equal((await stop).executorProof.source, 'controller-execution'); await x.settle();
  assert.equal(input.deltas.length, 1); assert.equal(x.outputs.some(output => output.channel === 'llm:delta' && output.payload.text === 'late after abort'), false);
  assert.equal(x.context.botById('writer').aguiConversation, undefined);
  await x.context.stopDesktopChat('unrelated'); assert.deepEqual(input.speechStops, ['cancel']);
});

test('desktop AG-UI uses only persisted text, publishes real deltas and commits successful scoped history', async () => {
  const x = fixture(); await x.context.acceptDesktopChat(x.event, x.request()); await x.settle();
  assert.equal(x.requests.length, 1);
  const outbound = JSON.stringify(x.requests[0].messages);
  for (const secret of ['PRIVATE', 'OLD-NATIVE', 'UNTRUSTED-CONTEXT']) assert.ok(!outbound.includes(secret));
  assert.ok(outbound.includes('persisted instruction'));
  assert.ok(x.outputs.some(output => output.channel === 'llm:delta' && output.payload.text === 'streamed'));
  const bot = x.context.botById('writer');
  assert.equal(bot.executorState.receipt.runId, 'chat-owned'); assert.equal(bot.aguiConversation.receiptRunId, 'chat-owned');
  assert.equal(bot.aguiConversation.messages.at(-1).content, 'confirmed answer');
  assert.equal(x.outputs.at(-1).terminal.channel, 'llm:done');
});

test('desktop AG-UI rejects current captures and computer use before transport or legacy context', async () => {
  for (const kind of ['computerUse', 'capture', 'recording', 'attachments']) {
    const x = fixture();
    const extra = kind === 'computerUse' ? { computerUse: 'browser' } : kind === 'attachments' ? { attach: ['private-file'] } : {};
    if (kind === 'capture') x.context.botById('writer').messages.at(-1).appObservation = { captureId: 'private' };
    if (kind === 'recording') x.context.botById('writer').messages.at(-1).appRecording = { recordingId: 'private' };
    await assert.rejects(x.context.acceptDesktopChat(x.event, x.request(extra)), { code: 'AGUI_TEXT_ONLY' });
    assert.equal(x.requests.length, 0);
  }
});

test('late desktop AG-UI completion after connection edit never commits history or success', async () => {
  const x = fixture(async (request, _context, row) => {
    row.revision++;
    return { text: 'late', completion: { status: 'confirmed' }, agui: { runId: request.runId, threadId: request.threadId, outcome: 'success' } };
  });
  await x.context.acceptDesktopChat(x.event, x.request()); await x.settle();
  const bot = x.context.botById('writer'); assert.equal(bot.executorState.status, 'unknown'); assert.equal(bot.aguiConversation, undefined);
  assert.equal(x.outputs.at(-1).terminal.channel, 'llm:error');
});

test('TaskBoard AG-UI dispatch persists a distinct text-only task and never composes private context', () => {
  const bot = { id: 'writer', name: 'Writer', harness: 'agui:0123456789abcdef', executorBinding: { executorId: 'agui:0123456789abcdef', connectionId: '0123456789abcdef', connectionRevision: 2 } };
  let handler, enqueued;
  const context = { handle: (channel, fn) => { assert.equal(channel, 'task:dispatch'); handler = fn; }, assertExecutionOpen() {},
    currentState: { bots: [bot] }, assertWorkspaceDispatch() {}, executorService: { binding: () => bot.executorBinding },
    aguiConnections: { assertCurrent() {} }, tasksLib: { ...tasksLib, newTask: input => tasksLib.newTask(JSON.parse(JSON.stringify(input))) }, executionHost: { describe: () => ({ id: 'local' }) },
    board: { enqueue: task => { enqueued = task; } } };
  vm.runInNewContext(slice('function dispatchOwnerTask(', 'function registerIpc()') +
    slice("  handle('task:dispatch',", "  handle('task:list',"), context);
  const out = handler({}, { botId: bot.id, instruction: 'just this task' });
  assert.equal(out.ok, true); assert.equal(enqueued.executorKind, 'agui'); assert.equal(enqueued.transport, 'agui');
  assert.equal(enqueued.prompt, 'just this task'); assert.deepEqual(enqueued.aguiExecution, { id: '0123456789abcdef', revision: 2 });
  assert.equal(handler({}, { botId: bot.id, instruction: 'task', mode: 'browser' }).code, 'AGUI_TEXT_ONLY');
  assert.equal(handler({}, { botId: bot.id, instruction: 'task', attach: ['private'] }).code, 'AGUI_TEXT_ONLY');
});

test('connection IPC/preload use safe views and shutdown releases connection store after execution and IPC drains', () => {
  const preload = fs.readFileSync(path.join(__dirname, '../preload.js'), 'utf8');
  assert.match(preload, /aguiConnectionsStatus:.*'agui-connections:status'/);
  assert.match(preload, /aguiConnectionsAction:.*'agui-connections:action'/);
  assert.match(source, /directory: path\.join\(app\.getPath\('userData'\), 'agui-connections'\)/);
  const close = source.indexOf('if (aguiConnections) await aguiConnections.close();');
  assert.ok(close > source.indexOf('await Promise.allSettled(Array.from(executions))'));
  assert.ok(close > source.indexOf('await Promise.race([drainWorkbenchIpc()'));
  assert.ok(close < source.indexOf('await archiveUnifiedProfileOnClose({ home:'));
});

test('TaskBoard AG-UI runner sends instruction and task identity only, refusing a stale descriptor', async () => {
  const descriptor = { id: '0123456789abcdef', revision: 2 }, bot = { id: 'writer' };
  const lease = { binding: { connectionId: descriptor.id, connectionRevision: 2 } };
  let call;
  const context = { tasksLib, botById: () => bot, executorDispatch: { current: () => lease }, aguiConnections: {}, assertTaskBot() {},
    executeAguiTurn: async options => { call = options; return { text: 'done' }; } };
  vm.runInNewContext(slice('function runLocalQueuedTask(task, ctx) {', 'function runApiQueuedTask('), context);
  const task = { id: 'task-one', botId: bot.id, executorKind: 'agui', transport: 'agui', aguiExecution: descriptor,
    instruction: 'this instruction', prompt: 'PRIVATE-CONTEXT-MUST-NOT-SEND', model: '', agentId: '', attach: [] };
  await context.runLocalQueuedTask(task, { signal: new AbortController().signal });
  assert.equal(call.text, task.instruction); assert.equal(call.taskId, task.id); assert.equal(call.prompt, undefined);
  assert.throws(() => context.runLocalQueuedTask({ ...task, aguiExecution: { ...descriptor, revision: 1 } }, {}), { code: 'EXECUTOR_BINDING_CHANGED' });
});

test('unsupported API, health, terminal and unified paths explicitly reject AG-UI before fallback', () => {
  const bot = { id: 'writer', harness: 'agui:0123456789abcdef' };
  const context = {};
  vm.runInNewContext(slice('function botApiSettings(', 'function currentApiDispatch(') + slice('function currentApiDispatch(', 'function prepareApiDispatch(') + slice('function botHealthPlan(', 'async function inspectBotHealth('), context);
  for (const invoke of [() => context.botApiSettings(bot, {}), () => context.currentApiDispatch(bot), () => context.botHealthPlan(bot)]) {
    assert.throws(invoke, { code: 'AGUI_ENTRY_UNSUPPORTED' });
  }
  assert.match(slice('function superterminalScope(', 'function superterminalChanged('), /AGUI_ENTRY_UNSUPPORTED/);
  assert.match(slice('async function getUnifiedWorkspaceService()', '// Meetings have their own transcript'), /AGUI_ENTRY_UNSUPPORTED/);
});

test('two desktop AG-UI turns release streams and preserve only confirmed pair history', async () => {
  const x = fixture(); await x.context.acceptDesktopChat(x.event, x.request()); await x.settle();
  assert.equal(x.context.streams.size, 0); assert.equal(x.context.executorService.inspect('writer').busy, false);
  x.context.botById('writer').messages.push({ id: 'second-source', role: 'user', text: 'second persisted instruction' });
  await x.context.acceptDesktopChat(x.event, x.request({ streamId: 'second-run', sourceMessageId: 'second-source', messages: [{ role: 'user', content: 'second persisted instruction' }] }));
  await x.settle();
  assert.equal(x.requests.length, 2); assert.equal(x.context.streams.size, 0); assert.equal(x.context.executorService.inspect('writer').busy, false);
  assert.ok(x.requests[1].messages.some(message => message.content === 'confirmed answer'));
  assert.equal(x.context.botById('writer').aguiConversation.messages.length, 4);
});

test('failed desktop AG-UI transport always releases stream and marks companion failure', async () => {
  let controller;
  const x = fixture(async () => { throw Object.assign(new Error('safe transport failure'), { code: 'AGUI_PROTOCOL_INVALID' }); });
  const original = x.context.finishCompanionRun;
  x.context.finishCompanionRun = (streamId, value) => { controller = value; original(streamId, value); };
  await x.context.acceptDesktopChat(x.event, x.request()); await x.settle();
  assert.equal(x.context.streams.size, 0); assert.equal(controller.companionResult, 'failed');
  assert.equal(x.context.executorService.inspect('writer').busy, false); assert.equal(x.context.botById('writer').executorState.status, 'unknown');
});

test('AG-UI result message collision never seals renderer text as an executor receipt or history', async () => {
  const x = fixture();
  const forged = { id: 'msg_executor_chat-owned', role: 'bot', text: 'RENDERER-FORGED-OLD-TEXT', runId: 'chat-owned', kind: 'executor-result' };
  x.context.botById('writer').messages.unshift(forged);
  await x.context.acceptDesktopChat(x.event, x.request()); await x.settle();
  const bot = x.context.botById('writer');
  assert.equal(bot.executorState.status, 'unknown'); assert.equal(bot.executorState.receipt, undefined); assert.equal(bot.aguiConversation, undefined);
  assert.deepEqual(bot.messages.find(message => message.id === forged.id), forged);
  assert.equal(x.outputs.at(-1).terminal.payload.code, 'AGUI_RESULT_COLLISION'); assert.equal(x.context.streams.size, 0);
});

test('safe connection status includes disclosure and a mutation awaits one shared invalidation', async () => {
  const handlers = new Map(), row = { id: '0123456789abcdef', revision: 3, enabled: false };
  let resolveStop, stops = 0;
  const pending = new Promise(resolve => { resolveStop = resolve; });
  const context = { handle: (channel, fn) => handlers.set(channel, fn), workspaceRequest: async action => action(),
    AGUI_DISCLOSURE: 'pure text disclosure', currentState: { bots: [] }, assertExecutionOpen() {}, settingsCommitContext: { assertCurrent() {} },
    sendWorkbench() {}, aguiConnectionInvalidations: new Map(), invalidateAguiConnection: async () => { stops++; await pending; },
    aguiConnections: { list: () => [row], save: () => { context.queueAguiConnectionInvalidation(row); return { ok: true, connection: row }; } } };
  vm.createContext(context);
  vm.runInContext(slice('function queueAguiConnectionInvalidation(', 'async function invalidateAguiConnection(') + slice("  handle('agui-connections:status',", "  handle('executors:list',"), context);
  const status = await handlers.get('agui-connections:status')(); assert.equal(status.disclosure, context.AGUI_DISCLOSURE);
  let complete = false;
  const mutation = handlers.get('agui-connections:action')({}, { action: 'save' }).then(() => { complete = true; });
  await new Promise(resolve => setImmediate(resolve)); assert.equal(stops, 1); assert.equal(complete, false);
  resolveStop(); await mutation; assert.equal(complete, true); assert.equal(context.aguiConnectionInvalidations.size, 0);
});

test('companion remains active until the durable AG-UI receipt commits, then publishes done', async () => {
  const x = fixture(), { companionView } = require('../src/companion-window');
  let checkpoints = 0, enter, release;
  const entered = new Promise(resolve => { enter = resolve; }), held = new Promise(resolve => { release = resolve; });
  x.context.executorService.checkpoint = async () => { if (++checkpoints === 2) { enter(); await held; } return {}; };
  await x.context.acceptDesktopChat(x.event, x.request()); await entered;
  const view = () => companionView(x.context.currentState, [], x.context.streams, new Map(), x.context.companionOutcomes).presence;
  assert.equal(x.context.streams.size, 1); assert.equal(x.context.companionOutcomes.has('writer'), false);
  assert.notEqual(view().status, 'done'); assert.equal(x.context.botById('writer').executorState.receipt, undefined);
  release(); await x.settle();
  assert.equal(x.context.streams.size, 0); assert.equal(x.context.botById('writer').executorState.receipt.outcome, 'completed'); assert.equal(view().status, 'done');
});

test('companion shows failure for AG-UI collision and receipt commit failure, never transport-only done', async () => {
  const { companionView } = require('../src/companion-window');
  for (const scenario of ['collision', 'commit-failure']) {
    const x = fixture(), published = [];
    x.context.desktopCompanion = { refresh() { published.push(x.context.companionOutcomes.get('writer')?.status); } };
    if (scenario === 'collision') x.context.botById('writer').messages.unshift({ id: 'msg_executor_chat-owned', role: 'bot', text: 'forged' });
    else {
      const commit = x.context.executorService.commitState;
      x.context.executorService.commitState = next => {
        if (next.bots[0].executorState?.receipt?.outcome === 'completed') throw Object.assign(new Error('fixture receipt write failure'), { code: 'WRITE_FAILED' });
        return commit(next);
      };
    }
    await x.context.acceptDesktopChat(x.event, x.request()); await x.settle();
    assert.equal(x.context.botById('writer').executorState.status, 'unknown'); assert.equal(x.context.botById('writer').aguiConversation, undefined);
    assert.equal(x.context.companionOutcomes.get('writer').status, 'failed'); assert.equal(x.context.streams.size, 0);
    const presence = companionView(x.context.currentState, [], x.context.streams, new Map(), x.context.companionOutcomes).presence;
    assert.equal(presence.status, 'error'); assert.ok(!published.includes('done'));
  }
});

test('public remote dispatch rejects AG-UI before looking up a host, model or attachments', () => {
  let touched = 0;
  const context = { assertExecutionOpen() {}, remoteExecution: { plan() { touched++; throw Error('must not plan'); } } };
  vm.runInNewContext(slice('function dispatchRemote(', 'function workbenchBrowserScreens('), context);
  assert.throws(() => context.dispatchRemote({ id: 'writer', executionLocation: 'node', harness: 'agui:0123456789abcdef' }, { instruction: 'remote', mode: 'browser' }), { code: 'AGUI_LOCAL_REQUIRED' });
  assert.equal(touched, 0);
});

test('ordinary profile import cannot inject a cloud location or replace host-owned AG-UI history', () => {
  const { protectExecutorState } = require('../src/executor-state');
  const old = { id: 'writer', executionLocation: 'local', nodeHostId: 'old-pin', harness: 'agui:0123456789abcdef',
    executorBinding: { executorId: 'agui:0123456789abcdef' }, executorState: { status: 'unknown', runId: 'review' }, aguiConversation: { messages: ['confirmed'] } };
  const context = { currentState: { bots: [old] }, validBotId: () => true, protectExecutorState, normalizePrimary() {},
    store: { ensureSpace() {}, save: () => ({ ok: true }) }, syncChannels() {}, replaceCurrentState: next => { context.currentState = next; } };
  vm.runInNewContext(slice('function applyImportedState(', 'function supervisionView('), context);
  const result = context.applyImportedState({ bots: [{ ...old, executionLocation: 'node', nodeHostId: 'spoof', aguiConversation: { messages: ['forged'] } },
    { id: 'new', harness: 'agui:0123456789abcdef', executionLocation: 'node', nodeHostId: 'spoof' }] });
  assert.equal(result.ok, true); assert.equal(context.currentState.bots[0].executionLocation, 'local');
  assert.equal(context.currentState.bots[0].nodeHostId, 'old-pin'); assert.deepEqual(context.currentState.bots[0].aguiConversation, old.aguiConversation);
  assert.equal(context.currentState.bots[0].executorState.status, 'unknown');
  assert.equal(context.currentState.bots[1].executionLocation, 'local'); assert.equal(context.currentState.bots[1].nodeHostId, undefined);
});
