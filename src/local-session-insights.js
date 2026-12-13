'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { atomicWrite } = require('./unified-thread-store');
const { redactSecrets } = require('./secret-redactor');

const SCHEMA = 'botstudio.local-session-insights/1';
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_SESSIONS = 5000;
const MAX_EDGES = 20000;
const SOURCE_ID = /^codex-source-[a-f0-9]{32}$/;
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/;
const CLUSTER_ID = /^[A-Za-z0-9_.:-]{1,40}$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const CONTROL = /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/;
const READ_FLAGS = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;

function failure(code, message) { return Object.assign(new Error(message), { code }); }
const invalid = () => failure('LOCAL_SESSION_INSIGHTS_INVALID', '请选择有效的本机会话统计文件。');
const invalidState = () => failure('LOCAL_SESSION_INSIGHTS_INVALID_STATE', '当前资料库的会话统计文件无法核对。');
const connectionRequired = () => failure('LOCAL_SESSION_INSIGHTS_CONNECTION_REQUIRED', '请在此资料库连接对应的 Codex 来源，再导入本机会话统计。');

function exactKeys(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function matches(value, pattern) { return typeof value === 'string' && pattern.test(value); }
function count(value) { return value === null || Number.isSafeInteger(value) && value >= 0; }

function normalizeTimestamp(value) {
  if (!matches(value, TIMESTAMP)) throw invalid();
  const date = new Date(value);
  if (!Number.isFinite(date.valueOf())) throw invalid();
  const iso = date.toISOString();
  if (iso.substring(0, 19) !== value.substring(0, 19)) throw invalid();
  return iso;
}

function redactTitle(value) {
  const clean = redactSecrets(value, { includeXai: true, includeQueryParams: true }).text;
  if (clean.length <= 160) return clean;
  return clean.slice(0, 160).replace(/[\uD800-\uDBFF]$/, '');
}

function validateBundle(value) {
  if (!exactKeys(value, ['schema', 'sourceId', 'analyzedAt', 'sessions', 'edges']) ||
      value.schema !== SCHEMA || !matches(value.sourceId, SOURCE_ID) ||
      !Array.isArray(value.sessions) || value.sessions.length > MAX_SESSIONS ||
      !Array.isArray(value.edges) || value.edges.length > MAX_EDGES) throw invalid();

  const analyzedAt = normalizeTimestamp(value.analyzedAt);
  const sessionIds = new Set();
  const sessions = Array.from(value.sessions, row => {
    if (!exactKeys(row, ['nativeId', 'title', 'clusterId', 'userTurns', 'assistantTurns', 'informativeTurns'])) throw invalid();
    const { nativeId, title, clusterId, userTurns, assistantTurns, informativeTurns } = row;
    if (!matches(nativeId, SESSION_ID) || sessionIds.has(nativeId) ||
        typeof title !== 'string' || !title.isWellFormed() || title.length > 160 || CONTROL.test(title) ||
        clusterId !== null && !matches(clusterId, CLUSTER_ID) ||
        ![userTurns, assistantTurns, informativeTurns].every(count)) throw invalid();
    sessionIds.add(nativeId);
    const safeTitle = redactTitle(title);
    if (!safeTitle.isWellFormed() || CONTROL.test(safeTitle)) throw invalid();
    return { nativeId, title: safeTitle, clusterId, userTurns, assistantTurns, informativeTurns };
  });

  const edgeIds = new Set();
  const edges = Array.from(value.edges, edge => {
    if (!exactKeys(edge, ['from', 'to', 'weight'])) throw invalid();
    const { from, to, weight } = edge;
    if (!sessionIds.has(from) || !sessionIds.has(to) || from === to ||
        !Number.isFinite(weight) || weight < 0 || weight > 1) throw invalid();
    const id = [from, to].sort().join(' ');
    if (edgeIds.has(id)) throw invalid();
    edgeIds.add(id);
    return { from, to, weight };
  });

  return { schema: SCHEMA, sourceId: value.sourceId, analyzedAt, sessions, edges };
}

function statStamp(stat) {
  return [stat.dev, stat.ino, stat.mode, stat.nlink, stat.uid, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

function readJson(file, privateFile = false) {
  const before = fs.lstatSync(file, { bigint: true });
  if (!before.isFile() || before.size > BigInt(MAX_FILE_BYTES) || privateFile &&
      (before.nlink !== 1n || before.uid !== BigInt(process.getuid()) || (before.mode & 0o077n))) throw invalid();

  const fd = fs.openSync(file, READ_FLAGS);
  try {
    const stamp = statStamp(before);
    const openedStamp = () => statStamp(fs.fstatSync(fd, { bigint: true }));
    if (openedStamp() !== stamp) throw invalid();
    const buffer = Buffer.alloc(Number(before.size) + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const length = fs.readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (!length) break;
      offset += length;
    }
    if (offset !== Number(before.size) || openedStamp() !== stamp ||
        statStamp(fs.lstatSync(file, { bigint: true })) !== stamp) throw invalid();
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, offset)));
  } finally { fs.closeSync(fd); }
}

class LocalSessionInsights {
  constructor({ userData, agentConnections }) {
    if (!path.isAbsolute(userData || '') || path.resolve(userData) !== agentConnections?.dataDir) {
      throw new TypeError('Session insights require the Vault connection store for the same data directory');
    }
    this.file = path.join(userData, 'local-session-insights.json');
    this.agentConnections = agentConnections;
  }

  currentConnection() {
    const snapshot = this.agentConnections.snapshot();
    return snapshot.managed ? snapshot.connections.find(connection => connection.available) : null;
  }

  inspect(file) {
    if (!path.isAbsolute(file || '')) throw invalid();
    try { return validateBundle(readJson(file)); }
    catch { throw invalid(); }
  }

  install(bundle, expectedConnectionId) {
    const scope = this.agentConnections.scope();
    const connection = this.currentConnection();
    if (!scope || !connection || connection.id !== expectedConnectionId) throw connectionRequired();
    const { schema, ...insights } = validateBundle(bundle);
    if (connection.sourceId !== insights.sourceId || this.currentConnection()?.id !== connection.id) throw connectionRequired();

    const record = { grantId: connection.id, bundle: { schema, ...insights } };
    if (Buffer.byteLength(JSON.stringify(record)) > MAX_FILE_BYTES) throw invalid();
    this.agentConnections.verifyScope(scope);
    atomicWrite(this.file, record);
    return insights;
  }

  read() {
    const connection = this.currentConnection();
    if (!connection) return null;
    let record;
    try { record = readJson(this.file, true); }
    catch (error) {
      if (error.code === 'ENOENT') return null;
      throw invalidState();
    }
    if (!exactKeys(record, ['grantId', 'bundle'])) throw invalidState();
    if (record.grantId !== connection.id || record.bundle?.sourceId !== connection.sourceId) return null;

    let insights;
    try {
      const { sourceId, analyzedAt, sessions, edges } = validateBundle(record.bundle);
      insights = { sourceId, analyzedAt, sessions, edges };
    } catch { throw invalidState(); }
    return this.currentConnection()?.id === connection.id ? insights : null;
  }
}

module.exports = { LocalSessionInsights };
