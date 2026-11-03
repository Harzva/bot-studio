'use strict';

const crypto = require('node:crypto');
const { applicationIdentityDigest } = require('./app-use-wechat');
const NONCE = /^[A-Za-z0-9_-]{1,128}$/;
const REF = /^app-use-watch:[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const HEX = /^[a-f0-9]{64}$/;
const CODE = /^[A-Z][A-Z0-9_]{0,127}$/;
const TERMINAL = new Set(['completed', 'canceled', 'cleanup_failed']);
const fail = code => Object.assign(new Error(code), { code });
const safeCode = (error, fallback) => CODE.test(error?.code || '') ? error.code : fallback;
const text = (value, max = 256) => typeof value === 'string' && value.length > 0 && value.length <= max && !value.includes('\0') &&
  !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value);
const clone = value => JSON.parse(JSON.stringify(value));
const freeze = value => { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } return value; };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const cleanupError = error => !!error && (error.cleanupConfirmed === false || error.cleanupRequired === true ||
  ['AGENT_CLEANUP_FAILED', 'MAC_COMPUTER_FUSED', 'NATIVE_CLEANUP_FAILED', 'NATIVE_CLEANUP_TIMEOUT', 'APP_USE_WATCH_CLEANUP_FAILED'].includes(error.code) ||
  cleanupError(error.cause) || Array.isArray(error.errors) && error.errors.some(cleanupError));
function receiptFailure(error, cleanupRequired) {
  const receipt = fail(safeCode(error, 'APP_USE_WATCH_FAILED'));
  if (cleanupRequired) { receipt.cleanupRequired = true; receipt.cause = fail('AGENT_CLEANUP_FAILED'); }
  return receipt;
}
function owner(authority) {
  if (!authority || !['hostId', 'botId', 'runId'].every(key => text(authority[key]))) throw fail('APP_USE_WATCH_SCOPE_DENIED');
  return { hostId: authority.hostId, botId: authority.botId, parentRunId: authority.runId };
}
function selected(binding, authority) {
  if (!binding || !text(binding.bindingId) || !Number.isSafeInteger(binding.revision) || binding.revision < 1 ||
      binding.hostId !== undefined && binding.hostId !== authority.hostId || binding.ownerBotId !== undefined && binding.ownerBotId !== authority.botId ||
      binding.status !== undefined && binding.status !== 'active') throw fail('APP_USE_WATCH_SCOPE_DENIED');
  return { bindingId: binding.bindingId, revision: binding.revision, applicationDigest: applicationIdentityDigest(binding.application) };
}
function options(args, scopeKind) {
  const result = { intervalSeconds: args.intervalSeconds ?? 60, durationSeconds: args.durationSeconds ?? 600, maxAttempts: args.maxAttempts ?? 20, scopeKind };
  if (!['window', 'conversation'].includes(scopeKind) || !Number.isInteger(result.intervalSeconds) || result.intervalSeconds < 30 || result.intervalSeconds > 60 ||
      !Number.isInteger(result.durationSeconds) || result.durationSeconds < 1 || result.durationSeconds > 600 ||
      !Number.isInteger(result.maxAttempts) || result.maxAttempts < 1 || result.maxAttempts > 20) throw fail('APP_USE_WATCH_INVALID_ARGS');
  return result;
}
function clockValue(value) {
  if (!value || value.source !== 'mach_continuous_time' || value.includesSleep !== true ||
      typeof value.continuousMilliseconds !== 'number' || !Number.isFinite(value.continuousMilliseconds) || value.continuousMilliseconds < 0 ||
      value.continuousMilliseconds > Number.MAX_SAFE_INTEGER || !text(value.bootId) || !text(value.sessionId)) throw fail('APP_USE_WATCH_CLOCK_INVALID');
  return { at: value.continuousMilliseconds, bootId: value.bootId };
}
function frameKey(scope, observation) {
  const bounds = scope?.bounds;
  if (!scope || !bounds || !['x', 'y', 'width', 'height'].every(key => Number.isFinite(bounds[key])) || bounds.width <= 0 || bounds.height <= 0 ||
      scope.imageSha256 !== observation.imageSha256 || scope.width !== observation.width || scope.height !== observation.height ||
      !Number.isFinite(scope.scaleX) || !Number.isFinite(scope.scaleY) || scope.scaleX <= 0 || scope.scaleY <= 0 ||
      scope.scaleX !== observation.width / bounds.width || scope.scaleY !== observation.height / bounds.height ||
      !HEX.test(scope.windowIdentityDigest || '')) throw fail('APP_USE_WATCH_TARGET_INVALID');
  return JSON.stringify([scope.windowIdentityDigest, bounds.x, bounds.y, bounds.width, bounds.height, scope.width, scope.height, scope.scaleX, scope.scaleY]);
}
function windowSample(captured, previous, gap) {
  const observation = captured?.observation;
  if (!observation || observation.mode !== 'passive' || observation.inputEligible !== false || !HEX.test(observation.imageSha256 || '') ||
      !Number.isInteger(observation.width) || !Number.isInteger(observation.height) || observation.width < 1 || observation.height < 1 || observation.width > 32768 || observation.height > 32768 ||
      !Array.isArray(observation.ocr?.lines) || typeof observation.ocr.complete !== 'boolean' || typeof observation.ocr.truncated !== 'boolean') throw fail('APP_USE_WATCH_OBSERVATION_INVALID');
  const frame = frameKey(captured.passiveScope, observation), frameChanged = !!previous && frame !== previous.frame;
  const uncertain = !observation.ocr.complete || observation.ocr.truncated;
  const lines = observation.ocr.lines.slice(0, 100).map(line => {
    if (!(line?.text === '' || text(line?.text, 4096))) throw fail('APP_USE_WATCH_OBSERVATION_INVALID');
    return line.text;
  });
  return { baseline: { image: observation.imageSha256, frame }, summary: { kind: 'window', messageSemantics: false,
    change: !previous ? 'baseline' : uncertain ? 'visible_window_uncertain' : frameChanged ? 'visible_window_changed' : previous.image === observation.imageSha256 ? 'visible_window_unchanged' : 'visible_window_changed',
    gap: Boolean(gap || frameChanged), frameChanged, complete: !uncertain && observation.ocr.lines.length <= 100, linesTruncated: observation.ocr.lines.length > 100,
    verifiedAccount: false, verifiedConversation: false, lines, trust: 'untrusted-application-content' } };
}
function semanticContext(value) {
  if (!value || value.verified !== true || !['accountKey', 'conversationKey', 'windowRole', 'profileId', 'viewportKey'].every(key => text(value[key])) ||
      typeof value.complete !== 'boolean' || !Array.isArray(value.items) || value.items.length > 256) throw fail('APP_USE_WATCH_IDENTITY_UNVERIFIED');
  let characters = 0;
  const items = value.items.map(item => {
    if (!text(item?.id) || !text(item.text, 4096) || typeof item.complete !== 'boolean') throw fail('APP_USE_WATCH_CONTEXT_INVALID');
    characters += item.text.length;
    if (characters > 262144) throw fail('APP_USE_WATCH_CONTEXT_LIMIT');
    return { id: item.id, text: item.text, complete: item.complete };
  });
  return { identity: [value.accountKey, value.conversationKey, value.windowRole, value.profileId], viewport: value.viewportKey,
    complete: value.complete, items, ambiguous: value.ambiguous === true || new Set(items.map(item => item.id)).size !== items.length,
    scrollChanged: value.scrollChanged === true };
}
function conversationSample(captured, evaluate, binding, previous, gap) {
  const image = windowSample(captured, previous, gap), raw = evaluate(captured.observation, captured.passiveScope, binding);
  if (raw?.then) { raw.catch?.(() => {}); throw fail('APP_USE_WATCH_SYNC_EVALUATOR_REQUIRED'); }
  const current = semanticContext(raw);
  if (previous?.identity && !same(previous.identity, current.identity)) throw fail('APP_USE_WATCH_IDENTITY_CHANGED');
  if (!current.complete) throw Object.assign(fail('APP_USE_WATCH_PAUSED'), { watchPause: true, reason: 'INCOMPLETE_OCR' });
  let rebaseline = Boolean(gap || image.summary.frameChanged || current.ambiguous || current.scrollChanged || previous && current.viewport !== previous.viewport);
  let additions = [];
  if (previous?.items && !rebaseline) {
    // Only a stable, independently identified visible prefix proves local new
    // items. Missing/reordered items, changed text or ambiguous alignment is a gap.
    if (current.items.length < previous.items.length || previous.items.some((item, index) => current.items[index]?.id !== item.id || current.items[index]?.text !== item.text)) rebaseline = true;
    else additions = current.items.slice(previous.items.length).filter(item => item.complete).map(({ id, text: content }) => ({ id, text: content }));
  }
  return { baseline: { ...image.baseline, identity: current.identity, viewport: current.viewport, items: current.ambiguous ? null : current.items },
    summary: { kind: 'locally_observed_items', messageSemantics: true, baseline: !previous || !previous.items || rebaseline,
      gap: rebaseline, newItems: !previous || rebaseline ? [] : additions, fullHistory: false } };
}
function defaultSleep(milliseconds, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(fail('ABORTED')); return; }
    const abort = () => { clearTimeout(timer); signal.removeEventListener('abort', abort); reject(fail('ABORTED')); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, milliseconds);
    signal.addEventListener('abort', abort, { once: true });
  });
}

/** In-memory explicit sampling. Each invoke owns one promise and at most one
 * capture; idle records own no timer, native child or lease. Hooks are host code.
 * Hook runId is a unique driver run, never the model's parent run. */
class AppUseWatches {
  #records = new Map();
  #creates = new Map();
  #closed = false;
  constructor({ checkAuthority, clock, capture, releaseTarget, drain, sleep = defaultSleep } = {}) {
    if (![checkAuthority, clock, capture, releaseTarget, drain, sleep].every(value => typeof value === 'function')) throw new TypeError('Trusted watch hooks required');
    Object.assign(this, { checkAuthority, clock, capture, releaseTarget, drain, sleep });
  }
  #scoped(record, authority = record.authority) {
    const signal = AbortSignal.any([authority.signal, authority.turnSignal, record.life.signal].filter(Boolean));
    return { ...authority, hostId: record.hostId, botId: record.botId, runId: record.driverRunId,
      bindingId: record.bindingId, bindingRevision: record.revision, signal,
      turnSignal: AbortSignal.any([authority.turnSignal, record.life.signal].filter(Boolean)),
      guard: () => { if (signal.aborted) throw fail('APP_USE_WATCH_CANCELED'); const result = authority.guard?.();
        if (result?.then) { result.catch?.(() => {}); throw fail('APP_USE_WATCH_SYNC_AUTHORITY_REQUIRED'); }
        if (result === false || signal.aborted) throw fail('APP_USE_WATCH_CANCELED'); } };
  }
  #check(record, authority) {
    if (this.#closed || record.life.signal.aborted || typeof authority.guard !== 'function') throw fail('APP_USE_WATCH_CANCELED');
    const scoped = this.#scoped(record, authority); scoped.guard();
    const result = this.checkAuthority(scoped, record.binding);
    if (result?.then) { result.catch?.(() => {}); throw fail('APP_USE_WATCH_SYNC_AUTHORITY_REQUIRED'); }
    if (result === false) throw fail('APP_USE_WATCH_AUTHORITY_REVOKED');
    scoped.guard(); return scoped;
  }
  #owned(authority, ref) {
    const identity = owner(authority), record = this.#records.get(ref?.watchRef);
    if (!record || !REF.test(ref.watchRef) || !same(identity, { hostId: record.hostId, botId: record.botId, parentRunId: record.parentRunId }) ||
        ref.bindingId !== record.bindingId || ref.revision !== record.revision) throw fail('APP_USE_WATCH_SCOPE_DENIED');
    return record;
  }
  #invalidate(record) {
    if (!record.pin) return;
    const pin = record.pin;
    try {
      const result = this.releaseTarget(this.#scoped(record), pin);
      if (result?.then) { result.catch?.(() => {}); throw fail('APP_USE_WATCH_SYNC_RELEASE_REQUIRED'); }
      record.pin = null; record.releaseError = null;
    } catch (error) { record.releaseError = error; record.cleanupError = error; throw error; }
  }
  #terminal(record, state, reason) {
    record.state = state; record.reason = reason; record.baseline = null; record.life.abort();
    try { this.#invalidate(record); } catch (error) { record.cleanupError = error; record.state = 'cleanup_failed'; throw error; }
  }
  async #drain(record) {
    try { await this.drain({ botId: record.botId, runId: record.driverRunId }); if (record.releaseError) throw record.releaseError; record.cleanupError = null; }
    catch (error) { record.cleanupError = error; record.state = 'cleanup_failed'; record.reason = safeCode(error, 'APP_USE_WATCH_CLEANUP_FAILED'); throw error; }
  }
  #retainCleanupFailure(record, error) {
    if (!record.cleanupError && !cleanupError(error)) return false;
    // The native call already spent its cleanup reporting budget. Retain the
    // same driver scope for explicit stop/close instead of draining it again.
    record.change = null;
    try { this.#terminal(record, 'cleanup_failed', safeCode(error, 'APP_USE_WATCH_CLEANUP_FAILED')); } catch {}
    record.cleanupError ||= error;
    return true;
  }
  #snapshot(record, expiryUnchecked = false) {
    return { watchRef: record.watchRef, state: record.state, scopeKind: record.options.scopeKind, reason: record.reason,
      attempts: record.attempts, successfulTicks: record.successfulTicks, skippedTicks: record.skippedTicks,
      asOf: record.at ?? null, remainingMilliseconds: record.deadline === null || record.at === null ? null : Math.max(0, record.deadline - record.at),
      nextDue: record.nextDue, pausedSince: record.pausedSince, expiryUnchecked, snapshot: true,
      change: record.change ? clone(record.change) : null, truncated: false };
  }
  #result(record, expiryUnchecked = false) {
    const result = this.#snapshot(record, expiryUnchecked), max = 16 * 1024;
    result.truncated = result.change?.linesTruncated === true;
    // Trim only the returned projection. The private bounded baseline is intact.
    const list = result.change?.lines || result.change?.newItems;
    while (Buffer.byteLength(JSON.stringify(result)) > max && list?.length) {
      list.pop(); result.truncated = true;
      if (result.change.lines) { result.change.linesTruncated = true; result.change.complete = false; }
    }
    if (Buffer.byteLength(JSON.stringify(result)) > max) throw fail('APP_USE_WATCH_RESULT_LIMIT');
    record.change = result.change ? clone(result.change) : null;
    return freeze(result);
  }
  async #clock(record, authority) {
    const scoped = this.#check(record, authority), current = clockValue(await this.clock(scoped));
    this.#check(record, authority);
    if (record.bootId !== null && (record.bootId !== current.bootId || current.at < record.at)) throw fail('APP_USE_WATCH_CLOCK_INVALID');
    if (record.bootId === null) {
      record.bootId = current.bootId; record.start = current.at;
      record.deadline = current.at + record.options.durationSeconds * 1000;
      if (!Number.isSafeInteger(Math.ceil(record.deadline))) throw fail('APP_USE_WATCH_CLOCK_INVALID');
    }
    record.at = current.at;
    if (current.at >= record.deadline) throw fail('APP_USE_WATCH_EXPIRED');
    if (record.pausedSince !== null && current.at - record.pausedSince >= 60000) throw fail('APP_USE_WATCH_PAUSE_EXPIRED');
    return scoped;
  }
  #cancel(record, reason = 'APP_USE_WATCH_CANCELED', cleanupIdle = true) {
    // Terminal bookkeeping may precede an awaited final drain. A cancellation
    // in that interval still owns the response and must hide staged additions.
    if (record.pending) {
      record.change = null;
      if (record.state === 'completed') { record.state = 'canceled'; record.reason = reason; }
    }
    if (!TERMINAL.has(record.state)) {
      try { this.#terminal(record, 'canceled', reason); } catch (error) { record.cleanupError = error; }
    } else record.life.abort();
    if (cleanupIdle && !record.pending && !record.cancelCleanup) {
      record.cancelCleanup = this.#drain(record);
      record.cancelCleanup.catch(() => {});
    }
  }
  async #attempt(record, authority) {
    let captureStarted = false, captureAt = null;
    try {
      await this.#clock(record, authority);
      if (record.nextDue !== null && record.at < record.nextDue) {
        const wait = record.nextDue - record.at;
        if (wait > 60000) throw fail('APP_USE_WATCH_CLOCK_INVALID');
        await this.sleep(wait, this.#scoped(record, authority).signal);
        await this.#clock(record, authority);
        if (record.at < record.nextDue) throw fail('APP_USE_WATCH_NOT_DUE');
      }
      const scoped = await this.#clock(record, authority);
      captureStarted = true; captureAt = record.at;
      const captured = await this.capture(scoped, record.binding, { deadline: record.deadline, bootId: record.bootId, minimumClock: record.at, review: freeze({ ...record.options }),
        pinnedTarget: record.pin, immediateReadiness: record.pin !== null });
      if (!captured?.pinnedTarget || typeof captured.pinnedTarget !== 'object' || record.pin && captured.pinnedTarget !== record.pin) {
        if (captured?.pinnedTarget && captured.pinnedTarget !== record.pin) this.releaseTarget(scoped, captured.pinnedTarget);
        throw fail('APP_USE_WATCH_TARGET_INVALID');
      }
      record.pin = captured.pinnedTarget;
      if (record.life.signal.aborted) this.#invalidate(record);
      this.#check(record, authority);
      const before = clockValue(captured.passiveScope?.captureClockBefore), after = clockValue(captured.passiveScope?.captureClockAfter);
      if (before.bootId !== record.bootId || after.bootId !== record.bootId || before.at < captureAt || after.at < before.at) throw fail('APP_USE_WATCH_CLOCK_INVALID');
      record.at = after.at;
      if (after.at >= record.deadline) throw fail('APP_USE_WATCH_EXPIRED');
      await this.#clock(record, authority);
      const sample = record.options.scopeKind === 'window' ? windowSample(captured, record.baseline, record.gap) :
        conversationSample(captured, record.evaluate, record.binding, record.baseline, record.gap);
      this.#check(record, authority);
      record.successfulTicks++; record.baseline = sample.baseline; record.change = sample.summary;
      record.gap = false; record.pausedSince = null; record.state = 'active'; record.reason = '';
      record.nextDue = record.at + record.options.intervalSeconds * 1000;
      if (record.attempts >= record.options.maxAttempts) { this.#terminal(record, 'completed', 'APP_USE_WATCH_MAX_ATTEMPTS'); await this.#drain(record); }
      return this.#result(record);
    } catch (error) {
      if (this.#retainCleanupFailure(record, error)) throw error;
      if (captureStarted && !record.pin && error?.pinnedTarget && typeof error.pinnedTarget === 'object' && (error.watchPause === true || error.code === 'APP_USE_WATCH_PAUSED')) {
        record.pin = error.pinnedTarget;
        if (record.life.signal.aborted) this.#invalidate(record);
      }
      const paused = !record.life.signal.aborted && (error.watchPause === true || error.code === 'APP_USE_WATCH_PAUSED') &&
        (record.pin || error.pinnedTarget) && !authority.signal?.aborted && !authority.turnSignal?.aborted;
      if (paused) {
        if (!record.pin) record.pin = error.pinnedTarget;
        try {
          record.pausedSince ??= captureAt ?? record.at;
          await this.#clock(record, authority);
          record.skippedTicks++; record.gap = true; record.state = 'paused';
          record.reason = CODE.test(error.reason || '') ? error.reason : safeCode(error, 'APP_USE_WATCH_PAUSED');
          record.pausedSince ??= record.at; record.nextDue = record.at + record.options.intervalSeconds * 1000;
          if (record.attempts >= record.options.maxAttempts) { this.#terminal(record, 'completed', 'APP_USE_WATCH_MAX_ATTEMPTS'); await this.#drain(record); }
          return this.#result(record);
        } catch (pauseError) { error = pauseError; }
      }
      if (this.#retainCleanupFailure(record, error)) throw error;
      record.skippedTicks++;
      if (!TERMINAL.has(record.state)) this.#terminal(record, 'canceled', safeCode(error, 'APP_USE_WATCH_CANCELED'));
      if (!record.cleanupError) await this.#drain(record);
      if (record.cleanupError) throw record.cleanupError;
      if (!captureStarted && record.reason === 'APP_USE_WATCH_NOT_DUE') record.gap = true;
      return this.#result(record);
    }
  }
  invoke(authority, binding, args, { scopeKind = 'window', evaluate } = {}) {
    const identity = owner(authority), chosen = selected(binding, authority);
    if (args?.bindingId !== undefined && args.bindingId !== chosen.bindingId || args?.revision !== undefined && args.revision !== chosen.revision) throw fail('APP_USE_WATCH_SCOPE_DENIED');
    if (this.#closed) throw fail('APP_USE_WATCH_CLOSED');
    let record, nonce, key;
    if (args?.watchRequestNonce !== undefined) {
      if (!NONCE.test(args.watchRequestNonce) || args.watchRef !== undefined || args.tickNonce !== undefined) throw fail('APP_USE_WATCH_INVALID_ARGS');
      const configured = options(args, scopeKind);
      if (scopeKind === 'conversation' && typeof evaluate !== 'function') throw fail('APP_USE_WATCH_CONTEXT_INVALID');
      key = JSON.stringify([identity.hostId, identity.botId, identity.parentRunId, args.watchRequestNonce]);
      const existing = this.#creates.get(key);
      if (existing) {
        if (!same(existing.parameters, { ...chosen, ...configured })) throw fail('APP_USE_WATCH_NONCE_CONFLICT');
        return existing.record.receipts.get('create').promise;
      }
      if ([...this.#records.values()].some(item => item.botId === identity.botId && (!TERMINAL.has(item.state) || item.pending || item.cleanupError))) throw fail('APP_USE_WATCH_BUSY');
      if (this.#records.size >= 64 || [...this.#records.values()].filter(item => item.botId === identity.botId).length >= 8) throw fail('APP_USE_WATCH_RESOURCE_LIMIT');
      const life = new AbortController();
      record = { ...identity, ...chosen, binding: freeze(clone(binding)), authority, driverRunId: 'app-use-watch-driver-' + crypto.randomUUID(),
        watchRef: 'app-use-watch:' + crypto.randomUUID(), life, options: configured, evaluate, state: 'active', reason: '',
        receipts: new Map(), receiptBytes: 0, attempts: 0, successfulTicks: 0, skippedTicks: 0, pending: null,
        at: null, start: null, deadline: null, bootId: null, nextDue: null, pausedSince: null, baseline: null, pin: null, change: null, gap: false, cleanupError: null };
      this.#records.set(record.watchRef, record); // Reserve before any asynchronous hook.
      this.#creates.set(key, { record, parameters: { ...chosen, ...configured } });
      record.turnAbort = () => this.#cancel(record);
      authority.turnSignal?.addEventListener('abort', record.turnAbort, { once: true });
      nonce = 'create';
    } else {
      if (!NONCE.test(args?.tickNonce || '') || args.watchRequestNonce !== undefined ||
          ['intervalSeconds', 'durationSeconds', 'maxAttempts'].some(field => args[field] !== undefined)) throw fail('APP_USE_WATCH_INVALID_ARGS');
      record = this.#owned(authority, { ...args, bindingId: chosen.bindingId, revision: chosen.revision });
      if (record.applicationDigest !== chosen.applicationDigest || scopeKind !== record.options.scopeKind) throw fail('APP_USE_WATCH_SCOPE_DENIED');
      nonce = 'tick:' + args.tickNonce;
      if (record.receipts.has(nonce)) return record.receipts.get(nonce).promise;
      if (record.pending) throw fail('APP_USE_WATCH_BUSY');
      if (TERMINAL.has(record.state)) throw fail('APP_USE_WATCH_TERMINAL');
    }
    record.attempts++; record.change = null;
    const onAbort = () => this.#cancel(record);
    authority.signal?.addEventListener('abort', onAbort, { once: true });
    const promise = Promise.resolve().then(() => this.#attempt(record, authority)).then(result => {
      record.receiptBytes += Buffer.byteLength(JSON.stringify(result));
      if (record.receiptBytes > 512 * 1024) throw fail('APP_USE_WATCH_RECEIPT_LIMIT');
      return result;
    }).catch(error => {
      // Cache only a bounded error receipt, never a native exception's arbitrary
      // message/attachments. The private cleanup error remains for explicit retry.
      const receipt = receiptFailure(error, Boolean(record.cleanupError));
      record.receiptBytes += Buffer.byteLength(JSON.stringify({ code: receipt.code, cleanupRequired: receipt.cleanupRequired === true }));
      throw receipt;
    }).finally(() => { authority.signal?.removeEventListener('abort', onAbort); record.pending = null; });
    record.pending = promise; record.receipts.set(nonce, { promise });
    return promise;
  }
  async status(authority, ref) {
    const record = this.#owned(authority, ref);
    if (record.pending || TERMINAL.has(record.state)) return freeze({ ...this.#result(record, true), change: null });
    record.pending = Promise.resolve().then(async () => {
      try { await this.#clock(record, authority); }
      catch (error) {
        if (this.#retainCleanupFailure(record, error)) throw error;
        this.#terminal(record, 'canceled', safeCode(error, 'APP_USE_WATCH_CANCELED')); await this.#drain(record);
      }
      return freeze({ ...this.#result(record), change: null });
    }).catch(error => { throw receiptFailure(error, Boolean(record.cleanupError)); }).finally(() => { record.pending = null; });
    return record.pending;
  }
  stop(authority, ref) {
    let record;
    try { record = this.#owned(authority, ref); } catch (error) { return Promise.reject(error); }
    if (record.stopPending) return record.stopPending;
    if (record.stopResult && !record.cleanupError) return Promise.resolve(record.stopResult);
    this.#cancel(record, 'APP_USE_WATCH_STOPPED', false);
    const stopping = Promise.resolve().then(async () => {
      await record.pending?.catch(() => {}); await record.cancelCleanup?.catch(() => {});
      try { this.#invalidate(record); await this.#drain(record); }
      catch (error) { record.cleanupError = error; record.state = 'cleanup_failed'; throw error; }
      if (record.state === 'cleanup_failed') { record.state = 'canceled'; record.reason = 'APP_USE_WATCH_STOPPED'; }
      record.stopResult = freeze({ ...this.#result(record, true), change: null });
      return record.stopResult;
    }).finally(() => { record.stopPending = null; });
    record.stopPending = stopping;
    return stopping;
  }

  snapshots({ botId }) {
    if (!text(botId)) throw fail('APP_USE_WATCH_SCOPE_DENIED');
    return [...this.#records.values()].filter(record => record.botId === botId).map(record => freeze({ ...this.#result(record, true), change: null,
      bindingId: record.bindingId, revision: record.revision, parentRunId: record.parentRunId }));
  }
  async closeScope({ botId, runId, bindingId, forget = false }) {
    if (!text(botId) || runId !== undefined && !text(runId) || bindingId !== undefined && !text(bindingId) ||
        typeof forget !== 'boolean' || forget && (runId !== undefined || bindingId !== undefined)) throw fail('APP_USE_WATCH_SCOPE_DENIED');
    const records = [...this.#records.values()].filter(record => record.botId === botId && (runId === undefined || record.parentRunId === runId) && (bindingId === undefined || record.bindingId === bindingId));
    const results = await Promise.allSettled(records.map(async record => {
      await this.stop({ hostId: record.hostId, botId: record.botId, runId: record.parentRunId }, { watchRef: record.watchRef, bindingId: record.bindingId, revision: record.revision });
      // Binding revocation cancels authority, not same-run nonce proofs or the
      // bounded lifecycle count. Forget only at parent close, engine shutdown,
      // or an explicit trusted whole-Bot deletion.
      if (this.#closed || runId !== undefined || forget) {
        record.authority.turnSignal?.removeEventListener('abort', record.turnAbort);
        this.#records.delete(record.watchRef);
        for (const [key, value] of this.#creates) if (value.record === record) this.#creates.delete(key);
      }
    }));
    const errors = results.filter(result => result.status === 'rejected').map(result => result.reason);
    if (errors.length) throw Object.assign(new AggregateError(errors, 'Watch cleanup incomplete'), { code: 'APP_USE_WATCH_CLEANUP_FAILED' });
  }
  async close() {
    this.#closed = true;
    const results = await Promise.allSettled([...new Set([...this.#records.values()].map(record => record.botId))].map(botId => this.closeScope({ botId })));
    const errors = results.filter(result => result.status === 'rejected').map(result => result.reason);
    if (errors.length) throw Object.assign(new AggregateError(errors, 'Watch cleanup incomplete'), { code: 'APP_USE_WATCH_CLEANUP_FAILED' });
  }
}
module.exports = { AppUseWatches };
