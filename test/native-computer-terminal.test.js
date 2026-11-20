'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { stoppedNativeComputerTerminal } = require('../src/native-computer-terminal');
function fixture() {
  const abort = new AbortController(); abort.abort();
  return { receipt: { botId: 'b', streamId: 'run1', status: 'failed' },
    controller: { botId: 'b', signal: abort.signal, nativeComputerTerminalScope: () => true,
      desktopTerminal: { channel: 'llm:done', payload: { text: 'STALE MODEL OUTPUT' } } },
    snapshot: { lanes: [{ botId: 'b', currentStreamId: 'run1' }] } };
}
test('latest settled aborted native run receives fixed failure status without old model payload', () => {
  const f = fixture(), terminal = stoppedNativeComputerTerminal(f);
  assert.equal(terminal.channel, 'llm:error'); assert.equal(terminal.payload.streamId, 'run1');
  assert.equal(terminal.payload.code, 'NATIVE_COMPUTER_FAILED');
  assert(!JSON.stringify(terminal).includes('STALE MODEL OUTPUT')); assert.equal(terminal.payload.text, undefined);
  f.receipt.status = 'canceled'; assert.equal(stoppedNativeComputerTerminal(f).payload.code, 'NATIVE_COMPUTER_CANCELED');
});

test('the main process records a proven output limit before notifying the renderer', async () => {
  const crypto = require('node:crypto'), fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
  const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const helper = main.slice(main.indexOf('function persistDesktopOutputLimit('), main.indexOf('\n// Chat ingestion and executor admission'));
  const outcome = main.slice(main.indexOf('function resolveSettledOutcome('), main.indexOf('\nfunction stageDesktopTerminal('));
  const source = { id: 'source1', role: 'user', text: 'owned prompt' };
  const receipt = { botId: 'b', streamId: 'run1', status: 'failed', sourceMessageId: source.id,
    instructionHash: crypto.createHash('sha256').update(source.text).digest('hex'), error: { code: 'MODEL_OUTPUT_LIMIT' } };
  const executorState = { status: 'idle', runId: 'run1', reason: 'MODEL_OUTPUT_LIMIT', dispatch: { attemptId: 'attempt1' },
    nativeTerminal: { state: 'failed', source: 'dsh-runtime', runId: 'run1', evidenceRef: 'model-output-limit:attempt1' } };
  const currentState = { bots: [{ id: 'b', messages: [source, { id: 'source2', role: 'user', text: 'later prompt' }] }] };
  const events = [];
  const env = { crypto, currentState, executorService: { inspect: () => ({ state: executorState }) },
    botById: id => env.currentState.bots.find(bot => bot.id === id),
    store: { save: () => { events.push('save'); return { ok: true }; } },
    replaceCurrentState: next => { env.currentState = next; },
    sendWorkbench: channel => { events.push(channel); },
    require: () => ({ stoppedNativeComputerTerminal: () => null }),
    desktopSteering: { snapshot: () => ({ lanes: [{ botId: 'b', currentStreamId: 'run1' }] }) },
    settleHardwareDesktopTurn: async () => {}, guardDesktopTerminal: (_controller, _channel, payload) => payload,
    notifyAttention: () => assert.fail('verified output limit should not notify'),
    emitDesktopTerminal: (_event, _controller, channel, payload) => { events.push(channel, payload.messageId); } };
  vm.runInNewContext(outcome + '\n' + helper, env);
  const payload = { streamId: 'run1', code: 'MODEL_OUTPUT_LIMIT', message: 'owned limit' };
  assert.equal(env.persistDesktopOutputLimit({ ...receipt, instructionHash: 'bad' }, payload, executorState), null);
  assert.equal(env.persistDesktopOutputLimit(receipt, payload, { ...executorState, runId: 'other' }), null);
  assert.equal(env.persistDesktopOutputLimit(receipt, payload, { ...executorState, status: 'unknown' }), null);
  assert.deepEqual(events, []);
  const controller = { botId: 'b', signal: new AbortController().signal, desktopTerminal: { channel: 'llm:error', payload } };
  await env.publishDesktopCompletion({}, controller, receipt);
  assert.deepEqual(events, ['save', 'state:changed', 'llm:error', 'msg_executor_failure_run1']);
  const messages = env.currentState.bots[0].messages;
  assert.equal(messages.map(message => message.id).join(','), 'source1,msg_executor_failure_run1,source2');
  assert.equal(messages[1].errorCode, 'MODEL_OUTPUT_LIMIT');
  assert.equal(env.persistDesktopOutputLimit(receipt, payload, executorState), messages[1].id);
  assert.equal(events.length, 4);
});
test('superseded old run never overwrites a newer coordinator turn', () => {
  const f = fixture(); f.snapshot.lanes[0].currentStreamId = 'run2';
  assert.equal(stoppedNativeComputerTerminal(f), null);
  f.snapshot.lanes[0].currentStreamId = 'run1'; f.receipt.status = 'superseded';
  assert.equal(stoppedNativeComputerTerminal(f), null);
});
test('changed Bot, revoked permission or source, mismatched owner, fault and already published all fail closed', () => {
  for (const change of [
    f => { f.controller.nativeComputerTerminalScope = () => false; }, // Main rejects changed source/config/permission, independently of which Bot is being viewed.
    f => { f.controller.nativeComputerTerminalScope = () => { throw Error('revoked'); }; },
    f => { delete f.controller.nativeComputerTerminalScope; },
    f => { f.receipt.botId = 'other'; },
    f => { f.snapshot.fault = { code: 'JOURNAL_WRITE_FAILED' }; },
    f => { f.controller.desktopTerminalPublished = true; },
    f => { f.controller.signal = new AbortController().signal; },
    f => { f.receipt.status = 'succeeded'; },
    f => { f.receipt.durable = false; },
    f => { f.controller.nativeComputerTerminalScope = () => Promise.resolve(true); }
  ]) { const f = fixture(); change(f); assert.equal(stoppedNativeComputerTerminal(f), null); }
});
test('actual main terminal scope permits an inactive Bot and refuses changed source, permission and host', () => {
  const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
  const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const start = main.indexOf('  controller.nativeComputerTerminalScope = receipt => {');
  assert(start >= 0); const end = main.indexOf('\n  };', start) + 5;
  const env = { controller: {}, bot: { id: 'b' }, streamId: 'run1', currentState: { activeId: 'other' },
    expected: 'permission-config-1', hostId: 'host1', source: { id: 'source1' }, sourceText: 'instruction', req: {},
    assertExecutionOpen() {}, botById() { return {}; }, signature() { return env.expected; },
    executionHost: { describe() { return { id: 'host1' }; }, requireCapability() {} },
    desktopChatSource() { return { id: 'source1', text: 'instruction' }; } };
  vm.runInNewContext(main.slice(start, end), env);
  const receipt = { botId: 'b', streamId: 'run1' };
  assert.equal(env.controller.nativeComputerTerminalScope(receipt), true, 'Viewing another Bot must not leave background Bot busy');
  env.signature = () => 'revoked-permission'; assert.equal(env.controller.nativeComputerTerminalScope(receipt), false);
  env.signature = () => env.expected; env.desktopChatSource = () => ({ id: 'new-source', text: 'instruction' });
  assert.equal(env.controller.nativeComputerTerminalScope(receipt), false);
  env.desktopChatSource = () => ({ id: 'source1', text: 'instruction' }); env.executionHost.describe = () => ({ id: 'other-host' });
  assert.equal(env.controller.nativeComputerTerminalScope(receipt), false);
});
test('actual renderer clears only matching inactive Bot pending and never inserts its error into viewed Bot chat', () => {
  const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
  const root = process.env.CUA_TEST_SOURCE_ROOT || path.resolve(__dirname, '..');
  const renderer = fs.readFileSync(path.join(root, 'renderer/index.html'), 'utf8');
  function extract(name) { const start = renderer.indexOf('function ' + name + '('); assert(start >= 0); return renderer.slice(start, renderer.indexOf('\n}\n', start) + 2); }
  const appended = [], env = { pendingByBot: { b: { botId: 'b', id: 'run1' }, other: { botId: 'other', id: 'run2' } },
    state: { activeId: 'other' }, presenceOutcomes: {}, brainPausedRuns: {}, boardNotices: {}, executorReviewKey: '',
    pendingFor(id) { return env.pendingByBot[id] || null; }, activeBot() { return { id: env.state.activeId }; },
    botById() { return null; }, setPendingFor(id) { delete env.pendingByBot[id]; }, now() { return 1; }, tr(a) { return a; },
    syncExecutorReview() {}, syncBrainActivity() {}, updateActiveBusy() {}, refreshBoard() {}, clearPendingStatus() {}, toast() {},
    appendMsg(...args) { appended.push(args); } };
  vm.runInNewContext(['pendingFromEvent', 'smartRouteDiagnoseErrorText', 'failPending'].map(extract).join('\n'), env);
  const payload = { streamId: 'run1', botId: 'b', message: 'Fixed terminal status' }, cur = env.pendingFromEvent(payload);
  env.failPending(payload.message, cur.botId, cur.id);
  assert.equal(env.pendingByBot.b, undefined); assert.equal(env.pendingByBot.other.id, 'run2'); assert.equal(appended.length, 0);
  env.pendingByBot.b = { botId: 'b', id: 'run3' };
  assert.equal(env.pendingFromEvent(payload), null, 'Old stream cannot fall back onto newer same-Bot pending');
});

test('actual main publisher delivers matching canceled status once and refuses stale or non-durable completion', async () => {
  const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
  const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const start = main.indexOf('async function publishDesktopCompletion(');
  const end = main.indexOf('\n// Chat ingestion and executor admission', start);
  const outcomeStart = main.indexOf('function resolveSettledOutcome(');
  const outcomeEnd = main.indexOf('\nfunction stageDesktopTerminal(', outcomeStart);
  assert(start >= 0 && end > start);
  assert(outcomeStart >= 0 && outcomeEnd > outcomeStart);
  function make(change = () => {}) {
    const f = fixture(), sent = [], event = { sender: { isDestroyed: () => false, send: (...args) => sent.push(args) } };
    f.receipt.status = 'canceled';
    const env = { require: name => { assert.equal(name, './src/native-computer-terminal'); return { stoppedNativeComputerTerminal }; },
      settleHardwareDesktopTurn: async () => {}, desktopSteering: { snapshot: () => f.snapshot },
      executorService: null,
      guardDesktopTerminal: (_c, _channel, p) => p, notifyAttention: () => { throw Error('Canceled status must not notify'); },
      emitDesktopTerminal: (e, _c, channel, p) => e.sender.send(channel, p) };
    change(f); vm.runInNewContext(main.slice(outcomeStart, outcomeEnd) + '\n' + main.slice(start, end), env); return { f, sent, event, env };
  }
  const a = make(); await a.env.publishDesktopCompletion(a.event, a.f.controller, a.f.receipt);
  assert.equal(a.sent.length, 1); assert.equal(a.sent[0][0], 'llm:error');
  assert.equal(a.sent[0][1].streamId, 'run1'); assert.equal(a.sent[0][1].botId, 'b');
  assert.equal(a.sent[0][1].text, undefined); assert.equal(a.f.controller.desktopTerminalPublished, true);
  await a.env.publishDesktopCompletion(a.event, a.f.controller, a.f.receipt); assert.equal(a.sent.length, 1);
  for (const change of [f => { f.snapshot.lanes[0].currentStreamId = 'run2'; },
    f => { f.controller.nativeComputerTerminalScope = () => false; }, f => { f.receipt.durable = false; }]) {
    const b = make(change); await b.env.publishDesktopCompletion(b.event, b.f.controller, b.f.receipt); assert.equal(b.sent.length, 0);
  }
});
