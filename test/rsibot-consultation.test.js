'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createRsiConsultation } = require('../src/rsibot-consultation');

const actor = { kind: 'bot', spaceId: 'space-one', botId: 'worker', instanceId: 'instance-1', taskId: 'task-1' };
const expert = { id: 'grok-rsibot', identity: 'current' };
const opts = { guard() {} };
const methodId = 'method_' + 'b'.repeat(64);
const evidence = { id: methodId, runId: 'run-1', occurrences: 2, covered: false, confirmedGaps: 2 };
const question = { question: '这一类问题该先验证什么？' };

function advice(decision, refs = []) {
  return { finishReason: 'stop', tool_calls: [], text: JSON.stringify({ decision, evidenceIds: refs,
    reason: '重复现象需要按原始回执归因。', missing: ['确认回执是否属于不同任务。'], nextCheck: '用独立输入复现一次。',
    benefit: '减少重复返工。', success: '使用留出的三项任务验证。', rollback: '恢复原配置。' }) };
}

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rsibot-consult-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const state = { expert, entries: [], calls: 0, response: advice('observe') };
  const make = () => createRsiConsultation({ home,
    loadEvidence: (scope, ids) => scope.spaceId === actor.spaceId && scope.botId === actor.botId && scope.instanceId === actor.instanceId
      ? state.entries.filter(item => !ids.length || ids.includes(item.id)) : [], reviewerFor: () => state.expert,
    invoke: async (reviewer, messages, signal) => {
      state.calls += 1;
      assert.equal(reviewer.id, expert.id);
      assert.equal(messages.length, 2);
      assert.match(messages[0].content, /只读任务咨询/);
      assert.deepEqual(Object.keys(JSON.parse(messages[1].content)), ['question', 'evidence']);
      return typeof state.response === 'function' ? state.response(signal) : state.response;
    } });
  return { state, make, service: make() };
}

test('receives sparse-evidence consultation and deduplicates in flight and after restart', async t => {
  const { state, service, make } = fixture(t);
  const first = service.request(actor, question, opts);
  assert.equal(service.request(actor, question, opts), first);
  const completed = await first;
  assert.equal(completed.status, 'completed');
  assert.equal(completed.taskId, actor.taskId);
  assert.equal(completed.advice.decision, 'observe');
  assert.match(completed.advice.nextCheck, /复现/);
  assert.deepEqual(make().status(actor, completed.id, opts.guard), completed);
  assert.deepEqual(make().status({ ...actor, kind: 'owner', taskId: null }, completed.id, opts.guard), completed);
  assert.throws(() => make().status({ ...actor, kind: 'owner', instanceId: 'other-instance' }, completed.id, opts.guard),
    { code: 'RSI_CONSULT_NOT_FOUND' });
  assert.deepEqual(make().request(actor, question, opts), completed);
  assert.equal(state.calls, 1);
  state.entries = [evidence];
  assert.notEqual((await service.request(actor, question, opts)).id, completed.id);
  assert.equal(state.calls, 2);
});

test('closed scope, missing specialist, and wrong references do not invoke the provider', async t => {
  const { state, service } = fixture(t);
  state.entries = [evidence];
  assert.throws(() => service.request({ ...actor, spaceId: 'other-space' }, { ...question, methodIds: [methodId] }, opts),
    { code: 'RSI_CONSULT_SCOPE' });
  assert.throws(() => service.request(actor, question, { guard() { throw new Error('revoked'); } }), /revoked/);
  state.expert = null;
  assert.throws(() => service.request(actor, question, opts), { code: 'RSI_CONSULT_UNAVAILABLE' });
  assert.equal(state.calls, 0);
});

test('requires independently supported evidence of a repeated gap for a RRSI recommendation', async t => {
  const { state, service } = fixture(t);
  state.response = advice('propose-rrsi', [methodId]);
  state.entries = [{ ...evidence, covered: true }];
  assert.equal((await service.request(actor, question, opts)).advice.decision, 'observe');
  state.entries = [{ ...evidence, occurrences: 2, confirmedGaps: 1 }];
  assert.equal((await service.request(actor, question, opts)).advice.decision, 'observe');
  state.entries = [evidence];
  const result = await service.request(actor, question, opts);
  assert.equal(result.advice.decision, 'propose-rrsi');
  assert.match(result.advice.rollback, /恢复/);
  assert.equal(result.status, 'completed');
});

test('rechecks specialist and evidence before dispatching a just-admitted request', async t => {
  const { state, service } = fixture(t);
  const pending = service.request(actor, question, opts);
  state.expert = null;
  assert.equal((await pending).status, 'unknown');
  assert.equal(state.calls, 0);
});

test('keeps ambiguous outcomes unknown and rejects fabricated expert evidence', async t => {
  const { state, service, make } = fixture(t);
  state.response = async () => { throw new Error('provider disconnected'); };
  const result = await service.request(actor, question, opts);
  assert.equal(result.status, 'unknown');
  state.response = advice('rsi', [methodId]);
  assert.deepEqual(make().request(actor, question, opts), result);
  assert.equal(state.calls, 1);
  assert.equal((await service.request(actor, { question: '核对另一条证据。' }, opts)).status, 'needs-review');
  assert.throws(() => make().status({ ...actor, instanceId: 'other-instance' }, result.id, opts.guard), { code: 'RSI_CONSULT_NOT_FOUND' });
});
