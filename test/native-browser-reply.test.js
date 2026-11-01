'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { Store } = require('../src/store');
const { mergeTaskResults } = require('../src/state');
const binding = require('../src/agent-workspace-binding');

const MAIN = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
const HOST = 'local_73e92d36-27a2-48e2-ad1f-c8d203dab683';
const STREAM = 'owned_browser_reply';
const MESSAGE = 'msg_tool_' + STREAM;
const TEXT = 'Owned result: one approved browser action was observed.';
const clone = value => structuredClone(value);
function segment(from, until) {
  const start = MAIN.indexOf(from), end = MAIN.indexOf(until, start);
  assert(start >= 0 && end > start, 'Production source boundaries exist: ' + from);
  return MAIN.slice(start, end);
}
function deferred() {
  let resolve;
  const promise = new Promise(value => { resolve = value; });
  return { promise, resolve };
}

function fixture(t, { bound = false, existing = false, completion = 'confirmed', holdCompletion = false, saveFailure = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-browser-reply-owned-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const disk = new Store(dir), events = [], saveAttempts = [], taskFinishes = [];
  const source = { id: 'owned_user', role: 'user', text: 'Click once.', ts: 1 };
  const bot = { id: 'owned_browser', name: 'Owned Browser', toolsEnabled: !bound,
    executionLocation: 'local', agent: { id: 'codex', transport: 'cli', model: 'owned-model' }, messages: [source] };
  if (bound) Object.assign(bot, { workspaceBinding: { workspaceId: 'aw_owned', botId: 'owned_workspace', agentInstanceId: 'agent_' + 'a'.repeat(24) },
    agentWorkspaceNeedsSetup: false, agentWorkspaceProfile: { model: 'owned-model', reasoningEffort: 'high' } });
  if (existing) bot.messages.push({ id: MESSAGE, role: 'bot', text: TEXT, kind: 'tool-run', runId: STREAM, model: 'owned-model', ts: 2 });
  const initial = { bots: [bot], activeId: bot.id, primaryBotId: bot.id, agentWorkspaceRevision: 1 };
  assert.equal(disk.save(initial).ok, true);
  const staleSnapshot = clone(initial), controller = new AbortController(), entered = deferred(), release = deferred();
  let current = true;
  const store = { ensureSpace: id => disk.ensureSpace(id), save(state) {
    saveAttempts.push(clone(state));
    if (saveFailure === 'throw') throw new Error('Owned write failed');
    if (saveFailure) return { ok: false, message: 'Owned write failed' };
    return disk.save(state);
  } };
  const sender = { isDestroyed: () => false, send(channel, payload) {
    // Capture disk at the exact publication boundary, not after the task ends.
    events.push({ channel, payload: clone(payload), durable: disk.load() });
  } };
  const context = vm.createContext({ currentState: clone(initial), AbortController, Date, Set, Map,
    compactModelMessages: require('../src/context-compact').compactModelMessages,
    // Capture is outside this fixture: disable its adapter, prompts and media history.
    appObservationDeps: () => ({}), appObservationStatus: () => ({ supported: false }),
    appObservationPrompt: () => [], appObservationHistory: () => [], appRecordingHistory: () => [],
    browserRecordingHost: null,
    ...binding, store, streams: new Map(), toolRuns: new Map(), screenClaims: new Map(),
    agents: { getSpec: id => id === 'codex' ? { id: 'codex' } : null, composePrompt: value => value },
    executionHost: { describe: () => ({ id: HOST }), requireCapability() {},
      async runNativeTask(options) { options.beforeExecute(); return { text: TEXT, model: 'owned-model' }; } },
    executionTarget: value => ({ hostId: value.hostId || HOST }), assertScreenTarget() {}, assertExecutionOpen() {},
    screens: { describe: () => ({ id: 'chromium-browser' }) },
    actionLedger: { open: () => ({ id: 'owned_action' }), inspect: () => ({ id: 'owned_action' }),
      finish(id, value) { taskFinishes.push({ id, ...clone(value) }); } },
    contractForMessage: () => ({ maxInputs: 1 }),
    toolHistory: { begin() {}, record() {}, finish() {} }, browserToolOptions: () => ({}),
    checkActionCompletion: async () => { entered.resolve(); if (holdCompletion) await release.promise; return { status: completion }; },
    trackExecution: value => value, sendWorkbench() {}, notifyAttention() {}, requestAgentPermission() {},
    uiText: zh => zh, finishCompanionRun() {}, closeBrowserFileRun() {}, screenRunHolds: { release() {} },
    require(name) {
      if (name === './src/dsh-module') return { resolveDshNodeExecutable: () => process.execPath };
      assert.equal(name, './src/native-browser-tools');
      return { createNativeBrowserTools: async () => ({ mcpServers: { owned: {} }, async close() {}, result: () => ({ stop: 'done', steps: 1 }) }) };
    }
  });
  // Exercise the real native-browser route and its real terminal publication
  // helpers. Only the reasoning/browser operation is replaced with owned I/O.
  vm.runInContext(segment('function botById(', '\nfunction assertExecutionOpen(') + '\n' +
    segment('async function closeBrowserRecordingTurn(', '\n// Device identity') + '\n' +
    segment('function desktopTurnCanPublish(', '\nfunction publishDesktopCompletion(') + '\n' +
    segment('function nativeBrowserBridgeSupported(', '\nfunction launchDesktopChat('), context);
  return { context, disk, events, saveAttempts, taskFinishes, staleSnapshot, controller,
    entered: entered.promise, release: release.resolve,
    state: () => context.currentState,
    supersede() { current = false; },
    async run() {
      context.runNativeBrowserChat({ sender }, STREAM, { sourceMessageId: source.id, messages: [{ role: 'user', content: source.text }] },
        context.currentState.bots[0], { controller, isCurrent: () => current });
      return controller.execution;
    } };
}
const replies = state => state.bots.flatMap(bot => bot.messages || []).filter(message => message.id === MESSAGE);
const done = f => f.events.filter(event => event.channel === 'llm:done');

for (const bound of [false, true]) test((bound ? 'bound tools-off' : 'personal') + ' browser reply is durable before done and uses the same stable message identity', async t => {
  const f = fixture(t, { bound });
  await f.run();
  assert.equal(done(f).length, 1);
  const terminal = done(f)[0], persisted = replies(terminal.durable);
  assert.equal(terminal.payload.messageId, MESSAGE);
  assert.equal(persisted.length, 1, 'the reply is on disk before the renderer sees done');
  assert.equal(persisted[0].text, terminal.payload.text); assert.equal(persisted[0].text, TEXT);
  assert.equal(persisted[0].role, 'bot'); assert.equal(persisted[0].kind, 'tool-run');
  assert.equal(persisted[0].runId, STREAM); assert.equal(persisted[0].model, 'owned-model');
  assert.deepEqual(terminal.payload.message, persisted[0], 'the renderer receives the persisted metadata rather than reconstructing it');
  assert.equal(replies(f.state()).length, 1);
  assert.equal(f.disk.load().bots[0].toolsEnabled, !bound);
  if (bound) assert.deepEqual(f.disk.load().bots[0].workspaceBinding, f.staleSnapshot.bots[0].workspaceBinding);
});

test('an older renderer snapshot cannot erase the native browser reply before its debounced save', async t => {
  const f = fixture(t);
  await f.run();
  // The renderer loses its local onDone append to an older state push. Its
  // ensuing save still goes through the existing main-process result merge.
  const merged = mergeTaskResults(f.staleSnapshot, f.state());
  assert.equal(f.disk.save(merged).ok, true);
  assert.equal(replies(f.disk.load()).length, 1);
  assert.equal(replies(f.disk.load())[0].text, TEXT);
  const rendererWithReceipt = clone(merged);
  assert.equal(f.disk.save(mergeTaskResults(rendererWithReceipt, f.state())).ok, true);
  assert.equal(replies(f.disk.load()).length, 1, 'repeated snapshots never duplicate the stable receipt');
});

test('an existing same-run receipt is not duplicated on terminal publication', async t => {
  const f = fixture(t, { existing: true });
  await f.run();
  assert.equal(replies(f.disk.load()).length, 1);
  assert.equal(done(f)[0].payload.messageId, MESSAGE);
  assert.equal(replies(f.state()).length, 1);
});

test('an unverified result durably preserves the qualification shown in the final reply', async t => {
  const f = fixture(t, { completion: 'unknown' });
  await f.run();
  const terminal = done(f)[0];
  assert.match(terminal.payload.text, /业务结果仍需核查/);
  assert.equal(replies(terminal.durable)[0].text, terminal.payload.text);
});

for (const saveFailure of [true, 'throw']) test('a ' + (saveFailure === true ? 'rejected' : 'throwing') + ' durable write never publishes success or leaves an unsaved receipt in memory', async t => {
  const f = fixture(t, { saveFailure });
  await assert.rejects(f.run(), /Owned write failed/);
  assert.equal(f.saveAttempts.length, 1); assert.equal(done(f).length, 0);
  assert.equal(f.events.filter(event => event.channel === 'llm:error').length, 1);
  assert.equal(replies(f.disk.load()).length, 0); assert.equal(replies(f.state()).length, 0);
});

for (const change of ['cancel', 'supersede', 'delete', 'rebind']) test(change + ' during completion verification cannot persist or publish a late browser reply', async t => {
  const f = fixture(t, { holdCompletion: true, bound: change === 'rebind' });
  const execution = f.run();
  await f.entered;
  if (change === 'cancel') f.controller.abort();
  else if (change === 'supersede') f.supersede();
  else if (change === 'delete') f.context.currentState = { ...f.state(), bots: [] };
  else f.context.currentState.bots[0].workspaceBinding = { ...f.state().bots[0].workspaceBinding, agentInstanceId: 'agent_' + 'b'.repeat(24) };
  f.release();
  await assert.rejects(execution, error => ['ABORTED', 'EXECUTION_TARGET_CHANGED'].includes(error.code));
  assert.equal(f.saveAttempts.length, 0); assert.equal(done(f).length, 0);
  assert.equal(replies(f.disk.load()).length, 0); assert.equal(replies(f.state()).length, 0);
  assert.equal(f.taskFinishes.some(value => value.status === 'done'), false);
});
