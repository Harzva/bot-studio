'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), fsp = require('node:fs/promises'), path = require('node:path'), os = require('node:os'), vm = require('node:vm');
const { HardwareCancellationLedger } = require('../src/hardware-cancellation-ledger');
const { HardwareRendererCancellation } = require('../src/hardware-renderer-cancellation');
const { HardwareChat } = require('../src/hardware-chat');
const { DesktopSteering } = require('../src/desktop-steering');
const { Store } = require('../src/store');
const { DesktopTools } = require('../src/desktop-tools');
const guardDirectories = [];
const runnerPath = require.resolve('../src/main-domains/desktop-chat-runner');
const runnerSource = fs.readFileSync(runnerPath, 'utf8');
function runnerBlock(start, end) {
  const begin = runnerSource.indexOf(start), until = runnerSource.indexOf(end, begin);
  assert.ok(begin >= 0 && until > begin, 'missing desktop chat domain functions');
  return runnerSource.slice(begin, until);
}
test.after(() => { for (const dir of guardDirectories) fs.rmSync(dir, { recursive: true, force: true }); });
function turnController() { return Object.assign(new AbortController(), { botId: 'a' }); }
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const identity = extra => ({ sessionId: 's', deviceId: 'd', botId: 'a', generation: 1, revision: 2, turnEpoch: 3, captureId: 'capture', cancelSequence: 4, ...extra });
function chatFixture(onReply = () => ({ ok: true })) {
  const chat = new HardwareChat({ getTarget: () => ({ id: 'a' }), send: () => true, onReply });
  const id = chat.issue({ deviceId: 'd', sessionId: 's', generation: 1, revision: 2, turnEpoch: 3, text: 'hello' });
  const admit = () => chat.admit({ hardwareTicketId: id, botId: 'a', streamId: 'stream', sourceMessageId: 'message' }, { id: 'message', text: 'hello' });
  return { chat, id, admit };
}
function renderer(t, stop = id => ({ ok: true, executorProof: { streamId: id, confirmed: true, source: 'controller-execution' } })) {
  let helper;
  const target = { mainFrame: {}, isDestroyed: () => false, isLoadingMainFrame: () => false, send(channel, payload) {
    helper.acknowledge({ requestId: payload.requestId, identity: payload.identity, rendererGeneration: payload.rendererGeneration,
      proof: { pendingCleared: true, ticketsRevoked: true } }, { sender: target, senderFrame: target.mainFrame });
  } };
  helper = new HardwareRendererCancellation({ stop, getRenderer: () => target });
  t.after(() => helper.rendererGone()); return helper;
}
function operation(revoked, extra = {}) { return { streamIds: revoked.streamIds, tickets: revoked.tickets, identity: identity(), cancelSequence: 4, queueDrain: revoked.queueDrain, ...extra }; }
function mainFixture(chat) {
  // The production output guard reads committed state, even in a cancellation
  // fixture. Do not replace it with an identity/pass-through adapter.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hardware-cancel-output-')); guardDirectories.push(dir);
  const store = new Store(dir);
  assert.equal(store.save({ bots: [{ id: 'a', messages: [] }] }).ok, true);
  const context = { hardwareRuntime: { chat }, supervisor: null, desktopSteering: null, streams: new Map(), children: false,
    desktopTools: new DesktopTools({ store }),
    desktopChildDrainRequired: () => context.children, notifications: [], unconfirmed: [],
    desktopTurnCanPublish: controller => !controller.signal.aborted, notifyAttention() {}, trackExecution: promise => promise, Promise, Set, Object, String, performance, setTimeout, clearTimeout };
  context.hardwareRuntime.voiceRuntime = { onTurnSettled: value => { context.notifications.push(value); return { ok: true }; }, onTurnUnconfirmed: value => { context.unconfirmed.push(value); return { ok: false }; } };
  vm.createContext(context);
  const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const start = source.indexOf('function guardBotGeneratedOutput('), end = source.indexOf('\nlet botPages;', start);
  assert.ok(start >= 0 && end > start);
  vm.runInContext(source.slice(start, end), context);
  // Keep the domain functions together in the VM so virtual clocks and the
  // deliberately held child/consumer drains exercise the shipped algorithms.
  context.require = require('node:module').createRequire(runnerPath);
  vm.runInContext('const mainCtx = this;\n' + runnerBlock('function emitDesktopTerminal(', '\n  function primaryInboxOwner('), context);
  return context;
}

test('first idle capture requires authoritative empty snapshot plus actual renderer ACK', async t => {
  const { chat } = chatFixture(), revoked = chat.invalidate(), helper = renderer(t), ledger = new HardwareCancellationLedger();
  const value = operation(revoked);
  assert.deepEqual(value.streamIds, []);
  assert.equal((await ledger.capture(value, { pending: helper.cancel(value) })).ok, true);
  const proof = await ledger.read(value);
  assert.deepEqual(proof, { cancelSequence: 4, identity: identity(), executor: 'confirmed', renderer: 'confirmed', hostQueues: 'confirmed', devicePlayback: 'unknown' });
  assert(Object.isFrozen(proof)); assert(Object.isFrozen(proof.identity));
  const noSnapshot = new HardwareCancellationLedger();
  assert.equal((await noSnapshot.capture({ ...value, queueDrain: undefined }, { pending: helper.cancel(value) })).ok, false);
  assert.equal((await noSnapshot.read(value)).executor, 'unknown');
});

test('invalidation waits for actual delayed onReply; AbortSignal/map absence never confirms queue drain', async t => {
  const held = deferred(), f = chatFixture(() => held.promise); f.admit(); f.chat.delta('stream', 'One. Two.');
  const run = f.chat.runs.get('stream'), revoked = f.chat.invalidate(), helper = renderer(t), ledger = new HardwareCancellationLedger();
  let settled = false;
  const value = operation(revoked), pending = ledger.capture(value, { pending: helper.cancel(value) }).then(result => { settled = true; return result; });
  await tick(); assert(run.controller.signal.aborted); assert.equal(f.chat.runs.size, 0); assert.equal(settled, false);
  // A stale producer cannot enqueue after the captured queue epoch closes.
  assert.equal(f.chat.delta('stream', 'late.'), false); assert.equal(run.chunks.length, 0);
  held.resolve({ ok: true }); assert.equal((await pending).ok, true); assert.equal((await ledger.read(value)).hostQueues, 'confirmed');
});

test('hung actual onReply returns bounded unknown and late settlement cannot upgrade timed-out proof', async t => {
  const held = deferred(), f = chatFixture(() => held.promise); f.admit(); f.chat.delta('stream', 'One.');
  const value = operation(f.chat.invalidate()), helper = renderer(t), ledger = new HardwareCancellationLedger({ timeoutMs: 15 });
  assert.equal((await ledger.capture(value, { pending: helper.cancel(value) })).code, 'HARDWARE_CANCEL_PROOF_TIMEOUT');
  const proof = await ledger.read(value); assert.equal(proof.hostQueues, 'unknown'); assert.equal(proof.devicePlayback, 'unknown');
  held.resolve(); await tick(); assert.equal((await ledger.read(value)).hostQueues, 'unknown');
});

test('missing, aggregate-only, wrong stream and rejected executor receipts remain unknown', async t => {
  for (const stop of [() => ({ ok: true }), () => ({ ok: true, executorProof: { confirmed: true, streamId: 'other', source: 'controller-execution' } }),
    () => ({ ok: false, code: 'FAILED' }), () => Promise.reject(new Error('failed'))]) {
    const f = chatFixture(); f.admit(); const value = operation(f.chat.invalidate()), helper = renderer(t, stop), ledger = new HardwareCancellationLedger();
    assert.equal((await ledger.capture(value, { pending: helper.cancel(value) })).ok, false);
    assert.equal((await ledger.read(value)).executor, 'unknown');
  }
});

test('reader correlates every captured identity field and sequence; current replacement cannot rewrite old proof', async t => {
  const f = chatFixture(), value = operation(f.chat.invalidate()), helper = renderer(t), ledger = new HardwareCancellationLedger();
  const expected = { ...value.identity }, pending = ledger.capture(value, { pending: helper.cancel(value) });
  value.identity.botId = 'replacement'; await pending;
  assert.equal((await ledger.read({ cancelSequence: 4, identity: expected })).renderer, 'confirmed');
  for (const key of Object.keys(expected)) {
    const wrong = { ...expected, [key]: typeof expected[key] === 'number' ? expected[key] + 1 : `${expected[key]}x` };
    assert.equal(await ledger.read({ cancelSequence: 4, identity: wrong }), null, key);
  }
  assert.equal(await ledger.read({ cancelSequence: 5, identity: expected }), null);
});

test('bounded retention rejects capacity pressure without evicting an in-flight barrier', async t => {
  const f = chatFixture(), held = deferred(), value = operation(f.chat.invalidate()), helper = renderer(t), ledger = new HardwareCancellationLedger({ maxRecords: 1 });
  const pending = ledger.capture(value, { pending: held.promise });
  const next = { ...value, cancelSequence: 5, identity: identity({ cancelSequence: 5 }) };
  assert.equal((await ledger.capture(next, { pending: helper.cancel(next) })).code, 'HARDWARE_CANCEL_LEDGER_FULL');
  held.resolve(await helper.cancel(value)); await pending;
  assert.equal((await ledger.read(value)).executor, 'confirmed');
  assert.equal((await ledger.capture(next, { pending: helper.cancel(next) })).ok, true);
  assert.equal(await ledger.read(value), null);
});

test('main stop differentiates exact revoked preflight, absent stream and stored real completion', async () => {
  const f = chatFixture(); f.admit(); const main = mainFixture(f.chat);
  assert.equal((await main.stopDesktopStream('missing', true)).ok, false);
  f.chat.invalidate(); const preflight = await main.stopDesktopStream('stream', true);
  assert.equal(preflight.executorProof.source, 'revoked-preflight');
  const run = f.chat.runFor('stream'); run.executionStarted = true; run.executionProof = undefined;
  assert.equal((await main.stopDesktopStream('stream', true)).ok, false);
  f.chat.noteExecution('stream', { confirmed: true, status: 'succeeded' });
  assert.equal((await main.stopDesktopStream('stream', true)).executorProof.source, 'stored-completion');
  assert.equal((await main.stopDesktopStream('stream', false)).ok, false);
});

test('main stop waits actual controller execution and rejects cleanup and live children', async () => {
  const f = chatFixture(); f.admit(); f.chat.markExecution('stream'); const main = mainFixture(f.chat), held = deferred(), controller = turnController();
  controller.execution = held.promise; main.streams.set('stream', controller); let settled = false;
  const stopping = main.stopDesktopStream('stream', true).then(value => { settled = true; return value; });
  await tick(); assert(controller.signal.aborted); assert.equal(settled, false); held.resolve();
  assert.equal((await stopping).executorProof.source, 'controller-execution');
  main.children = true; assert.equal((await main.stopDesktopStream('stream', true)).ok, false);
  main.children = false; controller.cleanupError = new Error('cleanup'); assert.equal((await main.stopDesktopStream('stream', true)).ok, false);
});

test('main stop uses real steering done including dependencies and durable terminal, rejecting mismatches', async t => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'openbot-cancel-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const steering = new DesktopSteering({ dir }), f = chatFixture(); f.admit(); f.chat.markExecution('stream');
  const main = mainFixture(f.chat); main.desktopSteering = steering;
  const entered = deferred(), dependency = deferred();
  await steering.start({ botId: 'a', streamId: 'stream', sourceMessageId: 'message', requestId: 'request' }, async turn => {
    turn.trackDependency(dependency.promise, 'actual-native-operation'); entered.resolve();
    await new Promise(resolve => turn.signal.addEventListener('abort', resolve, { once: true }));
  });
  await entered.promise; let settled = false;
  const stopping = main.stopDesktopStream('stream', true).then(value => { settled = true; return value; });
  await tick(); assert.equal(settled, false); dependency.resolve();
  assert.equal((await stopping).executorProof.source, 'desktop-steering'); await steering.close();
  for (const receipt of [[], [{ streamId: 'wrong', status: 'succeeded' }], [{ streamId: 'stream', status: 'blocked' }], [{ streamId: 'stream', status: 'canceled', durable: false }]]) {
    main.desktopSteering = { snapshot: () => ({ records: [{ streamId: 'stream' }] }), stop: () => receipt };
    assert.equal((await main.stopDesktopStream('stream', true)).ok, false);
  }
});

test('trusted postdone callback waits both real executor completion and chat playback drain', async () => {
  const audio = deferred(), execution = deferred(), f = chatFixture(reply => {
    assert.equal(reply.text, 'Final.', 'the real output guard admits the unchanged owned final'); return audio.promise;
  }); f.admit();
  const main = mainFixture(f.chat), controller = turnController(); controller.botId = 'a'; controller.execution = execution.promise;
  const event = { sender: { isDestroyed: () => false, send() {} } };
  main.stageDesktopTerminal(event, controller, 'llm:done', { streamId: 'stream', text: 'Final.' }, 'completed');
  await tick(); assert.equal(main.notifications.length, 0); assert.equal(f.chat.runs.get('stream').finished, false);
  execution.resolve(); await tick(); assert.equal(main.notifications.length, 0); assert.equal(f.chat.runs.get('stream').finished, true);
  audio.resolve({ ok: true }); await tick(); assert.equal(main.notifications.length, 1); assert.equal(main.notifications[0].ticketId, f.id);
  assert.equal(main.notifications[0].outcome, 'succeeded'); assert.equal(f.chat.runs.size, 0);
});

test('canceled managed completion drains chat and never publishes renderer terminal or double-notifies', async t => {
  const audio = deferred(), f = chatFixture(() => audio.promise); f.admit(); f.chat.delta('stream', 'Started.');
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hardware-canceled-steering-'));
  const steering = new DesktopSteering({ dir }), entered = deferred();
  t.after(async () => { audio.resolve(); await steering.close(); await fsp.rm(dir, { recursive: true, force: true }); });
  const main = mainFixture(f.chat); main.desktopSteering = steering;
  let controller, terminalChecks = 0;
  // Use the actual canceled coordinator lane and production terminal helper.
  // Ordinary hardware turns have no native-computer terminal authority.
  main.require = name => {
    assert.equal(name, '../native-computer-terminal');
    const { stoppedNativeComputerTerminal } = require('../src/native-computer-terminal');
    return { stoppedNativeComputerTerminal(value) {
      terminalChecks++;
      assert.equal(value.receipt.status, 'canceled');
      assert.notEqual(value.receipt.durable, false);
      assert.deepEqual(value.receipt, JSON.parse(fs.readFileSync(steering.file, 'utf8')).records.find(row => row.streamId === 'stream'));
      const terminal = stoppedNativeComputerTerminal(value);
      assert.equal(terminal, null);
      return terminal;
    } };
  };
  const started = await steering.start({ botId: 'a', streamId: 'stream', sourceMessageId: 'message', requestId: 'request' }, async turn => {
    controller = turn.controller; controller.botId = 'a'; entered.resolve();
    await new Promise(resolve => turn.signal.addEventListener('abort', resolve, { once: true }));
  });
  await entered.promise;
  let publishes = 0; const event = { sender: { isDestroyed: () => false, send() { publishes++; } } };
  const revoked = f.chat.invalidate();
  await steering.stop('stream');
  const receipt = await started.completion;
  assert.equal(receipt.status, 'canceled'); assert.notEqual(receipt.durable, false);
  assert.deepEqual(receipt, JSON.parse(fs.readFileSync(steering.file, 'utf8')).records.find(row => row.streamId === 'stream'));
  assert.equal(controller.signal.aborted, true);
  assert.equal(steering.snapshot().lanes[0].currentStreamId, 'stream');
  const done = main.publishDesktopCompletion(event, controller, receipt); await tick(); assert.equal(main.notifications.length, 0);
  audio.resolve(); await done; assert.equal(main.notifications.length, 1); assert.equal(publishes, 0);
  assert.equal(terminalChecks, 1); assert.equal(main.notifications[0].outcome, 'canceled');
  await main.publishDesktopCompletion(event, controller, receipt); assert.equal(main.notifications.length, 1);
  assert.equal(terminalChecks, 2); assert.equal(publishes, 0);
  // Executor/renderer/host drain cannot certify the physical playback outcome.
  const ledger = new HardwareCancellationLedger(), value = operation(revoked);
  t.after(() => ledger.close());
  const helper = renderer(t, id => main.stopDesktopStream(id, true));
  assert.equal((await ledger.capture(value, { pending: helper.cancel(value) })).ok, true);
  assert.equal((await ledger.read(value)).devicePlayback, 'unknown');
  assert.equal(main.notifications.some(value => value.outcome === 'succeeded'), false);
});

test('same-stack onReply invalidation captures consumer before it returns its Promise', async () => {
  const held = deferred(); let revoked, f;
  f = chatFixture(() => { revoked = f.chat.invalidate(); return held.promise; }); f.admit();
  f.chat.delta('stream', 'Immediate.');
  let drained = false; revoked.queueDrain.then(() => { drained = true; }); await tick();
  assert.equal(drained, false); assert.equal(f.chat.speechRuns.size, 1);
  held.resolve(); await revoked.queueDrain; assert.equal(f.chat.speechRuns.size, 0);
});

test('same sequence cannot replay another operation and close resolves pending as unknown', async () => {
  const f = chatFixture(), value = operation(f.chat.invalidate()), held = deferred(), ledger = new HardwareCancellationLedger();
  const pending = ledger.capture(value, { pending: held.promise });
  assert.equal((await ledger.capture({ ...value, streamIds: ['extra'] }, { pending: held.promise })).code, 'HARDWARE_CANCEL_SEQUENCE_CONFLICT');
  ledger.close(); assert.equal((await pending).code, 'HARDWARE_CANCEL_LEDGER_CLOSED');
  assert.equal((await ledger.read(value)).executor, 'unknown'); held.resolve({ ok: true });
});

test('actual acceptDesktopChat preflight revoked during first await cannot register or launch an executor', async () => {
  const f = chatFixture(), main = mainFixture(f.chat), ready = deferred(); let starts = 0;
  const bot = { id: 'a', messages: [{ id: 'message', role: 'user', text: 'hello' }] };
  Object.assign(main, { ...require('../src/context-compact'), Buffer, superbotEnabled: () => false, currentState: { bots: [bot] }, validBotId: () => true, assertWorkspaceDispatch() {},
    desktopChatSource: () => bot.messages[0], botDirectoryContext: { prepend: value => value }, desktopContextOptions: () => ({}),
    appObservationHistory: () => [], appRecordingHistory: () => [], isNodeBot: () => false,
    desktopSteering: { ready: () => ready.promise, snapshot: () => ({ records: [] }), start: () => { starts++; throw new Error('must not launch'); } } });
  vm.runInContext(runnerBlock('async function acceptDesktopChat(', '\n  return {\n    guardBotGeneratedResult,'), main);
  const accepting = main.acceptDesktopChat({}, { hardwareTicketId: f.id, botId: 'a', streamId: 'stream', sourceMessageId: 'message', messages: [{ role: 'user', content: 'hello' }] });
  assert.equal(f.chat.runs.size, 1);
  const revoked = f.chat.invalidate(); assert.deepEqual(revoked.streamIds, ['stream']);
  assert.equal((await main.stopDesktopStream('stream', true)).executorProof.source, 'revoked-preflight');
  ready.resolve(); await assert.rejects(accepting, { code: 'HARDWARE_TICKET_STALE' }); assert.equal(starts, 0);
});

test('normal settlement waits actual children before ending turn', async () => {
  const f = chatFixture(); f.admit(); const main = mainFixture(f.chat); main.children = true;
  const controller = turnController(); controller.execution = Promise.resolve();
  const pending = main.settleHardwareDesktopTurn('stream', controller, { channel: 'llm:done', payload: { text: 'Final.' } });
  await tick(); assert.equal(main.notifications.length, 0);
  main.children = false; await pending; assert.equal(main.notifications.length, 1); assert.equal(main.unconfirmed.length, 0);
});

test('canceled children that never exit yield bounded exact unconfirmed notice and no terminal flag', async () => {
  const f = chatFixture(); f.admit(); const main = mainFixture(f.chat); main.children = true;
  const wait = main.awaitHardwareChildDrain; main.awaitHardwareChildDrain = id => wait(id, 15);
  const controller = turnController(); controller.execution = Promise.resolve(); controller.abort();
  await main.settleHardwareDesktopTurn('stream', controller, { channel: 'llm:done', payload: { text: 'Final.' } });
  assert.equal(main.notifications.length, 0); assert.equal(main.unconfirmed.length, 1);
  assert.equal(main.unconfirmed[0].ticketId, f.id); assert.equal(main.unconfirmed[0].code, 'HARDWARE_CHILD_DRAIN_UNCONFIRMED');
  assert.equal(f.chat.runFor('stream').terminalNotified, undefined);
});

test('hung canceled postdone consumer yields unconfirmed notice, while stale runtime callback never sets terminal flag', async () => {
  const held = deferred(), f = chatFixture(() => held.promise); f.admit(); f.chat.delta('stream', 'Already started.'); const main = mainFixture(f.chat);
  const wait = main.awaitHardwareSettlement; main.awaitHardwareSettlement = promise => wait(promise, 15);
  const controller = turnController(); controller.execution = Promise.resolve(); controller.abort();
  await main.settleHardwareDesktopTurn('stream', controller, { channel: 'llm:done', payload: { text: 'Final.' } });
  assert.equal(main.notifications.length, 0); assert.equal(main.unconfirmed[0].code, 'HARDWARE_QUEUE_DRAIN_UNCONFIRMED');
  const run = f.chat.runFor('stream'); assert.equal(run.terminalNotified, undefined);
  main.hardwareRuntime.voiceRuntime.onTurnSettled = () => ({ ok: false, code: 'VOICE_RUNTIME_COMPLETION_STALE' });
  held.resolve(); await run.completion;
  // Keep the exact captured host run discoverable for the stale-ACK probe.
  f.chat.revokedRuns.set('stream', run);
  await main.settleHardwareDesktopTurn('stream', controller, { channel: 'llm:done', payload: { text: 'Final.' } });
  assert.equal(run.terminalNotified, undefined);
});

test('manual abort pending before new PTT remains an exact executor obligation even with no speech consumer', async t => {
  const f = chatFixture(); f.admit(); f.chat.markExecution('stream');
  const main = mainFixture(f.chat), held = deferred(), controller = turnController(); controller.execution = held.promise;
  main.streams.set('stream', controller);
  // This is the actual llm:abort order: detach chat first, then await executor.
  await f.chat.cancel('stream'); const manualAbort = main.stopDesktopStream('stream');
  assert.equal(f.chat.runs.size, 0); assert.equal(f.chat.speechRuns.size, 0);
  const revoked = f.chat.invalidate(); assert.deepEqual(revoked.streamIds, ['stream']); assert.equal(revoked.tickets[0].ticketId, f.id);
  const value = operation(revoked), helper = renderer(t, id => main.stopDesktopStream(id, true)), ledger = new HardwareCancellationLedger({ timeoutMs: 15 });
  assert.equal((await ledger.capture(value, { pending: helper.cancel(value) })).code, 'HARDWARE_CANCEL_PROOF_TIMEOUT');
  const proof = await ledger.read(value); assert.equal(proof.executor, 'unknown'); assert.equal(proof.renderer, 'unknown'); assert.equal(proof.hostQueues, 'confirmed');
  held.resolve(); assert.equal((await manualAbort).ok, true); await tick();
  assert.deepEqual(f.chat.invalidate().streamIds, []); // Actual exit proof releases it.
  assert.equal((await ledger.read(value)).executor, 'unknown'); // Timed-out op cannot borrow a late receipt.
});

test('revoked retention cannot discard unresolved executors under pressure; admission stops at the bound', async () => {
  const chat = new HardwareChat({ getTarget: () => ({ id: 'a' }), send: () => true, onReply: () => {} });
  const ids = [];
  for (let i = 0; i < 128; i++) {
    const ticket = chat.issue({ deviceId: 'd', sessionId: 's', text: 'hello' }); assert(ticket);
    const streamId = `stream-${i}`; ids.push(streamId);
    chat.admit({ hardwareTicketId: ticket, botId: 'a', streamId, sourceMessageId: 'message' }, { id: 'message', text: 'hello' });
    chat.markExecution(streamId); await chat.cancel(streamId);
  }
  assert.equal(chat.revokedRuns.size, 128); assert.equal(chat.issue({ deviceId: 'd', sessionId: 's', text: 'overflow' }), null);
  const snapshot = chat.invalidate(); assert.deepEqual(snapshot.streamIds, ids); assert.equal(snapshot.tickets.length, 128);
  chat.noteExecution('stream-0', { streamId: 'stream-0', confirmed: true, source: 'controller-execution', status: 'canceled' });
  assert(chat.issue({ deviceId: 'd', sessionId: 's', text: 'capacity after actual proof' }));
  assert.equal(chat.revokedRuns.has('stream-0'), false); assert.equal(chat.revokedRuns.has('stream-1'), true);
});

function virtualTimers(main) {
  let now = 0, nextId = 0; const timers = new Map();
  main.setTimeout = (callback, ms) => { const id = ++nextId; timers.set(id, { callback, at: now + ms }); return id; };
  main.clearTimeout = id => timers.delete(id);
  main.performance = { now: () => now };
  return { timers, async advance(ms) {
    const target = now + ms;
    while (true) {
      const due = [...timers].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      now = due[1].at; timers.delete(due[0]); due[1].callback(); await tick();
    }
    now = target; await tick();
  } };
}

test('healthy normal playback lasting over eight seconds waits actual lifecycle without truncation', async () => {
  const held = deferred(), f = chatFixture(() => held.promise); f.admit(); const main = mainFixture(f.chat), clock = virtualTimers(main);
  const controller = turnController(), run = f.chat.runs.get('stream');
  const pending = main.settleHardwareDesktopTurn('stream', controller, { channel: 'llm:done', payload: { text: 'A healthy long reply.' } }, { streamId: 'stream', botId: 'a', status: 'succeeded' });
  await tick(); assert.equal(run.finished, true); assert.equal(clock.timers.size, 0);
  await clock.advance(9000);
  assert.equal(main.notifications.length, 0); assert.equal(main.unconfirmed.length, 0); assert.equal(run.controller.signal.aborted, false);
  held.resolve({ ok: true }); await pending;
  assert.equal(main.notifications.length, 1); assert.equal(main.notifications[0].outcome, 'succeeded'); assert.equal(main.unconfirmed.length, 0);
  assert.equal(clock.timers.size, 0);
});

test('cancellation after long normal playback starts its own eight-second unknown deadline', async () => {
  const held = deferred(), f = chatFixture(() => held.promise); f.admit(); const main = mainFixture(f.chat), clock = virtualTimers(main);
  const pending = main.settleHardwareDesktopTurn('stream', turnController(), { channel: 'llm:done', payload: { text: 'A healthy long reply.' } }, { streamId: 'stream', botId: 'a', status: 'succeeded' });
  await tick(); await clock.advance(9000); assert.equal(main.unconfirmed.length, 0);
  f.chat.cancel('stream'); await tick(); assert.equal(clock.timers.size, 1);
  await clock.advance(7999); assert.equal(main.unconfirmed.length, 0);
  await clock.advance(1); await pending;
  assert.equal(main.notifications.length, 0); assert.equal(main.unconfirmed[0].code, 'HARDWARE_QUEUE_DRAIN_UNCONFIRMED');
  held.resolve(); await tick(); assert.equal(main.notifications.length, 0); assert.equal(clock.timers.size, 0);
});

test('immediately aborted or already stale playback keeps bounded cleanup without a healthy exemption', async () => {
  for (const kind of ['aborted', 'stale']) {
    const held = deferred(), f = chatFixture(() => held.promise); f.admit(); f.chat.delta('stream', 'Already speaking.');
    const run = f.chat.runs.get('stream'), main = mainFixture(f.chat), clock = virtualTimers(main);
    if (kind === 'aborted') f.chat.cancel('stream'); else f.chat.epoch++; // Probe stale identity before its abort event.
    const pending = main.awaitHardwarePlayback(run, held.promise); await tick(); assert.equal(clock.timers.size, 1);
    await clock.advance(8000); assert.equal(await pending, false);
    held.resolve(); await tick(); assert.equal(clock.timers.size, 0);
  }
});

test('healthy delegated child lasting over five seconds is never automatically canceled by parent completion', async () => {
  const f = chatFixture(); f.admit(); const main = mainFixture(f.chat), clock = virtualTimers(main); main.children = true;
  const run = f.chat.runs.get('stream'), controller = turnController();
  const pending = main.settleHardwareDesktopTurn('stream', controller, { channel: 'llm:done', payload: { text: 'Child has finished.' } }, { streamId: 'stream', botId: 'a', status: 'succeeded' });
  await tick(); await clock.advance(6000);
  assert.equal(main.notifications.length, 0); assert.equal(main.unconfirmed.length, 0);
  assert.equal(run.controller.signal.aborted, false); assert.equal(controller.signal.aborted, false); assert.equal(run.finished, false);
  assert.equal(f.chat.runs.get('stream'), run, 'exact healthy run stays live for runtime lease renewal');
  main.children = false; await clock.advance(250); await pending;
  assert.equal(main.notifications.length, 1); assert.equal(main.unconfirmed.length, 0); assert.equal(clock.timers.size, 0);
});

test('user abort after long healthy child execution starts a five-second cleanup deadline', async () => {
  for (const kind of ['chat-abort', 'executor-abort']) {
    const f = chatFixture(); f.admit(); const main = mainFixture(f.chat), clock = virtualTimers(main); main.children = true;
    const controller = turnController(), run = f.chat.runs.get('stream');
    const pending = main.settleHardwareDesktopTurn('stream', controller, { channel: 'llm:done', payload: { text: 'Waiting for child.' } }, { streamId: 'stream', botId: 'a', status: 'succeeded' });
    await tick(); await clock.advance(6000); assert.equal(main.unconfirmed.length, 0);
    if (kind === 'chat-abort') f.chat.cancel('stream'); else controller.abort();
    await tick(); await clock.advance(4999); assert.equal(main.unconfirmed.length, 0);
    await clock.advance(1); await pending;
    assert.equal(main.notifications.length, 0); assert.equal(main.unconfirmed.length, 1);
    assert.equal(main.unconfirmed[0].code, 'HARDWARE_CHILD_DRAIN_UNCONFIRMED'); assert.equal(run.terminalNotified, undefined);
    assert.equal(clock.timers.size, 0);
    main.children = false; await clock.advance(250); assert.equal(main.notifications.length, 0, 'late exit cannot upgrade an unconfirmed completion');
  }
});

test('stale exact child owner without an abort event cannot receive an unlimited healthy wait', async () => {
  const f = chatFixture(); f.admit(); const main = mainFixture(f.chat), clock = virtualTimers(main); main.children = true;
  const run = f.chat.runs.get('stream'), pending = main.awaitHardwareChildDrain('stream', 5000, run);
  await tick(); f.chat.epoch++; await clock.advance(250); // Existing identity check detects stale owner.
  await clock.advance(4999); let ended = false; pending.then(() => { ended = true; }); await tick(); assert.equal(ended, false);
  await clock.advance(1); assert.equal(await pending, false); assert.equal(clock.timers.size, 0);
});


test('contradictory successful receipt without a matching done terminal never proves or completes the hardware turn', async () => {
  for (const terminal of [undefined, { channel: 'llm:error', payload: { code: 'FAILED' } }]) {
    const f = chatFixture(); f.admit(); const run = f.chat.runFor('stream'), main = mainFixture(f.chat);
    await main.settleHardwareDesktopTurn('stream', turnController(), terminal,
      { streamId: 'stream', botId: 'a', status: 'succeeded', durable: true });
    assert.equal(main.notifications.length, 0);
    assert.equal(main.unconfirmed[0].code, 'HARDWARE_EXECUTOR_SETTLEMENT_UNCONFIRMED');
    assert.equal(run.executionProof, undefined); assert.equal(run.terminalNotified, undefined);
    await f.chat.cancel('stream');
  }
});
