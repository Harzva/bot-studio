'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { validBotId, writeJson } = require('./persistence');
const { reviewError, validReviewComment } = require('./bot-page-review-content');

const record = value => value != null && Object.getPrototypeOf(value) === Object.prototype;
const validPageId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value) &&
  !['constructor', 'prototype'].includes(value);
const validReviewId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value);
const validRequestId = value => validPageId(value);
const validRevision = value => Number.isSafeInteger(value) && value > 0;
function validBlockKey(key, revision) {
  const prefix = `b${revision}_`;
  if (typeof key !== 'string' || !key.startsWith(prefix)) return false;
  const ordinal = key.slice(prefix.length);
  return /^[1-9][0-9]{0,2}$/.test(ordinal) && Number(ordinal) <= 160;
}
const validDate = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString() === value;
const statuses = new Set(['running', 'completed', 'failed', 'canceled', 'unknown']);

const exactFields = (value, fields) => record(value) && Object.keys(value).length === fields.length &&
  fields.every(field => Object.hasOwn(value, field));
const validScope = row => validPageId(row.pageId) && validRevision(row.revision);
const sameActor = (left, right) => left.kind === right.kind && left.botId === right.botId &&
  left.name === right.name && left.avatar === right.avatar && left.disambiguator === right.disambiguator;

function validActor(actor, kind) {
  if (kind === 'user') return exactFields(actor, ['kind', 'name']) && actor.kind === 'user' && actor.name === '你';
  return record(actor) && Object.keys(actor).every(key => ['kind', 'botId', 'name', 'avatar', 'disambiguator'].includes(key)) &&
    actor.kind === 'bot' && validBotId(actor.botId) &&
    typeof actor.name === 'string' && actor.name.length > 0 && actor.name.length <= 120 &&
    (actor.avatar === undefined || (typeof actor.avatar === 'string' && /^[\w-]{1,80}$/.test(actor.avatar))) &&
    (actor.disambiguator === undefined ||
      (typeof actor.disambiguator === 'string' && actor.disambiguator.length > 0 && actor.disambiguator.length <= 120));
}

function damaged() {
  throw reviewError('PAGE_REVIEW_RECOVERY_REQUIRED', '无法验证页面审阅记录，请从备份检查。');
}

function checkState(state, owner) {
  if (!exactFields(state, ['schemaVersion', 'ownerBotId', 'requests', 'comments']) ||
      state.schemaVersion !== 1 || state.ownerBotId !== owner ||
      !Array.isArray(state.requests) || !Array.isArray(state.comments)) damaged();

  const requests = new Map();
  for (const row of state.requests) {
    const fields = ['id', 'status', 'pageId', 'revision', 'actor', 'createdAt', 'updatedAt'];
    if (row?.errorCode !== undefined) fields.push('errorCode');
    if (!exactFields(row, fields) || !validRequestId(row.id) || requests.has(row.id) ||
        !validScope(row) || !statuses.has(row.status) || !validActor(row.actor, 'bot') ||
        row.actor.botId === owner || !validDate(row.createdAt) || !validDate(row.updatedAt) ||
        (row.errorCode !== undefined && (typeof row.errorCode !== 'string' ||
          !/^[A-Z][A-Z0-9_]{0,63}$/.test(row.errorCode) || !['unknown', 'failed'].includes(row.status)))) damaged();
    requests.set(row.id, row);
  }

  const ids = new Set();
  for (const row of state.comments) {
    const fields = ['id', 'pageId', 'revision', 'blockKey', 'quote', 'comment', 'actor', 'createdAt'];
    if (row?.requestId !== undefined) fields.push('requestId');
    if (!exactFields(row, fields) || !validReviewId(row.id) || ids.has(row.id) || !validScope(row) ||
        !validBlockKey(row.blockKey, row.revision) || typeof row.quote !== 'string' ||
        !row.quote.trim() || row.quote.length > 2000 || !validReviewComment(row.comment) ||
        !validDate(row.createdAt)) damaged();
    if (row.requestId === undefined) {
      if (!validActor(row.actor, 'user')) damaged();
    } else {
      const request = requests.get(row.requestId);
      if (!request || request.status !== 'completed' || request.pageId !== row.pageId ||
          request.revision !== row.revision || !validActor(row.actor, 'bot') ||
          !sameActor(row.actor, request.actor)) damaged();
    }
    ids.add(row.id);
  }
  return state;
}

function assertPrivate(stat, directory) {
  if ((directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) ||
      (process.getuid && stat.uid !== process.getuid()) || (stat.mode & 0o077)) damaged();
}

function privateStat(file, directory = false) {
  let stat;
  try { stat = fs.lstatSync(file); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  assertPrivate(stat, directory);
  return stat;
}

function createBotPageReviewStore(home) {
  if (typeof home !== 'string' || !path.isAbsolute(home)) throw new TypeError('An absolute review storage home is required.');
  const root = path.join(home, 'a2page-reviews');

  function fileFor(owner) {
    if (!validBotId(owner)) throw reviewError('PAGE_REVIEW_SCOPE', '无效的页面所属 Bot。');
    return path.join(root, Buffer.from(owner).toString('hex') + '.json');
  }

  function read(owner) {
    const file = fileFor(owner);
    privateStat(root, true);
    if (!privateStat(file)) {
      if (privateStat(file + '.bak')) damaged();
      return { schemaVersion: 1, ownerBotId: owner, requests: [], comments: [] };
    }
    let data;
    try {
      const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        assertPrivate(fs.fstatSync(fd), false);
        data = JSON.parse(fs.readFileSync(fd, 'utf8'));
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      damaged();
    }
    return checkState(data, owner);
  }

  // All read-modify-write operations run synchronously in the singleton desktop main process.
  function write(owner, state) {
    const file = fileFor(owner);
    checkState(state, owner);
    privateStat(root, true);
    privateStat(file);
    privateStat(file + '.bak');
    writeJson(file, state);
  }

  return { read, write };
}

module.exports = {
  createBotPageReviewStore, record, validBlockKey, validPageId, validReviewId, validRequestId, validRevision,
};
