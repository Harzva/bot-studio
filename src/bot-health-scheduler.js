'use strict';

// Scheduled and activity-triggered health probes for the health center.
//
// Real model probes cost provider quota, so this scheduler ships disabled.
// Nothing runs until the user turns it on; when it is on, the scheduler only
// checks Bots whose receipt is due, never exceeds the per-cycle or per-day
// budget, never overlaps more than `concurrency` probes, and backs off after
// thrown failures. Probes with recent activity are labelled `proactive`,
// timer-driven probes `scheduled`; both are honest history sources.

const path = require('path');
const crypto = require('crypto');
const { acquireNodeInstanceLock } = require('./node-instance-lock');
const { writeJson, validBotId } = require('./persistence');
const { createProfileOwnerStore } = require('./profile-owner-integrity');
const { scrub } = require('./bot-health-center');

const SCHEMA_VERSION = 3;
const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const ACTIVITY_WINDOW_MS = 24 * 60 * MINUTE_MS;
const MAX_TRACKED_ATTEMPTS = 500;
const ATTEMPT_RETENTION_MS = 7 * DAY_MS;
// If the app was closed across a due interval, do not probe during the first
// seconds of startup; wait one short grace period so the window and profile
// recovery are settled first.
const STARTUP_GRACE_MS = 60 * 1000;

const DEFAULT_CONFIG = Object.freeze({
  enabled: false,
  intervalMinutes: 360,
  minGapMinutes: 120,
  maxPerCycle: 2,
  dailyBudget: 6,
  concurrency: 1,
  backoffBaseMinutes: 15,
  backoffMaxMinutes: 240,
});

const LIMITS = Object.freeze({
  intervalMinutes: [15, 24 * 60],
  minGapMinutes: [15, 24 * 60],
  maxPerCycle: [1, 5],
  dailyBudget: [1, 24],
  concurrency: [1, 2],
  backoffBaseMinutes: [5, 120],
  backoffMaxMinutes: [15, 480],
});

const NUMERIC_KEYS = Object.freeze(Object.keys(LIMITS));
const STATUS_RANK = Object.freeze({
  unhealthy: 0, degraded: 1, stale: 2, unverified: 3, unchecked: 4, healthy: 5,
});

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function num(value) {
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

function localDayKey(at) {
  const date = new Date(at);
  const pad = (value) => String(value).padStart(2, '0');
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate());
}

function clampNumber(key, value, base) {
  if (value === undefined) return base;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('invalid ' + key);
  const [min, max] = LIMITS[key];
  return Math.min(max, Math.max(min, Math.round(value)));
}

// Strict mode rejects unknown keys so an IPC typo cannot silently change an
// unrelated probe setting; load mode only sanitizes what is on disk.
function normalizeConfig(raw, base = DEFAULT_CONFIG, strict = false) {
  const source = asObject(raw);
  const keys = Object.keys(source);
  if (strict && keys.some((key) => key !== 'enabled' && !NUMERIC_KEYS.includes(key))) {
    throw new Error('unknown probe setting');
  }
  const out = { enabled: base.enabled };
  if (source.enabled !== undefined) {
    if (typeof source.enabled !== 'boolean') throw new Error('invalid enabled');
    out.enabled = source.enabled;
  }
  for (const key of NUMERIC_KEYS) out[key] = clampNumber(key, source[key], base[key]);
  if (out.backoffMaxMinutes < out.backoffBaseMinutes) {
    out.backoffMaxMinutes = Math.min(LIMITS.backoffMaxMinutes[1], out.backoffBaseMinutes);
  }
  return out;
}

function backoffMs(failures, config) {
  const count = Math.max(1, Math.min(16, Math.trunc(failures)));
  const base = config.backoffBaseMinutes * MINUTE_MS;
  return Math.min(config.backoffMaxMinutes * MINUTE_MS, base * Math.pow(2, count - 1));
}

function statusRank(row) {
  return STATUS_RANK[String(row && row.status || '')] ?? 9;
}

// Pure planner: returns the probes this cycle may start, worst first, capped by
// the per-cycle limit and the remaining daily budget. Any skipped Bot gets a
// machine-readable reason for tests and the public state summary.
function planCycle(input) {
  const source = asObject(input);
  const rows = Array.isArray(source.rows) ? source.rows : [];
  const now = num(source.now) || Date.now();
  const config = normalizeConfig(source.config, DEFAULT_CONFIG, false);
  const spentToday = num(source.spentToday);
  const attempts = asObject(source.attempts);
  const remaining = Math.max(0, config.dailyBudget - spentToday);
  const cap = Math.min(config.maxPerCycle, remaining);
  const minGapMs = config.minGapMinutes * MINUTE_MS;
  const picked = [];
  const skipped = [];
  const candidates = [];

  for (const row of rows) {
    const botId = String(row && row.id || '');
    if (!validBotId(botId)) { skipped.push({ botId, reason: 'invalid_bot' }); continue; }
    if (row.external === true || !row.identityKey) { skipped.push({ botId, reason: 'no_model_identity' }); continue; }
    if (row.status === 'checking') { skipped.push({ botId, reason: 'checking' }); continue; }
    const restUntil = num(row.restUntil);
    if (restUntil > now) { skipped.push({ botId, reason: 'cooling' }); continue; }
    const checkedAt = num(row.checkedAt);
    const expiresAt = num(row.expiresAt);
    const due = !checkedAt || checkedAt > now || expiresAt <= now ||
      ['stale', 'unchecked', 'unverified'].includes(String(row.status || ''));
    if (!due) { skipped.push({ botId, reason: 'fresh' }); continue; }
    const effectiveCheckedAt = checkedAt <= now ? checkedAt : 0;
    const lastAttemptAt = Math.max(effectiveCheckedAt, num(attempts[botId]));
    if (lastAttemptAt && now - lastAttemptAt < minGapMs) {
      skipped.push({ botId, reason: 'min_gap' });
      continue;
    }
    const lastActiveAt = num(asObject(row.usage).lastActiveAt);
    const recentActivity = lastActiveAt > checkedAt && now - lastActiveAt <= ACTIVITY_WINDOW_MS;
    candidates.push({
      botId,
      identityKey: row.identityKey,
      source: recentActivity ? 'proactive' : 'scheduled',
      reason: recentActivity ? 'recent-activity' : 'receipt-due',
      checkedAt,
      rank: statusRank(row),
    });
  }

  candidates.sort((a, b) => (a.rank - b.rank) || (a.checkedAt - b.checkedAt) || a.botId.localeCompare(b.botId));
  const identities = new Set();
  for (const candidate of candidates) {
    if (identities.has(candidate.identityKey)) { skipped.push({ botId: candidate.botId, reason: 'shared_identity' }); continue; }
    identities.add(candidate.identityKey);
    if (picked.length >= cap) { skipped.push({ botId: candidate.botId, reason: 'budget' }); continue; }
    picked.push(candidate);
  }
  return { picked, skipped, remaining };
}

function cleanAttempts(raw, now) {
  const out = {};
  const cutoff = now - ATTEMPT_RETENTION_MS;
  const entries = Object.entries(asObject(raw))
    .filter(([botId, at]) => validBotId(botId) && Number.isFinite(at) && at > cutoff)
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_TRACKED_ATTEMPTS);
  for (const [botId, at] of entries) out[botId] = Math.trunc(at);
  return out;
}

function cleanState(raw, now) {
  const source = asObject(raw);
  return {
    dayKey: typeof source.dayKey === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(source.dayKey)
      ? source.dayKey : localDayKey(now),
    spentToday: Math.min(1000, Math.trunc(num(source.spentToday))),
    failures: Math.min(64, Math.trunc(num(source.failures))),
    backoffUntil: Math.trunc(num(source.backoffUntil)),
    lastRunAt: Math.trunc(num(source.lastRunAt)),
    lastSummary: asObject(source.lastSummary),
    attempts: cleanAttempts(source.attempts, now),
  };
}

class BotHealthScheduler {
  constructor(options = {}) {
    const dir = typeof options.dir === 'string' && path.isAbsolute(options.dir) ? options.dir : '';
    this.file = dir ? path.join(dir, 'bot-health-scheduler.json') : '';
    this.profileKey = crypto.createHash('sha256').update(dir).digest('hex');
    this.now = typeof options.now === 'function' ? options.now : Date.now;
    this.listBots = typeof options.listBots === 'function' ? options.listBots : async () => [];
    this.checkBot = typeof options.checkBot === 'function' ? options.checkBot : async () => ({ ok: false });
    this.persist = typeof options.persist === 'function' ? options.persist : writeJson;
    this.ownerWrite = typeof options.persist === 'function' ? options.persist : undefined;
    this.endBatch = typeof options.endBatch === 'function' ? options.endBatch : () => {};
    this.setTimer = typeof options.setTimer === 'function' ? options.setTimer : setTimeout;
    this.clearTimer = typeof options.clearTimer === 'function' ? options.clearTimer : clearTimeout;
    this.config = { ...DEFAULT_CONFIG };
    this.state = cleanState({}, this.currentTime());
    this.state.requests = {};
    this.session = { status: 'disabled', generation: '', grantRevision: 0, profileKey: this.profileKey };
    this.warning = '';
    this.running = false;
    this.inFlight = 0;
    this.activeRequests = new Set();
    this.drainWaiters = [];
    this.timer = null;
    this.nextRunAt = 0;
    this.epoch = 0;
    this.fenced = true;
    this.manualEpoch = 0;
    this.persistFailed = false;
    this.integrityFault = null;
    this.ownerStore = null;
    this.requiresReconfirmation = false;
    this.writer = null;
    this.disposed = false;
    // Reuse the existing process/start/nonce lock. This lock owns only this
    // scheduler store, never a Bot, its business tasks, or an authorization.
    this.ready = (dir ? acquireNodeInstanceLock(path.join(dir, 'health-probe-writer')) : Promise.resolve(null))
      .then((writer) => { this.writer = writer || { release: async () => {} }; this.load(); return true; })
      .catch((error) => { this.integrityFault = error; this.fence();
        this.warning = '自动检测单写会话不可用：' + scrub(error?.message || '', '').slice(0, 120); return false; });
  }

  load() {
    let loaded = { value: { version: SCHEMA_VERSION, config: DEFAULT_CONFIG, state: { requests: {} } }, warning: '' };
    if (this.file) {
      const ownerStore = createProfileOwnerStore({ home: path.dirname(this.file), owner: 'health-scheduler', write: this.ownerWrite });
      loaded = { value: ownerStore.read(), warning: '' };
      // Legacy fixtures retain the existing stop/retry semantics. A required
      // /2 owner uses the sticky integrity protocol for every durable write.
      if (ownerStore.required) this.ownerStore = ownerStore;
    }
    this.warning = loaded.warning || '';
    try { this.config = normalizeConfig(loaded.value.config); }
    catch (_) { this.config = { ...DEFAULT_CONFIG }; this.warning = '自动检测设置无效。'; }
    this.state = cleanState(loaded.value.state, this.currentTime());
    this.state.requests = {};
    this.state.legacyHeld = Math.trunc(num(loaded.value.state?.legacyHeld));
    this.state.legacyDay = loaded.value.state?.legacyDay || this.state.dayKey;
    if (loaded.value.version < SCHEMA_VERSION) this.state.legacyHeld = this.state.spentToday;
    for (const [id, value] of Object.entries(asObject(loaded.value.state?.requests))) {
      if (!/^[a-f0-9]{32}$/.test(id) || !value || !['reserved', 'sent', 'unknown', 'released'].includes(value.status)) continue;
      this.state.requests[id] = { ...value, status: value.status === 'reserved' ? 'unknown' : value.status };
    }
    const prior = asObject(loaded.value.session);
    const recoverable = !loaded.warning && loaded.value.version === SCHEMA_VERSION &&
      prior.status === 'clean' && prior.profileKey === this.profileKey && Number.isSafeInteger(prior.grantRevision) && prior.grantRevision > 0;
    this.session = { status: 'disabled', generation: '', grantRevision: num(prior.grantRevision), profileKey: this.profileKey };
    if (this.config.enabled && !recoverable) {
      this.config.enabled = false;
      this.requiresReconfirmation = true;
      this.warning = this.warning || '上次自动检测未正常结束或授权不可核对，请重新确认开启。';
    }
    // A recovered clean grant is only eligible: start() must commit active.
    this.recount();
  }

  currentTime() {
    const value = Number(this.now());
    return Number.isFinite(value) && value > 0 ? Math.trunc(value) : Date.now();
  }

  pruneSettledRequests() {
    const requests = this.state.requests;
    if (!requests || typeof requests !== 'object') return;
    for (const [id, row] of Object.entries(requests)) {
      if (!row) continue;
      if ((row.status === 'sent' || row.status === 'released') &&
          typeof row.dayKey === 'string' && row.dayKey !== this.state.dayKey &&
          !this.activeRequests.has(id)) {
        delete requests[id];
      }
    }
  }

  rollDay(now) {
    const key = localDayKey(now);
    if (key === this.state.dayKey) return false;
    this.state.dayKey = key;
    this.recount();
    return true;
  }

  recount() {
    const records = Object.values(this.state.requests || {});
    // Unresolved requests retain a hold across midnight and restart. Neither
    // process death nor an absent response proves that no request was sent.
    this.state.spentToday = (this.state.legacyDay === this.state.dayKey ? num(this.state.legacyHeld) : 0) + records.filter((r) => r.status === 'reserved' || r.status === 'unknown' ||
      (r.status === 'sent' && r.dayKey === this.state.dayKey)).length;
    this.state.requestsToday = records.filter((r) => r.status === 'sent' && r.dayKey === this.state.dayKey).length;
    this.state.pending = records.filter((r) => r.status === 'reserved').length;
    this.state.unknown = (this.state.legacyDay === this.state.dayKey ? num(this.state.legacyHeld) : 0) + records.filter((r) => r.status === 'unknown').length;
  }

  clearTimerInternal() {
    if (this.timer !== null) { try { this.clearTimer(this.timer); } catch (_) {} }
    this.timer = null;
    this.nextRunAt = 0;
  }

  fence() { this.fenced = true; this.epoch += 1; this.clearTimerInternal(); }

  assertIntegrity() {
    if (this.integrityFault) return false;
    try { this.ownerStore?.assertCurrent(); return true; }
    catch (error) {
      this.integrityFault = error; this.persistFailed = true; this.fence();
      this.warning = '自动检测记录完整性不可核对，必须恢复原资料：' + scrub(error?.message || '', '').slice(0, 100);
      return false;
    }
  }

  save(session = this.session) {
    if (!this.assertIntegrity()) return false;
    if (!this.writer || this.disposed) { this.warning = this.warning || '自动检测单写会话尚未就绪。'; return false; }
    try {
      const payload = { version: SCHEMA_VERSION, config: this.config, state: this.state, session };
      if (this.ownerStore) this.ownerStore.write(payload);
      else if (this.file) this.persist(this.file, payload);
      this.persistFailed = false;
      if (this.warning.startsWith('自动检测状态无法保存：')) this.warning = '';
      return true;
    } catch (error) {
      if (this.ownerStore) this.integrityFault = error;
      this.warning = '自动检测状态无法保存：' + scrub(error?.message || '', '').slice(0, 120);
      this.persistFailed = true;
      this.fence();
      return false;
    }
  }

  publicState() {
    this.assertIntegrity();
    this.rollDay(this.currentTime());
    return { ok: true, enabled: this.config.enabled === true, running: this.running,
      config: { ...this.config }, spentToday: this.state.spentToday,
      requestsToday: this.state.requestsToday, reservedRequests: this.state.pending,
      unknownRequests: this.state.unknown, remainingToday: Math.max(0, this.config.dailyBudget - this.state.spentToday),
      budgetUnit: 'model_http_requests', dailyBudget: this.config.dailyBudget,
      admissionBlocked: !this.writer || this.persistFailed || this.disposed || Boolean(this.integrityFault),
      integrityBlocked: Boolean(this.integrityFault),
      persistFailed: this.persistFailed, requiresReconfirmation: this.requiresReconfirmation,
      sessionStatus: this.session.status, inFlight: this.inFlight, shutdownEpoch: this.epoch,
      lastRunAt: this.state.lastRunAt, lastSummary: this.state.lastSummary,
      backoffUntil: this.state.backoffUntil, nextRunAt: this.config.enabled ? this.nextRunAt : 0,
      warning: this.warning, at: this.currentTime() };
  }

  activate() {
    if (!this.assertIntegrity() || !this.writer || this.disposed || this.requiresReconfirmation) return false;
    this.fence();
    this.session = { ...this.session, status: 'active', generation: crypto.randomBytes(16).toString('hex') };
    if (!this.save()) return false;
    this.fenced = false;
    return true;
  }

  configure(patch) {
    if (!this.assertIntegrity()) return { ...this.publicState(), ok: false, reason: 'integrity_required' };
    const { reconfirm, ...raw } = asObject(patch);
    let next;
    try { next = normalizeConfig(raw, this.config, true); }
    catch (error) { return { ok: false, message: '自动检测设置无效：' + error.message }; }
    if (!this.writer || this.disposed) return { ...this.publicState(), ok: false, reason: 'writer_unavailable' };
    if (next.enabled && (this.requiresReconfirmation || this.persistFailed) && reconfirm !== true)
      return { ...this.publicState(), ok: false, reason: 'reconfirmation_required' };
    const wasEnabled = this.config.enabled;
    const intervalChanged = next.intervalMinutes !== this.config.intervalMinutes;
    // The previous persisted session is already active, even between batches.
    // Failed disable leaves active on disk, so stale enabled:true cannot resume.
    if (!next.enabled) this.fence();
    this.config = next;
    if (next.enabled && (!wasEnabled || this.fenced)) {
      this.requiresReconfirmation = false;
      this.session.grantRevision += 1;
      if (!this.activate()) return { ...this.publicState(), ok: false, reason: 'persist_failed' };
    } else {
      if (!next.enabled) this.session = { ...this.session, status: 'disabled' };
      if (!this.save()) return { ...this.publicState(), ok: false, reason: 'persist_failed' };
    }
    this.warning = '';
    if (next.enabled && (!wasEnabled || intervalChanged)) this.schedule();
    return this.publicState();
  }

  canAdmit(epoch = this.epoch) {
    return this.assertIntegrity() && Boolean(this.writer) && !this.disposed && !this.persistFailed && !this.requiresReconfirmation &&
      !this.fenced && this.config.enabled && this.session.status === 'active' && epoch === this.epoch;
  }

  // Each returned boundary is a scoped capability, held only by a trusted
  // adapter. Renderer/Agent input can never select an attempt or settle it.
  requestBoundary({ automatic = false, epoch = this.epoch, batchId = '' } = {}) {
    const manualEpoch = this.manualEpoch;
    const ids = new Set();
    const admit = () => automatic ? this.canAdmit(epoch) : this.assertIntegrity() && Boolean(this.writer) && !this.disposed &&
      !this.persistFailed && manualEpoch === this.manualEpoch;
    const denied = (code) => { throw Object.assign(new Error(code), { code }); };
    const own = (id) => { if (!ids.has(id)) return denied('HEALTH_ATTEMPT_INVALID'); return this.state.requests[id]; };
    const settle = (id, status, proof) => {
      const row = own(id);
      if (row.status === status) return true;
      if (row.status !== 'reserved') return denied('HEALTH_ATTEMPT_FINAL');
      if (status === 'released' && !['admission_fenced', 'aborted_before_send', 'transport_not_started', 'request_creation_failed'].includes(proof?.reason))
        return denied('HEALTH_UNSENT_PROOF_REQUIRED');
      row.status = status;
      if (status === 'released') { this.activeRequests.delete(id); this.notifyDrained(); }
      this.recount();
      if (!this.save()) return denied('HEALTH_PERSIST_FAILED');
      return true;
    };
    return Object.freeze({
      reserve: (meta = {}) => {
        this.rollDay(this.currentTime());
        if (!admit()) return denied('HEALTH_PROBE_FENCED');
        if (this.state.spentToday >= this.config.dailyBudget) return denied('HEALTH_BUDGET_EXHAUSTED');
        const id = crypto.randomBytes(16).toString('hex');
        this.state.requests[id] = { status: 'reserved', dayKey: this.state.dayKey, at: this.currentTime(),
          generation: this.session.generation, grantRevision: this.session.grantRevision,
          batchId: String(batchId).slice(0, 120), kind: ['hello', 'tools'].includes(meta.kind) ? meta.kind : 'probe' };
        ids.add(id);
        this.recount();
        if (!this.save()) {
          // This synchronous reserve never returned its capability/id, and
          // beforeSend could not run. That proves this new attempt never left
          // this scheduler even if the atomic write's outcome is uncertain.
          // Retain the record for the next successful store commit; never
          // apply this proof to a pre-existing reserved or unknown attempt.
          this.state.requests[id].status = 'released';
          this.state.requests[id].releaseReason = 'reserve_not_returned';
          this.recount();
          return denied('HEALTH_PERSIST_FAILED');
        }
        return id;
      },
      beforeSend: (id) => {
        if (own(id).status !== 'reserved') return denied('HEALTH_ATTEMPT_FINAL');
        if (this.activeRequests.has(id)) return denied('HEALTH_ATTEMPT_DISPATCHED');
        if (!admit()) { settle(id, 'released', { reason: 'admission_fenced' }); return denied('HEALTH_PROBE_FENCED'); }
        this.activeRequests.add(id);
        return true;
      },
      finish: (id) => {
        const row = own(id);
        try { if (row.status === 'reserved') settle(id, 'unknown'); }
        finally { this.activeRequests.delete(id); this.notifyDrained(); }
      },
      confirmSent: (id) => {
        const row = own(id);
        if (row.status === 'reserved' && !this.activeRequests.has(id)) return denied('HEALTH_ATTEMPT_NOT_DISPATCHED');
        return settle(id, 'sent');
      },
      markUnknown: (id) => settle(id, 'unknown'),
      releaseUnsent: (id, proof) => settle(id, 'released', proof),
      summary: () => {
        const records = [...ids].map((id) => this.state.requests[id]);
        return { httpRequests: records.filter((r) => r.status === 'sent').length,
          reservedRequests: records.filter((r) => r.status === 'reserved').length,
          unknownRequests: records.filter((r) => r.status === 'unknown').length };
      },
    });
  }

  manualAdmission({ batchId = '' } = {}) {
    return { requestBoundary: this.requestBoundary({ batchId }), batchId };
  }

  stopManual() { this.manualEpoch += 1; }

  notifyDrained() {
    if (this.running || this.inFlight || this.activeRequests.size) return;
    for (const resolve of this.drainWaiters.splice(0)) resolve();
  }

  whenDrained() {
    if (!this.running && !this.inFlight && !this.activeRequests.size) return Promise.resolve();
    return new Promise((resolve) => this.drainWaiters.push(resolve));
  }

  // stop fences immediately. A clean acknowledgement is possible only after
  // all active rounds drain; callers retry stop after awaiting their quit drain.
  stop() {
    this.fence();
    if (this.running || this.inFlight || this.activeRequests.size || this.state.pending)
      return { ...this.publicState(), ok: false, reason: 'not_drained' };
    // A past persistence error is not unfinished transport work. An explicit
    // stop may retry only this shutdown commit while admission stays fenced.
    // Publish clean in memory only after the candidate was saved successfully.
    const completed = { ...this.session, status: this.config.enabled ? 'clean' : 'disabled' };
    if (!this.save(completed)) return { ...this.publicState(), ok: false, reason: 'persist_failed' };
    this.session = completed;
    return this.publicState();
  }

  async dispose() {
    this.fence(); this.stopManual(); this.disposed = true;
    await this.ready;
    if (this.writer) { await this.writer.release(); this.writer = null; }
  }

  schedule(delayMs) {
    this.clearTimerInternal();
    if (!this.canAdmit()) return;
    const intervalMs = this.config.intervalMinutes * MINUTE_MS;
    const elapsed = Math.max(0, this.currentTime() - this.state.lastRunAt);
    const wait = Number.isFinite(delayMs) && delayMs >= 0 ? delayMs : !this.state.lastRunAt ? intervalMs :
      elapsed >= intervalMs ? STARTUP_GRACE_MS : intervalMs - elapsed;
    this.nextRunAt = this.currentTime() + wait;
    const epoch = this.epoch;
    this.timer = this.setTimer(() => {
      this.timer = null;
      if (!this.canAdmit(epoch)) return;
      this.tick('scheduled').catch(() => {}).then(() => {
        if (this.canAdmit(epoch) && this.timer === null) this.schedule();
      });
    }, wait);
    if (this.timer && typeof this.timer.unref === 'function') this.timer.unref();
  }

  start() {
    if (this.config.enabled && this.activate()) this.schedule();
    return this.publicState();
  }

  async runOne(item, epoch) {
    if (!this.canAdmit(epoch)) return { ...item, ok: false, skipped: true, skipReason: 'admission_denied' };
    this.state.attempts[item.botId] = this.currentTime();
    if (!this.save()) return { ...item, ok: false, skipped: true, skipReason: 'persist_failed' };
    const boundary = this.requestBoundary({ automatic: true, epoch, batchId: item.batchId });
    this.inFlight += 1;
    try {
      const result = await this.checkBot({ ...item, triggerReason: item.reason, requestBoundary: boundary });
      if (epoch === this.epoch && result?.ok === false && !result?.health?.skipped)
        this.state.attempts[item.botId] = this.currentTime() + backoffMs(1, this.config);
      return { botId: item.botId, source: item.source, ok: result?.ok === true,
        status: String(result?.health?.status || ''), ...boundary.summary() };
    } catch (error) {
      return { botId: item.botId, source: item.source, ok: false, thrown: true,
        message: scrub(error?.message || '', '').slice(0, 200), ...boundary.summary() };
    } finally { this.inFlight -= 1; this.notifyDrained(); }
  }

  async runPool(items, epoch) {
    const results = [];
    let cursor = 0;
    const worker = async () => {
      while (cursor < items.length) { const item = items[cursor++]; results.push(await this.runOne(item, epoch)); }
    };
    await Promise.all(Array.from({ length: Math.min(this.config.concurrency, items.length) }, worker));
    return results;
  }

  async tick(trigger = 'scheduled') {
    await this.ready;
    if (this.running) return { ok: false, skipped: 'running' };
    if (!this.canAdmit()) return { ok: false, skipped: this.config.enabled ? 'admission_blocked' : 'disabled' };
    const now = this.currentTime();
    this.rollDay(now);
    if (this.state.backoffUntil > now) return { ok: false, skipped: 'backoff', backoffUntil: this.state.backoffUntil };
    this.running = true;
    const epoch = this.epoch;
    const batchId = crypto.randomBytes(16).toString('hex');
    let checked = [], plan = { picked: [], skipped: [] };
    try {
      let rows = [];
      try { rows = await this.listBots(); } catch (_) {}
      plan = planCycle({ rows, now, config: this.config, spentToday: this.state.spentToday, attempts: this.state.attempts });
      checked = await this.runPool(plan.picked.map((item) => ({ ...item, batchId })), epoch);
      if (epoch !== this.epoch) return { ok: false, skipped: 'fenced', checked };
      const thrown = checked.filter((row) => row.thrown);
      this.state.failures = thrown.length ? Math.min(64, this.state.failures + 1) : 0;
      this.state.backoffUntil = thrown.length ? this.currentTime() + backoffMs(this.state.failures, this.config) : 0;
      this.state.lastRunAt = this.currentTime();
      this.state.lastSummary = { at: this.state.lastRunAt, trigger, checked, skipped: plan.skipped.length };
      this.state.attempts = cleanAttempts(this.state.attempts, this.currentTime());
      this.pruneSettledRequests();
      const saved = this.save();
      return { ok: saved && thrown.length === 0, at: this.state.lastRunAt, trigger, checked,
        skipped: plan.skipped, spentToday: this.state.spentToday, backoffUntil: this.state.backoffUntil };
    } finally { this.running = false; this.endBatch(batchId); this.notifyDrained(); }
  }
}

module.exports = {
  BotHealthScheduler,
  DEFAULT_CONFIG,
  LIMITS,
  normalizeConfig,
  planCycle,
  backoffMs,
  localDayKey,
};
