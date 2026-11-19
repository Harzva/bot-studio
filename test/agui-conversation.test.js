'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { prepareAguiTurn, projectAguiCompletion, projectionSummary } = require('../src/agui-conversation');
const bot = () => ({ id: 'bot_agui', messages: [{ role: 'user', text: 'private old chat' }], memory: { profile: 'private profile' },
  executorBinding: { executorId: 'agui:1234567890abcdef', connectionId: '1234567890abcdef', connectionRevision: 1, transport: 'agui', generation: 0 } });
function completed(current, turn, text = 'Reply') {
  const result = { text, aguiTurn: turn, agui: { threadId: turn.scope?.threadId, runId: turn.runId, outcome: 'success' } };
  const receipt = { runId: turn.runId, executorId: current.executorBinding.executorId, generation: current.executorBinding.generation,
    outcome: 'completed', output: { bytes: Buffer.byteLength(text), sha256: crypto.createHash('sha256').update(text).digest('hex') } };
  return { result, receipt };
}
test('first request includes only the saved explicit input, never private context', () => {
  const turn = prepareAguiTurn({ bot: bot(), runId: 'run-1', text: 'Hello' });
  assert.deepEqual(turn.messages.map(row => [row.role, row.content]), [['user', 'Hello']]);
  assert.equal(JSON.stringify(turn).includes('private'), false);
});
test('only a committed pair enters the second turn and projection summary', () => {
  let current = bot(); const first = prepareAguiTurn({ bot: current, runId: 'run-1', text: 'Hello' });
  assert.equal(prepareAguiTurn({ bot: current, runId: 'run-2', text: 'Next' }).messages.length, 1);
  const { result, receipt } = completed(current, first); current = projectAguiCompletion(current, result, receipt);
  const second = prepareAguiTurn({ bot: current, runId: 'run-2', text: 'Next' });
  assert.deepEqual(second.messages.map(row => row.content), ['Hello', 'Reply', 'Next']);
  assert.equal(projectionSummary(current).historyMessageCount, 2);
  assert.equal(first.scope.threadId, second.scope.threadId);
});
test('a crash before the completed receipt does not promote visible partial messages', () => {
  const current = bot(); current.messages.push({ role: 'bot', text: 'partial reply', kind: 'executor-result', runId: 'run-1' });
  current.executorState = { status: 'unknown', runId: 'run-1' };
  assert.deepEqual(prepareAguiTurn({ bot: current, runId: 'run-2', text: 'New' }).messages.map(row => row.content), ['New']);
});
test('scope changes never reuse an earlier executor conversation', () => {
  let current = bot(); const turn = prepareAguiTurn({ bot: current, runId: 'run-1', text: 'Secret' });
  const { result, receipt } = completed(current, turn); current = projectAguiCompletion(current, result, receipt);
  for (const changed of [
    { ...current, id: 'bot_other' },
    { ...current, executorBinding: { ...current.executorBinding, generation: 1 } },
    { ...current, executorBinding: { ...current.executorBinding, connectionRevision: 2 } },
    { ...current, executorBinding: { ...current.executorBinding, connectionId: 'abcdef1234567890', executorId: 'agui:abcdef1234567890' } }
  ]) {
    const next = prepareAguiTurn({ bot: changed, runId: 'run-2', text: 'New' });
    assert.equal(next.messages.length, 1); assert.notEqual(next.scope.threadId, turn.scope.threadId);
    assert.throws(() => projectAguiCompletion(changed, result, receipt));
  }
});
test('TaskBoard runs use isolated threads and do not replace chat history', () => {
  let current = bot(); const first = prepareAguiTurn({ bot: current, runId: 'run-1', text: 'Chat' });
  const done = completed(current, first); current = projectAguiCompletion(current, done.result, done.receipt);
  const task = prepareAguiTurn({ bot: current, runId: 'task-1', taskId: 'task-1', text: 'Task' });
  assert.equal(task.messages.length, 1); assert.notEqual(task.scope.threadId, first.scope.threadId);
  const out = completed(current, task); assert.equal(projectAguiCompletion(current, out.result, out.receipt), current);
});
test('host-isolated turns use a thread per scoped run and leave replay history intact', () => {
  let current = bot();
  const chat = prepareAguiTurn({ bot: current, runId: 'chat-1', text: 'Chat history' });
  const chatDone = completed(current, chat);
  current = projectAguiCompletion(current, chatDone.result, chatDone.receipt);
  const prepare = (runId, target = current) => prepareAguiTurn({ bot: target, runId, text: 'Adoption text', isolated: true });
  const turn = prepare('adopt-1');
  assert.equal(turn.kind, 'isolated');
  assert.deepEqual(turn.messages.map(row => [row.role, row.content]), [['user', 'Adoption text']]);
  assert.match(turn.scope.threadId, /^agui-isolated-[a-f0-9]{40}$/);
  assert.equal(prepare('adopt-1').scope.threadId, turn.scope.threadId);
  assert.notEqual(prepare('adopt-2').scope.threadId, turn.scope.threadId);
  assert.notEqual(prepare('adopt-1', { ...current, id: 'bot_other' }).scope.threadId, turn.scope.threadId);
  const done = completed(current, turn, 'Adopted result');
  assert.equal(projectAguiCompletion(current, done.result, done.receipt), current);
  assert.deepEqual(prepareAguiTurn({ bot: current, runId: 'chat-2', text: 'Continue chat' }).messages.map(row => row.content),
    ['Chat history', 'Reply', 'Continue chat']);
});
test('isolated completion validates exact thread and one user input before discarding it', () => {
  const current = bot();
  const turn = prepareAguiTurn({ bot: current, runId: 'adopt-1', text: 'Adoption', isolated: true });
  const input = turn.messages[0];
  for (const bad of [
    { ...turn, scope: undefined },
    { ...turn, scope: { ...turn.scope, threadId: 'agui-elsewhere' } },
    { ...turn, runId: 'other-run' },
    { ...turn, baseHash: 'forged-history' },
    { ...turn, messages: [input, input] },
    { ...turn, messages: [{ ...input, role: 'assistant' }] },
    { ...turn, messages: [{ ...input, leakedContext: 'private' }] },
  ]) {
    const invalid = completed(current, bad);
    assert.throws(() => projectAguiCompletion(current, invalid.result, invalid.receipt), { code: 'AGUI_HISTORY_COMMIT_INVALID' });
  }
  for (const options of [{ isolated: 'true' }, { isolated: true, taskId: 'task-1' }]) {
    assert.throws(() => prepareAguiTurn({ bot: current, runId: 'adopt-1', text: 'Adoption', ...options }), { code: 'AGUI_INPUT_INVALID' });
  }
});
test('mismatched or non-success receipts cannot add outbound history', () => {
  const current = bot(), turn = prepareAguiTurn({ bot: current, runId: 'run-1', text: 'Hello' });
  const { result, receipt } = completed(current, turn);
  for (const bad of [{ ...receipt, outcome: 'unknown' }, { ...receipt, runId: 'other' }, { ...receipt, output: { ...receipt.output, bytes: 99 } }]) {
    assert.throws(() => projectAguiCompletion(current, result, bad), { code: 'AGUI_HISTORY_COMMIT_INVALID' });
  }
  assert.throws(() => projectAguiCompletion(current, { ...result, agui: { ...result.agui, outcome: 'cancelled' } }, receipt), { code: 'AGUI_HISTORY_COMMIT_INVALID' });
});
test('stale projections cannot overwrite a newly completed pair', () => {
  let current = bot(); const a = prepareAguiTurn({ bot: current, runId: 'run-a', text: 'A' });
  const b = prepareAguiTurn({ bot: current, runId: 'run-b', text: 'B' });
  const first = completed(current, a); current = projectAguiCompletion(current, first.result, first.receipt);
  const stale = completed(current, b);
  assert.throws(() => projectAguiCompletion(current, stale.result, stale.receipt), { code: 'AGUI_HISTORY_CHANGED' });
});
test('malformed saved history fails safely and does not silently become a new chat', () => {
  const current = bot(); current.aguiConversation = { schema: 1 };
  assert.throws(() => prepareAguiTurn({ bot: current, runId: 'run-1', text: 'A' }), { code: 'AGUI_HISTORY_INVALID' });
});
