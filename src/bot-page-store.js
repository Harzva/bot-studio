'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { validBotId, writeJson } = require('./persistence');

function fail(code, message) { throw Object.assign(new Error(message), { code }); }
const invalid = () => fail('PAGE_INVALID_ARGUMENT', 'Invalid Bot page identifier or request.');
const damaged = () => fail('PAGE_RECOVERY_REQUIRED', 'Cannot verify Bot page storage. No backup was restored.');
const scopeFor = botId => ({ workspaceId: 'personal', threadId: `bot:${botId}` });
const record = value => value != null && Object.getPrototypeOf(value) === Object.prototype;
const keys = (value, names) => record(value) && Reflect.ownKeys(value).length === names.length &&
  names.every(name => Object.hasOwn(value, name));
const validId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value) &&
  !['constructor', 'prototype'].includes(value);
const validRevision = value => Number.isSafeInteger(value) && value > 0;
const validTitle = value => typeof value === 'string' && value.length > 0 && value.length <= 120 && value.trim() === value;
const validDate = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString() === value;
const reference = ({ id, title, revision }) => ({ id, title, revision });

function validPage(page, scope) {
  return keys(page, ['schemaVersion', 'id', 'scope', 'title', 'revision', 'createdAt', 'updatedAt', 'surface']) &&
    page.schemaVersion === 1 && validId(page.id) && validTitle(page.title) && validRevision(page.revision) &&
    validDate(page.createdAt) && validDate(page.updatedAt) && record(page.surface) &&
    keys(page.scope, ['workspaceId', 'threadId']) &&
    page.scope.workspaceId === scope.workspaceId && page.scope.threadId === scope.threadId;
}

function checkState(state, botId) {
  if (!keys(state, ['schemaVersion', 'botId', 'pages', 'references']) ||
      state.schemaVersion !== 1 || state.botId !== botId || !record(state.pages) || !record(state.references)) damaged();
  const scope = scopeFor(botId);
  const revisions = new Map();
  for (const [id, page] of Object.entries(state.pages)) {
    if (!validPage(page, scope) || page.id !== id) damaged();
    revisions.set(id, new Set());
  }
  for (const [source, ref] of Object.entries(state.references)) {
    if (!validId(source) || !keys(ref, ['id', 'title', 'revision']) ||
        !validId(ref.id) || !validTitle(ref.title) || !validRevision(ref.revision) ||
        !revisions.has(ref.id)) damaged();
    const page = state.pages[ref.id], seen = revisions.get(ref.id);
    if (ref.revision > page.revision || seen.has(ref.revision) ||
        (ref.revision === page.revision && ref.title !== page.title)) damaged();
    seen.add(ref.revision);
  }
  for (const [id, seen] of revisions) {
    if (seen.size !== state.pages[id].revision) damaged();
  }
  return state;
}

function privateStat(file, directory = false) {
  let stat;
  try { stat = fs.lstatSync(file); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if ((directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) ||
      (process.getuid && stat.uid !== process.getuid()) || (stat.mode & 0o077)) damaged();
  return stat;
}

function assertAllowed(callback, args, message) {
  const allowed = callback(...args);
  if (allowed && typeof allowed.then === 'function') {
    Promise.resolve(allowed).catch(() => {});
    fail('PAGE_SCOPE', 'Bot page authorization must be synchronous.');
  }
  if (allowed === false) fail('PAGE_SCOPE', message);
}

function createBotPageStore({ home, assertBot, loadService = () => import('a2page') } = {}) {
  if (typeof home !== 'string' || !path.isAbsolute(home) ||
      typeof assertBot !== 'function' || typeof loadService !== 'function') invalid();
  const root = path.join(home, 'a2pages');
  const fileFor = botId => path.join(root, Buffer.from(botId).toString('hex') + '.json');

  function authorize(botId) {
    if (!validBotId(botId)) invalid();
    assertAllowed(assertBot, [botId], 'Bot pages are not available in this scope.');
  }

  function readState(botId) {
    authorize(botId);
    const file = fileFor(botId);
    privateStat(root, true);
    if (!privateStat(file)) {
      if (privateStat(file + '.bak')) damaged();
      return { schemaVersion: 1, botId, pages: {}, references: {} };
    }
    let state;
    try { state = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch { damaged(); }
    return checkState(state, botId);
  }

  const readPage = (botId, id) => {
    if (!validId(id)) invalid();
    const { pages } = readState(botId);
    return Object.hasOwn(pages, id) ? pages[id] : null;
  };
  const savedRef = (state, source) => Object.hasOwn(state.references, source) ? state.references[source] : null;

  async function list(botId) {
    const { pages, references } = readState(botId);
    const items = Object.values(pages).map(page => ({
      ...reference(page), createdAt: page.createdAt, updatedAt: page.updatedAt,
    }));
    return { items, references };
  }

  async function get(botId, id) {
    if (!validId(id)) invalid();
    authorize(botId);
    const { createPageService } = await loadService();
    const service = createPageService({ store: { read: (_scope, pageId) => readPage(botId, pageId) } });
    const page = await service.get(scopeFor(botId), id);
    authorize(botId);
    return page;
  }

  function assertRevision(botId, id, revision) {
    if (!validRevision(revision)) invalid();
    if (readPage(botId, id)?.revision !== revision) {
      fail('PAGE_CONFLICT', '页面版本已更新，请打开最新版重新核对。');
    }
  }

  async function commit(botId, replyMessageId, request, draft, assertCommit) {
    if (!validId(replyMessageId) || !record(request) ||
        (assertCommit !== undefined && typeof assertCommit !== 'function')) invalid();
    const { type, id, revision } = request;
    if (type === 'create' ? !keys(request, ['type']) :
        type !== 'update' || !keys(request, ['type', 'id', 'revision']) || !validId(id) || !validRevision(revision)) invalid();
    const authorizeCommit = () => {
      if (assertCommit) assertAllowed(assertCommit, [], 'The source reply is no longer eligible to save a page.');
    };
    authorize(botId);
    authorizeCommit();
    const saved = savedRef(readState(botId), replyMessageId);
    if (saved) {
      authorizeCommit();
      return saved;
    }
    const { createPageService } = await loadService();
    const scope = scopeFor(botId);
    const service = createPageService({ store: {
      read: (_scope, pageId) => readPage(botId, pageId),
      compareAndSet(page, expectedRevision) {
        const state = readState(botId);
        authorizeCommit();
        if (savedRef(state, replyMessageId) || !validPage(page, scope) ||
            page.revision !== expectedRevision + 1) return false;
        const current = Object.hasOwn(state.pages, page.id) ? state.pages[page.id] : null;
        if ((current?.revision ?? 0) !== expectedRevision) return false;
        const file = fileFor(botId);
        privateStat(file + '.bak');
        state.pages[page.id] = page;
        state.references[replyMessageId] = reference(page);
        writeJson(file, state);
        return true;
      },
    } });
    try {
      const page = await (type === 'create' ? service.create(scope, draft) : service.update(scope, id, revision, draft));
      authorize(botId);
      return reference(page);
    } catch (error) {
      if (error?.code === 'PAGE_CONFLICT') {
        const winner = savedRef(readState(botId), replyMessageId);
        if (winner) {
          authorizeCommit();
          return winner;
        }
      }
      throw error;
    }
  }

  return { list, get, commit, assertRevision };
}

module.exports = { createBotPageStore };
