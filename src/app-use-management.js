'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const { validBotId } = require('./persistence');
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const error = code => Object.assign(new Error(code), { code });
const text = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);
const token = value => text(value, 128) && /^[a-zA-Z0-9_.:-]+$/.test(value);
const receiptActions = ['receipts', 'receipt', 'resolve_receipt'];
const receiptFields = ['journalEpoch', 'requestId', 'digest'];
const receiptStates = ['prepared', 'dispatching', 'dispatched_unconfirmed', 'observed_in_window', 'unknown', 'failed', 'canceled', 'expired', 'invalidated'];
const validWatchRef = value => typeof value === 'string' && value.startsWith('app-use-watch:') && UUID.test(value.slice(14));
const positive = value => Number.isSafeInteger(value) && value > 0;
const plainBody = (value, max) => typeof value === 'string' && value.length <= max && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value);
// Stored body/identity text retains the journal's exact Unicode contract; a
// stricter new-note input policy must not hide an already retained receipt.
const storedText = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max && !value.includes('\0') &&
  !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value);
function validReceiptRef(value) {
  return !!value && positive(value.journalEpoch) && typeof value.requestId === 'string' &&
    new RegExp('^app-use:' + value.journalEpoch + ':[A-Za-z0-9_-]{1,128}$').test(value.requestId) &&
    typeof value.digest === 'string' && /^[a-f0-9]{64}$/.test(value.digest);
}
const failure = (cause, fallback = 'APP_USE_MANAGEMENT_FAILED') => ({ ok: false, code: typeof cause?.code === 'string' && /^[A-Z][A-Z0-9_]{0,127}$/.test(cause.code) ? cause.code : fallback });
function cleanupFailure(cause) {
  return !!cause && (['AGENT_CLEANUP_FAILED', 'MAC_COMPUTER_FUSED', 'NATIVE_CLEANUP_FAILED', 'NATIVE_CLEANUP_TIMEOUT'].includes(cause.code) ||
    Array.isArray(cause.errors) && cause.errors.some(cleanupFailure) || cleanupFailure(cause.cause));
}
function request(raw) {
  if (!raw || ![Object.prototype, null].includes(Object.getPrototypeOf(raw)) ||
      Reflect.ownKeys(raw).some(key => typeof key !== 'string') || Object.values(Object.getOwnPropertyDescriptors(raw)).some(item => !Object.hasOwn(item, 'value'))) throw error('APP_USE_MANAGEMENT_INVALID_REQUEST');
  const scope = ['action', 'botId', 'bindingId', 'revision'];
  const fields = { list: ['action', 'botId'], bind: ['action', 'botId', 'capabilities'], revoke: scope, stop: ['action', 'botId'],
    receipts: [...scope, 'cursor'], receipt: [...scope, ...receiptFields], resolve_receipt: [...scope, ...receiptFields, 'resolution', 'statement'], stop_watch: [...scope, 'watchRef'] };
  if (typeof raw.action !== 'string' || !Object.hasOwn(fields, raw.action) || !validBotId(raw.botId) || Object.keys(raw).some(key => !fields[raw.action].includes(key))) throw error('APP_USE_MANAGEMENT_INVALID_REQUEST');
  if (['revoke', 'stop_watch', ...receiptActions].includes(raw.action) && (typeof raw.bindingId !== 'string' || !UUID.test(raw.bindingId) || !positive(raw.revision))) throw error('APP_USE_MANAGEMENT_INVALID_REQUEST');
  if (raw.action === 'stop_watch' && !validWatchRef(raw.watchRef)) throw error('APP_USE_MANAGEMENT_INVALID_REQUEST');
  if (['receipt', 'resolve_receipt'].includes(raw.action) && !validReceiptRef(raw)) throw error('APP_USE_MANAGEMENT_INVALID_REQUEST');
  if (raw.action === 'receipts' && Object.hasOwn(raw, 'cursor') && (typeof raw.cursor !== 'string' || !/^(0|[1-9][0-9]{0,3})$/.test(raw.cursor) || Number(raw.cursor) > 4096)) throw error('APP_USE_MANAGEMENT_INVALID_REQUEST');
  if (raw.action === 'resolve_receipt' && (!['dismissed', 'user_verified_observation'].includes(raw.resolution) || !plainBody(raw.statement, 1000) || !raw.statement.trim())) throw error('APP_USE_MANAGEMENT_INVALID_REQUEST');
  if (raw.action === 'bind' && Object.hasOwn(raw, 'capabilities') && (!Array.isArray(raw.capabilities) ||
      raw.capabilities.some(value => typeof value !== 'string') || !(['read_visible', 'read_visible,act', 'read_visible,watch_visible'].includes(raw.capabilities.join(','))))) throw error('APP_USE_MANAGEMENT_INVALID_REQUEST');
  return { action: raw.action, botId: raw.botId, ...(['revoke', 'stop_watch', ...receiptActions].includes(raw.action) ? { bindingId: raw.bindingId, revision: raw.revision } : {}),
    ...(raw.action === 'stop_watch' ? { watchRef: raw.watchRef } : {}),
    ...(['receipt', 'resolve_receipt'].includes(raw.action) ? { journalEpoch: raw.journalEpoch, requestId: raw.requestId, digest: raw.digest } : {}),
    ...(raw.action === 'receipts' && Object.hasOwn(raw, 'cursor') ? { cursor: raw.cursor } : {}),
    ...(raw.action === 'resolve_receipt' ? { resolution: raw.resolution, statement: raw.statement } : {}),
    ...(raw.action === 'bind' ? { capabilities: raw.capabilities ? [...raw.capabilities] : ['read_visible'] } : {}) };
}
function capabilities(value) {
  if (!Array.isArray(value) || value.length > 32 || !value.every(token) || new Set(value).size !== value.length) throw error('APP_USE_MANAGEMENT_INVALID_RESULT');
  return [...value];
}
function label(value) {
  if (value.application.bundleId === 'com.tencent.xinWeChat') return 'WeChat';
  const executable = value.application.executablePath;
  const source = typeof executable === 'string' && path.isAbsolute(executable) ? path.basename(executable)
    : typeof value.label === 'string' && value.label.length <= 120 ? value.label : value.application.bundleId;
  let result = source.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 120);
  if (/[\uD800-\uDBFF]$/.test(result)) result = result.slice(0, -1);
  return result || value.application.bundleId.slice(0, 120);
}
function binding(value) {
  if (!value || typeof value.bindingId !== 'string' || !UUID.test(value.bindingId) || !Number.isSafeInteger(value.revision) || value.revision < 1 ||
      !['active', 'revoked'].includes(value.status) || !text(value.application?.bundleId, 255)) throw error('APP_USE_MANAGEMENT_INVALID_RESULT');
  const caps = capabilities(value.capabilities), adapter = value.adapter || { id: value.adapterId || 'desktop', capabilities: caps };
  if (!token(adapter.id) || adapter.compatibility !== undefined && !text(adapter.compatibility, 80)) throw error('APP_USE_MANAGEMENT_INVALID_RESULT');
  if (value.watches !== undefined && (!Array.isArray(value.watches) || value.watches.length > 8)) throw error('APP_USE_MANAGEMENT_INVALID_RESULT');
  return { bindingId: value.bindingId, label: label(value), revision: value.revision, status: value.status, application: { bundleId: value.application.bundleId }, capabilities: caps,
    ...(value.watches === undefined ? {} : { watches: value.watches.map(watchProjection) }),
    adapter: { id: adapter.id, compatibility: adapter.compatibility || 'UNVERIFIED', capabilities: capabilities(adapter.capabilities) } };
}

function watchProjection(value) {
  if (!validWatchRef(value?.watchRef) || !positive(value.revision) || !['active', 'paused', 'completed', 'canceled', 'cleanup_failed'].includes(value.state) ||
      !['window', 'conversation'].includes(value.scopeKind) || typeof value.reason !== 'string' || value.reason.length > 128 ||
      !['attempts', 'successfulTicks', 'skippedTicks'].every(key => Number.isSafeInteger(value[key]) && value[key] >= 0 && value[key] <= 20) ||
      !['asOf', 'remainingMilliseconds', 'nextDue', 'pausedSince'].every(key => value[key] === null || typeof value[key] === 'number' && Number.isFinite(value[key]) && value[key] >= 0) ||
      typeof value.expiryUnchecked !== 'boolean') throw error('APP_USE_MANAGEMENT_INVALID_RESULT');
  return Object.fromEntries(['watchRef', 'revision', 'state', 'scopeKind', 'reason', 'attempts', 'successfulTicks', 'skippedTicks', 'asOf',
    'remainingMilliseconds', 'nextDue', 'pausedSince', 'expiryUnchecked'].map(key => [key, value[key]]));
}

function receiptSummary(value) {
  if (!validReceiptRef(value?.intentRef) || !receiptStates.includes(value.status) || !Number.isFinite(value.createdAt) ||
      !Number.isFinite(value.updatedAt) || !positive(value.sourceBindingRevision) || typeof value.hasUserResolution !== 'boolean' ||
      typeof value.errorCode !== 'string' || value.errorCode.length > 128) throw error('APP_USE_MANAGEMENT_INVALID_RESULT');
  return { intentRef: Object.fromEntries(receiptFields.map(key => [key, value.intentRef[key]])), status: value.status,
    createdAt: value.createdAt, updatedAt: value.updatedAt, errorCode: value.errorCode,
    sourceBindingRevision: value.sourceBindingRevision, hasUserResolution: value.hasUserResolution };
}
function receipt(value) {
  const intent = value?.intent;
  const summary = receiptSummary({ ...value, intentRef: { journalEpoch: intent?.journalEpoch, requestId: intent?.requestId, digest: value?.digest },
    sourceBindingRevision: intent?.bindingRevision, hasUserResolution: Boolean(value?.userResolution) });
  if (!storedText(intent?.body, 4096) || !storedText(intent?.accountEvidence?.label, 4096) || !storedText(intent?.conversationEvidence?.label, 4096)) throw error('APP_USE_MANAGEMENT_INVALID_RESULT');
  const resolution = value.userResolution;
  if (resolution && (value.status !== 'unknown' || !['dismissed', 'user_verified_observation'].includes(resolution.kind) ||
      !storedText(resolution.statement, 4096) || !Number.isFinite(resolution.at))) throw error('APP_USE_MANAGEMENT_INVALID_RESULT');
  const { hasUserResolution, ...selected } = summary;
  return { ...selected, body: intent.body, accountLabel: intent.accountEvidence.label, conversationLabel: intent.conversationEvidence.label,
    userResolution: resolution ? { kind: resolution.kind, statement: resolution.statement, at: resolution.at } : null };
}
function receiptPage(value) {
  if (!Array.isArray(value?.receipts) || value.receipts.length > 50 || !Number.isSafeInteger(value.total) || value.total < value.receipts.length || value.total > 4096 ||
      !(value.nextCursor === null || typeof value.nextCursor === 'string' && /^[1-9][0-9]{0,3}$/.test(value.nextCursor) && Number(value.nextCursor) < value.total)) throw error('APP_USE_MANAGEMENT_INVALID_RESULT');
  return { receipts: value.receipts.map(receiptSummary), nextCursor: value.nextCursor, total: value.total };
}

/** Renderer requests contain commands only. Selection, authority and native paths
 * are supplied exclusively by the trusted host's openTurn implementation. */
function createAppUseManagement({ openTurn } = {}) {
  if (typeof openTurn !== 'function') throw new TypeError('Trusted App Use management turn factory required');
  const active = new Map();
  let closed = false, closing = null;
  function closeEntry(entry) {
    if (entry.closePromise) return entry.closePromise;
    if (!entry.turn) return entry.cleanupError ? Promise.reject(entry.cleanupError) : Promise.resolve();
    entry.closePromise = Promise.resolve().then(() => entry.turn.close()).then(() => { entry.cleanupError = null; }, cause => {
      entry.cleanupError = cause?.code ? cause : Object.assign(new Error('App Use management cleanup incomplete', { cause }), { code: 'AGENT_CLEANUP_FAILED' });
      throw entry.cleanupError;
    }).finally(() => { entry.closePromise = null; });
    return entry.closePromise;
  }
  async function stop(botId) {
    const entry = active.get(botId);
    if (!entry) return { ok: true, stopped: true };
    const retry = entry.settled;
    entry.controller.abort();
    await entry.pending;
    if (entry.cleanupError && retry) {
      try { await closeEntry(entry); active.delete(botId); } catch (cause) { return failure(cause, 'AGENT_CLEANUP_FAILED'); }
    }
    if (entry.cleanupError) return failure(entry.cleanupError, 'AGENT_CLEANUP_FAILED');
    return { ok: true, stopped: true };
  }
  async function invoke(raw) {
    let input;
    try { input = request(raw); } catch (cause) { return failure(cause); }
    if (input.action === 'stop') return stop(input.botId);
    if (closed) return failure(error('APP_USE_MANAGEMENT_CLOSED'));
    const existing = active.get(input.botId);
    if (existing) return existing.cleanupError ? failure(existing.cleanupError, 'AGENT_CLEANUP_FAILED') : failure(error('APP_USE_MANAGEMENT_BUSY'));
    const entry = { botId: input.botId, controller: new AbortController(), turn: null, pending: null, closePromise: null, cleanupError: null, settled: false };
    active.set(input.botId, entry);
    entry.pending = Promise.resolve().then(async () => {
      let response, operationCleanup = null;
      try {
        if (entry.controller.signal.aborted) throw error('ABORTED');
        entry.turn = await openTurn({ botId: input.botId, runId: 'app-use-management-' + crypto.randomUUID(), signal: entry.controller.signal, action: input.action });
        if (!entry.turn || !['list', 'bind', 'revoke', 'close'].every(name => typeof entry.turn[name] === 'function')) throw error('APP_USE_MANAGEMENT_INVALID_TURN');
        if (entry.controller.signal.aborted) throw error('ABORTED');
        if (typeof entry.turn[input.action] !== 'function') throw error('APP_USE_MANAGEMENT_INVALID_TURN');
        const { action, botId, ...args } = input;
        const result = await entry.turn[action](args);
        if (entry.controller.signal.aborted) throw error('ABORTED');
        if (input.action === 'list') {
          if (!Array.isArray(result) || result.length > 4096) throw error('APP_USE_MANAGEMENT_INVALID_RESULT');
          response = { ok: true, bindings: result.map(binding) };
        } else if (input.action === 'stop_watch') response = { ok: true, watch: watchProjection(result) };
        else if (input.action === 'receipts') response = { ok: true, ...receiptPage(result) };
        else if (['receipt', 'resolve_receipt'].includes(input.action)) response = { ok: true, receipt: receipt(result) };
        else response = { ok: true, binding: binding(result) };
      } catch (cause) {
        if (cleanupFailure(cause)) operationCleanup = cause;
        response = entry.controller.signal.aborted && !operationCleanup ? failure(error('ABORTED')) : failure(cause);
      } finally {
        try { await closeEntry(entry); } catch (cause) { response = failure(cause, 'AGENT_CLEANUP_FAILED'); }
        if (!entry.cleanupError && operationCleanup) entry.cleanupError = operationCleanup;
        if (entry.cleanupError) response = failure(entry.cleanupError, 'AGENT_CLEANUP_FAILED');
        else {
          if (entry.controller.signal.aborted) response = failure(error('ABORTED'));
          active.delete(input.botId);
        }
        entry.settled = true;
      }
      return response;
    });
    return entry.pending;
  }
  function close() {
    closed = true;
    if (closing) return closing;
    const entries = [...active.values()], retries = new Set(entries.filter(entry => entry.settled));
    entries.forEach(entry => entry.controller.abort());
    closing = Promise.allSettled(entries.map(async entry => {
      await entry.pending;
      if (entry.cleanupError && retries.has(entry)) { await closeEntry(entry); active.delete(entry.botId); }
      if (entry.cleanupError) throw entry.cleanupError;
    })).then(results => {
      const errors = results.filter(result => result.status === 'rejected').map(result => result.reason);
      if (errors.length === 1) throw errors[0];
      if (errors.length) throw Object.assign(new AggregateError(errors, 'App Use management cleanup incomplete'), { code: errors[0].code || 'AGENT_CLEANUP_FAILED' });
    }).finally(() => { closing = null; });
    return closing;
  }
  return { invoke, close };
}
module.exports = { createAppUseManagement };
