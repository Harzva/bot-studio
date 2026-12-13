'use strict';
const { tr } = require('./helpers/ui-copy');
const { create: createComposerDrafts } = require('../renderer/openbot-composer-drafts');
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
function fixture(options = {}) {
  const bot = { id: 'worker', model: 'owned', messages: [{ id: 'new_user', role: 'user', text: 'New goal' }] };
  const previous = { id: 'old', botId: bot.id, text: 'Partial answer', node: null, typing: null };
  const events = Object.create(null);
  const input = { value: '', selectionStart:0, selectionEnd:0, scrollTop:0,
    addEventListener(name,fn){events[name]=fn;},setSelectionRange(start,end){this.selectionStart=start;this.selectionEnd=end;} };
  const personalComposer=createComposerDrafts(input);
  const composerKey=JSON.stringify(['personal',bot.id]);personalComposer.bind(composerKey);
  function type(value){input.value=value;input.selectionStart=input.selectionEnd=value.length;events.input();}
  function lease(value){type(value);return personalComposer.take(composerKey);}
  const pending = { worker: previous }, saveGate = deferred(), ack = deferred(), abort = deferred(), nextAbort = deferred();
  const calls = [], stopCalls = [], notices = [], redraws = [], context = {
    tr, personalComposer, window: {},
    providerModelForBot: () => 'owned-model',
    nativeBrowserBotId: null, nativeComputerMode: 'browser', nativeComputerSnapshotKey: null,
    // Button DOM is outside this save/stop ordering fixture; choice clearing is real.
    syncNativeBrowserChoice() {},
    state: { activeId: bot.id, showProgress: false }, correctionDrafts: Object.create(null), boardNotices: {}, brainPausedRuns: {},
    pendingByBot: pending, unread: {}, bridge: {
      steerChat: request => { calls.push(request); return ack.promise; }, abort: id => { stopCalls.push(id); return id === 'old' ? abort.promise : nextAbort.promise; }
    }, CTX: { assemble: value => ({ messages: value.messages.map(item => ({ role: item.role, content: item.text })) }) },
    modelContextOptions: () => ({}), now: Date.now, $: () => input, botById: id => id === bot.id ? bot : null,
    pendingFor: id => pending[id] || null, setPendingFor: (id, value) => { pending[id] = value; },
    save() {}, flush: () => saveGate.promise, syncBrainActivity() {}, updateActiveBusy() {}, refreshBoard() {},
    toast: value => notices.push(value), clearPendingStatus() {}, appendTyping: () => null,
    renderPendingStatus() {}, ensurePendingUi() {}, setPendingStatus() {},
    renderChat: () => { redraws.push(pending.worker); },
    fillBubble() {}, appendMsg() {}, failPending: (...args) => { throw new Error('Unexpected failure: ' + args); }
  };
  // Opt-in real bridge branch: default fixtures keep the legacy steerChat-only path.
  const idle = botId => ({ botId, binding: { revision: 7 }, state: { status: 'idle' }, busy: false });
  const preStop = { chat: [], resolve: [], inspect: [], llmStop: [] };
  if (options.preStop) Object.assign(context.bridge, {
    llmStop: async id => { preStop.llmStop.push(id); return options.llmStop ? options.llmStop(id) : { ok: true }; },
    inspectExecutor: async botId => { preStop.inspect.push(botId); return (options.inspect || idle)(botId); },
    resolveExecutor: async request => { preStop.resolve.push(request); return { ok: true }; },
    chat: request => { preStop.chat.push(request); return Promise.resolve({ ok: true, streamId: request.streamId }); }
  });
  vm.createContext(context);
  vm.runInContext(['clearNativeComputerChoice', 'pendingFinalizedInBot', 'smartRouteDiagnoseErrorText', 'activateCorrectionDraft', 'queueCorrection', 'stopReceiptConfirmed', 'stopReceiptError', 'settleConfirmedCanceledStream', 'stopStreamingFor', 'handleDesktopSteeringReceipt', 'pendingFromEvent', 'sendBotMessage'].map(actual).join('\n'), context);
  return { context, bot, previous, pending, input, saveGate, ack, abort, nextAbort, calls, stopCalls, notices, redraws, personalComposer, composerKey, type, lease, preStop };
}

test('correction keeps the old stream live until durable host acceptance; failed save preserves the draft', async () => {
  const f = fixture(); f.context.queueCorrection(f.bot, f.previous, 'New goal', f.lease('New goal'));
  assert.equal(f.context.pendingFromEvent({ streamId: 'old' }), f.previous);
  f.saveGate.resolve({ ok: false, message: 'owned disk failure' }); await tick();
  assert.equal(f.pending.worker, f.previous); assert.equal(f.calls.length, 0);
  assert.equal(f.input.value, 'New goal'); assert.equal(f.context.correctionDrafts.worker, undefined);
});

test('queued receipt switches identity once; late old events cannot become the new answer', async () => {
  const f = fixture(); f.context.queueCorrection(f.bot, f.previous, 'New goal', f.lease('New goal'));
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
  const f = fixture(); f.context.queueCorrection(f.bot, f.previous, 'New goal', f.lease('New goal'));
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
  assert.deepEqual(f.redraws, [null], 'remove stale progress only after pending is truly cleared');
});

test('terminal canceled receipt clears only the exact Bot stream and preserves its partial output', () => {
  const f = fixture();
  const other = { id: 'other-live', botId: 'other', text: 'Other Bot output', node: null, typing: null };
  f.pending.other = other;
  f.context.handleDesktopSteeringReceipt({ botId: 'worker', streamId: 'old', status: 'canceling' });
  assert.equal(f.pending.worker, f.previous, 'canceling is not the terminal confirmation');
  f.context.handleDesktopSteeringReceipt({ botId: 'worker', streamId: 'newer', status: 'canceled' });
  assert.equal(f.pending.worker, f.previous, 'a late cancellation cannot clear a newer stream');
  f.context.handleDesktopSteeringReceipt({ botId: 'other', streamId: 'old', status: 'canceled' });
  assert.equal(f.pending.worker, f.previous, 'a receipt for another Bot cannot clear this stream');
  assert.equal(f.pending.other, other);

  f.context.handleDesktopSteeringReceipt({ botId: 'worker', streamId: 'old', status: 'canceled' });
  assert.equal(f.pending.worker, null);
  assert.equal(f.pending.other, other);
  assert.match(f.bot.messages.at(-1).text, /Partial answer.*已取消/);
  assert.equal(f.bot.messages.at(-1).stopped, true);
  assert.match(f.context.boardNotices.worker, /执行器已取消本轮/);
  assert.equal(f.context.pendingFromEvent({ botId: 'worker', streamId: 'old' }), null,
    'late deltas from the canceled stream are ignored after terminal confirmation');
  assert.deepEqual(f.redraws, [null]);
});

test('failed cleanup keeps a visible stop state and does not claim successful exit', async () => {
  const f = fixture(); const stop = f.context.stopStreamingFor('worker', true);
  f.abort.resolve({ ok: false, code: 'AGENT_CLEANUP_FAILED', message: 'not exited' }); await stop;
  assert.equal(f.pending.worker, f.previous);
  assert.match(f.context.boardNotices.worker, /停止未确认/);
  assert.equal(f.previous.stopUnconfirmed, true);
  assert.equal(f.context.sendBotMessage('worker', 'Cannot overlap unknown cleanup'), false);
});

test('stopping while a correction snapshot saves cannot dispatch that correction later', async () => {
  const f = fixture(); f.context.queueCorrection(f.bot, f.previous, 'New goal', f.lease('New goal'));
  const stop = f.context.stopStreamingFor('worker', true);
  f.abort.resolve({ ok: true }); await stop;
  f.saveGate.resolve({ ok: true }); await tick();
  assert.equal(f.calls.length, 0); assert.equal(f.pending.worker, null);
});

test('stop also drains an accepted correction whose queued ack had not reached the renderer', async () => {
  const f = fixture(); f.context.queueCorrection(f.bot, f.previous, 'New goal', f.lease('New goal'));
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

function viewFixture() {
  class Element {
    constructor(tag) { this.tagName = tag; this.children = []; this.parentNode = null; this.className = ''; this.attributes = {}; this.dataset = {}; this.value = ''; this._text = ''; this.textWrites = 0; }
    get isConnected() { return this.root || !!this.parentNode?.isConnected; }
    get textContent() { return this._text; }
    set textContent(value) { this._text = String(value); this.textWrites++; }
    appendChild(node) { if (node.parentNode) node.remove(); this.children.push(node); node.parentNode = this; return node; }
    insertBefore(node, next) { if (node.parentNode) node.remove(); const at = this.children.indexOf(next); this.children.splice(at < 0 ? this.children.length : at, 0, node); node.parentNode = this; }
    removeChild(node) { this.children = this.children.filter(item => item !== node); node.parentNode = null; }
    remove() { this.parentNode?.removeChild(this); }
    querySelector(selector) { return this.children.find(node => selector.slice(1).split('.').every(name => node.className.split(' ').includes(name))) || null; }
    setAttribute(key, value) { this.attributes[key] = String(value); }
    getAttribute(key) { return this.attributes[key] ?? null; }
    hasAttribute(key) { return Object.hasOwn(this.attributes, key); }
    removeAttribute(key) { delete this.attributes[key]; }
    get classList() { return { toggle: (name, on) => { const items = new Set(this.className.split(' ').filter(Boolean)); if (on) items.add(name); else items.delete(name); this.className = [...items].join(' '); } }; }
  }
  const messages = new Element('div'), input = new Element('textarea'), button = new Element('button');
  const browserButton = new Element('button');
  messages.root = true; input.placeholder = '发一句话';
  const current = { id:'new', botId:'worker', text:'', queuedCorrection:true }, other = { id:'other', botId:'other', text:'' };
  const pending = { worker:current, other };
  // Capture UI synchronization is outside this steering/status DOM fixture.
  const context = { window: {}, syncAppObservationUi() {}, syncComposerTaskTargets() {}, tr, nativeBrowserBotId:null, nativeComputerMode:'browser', nativeComputerSnapshotKey:null,
    state:{activeId:'worker',showProgress:true}, correctionDrafts:{}, document:{createElement: tag => new Element(tag)},
    $: selector => ({'#messages':messages,'#chat-input':input,'#btn-send':button,'#native-browser-toggle':browserButton})[selector],
    activeBot: () => ({id:context.state.activeId,toolsEnabled:true}), activePending: () => pending[context.state.activeId], pendingFor: id => pending[id] || null,
    refreshBoard() {}, scrollChat() {}, appendMsg: (role,text) => { const node = new Element('div'); node.className = 'msg '+role; node.textContent = text; messages.appendChild(node); return node; }
  };
  vm.createContext(context);
  vm.runInContext(['pendingStatusFeedback','pendingFinalizedInBot','clearPendingStatus','renderPendingStatus','setPendingStatus','appendTyping','ensurePendingUi','setBusy','clearNativeComputerChoice','nativeComputerReady','syncNativeBrowserChoice','updateActiveBusy'].map(actual).join('\n'), context);
  return {context,current,other,pending,messages,input,button,browserButton,resetDom: () => { for(const node of messages.children.slice()) node.remove(); }, statuses: () => messages.children.filter(node => node.className === 'msg status')};
}

test('one-turn browser choice is ready only while idle and clears before a run drains or its Bot changes', () => {
  const f = viewFixture(); f.pending.worker = null;
  f.browserButton.setAttribute('data-browser-bot', 'worker');
  f.browserButton.setAttribute('data-browser-ready', 'true');
  f.context.nativeBrowserBotId = 'worker';
  f.context.updateActiveBusy();
  assert.equal(f.browserButton.getAttribute('aria-pressed'), 'true');
  assert.equal(f.browserButton.disabled, false);
  f.pending.worker = f.current; f.current.stopping = true;
  f.context.updateActiveBusy();
  assert.equal(f.browserButton.getAttribute('aria-pressed'), 'false');
  assert.equal(f.context.nativeBrowserBotId, null);
  assert.equal(f.browserButton.disabled, true);
  f.context.state.activeId = 'other'; f.context.updateActiveBusy();
  assert.equal(f.browserButton.getAttribute('aria-pressed'), 'false');
});

test('critical queue feedback survives progress-off, Bot switches and a rebuilt message DOM without duplicate announcements', () => {
  const f = viewFixture(); f.context.state.showProgress = false;
  f.context.ensurePendingUi(f.current);
  assert.equal(f.statuses().length, 1); assert.match(f.current.statusNode.textContent, /更正已保存.*等待上一轮退出/);
  assert.equal(f.current.statusNode.getAttribute('role'), 'status');
  assert.equal(f.current.statusNode.getAttribute('aria-live'), 'polite');
  const writes = f.current.statusNode.textWrites;
  f.context.setPendingStatus('Old ordinary status'); f.context.ensurePendingUi(f.current);
  assert.equal(f.statuses().length, 1); assert.equal(f.current.statusNode.textWrites, writes);
  f.context.state.activeId = 'other'; f.resetDom(); f.context.ensurePendingUi(f.other);
  assert.equal(f.statuses().length, 0, 'another Bot cannot inherit the old queue state');
  f.context.state.activeId = 'worker'; f.context.ensurePendingUi(f.current);
  assert.equal(f.statuses().length, 1); assert.match(f.current.statusNode.textContent, /等待上一轮退出/);
  assert.equal(f.messages.children.some(node => node.className === 'typing'), false);
});

test('stop feedback wins over late ordinary progress and keeps draft plus honest controls until actual idle', () => {
  const f = viewFixture(); f.current.stopping = true; f.input.value = 'Keep unsent draft';
  f.context.ensurePendingUi(f.current); f.context.updateActiveBusy();
  f.context.setPendingStatus('Thinking again');
  assert.match(f.current.statusNode.textContent, /正在停止.*等待执行器退出/);
  assert.match(f.button.getAttribute('aria-label'), /正在停止|等待/);
  assert.doesNotMatch(f.input.placeholder, /Enter.*发送/);
  assert.equal(f.input.value, 'Keep unsent draft');
  f.current.stopping = false; f.current.stopUnconfirmed = true; f.current.stopError = 'owned cleanup failure';
  f.context.ensurePendingUi(f.current); f.context.updateActiveBusy();
  assert.match(f.current.statusNode.textContent, /停止未确认.*owned cleanup failure/);
  assert.doesNotMatch(f.current.statusNode.textContent, /已停止/);
  f.context.setBusy(null); f.context.clearPendingStatus(f.current);
  assert.equal(f.statuses().length, 0); assert.equal(f.button.getAttribute('aria-label'), '发送');
  assert.equal(f.input.placeholder, '发一句话'); assert.equal(f.input.value, 'Keep unsent draft');
});

test('ordinary progress stays hidden when disabled while saved correction progress remains explicit', () => {
  const f = viewFixture(); f.current.queuedCorrection = false; f.current.statusText = 'Ordinary tool status'; f.context.state.showProgress = false;
  f.context.ensurePendingUi(f.current); assert.equal(f.statuses().length, 0);
  f.context.correctionDrafts.worker = {activated:false,accepted:false};
  f.context.ensurePendingUi(f.current); assert.match(f.current.statusNode.textContent, /正在保存更正/);
  delete f.context.correctionDrafts.worker; f.current.correctionRunning = true;
  f.context.ensurePendingUi(f.current); assert.match(f.current.statusNode.textContent, /按更正后的目标继续/);
  assert.equal(f.statuses().length, 1);
});

test('required wait and stop text replace typing dots while ordinary running may keep its activity indicator', () => {
  const f = viewFixture(); f.context.ensurePendingUi(f.current);
  assert.equal(f.messages.children.filter(node => node.className === 'typing').length, 0);
  assert.equal(f.current.statusNode.dataset.pendingStatusGeneric, 'false');
  f.current.queuedCorrection = false; f.current.statusText = '正在处理…';
  f.context.ensurePendingUi(f.current);
  assert.equal(f.current.statusNode.dataset.pendingStatusGeneric, 'true');
  f.current.statusText = 'Ordinary running';
  f.context.ensurePendingUi(f.current);
  assert.equal(f.messages.children.filter(node => node.className === 'typing').length, 1);
  assert.equal(f.current.statusNode.dataset.pendingStatusGeneric, 'false');
  f.current.stopping = true; f.context.renderPendingStatus(f.current);
  assert.equal(f.current.statusNode.dataset.pendingStatusGeneric, 'false');
  assert.equal(f.messages.children.filter(node => node.className === 'typing').length, 0);
  assert.equal(f.statuses().length, 1);
  assert.match(f.current.statusNode.textContent, /正在停止/);
});

test('a missing stop acknowledgement cannot clear pending or allow another request', async () => {
  const f = fixture(); f.context.bridge.abort = async () => undefined;
  await f.context.stopStreamingFor('worker', true);
  assert.equal(f.pending.worker, f.previous);
  assert.equal(f.previous.stopUnconfirmed, true);
  assert.equal(f.context.sendBotMessage('worker', 'Cannot start before proof of exit'), false);
  assert.doesNotMatch(f.context.boardNotices.worker, /已停止生成/);
});

test('an unknown old stop acknowledgement cannot be hidden by a successful queued correction stop', async () => {
  const f = fixture();
  f.context.bridge.abort = async id => { f.stopCalls.push(id); return id === 'old' ? undefined : {ok:true}; };
  f.context.queueCorrection(f.bot, f.previous, 'New goal', f.lease('New goal')); f.saveGate.resolve({ok:true}); await tick();
  const id = f.calls[0].streamId;
  const stopped = f.context.stopStreamingFor('worker', true);
  await tick(); f.ack.resolve({ok:true,streamId:id}); await stopped; await tick();
  assert.deepEqual(f.stopCalls, ['old',id], 'both exact streams must receive cancellation despite the first unknown response');
  assert.equal(f.pending.worker, f.previous); assert.equal(f.previous.stopUnconfirmed, true);
  assert.equal(f.context.sendBotMessage('worker','Must still wait'),false);
});

test('failed correction recovery follows its captured composer owner after a Bot switch', async () => {
  const f=fixture();f.context.queueCorrection(f.bot,f.previous,'New goal',f.lease('New goal'));
  f.context.state.activeId='other';f.personalComposer.bind(JSON.stringify(['personal','other']));f.type('Other Bot draft');
  f.saveGate.resolve({ok:false,message:'owned save failure'});await tick();
  assert.equal(f.input.value,'Other Bot draft');f.personalComposer.bind(f.composerKey);assert.equal(f.input.value,'New goal');
});

test('a Board correction without a personal composer lease never injects text into personal chat', async () => {
  const f=fixture();f.context.queueCorrection(f.bot,f.previous,'Board correction');
  f.saveGate.resolve({ok:false,message:'owned save failure'});await tick();
  assert.equal(f.input.value,'');assert.equal(f.pending.worker,f.previous);
});

const UNCONFIRMED_STOPS = [
  ['lost receipt', async () => undefined],
  ['rejected receipt', async () => ({ ok: false, code: 'AGENT_CLEANUP_FAILED', message: 'old run not exited' })],
  ['thrown stop', async () => { throw new Error('owned stop timed out'); }]
];
const unknownInspect = (runId, reason = 'ABORTED') => () => ({ botId: 'worker', binding: { revision: 7 }, state: { status: 'unknown', runId, reason }, busy: false });

test('owned outcome boundary: lost, rejected or thrown old-stop receipts never submit an explicit correction', async () => {
  for (const [label, llmStop] of UNCONFIRMED_STOPS) {
    const f = fixture({ preStop: true, llmStop });
    f.context.queueCorrection(f.bot, f.previous, 'New goal', f.lease('New goal'));
    f.saveGate.resolve({ ok: true }); await tick();
    assert.equal(f.preStop.chat.length, 0, label + ': correction must not reach chat');
    assert.equal(f.calls.length, 0, label + ': correction must not fall back to steerChat');
    assert.equal(f.preStop.resolve.length, 0, label + ': unknown outcome must not be resolved');
    assert.equal(f.pending.worker, f.previous, label + ': old stream remains the active identity');
  }
});

test('owned outcome boundary: a foreign ABORTED unknown is not auto-resolved or treated as idle for correction', async () => {
  const f = fixture({ preStop: true, inspect: unknownInspect('foreign-run') });
  f.context.queueCorrection(f.bot, f.previous, 'New goal', f.lease('New goal'));
  f.saveGate.resolve({ ok: true }); await tick();
  assert.deepEqual(f.preStop.resolve, [], 'an ABORTED reason from another run cannot authorize resolution');
  assert.equal(f.preStop.chat.length, 0, 'an unknown outcome is not proof that the Bot is idle');
  assert.equal(f.calls.length, 0);
  assert.equal(f.pending.worker, f.previous);
});

test('owned outcome boundary: a trusted stop with idle inspection submits the explicit correction exactly once', async () => {
  const f = fixture({ preStop: true });
  f.context.queueCorrection(f.bot, f.previous, 'New goal', f.lease('New goal'));
  f.saveGate.resolve({ ok: true }); await tick();
  assert.deepEqual(f.preStop.llmStop, ['old']);
  assert.equal(f.preStop.chat.length, 1, 'the explicit correction is submitted once');
  assert.equal(f.calls.length, 0);
  assert.equal(f.preStop.resolve.length, 0, 'nothing is resolved when cleanup is already proven');
  assert.equal(f.pending.worker.id, f.preStop.chat[0].streamId, 'the accepted correction becomes the active stream');
});

test('owned outcome boundary: an explicit stop keeps an owned ABORTED unknown outcome for the operator', async () => {
  const f = fixture({ preStop: true, inspect: unknownInspect('old') });
  await f.context.stopStreamingFor('worker', true);
  assert.equal(f.pending.worker, null, 'a confirmed stop settles the visible stream');
  assert.deepEqual(f.preStop.resolve, [], 'the stop button must not auto-resolve the unknown outcome');
});

test('owned outcome boundary: an explicit stop keeps a foreign ABORTED unknown outcome without resolving it', async () => {
  const f = fixture({ preStop: true, inspect: unknownInspect('foreign-run') });
  await f.context.stopStreamingFor('worker', true);
  assert.equal(f.pending.worker, null);
  assert.deepEqual(f.preStop.resolve, [], 'an ABORTED reason from another run must not be auto-resolved by the stop button');
});

test('owned outcome boundary: a lost or rejected stop-button receipt keeps the stream and never resolves unknown', async () => {
  for (const [label, llmStop] of UNCONFIRMED_STOPS) {
    const f = fixture({ preStop: true, llmStop, inspect: unknownInspect('old') });
    await f.context.stopStreamingFor('worker', true);
    assert.equal(f.pending.worker, f.previous, label + ': stream stays until exit is confirmed');
    assert.equal(f.previous.stopUnconfirmed, true, label);
    assert.equal(f.preStop.resolve.length, 0, label + ': unknown must not be resolved without a trusted stop');
    assert.equal(f.context.sendBotMessage('worker', 'Cannot start before proof of exit'), false, label);
  }
});
