'use strict';

// Owner CLI bridge: lets the local `openbot` command dispatch real text tasks
// to available desktop Bots over loopback with a private token file. Same
// execution policy as the published external service — text-only facade, no
// tools, no native CLI/ACP agents — but the desktop owner needs no
// publication/grant ceremony. Tasks run through the Bot's saved executor
// binding (dsh by default) and its configured provider API.
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const { timingSafeEqual } = require('node:crypto');
const { writeJson, validBotId } = require('./persistence');
const { agentDelegationText } = require('./task-delegation-tree');
const { slugifySkill } = require('./bot-skill-registry');
const { digest, resolveOwnerKind, ROUTER_VERSION } = require('./bot-service-contract');
const {
  MAX_DELEGATION_DEPTH,
  assertCanDelegate,
  normalizeDelegationChain,
  runWithDelegationContext,
} = require('./delegation-guard');

const BODY_LIMIT = 64 * 1024;
const TEXT_LIMIT = 20000;
const MAX_JOBS = 200;
const ACTIVE = new Set(['queued', 'running']);
const TERMINAL = new Set(['completed', 'failed', 'canceled', 'unknown']);
const EXTERNAL_EVENT_STATUSES = new Set(['running', 'completed', 'failed', 'canceled']);
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const plain = value => value && typeof value === 'object' && !Array.isArray(value);
const WORKBENCH_INPUT = ['requestId', 'botId', 'workbenchRevision', 'panelId', 'actionId', 'arguments'];

function sanitizeExternalPreview(raw) {
  if (typeof raw !== 'string') return '';
  let cleaned = raw
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:obcli|obdel|obmcb|sk|ghp|gho|glpat)_[A-Za-z0-9_-]{6,}\b/gi, '[REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{10,}\b/gi, '[REDACTED]')
    .replace(/\bAIza[A-Za-z0-9_-]{12,}\b/g, '[REDACTED]')
    .replace(/\b(api[_-]?key|token|secret|password|authorization)\s*[:=]\s*\S+/gi, '$1=[REDACTED]')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (cleaned.length > 120) cleaned = cleaned.slice(0, 117) + '...';
  return cleaned;
}

function summarizeBotCapabilities(bot) {
  const title = typeof bot?.title === 'string' ? bot.title.trim().slice(0, 80) : '';
  const persona = typeof bot?.persona === 'string' ? bot.persona : '';
  const forgeBlockMatch = persona.match(/<!--\s*BOT-FORGE:BEGIN\s+[^>]+-->([\s\S]*?)<!--\s*BOT-FORGE:END\s+[^>]+-->/);
  const routeMatch = forgeBlockMatch
    ? forgeBlockMatch[1].match(/(?:^|\n)\s*职责路由[：:]\s*([^\n]+)/)
    : null;
  const capabilitySummary = routeMatch
    ? routeMatch[1].replace(/\s+/g, ' ').trim().slice(0, 180)
    : title;

  const disabledSlugs = new Set(
    (Array.isArray(bot?.disabledSkillIds) ? bot.disabledSkillIds : [])
      .map(x => slugifySkill(String(x || '')))
      .filter(Boolean)
  );
  const rawSkills = Array.isArray(bot?.skills) ? bot.skills : [];
  const enabledSkills = [];
  for (const s of rawSkills) {
    if (!s || typeof s !== 'object') continue;
    const rawSlug = String(s.slug || s.id || s.name || '').trim();
    if (!rawSlug) continue;
    const slug = slugifySkill(rawSlug);
    if (disabledSlugs.has(slug)) continue;
    enabledSkills.push({
      id: String(s.id || slug),
      slug,
      name: String(s.name || slug).trim().slice(0, 40),
      summary: String(s.desc || s.description || '').replace(/\s+/g, ' ').trim().slice(0, 120)
    });
  }
  return {
    title,
    capabilitySummary,
    skillCount: enabledSkills.length,
    skills: enabledSkills.slice(0, 16)
  };
}
const SUBAGENT_NAMESPACE = 'cli-subagent';
const OWNER_SCOPE = 'local:desktop-owner';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SUBAGENT_ID = /^clitask_[0-9a-f]{64}$/;
const SUBAGENT_STATUS = { done: 'completed', interrupted: 'unknown' };

function subagentId(requestId) {
  return 'clitask_' + digest([SUBAGENT_NAMESPACE, OWNER_SCOPE, requestId]);
}

function isStudioThreadId(value) {
  return typeof value === 'string' &&
    /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(value) &&
    !value.startsWith('codex-source-');
}

function subagentParent(conversationId, task = null) {
  const match = /^(codex-source-[0-9a-f]{32}):thread:([0-9a-f-]{36})$/.exec(conversationId || '');
  if (match && UUID.test(match[2])) {
    return { provider: 'codex', sourceId: match[1], threadId: conversationId, nativeThreadId: match[2] };
  }
  if (isStudioThreadId(conversationId)) {
    const nativeThreadId = task?.parentNativeThreadId || task?.acceptedCommand?.parentNativeThreadId || null;
    return { provider: 'studio', sourceId: null, threadId: conversationId, nativeThreadId };
  }
  return null;
}

function normalizeQueryIds(threadIdOrQuery) {
  const raw = Array.isArray(threadIdOrQuery)
    ? threadIdOrQuery
    : threadIdOrQuery && typeof threadIdOrQuery === 'object'
      ? [threadIdOrQuery.threadId, ...(Array.isArray(threadIdOrQuery.aliases) ? threadIdOrQuery.aliases : [])]
      : [threadIdOrQuery];
  const valid = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !item) continue;
    if (subagentParent(item) || UUID.test(item)) {
      if (!valid.includes(item)) valid.push(item);
    }
  }
  return valid;
}

function taskMatchesThreadIds(task, targetIds) {
  if (!task || task.acceptedCommand?.ownerNamespace !== SUBAGENT_NAMESPACE || !targetIds.length) return false;
  const parent = subagentParent(task.conversationId, task);
  const candidates = [
    task.conversationId,
    task.studioThreadId,
    task.acceptedCommand?.studioThreadId,
    task.parentNativeThreadId,
    task.acceptedCommand?.parentNativeThreadId,
    parent?.nativeThreadId,
  ].filter(Boolean);
  return candidates.some(candidate => targetIds.includes(candidate));
}

function privateDirectory(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || (stat.mode & 0o077)) fail('PRIVATE_STATE_REQUIRED', '桥目录必须仅当前用户可访问。');
}

function loadJournal(file) {
  if (!fs.existsSync(file)) return [];
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || (stat.mode & 0o077) || stat.size > 1024 * 1024) fail('PRIVATE_STATE_REQUIRED', '任务日志权限不安全，请删除后重试。');
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  const jobs = [];
  for (const line of lines.slice(-MAX_JOBS)) {
    try { const value = JSON.parse(line); if (plain(value) && typeof value.id === 'string') jobs.push(value); } catch (_) {}
  }
  return jobs;
}

class CliBridge {
  constructor(options = {}) {
    const home = options.home;
    if (!path.isAbsolute(home) || typeof options.getState !== 'function' || !options.config) fail('INVALID_HOST', 'CLI 桥需要可信宿主。');
    if (options.availabilityForBot && typeof options.availabilityForBot !== 'function') fail('INVALID_HOST', '可用性检查需要函数。');
    this.home = path.join(home, 'cli-bridge');
    this.getState = options.getState; this.config = options.config;
    this.availabilityForBot = options.availabilityForBot || (() => '');
    this.observeExecution = options.observeExecution || ((_options, execute) => execute());
    this.resolveCodexParent = options.resolveCodexParent || (async () => null);
    this.resolveStudioThreadByNativeId = typeof options.resolveStudioThreadByNativeId === 'function'
      ? options.resolveStudioThreadByNativeId
      : (typeof options.resolveDelegationChain === 'function' ? options.resolveDelegationChain : null);
    this.delegationRegistry = options.delegationRegistry || null;
    this.onSubagentChanged = typeof options.onSubagentChanged === 'function' ? options.onSubagentChanged : () => {};
    this.onExternalTaskEvent = typeof options.onExternalTaskEvent === 'function' ? options.onExternalTaskEvent : () => {};
    this.lastExternalTaskStatus = new Map();
    this.maxDelegationDepth = Number.isInteger(options.maxDelegationDepth) && options.maxDelegationDepth > 0
      ? options.maxDelegationDepth : MAX_DELEGATION_DEPTH;
    this.assertOpen = options.assertOpen || (() => {});
    this.beforeMutation = options.beforeMutation || (() => {});
    this.loadExecutor = options.loadExecutor || (() => require('./external-executor').ExternalExecutor);
    this.appVersion = options.appVersion || (() => 'unknown');
    // Optional bridge into the published bot-service token system: a function
    // returning [{grantId, botId, scopes, tokenHash}]. Grant tokens are then
    // accepted with exactly their recorded scopes and Bot visibility.
    if (options.grantAuthorizations !== undefined && typeof options.grantAuthorizations !== 'function') fail('INVALID_HOST', 'grantAuthorizations 需要函数。');
    if (options.benchmarkAction !== undefined && typeof options.benchmarkAction !== 'function') fail('INVALID_HOST', 'benchmarkAction 需要函数。');
    this.nativeAdapter = options.nativeAdapter || null;
    this.publicationAdmin = options.publicationAdmin;
    this.benchmarkAction = options.benchmarkAction || null;
    this.workbench = options.workbench || null;
    this.feedbackProposals = options.feedbackProposals || null;
    this.mikaMcp = options.mikaMcp || null;
    this.mikaTaskProgress = new Map();
    this._mikaCallbackToken = null;
    this.knowledge = options.knowledge;
    this.grantAuthorizations = options.grantAuthorizations || (() => []);
    this.delegatedReadHost = options.delegatedReadHost || null;
    this.maxConcurrent = Number.isInteger(options.maxConcurrent) && options.maxConcurrent > 0 ? Math.min(options.maxConcurrent, 8) : 2;
    this.tokenFile = path.join(this.home, 'token');
    this.endpointFile = path.join(this.home, 'endpoint.json');
    this.journalFile = path.join(this.home, 'jobs.jsonl');
    this.jobs = new Map();
    this.activeSyncJobs = new Set();
    this.server = null; this.executor = null; this.closing = false;
    for (const job of loadJournal(this.journalFile)) {
      // A task that was still running when the app stopped has an unknown
      // outcome: report it honestly and never re-run it automatically.
      if (ACTIVE.has(job.status)) this.jobs.set(job.id, { ...job, status: 'unknown', errorCode: 'CLI_RESTART_UNKNOWN', updatedAt: Date.now() });
      else this.jobs.set(job.id, job);
    }
  }

  get mikaCallbackToken() {
    return this._mikaCallbackToken;
  }

  ready() {
    if (this.closing) fail('SERVICE_CLOSED', 'CLI 桥已关闭。');
    this.assertOpen();
  }

  availabilityOf(bot) {
    try { return this.availabilityForBot(bot) || ''; }
    catch (_) { return 'MODEL_UNCONFIGURED'; }
  }

  isMikaBot(bot) {
    try { return Boolean(bot && this.mikaMcp && typeof this.mikaMcp.isBot === 'function' && this.mikaMcp.isBot(bot)); }
    catch (_) { return false; }
  }

  bots(principal = { kind: 'owner' }) {
    return (this.getState().bots || []).flatMap(bot => {
      const mika = this.isMikaBot(bot);
      if (mika && principal.kind !== 'owner') return [];
      const caps = summarizeBotCapabilities(bot);
      const reason = mika ? null : (this.availabilityOf(bot) || null);
      const textAvailable = mika ? true : !reason;
      const workspaceAvailable = !mika && principal.kind === 'owner' && this.nativeAdapter?.available(bot) === true;
      return [{
        id: bot.id,
        name: bot.name || bot.id,
        title: caps.title,
        capabilitySummary: caps.capabilitySummary,
        skillCount: caps.skillCount,
        skills: caps.skills,
        harness: mika ? 'mika-mcp' : (bot.harness || ''),
        model: bot.model || '',
        providerId: bot.providerId || '',
        agentId: bot.agent?.id || null,
        nativeModel: bot.agent?.model || '',
        executionLocation: bot.executionLocation || 'local',
        ...(mika ? { phoneMode: 'mika-mcp' } : {}),
        textAvailable,
        workspaceAvailable,
        available: textAvailable || workspaceAvailable,
        reason,
        workspacePolicy: principal.kind === 'owner' ? 'owner-only; existing directory; saved native model; preflight required' : 'text-only; native workspace unavailable',
        workspaceSessionMode: principal.kind === 'owner' && bot.agent?.id ? (bot.workspaceBinding ? 'existing-workspace-lane' : 'oneshot') : null
      }];
    });
  }

  resolveBot(reference) {
    if (typeof reference !== 'string' || !reference.trim()) fail('INVALID_ARGUMENT', '请用 -b 指定 Bot 名称或 ID。');
    const wanted = reference.trim();
    const bots = this.bots();
    const byId = bots.find(bot => bot.id === wanted);
    if (byId) return byId;
    const byName = bots.filter(bot => bot.name === wanted);
    if (byName.length === 1) return byName[0];
    const loose = bots.filter(bot => bot.name.toLowerCase() === wanted.toLowerCase());
    if (loose.length === 1) return loose[0];
    fail('BOT_NOT_FOUND', `没有找到 Bot “${wanted}”。用 openbot bots 查看可用列表。`);
  }

  requireBot(reference, principal = { kind: 'owner' }) {
    const entry = this.resolveBot(reference);
    const live = this.getState().bots?.find(bot => bot.id === entry.id);
    if (!live) fail('BOT_NOT_FOUND', 'Bot 已不存在，请重新选择。');
    if (this.isMikaBot(live)) {
      if (principal.kind !== 'owner') fail('CLI_SCOPE_DENIED', '手机控制 Bot 仅允许本机 owner 调用。');
      return live;
    }
    const reason = this.availabilityOf(live);
    if (reason) fail(reason, `该 Bot 当前不能经 CLI 执行（${reason}）。`);
    return live;
  }

  journal(job) {
    try {
      fs.mkdirSync(this.home, { recursive: true, mode: 0o700 });
      fs.appendFileSync(this.journalFile, JSON.stringify({ id: job.id, botId: job.botId, botName: job.botName,
        status: job.status, createdAt: job.createdAt, updatedAt: job.updatedAt, errorCode: job.errorCode || null }) + '\n', { mode: 0o600 });
    } catch (_) { this.journalError = true; }
  }

  snapshot(job) {
    const { controller, ...view } = job;
    return view;
  }

  async resolveDelegationInput({ principal, parentThreadId, delegationToken } = {}) {
    if (delegationToken !== undefined) {
      if (principal?.kind !== 'owner') {
        throw Object.assign(new Error('委派令牌仅允许本机 owner 通道使用。'), { code: 'CLI_SCOPE_DENIED', httpStatus: 403 });
      }
      if (!this.delegationRegistry) {
        fail('DELEGATION_TOKEN_INVALID', '宿主未启用委派令牌验证。');
      }
      const tokenCtx = this.delegationRegistry.resolveToken(delegationToken);
      if (!tokenCtx) {
        fail('DELEGATION_TOKEN_INVALID', '委派令牌无效、已撤销或已失效（禁止重放历史会话令牌）。');
      }
      if (parentThreadId !== undefined) {
        if (tokenCtx.parentNativeThreadId) {
          if (parentThreadId !== tokenCtx.parentNativeThreadId && parentThreadId !== tokenCtx.parentThreadId) {
            fail('DELEGATION_PARENT_MISMATCH', '父会话标识与委派令牌不匹配。');
          }
        } else if (parentThreadId !== tokenCtx.parentThreadId) {
          if (tokenCtx.originAdapterId && tokenCtx.originAdapterId !== 'codex') {
            fail('DELEGATION_PARENT_MISMATCH', '父会话标识与委派令牌不匹配。');
          }
          let linked = null;
          if (this.resolveStudioThreadByNativeId) {
            try { linked = await this.resolveStudioThreadByNativeId(parentThreadId); } catch (_) { linked = null; }
          }
          if (!linked || linked.studioThreadId !== tokenCtx.parentThreadId) {
            fail('DELEGATION_PARENT_MISMATCH', '父会话标识与委派令牌不匹配。');
          }
        }
      }
      return {
        source: 'token',
        tokenCtx,
        baseChain: normalizeDelegationChain(tokenCtx.chain || []),
        parent: null,
        studioThreadId: tokenCtx.parentThreadId || null,
        parentNativeThreadId: tokenCtx.parentNativeThreadId || (parentThreadId && parentThreadId !== tokenCtx.parentThreadId ? parentThreadId : null),
        rootId: tokenCtx.rootId || null,
        cwd: tokenCtx.cwd || null,
      };
    }
    if (!parentThreadId) {
      return {
        source: 'none',
        tokenCtx: null,
        baseChain: Object.freeze([]),
        parent: null,
        studioThreadId: null,
        parentNativeThreadId: null,
        rootId: null,
        cwd: null,
      };
    }
    let parent = null;
    {
      let timeout;
      try {
        parent = await Promise.race([
          Promise.resolve().then(() => this.resolveCodexParent(parentThreadId)),
          new Promise(resolve => { timeout = setTimeout(() => resolve(null), 4000); }),
        ]);
      } catch (_) { /* The receipt remains usable when history cannot verify the source. */ }
      finally { clearTimeout(timeout); }
    }
    let linked = null;
    if (this.resolveStudioThreadByNativeId) {
      let timeout;
      try {
        linked = await Promise.race([
          Promise.resolve().then(() => this.resolveStudioThreadByNativeId(parentThreadId)),
          new Promise(resolve => { timeout = setTimeout(() => resolve(null), 4000); }),
        ]);
      } catch (_) { linked = null; }
      finally { clearTimeout(timeout); }
    }
    const studioInfo = linked || (parent && (parent.studioThreadId || parent.delegationChain) ? parent : null);
    const studioCwd = studioInfo?.cwd || null;
    let baseChain = Object.freeze([]);
    if (Array.isArray(studioInfo?.delegationChain) && studioInfo.delegationChain.length) {
      const persisted = normalizeDelegationChain(studioInfo.delegationChain);
      const studioId = studioInfo.studioThreadId || parent?.threadId || null;
      const tail = persisted[persisted.length - 1];
      if (studioId && !(tail && tail.id === studioId && ['session', 'thread'].includes(tail.kind))) {
        baseChain = normalizeDelegationChain([
          ...persisted,
          {
            kind: 'session',
            id: studioId,
            adapterId: studioInfo.adapterId || 'codex',
            ...(studioInfo.rootId ? { rootId: studioInfo.rootId } : {}),
            ...(studioCwd ? { cwd: studioCwd } : {}),
            nativeThreadId: parentThreadId,
          },
        ]);
      } else {
        baseChain = persisted;
      }
    } else if (parent?.threadId) {
      baseChain = normalizeDelegationChain([{
        kind: 'session',
        id: parent.threadId,
        adapterId: 'codex',
        nativeThreadId: parent.nativeThreadId || parentThreadId,
      }]);
    }
    const tailNode = baseChain[baseChain.length - 1];
    return {
      source: 'native-thread',
      tokenCtx: null,
      baseChain,
      parent,
      studioThreadId: studioInfo?.studioThreadId || null,
      parentNativeThreadId: parent?.nativeThreadId || parentThreadId || null,
      rootId: studioInfo?.rootId || tailNode?.rootId || null,
      cwd: studioCwd || tailNode?.cwd || null,
    };
  }

  emitExternalTaskEvent(task, rawPreview = '') {
    if (!task || typeof task !== 'object') return;
    const status = String(task.status || '');
    if (!EXTERNAL_EVENT_STATUSES.has(status)) return;
    const id = String(task.id || '');
    if (!id) return;
    if (this.lastExternalTaskStatus.get(id) === status) return;
    this.lastExternalTaskStatus.set(id, status);
    if (this.lastExternalTaskStatus.size > MAX_JOBS * 2) {
      const oldestKey = this.lastExternalTaskStatus.keys().next().value;
      if (oldestKey !== undefined) this.lastExternalTaskStatus.delete(oldestKey);
    }
    const payload = {
      id,
      botId: String(task.botId || ''),
      botName: String(task.botName || task.botId || ''),
      status,
      errorCode: task.errorCode || null,
      createdAt: Number.isFinite(task.createdAt) ? task.createdAt : Date.now(),
      updatedAt: Number.isFinite(task.updatedAt) ? task.updatedAt : Date.now(),
      preview: sanitizeExternalPreview(rawPreview),
    };
    try {
      this.onExternalTaskEvent(payload);
    } catch (_) {}
  }

  emitSubagentChanged(task) {
    if (!task || task.acceptedCommand?.ownerNamespace !== SUBAGENT_NAMESPACE) return;
    const snap = this.subagentSnapshot(task);
    const threadId = task.studioThreadId || task.acceptedCommand?.studioThreadId || snap.parent?.threadId || task.conversationId || null;
    const nativeThreadId = snap.parent?.nativeThreadId || task.parentNativeThreadId || task.acceptedCommand?.parentNativeThreadId || null;
    try {
      this.onSubagentChanged({
        spaceId: 'personal',
        source: 'subagent',
        threadId,
        nativeThreadId,
        taskId: snap.id,
        requestId: snap.requestId,
        botId: snap.botId,
        status: snap.status,
        task: snap,
      });
    } catch (_) {}
    const previewSource = snap.status === 'completed'
      ? (snap.result?.text || task.title || task.prompt || '')
      : (['failed', 'canceled'].includes(snap.status)
        ? (task.errorMessage || snap.errorCode || task.title || '')
        : (task.title || task.prompt || ''));
    this.emitExternalTaskEvent(snap, previewSource);
  }

  async dispatch({ bot, text, workspace, requestId, parentThreadId }, principal = { kind: 'owner' }, { delegationToken, codexThreadId } = {}) {
    this.ready();
    if ((requestId !== undefined || parentThreadId !== undefined || codexThreadId !== undefined) && principal.kind !== 'owner') {
      throw Object.assign(new Error('异步子任务仅可从本机 owner 入口派发。'), { code: 'CLI_SCOPE_DENIED', httpStatus: 403 });
    }
    this.requireScope(principal, 'bot:invoke');
    if (codexThreadId !== undefined && (typeof codexThreadId !== 'string' || !UUID.test(codexThreadId))) {
      fail('INVALID_ARGUMENT', 'Codex 会话标识格式无效。');
    }
    if (requestId !== undefined || parentThreadId !== undefined) {
      if (typeof requestId !== 'string' || !REQUEST_ID.test(requestId) || workspace !== undefined ||
          (parentThreadId !== undefined && (typeof parentThreadId !== 'string' || !UUID.test(parentThreadId)))) {
        fail('INVALID_ARGUMENT', '异步任务需要 UUID v4 请求 ID，可选有效 Codex 会话 ID，且仅支持文字。');
      }
      if (parentThreadId !== undefined && codexThreadId !== undefined && parentThreadId !== codexThreadId) {
        fail('DELEGATION_PARENT_MISMATCH', '父会话标识与宿主会话标识不匹配。');
      }
      return this.dispatchSubagent({ bot, text, requestId, parentThreadId: parentThreadId || codexThreadId }, principal, { delegationToken });
    }
    const delegationInfo = await this.resolveDelegationInput({ principal, parentThreadId: codexThreadId, delegationToken });
    // Visibility first: a grant principal must not learn anything about bots
    // outside its publication, including why they are unavailable.
    const entry = this.resolveBot(bot);
    this.requireOwnBot(principal, entry.id);
    if (workspace !== undefined) {
      if (principal.kind !== 'owner') fail('CLI_SCOPE_DENIED', '工程派单只允许本机 owner。');
      if (!this.nativeAdapter) fail('CLI_NATIVE_UNAVAILABLE', '原生工程入口尚未接线。');
      this.beforeMutation();
      return this.nativeAdapter.submit({ botId: entry.id, text, workspace }, principal);
    }
    const live = this.requireBot(bot, principal);
    if (typeof text !== 'string' || !text.trim()) fail('INVALID_ARGUMENT', '任务内容不能为空。');
    if (text.length > TEXT_LIMIT) fail('INVALID_ARGUMENT', `任务内容最长 ${TEXT_LIMIT} 字符。`);
    const nextChain = assertCanDelegate({
      chain: delegationInfo.baseChain,
      targetNode: { kind: 'bot', id: live.id },
      maxDepth: this.maxDelegationDepth,
    });
    this.beforeMutation();
    const running = this.runningCount();
    if (running >= this.maxConcurrent) fail('CLI_BUSY', `已有 ${running} 个 CLI 任务在执行，请等待完成后再派发。`);
    const id = 'clitask_' + crypto.randomUUID();
    const syncCtx = {
      spaceId: 'personal',
      chain: nextChain,
      depth: nextChain.length,
      parentThreadId: delegationInfo.studioThreadId,
      parentNativeThreadId: delegationInfo.parentNativeThreadId,
      parentRunId: id,
      rootId: delegationInfo.rootId || null,
      cwd: delegationInfo.cwd || null,
      originBotId: live.id,
    };
    const job = { id, botId: live.id, botName: live.name || live.id, status: 'running', createdAt: Date.now(), updatedAt: Date.now(),
      authKind: principal.kind, grantId: principal.grantId || null,
      delegationChain: nextChain, delegationDepth: nextChain.length,
      ...(this.isMikaBot(live) ? { phoneMode: 'mika-mcp' } : {}),
      controller: new AbortController() };
    this.jobs.set(id, job);
    this.journal(job);
    this.emitExternalTaskEvent(job, text);
    const finish = (status, extra = {}) => {
      if (TERMINAL.has(job.status)) return;
      job.status = status; job.updatedAt = Date.now(); Object.assign(job, extra);
      this.journal(job);
      const previewSource = status === 'completed'
        ? (extra?.result?.text || text)
        : (extra?.errorMessage || extra?.errorCode || text);
      this.emitExternalTaskEvent(job, previewSource);
    };
    const guard = () => {
      this.ready();
      const current = this.getState().bots?.find(bot2 => bot2.id === live.id);
      if (!current) fail('BOT_NOT_FOUND', 'Bot 已在执行期间被删除。');
      if (this.isMikaBot(current)) return;
      const reason = this.availabilityOf(current);
      if (reason) fail(reason, 'Bot 的执行配置已改变。');
    };
    const execute = () => this.isMikaBot(live)
      ? this.observeExecution({ id, botId: live.id, signal: job.controller.signal }, () =>
          this.mikaMcp.run({
            botId: live.id,
            text,
            signal: job.controller.signal,
            guard,
            onProgress: progress => {
              job.mika = progress;
              job.updatedAt = Date.now();
            },
          })
        )
      : runWithDelegationContext(syncCtx, () => this.executor.execute({
          id, botId: live.id, messages: [{ role: 'user', text }],
          signal: job.controller.signal, origin: { channel: 'cli' }, guard, delegationContext: syncCtx,
        }));
    let timer = null;
    let resolveEntry;
    const done = new Promise(resolve => { resolveEntry = resolve; });
    const syncEntry = {
      done,
      cancelPending: () => {
        if (!timer) return false;
        clearImmediate(timer);
        timer = null;
        finish('canceled', { errorCode: 'SERVICE_CLOSED', errorMessage: 'CLI 桥已关闭。' });
        this.activeSyncJobs.delete(syncEntry);
        resolveEntry();
        return true;
      },
    };
    this.activeSyncJobs.add(syncEntry);
    timer = setImmediate(() => {
      timer = null;
      if (this.closing || job.controller.signal.aborted) {
        finish('canceled', { errorCode: this.closing ? 'SERVICE_CLOSED' : 'ABORTED', errorMessage: this.closing ? 'CLI 桥已关闭。' : '任务已取消。' });
        this.activeSyncJobs.delete(syncEntry);
        resolveEntry();
        return;
      }
      Promise.resolve().then(() => execute())
        .then(result => finish('completed', {
          result: {
            text: String(result.text || ''),
            usage: result.usage || null,
            ...(result.mikaTaskId ? { mikaTaskId: result.mikaTaskId } : {}),
            ...(result.mikaConversationId ? { mikaConversationId: result.mikaConversationId } : {}),
            ...(result.verified !== undefined && result.verified !== null ? { verified: result.verified } : {}),
          },
        }))
        .catch(error => {
          const status = (error?.outcomeUnknown === true || error?.completionStatus === 'unknown')
            ? 'unknown'
            : (job.controller.signal.aborted ? 'canceled' : 'failed');
          finish(status, { errorCode: error?.code || 'CLI_EXECUTION_ERROR', errorMessage: String(error?.message || error).slice(0, 300) });
        })
        .finally(() => {
          this.activeSyncJobs.delete(syncEntry);
          resolveEntry();
        });
    });
    return this.snapshot(job);
  }

  async dispatchSubagent({ bot, text, requestId, parentThreadId }, principal = { kind: 'owner' }, { delegationToken } = {}) {
    if (typeof bot !== 'string' || !bot.trim() || typeof text !== 'string' || !text.trim() || text.length > TEXT_LIMIT) {
      fail('INVALID_ARGUMENT', '异步任务需要 Bot 和有效的文字指令。');
    }
    // Validate delegation token & parent binding BEFORE checking idempotency so
    // replayed rollout JSONL tokens never return cached receipts.
    const delegationInfo = await this.resolveDelegationInput({ principal, parentThreadId, delegationToken });
    const id = subagentId(requestId);
    const candidateParent = delegationInfo.tokenCtx?.parentRunId;
    const parentTaskId = SUBAGENT_ID.test(candidateParent || '') ? candidateParent : null;
    this.executor.ready();
    const board = this.executor.board;
    if (parentTaskId) {
      const parent = this.subagentTask(parentTaskId, { kind: 'owner' });
      if (parent.botId !== delegationInfo.tokenCtx.originBotId || parent.id === id) fail('DELEGATION_PARENT_MISMATCH', '父任务归属无效。');
    }
    // The request handle is scoped to the owner, even when a retry changes the target.
    const request = { bot: bot.trim(), text, parentThreadId: parentThreadId || null,
      ...(delegationInfo.studioThreadId ? { studioThreadId: delegationInfo.studioThreadId } : {}) };
    const requestDigest = digest(parentTaskId ? { ...request, parentTaskId } : request);
    const existing = () => {
      const task = board.get(id);
      if (!task) return null;
      const accepted = task.acceptedCommand;
      // Older receipts bound the request to its thread and guard chain but did
      // not record a business parent. Replay the original receipt without
      // retroactively attributing it to one of several jobs owned by that Bot.
      const legacyReplay = parentTaskId && !task.parentTaskId &&
        (!task.parentRunId || task.parentRunId === parentTaskId) &&
        accepted?.requestDigest === digest(request) &&
        digest(accepted.delegationChain?.slice(0, -1) || []) === digest(delegationInfo.baseChain);
      if (accepted?.ownerNamespace !== SUBAGENT_NAMESPACE || (accepted.requestDigest !== requestDigest && !legacyReplay)) {
        fail('TASK_REQUEST_CONFLICT', '此请求 ID 已对应其他派单，请使用原参数查询。');
      }
      const receipt = board.findAccepted(accepted);
      if (!receipt || receipt.acceptedRunRef.runId !== id) fail('TASK_ACCEPTANCE_UNKNOWN', '请按原请求 ID 核对受理结果。');
      return this.subagentSnapshot(task);
    };
    const prior = existing();
    if (prior) return prior;
    const live = this.requireBot(bot);
    this.ready();
    const duplicate = existing();
    if (duplicate) return duplicate;
    const nextChain = assertCanDelegate({
      chain: delegationInfo.baseChain,
      targetNode: { kind: 'bot', id: live.id },
      maxDepth: this.maxDelegationDepth,
    });
    this.beforeMutation();
    if (this.runningCount() >= this.maxConcurrent) fail('CLI_BUSY', '本机派单正在执行，请稍后查询或提交。');
    const current = this.requireBot(live.id);
    const delegator = this.getState().bots?.find(entry => entry.id === delegationInfo.tokenCtx?.originBotId);
    const verifiedParent = subagentParent(delegationInfo.parent?.threadId);
    const conversationId = (verifiedParent && verifiedParent.provider === 'codex' && verifiedParent.nativeThreadId === parentThreadId)
      ? verifiedParent.threadId
      : (delegationInfo.studioThreadId || undefined);
    const ownerKind = resolveOwnerKind({ schemaVersion: 1, routerVersion: ROUTER_VERSION, entrypoint: 'taskboard', scopeRef: OWNER_SCOPE, kind: 'submit' });
    const acceptance = board.accept({
      scopeRef: OWNER_SCOPE, logicalTarget: 'bot:' + current.id, ownerNamespace: SUBAGENT_NAMESPACE,
      idempotencyKey: requestId, ownerKind, requestDigest,
      delegationChain: nextChain,
      delegationDepth: nextChain.length,
      ...(delegationInfo.rootId ? { rootId: delegationInfo.rootId } : {}),
      ...(delegationInfo.cwd ? { cwd: delegationInfo.cwd } : {}),
      planHash: digest({ entrypoint: SUBAGENT_NAMESPACE, botId: current.id, providerId: current.providerId || '',
        model: current.model || '', harness: current.harness || '', conversationId: conversationId || null }),
      taskInput: {
        id, botId: current.id, botName: current.name || current.id, title: text,
        instruction: text, prompt: text, requestId,
        ...(parentTaskId ? { parentTaskId } : {}),
        ...(delegator ? { dispatchSource: 'bot', delegatorBotId: delegator.id, delegatorBotName: delegator.name || delegator.id } : {}),
        delegationChain: nextChain,
        delegationDepth: nextChain.length,
        ...(delegationInfo.rootId ? { rootId: delegationInfo.rootId } : {}),
        ...(delegationInfo.cwd ? { delegationCwd: delegationInfo.cwd } : {}),
        ...(conversationId ? { conversationId } : {}),
        ...(delegationInfo.studioThreadId ? { studioThreadId: delegationInfo.studioThreadId } : {}),
        ...(delegationInfo.parentNativeThreadId ? { parentNativeThreadId: delegationInfo.parentNativeThreadId } : {}),
      },
    });
    if (!['accepted', 'duplicate'].includes(acceptance.status)) {
      fail(acceptance.code || 'TASK_ACCEPTANCE_UNKNOWN', '受理未确认，请按原请求 ID 核对。');
    }
    return this.subagentSnapshot(board.get(id));
  }

  subagentSnapshot(task) {
    const chain = task.acceptedCommand?.delegationChain || task.delegationChain || [];
    const depth = Number.isInteger(task.acceptedCommand?.delegationDepth)
      ? task.acceptedCommand.delegationDepth
      : (Number.isInteger(task.delegationDepth) ? task.delegationDepth : chain.length);
    const studioThreadId = task.studioThreadId || task.acceptedCommand?.studioThreadId || null;
    const mikaProgress = this.mikaTaskProgress.get(task.id) || null;
    return { id: task.id, requestId: task.requestId, botId: task.botId, botName: task.botName,
      status: task.resultPending ? 'unknown' : SUBAGENT_STATUS[task.status] || task.status,
      createdAt: task.createdAt, updatedAt: task.endedAt || task.startedAt || task.createdAt,
      parent: subagentParent(task.conversationId, task),
      ...(studioThreadId ? { studioThreadId } : {}),
      delegationChain: chain,
      delegationDepth: depth,
      ...(mikaProgress ? { mika: mikaProgress } : {}),
      ...(!task.resultPending && task.status === 'done' ? { result: { text: task.output } } : {}),
      ...(task.errorCode ? { errorCode: task.errorCode } : {}),
    };
  }

  runningCount() {
    return [...this.jobs.values()].filter(job => ACTIVE.has(job.status)).length +
      (this.executor?.board?.list().filter(task => task.acceptedCommand?.ownerNamespace === SUBAGENT_NAMESPACE && ACTIVE.has(task.status)).length || 0);
  }

  subagentTask(id, principal) {
    const board = principal.kind === 'owner' ? this.executor?.board : null;
    if (board && this.executor.storageWarning) fail('TASK_ACCEPTANCE_UNKNOWN', '任务回执待核对。');
    const task = board?.get(id);
    if (task?.acceptedCommand?.ownerNamespace !== SUBAGENT_NAMESPACE) fail('CLI_TASK_NOT_FOUND', '任务不存在或不属于本机 CLI。');
    if (board.findAccepted(task.acceptedCommand)?.acceptedRunRef.runId !== id) fail('TASK_ACCEPTANCE_UNKNOWN', '任务回执待核对。');
    return task;
  }

  subagentChildren(threadIdOrQuery) {
    const targetIds = normalizeQueryIds(threadIdOrQuery);
    if (!targetIds.length) return [];
    const board = this.executor?.board;
    return (board?.list() || []).filter(task => taskMatchesThreadIds(task, targetIds)).slice(0, 15).map(task => {
      const { result, ...receipt } = this.subagentSnapshot(this.subagentTask(task.id, { kind: 'owner' }));
      return { ...receipt, title: task.title, hasResult: Boolean(result) };
    });
  }

  activeStudioSubagents(threadIds) {
    if (!threadIds.size) return [];
    if (this.executor?.storageWarning) fail('TASK_ACCEPTANCE_UNKNOWN', '子任务回执待核对。');
    const board = this.executor?.board;
    if (!board) return [];
    return board.list().flatMap(task => {
      const command = task.acceptedCommand;
      const threadId = command?.studioThreadId || (isStudioThreadId(task.conversationId) ? task.conversationId : null);
      if (command?.ownerNamespace !== SUBAGENT_NAMESPACE || !threadIds.has(threadId) ||
          !['queued', 'running', 'interrupted'].includes(task.status) && !task.resultPending ||
          board.findAccepted(command)?.acceptedRunRef.runId !== task.id) return [];
      const receipt = this.subagentSnapshot(task);
      return [{ id: receipt.id, threadId, botId: receipt.botId, title: String(task.title || '').slice(0, 240),
        status: receipt.status, createdAt: receipt.createdAt }];
    });
  }

  // Unlike the recent activity strip, a task tree must retain every accepted ID.
  subagentLineage(threadIds) {
    const keys = normalizeQueryIds(threadIds);
    if (!keys.length) return [];
    return (this.executor?.board?.list() || []).filter(task => taskMatchesThreadIds(task, keys)).map(task => {
      const row = this.subagentTask(task.id, { kind: 'owner' });
      const chain = row.acceptedCommand.delegationChain || row.delegationChain || [];
      const parentTaskId = SUBAGENT_ID.test(row.parentTaskId || '') ? row.parentTaskId : null;
      return { id: row.id, botId: row.botId, botName: row.botName, title: row.title,
        status: row.resultPending ? 'unknown' : SUBAGENT_STATUS[row.status] || row.status,
        studioThreadId: row.studioThreadId || row.acceptedCommand.studioThreadId || null,
        conversationId: row.conversationId || null, parentNativeThreadId: row.parentNativeThreadId || null,
        parentTaskId, unresolvedParent: !parentTaskId && chain.at(-2)?.kind === 'bot' };
    });
  }

  agentDelegationSummary(task) {
    const receiptRef = row => ({ id: row.id, botName: row.botName, status: row.resultPending ? 'unknown' : SUBAGENT_STATUS[row.status] || row.status });
    const receipts = this.executor.board;
    const getReceipt = id => receipts.get(id)?.acceptedCommand?.ownerNamespace === SUBAGENT_NAMESPACE
      ? this.subagentTask(id, { kind: 'owner' }) : null;
    const parentTask = task.parentTaskId && getReceipt(task.parentTaskId);
    const thread = subagentParent(task.studioThreadId || task.conversationId, task);
    const chain = task.acceptedCommand?.delegationChain || [];
    const parent = parentTask ? receiptRef(parentTask) : (!task.parentTaskId && chain.at(-2)?.kind !== 'bot' && thread
      ? { id: thread.threadId, botName: task.delegatorBotName || (thread.provider === 'codex' ? 'Codex' : '上级会话') } : null);
    const directChildren = receipts.list().filter(row => row.parentTaskId === task.id)
      .map(row => getReceipt(row.id)).filter(Boolean).map(receiptRef);
    return agentDelegationText({ current: task, parent, directChildren });
  }

  subagentChild(threadIdOrQuery, taskId) {
    const task = this.subagentTask(taskId, { kind: 'owner' });
    const targetIds = normalizeQueryIds(threadIdOrQuery);
    if (!targetIds.length || !taskMatchesThreadIds(task, targetIds)) fail('CLI_TASK_NOT_FOUND', '此会话没有对应任务。');
    return { ...this.subagentSnapshot(task), title: task.title };
  }

  task(id, principal = { kind: 'owner' }) {
    this.requireScope(principal, 'bot:read');
    if (SUBAGENT_ID.test(id)) return this.subagentSnapshot(this.subagentTask(id, principal));
    if (this.nativeAdapter?.owns(id)) return this.nativeAdapter.get(id, principal);
    const job = this.jobs.get(id);
    if (!job) fail('CLI_TASK_NOT_FOUND', '任务不存在或不属于本机 CLI。');
    this.requireOwnBot(principal, job.botId);
    return this.snapshot(job);
  }

  tasks({ bot, status, limit } = {}, principal = { kind: 'owner' }) {
    this.requireScope(principal, 'bot:read');
    const subagents = principal.kind === 'owner' ? this.executor?.board?.list()
      .filter(task => task.acceptedCommand?.ownerNamespace === SUBAGENT_NAMESPACE)
      .map(task => this.subagentSnapshot(task)) || [] : [];
    let list = [...this.jobs.values(), ...subagents, ...(principal.kind === 'owner' && this.nativeAdapter ? this.nativeAdapter.list(principal) : [])]
      .sort((a, b) => b.createdAt - a.createdAt);
    if (principal.kind === 'grant') list = list.filter(job => job.botId === principal.botId);
    if (bot) { const entry = this.resolveBot(bot); list = list.filter(job => job.botId === entry.id); }
    if (status) { if (!TERMINAL.has(status) && !ACTIVE.has(status)) fail('INVALID_ARGUMENT', 'status 过滤无效。'); list = list.filter(job => job.status === status); }
    const bounded = Number.isInteger(limit) && limit > 0 ? Math.min(limit, MAX_JOBS) : 20;
    return list.slice(0, bounded).map(job => this.snapshot(job));
  }

  cancel(id, principal = { kind: 'owner' }) {
    this.requireScope(principal, 'bot:cancel');
    if (SUBAGENT_ID.test(id)) {
      const task = this.subagentTask(id, principal);
      if (ACTIVE.has(task.status)) {
        this.ready(); this.beforeMutation();
        this.executor.board.cancel(id);
      }
      return this.subagentSnapshot(task);
    }
    if (this.nativeAdapter?.owns(id)) {
      this.ready(); this.beforeMutation();
      return this.nativeAdapter.cancel(id, principal);
    }
    const job = this.jobs.get(id);
    if (!job) fail('CLI_TASK_NOT_FOUND', '任务不存在或不属于本机 CLI。');
    this.requireOwnBot(principal, job.botId);
    if (TERMINAL.has(job.status)) return this.snapshot(job);
    job.controller.abort();
    return this.snapshot(job);
  }

  status(principal = { kind: 'owner' }) {
    const visible = [...this.jobs.values()].filter(job => principal.kind === 'owner' || job.botId === principal.botId);
    if (principal.kind === 'owner') {
      for (const task of this.executor?.board?.list() || []) {
        if (task.acceptedCommand?.ownerNamespace === SUBAGENT_NAMESPACE) visible.push(this.subagentSnapshot(task));
      }
    }
    if (principal.kind === 'owner' && this.nativeAdapter) visible.push(...this.nativeAdapter.list(principal));
    const active = visible.filter(job => ACTIVE.has(job.taskBoardStatus || job.status));
    return { ok: true, running: Boolean(this.server), port: this.server?.address()?.port || null,
      appVersion: this.appVersion(), maxConcurrent: this.maxConcurrent,
      authKind: principal.kind, active: active.length, total: principal.kind === 'owner' ? visible.length : active.length,
      journalError: Boolean(this.journalError),
      tasks: [...active].map(job => this.snapshot(job)) };
  }

  async ensureToken() {
    privateDirectory(this.home);
    if (fs.existsSync(this.tokenFile)) {
      const stat = fs.lstatSync(this.tokenFile);
      if (!stat.isFile() || (stat.mode & 0o077)) fail('PRIVATE_STATE_REQUIRED', 'CLI token 权限不安全，请删除 token 文件后重试。');
      const token = fs.readFileSync(this.tokenFile, 'utf8').trim();
      if (!/^[A-Za-z0-9_-]{40,}$/.test(token)) fail('PRIVATE_STATE_REQUIRED', 'CLI token 内容无效，请删除后重试。');
      return token;
    }
    const token = 'obcli_' + crypto.randomBytes(32).toString('base64url');
    fs.writeFileSync(this.tokenFile, token + '\n', { flag: 'wx', mode: 0o600 });
    return token;
  }

  ensureExecutor() {
    if (this.executor) return this.executor;
    const owner = this;
    const runtimeHome = path.join(this.home, 'runtime');
    privateDirectory(runtimeHome);
    const runtime = { home: runtimeHome, config: this.config, name: 'Bot Studio CLI bridge',
      // Text-only facade: CLI tasks never expose tools, other Bot identities,
      // desktop memory, attachments or workspace agents.
      get state() { const s = owner.getState(); return { version: s.version, primaryBotId: null,
        bots: (s.bots || []).filter(bot => !owner.availabilityOf(bot)).map(bot => ({ ...bot, toolsEnabled: false })), shared: { files: [], skills: [] } }; },
      store: { save() { fail('EXTERNAL_WRITE_DENIED', 'CLI 桥不允许写入桌面配置。'); } },
      contextOptions(bot) { return { directory: { bots: [bot], primaryBotId: null, hosts: [] },
        runtime: { platform: process.platform, executionLocation: 'local', connection: 'desktop', displayName: 'Bot Studio CLI bridge' } }; } };
    const Executor = this.loadExecutor();
    const executor = new Executor({
      runtime,
      onTaskChanged: publicTask => {
        const liveTask = executor.board.get(publicTask?.id) || publicTask;
        if (liveTask?.acceptedCommand?.ownerNamespace === SUBAGENT_NAMESPACE) {
          owner.emitSubagentChanged(liveTask);
        }
      },
      runOwnerText: (task, { signal }) => {
        const guard = () => { owner.ready(); return owner.requireBot(task.botId); };
        const liveBot = guard();
        if (owner.isMikaBot(liveBot)) {
          return owner.observeExecution({ id: task.id, botId: task.botId, signal }, () =>
            owner.mikaMcp.run({
              botId: task.botId,
              text: task.prompt,
              requestId: task.requestId,
              signal,
              guard,
              onProgress: progress => {
                owner.mikaTaskProgress.set(task.id, progress);
                if (owner.mikaTaskProgress.size > MAX_JOBS * 2) {
                  const oldest = owner.mikaTaskProgress.keys().next().value;
                  if (oldest !== undefined) owner.mikaTaskProgress.delete(oldest);
                }
                owner.emitSubagentChanged(task);
              },
            })
          );
        }
        const chain = task.acceptedCommand?.delegationChain || task.delegationChain || [{ kind: 'bot', id: task.botId }];
        const delegationContext = {
          spaceId: 'personal',
          chain,
          depth: Number.isInteger(task.acceptedCommand?.delegationDepth) ? task.acceptedCommand.delegationDepth : chain.length,
          parentThreadId: task.studioThreadId || task.acceptedCommand?.studioThreadId || task.conversationId || null,
          parentNativeThreadId: task.parentNativeThreadId || task.acceptedCommand?.parentNativeThreadId || null,
          parentRunId: task.id,
          rootId: task.rootId || task.acceptedCommand?.rootId || null,
          cwd: task.delegationCwd || task.acceptedCommand?.cwd || null,
          originBotId: task.botId,
        };
        return runWithDelegationContext(delegationContext, () =>
          executor.execute({ id: task.id, botId: task.botId, messages: [{ role: 'user', text: task.prompt }],
            signal, origin: { channel: 'cli' }, guard, delegationContext,
            getDelegationSummary: () => owner.agentDelegationSummary(task) })
        );
      }
    });
    const execute = executor.execute.bind(executor);
    executor.execute = options => this.observeExecution(options, () => execute({ ...options,
      allowTextDelegation: false, allowBrowserDelegation: false,
      guard: () => { owner.ready(); owner.requireBot(options.botId); options.guard?.(); } }));
    this.executor = executor;
    return executor;
  }

  authorize(req) {
    const header = req.headers.authorization || '';
    const match = /^Bearer (.+)$/.exec(header);
    if (!match) return null;
    const digest = crypto.createHash('sha256').update(match[1]).digest();
    if (this.token && timingSafeEqual(crypto.createHash('sha256').update(this.token).digest(), digest)) {
      return { kind: 'owner' };
    }
    if (this._mikaCallbackToken && timingSafeEqual(crypto.createHash('sha256').update(this._mikaCallbackToken).digest(), digest)) {
      return { kind: 'mika-callback', scopes: ['mika:callback'] };
    }
    for (const grant of this.grantAuthorizations()) {
      const expected = Buffer.from(grant.tokenHash, 'hex');
      if (expected.length === digest.length && timingSafeEqual(expected, digest)) {
        return { kind: 'grant', grantId: grant.grantId, botId: grant.botId, scopes: grant.scopes || [] };
      }
    }
    return null;
  }

  requireScope(principal, scope) {
    if (principal.kind === 'owner') return;
    if (!principal.scopes.includes(scope)) fail('CLI_SCOPE_DENIED', `该调用凭据缺少 ${scope} 权限。`);
  }

  requireOwnBot(principal, botId) {
    if (principal.kind === 'owner') return;
    if (principal.botId !== botId) fail('CLI_SCOPE_DENIED', '该调用凭据只能访问其发布对应的 Bot。');
  }

  respond(res, code, body) {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  }

  async readBody(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > BODY_LIMIT) fail('INVALID_ARGUMENT', '请求体过大。');
      chunks.push(chunk);
    }
    if (!chunks.length) return {};
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch (_) { return fail('INVALID_ARGUMENT', '请求体不是有效 JSON。'); }
  }

  async start() {
    if (this.server) return this.status();
    this.ready();
    this.token = await this.ensureToken();
    this._mikaCallbackToken = 'obmcb_' + crypto.randomBytes(32).toString('base64url');
    this.ensureExecutor();
    const owner = this;
    const server = http.createServer((req, res) => {
      Promise.resolve().then(() => owner.route(req, res)).catch(error => {
        if (!res.headersSent) {
          const status = Number.isInteger(error.httpStatus) ? error.httpStatus
            : (error.code === 'INVALID_ARGUMENT' || error.code === 'CLI_BUSY') ? 400
            : ['DELEGATION_TOKEN_INVALID', 'DELEGATION_PARENT_MISMATCH', 'DELEGATION_DEPTH_EXCEEDED', 'DELEGATION_CYCLE_FORBIDDEN'].includes(error.code) ? 403
            : 409;
          owner.respond(res, status,
            { ok: false, code: error.code || 'CLI_BRIDGE_ERROR', message: String(error.message || error) });
        }
      });
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    this.server = server;
    writeJson(this.endpointFile, { version: 1, port: server.address().port, pid: process.pid, startedAt: Date.now() });
    fs.chmodSync(this.endpointFile, 0o644);
    return this.status();
  }

  async route(req, res) {
    const principal = this.authorize(req);
    if (!principal) return this.respond(res, 401, { ok: false, code: 'UNAUTHENTICATED', message: 'CLI token 缺失或不匹配。' });
    const url = new URL(req.url, 'http://127.0.0.1');
    const route = `${req.method} ${url.pathname}`;
    if (principal.kind === 'mika-callback' && route !== 'POST /v1/mika/callback') {
      return this.respond(res, 403, { ok: false, code: 'CLI_SCOPE_DENIED', message: 'Mika 回调凭据仅允许访问 POST /v1/mika/callback。' });
    }
    if (url.pathname.startsWith('/v1/mika/')) {
      return this.routeMika(req, res, principal, url, route);
    }
    if (url.pathname.startsWith('/v1/workbench/')) {
      return this.routeWorkbench(req, res, principal, url, route);
    }
    if (url.pathname === '/v1/proposals' || url.pathname.startsWith('/v1/proposals/')) {
      return this.routeProposals(req, res, principal, url, route);
    }
    if (url.pathname.startsWith('/v1/knowledge/')) {
      if (principal.kind !== 'owner') {
        return this.respond(res, 403, { ok: false, code: 'CLI_SCOPE_DENIED', message: '仅本机有权调用方可以查询知识库。' });
      }
      if (typeof this.knowledge !== 'function') {
        return this.respond(res, 404, { ok: false, code: 'KNOWLEDGE_UNAVAILABLE', message: '知识入口不可用。' });
      }
      this.ready();
      if (route === 'GET /v1/knowledge/search' && [...url.searchParams.keys()].join(',') === 'q') {
        return this.respond(res, 200, { ok: true, ...await this.knowledge({ query: url.searchParams.get('q') }) });
      }
      const page = /^GET \/v1\/knowledge\/pages\/([\w.:-]{1,128})$/.exec(route);
      if (page && !url.search) return this.respond(res, 200, { ok: true, ...await this.knowledge({ id: page[1] }) });
      fail('INVALID_ARGUMENT', '知识查询参数无效。');
    }
    this.requireScope(principal, 'bot:read');
    if (route === 'POST /v1/publication-admin') {
      if (principal.kind !== 'owner' || typeof this.publicationAdmin !== 'function') {
        return this.respond(res, 403, { ok: false, code: 'CLI_SCOPE_DENIED', message: '仅本机 owner 可以管理发布。' });
      }
      const input = await this.readBody(req);
      if (!plain(input) || Object.keys(input).some(key => !['action', 'args'].includes(key)) ||
          !['status', 'setWebPolicy', 'grant', 'revoke', 'setAutoStart'].includes(input.action)) {
        fail('INVALID_ARGUMENT', '无效的发布管理操作。');
      }
      if (input.action === 'setAutoStart' && (!plain(input.args) || Object.keys(input.args).length !== 1 ||
          !(input.args.publicationId === null || validBotId(input.args.publicationId)))) {
        fail('INVALID_ARGUMENT', '自动启动设置必须是 {publicationId:<发布ID>} 或 {publicationId:null}。');
      }
      return this.respond(res, 200, await this.publicationAdmin(input.action, input.args));
    }
    if (route === 'GET /v1/bots') {
      const bots = principal.kind === 'grant' ? this.bots(principal).filter(bot => bot.id === principal.botId) : this.bots(principal);
      return this.respond(res, 200, { ok: true, bots });
    }
    if (/^GET \/v1\/bots\/[^/]+$/.test(route)) {
      const reference = decodeURIComponent(url.pathname.split('/')[3]);
      const entry = this.resolveBot(reference);
      if (principal.kind === 'grant' && entry.id !== principal.botId) fail('CLI_SCOPE_DENIED', '该调用凭据只能访问其发布对应的 Bot。');
      return this.respond(res, 200, { ok: true, bot: this.bots(principal).find(bot => bot.id === entry.id) });
    }
    if (route === 'GET /v1/status') return this.respond(res, 200, this.status(principal));
    if (route === 'GET /v1/tasks') {
      const query = Object.fromEntries(url.searchParams);
      return this.respond(res, 200, { ok: true, tasks: this.tasks({ bot: query.bot, status: query.status, limit: query.limit === undefined ? undefined : Number(query.limit) }, principal) });
    }
    const byRequest = /^GET \/v1\/tasks\/by-request\/([^/]+)$/.exec(route);
    if (byRequest) {
      if (!REQUEST_ID.test(byRequest[1])) fail('INVALID_ARGUMENT', '请求 ID 必须是 UUID v4。');
      return this.respond(res, 200, { ok: true, task: this.task(subagentId(byRequest[1]), principal) });
    }
    if (/^GET \/v1\/tasks\/[^/]+$/.test(route)) {
      return this.respond(res, 200, { ok: true, task: this.task(decodeURIComponent(url.pathname.split('/')[3]), principal) });
    }
    if (route === 'POST /v1/tasks') {
      const body = await this.readBody(req);
      if (!plain(body)) fail('INVALID_ARGUMENT', '请求体必须是对象。');
      if (Object.keys(body).some(key => !['bot', 'text', 'workspace', 'requestId', 'parentThreadId'].includes(key))) fail('INVALID_ARGUMENT', '请求含无效字段。');
      const rawToken = req.headers['x-openbot-delegation-token'];
      if (Array.isArray(rawToken) || (rawToken !== undefined && !String(rawToken).trim())) {
        fail('DELEGATION_TOKEN_INVALID', '委派令牌格式无效。');
      }
      const delegationToken = rawToken !== undefined ? String(rawToken).trim() : undefined;
      const rawCodexThreadId = req.headers['x-openbot-codex-thread-id'];
      if (Array.isArray(rawCodexThreadId) || (rawCodexThreadId !== undefined && (!String(rawCodexThreadId).trim() || !UUID.test(String(rawCodexThreadId).trim())))) {
        fail('INVALID_ARGUMENT', 'Codex 会话标识格式无效。');
      }
      const codexThreadId = rawCodexThreadId !== undefined ? String(rawCodexThreadId).trim() : undefined;
      return this.respond(res, 200, { ok: true, task: await this.dispatch(body, principal, { delegationToken, codexThreadId }) });
    }
    if (/^POST \/v1\/tasks\/[^/]+\/cancel$/.test(route)) {
      return this.respond(res, 200, { ok: true, task: this.cancel(decodeURIComponent(url.pathname.split('/')[3]), principal) });
    }
    if (route === 'POST /v1/benchmark') {
      // Benchmark controls can dispatch native owner tasks and inspect all
      // rounds. A published single-Bot grant must never enter this surface.
      if (principal.kind !== 'owner') fail('SCOPE_DENIED', '能力基准仅允许本机拥有者操作。');
      const body = await this.readBody(req);
      if (!plain(body) || Object.keys(body).some(key => !['action', 'solverBotId', 'capability', 'difficulty', 'seed', 'roundId', 'artifact'].includes(key))) fail('INVALID_ARGUMENT', '请求含无效字段。');
      if (typeof this.benchmarkAction !== 'function') fail('INVALID_ARGUMENT', '宿主未接入 BenchmarkBot。');
      const result = await this.benchmarkAction(body);
      return this.respond(res, 200, result);
    }
    if (route === 'POST /v1/delegated-read') {
      if (principal.kind !== 'owner') fail('SCOPE_DENIED', '跨设备委派仅允许本机拥有者操作。');
      if (!this.delegatedReadHost || typeof this.delegatedReadHost.acceptOwnerRequest !== 'function') {
        fail('DELEGATION_PILOT_DISABLED', '宿主未启用跨设备只读委派通道。');
      }
      const body = await this.readBody(req);
      if (!plain(body)) fail('INVALID_ARGUMENT', '请求体必须是对象。');
      const result = await this.delegatedReadHost.acceptOwnerRequest(body, principal);
      return this.respond(res, 200, result);
    }
    const delegatedByReq = /^GET \/v1\/delegated-read\/by-request\/([^/]+)$/.exec(route);
    if (delegatedByReq) {
      if (principal.kind !== 'owner') fail('SCOPE_DENIED', '跨设备委派查询仅允许本机拥有者操作。');
      if (!REQUEST_ID.test(delegatedByReq[1])) fail('INVALID_ARGUMENT', '请求 ID 必须是 UUID v4。');
      if (!this.delegatedReadHost || typeof this.delegatedReadHost.queryByRequestId !== 'function') {
        fail('DELEGATION_PILOT_DISABLED', '宿主未启用跨设备只读委派通道。');
      }
      const result = await this.delegatedReadHost.queryByRequestId(delegatedByReq[1], principal);
      return this.respond(res, 200, result);
    }
    fail('INVALID_ROUTE', '无效 CLI 桥操作。');
  }

  async routeMika(req, res, principal, url, route) {
    const isCallbackRoute = route === 'POST /v1/mika/callback';
    if (isCallbackRoute) {
      if (principal.kind !== 'owner' && principal.kind !== 'mika-callback') {
        return this.respond(res, 403, { ok: false, code: 'CLI_SCOPE_DENIED', message: 'Mika 回调通道仅允许本机 owner 或专用回调凭据访问。' });
      }
    } else if (principal.kind !== 'owner') {
      return this.respond(res, 403, { ok: false, code: 'CLI_SCOPE_DENIED', message: 'Mika 手机控制通道仅允许本机 owner 访问。' });
    }
    if (!this.mikaMcp) {
      return this.respond(res, 404, { ok: false, code: 'MIKA_UNAVAILABLE', message: '宿主未启用 Mika MCP 手机桥接。' });
    }
    this.ready();
    try {
      if (route === 'GET /v1/mika/status') {
        const botId = url.searchParams.get('botId') || undefined;
        return this.respond(res, 200, await this.mikaMcp.status({ botId }));
      }
      if (route === 'POST /v1/mika/connect') {
        const body = await this.readBody(req);
        if (!plain(body)) fail('INVALID_ARGUMENT', '请求体必须是对象。');
        this.beforeMutation();
        return this.respond(res, 200, await this.mikaMcp.connect(body));
      }
      if (route === 'POST /v1/mika/answer') {
        const body = await this.readBody(req);
        if (!plain(body) || typeof body.text !== 'string' || !body.text.trim()) {
          fail('INVALID_ARGUMENT', 'answer 需要有效的 text 回复内容。');
        }
        return this.respond(res, 200, await this.mikaMcp.answer({
          botId: typeof body.botId === 'string' ? body.botId : undefined,
          taskId: typeof body.taskId === 'string' ? body.taskId : undefined,
          text: body.text,
        }));
      }
      if (route === 'POST /v1/mika/steer') {
        const body = await this.readBody(req);
        if (!plain(body) || typeof body.text !== 'string' || !body.text.trim()) {
          fail('INVALID_ARGUMENT', 'steer 需要有效的 text 补充指令。');
        }
        return this.respond(res, 200, await this.mikaMcp.steer({
          botId: typeof body.botId === 'string' ? body.botId : undefined,
          taskId: typeof body.taskId === 'string' ? body.taskId : undefined,
          text: body.text,
        }));
      }
      if (route === 'POST /v1/mika/tool') {
        const body = await this.readBody(req);
        if (!plain(body) || typeof body.name !== 'string' || !body.name.trim()) {
          fail('INVALID_ARGUMENT', 'tool 需要有效的 name。');
        }
        return this.respond(res, 200, await this.mikaMcp.callTool({
          botId: typeof body.botId === 'string' ? body.botId : undefined,
          name: body.name,
          arguments: plain(body.arguments) ? body.arguments : {},
        }));
      }
      if (route === 'POST /v1/mika/reset-conversation') {
        const body = await this.readBody(req);
        return this.respond(res, 200, await this.mikaMcp.resetConversation({
          botId: plain(body) && typeof body.botId === 'string' ? body.botId : undefined,
        }));
      }
      if (route === 'GET /v1/mika/wemika/summary') {
        if (typeof this.mikaMcp.wemikaSummary !== 'function') fail('MIKA_UNAVAILABLE', '当前宿主未接入 WeMika 摘要接口。');
        const botId = url.searchParams.get('botId') || undefined;
        const query = url.searchParams.get('query') || undefined;
        const limitRaw = url.searchParams.get('limit');
        const includeAnalysis = ['1', 'true', 'yes'].includes(String(url.searchParams.get('includeAnalysis') || '').toLowerCase());
        return this.respond(res, 200, await this.mikaMcp.wemikaSummary({
          botId,
          query,
          ...(limitRaw !== null ? { limit: Number(limitRaw) } : {}),
          includeAnalysis,
        }));
      }
      if (route === 'GET /v1/mika/events') {
        if (typeof this.mikaMcp.pollEvents !== 'function') fail('MIKA_UNAVAILABLE', '当前宿主未接入 WeMika 事件流接口。');
        const botId = url.searchParams.get('botId') || undefined;
        const sinceRaw = url.searchParams.get('sinceSeq');
        const limitRaw = url.searchParams.get('limit');
        const waitRaw = url.searchParams.get('waitSeconds');
        return this.respond(res, 200, await this.mikaMcp.pollEvents({
          botId,
          ...(sinceRaw !== null ? { sinceSeq: Number(sinceRaw) } : {}),
          ...(limitRaw !== null ? { limit: Number(limitRaw) } : {}),
          ...(waitRaw !== null ? { waitSeconds: Number(waitRaw) } : {}),
        }));
      }
      if (route === 'POST /v1/mika/events/watch') {
        if (typeof this.mikaMcp.watchEvents !== 'function') fail('MIKA_UNAVAILABLE', '当前宿主未接入 WeMika 事件监听接口。');
        const body = await this.readBody(req);
        if (!plain(body) || typeof body.enabled !== 'boolean') {
          fail('INVALID_ARGUMENT', 'events/watch 需要布尔值 enabled。');
        }
        return this.respond(res, 200, await this.mikaMcp.watchEvents({
          botId: typeof body.botId === 'string' ? body.botId : undefined,
          enabled: body.enabled,
        }));
      }
      if (route === 'POST /v1/mika/callback') {
        if (typeof this.mikaMcp.receiveCallback !== 'function') fail('MIKA_UNAVAILABLE', '当前宿主未接入 Mika 完成回传通道。');
        const body = await this.readBody(req);
        if (!plain(body)) fail('INVALID_ARGUMENT', '回调体必须是对象。');
        return this.respond(res, 200, await this.mikaMcp.receiveCallback(body));
      }
      if (route === 'GET /v1/mika/feedback') {
        if (typeof this.mikaMcp.feedback !== 'function') fail('MIKA_UNAVAILABLE', '当前宿主未接入 Mika 反馈记录接口。');
        const limitRaw = url.searchParams.get('limit');
        const items = await this.mikaMcp.feedback({
          ...(limitRaw !== null ? { limit: Number(limitRaw) } : {}),
        });
        return this.respond(res, 200, { ok: true, items });
      }
      if (route === 'POST /v1/mika/run-tool') {
        if (typeof this.mikaMcp.runTool !== 'function') fail('MIKA_UNAVAILABLE', '当前宿主未接入 Mika 工具调用通道。');
        const body = await this.readBody(req);
        if (!plain(body) || typeof body.goal !== 'string' || !body.goal.trim()) {
          fail('INVALID_ARGUMENT', 'run-tool 需要有效的 goal。');
        }
        return this.respond(res, 200, await this.mikaMcp.runTool(body));
      }
      fail('INVALID_ROUTE', '无效 Mika 手机桥路由。');
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : 'MIKA_ERROR';
      const status = code === 'INVALID_ARGUMENT' || code.startsWith('MIKA_INVALID_') ? 400
        : code === 'MIKA_AUTH_FAILED' ? 401
        : code === 'MIKA_UNAVAILABLE' ? 404
        : 409;
      return this.respond(res, status, { ok: false, code, message: String(error?.message || code) });
    }
  }

  async routeProposals(req, res, principal, url, route) {
    if (principal.kind !== 'owner') {
      return this.respond(res, 403, { ok: false, code: 'CLI_SCOPE_DENIED', message: '外部提案收件箱仅允许本机 owner 访问。' });
    }
    if (!this.feedbackProposals) {
      return this.respond(res, 404, { ok: false, code: 'PROPOSALS_UNAVAILABLE', message: '宿主未启用外部提案收件箱。' });
    }
    this.ready();
    try {
      if (route === 'GET /v1/proposals') {
        const status = url.searchParams.get('status') || undefined;
        const appId = url.searchParams.get('appId') || undefined;
        const limitRaw = url.searchParams.get('limit');
        const limit = limitRaw !== null ? Number(limitRaw) : undefined;
        return this.respond(res, 200, await this.feedbackProposals.list({ status, appId, limit }));
      }
      if (route === 'POST /v1/proposals') {
        const body = await this.readBody(req);
        this.beforeMutation();
        const result = await this.feedbackProposals.intake(body);
        return this.respond(res, result.duplicate ? 200 : 201, result);
      }
      const noteMatch = /^POST \/v1\/proposals\/([^/]+)\/note$/.exec(route);
      if (noteMatch) {
        const body = await this.readBody(req);
        this.beforeMutation();
        return this.respond(res, 200, await this.feedbackProposals.appendNote({
          id: decodeURIComponent(noteMatch[1]),
          note: body?.note,
          author: body?.author,
        }));
      }
      const getMatch = /^GET \/v1\/proposals\/([^/]+)$/.exec(route);
      if (getMatch) {
        return this.respond(res, 200, await this.feedbackProposals.get(decodeURIComponent(getMatch[1])));
      }
      fail('INVALID_ROUTE', '无效外部提案路由。');
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : 'PROPOSAL_ERROR';
      const status = code === 'PROPOSAL_NOT_FOUND' ? 404
        : (code === 'PROPOSAL_INVALID' || code === 'INVALID_ARGUMENT' || code === 'PROPOSAL_PROJECT_REQUIRED') ? 400
        : (code === 'PROPOSAL_CONFLICT' || code === 'PROPOSAL_STALE' || code === 'PROPOSAL_CLOSED' || code === 'PROPOSAL_BUSY') ? 409
        : 409;
      return this.respond(res, status, {
        ok: false,
        code,
        message: String(error?.message || code),
        ...(Array.isArray(error?.remediationOptions) ? { remediationOptions: error.remediationOptions } : {}),
      });
    }
  }

  async routeWorkbench(req, res, principal, url, route) {
    if (principal.kind !== 'owner') {
      return this.respond(res, 403, { ok: false, code: 'CLI_SCOPE_DENIED', message: '工作台仅允许本机 owner 访问。' });
    }
    try {
      this.ready();
      if (!this.workbench) fail('DSH_WORKBENCH_UNAVAILABLE', '宿主未接入工作台。');
      if (url.search) fail('INVALID_ARGUMENT', '工作台路由不接收查询参数。');
      if (route === 'GET /v1/workbench/providers' && typeof this.workbench.providers === 'function') {
        return this.respond(res, 200, { ok: true, providers: await this.workbench.providers() });
      }
      const view = /^GET \/v1\/workbench\/bots\/([A-Za-z0-9_-]+)$/.exec(route);
      if (view) return this.respond(res, 200, { ok: true, workbench: await this.workbench.list(view[1]) });
      const status = /^GET \/v1\/workbench\/actions\/([a-fA-F0-9-]+)$/.exec(route);
      if (status) return this.respond(res, 200, { ok: true, receipt: await this.workbench.status(status[1]) });
      if (route === 'POST /v1/workbench/actions') {
        const input = await this.readBody(req);
        if (!plain(input) || Object.keys(input).length !== WORKBENCH_INPUT.length ||
            WORKBENCH_INPUT.some(key => !Object.hasOwn(input, key))) {
          fail('INVALID_ARGUMENT', '工作台请求字段无效。');
        }
        this.ready();
        this.beforeMutation();
        const receipt = await this.workbench.invoke(input);
        return this.respond(res, receipt.status === 'accepted' ? 202 : 200, { ok: true, receipt });
      }
      fail('INVALID_ROUTE', '无效工作台路由。');
    } catch (error) {
      const code = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(error.code)
        ? error.code : 'DSH_WORKBENCH_FAILED';
      return this.respond(res, code === 'INVALID_ARGUMENT' ? 400 : 409,
        { ok: false, code, message: `工作台请求失败（${code}）。` });
    }
  }

  isBusy() {
    return this.status().active > 0 || this.workbench?.isBusy?.() === true;
  }

  async close() {
    this.closing = true;
    this._mikaCallbackToken = null;
    const server = this.server;
    this.server = null;
    const workbenchClose = Promise.resolve().then(() => this.workbench?.close?.());
    // Retain the workbench outcome while the existing CLI jobs drain.
    workbenchClose.catch(() => {});
    await new Promise(resolve => server ? server.close(resolve) : resolve());
    for (const entry of [...this.activeSyncJobs]) entry.cancelPending();
    for (const job of this.jobs.values()) if (ACTIVE.has(job.status)) job.controller.abort();
    await Promise.allSettled([...this.activeSyncJobs].map(entry => entry.done));
    await this.executor?.close();
    try { fs.rmSync(this.endpointFile, { force: true }); } catch (_) {}
    await workbenchClose;
  }
}

module.exports = { CliBridge };
