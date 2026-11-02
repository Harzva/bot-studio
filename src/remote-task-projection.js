'use strict';

const crypto = require('crypto');
const { validBotId } = require('./persistence');
const { normalizeDesktopArtifact } = require('./action-ledger');

const MAX_PROJECTED_TASKS = 500;
const STATUS_TEXT = Object.freeze({ queued: '排队中', running: '执行中', done: '完成', failed: '失败', canceled: '已取消', interrupted: '中断' });
const identity = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(value);
const plain = value => !!value && typeof value === 'object' && !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const epoch = value => Number.isSafeInteger(value) && value > 0;
const nonnegative = value => Number.isSafeInteger(value) && value >= 0;
const clip = (value, limit) => typeof value === 'string' ? value.slice(0, limit) : '';

function scope(status) {
  return plain(status) && status.connected === true && plain(status.host) && identity(status.host.id) && epoch(status.epoch)
    ? { hostId: status.host.id, epoch: status.epoch } : null;
}

function bindings(state, hostId, defaultHostId = '') {
  const counts = new Map(), result = new Map();
  for (const bot of Array.isArray(state?.bots) ? state.bots : []) {
    if (!plain(bot) || !validBotId(bot.id)) continue;
    counts.set(bot.id, (counts.get(bot.id) || 0) + 1);
    if (bot.executionLocation === 'node' && (bot.nodeHostId || defaultHostId) === hostId) result.set(bot.id, bot);
  }
  for (const [id, count] of counts) if (count !== 1) result.delete(id);
  return result;
}

function project(raw, hostId, bound) {
  if (!plain(raw) || raw.hostId !== hostId || !identity(raw.id) || !validBotId(raw.botId) || !bound.has(raw.botId) ||
      typeof raw.status !== 'string' || !Object.hasOwn(STATUS_TEXT, raw.status)) return null;
  if (raw.remoteTaskId !== undefined && !identity(raw.remoteTaskId)) return null;
  const mode = raw.mode === undefined ? 'browser' : raw.mode;
  if (!['browser', 'desktop'].includes(mode) || (raw.screenDriverId !== undefined && !identity(raw.screenDriverId)) ||
      (mode === 'desktop' ? raw.screenDriverId !== 'linux-desktop' : raw.screenDriverId === 'linux-desktop')) return null;
  const remoteTaskId = raw.remoteTaskId || raw.id;
  const task = { botId: raw.botId, remoteTaskId, hostId, remote: true, readOnly: true,
    status: raw.status, statusText: STATUS_TEXT[raw.status], transport: 'node', mode };
  if (raw.screenDriverId !== undefined) task.screenDriverId = raw.screenDriverId;
  for (const [key, limit] of Object.entries({ botName: 160, title: 240, instruction: 6000, agentName: 160,
    model: 160, harness: 80, error: 800, resultError: 800, preview: 400 })) {
    if (typeof raw[key] === 'string') task[key] = clip(raw[key], limit);
  }
  for (const key of ['createdAt', 'startedAt', 'endedAt', 'chars', 'ms']) if (nonnegative(raw[key])) task[key] = raw[key];
  if (raw.resultPending === true) task.resultPending = true;
  if (raw.paused === true) task.paused = true;
  if (['confirmed', 'unmet', 'unknown', 'not-required'].includes(raw.completionStatus)) task.completionStatus = raw.completionStatus;
  if (typeof raw.errorCode === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(raw.errorCode)) task.errorCode = raw.errorCode;
  if (mode === 'desktop' && Object.hasOwn(raw, 'desktopArtifact')) {
    let verified = false;
    try {
      task.desktopArtifact = normalizeDesktopArtifact(raw.desktopArtifact);
      const result = raw.desktopArtifactResult;
      if (plain(result) && Object.keys(result).length === 3 && Object.keys(result).every(key => ['name', 'sha256', 'bytes'].includes(key)) &&
          result.name === task.desktopArtifact.name && result.sha256 === task.desktopArtifact.sha256 &&
          nonnegative(result.bytes) && result.bytes <= 1048576 && raw.completionStatus === 'confirmed') {
        task.desktopArtifactResult = { name: result.name, sha256: result.sha256, bytes: result.bytes };
        verified = true;
      }
    } catch (_) { /* A malformed declaration cannot become completion evidence. */ }
    if (raw.status === 'done' && !verified) {
      // Display policy only: retain the Node's claim without changing its task,
      // the local TaskBoard or any persisted execution record.
      task.reportedStatus = raw.status;
      if (task.completionStatus) task.reportedCompletionStatus = task.completionStatus;
      task.status = 'failed'; task.statusText = STATUS_TEXT.failed;
      task.errorCode = 'DESKTOP_TASK_INCOMPLETE'; task.completionStatus = 'unknown';
      task.error = '节点报告已完成，但文件核验证据缺失或不一致，请核查。';
    }
  }
  // requestId is useful only for deduplicating a durable local proxy. It is
  // deliberately kept outside the renderer record, along with the stable key.
  return { task, requestId: identity(raw.requestId) ? raw.requestId : '', key: JSON.stringify([hostId, raw.botId, remoteTaskId]) };
}

function cloneLocal(task) {
  if (!plain(task)) return null;
  try { return structuredClone(task); } catch (_) { return null; }
}

// A connection-scoped read model only. It never loads, submits, finishes or
// persists tasks; TaskBoard and the Node continue to own execution and results.
class RemoteTaskProjection {
  constructor() { this.clear(); }
  clear(hostId) {
    if (hostId && this._snapshots) this._snapshots.delete(hostId);
    else this._snapshots = new Map();
  }
  get truncated() { return [...this._snapshots.values()].some(saved => saved.truncated === true); }

  _connections(status) {
    return Array.isArray(status?.nodes) ? status.nodes : [status];
  }

  replace(snapshot, connectionStatus, state) {
    const connections = this._connections(connectionStatus);
    const selected = connections.find(status => status?.host?.id === snapshot?.hostId) || (connections.length === 1 ? connections[0] : null);
    const current = scope(selected);
    if (current) this.clear(current.hostId);
    else if (snapshot?.hostId) this.clear(snapshot.hostId);
    else this.clear();
    if (!current || !plain(snapshot) || snapshot.hostId !== current.hostId || snapshot.epoch !== current.epoch ||
        !nonnegative(snapshot.cursor) || !Array.isArray(snapshot.tasks)) return false;
    const bound = bindings(state, current.hostId, connectionStatus?.defaultHostId);
    // Stable newest-first selection keeps a large legitimate fleet useful.
    // The display cap limits this projection, not the authoritative task list.
    const candidates = snapshot.tasks.map(raw => project(raw, current.hostId, bound)).filter(Boolean)
      .sort((a, b) => (b.task.createdAt || 0) - (a.task.createdAt || 0) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const unique = new Map();
    for (const item of candidates) if (!unique.has(item.key)) unique.set(item.key, item);
    this._snapshots.set(current.hostId, { ...current, cursor: snapshot.cursor, truncated: unique.size > MAX_PROJECTED_TASKS,
      tasks: [...unique.values()].slice(0, MAX_PROJECTED_TASKS) });
    return true;
  }

  list(localPublicTasks, connectionStatus, state, botId = '') {
    const locals = (Array.isArray(localPublicTasks) ? localPublicTasks : []).map(cloneLocal).filter(Boolean);
    const filteredLocals = botId ? locals.filter(task => task.botId === botId) : locals;
    const usedIds = new Set(locals.map(task => task.id)), remote = [];
    for (const status of this._connections(connectionStatus)) {
      const current = scope(status), saved = current && this._snapshots.get(current.hostId);
      if (!current || !saved || saved.epoch !== current.epoch) continue;
      const bound = bindings(state, current.hostId, connectionStatus?.defaultHostId);
      for (const entry of saved.tasks) {
        const task = entry.task;
        if (!bound.has(task.botId) || botId && task.botId !== botId) continue;
        const linked = locals.some(local => (local.remote === true || local.executorKind === 'remote') &&
          local.hostId === current.hostId && local.botId === task.botId &&
          (identity(local.remoteTaskId) && local.remoteTaskId === task.remoteTaskId || entry.requestId && local.id === entry.requestId));
        if (linked) continue;
        const base = 'remote_view_' + crypto.createHash('sha256').update(entry.key).digest('hex');
        let id = base, suffix = 0;
        while (usedIds.has(id)) id = base + '_' + ++suffix;
        usedIds.add(id);
        remote.push({ ...structuredClone(task), id });
      }
    }
    return [...filteredLocals, ...remote];
  }
}

module.exports = { RemoteTaskProjection, MAX_PROJECTED_TASKS };
