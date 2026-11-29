'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');

const MAX_DELEGATION_DEPTH = 3;
const DELEGATION_TOKEN_PREFIX = 'obdel_';
const DELEGATION_TOKEN_RE = /^obdel_[A-Za-z0-9_-]{43}$/;
const ALLOWED_NODE_KINDS = new Set(['bot', 'session', 'subagent', 'thread', 'codex-thread', 'local-agent']);
const SESSION_LIKE_KINDS = new Set(['session', 'thread', 'codex-thread', 'local-agent']);
const VOLATILE_OPENBOT_MCP_ENV = new Set([
  'OPENBOT_DELEGATION_TOKEN',
  'OPENBOT_CLI_BRIDGE_PORT',
  'OPENBOT_BRIDGE_PORT',
]);

const delegationStorage = new AsyncLocalStorage();

function guardError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

function cleanOptionalString(value, max = 512) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.length > max || value.includes('\0')) {
    throw guardError('DELEGATION_INVALID_NODE', '委派链路节点字段无效。');
  }
  const trimmed = value.trim();
  return trimmed || null;
}

function canonicalizePath(cwd) {
  if (typeof cwd !== 'string' || !cwd.trim()) {
    throw guardError('UW_WORKTREE_INVALID', '工作目录路径无效。');
  }
  try {
    return fs.realpathSync(cwd);
  } catch (_) {
    return path.resolve(cwd);
  }
}

function pathsOverlap(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a.trim() || !b.trim()) return false;
  const canonA = canonicalizePath(a);
  const canonB = canonicalizePath(b);
  if (canonA === canonB) return true;
  const sepA = canonA.endsWith(path.sep) ? canonA : canonA + path.sep;
  const sepB = canonB.endsWith(path.sep) ? canonB : canonB + path.sep;
  return canonB.startsWith(sepA) || canonA.startsWith(sepB);
}

function normalizeDelegationNode(node) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) {
    throw guardError('DELEGATION_INVALID_NODE', '委派链路节点必须是对象。');
  }
  const kind = typeof node.kind === 'string' ? node.kind.trim() : '';
  if (!ALLOWED_NODE_KINDS.has(kind)) {
    throw guardError('DELEGATION_INVALID_NODE', `不支持的委派节点类型：${kind || 'unknown'}。`);
  }
  const id = cleanOptionalString(node.id, 512);
  if (!id) {
    throw guardError('DELEGATION_INVALID_NODE', '委派节点缺少有效 id。');
  }
  const normalized = { kind, id };
  const adapterId = cleanOptionalString(node.adapterId, 120);
  const rootId = cleanOptionalString(node.rootId, 240);
  const rawCwd = cleanOptionalString(node.cwd, 4096);
  const cwd = rawCwd ? canonicalizePath(rawCwd) : null;
  const nativeThreadId = cleanOptionalString(node.nativeThreadId, 240);
  const botId = cleanOptionalString(node.botId, 240);
  if (node.readOnlyApiSession !== undefined && typeof node.readOnlyApiSession !== 'boolean') {
    throw guardError('DELEGATION_INVALID_NODE', '委派节点 readOnlyApiSession 必须是布尔值。');
  }
  if (adapterId) normalized.adapterId = adapterId;
  if (rootId) normalized.rootId = rootId;
  if (cwd) normalized.cwd = cwd;
  if (nativeThreadId) normalized.nativeThreadId = nativeThreadId;
  if (botId) normalized.botId = botId;
  if (node.readOnlyApiSession === true) normalized.readOnlyApiSession = true;
  return Object.freeze(normalized);
}

function normalizeDelegationChain(chain = []) {
  if (chain === undefined || chain === null) return Object.freeze([]);
  if (!Array.isArray(chain) || chain.length > 32) {
    throw guardError('DELEGATION_INVALID_NODE', '委派链路必须是长度受限的数组。');
  }
  return Object.freeze(chain.map(normalizeDelegationNode));
}

function freezeDelegationContext(ctx) {
  if (!ctx || typeof ctx !== 'object' || Array.isArray(ctx)) return null;
  const chain = normalizeDelegationChain(ctx.chain || []);
  const rawCwd = cleanOptionalString(ctx.cwd, 4096);
  const cwd = rawCwd ? canonicalizePath(rawCwd) : null;
  return Object.freeze({
    spaceId: typeof ctx.spaceId === 'string' && ctx.spaceId ? ctx.spaceId : 'personal',
    parentThreadId: cleanOptionalString(ctx.parentThreadId, 512),
    parentNativeThreadId: cleanOptionalString(ctx.parentNativeThreadId, 240),
    parentRunId: cleanOptionalString(ctx.parentRunId, 512),
    rootId: cleanOptionalString(ctx.rootId, 240),
    cwd,
    originBotId: cleanOptionalString(ctx.originBotId, 240),
    originAdapterId: cleanOptionalString(ctx.originAdapterId, 120),
    chain,
    depth: Number.isSafeInteger(ctx.depth) ? ctx.depth : chain.length,
    ...(ctx.issuedAt !== undefined ? { issuedAt: ctx.issuedAt } : {}),
  });
}

function getActiveDelegationContext() {
  return delegationStorage.getStore() || null;
}

function runWithDelegationContext(ctx, fn) {
  const frozen = ctx ? freezeDelegationContext(ctx) : null;
  return delegationStorage.run(frozen, fn);
}

function assertCanDelegate({ chain = [], targetNode, maxDepth = MAX_DELEGATION_DEPTH } = {}) {
  const normalizedChain = normalizeDelegationChain(chain);
  const target = normalizeDelegationNode(targetNode);
  if (!Number.isSafeInteger(maxDepth) || maxDepth < 1) {
    throw guardError('DELEGATION_DEPTH_EXCEEDED', '无效的委派深度上限。');
  }
  if (normalizedChain.length >= maxDepth) {
    throw guardError(
      'DELEGATION_DEPTH_EXCEEDED',
      `委派深度已达上限（${normalizedChain.length}/${maxDepth}），禁止继续派生子任务。`,
      { depth: normalizedChain.length, maxDepth, target, chain: normalizedChain }
    );
  }
  const exactReentry = normalizedChain.find(entry =>
    (entry.kind === target.kind && entry.id === target.id) ||
    (target.kind === 'bot' && entry.botId === target.id));
  if (exactReentry) {
    throw guardError(
      'DELEGATION_CYCLE_FORBIDDEN',
      `检测到委派环路：节点 ${target.kind}:${target.id} 已在当前调用链中。`,
      { target, conflictingAncestor: exactReentry, chain: normalizedChain }
    );
  }
  if (SESSION_LIKE_KINDS.has(target.kind) && target.adapterId && target.readOnlyApiSession !== true) {
    const sameAdapterSession = normalizedChain.find(entry => {
      if (!SESSION_LIKE_KINDS.has(entry.kind) || entry.readOnlyApiSession === true || entry.adapterId !== target.adapterId) return false;
      if (target.rootId && entry.rootId && entry.rootId === target.rootId) return true;
      if (target.cwd && entry.cwd && pathsOverlap(entry.cwd, target.cwd)) return true;
      return false;
    });
    if (sameAdapterSession) {
      throw guardError(
        'DELEGATION_CYCLE_FORBIDDEN',
        `检测到同工作树会话环路：${target.adapterId} 在当前工作树已有活跃祖先会话。`,
        { target, conflictingAncestor: sameAdapterSession, chain: normalizedChain }
      );
    }
  }
  return Object.freeze([...normalizedChain, target]);
}

class DelegationRegistry {
  #bootSecret;
  #entries;
  #maxActiveTokens;

  constructor({ bootSecret = crypto.randomBytes(32), maxActiveTokens = 4096 } = {}) {
    if (!Buffer.isBuffer(bootSecret) || bootSecret.length < 16) {
      throw guardError('DELEGATION_REGISTRY_INVALID', 'bootSecret 必须是至少 16 字节的 Buffer。');
    }
    this.#bootSecret = Buffer.from(bootSecret);
    this.#entries = new Map();
    this.#maxActiveTokens = Number.isSafeInteger(maxActiveTokens) && maxActiveTokens > 0 ? maxActiveTokens : 4096;
  }

  get activeCount() {
    return this.#entries.size;
  }

  #hmac(token) {
    return crypto.createHmac('sha256', this.#bootSecret).update(token).digest('hex');
  }

  issueToken(context = {}) {
    if (!context || typeof context !== 'object' || Array.isArray(context)) {
      throw guardError('DELEGATION_TOKEN_INVALID', '委派上下文无效。');
    }
    if (this.#entries.size >= this.#maxActiveTokens) {
      throw guardError('DELEGATION_TOKEN_LIMIT', '活动委派令牌数量已达上限。');
    }
    const frozenCtx = freezeDelegationContext({ ...context, issuedAt: Date.now() });
    const token = DELEGATION_TOKEN_PREFIX + crypto.randomBytes(32).toString('base64url');
    const key = this.#hmac(token);
    const entry = { ctx: frozenCtx, revoked: false };
    this.#entries.set(key, entry);
    let closed = false;
    const revoke = () => {
      if (closed) return;
      closed = true;
      entry.revoked = true;
      this.#entries.delete(key);
    };
    return { token, context: frozenCtx, revoke };
  }

  resolveToken(token) {
    if (typeof token !== 'string' || !DELEGATION_TOKEN_RE.test(token)) return null;
    const entry = this.#entries.get(this.#hmac(token));
    if (!entry || entry.revoked) return null;
    return entry.ctx;
  }

  verifyToken(token) {
    const ctx = this.resolveToken(token);
    if (!ctx) {
      throw guardError('DELEGATION_TOKEN_INVALID', '委派令牌无效、已撤销或已失效（禁止重放历史会话令牌）。');
    }
    return ctx;
  }

  revokeAll() {
    for (const entry of this.#entries.values()) {
      entry.revoked = true;
    }
    this.#entries.clear();
  }
}

class WorktreeLockRegistry {
  #leases = new Map();
  #externalConflictCheckers = new Set();

  get size() {
    return this.#leases.size;
  }

  registerExternalConflictChecker(checker) {
    if (typeof checker !== 'function') {
      throw guardError('UW_WORKTREE_INVALID', '工作树冲突检查器必须是函数。');
    }
    this.#externalConflictCheckers.add(checker);
    return () => {
      this.#externalConflictCheckers.delete(checker);
    };
  }

  unregisterExternalConflictChecker(checker) {
    return this.#externalConflictCheckers.delete(checker);
  }

  canonicalize(cwd) {
    return canonicalizePath(cwd);
  }

  overlaps(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
    if (a === b) return true;
    return pathsOverlap(a, b);
  }

  hasOverlap(realCwd, { readOnly = false, excludeOwnerId = null } = {}) {
    if (readOnly) return false;
    const target = this.canonicalize(realCwd);
    for (const lease of this.#leases.values()) {
      if (lease.readOnly) continue;
      if (excludeOwnerId && lease.ownerId === excludeOwnerId) continue;
      if (this.overlaps(lease.realCwd, target)) return true;
    }
    for (const checker of this.#externalConflictCheckers) {
      if (checker({ realCwd: target, excludeOwnerId })) return true;
    }
    return false;
  }

  assertAvailable({ realCwd, cwd, rootId = null, threadId = null, readOnly = false, excludeOwnerId = null } = {}) {
    if (readOnly) return;
    const target = this.canonicalize(realCwd || cwd);
    for (const lease of this.#leases.values()) {
      if (lease.readOnly) continue;
      if (excludeOwnerId && lease.ownerId === excludeOwnerId) continue;
      if (this.overlaps(lease.realCwd, target)) {
        throw guardError(
          'UW_WORKTREE_BUSY',
          '工作目录有正在执行或结果未知的任务，请等待核对或使用独立工作树。',
          { realCwd: target, rootId, threadId, conflictingOwnerId: lease.ownerId, conflictingThreadId: lease.threadId }
        );
      }
    }
    for (const checker of this.#externalConflictCheckers) {
      const conflict = checker({ realCwd: target, rootId, threadId, excludeOwnerId });
      if (conflict) {
        const detail = typeof conflict === 'object' ? conflict : {};
        throw guardError(
          'UW_WORKTREE_BUSY',
          '工作目录有正在执行或结果未知的任务，请等待核对或使用独立工作树。',
          {
            realCwd: target,
            rootId,
            threadId,
            conflictingOwnerId: detail.ownerId || null,
            conflictingThreadId: detail.threadId || null,
          }
        );
      }
    }
  }

  acquire({ realCwd, cwd, rootId = null, ownerKind = 'run', ownerId = crypto.randomUUID(), threadId = null, readOnly = false, excludeOwnerId = null } = {}) {
    const target = this.canonicalize(realCwd || cwd);
    const leaseId = 'wtlock_' + crypto.randomUUID();
    if (readOnly) {
      return { leaseId, realCwd: target, rootId, ownerKind, ownerId, threadId, readOnly: true, release() {} };
    }
    this.assertAvailable({ realCwd: target, rootId, threadId, readOnly: false, excludeOwnerId });
    const lease = {
      leaseId,
      realCwd: target,
      rootId: rootId || null,
      ownerKind,
      ownerId,
      threadId: threadId || null,
      readOnly: false,
      acquiredAt: Date.now(),
    };
    this.#leases.set(leaseId, lease);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.#leases.delete(leaseId);
    };
    return { ...lease, release };
  }

  list() {
    return [...this.#leases.values()].map(lease => ({ ...lease }));
  }
}

function sanitizeMcpServerForIdentity(server) {
  if (!server || typeof server !== 'object' || Array.isArray(server)) return server;
  const env = Array.isArray(server.env)
    ? server.env
      .filter(entry => entry && typeof entry.name === 'string' && !VOLATILE_OPENBOT_MCP_ENV.has(entry.name))
      .map(entry => ({ name: entry.name, value: entry.value }))
      .sort((a, b) => a.name.localeCompare(b.name))
    : [];
  return {
    name: server.name,
    command: server.command,
    args: Array.isArray(server.args) ? [...server.args] : [],
    env,
  };
}

function stableOpenBotMcpIdentity(server, sessionIdentity = null) {
  const sanitized = sanitizeMcpServerForIdentity(server);
  if (sessionIdentity && typeof sessionIdentity === 'object' && !Array.isArray(sessionIdentity)) {
    const {
      token: _t,
      delegationToken: _dt,
      port: _p,
      ephemeralPort: _ep,
      cliBridgePort: _cbp,
      bridgePort: _bp,
      ...rest
    } = sessionIdentity;
    const stableMeta = Object.fromEntries(
      Object.keys(rest).sort().map(key => [key, rest[key]])
    );
    return { ...sanitized, sessionIdentity: stableMeta };
  }
  return sanitized;
}

function createOpenBotMcpServerConfig({
  userDataDir,
  delegationToken,
  command = process.execPath,
  mcpBinPath,
  electronRunAsNode = false,
  extraEnv = [],
} = {}) {
  if (typeof userDataDir !== 'string' || !path.isAbsolute(userDataDir)) {
    throw guardError('BAD_AGENT_MCP_CONFIG', 'openbot_mcp 需要绝对路径 userDataDir。');
  }
  if (typeof command !== 'string' || !path.isAbsolute(command)) {
    throw guardError('BAD_AGENT_MCP_CONFIG', 'openbot_mcp 需要绝对路径执行器。');
  }
  if (typeof mcpBinPath !== 'string' || !mcpBinPath.trim()) {
    throw guardError('BAD_AGENT_MCP_CONFIG', 'openbot_mcp 缺少入口脚本路径。');
  }
  const envMap = new Map();
  envMap.set('OPENBOT_USER_DATA', userDataDir);
  if (typeof delegationToken === 'string' && delegationToken) {
    envMap.set('OPENBOT_DELEGATION_TOKEN', delegationToken);
  }
  if (electronRunAsNode) {
    envMap.set('ELECTRON_RUN_AS_NODE', '1');
  }
  if (Array.isArray(extraEnv)) {
    for (const item of extraEnv) {
      if (item && typeof item.name === 'string' && typeof item.value === 'string') {
        envMap.set(item.name, item.value);
      }
    }
  }
  const env = [...envMap.entries()]
    .map(([name, value]) => ({ name, value }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return {
    name: 'openbot_mcp',
    command,
    args: [mcpBinPath],
    env,
  };
}

function createOpenBotMcpLease({
  delegationRegistry,
  spaceId = 'personal',
  thread,
  bot = null,
  runId = null,
  cwd = null,
  descriptor = null,
  parentNativeThreadId = null,
  chain = null,
  userDataDir,
  command = process.execPath,
  mcpBinPath,
  electronRunAsNode = false,
} = {}) {
  if (!delegationRegistry || typeof delegationRegistry.issueToken !== 'function') {
    throw guardError('DELEGATION_REGISTRY_INVALID', '缺少有效的 DelegationRegistry。');
  }
  if (!thread || typeof thread.id !== 'string' || !thread.id) {
    throw guardError('DELEGATION_INVALID_NODE', 'openbot_mcp 租约需要有效的宿主会话。');
  }
  let effectiveChain;
  if (Array.isArray(chain) && chain.length) {
    effectiveChain = normalizeDelegationChain(chain);
  } else {
    const base = normalizeDelegationChain(Array.isArray(thread.delegationChain) ? thread.delegationChain : []);
    const tail = base[base.length - 1];
    const currentNode = normalizeDelegationNode({
      kind: 'session',
      id: thread.id,
      ...(descriptor?.adapterId ? { adapterId: descriptor.adapterId } : {}),
      ...(thread.rootId ? { rootId: thread.rootId } : {}),
      ...(cwd ? { cwd } : {}),
    });
    if (tail && tail.id === thread.id && SESSION_LIKE_KINDS.has(tail.kind)) {
      effectiveChain = base;
    } else {
      effectiveChain = Object.freeze([...base, currentNode]);
    }
  }
  const issued = delegationRegistry.issueToken({
    spaceId,
    parentThreadId: thread.id,
    parentNativeThreadId,
    parentRunId: runId,
    rootId: thread.rootId || null,
    cwd,
    originBotId: bot?.id || null,
    originAdapterId: descriptor?.adapterId || null,
    chain: effectiveChain,
    depth: effectiveChain.length,
  });
  const serverConfig = createOpenBotMcpServerConfig({
    userDataDir,
    delegationToken: issued.token,
    command,
    mcpBinPath,
    electronRunAsNode,
  });
  const chainDigest = crypto.createHash('sha256').update(JSON.stringify(effectiveChain)).digest('hex');
  const sessionIdentity = Object.freeze({
    capability: 'openbot-mcp-v1',
    spaceId,
    threadId: thread.id,
    rootId: thread.rootId || null,
    adapterId: descriptor?.adapterId || null,
    chainDigest,
  });
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    issued.revoke();
  };
  return {
    mcpServers: [serverConfig],
    sessionIdentity,
    token: issued.token,
    chain: effectiveChain,
    close,
  };
}

module.exports = {
  MAX_DELEGATION_DEPTH,
  DELEGATION_TOKEN_PREFIX,
  DELEGATION_TOKEN_RE,
  VOLATILE_OPENBOT_MCP_ENV,
  DelegationRegistry,
  WorktreeLockRegistry,
  canonicalizePath,
  pathsOverlap,
  assertCanDelegate,
  normalizeDelegationNode,
  normalizeDelegationChain,
  getActiveDelegationContext,
  runWithDelegationContext,
  sanitizeMcpServerForIdentity,
  stableOpenBotMcpIdentity,
  createOpenBotMcpServerConfig,
  createOpenBotMcpLease,
};
