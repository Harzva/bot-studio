'use strict';

const { randomUUID } = require('node:crypto');
const { validBotId } = require('./persistence');
const {
  buildReviewMessages, projectReviewBlocks, parseReviewResponse, validReviewComment,
  MAX_COMMENTS, MAX_COMMENT_LENGTH, reviewError,
} = require('./bot-page-review-content');
const {
  createBotPageReviewStore, record, validPageId, validReviewId, validRequestId, validRevision,
} = require('./bot-page-review-store');

const badRequest = () => reviewError('PAGE_REVIEW_INVALID_ARGUMENT', '无效的页面审阅请求。');
const wrongScope = () => reviewError('PAGE_REVIEW_SCOPE', '页面审阅仅在所属 Bot 的个人会话中可用。');
const conflict = () => reviewError('PAGE_CONFLICT', '页面版本已更新，请打开最新版重新核对。');
const badSelection = () => reviewError('PAGE_REVIEW_COMMENTS', '请选择此页面当前版本的批注。');
const now = () => new Date().toISOString();

const publicRequest = ({ pageId, ...request }) => request;
const publicComment = ({ pageId, requestId, ...comment }) => comment;

function reviewerFields(reviewer) {
  return {
    ...(reviewer.avatar ? { avatar: reviewer.avatar } : {}),
    ...(reviewer.disambiguator ? { disambiguator: reviewer.disambiguator } : {}),
  };
}

function createBotPageReview({
  home, readPage, assertOwner, listReviewers, getReviewer, runReviewer, guard, assertReviewerOutput = () => {},
} = {}) {
  if ([readPage, assertOwner, listReviewers, getReviewer, runReviewer, guard, assertReviewerOutput]
    .some(fn => typeof fn !== 'function')) {
    throw new TypeError('Page review host callbacks are required.');
  }
  const store = createBotPageReviewStore(home);
  const active = new Map();
  let closed = false;
  const activeKey = (owner, id) => owner + '/' + id;

  function authorize(owner) {
    if (closed || !validBotId(owner) || assertOwner(owner) === false) throw wrongScope();
  }

  function protect(owner, value) {
    guard(owner, value);
    return value;
  }

  function protectBotComments(comments, committing = false) {
    for (const { actor, comment } of comments) {
      if (actor.kind === 'bot') assertReviewerOutput(actor.botId, comment, committing);
    }
    return comments;
  }

  function assertConfirmation(owner, reviewerId, confirmation) {
    const selected = listReviewers(owner).find(row => row.id === reviewerId);
    if (!selected?.eligible || typeof confirmation !== 'string' || !confirmation || selected.confirmation !== confirmation) {
      throw reviewError('PAGE_REVIEW_CHANGED', '审阅 Bot 的配置已变化，请重新确认。');
    }
  }

  async function currentPage(owner, pageId) {
    authorize(owner);
    if (!validPageId(pageId)) throw badRequest();
    const page = await readPage(owner, pageId);
    authorize(owner);
    if (!page) throw reviewError('PAGE_NOT_FOUND', '找不到此页面。');
    if (page.id !== pageId || !validRevision(page.revision) ||
        (page.scope && (page.scope.workspaceId !== 'personal' || page.scope.threadId !== `bot:${owner}`))) throw wrongScope();
    return page;
  }

  function readState(owner) {
    const state = store.read(owner);
    const abandoned = state.requests.filter(row => row.status === 'running' && !active.has(activeKey(owner, row.id)));
    if (abandoned.length) {
      for (const row of abandoned) {
        Object.assign(row, { status: 'unknown', errorCode: 'PAGE_REVIEW_INTERRUPTED', updatedAt: now() });
      }
      protect(owner, abandoned.map(publicRequest));
      store.write(owner, state);
    }
    return state;
  }

  function makeComment(pageId, revision, block, comment, actor, requestId) {
    return {
      id: randomUUID(), pageId, revision, blockKey: block.blockKey,
      quote: block.text, comment, actor, createdAt: now(),
      ...(requestId === undefined ? {} : { requestId }),
    };
  }

  function settle(owner, id, status, comments = [], errorCode) {
    const state = store.read(owner);
    const request = state.requests.find(row => row.id === id);
    if (request?.status !== 'running') return;
    Object.assign(request, { status, updatedAt: now(), ...(errorCode ? { errorCode } : {}) });
    protect(owner, { request: publicRequest(request), comments: protectBotComments(comments, true).map(publicComment) });
    state.comments.push(...comments);
    store.write(owner, state);
  }

  function failure(error) {
    if (['TIMEOUT', 'ETIMEDOUT', 'ABORTED', 'AbortError', 'TimeoutError'].includes(error?.code ?? error?.name)) {
      return { status: 'unknown', code: 'PAGE_REVIEW_INTERRUPTED' };
    }
    const known = ['PAGE_CONFLICT', 'PAGE_SCOPE', 'PAGE_NOT_FOUND', 'PAGE_OUTPUT_BLOCKED', 'PAGE_REVIEW_OUTPUT',
      'PAGE_REVIEW_SCOPE', 'PAGE_REVIEW_CHANGED', 'PAGE_REVIEW_UNSUPPORTED', 'PAGE_REVIEW_MODEL'];
    return { status: 'failed', code: known.includes(error?.code) ? error.code : 'PAGE_REVIEW_FAILED' };
  }

  async function execute(owner, request, reviewer, confirmation, messages, blocks, controller) {
    const { id, pageId, revision, actor } = request;
    const { signal } = controller;
    try {
      if (signal.aborted) return;
      const page = await currentPage(owner, pageId);
      if (signal.aborted) return;
      authorize(owner);
      if (page.revision !== revision ||
          buildReviewMessages(page.title, projectReviewBlocks(page))[1].content !== messages[1].content) throw conflict();
      if (store.read(owner).requests.find(row => row.id === id)?.status !== 'running') return;
      protect(owner, { title: page.title, blocks });
      assertConfirmation(owner, reviewer.id, confirmation);
      const response = await runReviewer(reviewer, { messages, signal });
      if (signal.aborted) return;
      const rows = parseReviewResponse(response, blocks);
      const current = await currentPage(owner, pageId);
      if (signal.aborted) return;
      authorize(owner);
      if (current.revision < revision) throw conflict();
      const byKey = new Map(blocks.map(block => [block.blockKey, block]));
      const comments = rows.map(row => makeComment(pageId, revision, byKey.get(row.blockKey), row.comment, actor, id));
      settle(owner, id, 'completed', comments);
    } catch (error) {
      if (signal.aborted) return;
      const { status, code } = failure(error);
      try { settle(owner, id, status, [], code); }
      catch {
        // Leave an unsettled receipt recoverable as unknown if storage or the guard is unavailable.
      }
    } finally {
      active.delete(activeKey(owner, id));
    }
  }

  function start(owner, page, { revision, reviewerId, requestId: id, confirmation }) {
    if (!validRequestId(id) || !validBotId(reviewerId)) throw badRequest();
    if (reviewerId === owner) throw wrongScope();
    const state = readState(owner);
    const existing = state.requests.find(row => row.id === id);
    if (existing) {
      if (existing.pageId !== page.id || existing.revision !== revision || existing.actor.botId !== reviewerId) {
        throw reviewError('PAGE_REVIEW_REQUEST_CONFLICT', '此审阅请求标识已用于其他页面、版本或 Bot。');
      }
      return protect(owner, { request: publicRequest(existing) });
    }
    if (page.revision !== revision) throw conflict();
    const reviewer = getReviewer(owner, reviewerId);
    if (reviewer?.id !== reviewerId) throw wrongScope();
    assertConfirmation(owner, reviewerId, confirmation);
    const blocks = projectReviewBlocks(page);
    if (!blocks.length) throw reviewError('PAGE_REVIEW_EMPTY', '此页面没有可审阅的文字段落。');
    const actor = { kind: 'bot', botId: reviewerId, name: reviewer.name, ...reviewerFields(reviewer) };
    const timestamp = now();
    const request = {
      id, status: 'running', pageId: page.id, revision, actor, createdAt: timestamp, updatedAt: timestamp,
    };
    const result = protect(owner, { request: publicRequest(request) });
    const messages = buildReviewMessages(page.title, blocks);
    const controller = new AbortController();
    state.requests.push(request);
    store.write(owner, state);
    active.set(activeKey(owner, id), { owner, id, controller });
    setImmediate(() => void execute(owner, request, reviewer, confirmation, messages, blocks, controller));
    return result;
  }

  function addComment(owner, page, revision, blockKey, input) {
    if (page.revision !== revision) throw conflict();
    if (typeof input !== 'string' || input.length > MAX_COMMENT_LENGTH || !validReviewComment(input.trim())) {
      throw reviewError('PAGE_REVIEW_COMMENTS', '请输入有效的批注。');
    }
    const block = projectReviewBlocks(page).find(row => row.blockKey === blockKey);
    if (!block) throw badSelection();
    const state = readState(owner);
    const comment = makeComment(page.id, revision, block, input.trim(), { kind: 'user', name: '你' });
    const result = protect(owner, { comment: publicComment(comment) });
    state.comments.push(comment);
    store.write(owner, state);
    return result;
  }

  function cancel(owner, page, revision, id) {
    if (!validRequestId(id)) throw badRequest();
    const state = readState(owner);
    const request = state.requests.find(row => row.id === id && row.pageId === page.id);
    if (!request) throw reviewError('PAGE_REVIEW_REQUEST_NOT_FOUND', '找不到此页面的审阅请求。');
    if (revision !== undefined && revision !== request.revision && revision !== page.revision) throw conflict();
    if (request.status !== 'running') return protect(owner, { request: publicRequest(request) });
    Object.assign(request, { status: 'canceled', updatedAt: now() });
    const result = protect(owner, { request: publicRequest(request) });
    store.write(owner, state);
    const key = activeKey(owner, id);
    const job = active.get(key);
    active.delete(key);
    job?.controller.abort();
    return result;
  }

  function selectComments(owner, page, revision, ids) {
    if (page.revision !== revision) throw conflict();
    if (!Array.isArray(ids) || !ids.length || ids.length > MAX_COMMENTS ||
        new Set(ids).size !== ids.length || !Array.from(ids).every(validReviewId)) throw badSelection();
    const { comments } = readState(owner);
    const eligible = new Map(comments.filter(row => row.pageId === page.id && row.revision === revision)
      .map(row => [row.id, row]));
    if (!ids.every(id => eligible.has(id))) throw badSelection();
    const selected = protectBotComments(ids.map(id => eligible.get(id)));
    return protect(owner, { page, comments: selected.map(publicComment) });
  }

  async function adoption(owner, pageId, revision, ids) {
    if (!validRevision(revision)) throw badRequest();
    const page = await currentPage(owner, pageId);
    authorize(owner);
    return selectComments(owner, page, revision, ids);
  }

  async function handle(input) {
    if (!record(input)) throw badRequest();
    const { action, ownerBotId: owner, pageId, revision } = input;
    if (!['get', 'start', 'comment', 'cancel', 'adopt'].includes(action) ||
        (!validRevision(revision) && !(revision === undefined && ['get', 'cancel'].includes(action)))) throw badRequest();
    const page = await currentPage(owner, pageId);
    authorize(owner);
    switch (action) {
      case 'get': {
        if (revision !== undefined && revision !== page.revision) throw conflict();
        const { comments, requests } = readState(owner);
        const reviewers = listReviewers(owner).map(reviewer => ({
          id: reviewer.id, name: reviewer.name, ...reviewerFields(reviewer), eligible: reviewer.eligible,
          ...(reviewer.reason ? { reason: reviewer.reason } : {}),
          ...(reviewer.eligible && typeof reviewer.confirmation === 'string' && reviewer.confirmation
            ? { confirmation: reviewer.confirmation } : {}),
        }));
        return protect(owner, {
          pageId, revision: page.revision, title: page.title, blocks: projectReviewBlocks(page), reviewers,
          comments: protectBotComments(comments.filter(row => row.pageId === pageId)).map(publicComment),
          requests: requests.filter(row => row.pageId === pageId).map(publicRequest),
        });
      }
      case 'start': return start(owner, page, input);
      case 'comment': return addComment(owner, page, revision, input.blockKey, input.comment);
      case 'cancel': return cancel(owner, page, revision, input.requestId);
      case 'adopt': return selectComments(owner, page, revision, input.commentIds);
    }
  }

  function close() {
    closed = true;
    for (const { owner, id, controller } of active.values()) {
      controller.abort();
      try { settle(owner, id, 'unknown', [], 'PAGE_REVIEW_INTERRUPTED'); }
      catch {
        // A subsequent service access can recover the active receipt after shutdown.
      }
    }
    active.clear();
  }

  return { handle, adoption, close };
}

module.exports = { createBotPageReview };
