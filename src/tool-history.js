'use strict';

const path = require('path');
const fs = require('node:fs');
const crypto = require('crypto');
const { readJson, writeJson, validBotId } = require('./persistence');
const { modes: approvalModes } = require('./bot-approval-policy');
const { emptyAccounting, normalizeUsage, readAccounting, unknownAccounting, mergeAccounting } = require('./usage-accounting');
const { MAX_PERSISTED_RESULT_BYTES } = require('./result-payload-guard');

function externalFields(value) {
  const fields = {};
  if (typeof value.externalRequestId === 'string' && /^ext_[A-Za-z0-9_.:-]{1,155}$/.test(value.externalRequestId)) fields.externalRequestId = value.externalRequestId;
  if (typeof value.bindingId === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(value.bindingId)) fields.bindingId = value.bindingId;
  if (validBotId(value.delegatorBotId)) fields.delegatorBotId = value.delegatorBotId;
  return fields;
}

// Keep decisions and identifiers, not tool payloads, screenshots or prompts.
const OMIT = /token|secret|password|api.?key|authorization|credential|dataurl|content|instruction|persona|profile|^text$|^value$|^promptText$|^json$|^internalNote$|^rule$|^publicDraft$/i;
function cleanArgs(value, depth = 0) {
  if (depth > 3) return '[省略]';
  if (Array.isArray(value)) return value.slice(0, 20).map(v => cleanArgs(v, depth + 1));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).slice(0, 30).map(([k, v]) => [k,
      OMIT.test(k) ? '[内容未保存]' : cleanArgs(v, depth + 1)]));
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^data:/i.test(trimmed)) return '[图像未保存]';
    if (/^https?:/i.test(trimmed)) {
      try { const u = new URL(trimmed); return u.origin + u.pathname; } catch (_) { return '[网址]'; }
    }
    return value.slice(0, 160);
  }
  return value;
}

function usageCounts(usage) {
  const u = usage || {};
  const count = v => Number.isSafeInteger(v) && v >= 0 ? v : 0;
  const accounting = readAccounting(u.accounting);
  const input = count(accounting ? accounting.tokens.input.value : u.prompt_tokens ?? u.input_tokens);
  const output = count(accounting ? accounting.tokens.output.value : u.completion_tokens ?? u.output_tokens);
  const total = count(accounting ? accounting.tokens.total.value : u.total_tokens);
  return { prompt_tokens: input, completion_tokens: output, total_tokens: total || count(input + output) };
}

class ToolHistory {
  constructor(dir) {
    this.file = path.join(dir, 'tool-history.json');
    const result = readJson(this.file, { version: 1, runs: [], events: [] }, d => d && d.version === 1 && Array.isArray(d.runs) && Array.isArray(d.events));
    this.warning = result.warning || '';
    this.data = result.value;
    let recovered = false;
    this.data.runs.forEach(run => {
      if (['running', 'paused', 'approval'].includes(run.status)) {
        run.status = 'interrupted'; run.stop = 'restart'; run.endedAt = Date.now(); recovered = true;
      }
    });
    if (recovered) this.persist();
  }
  persist() {
    if (!this.warning) {
      let disk;
      try { disk = JSON.parse(fs.readFileSync(this.file, 'utf8')); }
      catch (error) { if (error.code !== 'ENOENT') throw error; disk = {}; }
      const version = this.data.approvalHighWater ?? null;
      if ((disk.approvalHighWater ?? null) !== version ||
          JSON.stringify(disk.approvalConsumptions ?? []) !== JSON.stringify(this.data.approvalConsumptions ?? []))
        throw new Error('Approval history changed outside this owner');
    }
    this.data.runs = this.data.runs.slice(-300);
    this.data.events = this.data.events.slice(-3000);
    writeJson(this.file, this.data);
  }
  begin({ id, botId, model, engine, engineVersion, adapterVersion, actionTaskId, taskId, hostId, screenDriverId, sourceMessageId, sourceTaskId,
    parentRunId, parentTaskId, dispatchApprovalId, externalRequestId, bindingId, delegatorBotId }) {
    const run = { id, botId, model: String(model || '').slice(0, 120), status: 'running', startedAt: Date.now(), usage: null, accounting: emptyAccounting(),
      ...externalFields({ externalRequestId, bindingId, delegatorBotId }) };
    if (engine) run.engine = String(engine).slice(0, 40);
    if (engineVersion) run.engineVersion = String(engineVersion).slice(0, 40);
    if (adapterVersion) run.adapterVersion = String(adapterVersion).slice(0, 40);
    for (const [key, value] of Object.entries({ actionTaskId, taskId, hostId, screenDriverId, sourceMessageId, sourceTaskId, parentRunId, parentTaskId, dispatchApprovalId })) {
      if (typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(value)) run[key] = value;
    }
    this.data.runs.push(run); this.persist(); return run;
  }
  record(event) {
    const e = { id: crypto.randomUUID(), at: Date.now() };
    Object.assign(e, externalFields(event));
    if (['delegation', 'screen'].includes(event.kind)) e.kind = event.kind;
    for (const key of ['runId', 'botId', 'type', 'name', 'title', 'risk', 'decision', 'code']) {
      if (event[key] != null) e[key] = String(event[key]).slice(0, 160);
    }
    for (const key of ['taskId', 'actionTaskId', 'hostId', 'screenDriverId', 'screenBotId', 'screenId', 'reservationId', 'approvalId', 'sourceMessageId', 'sourceTaskId',
      'parentRunId', 'parentTaskId', 'dispatchApprovalId']) {
      const value = event[key] !== undefined ? event[key] : event.data && event.data[key];
      if (typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(value)) e[key] = value;
    }
    if (event.callId || event.id) e.callId = String(event.callId || event.id).slice(0, 160);
    if (event.actionApplied != null) e.actionApplied = !!event.actionApplied;
    if (event.requiresObservation != null) e.requiresObservation = !!event.requiresObservation;
    if (event.type === 'completion' && ['confirmed', 'unmet', 'unknown', 'not-required'].includes(event.status)) e.completionStatus = event.status;
    for (const key of ['generation', 'inputRevision', 'observedRevision', 'paintSequence']) {
      const value = event[key] !== undefined ? event[key] : event.data && event.data[key];
      if (Number.isSafeInteger(value) && value >= 0) e[key] = value;
    }
    if (event.type === 'computer-lifecycle' && event.name === 'cua_computer' && event.lifecycle) {
      const value = event.lifecycle;
      e.lifecycle = { confirmed: value.confirmed === true };
      const generation = candidate => typeof candidate === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(candidate);
      if (generation(value.generation)) e.lifecycle.generation = value.generation;
      if (Number.isSafeInteger(value.pid) && value.pid > 0) e.lifecycle.pid = value.pid;
      if (value.exit && generation(value.exit.generation)) {
        e.lifecycle.exit = { generation: value.exit.generation, success: value.exit.success === true };
        if (Number.isSafeInteger(value.exit.code)) e.lifecycle.exit.code = value.exit.code;
      }
    }
    if (event.ok != null) e.ok = !!event.ok;
    if (event.args) e.args = event.name === 'terminal_manage' ? cleanArgs({ operation: event.args.operation }) : cleanArgs(event.args);
    if (Buffer.byteLength(JSON.stringify(e), 'utf8') > MAX_PERSISTED_RESULT_BYTES) {
      delete e.args;
      e.payloadTruncated = true;
    }
    this.data.events.push(e); this.persist(); return e;
  }
  recordApprovalDecision(receipt) {
    const token = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/;
    const digest = /^[0-9a-f]{64}$/;
    const r = receipt || {}, scope = r.scope || {}, actor = r.actor || {};
    if (![r.id, r.grantId, scope.hostId, scope.runId, scope.callId, scope.operation, actor.id]
      .every(v => typeof v === 'string' && token.test(v)) || !validBotId(scope.botId) ||
      ![r.digest, scope.operationDigest].every(v => typeof v === 'string' && digest.test(v)) ||
      ![r.decidedAt, scope.authorityRevision, scope.targetRevision].every(v => Number.isSafeInteger(v) && v >= 0) ||
      r.decidedAt > Number.MAX_SAFE_INTEGER - 120_000 ||
      !Object.values(approvalModes).includes(r.mode) || !['owner', 'harvis', 'bot'].includes(actor.type) ||
      !['allow', 'deny', 'escalate'].includes(r.outcome)) throw new TypeError('Invalid approval decision receipt');
    if (r.grantExpiresAt !== undefined && (!Number.isSafeInteger(r.grantExpiresAt) ||
        r.grantExpiresAt <= r.decidedAt || r.grantExpiresAt - r.decidedAt > 120_000)) throw new TypeError('Invalid approval grant expiry');
    const published = this.data.approvalConsumptions ?? [];
    const highWater = this.data.approvalHighWater ?? 0;
    if (!Array.isArray(published) || published.some(x => !x || typeof x.key !== 'string' || !digest.test(x.key) ||
        !Number.isSafeInteger(x.expiresAt)) || !Number.isSafeInteger(highWater) || highWater < 0)
      throw new Error('Approval consumption history is not readable');
    if (this.warning || r.decidedAt < highWater) throw new Error('Approval history needs verification');
    // The Electron profile lock supplies a single writer. Also reject a
    // stale history object before it can overwrite consumption by that owner.
    const disk = readJson(this.file, { version: 1, runs: [], events: [] },
      value => value?.version === 1 && Array.isArray(value.runs) && Array.isArray(value.events));
    if (disk.warning || JSON.stringify(disk.value) !== JSON.stringify(this.data))
      throw new Error('Approval history changed outside this owner');
    const consumptions = published.filter(x => x.expiresAt > r.decidedAt);
    const digestKey = parts => crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex');
    const callKey = digestKey(['call', scope.botId, scope.hostId, scope.runId, scope.callId]);
    const grantKey = r.grantExpiresAt === undefined ? null : digestKey(['grant', r.grantId]);
    if (consumptions.some(x => x.key === callKey || (grantKey && x.key === grantKey))) return false;
    if (consumptions.length + Number(r.outcome !== 'escalate') + Number(Boolean(grantKey)) > 4096)
      throw new Error('Approval consumption limit reached');
    if (r.outcome !== 'escalate') consumptions.push({ key: callKey, expiresAt: r.decidedAt + 120_000 });
    if (grantKey) consumptions.push({ key: grantKey, expiresAt: r.grantExpiresAt });
    const event = {
      id: crypto.randomUUID(), at: r.decidedAt, type: 'approval-decision', approvalId: r.id,
      runId: scope.runId, botId: scope.botId, callId: scope.callId, hostId: scope.hostId, name: scope.operation,
      mode: r.mode, actorType: actor.type, actorId: actor.id, grantId: r.grantId, decision: r.outcome,
      approvalDigest: r.digest, operationDigest: scope.operationDigest,
      authorityRevision: scope.authorityRevision, targetRevision: scope.targetRevision,
    };
    const events = [...this.data.events, event].slice(-3000);
    // Publish to the in-memory audit only after atomic persistence; a failed
    // write cannot become a visible or usable approval on a later flush.
    writeJson(this.file, { ...this.data, events, approvalConsumptions: consumptions, approvalHighWater: r.decidedAt });
    this.data.events = events;
    this.data.approvalConsumptions = consumptions;
    this.data.approvalHighWater = r.decidedAt;
    return true;
  }
  status(id, status) {
    const run = this.data.runs.find(r => r.id === id);
    if (run) { run.status = status; this.persist(); }
  }
  updateUsage(id, usage) {
    const run = this.data.runs.find(r => r.id === id);
    if (run) {
      // The tool policy emits cumulative snapshots. Replace them, including at
      // finish, so the last model reply is never counted a second time.
      run.usage = usageCounts(usage);
      run.accounting = normalizeUsage(usage);
      this.persist();
    }
  }
  finish(id, { status = 'done', stop = '', usage = null, steps = 0, completion } = {}) {
    const run = this.data.runs.find(r => r.id === id);
    if (run) {
      Object.assign(run, { status, stop, endedAt: Date.now(), steps, usage: usage ? usageCounts(usage) : run.usage || null });
      if (usage != null) run.accounting = normalizeUsage(usage);
      if (completion && ['confirmed', 'unmet', 'unknown', 'not-required'].includes(completion.status)) run.completionStatus = completion.status;
      this.persist();
    }
    return run;
  }
  list({ botId = '', limit = 80 } = {}) {
    const n = Math.max(1, Math.min(Number(limit) || 80, 200));
    const runs = this.data.runs.filter(r => !botId || r.botId === botId);
    const usage = runs.reduce((a, r) => {
      const u = usageCounts(r.usage);
      for (const k of Object.keys(u)) a[k] += u[k];
      if (r.usage) a.measuredRuns++;
      return a;
    }, { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, measuredRuns: 0, cost: null });
    const accounting = runs.reduce((a, run) => mergeAccounting(a, readAccounting(run.accounting) || unknownAccounting(), { keepReported: false }), emptyAccounting());
    return { runs: runs.slice(-n).reverse(), events: this.data.events.filter(e => !botId || e.botId === botId).slice(-n).reverse(), usage, accounting };
  }
}
module.exports = { ToolHistory, cleanArgs, usageCounts };
