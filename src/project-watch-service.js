'use strict';
const { randomUUID, createHash } = require('node:crypto');
const { normalizeWatchAttention, watchNoticeUrgent } = require('./project-watch-attention');
const { analyzeTaskDependencyGraph, countRecentWindowBisect, isAlgorithmSwitchEnabled } = require('./algorithm-lab');
const DAY = 86400000;
const FINAL = new Set(['stopped', 'completed']);
const DEFAULT_LIMITS = Object.freeze({ assessments24h: 8, assessmentsTotal: 32, dispatches24h: 2, dispatchesTotal: 4 });
const clone = value => JSON.parse(JSON.stringify(value));
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 32);
function fail(code, message) { throw Object.assign(new Error(message), { code }); }
function text(value, name) { if (typeof value !== 'string' || !value.trim() || value.length > 8192) fail('WATCH_INVALID', `Invalid ${name}.`); return value; }
function count(value, name, min = 0) { if (!Number.isSafeInteger(value) || value < min) fail('WATCH_INVALID', `Invalid ${name}.`); return value; }
function allowed(result) { return result === true || result?.allowed === true; }
function quiet(watch, at) {
  const q = watch.quietHours;
  if (!q) return false;
  const hour = Number(new Intl.DateTimeFormat('en', { timeZone: q.timeZone, hour: 'numeric', hourCycle: 'h23' }).format(new Date(at)));
  return q.startHour < q.endHour ? hour >= q.startHour && hour < q.endHour : hour >= q.startHour || hour < q.endHour;
}
// This service owns only contracts, reservations and cursors. Tasks and runs
// always come from the host's authoritative project projection.
class ProjectWatchService {
  constructor({ repository, host, now = Date.now, onChanged = () => {}, spaceIds = () => ['personal'], algorithmLab = null }) {
    if (!repository || !host) fail('WATCH_INVALID', 'Repository and project host are required.');
    Object.assign(this, { repository, host, now, onChanged, spaceIds, algorithmLab });
    this.spaces = new Set(); this.running = new Map(); this.assessments = new Map(); this.started = new Set(); this.closed = false; this.failedClosed = false;
  }
  analyzeSteps(steps, tasks = []) {
    return analyzeTaskDependencyGraph(steps, tasks);
  }
  _list(spaceId, type = 'ProjectWatch') {
    const rows = (this.repository.listEntities || this.repository.list).call(this.repository, { spaceId, type });
    this.spaces.add(spaceId);
    return rows;
  }
  _get(spaceId, id) { return (this.repository.getEntity || this.repository.get).call(this.repository, { spaceId, ref: { type: 'ProjectWatch', id } }); }
  _save(watch) {
    const entity = clone(watch);
    for (const key of ['schemaVersion', 'spaceId', 'revision', 'createdAt', 'updatedAt', 'archivedAt', 'deletedAt']) delete entity[key];
    let result;
    try { result = this.repository.apply({ spaceId: watch.spaceId, operationId: 'watch_write_' + randomUUID(),
      actorRef: { sourceType: 'project_watch', hostId: watch.ownerHostId, nativeId: watch.id },
      commands: [{ kind: 'put', entity, expectedRevision: watch.revision || 0 }] });
    } catch (error) { this.failedClosed = true; for (const controller of this.assessments.values()) controller.abort(); throw error; }
    const saved = result.results[0].entity;
    try { this.onChanged({ spaceId: saved.spaceId, projectId: saved.projectId, watchId: saved.id, revision: saved.revision }); } catch (_) {}
    return saved;
  }
  state({ spaceId, projectId }) {
    const watches = this._list(spaceId).filter(w => w.projectId === projectId).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.revision - a.revision);
    return { watches, watch: watches.find(w => !FINAL.has(w.status)) || watches[0] || null };
  }
  async create(input) {
    if (this.closed || this.failedClosed) fail('WATCH_CLOSED', 'Project watch service is closed.');
    const at = this.now();
    for (const key of ['spaceId', 'projectId', 'supervisorBotId', 'objective', 'ownerHostId']) text(input[key], key);
    if (!['observe', 'advance'].includes(input.mode)) fail('WATCH_INVALID', 'Choose observe or advance.');
    if (input.autonomyLevel !== undefined && input.autonomyLevel !== null && input.autonomyLevel !== 'L1' || input.allowAutoAdvanceL2 === true || input.autoAdvanceL2 === true) {
      fail('WATCH_L2_FORBIDDEN', '当前版本所有监督动作保持 L1 人工确认，严禁开启 L2 自动推进。');
    }
    if (input.executionSlot !== undefined && input.executionSlot !== null && !['team_async', 'personal_l1'].includes(input.executionSlot)) {
      fail('WATCH_INVALID', 'Invalid executionSlot.');
    }
    if (input.controlEpoch !== undefined && input.controlEpoch !== null) count(input.controlEpoch, 'controlEpoch');
    const existing = this.state(input).watch;
    if (existing && !FINAL.has(existing.status)) fail('WATCH_EXISTS', 'This project already has a watch.');
    // Unresolved old actions survive tombstones and cannot be laundered by a new watch.
    if (this.state(input).watches.some(w => Object.values(w.actions).some(a => ['intent', 'unknown', 'admitted', 'cancel_unknown'].includes(a.status)))) fail('WATCH_UNRESOLVED', 'Reconcile previous watch work first.');
    let steps = clone(input.steps || []), ids = steps.map(s => text(s.taskId, 'taskId'));
    if (steps.length > 100 || new Set(ids).size !== ids.length) fail('WATCH_INVALID', 'Approved steps must be unique.');
    const allowReorder = input.allowTopologicalReorder === true ||
      (input.allowTopologicalReorder !== false && Boolean(this.algorithmLab && typeof this.algorithmLab.isEnabled === 'function' && this.algorithmLab.isEnabled('taskDependencyGraph')));
    if (allowReorder && steps.length > 0) {
      const analysis = analyzeTaskDependencyGraph(steps);
      if (!analysis.valid) {
        if (analysis.hasCycle) fail('WATCH_INVALID', `Cyclic step dependency detected: ${analysis.cyclePath.join(' -> ')}`);
        fail('WATCH_INVALID', 'Dependencies must reference valid approved steps.');
      }
      if (!analysis.preSorted || input.allowTopologicalReorder === true) {
        steps = clone(analysis.normalizedSteps);
        ids = steps.map(s => s.taskId);
      }
    }
    steps.forEach((s, i) => { if (!(s.dependsOn || []).every(id => ids.indexOf(id) >= 0 && ids.indexOf(id) < i)) fail('WATCH_INVALID', 'Dependencies must precede their step.'); });
    const expiresAt = count(input.expiresAt ?? at + 7 * DAY, 'expiresAt');
    if (expiresAt <= at) fail('WATCH_INVALID', 'Watch expiry must be in the future.');
    const limits = { ...DEFAULT_LIMITS, ...input.limits };
    for (const [key, n] of Object.entries(limits)) count(n, key);
    const rootLimits = input.rootBudget || {};
    if (input.mode === 'advance') { count(rootLimits.modelRequests, 'modelRequests'); count(rootLimits.toolCalls, 'toolCalls'); if (!steps.length) fail('WATCH_INVALID', 'Advance requires approved existing steps.'); }
    if (input.quietHours) {
      const q = input.quietHours;
      if (![q.startHour, q.endHour].every(n => Number.isInteger(n) && n >= 0 && n < 24)) fail('WATCH_INVALID', 'Invalid quiet hours.');
      new Intl.DateTimeFormat('en', { timeZone: q.timeZone }).format(new Date(at));
    }
    const w = { type: 'ProjectWatch', id: input.watchId || 'watch_' + randomUUID(), spaceId: input.spaceId,
      projectId: input.projectId, supervisorBotId: input.supervisorBotId, ownerHostId: input.ownerHostId, objective: input.objective,
      criteria: clone(input.criteria || []), mode: input.mode, steps, approvedPlanRevision: input.approvedPlanRevision ?? null,
      grantRef: input.grantRef ?? null, grantRevision: input.grantRevision ?? null, permissionRevision: input.permissionRevision ?? null,
      allowedBotIds: clone(input.allowedBotIds || []), bindingIdentity: clone(input.bindingIdentity || null),
      restartAllowed: input.restartAllowed === true, expiresAt, intervalMs: count(input.intervalMs ?? 1800000, 'intervalMs', 1),
      stalledAfterMs: count(input.stalledAfterMs ?? 7200000, 'stalledAfterMs', 1), drainGraceMs: Math.min(count(input.drainGraceMs ?? 900000, 'drainGraceMs'), 900000),
      limits, quietHours: input.quietHours || null, notificationsEnabled: input.notificationsEnabled !== false,
      ...(input.executionSlot ? { executionSlot: input.executionSlot } : {}),
      ...(input.autonomyLevel !== undefined || input.executionSlot === 'personal_l1' ? { autonomyLevel: 'L1' } : {}),
      ...(Number.isSafeInteger(input.controlEpoch) ? { controlEpoch: input.controlEpoch } : {}),
      ...(input.attention !== undefined ? { attention: normalizeWatchAttention(input.attention) } : {}),
      status: 'active', phase: 'observing', generation: 1, nextCheckAt: at, lastObservedAt: null, eligibleIdleMs: 0,
      lastObservationRevision: null, lastProgressKey: null, lastAssessmentKey: null, pendingReason: 'created',
      budget: { assessments: [], dispatches: [], modelRequests: 0, toolCalls: 0, rootLimits: { modelRequests: rootLimits.modelRequests ?? (input.mode === 'observe' ? limits.assessmentsTotal : 0), toolCalls: rootLimits.toolCalls ?? 0 }, reservations: {} },
      actions: {}, pendingNotice: null, lastNotifiedCondition: null, lastNoticeAt: null, decision: null };
    if (!allowed(await this.host.authorize(w, { action: 'create' }))) fail('WATCH_DENIED', 'Watch authorization is unavailable.');
    if (this.closed || this.failedClosed) fail('WATCH_CLOSED', 'Project watch service is closed.');
    // Recheck after async permission so two opening views cannot both create.
    if (this.state(input).watch && !FINAL.has(this.state(input).watch.status)) fail('WATCH_EXISTS', 'This project already has a watch.');
    const saved = this._save(w); this.started.add(saved.id); return saved;
  }
  async command(input) {
    if (input.action === 'create') return this.create(input);
    let w = input.watchId ? this._get(input.spaceId, input.watchId) : this.state(input).watch;
    if (!w || w.projectId !== input.projectId) fail('WATCH_NOT_FOUND', 'Project watch unavailable.');
    if (['pause', 'stop', 'revoke'].includes(input.action)) {
      w.status = input.action === 'pause' ? 'paused' : 'stopped'; w.generation++; w.pendingNotice = null; w.pendingReason = null;
      w.phase = w.status; w.lastObservedAt = null;
      try { w = this._save(w); } catch (error) { this.failedClosed = true; throw error; }
      this._abortAssessment(w.id);
      await this._cancelOwned(w); return this._get(w.spaceId, w.id);
    }
    if (input.expectedRevision != null && input.expectedRevision !== w.revision) fail('WATCH_STALE', 'Watch changed; reload before resuming.');
    if (!['resume', 'resolve'].includes(input.action) || FINAL.has(w.status) || w.expiresAt <= this.now()) fail('WATCH_INVALID', 'Watch cannot resume.');
    if (this.closed || this.failedClosed) fail('WATCH_CLOSED', 'Project watch service is closed.');
    if (!allowed(await this.host.authorize(w, { action: 'resume' }))) fail('WATCH_DENIED', 'Watch authorization is unavailable.');
    if (this.closed || this.failedClosed) fail('WATCH_CLOSED', 'Project watch service is closed.');
    const fresh = this._get(w.spaceId, w.id);
    if (fresh.generation !== w.generation || fresh.revision !== w.revision) fail('WATCH_STALE', 'Watch changed.');
    if (Object.values(fresh.actions).some(a => ['intent', 'unknown', 'cancel_unknown', 'admitted'].includes(a.status))) fail('WATCH_UNRESOLVED', 'Reconcile outstanding work before resuming.');
    fresh.generation++; fresh.status = 'active'; fresh.phase = 'observing'; fresh.lastObservedAt = null;
    fresh.lastAssessmentKey = null; fresh.pendingReason = 'resumed'; fresh.nextCheckAt = this.now();
    return this._save(fresh);
  }
  async _cancelOwned(w) {
    for (const action of Object.values(w.actions)) {
      if (!['admitted', 'intent', 'unknown', 'cancel_unknown'].includes(action.status)) continue;
      let receipt;
      try { receipt = await this.host.cancel(w, action); } catch (_) { receipt = { status: 'unknown' }; }
      const fresh = this._get(w.spaceId, w.id), current = fresh.actions[action.actionKey];
      if (!current) continue;
      current.status = ['canceled', 'completed'].includes(receipt?.status) ? receipt.status : 'cancel_unknown'; current.cancelReceipt = receipt || { status: 'unknown' };
      this._save(fresh);
    }
  }
  invalidate(event = {}) {
    if (!event.spaceId) return;
    for (const w of this._list(event.spaceId)) {
      if (event.projectId && event.projectId !== w.projectId || FINAL.has(w.status) || w.status === 'paused') continue;
      if (['host_resume', 'host_suspend'].includes(event.kind)) { w.lastObservedAt = null; w.pendingReason = 'host_resume'; w.nextCheckAt = this.now(); this._save(w); continue; }
      if (['revoked', 'permission_revoked', 'stopped'].includes(event.kind)) {
        w.generation++; w.status = 'stopped'; w.pendingNotice = null;
        try { this._save(w); } catch (error) { this.failedClosed = true; throw error; }
        this._abortAssessment(w.id);
        void this._cancelOwned(w).catch(() => {}); continue;
      }
      // Event payload is never evidence. Persist only one coalesced wakeup.
      if (!w.pendingReason) { w.pendingReason = 'event'; w.nextCheckAt = Math.min(w.nextCheckAt, this.now() + 5000); this._save(w); }
    }
  }
  async tick() {
    if (this.closed || this.failedClosed) return;
    const liveSpaces = new Set(this.spaceIds());
    const spaces = new Set([...this.spaces, ...liveSpaces]);
    const jobs = [];
    for (const spaceId of spaces) {
      let watches;
      try { watches = this._list(spaceId); }
      catch (error) {
        if (['SCOPE_DENIED', 'UW_SCOPE_REVOKED'].includes(error?.code)) {
          if (!liveSpaces.has(spaceId)) this.spaces.delete(spaceId);
          continue;
        }
        throw error;
      }
      for (const w of watches) {
        if (w.expiresAt <= this.now()) this._abortAssessment(w.id);
        if (FINAL.has(w.status) || w.status === 'paused') {
          if (w.status === 'completed' && (w.pendingNotice || this._recoverableNotice(w) && (w.noticeRecoveryAt == null || this.now() >= w.noticeRecoveryAt + w.intervalMs)) && !this.running.has(w.id)) {
            const notice = this._notice(w).finally(() => this.running.delete(w.id)); this.running.set(w.id, notice); jobs.push(notice);
          }
          if (Object.values(w.actions).some(a => ['intent', 'unknown', 'admitted', 'cancel_unknown'].includes(a.status)) && !this.running.has(w.id)) {
            const reconcile = this._cancelOwned(w).finally(() => this.running.delete(w.id)); this.running.set(w.id, reconcile); jobs.push(reconcile);
          }
          continue;
        }
        if (this.running.has(w.id)) { jobs.push(this.running.get(w.id)); continue; }
        const first = !this.started.has(w.id);
        const dueAt = w.status === 'expired' ? w.nextCheckAt : Math.min(w.nextCheckAt, w.expiresAt);
        const noticeDue = this._recoverableNotice(w) && (w.noticeRecoveryAt == null || this.now() >= w.noticeRecoveryAt + w.intervalMs) || w.pendingNotice && (watchNoticeUrgent(w, w.pendingNotice) || !quiet(w, this.now()) && (w.lastNoticeAt == null || this.now() - w.lastNoticeAt >= 3600000));
        if (!first && this.now() < dueAt && !noticeDue) continue;
        this.started.add(w.id);
        const p = this._check(w, first).catch(error => this._recordError(w, error)).finally(() => this.running.delete(w.id));
        this.running.set(w.id, p); jobs.push(p);
      }
    }
    await Promise.all(jobs);
  }
  async _recordError(w, error) {
    if (this.closed || this.failedClosed) return;
    const fresh = this._get(w.spaceId, w.id);
    if (fresh.generation !== w.generation || FINAL.has(fresh.status) || fresh.status === 'paused') return;
    if (fresh.expiresAt <= this.now()) return this._check(fresh, false);
    fresh.generation++; this._need(fresh, 'host_error:' + (error.code || 'WATCH_HOST_UNKNOWN'), error.message);
    fresh.decision.code = error.code || 'WATCH_HOST_UNKNOWN'; fresh.nextCheckAt = this.now() + fresh.intervalMs;
    const saved = this._save(fresh); await this._cancelOwned(saved);
    return this._notice(this._get(saved.spaceId, saved.id));
  }
  _current(w) { const fresh = this._get(w.spaceId, w.id); return fresh.generation === w.generation && fresh.status === 'active' && !this.closed && !this.failedClosed ? fresh : null; }
  _limit(w, kind, at) {
    const values = w.budget[kind], prefix = kind === 'assessments' ? 'assessments' : 'dispatches';
    const recentCount = isAlgorithmSwitchEnabled('slidingWindowRate', this.algorithmLab)
      ? countRecentWindowBisect(values, at - DAY)
      : values.filter(t => t > at - DAY).length;
    return values.length < w.limits[prefix + 'Total'] && recentCount < w.limits[prefix + '24h'];
  }
  _need(w, conditionId, message, category = 'approval', source = 'decision') {
    w.status = 'needs_user'; w.phase = 'needs_user'; w.decision = { action: 'needs_user', message, conditionId };
    const key = hash([conditionId, w.lastObservationRevision]);
    if (w.lastConditionId !== conditionId && key !== w.lastNotifiedCondition) w.pendingNotice = { conditionId, key, category, source, message, transitionRevision: w.lastObservationRevision, createdAt: this.now() };
    w.lastConditionId = conditionId;
    return w;
  }
  _recoverableNotice(w) {
    return w.noticeReceipt?.status === 'claimed' && w.noticeEvent?.generation === w.generation &&
      w.noticeReceipt.eventKey === w.noticeEvent.key && typeof this.host.recoverNotice === 'function';
  }
  async _recoverNotice(w) {
    const event = clone(w.noticeEvent);
    w.noticeRecoveryAt = this.now(); w = this._save(w);
    try {
      const receipt = await this.host.recoverNotice(w, event);
      const fresh = this._get(w.spaceId, w.id);
      if (fresh.generation === w.generation && this._recoverableNotice(fresh)) {
        fresh.noticeReceipt = receipt || { status: 'unknown' }; w = this._save(fresh);
      }
    } catch (_) { /* Only this explicitly idempotent native port may retry the same event. */ }
    return w;
  }
  async _notice(w, validCondition) {
    if (FINAL.has(w.status) && w.status !== 'completed' || w.status === 'paused') return w;
    if (this._recoverableNotice(w)) {
      if (w.noticeRecoveryAt != null && this.now() < w.noticeRecoveryAt + w.intervalMs) return w;
      w = await this._recoverNotice(w);
      if (this._recoverableNotice(w)) return w;
    }
    if (!w.pendingNotice || FINAL.has(w.status) && w.status !== 'completed') return w;
    if (validCondition === false) { w.pendingNotice = null; return this._save(w); }
    if (!watchNoticeUrgent(w, w.pendingNotice) && (quiet(w, this.now()) || (w.lastNoticeAt != null && this.now() - w.lastNoticeAt < 3600000))) return w;
    const event = clone(w.pendingNotice);
    // Claimed before invoking sender: crash/unknown never replays this event.
    w.pendingNotice = null; w.lastNotifiedCondition = event.key; w.lastNoticeAt = this.now(); w.noticeReceipt = { status: 'claimed', eventKey: event.key };
    w.noticeEvent = { ...event, enabled: w.notificationsEnabled, eventId: 'watch_notice_' + event.key, generation: w.generation };
    w.noticeRecoveryAt = null;
    w = this._save(w);
    try { const receipt = await this.host.notify(w, clone(w.noticeEvent));
      const fresh = this._get(w.spaceId, w.id); if (fresh.generation === w.generation) { fresh.noticeReceipt = receipt || { status: 'unknown' }; w = this._save(fresh); }
    } catch (_) { /* persisted claimed is deliberately not retried */ }
    return w;
  }
  _mergeActions(w, snapshot) {
    if (!snapshot || !Array.isArray(snapshot.tasks)) return;
    for (const recovered of snapshot.recoveredActions || []) {
      const a = w.actions[recovered.actionKey];
      if (!a || !['intent', 'unknown', 'admitted'].includes(a.status) || recovered.rootId !== a.rootId || recovered.requestId !== a.requestId ||
          recovered.generation != null && recovered.generation !== a.generation || a.generation !== w.generation ||
          !Number.isFinite(recovered.admittedAt) || recovered.admittedAt >= w.expiresAt) continue;
      a.status = 'admitted'; a.admittedAt = recovered.admittedAt;
      a.drainDeadline = Math.min(a.drainDeadline, recovered.rootDeadline ?? a.drainDeadline);
      if (recovered.receipt) a.receipt = clone(recovered.receipt);
    }
    const useIndexedMerge = isAlgorithmSwitchEnabled('slidingWindowRate', this.algorithmLab);
    const taskById = useIndexedMerge ? new Map() : null;
    if (taskById) {
      for (const t of snapshot.tasks) {
        if (t && t.id !== undefined && !taskById.has(t.id)) taskById.set(t.id, t);
      }
    }
    for (const a of Object.values(w.actions)) {
      const task = taskById ? taskById.get(a.taskId) : snapshot.tasks.find(t => t.id === a.taskId);
      // Completed/canceled/failed receipts never revive from mere admission data.
      if (['admitted', 'settled'].includes(a.status) && task) {
        if (task.outcomeUnknown === true || task.worktreeStatus === 'quarantined') {
          a.status = 'unknown';
          a.outcomeUnknownReason = task.outcomeUnknownReason || 'worktree_quarantined';
        } else if (['completed', 'failed', 'canceled'].includes(task.status)) a.status = task.status;
        else if (a.status === 'admitted' && task.executionSettled === true) {
          // Execution is complete; human acceptance remains the original task
          // owner's decision. Expiry/stop must preserve that reviewable result.
          a.status = 'settled'; a.settledAt = this.now();
          if (task.settlementRef) a.settlementRef = clone(task.settlementRef);
        }
      }
    }
  }
  async _check(original, first) {
    let w = this._get(original.spaceId, original.id), at = this.now();
    if (w.expiresAt <= at || w.status === 'expired') {
      this._abortAssessment(w.id);
      const originalRevision = JSON.stringify(w);
      // Expiry forbids model/dispatch, but authoritative receipt reconciliation
      // remains read-only and may prove a previously admitted frozen batch.
      try {
        const snapshot = await this.host.observe(w);
        const fresh = this._get(w.spaceId, w.id);
        if (fresh.generation !== w.generation || ['stopped', 'paused'].includes(fresh.status)) return;
        w = fresh; this._mergeActions(w, snapshot);
      } catch (_) { /* retain conservative reservations and attempt cancellation */ }
      const latest = this._get(w.spaceId, w.id);
      if (latest.generation !== w.generation || ['stopped', 'paused'].includes(latest.status)) return;
      // Keep the merged receipt fields, which have not been saved yet.
      w.status = 'expired'; w.phase = 'expired'; w.pendingReason = null; w.lastObservedAt = null;
      const drainTimes = Object.values(w.actions).filter(a => a.status === 'admitted' && a.drainDeadline > at).map(a => a.drainDeadline);
      w.nextCheckAt = Math.min(at + w.intervalMs, ...drainTimes);
      if (JSON.stringify(w) !== originalRevision) w = this._save(w);
      for (const a of Object.values(w.actions)) if (['intent', 'unknown', 'cancel_unknown'].includes(a.status) || a.status === 'admitted' && at >= a.drainDeadline) {
        let receipt; try { receipt = await this.host.cancel(w, a); } catch (_) { receipt = { status: 'unknown' }; }
        const fresh = this._get(w.spaceId, w.id);
        if (fresh.generation !== w.generation) return;
        fresh.actions[a.actionKey].status = ['canceled', 'completed'].includes(receipt?.status) ? receipt.status : 'cancel_unknown';
        fresh.actions[a.actionKey].cancelReceipt = receipt || { status: 'unknown' }; this._save(fresh);
      }
      return;
    }
    if (!allowed(await this.host.authorize(w, { action: 'observe' }))) {
      w = this._get(w.spaceId, w.id); if (w.generation !== original.generation) return;
      w.generation++; w.nextCheckAt = at + w.intervalMs; w = this._save(this._need(w, 'authorization', '工程授权或绑定已变化，请核查。')); await this._cancelOwned(w); return this._notice(this._get(w.spaceId, w.id));
    }
    const snapshot = await this.host.observe(w);
    const latest = this._get(w.spaceId, w.id);
    if (latest.generation !== w.generation || ['paused', 'stopped'].includes(latest.status)) return;
    w = latest;
    if (!snapshot || typeof snapshot.revisionKey !== 'string' || !Array.isArray(snapshot.tasks)) fail('WATCH_SNAPSHOT_UNKNOWN', 'Authoritative project observation unavailable.');
    this._mergeActions(w, snapshot);
    if (Object.values(w.actions).some(a => ['intent', 'unknown', 'cancel_unknown'].includes(a.status))) {
      w.nextCheckAt = at + w.intervalMs;
      return this._notice(this._save(this._need(w, 'unknown_execution', '上次执行的受理结果不明，请核查原任务。')));
    }
    const changed = w.lastObservationRevision !== snapshot.revisionKey;
    const progress = w.lastProgressKey !== (snapshot.progressKey ?? null);
    const elapsed = w.lastObservedAt == null || first ? 0 : at - w.lastObservedAt;
    const eligible = snapshot.occupancy === 'idle' && !snapshot.needsUser && !snapshot.blocked && !snapshot.tasks.some(t => ['awaiting_review', 'waiting_input', 'running'].includes(t.status) || t.status !== 'completed' && t.dependenciesSatisfied === false);
    // Large jumps/sleep never become observed idle; no catch-up loops.
    w.eligibleIdleMs = progress ? 0 : w.eligibleIdleMs + (eligible && elapsed >= 0 && elapsed <= w.intervalMs + Math.min(w.intervalMs / 10, 5000) ? elapsed : 0);
    w.lastProgressKey = snapshot.progressKey ?? null; if (progress) w.lastMeaningfulProgressAt = at;
    w.lastObservedAt = at; w.lastObservationRevision = snapshot.revisionKey; w.nextCheckAt = at + w.intervalMs; w.pendingReason = null;
    if (w.pendingNotice?.source === 'observation' && w.pendingNotice.conditionId !== snapshot.needsUser?.conditionId && w.pendingNotice.conditionId !== snapshot.blocked?.conditionId) { w.pendingNotice = null; w.lastConditionId = null; }
    const drift = [['planRevision', 'approvedPlanRevision'], ['grantRevision', 'grantRevision'], ['permissionRevision', 'permissionRevision']].some(([s, k]) => snapshot[s] !== undefined && w[k] !== null && snapshot[s] !== w[k]);
    if (drift) { w.generation++; w = this._save(this._need(w, 'contract_changed', '工程计划、权限或绑定版本已改变，请重新确认。')); await this._cancelOwned(w); return this._notice(this._get(w.spaceId, w.id)); }
    if (snapshot.completed === true) {
      w.status = 'completed'; w.phase = 'completed'; w.decision = null; w.lastConditionId = null; w.pendingNotice = { conditionId: 'completed', key: hash(['completed', snapshot.revisionKey]), category: 'completed', message: '工程已按原验收规则完成。', transitionRevision: snapshot.revisionKey, createdAt: at };
      return this._notice(this._save(w));
    }
    if (snapshot.needsUser || snapshot.blocked) { const c = snapshot.needsUser || snapshot.blocked; return this._notice(this._save(this._need(w, c.conditionId, c.message, snapshot.blocked ? 'blocked' : 'approval', 'observation'))); }
    if (snapshot.occupancy === 'unknown') return this._notice(this._save(this._need(w, 'occupancy_unknown', '存在未确认的执行占用，请核查。')));
    if (w.status === 'needs_user' && Array.isArray(snapshot.resolvedConditionIds) && snapshot.resolvedConditionIds.includes(w.decision?.conditionId)) {
      w.status = 'active'; w.phase = 'observing'; w.decision = null; w.lastConditionId = null; w.pendingNotice = null;
    }
    if (w.status === 'needs_user') return this._notice(this._save(w));
    if (first && !w.restartAllowed && w.mode === 'advance') { w = this._need(w, 'restart_confirmation', '宿主已恢复，请确认后继续推进。'); return this._notice(this._save(w)); }
    const taskMap = new Map(snapshot.tasks.map(t => [t.id, t]));
    const step = w.steps.find(s => taskMap.get(s.taskId)?.status !== 'completed' || taskMap.get(s.taskId)?.acceptanceSatisfied === false);
    const current = step && taskMap.get(step.taskId);
    const inFlight = Object.values(w.actions).some(a => a.status === 'admitted');
    const ready = current?.status === 'ready' && current.dependenciesSatisfied !== false && (step.dependsOn || []).every(id => taskMap.get(id)?.status === 'completed' && taskMap.get(id)?.acceptanceSatisfied !== false);
    const held = !eligible || inFlight || current && ['awaiting_review', 'waiting_input', 'running', 'failed', 'canceled'].includes(current.status);
    w.phase = snapshot.occupancy === 'active' || inFlight ? 'advancing' : snapshot.occupancy === 'queued' ? 'queued' : held ? 'waiting_dependency' : 'observing';
    w = this._save(w);
    if (!held && ready && w.mode === 'advance') return this._dispatch(w, step, snapshot);
    const stalled = w.eligibleIdleMs >= w.stalledAfterMs;
    const key = hash([stalled ? snapshot.progressKey : snapshot.revisionKey, w.generation, w.approvedPlanRevision, stalled ? 'stalled' : 'change']);
    if (!held && ((changed && snapshot.meaningfulChange === true) || stalled) && w.lastAssessmentKey !== key) {
      if (!this._limit(w, 'assessments', at)) return this._notice(this._save(this._need(w, 'budget_assessment', '监督判断预算已达上限。')));
      if (!allowed(await this.host.authorize(w, { action: 'assess' }))) return;
      const fresh = this._current(w); if (!fresh) return;
      if (fresh.budget.modelRequests >= fresh.budget.rootLimits.modelRequests) return this._notice(this._save(this._need(fresh, 'budget_model', '关注根模型调用预算已达上限。')));
      fresh.lastAssessmentKey = key; fresh.budget.assessments.push(at); fresh.budget.modelRequests++; w = this._save(fresh);
      const controller = new AbortController();
      this.assessments.set(w.id, controller);
      const expiryTimer = setTimeout(() => controller.abort(), Math.min(2147483647, Math.max(0, w.expiresAt - this.now())));
      expiryTimer.unref?.();
      let decision;
      try { decision = await this.host.assess(w, snapshot, { signal: controller.signal }); }
      finally { clearTimeout(expiryTimer); if (this.assessments.get(w.id) === controller) this.assessments.delete(w.id); }
      const after = this._current(w); if (!after || after.expiresAt <= this.now()) return;
      if (!decision || !['wait', 'propose', 'advance_approved_step', 'needs_user', 'propose_complete'].includes(decision.action)) fail('WATCH_DECISION_INVALID', 'Invalid bounded assessment.');
      after.decision = clone(decision);
      if (decision.action === 'needs_user' || decision.action === 'propose' || decision.action === 'propose_complete') return this._notice(this._save(this._need(after, stalled ? 'stalled' : 'assessment', decision.message || '需要你确认下一步。')));
      w = this._save(after);
      if (decision.action === 'advance_approved_step' && ready && decision.taskId === step.taskId && w.mode === 'advance') return this._dispatch(w, step, snapshot);
    }
    return this._notice(this._get(w.spaceId, w.id));
  }
  async _dispatch(w, step, snapshot) {
    if (w.autonomyLevel !== undefined && w.autonomyLevel !== null && w.autonomyLevel !== 'L1') {
      fail('WATCH_L2_FORBIDDEN', '当前仅支持 L1 人工确认，禁止 L2 自动推进。');
    }
    if (!this._limit(w, 'dispatches', this.now())) return this._notice(this._save(this._need(w, 'budget_dispatch', '自动推进预算已达上限。')));
    if (!allowed(await this.host.authorize(w, { action: 'dispatch' }))) return;
    let fresh = this._current(w); if (!fresh || fresh.expiresAt <= this.now()) return;
    // Re-read after every async boundary, including semantic assessment.
    const check = await this.host.observe(fresh);
    fresh = this._current(w); if (!fresh || fresh.expiresAt <= this.now()) return;
    if (check.revisionKey !== snapshot.revisionKey || check.occupancy !== 'idle') { fresh.pendingReason = 'changed_before_dispatch'; fresh.nextCheckAt = this.now(); this._save(fresh); return; }
    const actionKey = 'watch_action_' + hash([fresh.id, fresh.generation, fresh.approvedPlanRevision, step.taskId]);
    if (fresh.actions[actionKey]) return;
    const action = { actionKey, operationId: actionKey, requestId: actionKey, rootId: step.taskId, watchId: fresh.id, generation: fresh.generation,
      taskId: step.taskId, status: 'intent', expiresAt: fresh.expiresAt, drainDeadline: fresh.expiresAt + fresh.drainGraceMs, createdAt: this.now() };
    fresh.actions[actionKey] = action; fresh.budget.dispatches.push(this.now()); fresh.phase = 'advancing'; fresh = this._save(fresh);
    let receipt;
    try { receipt = await this.host.dispatch(fresh, step, action); } catch (error) { receipt = { status: 'unknown', message: error.message }; }
    const after = this._get(fresh.spaceId, fresh.id), recorded = after.actions[actionKey];
    // Late receipts are history only; never restore a stopped generation.
    recorded.receipt = receipt || { status: 'unknown' };
    if (after.generation !== fresh.generation || after.status !== 'active') { this._save(after); await this._cancelOwned(after); return; }
    const admitted = receipt?.status === 'admitted' && receipt.rootId === action.rootId && receipt.requestId === actionKey && Number.isFinite(receipt.admittedAt) && receipt.admittedAt < after.expiresAt;
    recorded.status = admitted ? 'admitted' : receipt?.status === 'rejected' ? 'rejected' : 'unknown';
    if (admitted) { recorded.admittedAt = receipt.admittedAt; recorded.drainDeadline = Math.min(receipt.rootDeadline ?? action.drainDeadline, action.drainDeadline); }
    else this._need(after, recorded.status === 'unknown' ? 'unknown_execution' : 'dispatch_rejected', '工程任务受理未确认，请核查原任务。');
    return this._notice(this._save(after));
  }
  _execution(input) {
    if (this.closed || this.failedClosed) fail('WATCH_FENCED', 'Watch execution is fenced.');
    const watches = this._list(input.spaceId);
    for (const w of watches) for (const a of Object.values(w.actions)) if (a.rootId === input.rootId && a.requestId === input.requestId) {
      const at = input.now ?? this.now();
      if (input.watchId && input.watchId !== w.id || input.generation != null && input.generation !== w.generation || a.generation !== w.generation) fail('WATCH_FENCED', 'Watch generation changed.');
      const active = w.status === 'active' && at < w.expiresAt && ['intent', 'admitted'].includes(a.status);
      const draining = ['active', 'expired'].includes(w.status) && a.status === 'admitted' && a.admittedAt < w.expiresAt && at >= w.expiresAt && at < a.drainDeadline;
      if (!active && !draining) fail('WATCH_FENCED', 'Watch is stopped, expired, or admission is unknown.');
      return { w, a };
    }
    fail('WATCH_FENCED', 'No admitted watch root matches this request.');
  }
  assertExecution(input) { const { w } = this._execution(input); return { watchId: w.id, generation: w.generation }; }
  reserveUsage(input) {
    const { w } = this._execution(input), key = text(input.usageId, 'usageId');
    if (!['model', 'tool'].includes(input.kind)) fail('WATCH_INVALID', 'Invalid usage kind.');
    const field = input.kind === 'model' ? 'modelRequests' : 'toolCalls';
    const id = hash([input.rootId, input.requestId, input.kind, key]);
    if (w.budget.reservations[id]) return w.budget.reservations[id];
    if (w.budget[field] >= w.budget.rootLimits[field]) fail('WATCH_BUDGET', 'Project watch root usage budget exhausted.');
    const receipt = { id, kind: input.kind, usageId: key, rootId: input.rootId, requestId: input.requestId, at: this.now() };
    w.budget[field]++; w.budget.reservations[id] = receipt; this._save(w); return receipt;
  }
  _abortAssessment(watchId) { this.assessments.get(watchId)?.abort(); }
  close() { this.closed = true; for (const controller of this.assessments.values()) controller.abort(); }
}
module.exports = { ProjectWatchService, DEFAULT_LIMITS };
