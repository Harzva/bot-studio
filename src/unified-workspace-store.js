'use strict';

// Host-owned metadata only. Message bodies, native tasks, and files keep their
// existing authoritative writers. This module never dispatches external work.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { validateTaskReceiptAnchor, contextSnapshotItemDigest } = require('./task-receipt');

// M5 (OPENBOT-UPSTREAM-ADOPTION-PLAN)：冻结式迁移链（对齐上游 BASELINE_V8_SCHEMA_SQL 与逐版追加纪律）。
// 纪律：① 每版 schema 冻结为一条迁移，发布后只追加不修改；② 新库从 user_version=0 逐版升到最新；
// ③ 旧库按 user_version 续跑未应用迁移，每条迁移独立事务、原子生效；④ 读取器版本高于已知即拒绝。
const SCHEMA_MIGRATIONS = Object.freeze([
  Object.freeze({ version: 1, note: '冻结基线：统一工作区核心表（scopes/entities/history/sources/operations/legacy_*）',
    up: db => db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS scopes(space_id TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS entities(space_id TEXT NOT NULL, type TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(space_id,type,id));
      CREATE TABLE IF NOT EXISTS history(space_id TEXT NOT NULL, type TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(space_id,type,id,revision));
      CREATE TABLE IF NOT EXISTS sources(space_id TEXT NOT NULL, source_key TEXT NOT NULL, type TEXT NOT NULL, entity_id TEXT NOT NULL, source_revision INTEGER NOT NULL, content_digest TEXT NOT NULL, PRIMARY KEY(space_id,source_key), FOREIGN KEY(space_id,type,entity_id) REFERENCES entities(space_id,type,id));
      CREATE TABLE IF NOT EXISTS operations(space_id TEXT NOT NULL, operation_id TEXT NOT NULL, kind TEXT NOT NULL, request_digest TEXT NOT NULL, status TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(space_id,operation_id));
      CREATE TABLE IF NOT EXISTS legacy_versions(space_id TEXT NOT NULL, source_key TEXT NOT NULL, source_revision INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(space_id,source_key,source_revision));
      CREATE TABLE IF NOT EXISTS legacy_anchors(space_id TEXT NOT NULL, source_key TEXT NOT NULL, message_id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(space_id,source_key,message_id));
      CREATE INDEX IF NOT EXISTS entities_type ON entities(space_id,type,revision);
      PRAGMA user_version=1;
      COMMIT;`) }),
  Object.freeze({ version: 2, note: 'operations 状态索引：为启动恢复（M7）与未结算操作核查提供查询路径',
    up: db => db.exec(`BEGIN IMMEDIATE;
      CREATE INDEX IF NOT EXISTS operations_status ON operations(space_id, status);
      PRAGMA user_version=2;
      COMMIT;`) }),
]);
const SCHEMA_VERSION = SCHEMA_MIGRATIONS[SCHEMA_MIGRATIONS.length - 1].version;
const ENTITY_TYPES = Object.freeze(['Space', 'BotInstanceRef', 'Project', 'WorkTask', 'Thread', 'Run', 'NativeSessionLink', 'RootBinding', 'FileRef', 'Relation', 'ActivityEvent', 'ContextSnapshot', 'ProjectWatch', 'MemoryProposal', 'BotMessage', 'ProjectLivingBrief', 'WorktreeLease', 'HandoffTransaction']);
const TASK_STATUSES = Object.freeze(['draft', 'ready', 'running', 'waiting_input', 'awaiting_review', 'completed', 'failed', 'canceled']);
const PROJECT_LOGO_ICONS = new Set(['folder', 'terminal', 'document', 'board', 'organization']);
const PROJECT_LOGO_SEGMENTER = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const WORKTREE_LEASE_STATUSES = Object.freeze(['active', 'settled', 'quarantined', 'released']);
const WORKTREE_LEASE_TRANSITIONS = Object.freeze({
  active: new Set(['active', 'settled', 'quarantined', 'released']),
  settled: new Set(['settled', 'quarantined', 'released']),
  quarantined: new Set(['quarantined', 'released']),
  released: new Set(['released']),
});
const WORKTREE_LEASE_FIELDS = new Set([
  'type', 'id', 'accessSourceRef',
  'projectId', 'taskId', 'runId', 'threadId', 'rootId', 'botRef',
  'repoCommonDir', 'worktreePath', 'branch', 'baseCommit',
  'status', 'controlEpoch',
  'outcomeUnknownReason', 'quarantinedAt', 'settledAt', 'releasedAt',
  'resolutionReason', 'autonomyLevel', 'verificationSummary', 'reviewSummary',
]);
const HANDOFF_STATUSES = Object.freeze(['prepared', 'drafting', 'ready', 'committing', 'committed', 'canceled', 'failed_retryable']);
const HANDOFF_TRANSITIONS = Object.freeze({
  prepared: new Set(['prepared', 'drafting', 'ready', 'canceled', 'failed_retryable']),
  drafting: new Set(['drafting', 'ready', 'canceled', 'failed_retryable']),
  ready: new Set(['ready', 'committing', 'canceled', 'failed_retryable']),
  committing: new Set(['committing', 'committed', 'canceled', 'failed_retryable']),
  failed_retryable: new Set(['failed_retryable', 'drafting', 'ready', 'committing', 'canceled']),
  committed: new Set(['committed']),
  canceled: new Set(['canceled']),
});
const HANDOFF_TRANSACTION_FIELDS = new Set([
  'type', 'id', 'accessSourceRef',
  'sourceThreadId', 'targetThreadId', 'sourceControlEpoch', 'targetControlEpoch',
  'rootBindingId', 'transport', 'status',
  'draftSummary', 'fallbackExcerpt', 'draftSource',
  'coldStartConfirmed', 'errorCode', 'errorMessage',
  'targetExecutionChoice', 'nativeTarget', 'nativeBindingDigest', 'nativeSourceDigest', 'operationId',
  'preparedAt', 'readyAt', 'committedAt', 'canceledAt', 'cancelReason',
]);
const EXECUTION_SCOPE_FIELDS = new Set(['repoIdentity', 'worktreePath', 'baseCommit', 'branch', 'nativeSessionId']);
const SUPERVISION_ACTIONS = Object.freeze(['continue_local', 'commit_bot_branch', 'push', 'create_pr', 'comment_external', 'merge']);
const RELATION_TYPES = Object.freeze({
  bot_owns_project: ['BotInstanceRef', 'Project'], bot_participates_project: ['BotInstanceRef', 'Project'],
  bot_links_project_root: ['BotInstanceRef', 'RootBinding'],
  project_binds_root: ['Project', 'RootBinding'], task_in_project: ['WorkTask', 'Project'],
  task_uses_thread: ['WorkTask', 'Thread'], task_delegates_task: ['WorkTask', 'WorkTask'],
  bot_owns_root: ['BotInstanceRef', 'RootBinding'], run_in_root: ['Run', 'RootBinding'],
  bot_participates_thread: ['BotInstanceRef', 'Thread'],
  run_reads_file: ['Run', 'FileRef'], run_modifies_file: ['Run', 'FileRef'], file_produced_by_task: ['FileRef', 'WorkTask'],
});
const IMMUTABLE = new Set(['ActivityEvent', 'ContextSnapshot']);
const RESERVED = new Set(['schemaVersion', 'spaceId', 'revision', 'createdAt', 'updatedAt', 'archivedAt', 'deletedAt']);
function fail(code, message) { throw Object.assign(new Error(message), { code }); }
function string(value, name, max = 1024) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) fail('INVALID_ARGUMENT', `Invalid ${name}.`);
  return value;
}
function object(value, name) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype) fail('INVALID_ARGUMENT', `Invalid ${name}.`);
  return value;
}
function normalizeProjectLogo(logo) {
  object(logo, 'project logo');
  if (Object.keys(logo).some(key => !['kind', 'value', 'color'].includes(key))) fail('INVALID_ARGUMENT', 'Invalid project logo fields.');
  const value = string(logo.value, 'project logo value', 64).trim();
  const { kind, color } = logo;
  if (kind === 'builtin') {
    if (!PROJECT_LOGO_ICONS.has(value)) fail('INVALID_ARGUMENT', 'Invalid project logo icon.');
  } else if (kind === 'monogram') {
    if (/[\p{Cc}\p{Cs}\p{Bidi_Control}]/u.test(value) || !/[\p{L}\p{N}\p{P}\p{S}]/u.test(value) ||
        [...PROJECT_LOGO_SEGMENTER.segment(value)].length > 3) {
      fail('INVALID_ARGUMENT', 'Project monogram must contain one to three visible characters.');
    }
  } else fail('INVALID_ARGUMENT', 'Invalid project logo kind.');
  if (color != null && (typeof color !== 'string' || !/^#[0-9a-f]{6}$/i.test(color))) {
    fail('INVALID_ARGUMENT', 'Invalid project logo color.');
  }
  return { kind, value, ...(color == null ? {} : { color: color.toLowerCase() }) };
}
function canonical(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  object(value, 'JSON value');
  return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
}
function clone(value) { return JSON.parse(canonical(value)); }
function digest(value) { return createHash('sha256').update(canonical(value)).digest('hex'); }
function revision(value, name = 'revision') {
  if (!Number.isSafeInteger(value) || value < 0) fail('INVALID_ARGUMENT', `Invalid ${name}.`);
  return value;
}
function isoTimestamp(value, name) {
  string(value, name, 64);
  if (!Number.isFinite(Date.parse(value))) fail('INVALID_ARGUMENT', `Invalid ${name}.`);
  return value;
}
function absPath(value, name) {
  string(value, name, 4096);
  if (!path.posix.isAbsolute(value) && !path.win32.isAbsolute(value)) fail('INVALID_ARGUMENT', `${name} must be absolute.`);
  if (value.split(/[\\/]/).includes('..')) fail('INVALID_ARGUMENT', `${name} cannot contain parent traversal.`);
  return value;
}
function gitBranch(value, name) {
  string(value, name, 512);
  if (/[\x00-\x1f\x7f\s]/.test(value) || value.startsWith('-') || value.includes('..')) {
    fail('INVALID_ARGUMENT', `Invalid ${name}.`);
  }
  return value;
}
function gitCommit(value, name) {
  string(value, name, 128);
  if (!/^[A-Za-z0-9._-]{4,128}$/.test(value) || value.includes('..')) {
    fail('INVALID_ARGUMENT', `Invalid ${name}.`);
  }
  return value;
}
function boundedOptionalText(value, name, max = 65536) {
  if (value === undefined || value === null) return value;
  if (typeof value !== 'string' || value.length > max || value.includes('\0')) fail('INVALID_ARGUMENT', `Invalid ${name}.`);
  return value;
}
function normalizeRef(value) {
  object(value, 'entity reference');
  if (!ENTITY_TYPES.includes(value.type)) fail('INVALID_ARGUMENT', 'Unknown entity type.');
  return { type: value.type, id: string(value.id, 'entity id') };
}
function normalizeSourceRef(value) {
  object(value, 'source reference');
  const result = { sourceType: string(value.sourceType, 'source type'), nativeId: string(value.nativeId, 'native id', 8192) };
  if (value.storeId != null) result.storeId = string(value.storeId, 'store id', 8192);
  if (value.hostId != null) result.hostId = string(value.hostId, 'host id');
  if (!result.storeId && !result.hostId) fail('INVALID_ARGUMENT', 'A source reference needs storeId or hostId.');
  if (Object.keys(value).some(key => !['sourceType', 'nativeId', 'storeId', 'hostId'].includes(key))) fail('INVALID_ARGUMENT', 'Unexpected source reference field.');
  return result;
}
function actor(value) {
  object(value, 'actor reference');
  return value.sourceType ? normalizeSourceRef(value) : normalizeRef(value);
}
function privateFile(file) {
  if (!fs.existsSync(file)) return;
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || (process.getuid && stat.uid !== process.getuid()) || (stat.mode & 0o077)) fail('UNSAFE_FILE', 'Workspace database must be an owned regular file.');
}

function openUnifiedWorkspaceStore({ file, authorize, now = () => new Date().toISOString() } = {}) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) fail('INVALID_ARGUMENT', 'An explicit absolute database file is required.');
  if (typeof authorize !== 'function' || typeof now !== 'function') fail('INVALID_ARGUMENT', 'A synchronous host authorization callback is required.');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  for (const suffix of ['', '-wal', '-shm']) privateFile(file + suffix);
  if (!fs.existsSync(file)) fs.closeSync(fs.openSync(file, 'wx', 0o600));
  const db = new DatabaseSync(file);
  let closed = false;
  try {
    const version = db.prepare('PRAGMA user_version').get().user_version;
    if (version > SCHEMA_VERSION) fail('UNSUPPORTED_SCHEMA', 'This workspace schema requires a newer reader.');
    db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
    for (const migration of SCHEMA_MIGRATIONS) if (migration.version > version) migration.up(db);
    fs.chmodSync(file, 0o600);
  } catch (error) { db.close(); throw error; }
  function ready() { if (closed) fail('CLOSED', 'Workspace store is closed.'); }
  function allowed(spaceId, action, extra = {}) {
    if (authorize({ spaceId, action, ...extra }) !== true) return false;
    if (extra.sourceRef && action === 'read') {
      const source = db.prepare('SELECT type,entity_id FROM sources WHERE space_id=? AND source_key=?').get(spaceId, canonical(extra.sourceRef));
      if (source) {
        const target = raw(spaceId, { type: source.type, id: source.entity_id });
        if (!target || target.deletedAt || authorize({ spaceId, action, ref: { type: source.type, id: source.entity_id } }) !== true) return false;
      }
    }
    return true;
  }
  function scope(spaceId, action = 'read') {
    ready(); string(spaceId, 'spaceId');
    if (!allowed(spaceId, action)) fail('SCOPE_DENIED', 'Workspace scope is unavailable.');
  }
  function permit(spaceId, action, extra) {
    if (!allowed(spaceId, action, extra)) fail('SCOPE_DENIED', 'Workspace object is unavailable.');
  }
  function raw(spaceId, ref) {
    ref = normalizeRef(ref);
    const row = db.prepare('SELECT body FROM entities WHERE space_id=? AND type=? AND id=?').get(spaceId, ref.type, ref.id);
    return row ? JSON.parse(row.body) : null;
  }
  function existing(spaceId, ref, action = 'read') {
    ref = normalizeRef(ref); permit(spaceId, action, { ref });
    const entity = raw(spaceId, ref);
    if (!entity) fail('NOT_FOUND', 'Workspace object is unavailable.');
    return entity;
  }
  function transaction(callback) {
    ready(); db.exec('BEGIN IMMEDIATE');
    try { const result = callback(); db.exec('COMMIT'); return result; }
    catch (error) { try { db.exec('ROLLBACK'); } catch (_) {} throw error; }
  }
  function currentRevision(spaceId) { return db.prepare('SELECT revision FROM scopes WHERE space_id=?').get(spaceId)?.revision || 0; }
  function bump(spaceId) {
    db.prepare('INSERT OR IGNORE INTO scopes(space_id,revision) VALUES(?,0)').run(spaceId);
    db.prepare('UPDATE scopes SET revision=revision+1 WHERE space_id=?').run(spaceId);
    return currentRevision(spaceId);
  }
  function timestamp() {
    const value = now();
    if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) fail('INVALID_ARGUMENT', 'Clock must return an ISO timestamp.');
    return new Date(value).toISOString();
  }
  function save(entity) {
    const body = canonical(entity);
    if (Buffer.byteLength(body) > 1024 * 1024) fail('LIMIT_EXCEEDED', 'Workspace record exceeds one MiB.');
    db.prepare('INSERT INTO entities(space_id,type,id,revision,body) VALUES(?,?,?,?,?) ON CONFLICT(space_id,type,id) DO UPDATE SET revision=excluded.revision,body=excluded.body').run(entity.spaceId, entity.type, entity.id, entity.revision, body);
    db.prepare('INSERT INTO history VALUES(?,?,?,?,?)').run(entity.spaceId, entity.type, entity.id, entity.revision, body);
    return clone(entity);
  }
  function reference(spaceId, value, type) {
    const ref = normalizeRef(value);
    if (type && ref.type !== type) fail('INVALID_ARGUMENT', `Expected a ${type} reference.`);
    const target = existing(spaceId, ref);
    if (target.deletedAt) fail('TOMBSTONED', 'Referenced object was deleted.');
    return ref;
  }
  function validate(spaceId, entity, previous) {
    if (entity.accessSourceRef) { entity.accessSourceRef = normalizeSourceRef(entity.accessSourceRef); permit(spaceId, 'read', { sourceRef: entity.accessSourceRef }); }
    const required = (...keys) => keys.forEach(key => string(entity[key], key, 8192));
    const optionalRef = (key, type) => { if (entity[key] != null) entity[key] = reference(spaceId, entity[key], type); };
    if (['WorkTask', 'Thread'].includes(entity.type)) {
      if (entity.creator != null) {
        const creator = object(entity.creator, 'creator');
        if (!['human', 'bot', 'unknown'].includes(creator.kind) ||
            Object.keys(creator).some(key => !['kind', 'id', 'name', 'avatar', 'color', 'actorRef', 'evidence'].includes(key))) fail('INVALID_ARGUMENT', 'Invalid creator identity.');
        if (creator.id != null) string(creator.id, 'creator id', 200);
        for (const [key, max] of [['name', 120], ['avatar', 300], ['color', 80]]) {
          if (typeof creator[key] !== 'string' || creator[key].length > max || creator[key].includes('\0')) fail('INVALID_ARGUMENT', `Invalid creator ${key}.`);
        }
        if (creator.actorRef != null) creator.actorRef = actor(creator.actorRef);
        if (creator.kind === 'bot') {
          if (creator.actorRef?.type !== 'BotInstanceRef' || creator.id !== creator.actorRef.id) fail('INVALID_ARGUMENT', 'Bot creator needs its own identity.');
          reference(spaceId, creator.actorRef, 'BotInstanceRef');
        }
        object(creator.evidence, 'creator evidence'); string(creator.evidence.kind, 'creator evidence kind', 120);
      }
      if (previous?.creator != null && canonical(previous.creator) !== canonical(entity.creator ?? null)) fail('IMMUTABLE', 'The recorded creator is immutable.');
    }
    switch (entity.type) {
      case 'Space': required('name'); break;
      case 'BotInstanceRef':
        required('botId');
        if (!entity.instanceId && !entity.personalIdentityRef) fail('INVALID_ARGUMENT', 'BOT identity needs instanceId or personalIdentityRef.');
        if (entity.instanceId) string(entity.instanceId, 'instanceId');
        if (entity.personalIdentityRef) entity.personalIdentityRef = normalizeSourceRef(entity.personalIdentityRef);
        break;
      case 'ProjectWatch':
        required('projectId', 'supervisorBotId', 'objective', 'ownerHostId');
        if (!previous) reference(spaceId, { type: 'Project', id: entity.projectId });
        if (!['observe', 'advance'].includes(entity.mode) || !['active', 'needs_user', 'paused', 'expired', 'completed', 'stopped'].includes(entity.status)) fail('INVALID_ARGUMENT', 'Invalid project watch lifecycle.');
        revision(entity.generation, 'watch generation');
        if (!Array.isArray(entity.steps) || entity.steps.length > 100) fail('INVALID_ARGUMENT', 'Invalid approved steps.');
        for (const step of entity.steps) {
          object(step, 'approved step'); string(step.taskId, 'approved task id');
          // Tombstoning/moving a task must not prevent the owner from saving a
          // stop fence or preserving the original authorization audit.
          if (previous?.steps?.some(old => old.taskId === step.taskId)) continue;
          const ref = reference(spaceId, { type: 'WorkTask', id: step.taskId });
          if (existing(spaceId, ref).primaryProjectId !== entity.projectId) fail('INVALID_ARGUMENT', 'Approved task must belong to the watched project.');
        }
        if (!Number.isSafeInteger(entity.expiresAt) || !Number.isSafeInteger(entity.intervalMs) || entity.intervalMs < 1) fail('INVALID_ARGUMENT', 'Invalid watch schedule.');
        object(entity.budget, 'watch budget'); object(entity.actions, 'watch actions');
        if (previous && (entity.projectId !== previous.projectId || entity.generation < previous.generation)) fail('IMMUTABLE', 'Watch scope and generation cannot regress.');
        break;
      case 'Project':
        required('name');
        optionalRef('defaultBotRef', 'BotInstanceRef');
        if (entity.logo != null) entity.logo = normalizeProjectLogo(entity.logo);
        break;
      case 'WorkTask':
        required('goal');
        if (!TASK_STATUSES.includes(entity.status)) fail('INVALID_ARGUMENT', 'Invalid WorkTask status.');
        if (entity.parentTaskId !== undefined) fail('INVALID_ARGUMENT', 'Legacy parentTaskId is not a business parent; keep it in the source store.');
        if (entity.primaryProjectId) reference(spaceId, { type: 'Project', id: entity.primaryProjectId });
        if (entity.parentWorkTaskId) reference(spaceId, { type: 'WorkTask', id: entity.parentWorkTaskId });
        optionalRef('ownerBotRef', 'BotInstanceRef'); break;
      case 'Thread':
        required('kind', 'title'); optionalRef('botRef', 'BotInstanceRef'); entity.messageSourceRef = normalizeSourceRef(entity.messageSourceRef);
        permit(spaceId, 'read', { sourceRef: entity.messageSourceRef });
        if (entity.primaryProjectId) reference(spaceId, { type: 'Project', id: entity.primaryProjectId });
        if (entity.rootId) reference(spaceId, { type: 'RootBinding', id: entity.rootId });
        if (entity.delegationChain !== undefined && entity.delegationChain !== null) {
          if (!Array.isArray(entity.delegationChain) || entity.delegationChain.length > 32) fail('INVALID_ARGUMENT', 'Invalid Thread delegationChain.');
          for (const node of entity.delegationChain) {
            object(node, 'delegation node');
            if (Object.keys(node).some(k => !['kind', 'id', 'adapterId', 'rootId', 'cwd', 'nativeThreadId', 'botId', 'readOnlyApiSession'].includes(k)) ||
                !['bot', 'session', 'subagent', 'thread', 'codex-thread', 'local-agent'].includes(node.kind)) {
              fail('INVALID_ARGUMENT', 'Invalid Thread delegation node.');
            }
            string(node.id, 'delegation node id', 512);
            for (const [optKey, max] of [['adapterId', 120], ['rootId', 240], ['cwd', 4096], ['nativeThreadId', 240], ['botId', 240]]) {
              if (node[optKey] !== undefined && node[optKey] !== null) string(node[optKey], `delegation node ${optKey}`, max);
            }
            if (node.readOnlyApiSession !== undefined && typeof node.readOnlyApiSession !== 'boolean') {
              fail('INVALID_ARGUMENT', 'Invalid Thread delegation node.');
            }
          }
        }
        if (previous?.delegationChain != null && canonical(entity.delegationChain ?? null) !== canonical(previous.delegationChain)) {
          fail('IMMUTABLE', 'Thread delegationChain is immutable.');
        }
        if (entity.parentThreadRef !== undefined && entity.parentThreadRef !== null) {
          object(entity.parentThreadRef, 'parentThreadRef');
          if (Object.keys(entity.parentThreadRef).some(k => !['kind', 'id', 'spaceId', 'nativeThreadId', 'sourceId', 'runId'].includes(k)) ||
              !['thread', 'codex-thread', 'bot', 'cli-subagent', 'session'].includes(entity.parentThreadRef.kind)) {
            fail('INVALID_ARGUMENT', 'Invalid Thread parentThreadRef.');
          }
          string(entity.parentThreadRef.id, 'parentThreadRef.id', 512);
          for (const optKey of ['spaceId', 'nativeThreadId', 'sourceId', 'runId']) {
            if (entity.parentThreadRef[optKey] !== undefined && entity.parentThreadRef[optKey] !== null) {
              string(entity.parentThreadRef[optKey], `parentThreadRef.${optKey}`, 512);
            }
          }
        }
        if (previous?.parentThreadRef != null && canonical(entity.parentThreadRef ?? null) !== canonical(previous.parentThreadRef)) {
          fail('IMMUTABLE', 'Thread parentThreadRef is immutable.');
        }
        if (entity.openbotMcpEnabled !== undefined && typeof entity.openbotMcpEnabled !== 'boolean') {
          fail('INVALID_ARGUMENT', 'Thread openbotMcpEnabled must be a boolean.');
        }
        if (previous?.executionBinding) for (const key of ['primaryProjectId', 'rootId', 'executionBinding']) {
          if (canonical(entity[key] ?? null) !== canonical(previous[key] ?? null)) fail('IMMUTABLE', `Thread ${key} is immutable.`);
        }
        if (entity.logicalHandoff != null) {
          const link = object(entity.logicalHandoff,'Thread.logicalHandoff');
          if (!entity.continuedFromThreadId || !link.botRef || link.botRef.type !== 'BotInstanceRef') fail('INVALID_ARGUMENT','Invalid logical handoff identity.');
          string(link.threadId,'logicalHandoff.threadId',512);
          reference(spaceId,{type:'Thread',id:link.threadId});
          reference(spaceId,link.botRef);
          const source = reference(spaceId,{type:'Thread',id:entity.continuedFromThreadId});
          const record = existing(spaceId,source);
          const expected = record.logicalHandoff || {threadId:record.id,botRef:record.participatingBotRef || record.botRef};
          if (canonical(expected) !== canonical(link)) fail('IMMUTABLE','Logical handoff identity cannot change across segments.');
        }
        if (previous?.logicalHandoff && canonical(previous.logicalHandoff) !== canonical(entity.logicalHandoff ?? null)) {
          fail('IMMUTABLE','Logical handoff identity cannot change.');
        }
        if (entity.nativeHandoffLinkId != null) {
          string(entity.nativeHandoffLinkId, 'Thread.nativeHandoffLinkId', 512);
          if (!entity.continuedFromThreadId) fail('INVALID_ARGUMENT', 'Native handoff requires a source Thread.');
        }
        if (previous?.nativeHandoffLinkId && entity.nativeHandoffLinkId !== previous.nativeHandoffLinkId) fail('IMMUTABLE', 'Native handoff link cannot change.');
        if (previous?.nativeContinuation && canonical(entity.nativeContinuation ?? null) !== canonical(previous.nativeContinuation)) fail('IMMUTABLE', 'The native continuation source is immutable.');
        if (entity.controlEpoch !== undefined && entity.controlEpoch !== null) revision(entity.controlEpoch, 'controlEpoch');
        if (previous?.controlEpoch != null) {
          if (entity.controlEpoch == null) fail('IMMUTABLE', 'Thread controlEpoch cannot be cleared.');
          if (entity.controlEpoch < previous.controlEpoch) fail('STALE_REVISION', 'Thread controlEpoch cannot regress.');
        }
        if (entity.compactionCount !== undefined && entity.compactionCount !== null) revision(entity.compactionCount, 'compactionCount');
        if (previous?.compactionCount != null) {
          if (entity.compactionCount == null) fail('IMMUTABLE', 'Thread compactionCount cannot be cleared.');
          if (entity.compactionCount < previous.compactionCount) fail('STALE_REVISION', 'Thread compactionCount cannot regress.');
        }
        if (entity.handoffTargetThreadId !== undefined && entity.handoffTargetThreadId !== null) {
          string(entity.handoffTargetThreadId, 'handoffTargetThreadId', 512);
          if (entity.handoffTargetThreadId === entity.id) fail('INVALID_ARGUMENT', 'Thread handoffTargetThreadId cannot reference itself.');
          reference(spaceId, { type: 'Thread', id: entity.handoffTargetThreadId });
        }
        if (previous?.handoffTargetThreadId != null && entity.handoffTargetThreadId !== previous.handoffTargetThreadId) {
          fail('IMMUTABLE', 'Thread handoffTargetThreadId is immutable.');
        }
        if (entity.continuedFromThreadId) reference(spaceId, { type: 'Thread', id: entity.continuedFromThreadId }); break;
      case 'Run':
        required('threadId', 'adapterId', 'hostId', 'status');
        reference(spaceId, { type: 'Thread', id: entity.threadId }); optionalRef('taskRef', 'WorkTask'); optionalRef('projectRef', 'Project'); optionalRef('executorBotRef', 'BotInstanceRef');
        if (previous) for (const key of ['threadId', 'adapterId', 'hostId', 'taskRef', 'projectRef', 'executorBotRef', 'requestedModel', 'resolvedModel']) {
          if (canonical(entity[key] ?? null) !== canonical(previous[key] ?? null)) fail('IMMUTABLE', `Run ${key} is immutable.`);
        }
        if (previous?.nativeSessionLinkId != null && entity.nativeSessionLinkId !== previous.nativeSessionLinkId) fail('IMMUTABLE', 'A Run native session link can be resolved once, then remains fixed.');
        if (entity.nativeSessionLinkId != null) {
          const linkRef = reference(spaceId, { type: 'NativeSessionLink', id: entity.nativeSessionLinkId });
          const link = raw(spaceId, linkRef);
          if (link.threadId !== entity.threadId || link.adapterId !== entity.adapterId || link.hostId !== entity.hostId) fail('INVALID_ARGUMENT', 'Run native session link must match the original execution identity.');
          if (entity.nativeSessionId != null && entity.nativeSessionId !== link.nativeSessionId) fail('INVALID_ARGUMENT', 'Run native session id must match its immutable link.');
        }
        if (previous?.nativeSessionId != null && entity.nativeSessionId !== previous.nativeSessionId) fail('IMMUTABLE', 'A resolved Run native session id cannot change.');
        if (entity.worktreeLeaseId !== undefined && entity.worktreeLeaseId !== null) {
          string(entity.worktreeLeaseId, 'worktreeLeaseId', 512);
          reference(spaceId, { type: 'WorktreeLease', id: entity.worktreeLeaseId });
        }
        if (previous && canonical(entity.worktreeLeaseId ?? null) !== canonical(previous.worktreeLeaseId ?? null)) {
          fail('IMMUTABLE', 'Run worktreeLeaseId is immutable.');
        }
        if (entity.executionScope !== undefined && entity.executionScope !== null) {
          const scopeObj = object(entity.executionScope, 'executionScope');
          if (Object.keys(scopeObj).some(k => !EXECUTION_SCOPE_FIELDS.has(k))) fail('INVALID_ARGUMENT', 'Unexpected Run executionScope field.');
          string(scopeObj.repoIdentity, 'executionScope.repoIdentity', 512);
          absPath(scopeObj.worktreePath, 'executionScope.worktreePath');
          gitCommit(scopeObj.baseCommit, 'executionScope.baseCommit');
          gitBranch(scopeObj.branch, 'executionScope.branch');
          if (scopeObj.nativeSessionId !== undefined && scopeObj.nativeSessionId !== null) {
            string(scopeObj.nativeSessionId, 'executionScope.nativeSessionId', 512);
          }
        }
        if (previous) {
          if ((entity.executionScope == null) !== (previous.executionScope == null)) fail('IMMUTABLE', 'Run executionScope presence is immutable.');
          if (previous.executionScope != null) {
            for (const key of ['repoIdentity', 'worktreePath', 'baseCommit', 'branch']) {
              if (canonical(entity.executionScope[key] ?? null) !== canonical(previous.executionScope[key] ?? null)) {
                fail('IMMUTABLE', `Run executionScope.${key} is immutable.`);
              }
            }
            if (previous.executionScope.nativeSessionId != null && entity.executionScope.nativeSessionId !== previous.executionScope.nativeSessionId) {
              fail('IMMUTABLE', 'Run executionScope.nativeSessionId cannot change once resolved.');
            }
          }
        }
        if (entity.executionScope?.nativeSessionId != null && entity.nativeSessionId != null &&
            entity.executionScope.nativeSessionId !== entity.nativeSessionId) {
          fail('INVALID_ARGUMENT', 'Run executionScope.nativeSessionId must match Run.nativeSessionId.');
        }
        if (entity.controlEpoch !== undefined && entity.controlEpoch !== null) revision(entity.controlEpoch, 'controlEpoch');
        if (previous && canonical(entity.controlEpoch ?? null) !== canonical(previous.controlEpoch ?? null)) {
          fail('IMMUTABLE', 'Run controlEpoch is immutable.');
        }
        break;
      case 'NativeSessionLink':
        required('threadId', 'adapterId', 'hostId'); reference(spaceId, { type: 'Thread', id: entity.threadId });
        if (previous) for (const key of ['threadId', 'adapterId', 'hostId', 'nativeSessionId']) {
          if (canonical(entity[key] ?? null) !== canonical(previous[key] ?? null)) fail('IMMUTABLE', `Native session ${key} is immutable.`);
        }
        if (entity.canResume === true && (!entity.nativeSessionId || !entity.evidence)) fail('INVALID_ARGUMENT', 'Resume requires a session id and capability evidence.'); break;
      case 'RootBinding':
        required('hostId', 'canonicalPath');
        if (!path.posix.isAbsolute(entity.canonicalPath) && !path.win32.isAbsolute(entity.canonicalPath)) fail('INVALID_ARGUMENT', 'Root path must be absolute.');
        entity.authorizationRef = normalizeSourceRef(entity.authorizationRef); revision(entity.locatorRevision, 'locatorRevision');
        if (previous && previous.hostId !== entity.hostId) fail('IMMUTABLE', 'Moving to another host requires a new Root identity.');
        if (previous && previous.canonicalPath !== entity.canonicalPath && entity.locatorRevision <= previous.locatorRevision) fail('STALE_REVISION', 'Root movement requires a newer locator revision.'); break;
      case 'FileRef':
        required('rootId', 'relativePath'); reference(spaceId, { type: 'RootBinding', id: entity.rootId });
        if (path.isAbsolute(entity.relativePath) || path.win32.isAbsolute(entity.relativePath) || entity.relativePath.split(/[\\/]/).includes('..')) fail('INVALID_ARGUMENT', 'File path must remain within its root.');
        if (previous && previous.rootId !== entity.rootId) fail('IMMUTABLE', 'Cross-root moves require a new FileRef.');
        if (previous && previous.relativePath !== entity.relativePath && !entity.locatorEvidence) fail('INVALID_ARGUMENT', 'Renaming a file requires reliable locator evidence.'); break;
      case 'ProjectLivingBrief':
        required('projectId', 'contentDigest');
        if (!previous) reference(spaceId, { type: 'Project', id: entity.projectId });
        if (previous && entity.projectId !== previous.projectId) fail('IMMUTABLE', 'Brief projectId is immutable.');
        if (typeof entity.content !== 'string' || !entity.content.trim() || entity.content.includes('\0')) fail('UW_INVALID_INPUT', 'Project living brief content is required.');
        if (Buffer.byteLength(entity.content, 'utf8') > 4096) fail('UW_BRIEF_TOO_LARGE', '工程活大脑不能超过 4096 字节（4 KB）');
        if (typeof entity.editedByUser !== 'boolean') fail('INVALID_ARGUMENT', 'Invalid brief editedByUser.');
        if (!Array.isArray(entity.sessionBacklinks) || entity.sessionBacklinks.length > 100) fail('INVALID_ARGUMENT', 'Invalid brief sessionBacklinks.');
        if (!Array.isArray(entity.sourceEngines) || entity.sourceEngines.length > 32) fail('INVALID_ARGUMENT', 'Invalid brief sourceEngines.');
        break;
      case 'WorktreeLease':
        if (Object.keys(entity).some(key => !RESERVED.has(key) && !WORKTREE_LEASE_FIELDS.has(key))) {
          fail('INVALID_ARGUMENT', 'Unexpected WorktreeLease field.');
        }
        absPath(entity.repoCommonDir, 'repoCommonDir');
        absPath(entity.worktreePath, 'worktreePath');
        if (entity.worktreePath === entity.repoCommonDir) fail('INVALID_ARGUMENT', 'worktreePath cannot equal repoCommonDir.');
        gitBranch(entity.branch, 'branch');
        gitCommit(entity.baseCommit, 'baseCommit');
        if (!WORKTREE_LEASE_STATUSES.includes(entity.status)) fail('INVALID_ARGUMENT', 'Invalid WorktreeLease status.');
        revision(entity.controlEpoch, 'controlEpoch');
        for (const optId of ['projectId', 'taskId', 'runId', 'threadId', 'rootId']) {
          if (entity[optId] !== undefined && entity[optId] !== null) string(entity[optId], optId, 512);
        }
        optionalRef('botRef', 'BotInstanceRef');
        if (entity.autonomyLevel !== undefined && entity.autonomyLevel !== null && entity.autonomyLevel !== 'L1') {
          fail('INVALID_ARGUMENT', 'Only L1 autonomyLevel is permitted.');
        }
        boundedOptionalText(entity.outcomeUnknownReason, 'outcomeUnknownReason', 2000);
        boundedOptionalText(entity.resolutionReason, 'resolutionReason', 1024);
        for (const tsKey of ['quarantinedAt', 'settledAt', 'releasedAt']) {
          if (entity[tsKey] !== undefined && entity[tsKey] !== null) isoTimestamp(entity[tsKey], tsKey);
        }
        for (const summaryKey of ['verificationSummary', 'reviewSummary']) {
          if (entity[summaryKey] !== undefined && entity[summaryKey] !== null) {
            object(entity[summaryKey], summaryKey);
            if (Buffer.byteLength(canonical(entity[summaryKey])) > 16384) fail('LIMIT_EXCEEDED', `WorktreeLease ${summaryKey} exceeds 16 KiB.`);
          }
        }
        if (previous?.status === 'released') fail('IMMUTABLE', 'Released WorktreeLease is terminal.');
        if (entity.status === 'active') {
          if (entity.quarantinedAt != null || entity.settledAt != null || entity.releasedAt != null) {
            fail('INVALID_ARGUMENT', 'Active WorktreeLease cannot carry terminal timestamps.');
          }
        } else if (entity.status === 'settled') {
          isoTimestamp(entity.settledAt, 'settledAt');
        } else if (entity.status === 'quarantined') {
          string(entity.outcomeUnknownReason, 'outcomeUnknownReason', 2000);
          isoTimestamp(entity.quarantinedAt, 'quarantinedAt');
        } else if (entity.status === 'released') {
          isoTimestamp(entity.releasedAt, 'releasedAt');
        }
        if (!previous) {
          if (entity.status !== 'active') fail('INVALID_ARGUMENT', 'New WorktreeLease must start active.');
        } else {
          if (!WORKTREE_LEASE_TRANSITIONS[previous.status]?.has(entity.status)) {
            fail('INVALID_ARGUMENT', `Invalid WorktreeLease transition: ${previous.status} -> ${entity.status}.`);
          }
          if (previous.status === 'quarantined' && entity.status === 'released') {
            string(entity.resolutionReason, 'resolutionReason', 1024);
          }
          for (const key of ['projectId', 'taskId', 'threadId', 'rootId', 'botRef', 'repoCommonDir', 'worktreePath', 'branch', 'baseCommit']) {
            if (canonical(entity[key] ?? null) !== canonical(previous[key] ?? null)) fail('IMMUTABLE', `WorktreeLease ${key} is immutable.`);
          }
          if (previous.runId != null && entity.runId !== previous.runId) {
            fail('IMMUTABLE', 'WorktreeLease runId can be bound once, then remains fixed.');
          }
          if (previous.quarantinedAt != null && entity.quarantinedAt !== previous.quarantinedAt) {
            fail('IMMUTABLE', 'WorktreeLease quarantinedAt is immutable.');
          }
          if (previous.settledAt != null && entity.settledAt !== previous.settledAt) {
            fail('IMMUTABLE', 'WorktreeLease settledAt is immutable.');
          }
          if (entity.controlEpoch < previous.controlEpoch) fail('STALE_REVISION', 'WorktreeLease controlEpoch cannot regress.');
        }
        break;
      case 'HandoffTransaction':
        if (Object.keys(entity).some(key => !RESERVED.has(key) && !HANDOFF_TRANSACTION_FIELDS.has(key))) {
          fail('INVALID_ARGUMENT', 'Unexpected HandoffTransaction field.');
        }
        required('sourceThreadId', 'targetThreadId', 'transport');
        if (entity.sourceThreadId === entity.targetThreadId) fail('INVALID_ARGUMENT', 'Handoff source and target threads must differ.');
        if (/[\x00-\x1f\x7f\s]/.test(entity.transport) || entity.transport.length > 64) fail('INVALID_ARGUMENT', 'Invalid HandoffTransaction transport.');
        revision(entity.sourceControlEpoch, 'sourceControlEpoch');
        if (entity.targetControlEpoch !== undefined && entity.targetControlEpoch !== null) revision(entity.targetControlEpoch, 'targetControlEpoch');
        if (entity.nativeTarget != null && (!['codex','claude'].includes(entity.nativeTarget) || !/^[0-9a-f]{64}$/.test(entity.nativeBindingDigest || '') || !/^[0-9a-f]{64}$/.test(entity.nativeSourceDigest || ''))) fail('INVALID_ARGUMENT', 'Unsupported or unbound native handoff target.');
        if (!HANDOFF_STATUSES.includes(entity.status)) fail('INVALID_ARGUMENT', 'Invalid HandoffTransaction status.');
        if (entity.rootBindingId !== undefined && entity.rootBindingId !== null) string(entity.rootBindingId, 'rootBindingId', 512);
        if (!previous) {
          reference(spaceId, { type: 'Thread', id: entity.sourceThreadId });
          if (entity.rootBindingId != null) reference(spaceId, { type: 'RootBinding', id: entity.rootBindingId });
          if (entity.status !== 'prepared') fail('INVALID_ARGUMENT', 'New HandoffTransaction must start in prepared status.');
        } else {
          if (['committed', 'canceled'].includes(previous.status)) fail('IMMUTABLE', `Terminal HandoffTransaction (${previous.status}) cannot be modified.`);
          if (!HANDOFF_TRANSITIONS[previous.status]?.has(entity.status)) {
            fail('INVALID_ARGUMENT', `Invalid HandoffTransaction transition: ${previous.status} -> ${entity.status}.`);
          }
          for (const key of ['sourceThreadId', 'targetThreadId', 'sourceControlEpoch', 'rootBindingId', 'transport', 'nativeTarget', 'nativeBindingDigest', 'nativeSourceDigest']) {
            if (canonical(entity[key] ?? null) !== canonical(previous[key] ?? null)) fail('IMMUTABLE', `HandoffTransaction ${key} is immutable.`);
          }
        }
        boundedOptionalText(entity.draftSummary, 'draftSummary', 65536);
        boundedOptionalText(entity.fallbackExcerpt, 'fallbackExcerpt', 65536);
        if (entity.draftSource !== undefined && entity.draftSource !== null && !['model', 'fallback-excerpt'].includes(entity.draftSource)) {
          fail('INVALID_ARGUMENT', 'Invalid HandoffTransaction draftSource.');
        }
        if (entity.coldStartConfirmed !== undefined && entity.coldStartConfirmed !== null && typeof entity.coldStartConfirmed !== 'boolean') {
          fail('INVALID_ARGUMENT', 'HandoffTransaction coldStartConfirmed must be boolean.');
        }
        if (entity.errorCode !== undefined && entity.errorCode !== null) {
          string(entity.errorCode, 'errorCode', 128);
          if (/[\x00-\x1f\x7f\s]/.test(entity.errorCode)) fail('INVALID_ARGUMENT', 'Invalid HandoffTransaction errorCode.');
        }
        boundedOptionalText(entity.errorMessage, 'errorMessage', 1024);
        boundedOptionalText(entity.targetExecutionChoice, 'targetExecutionChoice', 512);
        boundedOptionalText(entity.operationId, 'operationId', 200);
        boundedOptionalText(entity.cancelReason, 'cancelReason', 1024);
        for (const tsKey of ['preparedAt', 'readyAt', 'committedAt', 'canceledAt']) {
          if (entity[tsKey] !== undefined && entity[tsKey] !== null) isoTimestamp(entity[tsKey], tsKey);
        }
        if (entity.status === 'committed') {
          if (entity.coldStartConfirmed !== true) fail('INVALID_ARGUMENT', 'Committed HandoffTransaction requires coldStartConfirmed=true.');
          reference(spaceId, { type: 'Thread', id: entity.targetThreadId });
        }
        break;
      default: break;
    }
  }
  function put(spaceId, command, rev, time) {
    const input = clone(object(command.entity, 'entity'));
    const type = input.type;
    if (!ENTITY_TYPES.includes(type) || ['Relation', 'ActivityEvent', 'ContextSnapshot'].includes(type)) fail('INVALID_ARGUMENT', 'Use the dedicated command for this entity type.');
    for (const key of RESERVED) if (key in input) fail('INVALID_ARGUMENT', `Reserved entity field: ${key}.`);
    const sourceRef = command.sourceRef ? normalizeSourceRef(command.sourceRef) : null;
    const key = sourceRef ? canonical(sourceRef) : null;
    if (sourceRef) { revision(command.sourceRevision, 'sourceRevision'); permit(spaceId, 'read', { sourceRef }); }
    const mapped = key ? db.prepare('SELECT * FROM sources WHERE space_id=? AND source_key=?').get(spaceId, key) : null;
    if (mapped && (mapped.type !== type || (input.id && input.id !== mapped.entity_id))) fail('SOURCE_CONFLICT', 'Source already maps to another object.');
    input.id = input.id || mapped?.entity_id || `${type.toLowerCase()}_${randomUUID()}`;
    const ref = normalizeRef(input); permit(spaceId, 'write', { ref });
    const previous = raw(spaceId, ref);
    const contentDigest = digest(input);
    if (mapped && command.sourceRevision <= mapped.source_revision) {
      if (command.sourceRevision === mapped.source_revision && contentDigest !== mapped.content_digest) fail('SOURCE_CONFLICT', 'Same source revision has different metadata.');
      return { entity: previous, ignored: true, reason: command.sourceRevision < mapped.source_revision ? 'stale_source_revision' : 'unchanged_source_revision' };
    }
    if (previous?.deletedAt) fail('TOMBSTONED', 'Deleted identities cannot be reused.');
    if (previous && command.expectedRevision !== previous.revision && !mapped) fail('REVISION_CONFLICT', 'Object changed; read its revision before updating.');
    if (!previous && command.expectedRevision != null && command.expectedRevision !== 0) fail('REVISION_CONFLICT', 'Object does not exist at the expected revision.');
    const entity = { ...input, schemaVersion: 1, spaceId, revision: rev, createdAt: previous?.createdAt || time, updatedAt: time, archivedAt: previous?.archivedAt || null, deletedAt: null };
    validate(spaceId, entity, previous);
    save(entity);
    if (key) db.prepare('INSERT INTO sources VALUES(?,?,?,?,?,?) ON CONFLICT(space_id,source_key) DO UPDATE SET source_revision=excluded.source_revision,content_digest=excluded.content_digest').run(spaceId, key, type, entity.id, command.sourceRevision, contentDigest);
    return { entity, ignored: false };
  }
  function writeSpecial(spaceId, input, type, rev, time) {
    object(input, type);
    for (const key of RESERVED) if (key in input) fail('INVALID_ARGUMENT', `Reserved ${type} field: ${key}.`);
    const entity = { ...clone(input), type, id: input.id || `${type.toLowerCase()}_${randomUUID()}`, schemaVersion: 1, spaceId, revision: rev, createdAt: time, updatedAt: time, archivedAt: null, deletedAt: null };
    const ref = normalizeRef(entity); permit(spaceId, 'write', { ref });
    if (raw(spaceId, ref)) fail('IMMUTABLE', 'Evidence and relation identities cannot be overwritten.');
    return entity;
  }
  function evidence(value) { object(value, 'evidence'); string(value.kind, 'evidence kind'); return clone(value); }
  function visible(spaceId, entity, visited = new Set()) {
    if (!entity || !allowed(spaceId, 'read', { ref: { type: entity.type, id: entity.id } })) return false;
    if (entity.accessSourceRef && !allowed(spaceId, 'read', { sourceRef: entity.accessSourceRef })) return false;
    const key = entity.type + ':' + entity.id;
    if (visited.has(key)) return true;
    visited.add(key);
    const linked = [entity.botRef, entity.ownerBotRef, entity.executorBotRef].filter(Boolean);
    if (entity.type === 'ProjectWatch' || entity.type === 'ProjectLivingBrief') linked.push({ type: 'Project', id: entity.projectId });
    if (entity.type === 'Relation') linked.push(entity.subjectRef, entity.objectRef);
    if (entity.type === 'ContextSnapshot') linked.push({ type: 'Run', id: entity.runId });
    if (['Run', 'NativeSessionLink'].includes(entity.type)) linked.push({ type: 'Thread', id: entity.threadId });
    if (entity.type === 'Run' && entity.projectRef) linked.push(entity.projectRef);
    if (entity.type === 'FileRef') linked.push({ type: 'RootBinding', id: entity.rootId });
    if (entity.type === 'ActivityEvent') linked.push(...[entity.objectRef, entity.taskRef, entity.runRef].filter(Boolean));
    if (entity.type === 'HandoffTransaction') {
      linked.push({ type: 'Thread', id: entity.sourceThreadId });
      if (entity.rootBindingId) linked.push({ type: 'RootBinding', id: entity.rootBindingId });
      if (entity.status === 'committed') linked.push({ type: 'Thread', id: entity.targetThreadId });
    }
    if (!linked.every(ref => visible(spaceId, raw(spaceId, ref), visited))) return false;
    if (entity.type === 'Thread') return allowed(spaceId, 'read', { sourceRef: entity.messageSourceRef });
    if (entity.type === 'RootBinding') return allowed(spaceId, 'read', { sourceRef: entity.authorizationRef });
    return true;
  }
  function present(spaceId, entity) {
    const result = clone(entity);
    if (entity.type === 'ContextSnapshot') result.items = entity.items.map(item => {
      if (!allowed(spaceId, 'read', { sourceRef: item.sourceRef })) return { sourceRef: item.sourceRef, redacted: true, reason: 'source_unavailable' };
      return clone(item);
    });
    return result;
  }
  function presentOperation(spaceId, value) {
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(item => presentOperation(spaceId, item));
    if (value.initialRunRef) {
      const run = existing(spaceId, value.initialRunRef);
      if (run.type !== 'Run' || !visible(spaceId, run)) fail('SCOPE_DENIED', 'Operation Run is no longer accessible.');
    }
    if (value.sourceType && value.nativeId) permit(spaceId, 'read', { sourceRef: normalizeSourceRef(value) });
    if (ENTITY_TYPES.includes(value.type) && value.id) {
      permit(spaceId, 'read', { ref: normalizeRef(value) });
      if (value.schemaVersion === 1 && value.spaceId) {
        if (!visible(spaceId, value)) fail('SCOPE_DENIED', 'Operation references unavailable metadata.');
        return present(spaceId, value);
      }
    }
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, presentOperation(spaceId, item)]));
  }
  function operationRow(spaceId, operationId) { return db.prepare('SELECT * FROM operations WHERE space_id=? AND operation_id=?').get(spaceId, operationId); }
  function storeOperation(spaceId, operationId, kind, requestDigest, status, body) {
    db.prepare('INSERT INTO operations VALUES(?,?,?,?,?,?) ON CONFLICT(space_id,operation_id) DO UPDATE SET status=excluded.status,body=excluded.body').run(spaceId, operationId, kind, requestDigest, status, canonical(body));
  }
  // These helpers only run inside the caller's existing transaction. They let
  // a host commit entity CAS and external intent/receipt together; no callbacks
  // or dispatch are accepted by this database API.
  function prepareExternal(spaceId, input, rev, time) {
    const { operationId, kind, intent, initialRun } = input;
    string(operationId, 'operationId'); string(kind, 'operation kind'); object(intent, 'operation intent');
    if (kind === 'mutation') fail('INVALID_ARGUMENT', 'Reserved operation kind.');
    if (initialRun !== undefined && object(initialRun, 'initial Run').type !== 'Run') fail('INVALID_ARGUMENT', 'initialRun must be a Run entity.');
    const requestDigest = digest({ kind, intent, ...(initialRun === undefined ? {} : { initialRun }) });
    const response = result => {
      result = presentOperation(spaceId, result);
      if (!result.initialRunRef) return result;
      const row = db.prepare('SELECT body FROM history WHERE space_id=? AND type=? AND id=? AND revision=?').get(spaceId, 'Run', result.initialRunRef.id, result.initialRunRevision);
      if (!row) fail('NOT_FOUND', 'Prepared Run receipt is unavailable.');
      return { ...result, initialRun: present(spaceId, JSON.parse(row.body)) };
    };
    const prior = operationRow(spaceId, operationId);
    if (prior) {
      if (prior.kind !== kind || prior.request_digest !== requestDigest) fail('OPERATION_CONFLICT', 'Operation id was used for different input.');
      return response(JSON.parse(prior.body));
    }
    presentOperation(spaceId, intent);
    const result = { operationId, kind, intent: clone(intent), status: 'prepared', steps: [], createdAt: time ?? timestamp(), revision: rev ?? bump(spaceId) };
    if (initialRun !== undefined) {
      const run = put(spaceId, { entity: initialRun, expectedRevision: 0 }, result.revision, result.createdAt).entity;
      result.initialRunRef = { type: 'Run', id: run.id }; result.initialRunRevision = run.revision;
    }
    storeOperation(spaceId, operationId, kind, requestDigest, result.status, result);
    return response(result);
  }
  function stepExternal(spaceId, input, rev, time) {
    const { operationId, stepId, status, receipt = null } = input;
    string(stepId, 'stepId');
    if (!['dispatched', 'needs_review', 'confirmed', 'failed'].includes(status)) fail('INVALID_ARGUMENT', 'Invalid operation step status.');
    const prior = operationRow(spaceId, operationId);
    if (!prior || prior.kind === 'mutation') fail('NOT_FOUND', 'External operation intent is unavailable.');
    const result = presentOperation(spaceId, JSON.parse(prior.body)), step = { stepId, status, receipt: clone(receipt) };
    presentOperation(spaceId, receipt);
    const old = result.steps.find(item => item.stepId === stepId);
    if (old) {
      if (digest({ stepId: old.stepId, status: old.status, receipt: old.receipt }) !== digest(step)) fail('OPERATION_CONFLICT', 'Step id was used for different input.');
      return result;
    }
    if (['confirmed', 'failed'].includes(result.status)) fail('OPERATION_FINAL', 'Completed operations cannot dispatch again.');
    if (status === 'dispatched' && result.status !== 'prepared') fail('OPERATION_UNCERTAIN', 'Query the original receipt before considering another dispatch.');
    if (status === 'confirmed' && receipt === null) fail('INVALID_ARGUMENT', 'Confirmation needs a receipt.');
    step.at = time ?? timestamp(); result.steps.push(step); result.status = status; result.revision = rev ?? bump(spaceId);
    storeOperation(spaceId, operationId, prior.kind, prior.request_digest, status, result);
    return result;
  }
  function apply({ spaceId, operationId, actorRef, commands, externalOperations = [], operationMetadata = null } = {}) {
    scope(spaceId, 'write'); string(operationId, 'operationId'); actorRef = actor(actorRef);
    if (!Array.isArray(commands) || !commands.length || commands.length > 1000) fail('INVALID_ARGUMENT', 'Expected 1–1000 commands.');
    if (!Array.isArray(externalOperations) || externalOperations.length > 1000) fail('INVALID_ARGUMENT', 'Invalid external operation batch.');
    if (operationMetadata !== null) {
      object(operationMetadata, 'operation metadata');
      if (Buffer.byteLength(canonical(operationMetadata)) > 8192) fail('LIMIT_EXCEEDED', 'Operation metadata exceeds 8 KiB.');
    }
    const requestDigest = digest({ actorRef, commands, ...(externalOperations.length ? { externalOperations } : {}),
      ...(operationMetadata === null ? {} : { operationMetadata }) });
    return transaction(() => {
      const prior = operationRow(spaceId, operationId);
      if (prior) {
        if (prior.kind !== 'mutation' || prior.request_digest !== requestDigest) fail('OPERATION_CONFLICT', 'Operation id was used for different input.');
        const saved = JSON.parse(prior.body);
        for (const result of saved.results) if (result.entity && !visible(spaceId, result.entity)) fail('SCOPE_DENIED', 'Operation result is no longer accessible.');
        return { ...presentOperation(spaceId, saved), results: saved.results.map(result => result.entity ? { ...result, entity: present(spaceId, result.entity) } : result), replayed: true };
      }
      const rev = bump(spaceId), time = timestamp();
      const results = commands.map(command => {
        object(command, 'command');
        if (command.kind === 'put') return put(spaceId, command, rev, time);
        if (command.kind === 'relate') {
          const entity = writeSpecial(spaceId, command.relation, 'Relation', rev, time);
          const types = RELATION_TYPES[entity.predicate];
          if (!types) fail('INVALID_ARGUMENT', 'Unknown relationship predicate.');
          entity.subjectRef = reference(spaceId, entity.subjectRef, types[0]); entity.objectRef = reference(spaceId, entity.objectRef, types[1]);
          entity.evidence = evidence(entity.evidence);
          if (['run_reads_file', 'run_modifies_file'].includes(entity.predicate) && !['tool_receipt', 'execution_receipt', 'manual_attestation'].includes(entity.evidence.kind)) fail('INVALID_EVIDENCE', 'Actual reads/writes need execution evidence; a watcher or cwd is insufficient.');
          entity.actorRef = actorRef; entity.validFrom = entity.validFrom || time; entity.endedAt = null;
          return { entity: save(entity) };
        }
        if (['archive', 'tombstone', 'endRelation'].includes(command.kind)) {
          const entity = existing(spaceId, command.ref, 'write');
          if (!visible(spaceId, entity)) fail('SCOPE_DENIED', 'Object references unavailable metadata.');
          if (IMMUTABLE.has(entity.type)) fail('IMMUTABLE', 'Evidence records are immutable.');
          if (command.expectedRevision !== entity.revision) fail('REVISION_CONFLICT', 'Object changed; read its revision first.');
          if (command.kind === 'endRelation' && entity.type !== 'Relation') fail('INVALID_ARGUMENT', 'endRelation requires a relation.');
          entity.revision = rev; entity.updatedAt = time;
          if (command.kind === 'archive') entity.archivedAt = time;
          if (command.kind === 'tombstone') entity.deletedAt = time;
          if (command.kind === 'endRelation') { entity.endedAt = time; entity.endEvidence = evidence(command.evidence); entity.endedBy = actorRef; }
          return { entity: save(entity) };
        }
        if (command.kind === 'activity') {
          // Validate the caller-supplied event before writeSpecial injects
          // host-owned fields. A task receipt anchor is an immutable evidence
          // record, so its allowlist and derived identity must be checked here.
          if (command.event?.action === 'task_receipt_anchored' ||
              command.event?.evidence?.kind === 'task-receipt-anchor') {
            validateTaskReceiptAnchor(command.event, { spaceId });
          }
          const entity = writeSpecial(spaceId, command.event, 'ActivityEvent', rev, time);
          string(entity.action, 'activity action'); entity.actorRef = actorRef;
          entity.objectRef = reference(spaceId, entity.objectRef);
          for (const [key, type] of [['taskRef', 'WorkTask'], ['runRef', 'Run']]) if (entity[key]) entity[key] = reference(spaceId, entity[key], type);
          entity.evidence = evidence(entity.evidence); entity.observedAt = time; entity.occurredAt = entity.occurredAt || time;
          return { entity: save(entity) };
        }
        if (command.kind === 'context') {
          const entity = writeSpecial(spaceId, command.snapshot, 'ContextSnapshot', rev, time);
          reference(spaceId, { type: 'Run', id: entity.runId });
          if (!['partial', 'complete_submitted_manifest'].includes(entity.completeness)) fail('INVALID_ARGUMENT', 'Context completeness must describe the visible submitted manifest.');
          if (!Array.isArray(entity.items) || entity.items.length > 10000) fail('INVALID_ARGUMENT', 'Invalid context items.');
          entity.items = entity.items.map(item => {
            const result = clone(object(item, 'context item')); result.sourceRef = normalizeSourceRef(result.sourceRef); permit(spaceId, 'read', { sourceRef: result.sourceRef });
            string(result.sourceKind, 'sourceKind');
            if (result.sourceRevision == null && !result.digest) fail('INVALID_ARGUMENT', 'Context items require a source revision or digest.');
            if (!['planned', 'submitted', 'confirmed', 'tool_read'].includes(result.inclusion)) fail('INVALID_ARGUMENT', 'Invalid context inclusion stage.');
            if (typeof result.truncated !== 'boolean') fail('INVALID_ARGUMENT', 'Context truncation must be explicit.');
            result.accessScope = spaceId; result.collectedAt = result.collectedAt || time; return result;
          });
          entity.collectedAt = time; entity.accessScope = spaceId;
          return { entity: save(entity) };
        }
        fail('INVALID_ARGUMENT', 'Unknown workspace command.');
      });
      const external = externalOperations.map(input => {
        object(input, 'external operation');
        if (input.operationId === operationId) fail('OPERATION_CONFLICT', 'Mutation and external intent identities must differ.');
        if (input.action === 'prepare') return prepareExternal(spaceId, input, rev, time);
        if (input.action === 'step') return stepExternal(spaceId, input, rev, time);
        fail('INVALID_ARGUMENT', 'Unknown external operation command.');
      });
      const result = { operationId, revision: rev, results, replayed: false, ...(external.length ? { externalOperations: external } : {}),
        ...(operationMetadata === null ? {} : { operationMetadata: clone(operationMetadata) }) };
      storeOperation(spaceId, operationId, 'mutation', requestDigest, 'applied', result);
      return clone(result);
    });
  }
  function one(kind, args) {
    const { spaceId, operationId, actorRef, ...data } = args;
    return apply({ spaceId, operationId, actorRef, commands: [{ kind, ...data }] });
  }
  const api = {
    apply,
    putEntity: args => one('put', args),
    addRelation: args => one('relate', args),
    endRelation: args => one('endRelation', args),
    archiveEntity: args => one('archive', args),
    tombstoneEntity: args => one('tombstone', args),
    appendActivity: args => one('activity', args),
    appendContextSnapshot: args => one('context', args),
    recordOperationResult({ spaceId, operationId, actorRef, kind, request, result } = {}) {
      scope(spaceId, 'write'); string(operationId, 'operationId'); actorRef = actor(actorRef);
      string(kind, 'operation kind'); object(request, 'operation request'); object(result, 'operation result');
      const requestDigest = digest({ kind, actorRef, request });
      return transaction(() => {
        const prior = operationRow(spaceId, operationId);
        if (prior) {
          if (prior.kind !== kind || prior.request_digest !== requestDigest) fail('OPERATION_CONFLICT', 'Operation id was used for different input.');
          return presentOperation(spaceId, JSON.parse(prior.body));
        }
        storeOperation(spaceId, operationId, kind, requestDigest, 'applied', result);
        return presentOperation(spaceId, clone(result));
      });
    },
    getRevision({ spaceId }) { scope(spaceId); return currentRevision(spaceId); },
    getEntity({ spaceId, ref }) { scope(spaceId); const entity = existing(spaceId, ref); if (!visible(spaceId, entity)) fail('SCOPE_DENIED', 'Workspace object is unavailable.'); return present(spaceId, entity); },
    listEntities({ spaceId, type, includeArchived = false, includeDeleted = false } = {}) {
      scope(spaceId); if (!ENTITY_TYPES.includes(type)) fail('INVALID_ARGUMENT', 'Unknown entity type.');
      return db.prepare('SELECT body FROM entities WHERE space_id=? AND type=? ORDER BY revision,id').all(spaceId, type).map(row => JSON.parse(row.body))
        .filter(entity => (includeArchived || !entity.archivedAt) && (includeDeleted || !entity.deletedAt) && visible(spaceId, entity)).map(entity => present(spaceId, entity));
    },
    // Host-only bounded scan. The private cursor never crosses the storage boundary.
    openRunReviewScan({spaceId, expectedRevision, pageSize = 8}) {
      revision(expectedRevision, "review revision");
      if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 16) fail("INVALID_ARGUMENT", "Invalid review page size.");
      const assertCurrent=()=>{
        scope(spaceId);
        if (currentRevision(spaceId)!==expectedRevision) fail("STALE_REVISION","Workspace changed during Run review.");
      };
      assertCurrent();
      const select=db.prepare("SELECT revision,id,body FROM entities WHERE space_id=? AND type='Run' AND id>? ORDER BY id LIMIT ?");
      let cursor='', finished=false, invalid=false;
      return Object.freeze({
        next() {
          if (invalid) fail("STALE_REVISION","Run review must be restarted.");
          try {
            assertCurrent();
            if (finished) return {rows:[],done:true};
            const page=select.all(spaceId,cursor,pageSize);
            const rows=[];
            for(const rawRow of page){
              const entity=JSON.parse(rawRow.body);
              if(entity.revision!==rawRow.revision||entity.id!==rawRow.id||entity.type!=="Run"||entity.spaceId!==spaceId)
                fail("UW_RECOVERY_REQUIRED","Run review cannot verify the stored record.");
              if(entity.archivedAt||entity.deletedAt)continue;
              // Do not hand out the identity or silently consider it reviewed.
              if(!visible(spaceId,entity))fail("SCOPE_DENIED","Run review cannot verify all records.");
              rows.push(present(spaceId,entity));
            }
            assertCurrent();
            if (page.length) cursor=page.at(-1).id;
            finished=page.length<pageSize;
            return {rows,done:finished};
          } catch(error) { invalid=true; throw error; }
        }
      });
    },
    findThreadsByNativeThreadId({ spaceId = 'personal', nativeThreadId, includeForkSources = true } = {}) {
      scope(spaceId); string(nativeThreadId, 'nativeThreadId', 512);
      const byId = new Map();
      const collect = thread => {
        if (!thread || thread.deletedAt || !visible(spaceId, thread)) return;
        if (!byId.has(thread.id)) byId.set(thread.id, present(spaceId, thread));
      };
      for (const row of db.prepare('SELECT body FROM entities WHERE space_id=? AND type=?').all(spaceId, 'Thread')) {
        const thread = JSON.parse(row.body);
        if (!thread.deletedAt && thread.nativeContinuation?.nativeThreadId === nativeThreadId &&
            (includeForkSources || thread.nativeContinuation?.mode !== 'fork')) collect(thread);
      }
      for (const row of db.prepare('SELECT body FROM entities WHERE space_id=? AND type=?').all(spaceId, 'NativeSessionLink')) {
        const link = JSON.parse(row.body);
        if (!link.deletedAt && (link.nativeSessionId === nativeThreadId ||
            (includeForkSources && link.sourceNativeThreadId === nativeThreadId)) && visible(spaceId, link)) {
          collect(raw(spaceId, { type: 'Thread', id: link.threadId }));
        }
      }
      for (const row of db.prepare('SELECT body FROM entities WHERE space_id=? AND type=?').all(spaceId, 'Run')) {
        const run = JSON.parse(row.body);
        if (!run.deletedAt && run.nativeSessionId === nativeThreadId && visible(spaceId, run)) {
          collect(raw(spaceId, { type: 'Thread', id: run.threadId }));
        }
      }
      return [...byId.values()].sort((a, b) =>
        (b.updatedAt || '').localeCompare(a.updatedAt || '') || b.revision - a.revision || a.id.localeCompare(b.id));
    },
    resolveSource({ spaceId, sourceRef }) {
      scope(spaceId); sourceRef = normalizeSourceRef(sourceRef); permit(spaceId, 'read', { sourceRef });
      const row = db.prepare('SELECT type,entity_id,source_revision FROM sources WHERE space_id=? AND source_key=?').get(spaceId, canonical(sourceRef));
      return row ? { ref: { type: row.type, id: row.entity_id }, sourceRevision: row.source_revision, entity: api.getEntity({ spaceId, ref: { type: row.type, id: row.entity_id } }) } : null;
    },
    queryRelations({ spaceId, ref, predicate, includeEnded = false } = {}) {
      scope(spaceId); if (ref) existing(spaceId, ref);
      if (predicate && !RELATION_TYPES[predicate]) fail('INVALID_ARGUMENT', 'Unknown relationship predicate.');
      // Select the requested edges before traversing endpoint authority. An
      // unrelated async grant can itself query edges while being authorized;
      // authorizing the entire graph first recursively expands unrelated grants.
      return db.prepare('SELECT body FROM entities WHERE space_id=? AND type=? ORDER BY revision,id').all(spaceId, 'Relation')
        .map(row => JSON.parse(row.body))
        .filter(entity => !entity.archivedAt && !entity.deletedAt && (!predicate || entity.predicate === predicate) && (includeEnded || !entity.endedAt) && (!ref || [entity.subjectRef, entity.objectRef].some(end => end.type === ref.type && end.id === ref.id)))
        .filter(entity => visible(spaceId, entity)).map(entity => present(spaceId, entity));
    },
    listActivities({ spaceId, ref } = {}) {
      scope(spaceId); if (ref) existing(spaceId, ref);
      return api.listEntities({ spaceId, type: 'ActivityEvent' }).filter(entity => !ref || [entity.objectRef, entity.taskRef, entity.runRef, entity.actorRef].filter(Boolean).some(end => end.type === ref.type && end.id === ref.id));
    },
    listContextSnapshotReceiptEvidence({ spaceId } = {}) {
      scope(spaceId);
      return db.prepare('SELECT body FROM entities WHERE space_id=? AND type=? ORDER BY revision,id').all(spaceId, 'ContextSnapshot')
        .map(row => JSON.parse(row.body))
        .filter(snapshot => !snapshot.archivedAt && !snapshot.deletedAt && visible(spaceId, snapshot))
        .map(snapshot => ({
          id: snapshot.id,
          revision: snapshot.revision,
          runId: snapshot.runId,
          completeness: snapshot.completeness,
          itemDigest: snapshot.itemDigest ?? contextSnapshotItemDigest(snapshot.items || []),
          createdAt: snapshot.createdAt,
          updatedAt: snapshot.updatedAt,
          collectedAt: snapshot.collectedAt
        }));
    },
    getHistory({ spaceId, ref }) {
      scope(spaceId); api.getEntity({ spaceId, ref });
      return db.prepare('SELECT body FROM history WHERE space_id=? AND type=? AND id=? ORDER BY revision').all(spaceId, ref.type, ref.id).map(row => JSON.parse(row.body)).filter(entity => visible(spaceId, entity)).map(entity => present(spaceId, entity));
    },
    // Versioned narrow capability: atomic entity CAS + existing outbox.
    atomicOutboxVersion: 1,
    prepareOperation(input) {
      scope(input.spaceId, 'write');
      return transaction(() => {
        if (input.expectedWorkspaceRevision !== undefined) {
          revision(input.expectedWorkspaceRevision, 'expected workspace revision');
          if (currentRevision(input.spaceId) !== input.expectedWorkspaceRevision) {
            fail('STALE_REVISION', 'Workspace changed before operation admission.');
          }
        }
        return prepareExternal(input.spaceId, input);
      });
    },
    recordOperationStep(input) {
      scope(input.spaceId, 'write');
      return transaction(() => {
        if (input.expectedWorkspaceRevision !== undefined) {
          revision(input.expectedWorkspaceRevision, 'expected workspace revision');
          if (currentRevision(input.spaceId) !== input.expectedWorkspaceRevision) {
            fail('STALE_REVISION', 'Workspace changed before operation transition.');
          }
        }
        return stepExternal(input.spaceId, input);
      });
    },
    getOperation({ spaceId, operationId }) { scope(spaceId); const row = operationRow(spaceId, operationId); return row ? presentOperation(spaceId, JSON.parse(row.body)) : null; },
    listPendingOperations({ spaceId }) {
      scope(spaceId);
      return db.prepare("SELECT body FROM operations WHERE space_id=? AND status IN ('prepared','dispatched','needs_review') ORDER BY operation_id").all(spaceId).map(row => {
        const operation = presentOperation(spaceId, JSON.parse(row.body));
        return { ...operation, recoveryAction: operation.status === 'prepared' ? 'await_explicit_dispatch' : 'query_receipt_before_any_retry', automaticReplayAllowed: false };
      });
    },
    mapLegacyMessages({ spaceId, operationId, sourceRef, sourceRevision, messages, previousRevision = null, mappings = [] }) {
      scope(spaceId, 'write'); sourceRef = normalizeSourceRef(sourceRef); permit(spaceId, 'read', { sourceRef }); revision(sourceRevision, 'sourceRevision'); string(operationId, 'operationId');
      if (!Array.isArray(messages) || messages.length > 100000 || !Array.isArray(mappings)) fail('INVALID_ARGUMENT', 'Invalid legacy message batch.');
      const sourceKey = canonical(sourceRef), content = messages.map(message => ({ nativeId: message.id == null ? null : string(message.id, 'message id'), digest: digest(message) }));
      const requestDigest = digest({ sourceRef, sourceRevision, content, previousRevision, mappings });
      return transaction(() => {
        const priorOp = operationRow(spaceId, operationId);
        if (priorOp) { if (priorOp.kind !== 'legacy_messages' || priorOp.request_digest !== requestDigest) fail('OPERATION_CONFLICT', 'Operation id was used for different input.'); return JSON.parse(priorOp.body); }
        const saved = db.prepare('SELECT body FROM legacy_versions WHERE space_id=? AND source_key=? AND source_revision=?').get(spaceId, sourceKey, sourceRevision);
        if (saved) {
          const result = JSON.parse(saved.body);
          if (digest(result.content) !== digest(content)) fail('SOURCE_CONFLICT', 'Same message revision has different content.');
          if (mappings.some(mapping => result.anchors[mapping.newIndex]?.messageId !== mapping.messageId)) fail('SOURCE_CONFLICT', 'Existing message revision has different identity mappings.');
          storeOperation(spaceId, operationId, 'legacy_messages', requestDigest, 'applied', result);
          return result;
        }
        const latest = db.prepare('SELECT source_revision,body FROM legacy_versions WHERE space_id=? AND source_key=? ORDER BY source_revision DESC LIMIT 1').get(spaceId, sourceKey);
        if (latest && sourceRevision <= latest.source_revision) fail('STALE_REVISION', 'Cannot replace a newer message projection.');
        if (previousRevision != null && (!latest || previousRevision !== latest.source_revision)) fail('STALE_REVISION', 'Previous message revision is not current.');
        const previous = latest ? JSON.parse(latest.body) : null;
        const explicit = new Map(), used = new Set();
        for (const mapping of mappings) {
          const { messageId, newIndex } = mapping;
          if (!previous || !previous.anchors.some(item => item.messageId === messageId) || !Number.isInteger(newIndex) || newIndex < 0 || newIndex >= messages.length || explicit.has(newIndex) || used.has(messageId)) fail('INVALID_ARGUMENT', 'Invalid explicit message identity mapping.');
          explicit.set(newIndex, messageId); used.add(messageId);
        }
        const appendOnly = previous && previous.content.length <= content.length && previous.content.every((item, index) => canonical(item) === canonical(content[index]));
        const seenNative = new Set();
        const anchors = content.map((item, index) => {
          if (item.nativeId && seenNative.has(item.nativeId)) fail('SOURCE_CONFLICT', 'Duplicate native message ids.');
          if (item.nativeId) seenNative.add(item.nativeId);
          const messageId = item.nativeId ? item.nativeId : explicit.get(index) || (appendOnly && previous.anchors[index]?.messageId) || 'legacy_' + randomUUID();
          return { messageId, nativeId: item.nativeId, digest: item.digest, position: index, sourceRevision, resolution: item.nativeId ? 'native' : explicit.has(index) ? 'explicit_mapping' : appendOnly && previous.anchors[index] ? 'verified_append_prefix' : previous ? 'new_identity_unresolved_history' : 'initial_assignment' };
        });
        if (new Set(anchors.map(item => item.messageId)).size !== anchors.length) fail('SOURCE_CONFLICT', 'Message mappings reuse an identity.');
        const active = new Set(anchors.map(item => item.messageId)), time = timestamp();
        if (previous) for (const anchor of previous.anchors) if (!active.has(anchor.messageId)) db.prepare('UPDATE legacy_anchors SET body=? WHERE space_id=? AND source_key=? AND message_id=?').run(canonical({ ...anchor, deletedAt: time, resolution: 'missing_or_unresolved_in_new_revision' }), spaceId, sourceKey, anchor.messageId);
        for (const anchor of anchors) db.prepare('INSERT INTO legacy_anchors VALUES(?,?,?,?) ON CONFLICT(space_id,source_key,message_id) DO UPDATE SET body=excluded.body').run(spaceId, sourceKey, anchor.messageId, canonical({ ...anchor, deletedAt: null }));
        const result = { sourceRef, sourceRevision, content, anchors, revision: bump(spaceId) };
        db.prepare('INSERT INTO legacy_versions VALUES(?,?,?,?)').run(spaceId, sourceKey, sourceRevision, canonical(result));
        storeOperation(spaceId, operationId, 'legacy_messages', requestDigest, 'applied', result); return clone(result);
      });
    },
    resolveLegacyMessage({ spaceId, sourceRef, messageId, sourceRevision }) {
      scope(spaceId); sourceRef = normalizeSourceRef(sourceRef); permit(spaceId, 'read', { sourceRef }); string(messageId, 'messageId');
      if (sourceRevision != null) {
        revision(sourceRevision, 'sourceRevision');
        const row = db.prepare('SELECT body FROM legacy_versions WHERE space_id=? AND source_key=? AND source_revision=?').get(spaceId, canonical(sourceRef), sourceRevision);
        return row ? JSON.parse(row.body).anchors.find(anchor => anchor.messageId === messageId) || null : null;
      }
      const row = db.prepare('SELECT body FROM legacy_anchors WHERE space_id=? AND source_key=? AND message_id=?').get(spaceId, canonical(sourceRef), messageId);
      return row ? JSON.parse(row.body) : null;
    },
    checkpoint() { ready(); return db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get(); },
    close() { if (!closed) { db.close(); closed = true; } },
  };
  return Object.freeze(api);
}
module.exports = { openUnifiedWorkspaceStore, normalizeSourceRef, normalizeRef, ENTITY_TYPES, RELATION_TYPES, TASK_STATUSES, WORKTREE_LEASE_STATUSES, HANDOFF_STATUSES, SUPERVISION_ACTIONS, SCHEMA_VERSION, SCHEMA_MIGRATIONS };
