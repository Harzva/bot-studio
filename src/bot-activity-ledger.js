'use strict';

// Metadata only. This ledger deliberately never reads/restores legacy counters.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { writeJson, validBotId } = require('./persistence');
const { readAccounting, normalizeUsage } = require('./usage-accounting');
const { activityLockPaths, ensureActivityLockDirectory, assertNoLegacyLock, assertActivityWriterLease } = require('./bot-activity-lock');
const { isAlgorithmSwitchEnabled } = require('./algorithm-lab');
const DAY = 86400000;
const SOURCES = new Set(['chat', 'task', 'space', 'unified-workspace', 'meeting', 'external-service', 'game-model']);
const STATUSES = new Set(['done', 'failed', 'canceled', 'interrupted', 'unknown']);
const SELECTION = new Set(['unknown', 'autonomous', 'user', 'fixed']);
const COMPLETION = new Set(['confirmed', 'unmet', 'unknown', 'not-required']);
const clone = value => JSON.parse(JSON.stringify(value));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function mergeGaps(gaps) {
  const result = [];
  for (const gap of [...gaps].sort((a, b) => a.start - b.start)) {
    const prior = result[result.length - 1];
    if (prior && prior.reason === gap.reason && prior.end >= gap.start) prior.end = Math.max(prior.end, gap.end);
    else result.push({ ...gap });
  }
  return result;
}
function fail(reason) { throw Object.assign(new Error(reason), { reason }); }
function stamp(s) { return s && `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`; }
function stat(file) { try { return fs.lstatSync(file); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } }
function privateFile(file) {
  const s = stat(file);
  if (s && (!s.isFile() || s.isSymbolicLink() || s.nlink !== 1 || s.uid !== process.getuid() || (s.mode & 0o077))) fail('unsafe-file');
  return s;
}
function token(value) { return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,255}$/.test(value); }
function time(value) { return Number.isSafeInteger(value) && value >= 0 && value <= 8640000000000000; }
const BEGIN_KEYS = ['id', 'hostId', 'botId', 'source', 'kind', 'startedAt', 'taskId', 'delegatorBotId', 'spaceId', 'workspaceInstanceId', 'workspaceInstanceRevision', 'threadId', 'selection'];
const END_KEYS = ['status', 'endedAt', 'completionStatus', 'accounting'];
const RECORD_KEYS = [...BEGIN_KEYS, ...END_KEYS];
function fields(raw, allowed, parsed = false) {
  if (!raw || Object.getPrototypeOf(raw) !== Object.prototype) fail('invalid-fields');
  // JSON.parse produces data properties only. Avoid allocating descriptors
  // for every already-parsed record at the 20k-record read boundary.
  if (parsed) { if (Object.keys(raw).some(k => !allowed.includes(k))) fail('invalid-fields'); return; }
  const descriptors = Object.getOwnPropertyDescriptors(raw);
  if (Reflect.ownKeys(descriptors).some(k => typeof k !== 'string' || !allowed.includes(k) || !Object.hasOwn(descriptors[k], 'value'))) fail('invalid-fields');
}
function beginMeta(raw, persisted = false) {
  fields(raw, persisted ? RECORD_KEYS : BEGIN_KEYS, persisted);
  if (!raw || !token(raw.id) || !token(raw.hostId) || !validBotId(raw.botId) || !SOURCES.has(raw.source) || !['invocation', 'model-request'].includes(raw.kind) || !time(raw.startedAt)) fail('invalid-start');
  if (raw.source === 'game-model' && raw.kind !== 'model-request') fail('invalid-game-invocation');
  const r = Object.fromEntries(['id', 'hostId', 'botId', 'source', 'kind', 'startedAt'].map(k => [k, raw[k]]));
  for (const k of ['taskId', 'spaceId', 'threadId']) if (raw[k] != null) { if (!token(raw[k])) fail('invalid-start'); r[k] = raw[k]; }
  if (raw.delegatorBotId != null) { if (!validBotId(raw.delegatorBotId)) fail('invalid-start'); r.delegatorBotId = raw.delegatorBotId; }
  const attribution = ['spaceId', 'workspaceInstanceId', 'workspaceInstanceRevision'];
  if (raw.workspaceInstanceId != null || raw.workspaceInstanceRevision != null) {
    if (!attribution.every(k => raw[k] != null) || !token(raw.workspaceInstanceId) || !Number.isSafeInteger(raw.workspaceInstanceRevision) || raw.workspaceInstanceRevision < 1) fail('invalid-attribution');
    r.workspaceInstanceId = raw.workspaceInstanceId; r.workspaceInstanceRevision = raw.workspaceInstanceRevision;
  }
  r.selection = raw.selection ?? 'unknown';
  if (!SELECTION.has(r.selection)) fail('invalid-start');
  return r;
}
function terminalPatch(raw, persisted = false) {
  fields(raw, persisted ? RECORD_KEYS : END_KEYS, persisted);
  if (!raw || !STATUSES.has(raw.status) || !time(raw.endedAt)) fail('invalid-finish');
  const r = { status: raw.status, endedAt: raw.endedAt, completionStatus: raw.completionStatus ?? 'unknown' };
  if (!COMPLETION.has(r.completionStatus)) fail('invalid-finish');
  if (raw.accounting != null) r.accounting = readAccounting(raw.accounting) || normalizeUsage(raw.accounting);
  return r;
}
function validate(data) {
  fields(data, ['version', 'records', 'coverage'], true);
  if (!data || data.version !== 1 || !Array.isArray(data.records) || !data.coverage) fail('corrupt-ledger');
  const c = data.coverage;
  fields(c, ['since', 'retainedFrom', 'watermark', 'lastObservedAt', 'gaps', 'reasons', 'truncated'], true);
  if (!time(c.since) || !time(c.retainedFrom) || !time(c.watermark) || !time(c.lastObservedAt) || c.since > c.lastObservedAt || !Array.isArray(c.gaps) || c.gaps.length > 128 || !Array.isArray(c.reasons) || c.reasons.length > 128 || c.watermark > c.lastObservedAt + 1 || c.retainedFrom !== Math.max(c.since, c.watermark) || typeof c.truncated !== 'boolean') fail('corrupt-ledger');
  if (c.reasons.some(r => !token(r)) || c.gaps.some(g => !g || !time(g.start) || !time(g.end) || g.start > g.end || !token(g.reason))) fail('corrupt-ledger');
  for (const gap of c.gaps) fields(gap, ['start', 'end', 'reason'], true);
  const ids = new Set();
  const records = data.records.map(raw => {
    if (raw.status == null && END_KEYS.some(k => Object.hasOwn(raw, k))) fail('corrupt-ledger');
    const r = beginMeta(raw, true);
    if (ids.has(r.id) || r.startedAt > c.lastObservedAt) fail('corrupt-ledger'); ids.add(r.id);
    if (raw.status != null) {
      const terminal = terminalPatch(raw, true);
      if (terminal.endedAt < r.startedAt || terminal.endedAt > c.lastObservedAt || raw.accounting != null && !readAccounting(raw.accounting)) fail('corrupt-ledger');
      Object.assign(r, terminal);
    }
    return r;
  });
  return { version: 1, records, coverage: { since: c.since, retainedFrom: c.retainedFrom, watermark: c.watermark, lastObservedAt: c.lastObservedAt, gaps: c.gaps.map(g => ({ start: g.start, end: g.end, reason: g.reason })), reasons: [...c.reasons], truncated: c.truncated } };
}

class BotActivityLedger {
  constructor({ dir, now = Date.now, persist = writeJson, maxRecords = 20000, maxBytes = 16 * 1024 * 1024, retentionDays = 90, writerLease = null } = {}) {
    if (typeof dir !== 'string' || !dir.trim() || !path.isAbsolute(dir) || dir.includes('\0') || typeof now !== 'function' || typeof persist !== 'function') throw new TypeError('Invalid activity configuration');
    this.dir = path.resolve(dir); this.file = path.join(this.dir, 'bot-activity.json'); this.lock = activityLockPaths(this.dir).file; this.writerLease = writerLease; this.faultFile = this.file + '.fault';
    this.now = now; this.persist = persist; this.maxRecords = maxRecords; this.maxBytes = maxBytes; this.retentionDays = retentionDays;
    this.pending = []; this.lastClock = 0;
    if (!Number.isSafeInteger(maxRecords) || maxRecords < 1 || maxRecords > 20000 || !Number.isSafeInteger(maxBytes) || maxBytes < 256 || maxBytes > 16 * 1024 * 1024 || !Number.isFinite(retentionDays) || retentionDays <= 0 || retentionDays > 90) throw new TypeError('Invalid activity limits');
  }
  _directory(create) {
    let s = stat(this.dir);
    if (!s) {
      let ancestor = path.dirname(this.dir);
      while (!stat(ancestor)) ancestor = path.dirname(ancestor);
      if (!stat(ancestor).isDirectory() || fs.realpathSync(ancestor) !== ancestor) fail('unsafe-directory');
    }
    if (!s && create) { fs.mkdirSync(this.dir, { mode: 0o700 }); s = stat(this.dir); }
    if (!s) return null;
    if (!s.isDirectory() || s.isSymbolicLink() || s.uid !== process.getuid() || (s.mode & 0o077) || fs.realpathSync(this.dir) !== this.dir) fail('unsafe-directory');
    return s;
  }
  _read() {
    const s = privateFile(this.file);
    if (!s) { if (stat(this.file + '.bak')) fail('backup-only-ledger'); return null; }
    if (s.size > this.maxBytes) fail('corrupt-ledger');
    const fd = fs.openSync(this.file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      if (stamp(fs.fstatSync(fd)) !== stamp(s)) fail('file-changed');
      const text = fs.readFileSync(fd, 'utf8');
      if (stamp(fs.fstatSync(fd)) !== stamp(s) || stamp(privateFile(this.file)) !== stamp(s)) fail('file-changed');
      return validate(JSON.parse(text));
    } finally { fs.closeSync(fd); }
  }
  _readFault() {
    const s = privateFile(this.faultFile);
    if (!s) return null;
    if (s.size > 1024) fail('corrupt-fault-marker');
    const fd = fs.openSync(this.faultFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      if (stamp(fs.fstatSync(fd)) !== stamp(s)) fail('file-changed');
      const raw = JSON.parse(fs.readFileSync(fd, 'utf8'));
      fields(raw, ['start', 'reason'], true);
      if (!time(raw.start) || !token(raw.reason) || stamp(privateFile(this.faultFile)) !== stamp(s)) fail('corrupt-fault-marker');
      return { gap: { start: raw.start, end: raw.start, reason: raw.reason }, stamp: s };
    } finally { fs.closeSync(fd); }
  }
  _fault(reason, at) {
    const n = time(at) ? at : Date.now();
    this.pending.push({ start: n, end: n, reason: token(reason) ? reason : 'storage-failure' });
    // A separate exclusive marker survives process loss, including lock
    // contention. If storage itself refuses this write, memory still degrades.
    let faultFd;
    try {
      if (this._directory(false)) {
        faultFd = fs.openSync(this.faultFile, 'wx', 0o600);
        fs.writeFileSync(faultFd, JSON.stringify({ start: Math.max(0, n - 1), reason: this.pending[this.pending.length - 1].reason }));
        fs.fsyncSync(faultFd);
      }
    } catch (_) {} finally { if (faultFd !== undefined) try { fs.closeSync(faultFd); } catch (_) {} }
    if (this.pending.length > 128) this.pending = [{ start: Math.min(...this.pending.map(g => g.start)), end: Math.max(...this.pending.map(g => g.end)), reason: 'multiple-failures' }];
  }
  _trim(data, now) {
    const c = data.coverage;
    const cutoff = Math.max(c.watermark, Math.max(0, now - this.retentionDays * DAY));
    const drop = r => { c.watermark = Math.max(c.watermark, r.startedAt + 1); c.truncated = true; };
    data.records = data.records.filter(r => { if (r.status && r.startedAt < cutoff) { drop(r); return false; } return true; });
    // Even empty retention periods advance the replay fence.
    c.watermark = Math.max(c.watermark, cutoff);
    if (isAlgorithmSwitchEnabled('intervalScheduleSweep', this.algorithmLab) && data.records.length > this.maxRecords) {
      const excess = data.records.length - this.maxRecords;
      const terminalIndices = [];
      for (let i = 0; i < data.records.length; i++) {
        if (data.records[i].status) terminalIndices.push(i);
      }
      if (terminalIndices.length < excess) fail('active-capacity-exceeded');
      terminalIndices.sort((a, b) => data.records[a].startedAt - data.records[b].startedAt || a - b);
      const dropIndices = new Set(terminalIndices.slice(0, excess));
      data.records = data.records.filter((r, idx) => {
        if (dropIndices.has(idx)) { drop(r); return false; }
        return true;
      });
    }
    const size = () => Buffer.byteLength(JSON.stringify(data, null, 2) + '\n');
    while (data.records.length > this.maxRecords || size() > this.maxBytes) {
      let candidate = -1;
      for (let i = 0; i < data.records.length; i++) if (data.records[i].status && (candidate < 0 || data.records[i].startedAt < data.records[candidate].startedAt)) candidate = i;
      if (candidate < 0) fail('active-capacity-exceeded');
      drop(data.records.splice(candidate, 1)[0]);
    }
    c.retainedFrom = Math.max(c.since, c.watermark);
    // retiredFrom digits may grow, so verify the final encoding too.
    if (size() > this.maxBytes) fail('capacity-exceeded');
  }
  _mutate(operation) {
    let fd, lockStamp, currentNow;
    try {
      currentNow = this.now();
      if (!time(currentNow) || currentNow < this.lastClock) fail('backward-clock');
      this.lastClock = currentNow;
      const directory = this._directory(true);
      assertNoLegacyLock(this.dir);
      if (this.writerLease) assertActivityWriterLease(this.writerLease, this.dir);
      else {
        // Direct synchronous callers still compete with the production lease.
        // Their short-lived UUID lock has no death proof and is never recovered.
        ensureActivityLockDirectory(this.dir);
        fd = fs.openSync(this.lock, 'wx', 0o600); lockStamp = fs.fstatSync(fd);
        fs.writeFileSync(fd, crypto.randomUUID()); fs.fsyncSync(fd);
      }
      privateFile(this.file + '.bak');
      const fault = this._readFault();
      let data = this._read();
      if (data && currentNow < data.coverage.lastObservedAt) fail('backward-clock');
      data ||= { version: 1, records: [], coverage: { since: currentNow, retainedFrom: currentNow, watermark: 0, lastObservedAt: currentNow, gaps: [], reasons: [], truncated: false } };
      const before = JSON.stringify(data);
      const result = operation(data, currentNow);
      const pending = [...this.pending, ...(fault ? [fault.gap] : [])];
      if (pending.length) {
        data.coverage.gaps.push(...pending.map(g => ({ ...g, end: Math.max(g.end, currentNow) })));
        for (const g of pending) if (!data.coverage.reasons.includes(g.reason)) data.coverage.reasons.push(g.reason);
        data.coverage.gaps = mergeGaps(data.coverage.gaps);
        if (data.coverage.gaps.length > 128) data.coverage.gaps = [{ start: Math.min(...data.coverage.gaps.map(g => g.start)), end: Math.max(...data.coverage.gaps.map(g => g.end)), reason: 'multiple-failures' }];
      }
      // Replays are read-only, except when there is degraded coverage to persist.
      if (before === JSON.stringify(data) && stat(this.file)) return result;
      data.coverage.lastObservedAt = currentNow;
      this._trim(data, currentNow);
      const liveDir = this._directory(false);
      if (liveDir.dev !== directory.dev || liveDir.ino !== directory.ino) fail('directory-changed');
      this.persist(this.file, data);
      if (!same(this._read(), data)) fail('write-unverified');
      const dfd = fs.openSync(this.dir, fs.constants.O_RDONLY); try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); }
      if (fault) {
        const s = privateFile(this.faultFile);
        if (s && s.dev === fault.stamp.dev && s.ino === fault.stamp.ino) fs.unlinkSync(this.faultFile);
      }
      this.pending = [];
      return result;
    } catch (e) { this._fault(e.code === 'EEXIST' ? 'writer-lock-conflict' : e.reason || 'storage-failure', currentNow); return null; }
    finally {
      if (fd !== undefined) {
        try { const s = stat(this.lock); if (s && s.dev === lockStamp.dev && s.ino === lockStamp.ino) fs.unlinkSync(this.lock); } catch (_) {}
        try { fs.closeSync(fd); } catch (_) {}
      }
    }
  }
  begin(meta) {
    return this._mutate((data, now) => {
      const r = beginMeta(meta), prior = data.records.find(item => item.id === r.id);
      if (prior) { const identity = beginMeta(prior, true); if (!same(identity, r)) fail('identity-conflict'); return r.id; }
      if (r.startedAt > now) fail('future-clock');
      if (r.startedAt < Math.max(data.coverage.watermark, Math.max(0, now - this.retentionDays * DAY))) fail('before-watermark');
      data.records.push(r); return r.id;
    });
  }
  finish(id, patch) {
    return this._mutate((data, now) => {
      const r = data.records.find(item => item.id === id);
      if (!r) fail('orphan-finish');
      const p = terminalPatch(patch);
      if (p.endedAt > now) fail('future-clock');
      if (p.endedAt < r.startedAt) fail('backward-event-clock');
      if (r.status) {
        if (r.status !== p.status || r.endedAt !== p.endedAt || r.completionStatus !== p.completionStatus) fail('terminal-conflict');
        if (p.accounting && r.accounting && !same(p.accounting, r.accounting)) fail('accounting-conflict');
        if (p.accounting && !r.accounting) r.accounting = p.accounting;
      } else Object.assign(r, p);
      return true;
    }) === true;
  }
  snapshot() {
    try {
      if (!this._directory(false)) return { status: this.pending.length ? 'degraded' : 'not-started', records: [], coverage: { since: null, retainedFrom: null, watermark: null, gaps: clone(this.pending), reasons: this.pending.map(g => g.reason), truncated: false } };
      const fault = this._readFault();
      const pending = [...this.pending, ...(fault ? [{ ...fault.gap, end: Math.max(fault.gap.end, this.now()) }] : [])];
      const data = this._read();
      if (!data) return { status: pending.length ? 'degraded' : 'not-started', records: [], coverage: { since: null, retainedFrom: null, watermark: null, gaps: clone(pending), reasons: pending.map(g => g.reason), truncated: false } };
      data.coverage.gaps = mergeGaps([...data.coverage.gaps, ...pending]);
      data.coverage.reasons = [...new Set([...data.coverage.reasons, ...pending.map(g => g.reason)])];
      return { status: data.coverage.gaps.length || this.pending.length ? 'degraded' : 'ready', records: data.records, coverage: data.coverage };
    } catch (e) { return { status: 'unavailable', records: [], coverage: { since: null, retainedFrom: null, gaps: [], reasons: [e.reason || 'corrupt-ledger'], truncated: false } }; }
  }
}
module.exports = { BotActivityLedger };
