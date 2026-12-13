'use strict';

const pageBlock = /(?:^|\r?\n)```a2page[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*$/;
const fence = /(?:^|\r?\n)[ \t]*(?:```|~~~)/;
const maxReply = 128 * 1024;

function readPageReply(text) {
  if (typeof text !== 'string' || text.length > maxReply) return null;
  const trimmed = text.trimEnd();
  const match = pageBlock.exec(trimmed);
  if (!match) return null;
  const summary = trimmed.slice(0, match.index).trimEnd();
  if (fence.test(summary) || fence.test(match[1])) return null;
  let draft;
  try { draft = JSON.parse(match[1]); }
  catch (_) { return null; }
  if (!draft || typeof draft.title !== 'string' || !draft.title.trim() ||
      draft.title.trim().length > 120 || !draft.surface || Object.keys(draft).sort().join() !== 'surface,title') return null;
  return { summary, draft };
}

function readPageRequest(input) {
  if (input && input.type === 'create' && Object.keys(input).length === 1) return { type: 'create' };
  if (input && input.type === 'update' && Object.keys(input).length === 3 &&
      typeof input.id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(input.id) &&
      Number.isSafeInteger(input.revision) && input.revision > 0) {
    return { type: 'update', id: input.id, revision: input.revision };
  }
  throw Object.assign(new Error('无效的页面请求。'), { code: 'PAGE_REQUEST_INVALID' });
}

module.exports = { readPageReply, readPageRequest };
