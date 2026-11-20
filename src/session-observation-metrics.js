'use strict';

const MAX_PAGES = 12;
const PAGE_SIZE = 75;
const fail = code => { throw Object.assign(new Error(code), { code }); };

function countRecordedConversation(messages) {
  const counts = { userMessages: 0, assistantMessages: 0 };
  const ids = new Set();
  for (const message of messages) {
    if (!message || typeof message.id !== 'string' || ids.has(message.id)) continue;
    ids.add(message.id);
    if (message.role === 'user' && !['history-handoff', 'compaction', 'bot-message', 'memory-change'].includes(message.kind)) counts.userMessages++;
    if (message.role === 'bot' && !message.resultRef) counts.assistantMessages++;
  }
  return { source: 'studio-transcript', coverage: 'complete', ...counts };
}

async function readNativeConversationMetrics({ sourceId, threadId, expectedCwd, readPage }) {
  if (typeof sourceId !== 'string' || !sourceId || typeof threadId !== 'string' || !threadId || typeof readPage !== 'function') fail('SESSION_METRICS_SOURCE_INVALID');
  const rows = new Map(), turnIds = new Set(), cursors = new Set();
  let cursor = null, revision = null, nativeTurnCount = null, complete = false;
  const counts = { userMessages: 0, assistantMessages: 0 };
  for (let pageIndex = 0; pageIndex < MAX_PAGES; pageIndex++) {
    const page = await readPage({ action: 'thread', sourceId, threadId, limit: PAGE_SIZE, ...(cursor ? { cursor } : {}) });
    if (!page || page.readOnly !== true || page.thread?.sourceId !== sourceId || page.thread?.id !== threadId ||
        (expectedCwd && page.thread.cwd !== expectedCwd) || !Array.isArray(page.items) || page.items.length > PAGE_SIZE) {
      fail('SESSION_METRICS_SOURCE_MISMATCH');
    }
    const currentRevision = page.sourceRevision ?? page.coverage?.sourceRevision ?? null;
    if (pageIndex && currentRevision !== revision) fail('SESSION_METRICS_SOURCE_CHANGED');
    revision = currentRevision;
    for (const item of page.items) {
      if (item?.kind !== 'user' && item?.kind !== 'assistant') continue;
      if (typeof item.id !== 'string' || !item.id) fail('SESSION_METRICS_SOURCE_MISMATCH');
      const turn = typeof item.turnId === 'string' && item.turnId ? item.turnId : null;
      const key = JSON.stringify([item.kind, turn]);
      if (rows.has(item.id)) {
        if (rows.get(item.id) !== key) fail('SESSION_METRICS_SOURCE_CHANGED');
        continue;
      }
      rows.set(item.id, key);
      if (item.kind === 'user') counts.userMessages++;
      else counts.assistantMessages++;
      if (turn) turnIds.add(turn);
    }
    if (!page.nextCursor) {
      complete = page.coverage?.status === 'complete';
      const reported = page.coverage?.nativeTurnCount;
      if (complete && page.coverage?.nativeTurnEvidence === 'codex-thread-turns' && Number.isSafeInteger(reported) && reported >= turnIds.size) {
        nativeTurnCount = reported;
      }
      break;
    }
    if (typeof page.nextCursor !== 'string' || cursors.has(page.nextCursor)) fail('SESSION_METRICS_SOURCE_MISMATCH');
    cursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
  return { source: 'native-visible-history', coverage: complete ? 'complete' : 'partial', ...counts,
    observedNativeTurns: turnIds.size || null, nativeTurnCount };
}

module.exports = { countRecordedConversation, readNativeConversationMetrics };
