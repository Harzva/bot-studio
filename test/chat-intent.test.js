'use strict';
const { tr } = require('./helpers/ui-copy');
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const turn = () => new Promise(resolve => setImmediate(resolve));
function deferred() { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
function fixture() {
  const source = fs.readFileSync(path.join(__dirname, '../renderer/index.html'), 'utf8');
  const slice = (from, to) => { const a = source.indexOf(from), b = source.indexOf(to, a); assert(a >= 0 && b > a); return source.slice(a, b); };
  const code = slice('function modelContextOptions(', 'var bridge =') + '\n' +
    slice('function smartRouteDiagnoseErrorText(', 'function executorReviewNeeded(') + '\n' +
    slice('function pendingFinalizedInBot(', 'function ensurePendingUi(') + '\n' +
    slice('function clearNativeComputerChoice(', 'function nativeComputerReady(') + '\n' +
    slice('function startReal(', 'function sendMessage(') + '\n' + slice('function stopReceiptConfirmed(', '/* ---------- 摘要') + '\n({startReal,stopStreamingFor});';
  const bots = [{ id: 'a', model: 'a-model', messages: [{ id: 'user-a', role: 'user', text: 'task a' }] },
    { id: 'b', model: 'b-model', messages: [{ id: 'user-b', role: 'user', text: 'task b' }] }];
  const pending = new Map(), saves = [], calls = [], acks = [], aborts = [], failures = [];
  let time = 1000;
  const context = { tr, console, Math, window: {}, pendingChatFailureIds: new Set(), nativeBrowserBotId:null, nativeComputerSnapshotKey:null,
    brainPausedRuns:Object.create(null), presenceOutcomes:Object.create(null), boardNotices:Object.create(null), correctionDrafts:Object.create(null),
    // Browser button rendering is outside save/dispatch ordering; choice clearing
    // still executes the actual renderer function included above.
    syncNativeBrowserChoice() {},
    syncBrainActivity() {}, refreshBoard() {}, refreshPresence() {}, syncExecutorReview() {}, state: { bots, primaryBotId: 'a', activeId: 'a', showProgress: false },
    CTX: require('../src/context'),
    nodeInfo: { local: { runtime: { runtimeId: 'runtime_owned_intent', platform: process.platform },
      executionHost: { id: 'local_owned_intent', name: 'Owned intent host', platform: process.platform } }, execution: null },
    now: () => ++time, pendingFor: id => pending.get(id), setPendingFor: (id, value) => { if (value) pending.set(id, value); else pending.delete(id); },
    updateActiveBusy() {}, activeBot: () => bots[0], botById: id => bots.find(bot => bot.id === id),
    appendTyping() { throw new Error('Progress disabled'); }, providerModelForBot: bot => bot.model,
    flush: () => { const gate = deferred(); saves.push(gate); return gate.promise; },
    bridge: { chat: request => {
      const marker = require('../src/bot-directory-context').MARKER;
      const identity = request.messages.find(m => m.role === 'system' && m.content.startsWith(marker + '\n'));
      assert(identity, 'real renderer assembly supplies identity while retaining save/cancel ordering');
      const data = JSON.parse(identity.content.slice(identity.content.indexOf('\n{') + 1));
      assert.equal(data.self.id, request.botId); assert.equal(data.runtime.platform, process.platform);
      calls.push(request); const ack = deferred(); acks.push(ack); return ack.promise; },
      abort: id => { aborts.push(id); return Promise.resolve({ ok: false, code: 'STREAM_NOT_FOUND', message: 'not started' }); } },
    appendMsg: (role, text) => { failures.push({ role, text }); return { classList: { remove() {} } }; },
    toast: text => failures.push(text), clearPendingStatus() {}, renderPendingStatus() {}, ensurePendingUi() {}, renderChat() {}, save() {}, fillBubble() {} };
  return { ...vm.runInNewContext(code, context), bots, pending, saves, calls, acks, aborts, failures };
}
async function run() {
  const results = [];
  async function test(name, fn) { try { await fn(); results.push('PASS | ' + name); } catch (error) { results.push('FAIL | ' + name + ': ' + error.message); } }
  await test('保存期间停止后，原请求不会启动API、CLI或工具入口', async () => {
    const f = fixture(); f.startReal(f.bots[0]); const id = f.pending.get('a').id;
    await f.stopStreamingFor('a', true); assert.equal(f.pending.size, 0); assert.deepEqual(f.aborts, [id]);
    f.saves[0].resolve({ ok: true }); await turn(); assert.equal(f.calls.length, 0); assert.equal(f.failures.length, 0);
  });
  await test('停止后新轮先保存，旧保存迟到不会派发也不会清掉新轮', async () => {
    const f = fixture(); f.startReal(f.bots[0]); await f.stopStreamingFor('a', true); f.startReal(f.bots[0]); const next = f.pending.get('a').id;
    f.saves[1].resolve({ ok: true }); await turn(); assert.equal(f.calls[0].streamId, next);
    f.saves[0].resolve({ ok: true }); await turn(); assert.equal(f.calls.length, 1); assert.equal(f.pending.get('a').id, next);
    f.acks[0].resolve({ ok: true }); await turn(); assert.equal(f.failures.length, 0);
  });
  await test('旧保存失败不会清掉同Bot新轮或显示旧错误', async () => {
    const f = fixture(); f.startReal(f.bots[0]); await f.stopStreamingFor('a', true); f.startReal(f.bots[0]); const next = f.pending.get('a').id;
    f.saves[0].reject(new Error('obsolete save failed')); await turn(); assert.equal(f.pending.get('a').id, next); assert.equal(f.failures.length, 0);
    f.saves[1].resolve({ ok: true }); await turn(); f.acks[0].resolve({ ok: true }); await turn();
  });
  for (const rejected of [false, true]) await test('旧派发' + (rejected ? '拒绝' : '失败回执') + '不影响同Bot下一轮', async () => {
    const f = fixture(); f.startReal(f.bots[0]); f.saves[0].resolve({ ok: true }); await turn();
    await f.stopStreamingFor('a', true); f.startReal(f.bots[0]); const next = f.pending.get('a').id;
    if (rejected) f.acks[0].reject(new Error('obsolete dispatch')); else f.acks[0].resolve({ ok: false, message: 'obsolete dispatch' });
    await turn(); assert.equal(f.pending.get('a').id, next); assert.equal(f.failures.length, 0);
    f.saves[1].resolve({ ok: true }); await turn(); f.acks[1].resolve({ ok: true }); await turn();
  });
  await test('当前轮保存失败如实报告且不派发，其他Bot仍能继续', async () => {
    const f = fixture(); f.startReal(f.bots[0]); f.startReal(f.bots[1]); const other = f.pending.get('b').id;
    f.saves[0].resolve({ ok: false, message: 'disk full' }); await turn(); assert(!f.pending.has('a')); assert.equal(f.pending.get('b').id, other);
    assert.deepEqual(f.failures, [tr('本轮没有完成', 'This turn did not finish')]);
    const failure = f.bots[0].messages.at(-1);
    assert.equal(failure.role, 'error');
    assert.equal(failure.errorSourceMessageId, 'user-a');
    assert.equal(failure.text, tr('调用失败：', 'Request failed: ') + 'disk full');
    assert.equal(f.calls.length, 0);
    f.saves[1].resolve({ ok: true }); await turn(); assert.equal(f.calls[0].botId, 'b'); f.acks[0].resolve({ ok: true }); await turn();
  });
  await test('带旧streamId的迟到事件不会回退到同Bot新轮，只有无streamId事件兼容Bot归属', async () => {
    const source = fs.readFileSync(path.join(__dirname, '../renderer/index.html'), 'utf8');
    const a = source.indexOf('function pendingFromEvent('), b = source.indexOf('function toolEventLabel(', a);
    const current = { id: 'new-stream', botId: 'a' }, other = { id: 'other-stream', botId: 'b' };
    const pendingByBot = { a: current, b: other };
    const match = vm.runInNewContext(source.slice(a, b) + '\npendingFromEvent', { pendingByBot, pendingFor: id => pendingByBot[id] });
    assert.equal(match({ streamId: 'old-stream', botId: 'a' }), null);
    assert.equal(match({ streamId: 'new-stream', botId: 'a' }), current);
    assert.equal(match({ botId: 'a' }), current); assert.equal(match({ streamId: 'other-stream' }), other);
    assert.equal(match(null), null);
  });
  return results;
}
module.exports = { run };
if (require.main === module) run().then(results => { console.log(results.join('\n')); if (results.some(line => line.startsWith('FAIL'))) process.exitCode = 1; });
