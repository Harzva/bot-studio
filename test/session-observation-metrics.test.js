'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { countRecordedConversation, readNativeConversationMetrics } = require('../src/session-observation-metrics');

test('Studio message counts exclude copied context, compaction, and result pointers', () => {
  const input = [
    { id: 'm1', role: 'user' }, { id: 'm1', role: 'user' },
    { id: 'm2', role: 'bot' }, { id: 'm3', role: 'user', kind: 'history-handoff' },
    { id: 'm4', role: 'system', resultRef: {} }, { id: 'm5', role: 'user', kind: 'compaction' },
    { id: 'm6', role: 'user', kind: 'bot-message' },
  ];
  assert.deepEqual(countRecordedConversation(input), {
    source: 'studio-transcript', coverage: 'complete', userMessages: 1, assistantMessages: 1,
  });
});

function nativePage(items, nextCursor = null, coverage = 'complete') {
  return { readOnly: true, thread: { id: 'thread-1', sourceId: 'source-1' }, sourceRevision: 7, items, nextCursor, coverage: { status: coverage } };
}
function read(readPage) {
  return readNativeConversationMetrics({ sourceId: 'source-1', threadId: 'thread-1', readPage });
}

test('native pages deduplicate messages and use distinct native turn IDs', async () => {
  const first = { id: 'm1', kind: 'user', turnId: 'n1', text: 'DO_NOT_EXPORT' };
  const result = await read(({ cursor }) => cursor ? nativePage([
    first, { id: 'm2', kind: 'assistant', turnId: 'n1' }, { id: 'm3', kind: 'user', turnId: 'n2' },
  ]) : nativePage([first], 'next'));
  assert.equal(result.nativeTurnCount, null);
  assert.equal(result.observedNativeTurns, 2);
  assert.equal(result.userMessages, 2);
  assert.equal(result.assistantMessages, 1);
  assert(!JSON.stringify(result).includes('DO_NOT_EXPORT'));
});

test('native indexed turn accounting accepts an explicit complete provider count, including zero', async () => {
  const page = nativePage([]);
  page.coverage = { status: 'complete', nativeTurnCount: 0, nativeTurnEvidence: 'codex-thread-turns' };
  assert.equal((await read(() => page)).nativeTurnCount, 0);
});

test('missing native turn IDs and partial history retain independent message coverage', async () => {
  const result = await read(() => nativePage([{ id: 'm1', kind: 'assistant' }], null, 'partial'));
  assert.equal(result.assistantMessages, 1);
  assert.equal(result.nativeTurnCount, null);
  assert.equal(result.observedNativeTurns, null);
  assert.equal(result.coverage, 'partial');
});

test('native session identity and revisions are rechecked across pages', async () => {
  await assert.rejects(read(({ cursor }) => cursor ? { ...nativePage([]), sourceRevision: 8 } : nativePage([], 'next')), { code: 'SESSION_METRICS_SOURCE_CHANGED' });
  await assert.rejects(read(() => ({ ...nativePage([]), thread: { id: 'another', sourceId: 'source-1' } })), { code: 'SESSION_METRICS_SOURCE_MISMATCH' });
});
