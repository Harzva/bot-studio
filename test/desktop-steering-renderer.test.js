'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const html = fs.readFileSync(path.join(__dirname, '../renderer/index.html'), 'utf8');
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const tick = () => new Promise(resolve => setImmediate(resolve));
function actual(name) {
  const pattern = new RegExp('\\n(?:async )?function ' + name + '\\(');
  const start = html.search(pattern); assert(start >= 0, name);
  const tail = html.slice(start + 1), next = /\n(?:async )?function /.exec(tail);
  assert(next, name); return tail.slice(0, next.index);
}
function fixture() {
  const bot = { id: 'worker', model: 'owned', messages: [{ id: 'new_user', role: 'user', text: 'New goal' }] };
  const previous = { id: 'old', botId: bot.id, text: 'Partial answer', node: null, typing: null };
  const pending = { worker: previous }, input = { value: '' }, saveGate = deferred(), ack = deferred(), abort = deferred(), nextAbort = deferred();
  const calls = [], stopCalls = [], notices = [], context = {
    state: { activeId: bot.id, showProgress: false }, correctionDrafts: Object.create(null), boardNotices: {}, brainPausedRuns: {},
    pendingByBot: pending, unread: {}, bridge: {
      steerChat: request => { calls.push(request); return ack.promise; }, abort: id => { stopCalls.push(id); return id === 'old' ? abort.promise : nextAbort.promise; }
    }, CTX: { assemble: value => ({ messages: value.messages.map(item => ({ role: item.role, content: item.text })) }) },
    modelContextOptions: () => ({}), now: Date.now, $: () => input, botById: id => id === bot.id ? bot : null,
    pendingFor: id => pending[id] || null, setPendingFor: (id, value) => { pending[id] = value; },
    save() {}, flush: () => saveGate.promise, syncBrainActivity() {}, updateActiveBusy() {}, refreshBoard() {},
    toast: value => notices.push(value), clearPendingStatus() {}, appendTyping: () => null,
    fillBubble() {}, appendMsg() {}, failPending: (...args) => { throw new Error('Unexpected failure: ' + args); }
  };
  vm.createContext(context);
  vm.runInContext(['activateCorrectionDraft', 'queueCorrection', 'stopStreamingFor', 'pendingFromEvent', 'sendBotMessage'].map(actual).join('\n'), context);
  return { context, bot, previous, pending, input, saveGate, ack, abort, nextAbort, calls, stopCalls, notices };
}

test('correction keeps the old stream live until durable host acceptance; failed save preserves the draft', async () => {
  const f = fixture(); f.context.queueCorrection(f.bot, f.previous, 'New goal');
  assert.equal(f.context.pendingFromEvent({ streamId: 'old' }), f.previous);
  f.saveGate.resolve({ ok: false, message: 'owned disk failure' }); await tick();
  assert.equal(f.pending.worker, f.previous); assert.equal(f.calls.length, 0);
  assert.equal(f.input.value, 'New goal'); assert.equal(f.context.correctionDrafts.worker, undefined);
});

test('queued receipt switches identity once; late old events cannot become the new answer', async () => {
  const f = fixture(); f.context.queueCorrection(f.bot, f.previous, 'New goal');
  f.saveGate.resolve({ ok: true }); await tick(); assert.equal(f.calls.length, 1);
  assert.equal(f.pending.worker, f.previous);
  const id = f.calls[0].streamId;
  f.context.activateCorrectionDraft('worker', id);
  assert.equal(f.pending.worker.id, id);
  assert.equal(f.context.pendingFromEvent({ streamId: 'old', botId: 'worker' }), null);
  f.ack.resolve({ ok: true, streamId: id }); await tick();
  assert.equal(f.bot.messages.filter(item => item.id === 'msg_partial_old').length, 1);
});

test('rejected host correction keeps the original stream and restores unsubmitted text', async () => {
  const f = fixture(); f.context.queueCorrection(f.bot, f.previous, 'New goal');
  f.saveGate.resolve({ ok: true }); await tick();
  f.ack.resolve({ ok: false, message: 'expected stream changed' }); await tick();
  assert.equal(f.pending.worker, f.previous); assert.equal(f.input.value, 'New goal');
});

test('stop retains busy identity until exit acknowledgement and rejects send during drain', async () => {
  const f = fixture(); const stop = f.context.stopStreamingFor('worker', true);
  assert.equal(f.pending.worker, f.previous); assert.equal(f.previous.stopping, true);
  assert.equal(f.context.sendBotMessage('worker', 'Do not start yet'), false);
  f.abort.resolve({ ok: true }); await stop;
  assert.equal(f.pending.worker, null);
  assert.equal(f.bot.messages.at(-1).stopped, true);
});

test('failed cleanup keeps a visible stop state and does not claim successful exit', async () => {
  const f = fixture(); const stop = f.context.stopStreamingFor('worker', true);
  f.abort.resolve({ ok: false, code: 'AGENT_CLEANUP_FAILED', message: 'not exited' }); await stop;
  assert.equal(f.pending.worker, f.previous);
  assert.match(f.context.boardNotices.worker, /尚未确认停止/);
});

test('stopping while a correction snapshot saves cannot dispatch that correction later', async () => {
  const f = fixture(); f.context.queueCorrection(f.bot, f.previous, 'New goal');
  const stop = f.context.stopStreamingFor('worker', true);
  f.abort.resolve({ ok: true }); await stop;
  f.saveGate.resolve({ ok: true }); await tick();
  assert.equal(f.calls.length, 0); assert.equal(f.pending.worker, null);
});

test('stop also drains an accepted correction whose queued ack had not reached the renderer', async () => {
  const f = fixture(); f.context.queueCorrection(f.bot, f.previous, 'New goal');
  f.saveGate.resolve({ ok: true }); await tick();
  const id = f.calls[0].streamId;
  const stop = f.context.stopStreamingFor('worker', true);
  f.abort.resolve({ ok: true }); await tick();
  assert.equal(f.pending.worker, f.previous);
  f.ack.resolve({ ok: true, streamId: id }); await tick();
  assert.deepEqual(f.stopCalls, ['old', id]);
  assert.equal(f.pending.worker, f.previous, 'new correction still draining');
  f.nextAbort.resolve({ ok: true }); await stop;
  assert.equal(f.pending.worker, null);
});
