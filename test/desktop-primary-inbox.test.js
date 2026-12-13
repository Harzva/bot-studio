'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parsePrimaryInboxInput, createPrimaryInboxMessage, findPrimaryInboxMessage, primaryInboxContext,
  primaryInboxRunId } = require('../src/desktop-primary-inbox');
const { mergeTaskResults } = require('../src/state');

const id = i => i.toString(16).padStart(32, '0');
const request = (i, text, target) => parsePrimaryInboxInput({ id: id(i), botId: 'brain', text,
  ...(target ? { selectedTaskId: target } : {}) });
const message = (i, text, target) => createPrimaryInboxMessage(request(i, text, target), 100 + i);

test('ten independent accepted messages remain distinct, and a request identity cannot change its content or route', () => {
  const bot = { id: 'brain', messages: Array.from({ length: 10 }, (_, i) => message(i, '请求 ' + i)) };
  for (let i = 0; i < 10; i++) {
    const original = findPrimaryInboxMessage(bot, request(i, '请求 ' + i + '\n'));
    assert.equal(original, bot.messages[i]);
    assert.equal(Object.isFrozen(original), true);
    assert.throws(() => findPrimaryInboxMessage(bot, request(i, '请求 ' + i, 'task-a')), { code: 'PRIMARY_INBOX_CONFLICT' });
  }
  assert.throws(() => findPrimaryInboxMessage(bot, request(0, '其他内容')), { code: 'PRIMARY_INBOX_CONFLICT' });
  assert.throws(() => findPrimaryInboxMessage({ messages: [bot.messages[0], bot.messages[0]] }, request(0, '请求 0')),
    { code: 'PRIMARY_INBOX_CONFLICT' });
  assert.equal(findPrimaryInboxMessage(bot, request(10, '尚未发送')), undefined);
  assert.throws(() => parsePrimaryInboxInput({ ...request(0, '请求'), extra: 'x' }), { code: 'PRIMARY_INBOX_INVALID' });
  assert.throws(() => request(0, '中'.repeat(6000)), { code: 'PRIMARY_INBOX_INVALID' });
});

test('a frozen source cannot see later users or task-only followups, and a previous managed answer may arrive late', () => {
  const a = message(0, 'A'), b = message(1, 'B'), c = message(2, 'C');
  const onlyForTask = message(3, '补充', 'task-a');
  const replyA = { id: 'reply-a', role: 'bot', kind: 'executor-result', runId: primaryInboxRunId(id(0)), text: 'A reply' };
  const laterTask = { id: 'task-b', role: 'bot', kind: 'task', text: 'late unrelated work' };
  const bot = { id: 'brain', summary: { text: 'could mention C' }, messages: [a, onlyForTask, b, c, replyA, laterTask] };
  assert.deepEqual(primaryInboxContext(bot, a.id).messages, [a]);
  assert.deepEqual(primaryInboxContext(bot, b.id).messages, [a, replyA, b]);
  assert.equal(primaryInboxContext(bot, b.id).summary, null);
  assert.throws(() => primaryInboxContext(bot, onlyForTask.id), { code: 'PRIMARY_INBOX_SOURCE_REQUIRED' });
  const reset = { ...bot, agent: { id: 'codex' }, agentSessionResetIndex: 2 };
  assert.throws(() => primaryInboxContext(reset, a.id), { code: 'PRIMARY_INBOX_SOURCE_REQUIRED' });
  assert.deepEqual(primaryInboxContext(reset, b.id).messages, [b]);
});

test('a stale renderer cannot drop, reorder, forge or change accepted primary inbox state', () => {
  const a = message(0, 'A'), b = message(1, 'B'), injected = message(2, 'fake');
  const old = { id: 'desktop', role: 'user', text: 'desktop' };
  const canonical = { id: 'brain', messages: [old, a, b], primaryInbox: { [a.id]: { status: 'review' } } };
  const incoming = { id: 'brain', messages: [old, { ...b, text: 'edit' }, injected],
    primaryInbox: { [injected.id]: { status: 'waiting' } } };
  const merged = mergeTaskResults({ bots: [incoming] }, { bots: [canonical] }).bots[0];
  assert.deepEqual(merged.messages, [old, a, b]);
  assert.deepEqual(merged.primaryInbox, canonical.primaryInbox);
});
