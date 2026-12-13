'use strict';

// Observation only. A failed ledger never starts, retries, stops or changes work.
const crypto = require('node:crypto');
const { validBotId } = require('./persistence');
const { normalizeUsage, readAccounting } = require('./usage-accounting');
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/;
const TERMINAL = new Set(['done', 'failed', 'canceled', 'interrupted', 'unknown']);
const COMPLETION = new Set(['confirmed', 'unmet', 'unknown', 'not-required']);

function activityId(hostId, source, runId) {
  if (![hostId, source, runId].every(v => typeof v === 'string' && SAFE_ID.test(v))) return null;
  return 'activity_' + crypto.createHash('sha256').update(JSON.stringify([hostId, source, runId])).digest('hex');
}

function captureMetadata(input, hostId, now) {
  const bot = input.bot || {}, task = input.task || {};
  const botId = bot.id || input.botId;
  const id = activityId(hostId, input.source, input.runId);
  if (!id || !validBotId(botId)) return null;
  const meta = { id, hostId, botId, source: input.source, kind: input.kind || 'invocation',
    startedAt: Number.isSafeInteger(input.startedAt) ? input.startedAt : now, selection: 'unknown' };
  for (const [key, value] of Object.entries({ taskId: input.taskId || task.id, threadId: input.threadId })) {
    if (typeof value === 'string' && SAFE_ID.test(value)) meta[key] = value;
  }
  if (task.dispatchSource === 'bot' && validBotId(task.delegatorBotId) && task.delegatorBotId !== botId && meta.taskId) {
    meta.delegatorBotId = task.delegatorBotId;
  }
  // The caller already captured an effective instance. Never look up current
  // membership to attribute a task or use TaskBoard's execution instanceId.
  const spaceId = input.spaceId || bot.orgSpaceId;
  if (validBotId(spaceId) && (!bot.orgSpaceId || bot.orgSpaceId === spaceId) && /^instance_[0-9a-f-]{36}$/.test(bot.workspaceInstanceId || '') &&
      Number.isSafeInteger(bot.workspaceInstanceRevision) && bot.workspaceInstanceRevision > 0) {
    Object.assign(meta, { spaceId, workspaceInstanceId: bot.workspaceInstanceId,
      workspaceInstanceRevision: bot.workspaceInstanceRevision });
  }
  return meta;
}

function outcome(result, signal, error) {
  if (signal?.aborted || error?.name === 'AbortError' || ['ABORTED', 'CANCELLED', 'CANCELED', 'ORG_CANCELLED', 'MEETING_CANCELLED'].includes(error?.code)) return 'canceled';
  if (error) return ['EXECUTOR_RESULT_UNCONFIRMED', 'EXECUTOR_RESULT_SAVE_FAILED', 'AGENT_CLEANUP_FAILED'].includes(error.code) ? 'unknown' : 'failed';
  const status = result?.status === 'cancelled' ? 'canceled' : result?.status;
  return TERMINAL.has(status) ? status : 'done';
}

class BotActivityHost {
  constructor({ ledger, hostId, now = Date.now, usageForRun = () => null, observer = null } = {}) {
    this.ledger = ledger; this.hostId = hostId; this.now = now; this.usageForRun = usageForRun;
    // Optional passive observer (capture/settled). Its errors never reach callers.
    this.observer = observer && typeof observer.capture === 'function' && typeof observer.settled === 'function' ? observer : null;
    this.captures = new Map();
  }
  async _observe(fn) { try { return await fn(); } catch (_) { return null; } }
  async begin(input) {
    return this._observe(async () => {
      const host = typeof this.hostId === 'function' ? this.hostId() : this.hostId;
      const meta = captureMetadata(input, host, this.now());
      if (!meta) return null;
      // Synchronous, before the first await: later configuration changes cannot relabel this run.
      // Claim the first observation slot before awaiting the ledger. Its
      // consumed tombstone lives for this host session, so idempotent begins
      // cannot replace identity or revive a terminal observation.
      let slot = this.captures.get(meta.id);
      if (this.observer && !slot) {
        slot = { value: null, consumed: false };
        this.captures.set(meta.id, slot);
        try { slot.value = this.observer.capture(input, meta) || null; } catch (_) {}
      }
      let begun;
      try { begun = await this.ledger.begin(meta); }
      catch (error) {
        if (slot) { slot.consumed = true; slot.value = null; }
        throw error;
      }
      if (!begun) {
        if (slot) { slot.consumed = true; slot.value = null; }
        return null;
      }
      return meta.id;
    });
  }
  async finish(id, input, result, error) {
    if (!id) return false;
    // The first terminal attempt owns the capture, even if the ledger finish fails.
    const slot = this.captures.get(id);
    const captured = slot && !slot.consumed ? slot.value : null;
    if (slot) { slot.consumed = true; slot.value = null; }
    let patch = null;
    const finished = (await this._observe(async () => {
      const measured = this.usageForRun(input.usageRunId || input.runId);
      patch = { status: outcome(result, input.signal, error), endedAt: this.now(), completionStatus: 'unknown' };
      const completion = result?.completionStatus || result?.completion?.status || measured?.completionStatus;
      if (COMPLETION.has(completion)) patch.completionStatus = completion;
      const accounting = readAccounting(measured?.accounting) || readAccounting(result?.accounting);
      if (accounting && accounting.rounds > 0) patch.accounting = accounting;
      else if (result?.usage != null) patch.accounting = normalizeUsage(result.usage);
      return await this.ledger.finish(id, patch) === true;
    })) === true;
    if (finished && captured && patch) {
      await this._observe(() => this.observer.settled(captured, { id, input, patch, result, error }));
    }
    return finished;
  }
  async run(input, execute) {
    const id = await this.begin(input);
    try {
      const result = await execute();
      await this.finish(id, input, result, null);
      return result;
    } catch (error) {
      await this.finish(id, input, null, error);
      throw error;
    }
  }
}

module.exports = { BotActivityHost, activityId, captureMetadata, outcome };
