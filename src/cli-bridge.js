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
const { REVIEW_CODE, REVIEW_MESSAGE, needsReview, projectQueueState } = require('./executor-queue-state');
const { writeJson, validBotId } = require('./persistence');
const { agentDelegationText } = require('./task-delegation-tree');
const { slugifySkill } = require('./bot-skill-registry');
const { digest, resolveOwnerKind, ROUTER_VERSION } = require('./bot-service-contract');
const { workspaceIdentity } = require('./owner-native-bridge');
const {
  MAX_DELEGATION_DEPTH,
  assertCanDelegate,
  normalizeDelegationChain,
  runWithDelegationContext,
} = require('./delegation-guard');
const { CliBridgeSpaces } = require('./cli-bridge-spaces');
const { validNativeHandoffInput } = require('./native-handoff-host');

const BODY_LIMIT = 64 * 1024;
const TEXT_LIMIT = 20000;
const MAX_JOBS = 200;
const MAX_ACTIVITY_STEPS = 30;
const STEP_LABEL_LIMIT = 80;
const STEP_SUMMARY_LIMIT = 100;
const ACTIVE = new Set(['queued', 'running']);
const TERMINAL = new Set(['completed', 'failed', 'canceled', 'unknown']);
const EXTERNAL_EVENT_STATUSES = new Set(['queued', 'running', 'completed', 'failed', 'canceled', 'unknown']);
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const plain = value => value && typeof value === 'object' && !Array.isArray(value);
const WORKBENCH_INPUT = ['requestId', 'botId', 'workbenchRevision', 'panelId', 'actionId', 'arguments'];
const MCP_UI_SKINS = Object.freeze(['studio', 'kimi', 'rail', 'terminal']);
const DEFAULT_MCP_UI_SKIN = 'studio';

function normalizeMcpUiSkin(value) {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  return MCP_UI_SKINS.includes(normalized) ? normalized : null;
}

function sanitizeExternalPreview(raw, maxLen = 120) {
  if (typeof raw !== 'string') return '';
  let cleaned = raw
    .replace(/data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=\r\n]+/gi, '[REDACTED]')
    .replace(/Bearer\s+[^\s"'<>]+/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:obcli|obdel|obmcb|obsvc|obs|sk|ghp|gho|glpat)_[A-Za-z0-9_-]{6,}\b/gi, '[REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{10,}\b/gi, '[REDACTED]')
    .replace(/\bAIza[A-Za-z0-9_-]{12,}\b/gi, '[REDACTED]')
    .replace(/\b(api[_-]?key|token|secret|password|authorization|credential)["']?\s*[:=]\s*["']?[^\s,"'}\]]+/gi, '$1=[REDACTED]')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (cleaned.length > maxLen) cleaned = cleaned.slice(0, Math.max(0, maxLen - 3)) + '...';
  return cleaned;
}

function sanitizeActivityStep(step, fallbackTime = null) {
  const name = sanitizeExternalPreview(String(step?.name || ''), STEP_LABEL_LIMIT) || 'tool';
  const label = sanitizeExternalPreview(String(step?.label || step?.title || step?.name || ''), STEP_LABEL_LIMIT) || name;
  const summary = sanitizeExternalPreview(String(step?.summary || ''), STEP_SUMMARY_LIMIT);
  const status = ['running', 'completed', 'failed'].includes(step?.status) ? step.status : 'running';
  const startedAt = Number.isFinite(step?.startedAt) ? step.startedAt : fallbackTime;
  const endedAt = Number.isFinite(step?.endedAt) ? step.endedAt : null;
  const durationMs = Number.isFinite(step?.durationMs) && step.durationMs >= 0
    ? step.durationMs
    : (Number.isFinite(startedAt) && Number.isFinite(endedAt) ? Math.max(0, endedAt - startedAt) : null);
  return { name, label, summary, status, startedAt, endedAt, durationMs };
}

function emptyActivity(phase = 'queued') {
  return {
    toolCount: 0,
    stepCount: 0,
    phase: sanitizeExternalPreview(String(phase || 'queued'), 40) || 'queued',
    steps: [],
  };
}

function cloneActivity(activity, fallbackPhase = 'running') {
  if (!activity || typeof activity !== 'object') return emptyActivity(fallbackPhase);
  const steps = Array.isArray(activity.steps)
    ? activity.steps.slice(-MAX_ACTIVITY_STEPS).map(step => sanitizeActivityStep(step))
    : [];
  const toolCount = Number.isFinite(activity.toolCount) && activity.toolCount >= 0
    ? Math.max(steps.length, Math.floor(activity.toolCount))
    : steps.length;
  const phase = sanitizeExternalPreview(String(activity.phase || fallbackPhase || 'running'), 40) || 'running';
  return { toolCount, stepCount: steps.length, phase, steps };
}

function finalizeActivity(activity, terminalStatus, endedAt = Date.now()) {
  const base = cloneActivity(activity, terminalStatus);
  const now = Number.isFinite(endedAt) ? endedAt : Date.now();
  const failed = terminalStatus !== 'completed';
  const steps = base.steps.map(step => {
    if (step.status !== 'running') return step;
    const startedAt = Number.isFinite(step.startedAt) ? step.startedAt : now;
    return {
      ...step,
      status: failed ? 'failed' : 'completed',
      startedAt,
      endedAt: now,
      durationMs: Math.max(0, now - startedAt),
    };
  });
  return {
    toolCount: Math.max(steps.length, base.toolCount),
    stepCount: steps.length,
    phase: sanitizeExternalPreview(String(terminalStatus || base.phase), 40) || base.phase,
    steps,
  };
}

function appendDedupedProgressStep(prev, { name, label, summary, phase, explicitToolCount }, now = Date.now()) {
  const steps = prev.steps.map(step => ({ ...step }));
  const isFailedPhase = ['failed', 'error', 'canceled', 'cancelled'].includes(phase);
  const isDonePhase = ['completed', 'done'].includes(phase);
  const nextStepStatus = isFailedPhase ? 'failed' : (isDonePhase ? 'completed' : 'running');
  const last = steps.at(-1);
  let toolCount = prev.toolCount;
  if (last && last.label === label && last.summary === summary) {
    last.status = nextStepStatus;
    if (nextStepStatus !== 'running' && last.endedAt === null) {
      last.endedAt = now;
      last.durationMs = Number.isFinite(last.startedAt) ? Math.max(0, now - last.startedAt) : 0;
    }
  } else {
    if (last && last.status === 'running') {
      last.status = 'completed';
      last.endedAt = now;
      last.durationMs = Number.isFinite(last.startedAt) ? Math.max(0, now - last.startedAt) : 0;
    }
    if (steps.length >= MAX_ACTIVITY_STEPS) steps.shift();
    steps.push(sanitizeActivityStep({
      name,
      label,
      summary,
      status: nextStepStatus,
      startedAt: now,
      endedAt: nextStepStatus === 'running' ? null : now,
      durationMs: nextStepStatus === 'running' ? null : 0,
    }, now));
    toolCount += 1;
  }
  const resolvedToolCount = Number.isFinite(explicitToolCount) && explicitToolCount >= 0
    ? Math.max(steps.length, Math.floor(explicitToolCount))
    : Math.max(steps.length, toolCount);
  return {
    toolCount: resolvedToolCount,
    stepCount: steps.length,
    phase,
    steps,
  };
}

function normalizeProgressIntoActivity(progress, prevActivity = null, kind = 'executor', fallbackPhase = 'running') {
  const prev = cloneActivity(prevActivity, fallbackPhase);
  if (progress === null || progress === undefined) return prev;
  if (typeof progress !== 'object') {
    const phase = sanitizeExternalPreview(String(progress || ''), 40) || prev.phase;
    return { ...prev, phase };
  }
  if (Array.isArray(progress.steps)) {
    const steps = progress.steps.slice(-MAX_ACTIVITY_STEPS).map(step => sanitizeActivityStep(step));
    const toolCount = Number.isFinite(progress.toolCount) && progress.toolCount >= 0
      ? Math.max(steps.length, Math.floor(progress.toolCount))
      : Math.max(steps.length, prev.toolCount);
    const phase = sanitizeExternalPreview(String(progress.phase || progress.status || prev.phase || fallbackPhase || 'running'), 40) || 'running';
    return { toolCount, stepCount: steps.length, phase, steps };
  }
  if (kind === 'mika') {
    const phase = sanitizeExternalPreview(String(progress.phase || progress.status || prev.phase || fallbackPhase || 'running'), 40) || 'running';
    const hasStep = progress.step !== null && progress.step !== undefined && String(progress.step).trim() !== '';
    const rawSummary = progress.progress || progress.message || progress.reason || '';
    if (!rawSummary && !hasStep && !progress.app) {
      return { ...prev, phase };
    }
    const label = sanitizeExternalPreview(
      String(progress.app || (hasStep ? `步骤 ${progress.step}` : 'mika')),
      STEP_LABEL_LIMIT
    ) || 'mika';
    const summary = sanitizeExternalPreview(String(rawSummary || (hasStep ? `步骤 ${progress.step}` : label)), STEP_SUMMARY_LIMIT);
    return appendDedupedProgressStep(prev, { name: 'mika', label, summary, phase, explicitToolCount: progress.toolCount });
  }
  if (kind === 'antigravity') {
    const evType = sanitizeExternalPreview(String(progress.eventType || progress.event_type || progress.type || ''), 40);
    const phase = sanitizeExternalPreview(String(progress.phase || evType || prev.phase || fallbackPhase || 'running'), 40) || 'running';
    const payload = progress.payload && typeof progress.payload === 'object' ? progress.payload : {};
    const toolName = sanitizeExternalPreview(String(payload.toolName || payload.tool || progress.toolName || ''), STEP_LABEL_LIMIT);
    const isDeltaOnly = evType === 'ASSISTANT_DELTA' && !toolName;
    const rawSummary = progress.summary || progress.progress || progress.message || payload.summary || payload.text || '';
    if (isDeltaOnly || (!toolName && !rawSummary && !evType)) {
      return { ...prev, phase };
    }
    const name = toolName || evType || 'antigravity';
    const summary = sanitizeExternalPreview(String(rawSummary || evType || name), STEP_SUMMARY_LIMIT);
    return appendDedupedProgressStep(prev, { name, label: name, summary, phase, explicitToolCount: progress.toolCount });
  }
  const phase = sanitizeExternalPreview(String(progress.phase || progress.status || prev.phase || fallbackPhase || 'running'), 40) || 'running';
  const toolCount = Number.isFinite(progress.toolCount) && progress.toolCount >= 0
    ? Math.max(prev.steps.length, Math.floor(progress.toolCount))
    : Math.max(prev.steps.length, prev.toolCount);
  return { toolCount, stepCount: prev.steps.length, phase, steps: prev.steps };
}

function safeAvatar(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(value) ? value : '';
}

function safeColor(value) {
  return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value : '';
}

function agentLabel(adapterId) {
  const id = typeof adapterId === 'string' ? adapterId.trim().toLowerCase() : '';
  if (!id) return '';
  if (id === 'codex' || id === 'codex-cli' || id === 'codex-appserver') return 'Codex Agent';
  if (id === 'kimi' || id === 'kimi-cli' || id === 'kimi-acp') return 'Kimi Agent';
  if (id === 'antigravity' || id === 'antigravity-cli') return 'Antigravity Agent';
  if (id === 'claude' || id === 'claude-code') return 'Claude Agent';
  return sanitizeExternalPreview(id, 48) + ' Agent';
}

function taskProvenance(task) {
  if (!task || typeof task !== 'object') return null;
  const chain = Array.isArray(task.delegationChain)
    ? task.delegationChain
    : (Array.isArray(task.acceptedCommand?.delegationChain) ? task.acceptedCommand.delegationChain : []);
  const session = [...chain].reverse().find(node => node && (node.kind === 'session' || node.kind === 'thread')) || null;
  const adapterId = typeof task.originAdapterId === 'string' && task.originAdapterId.trim()
    ? task.originAdapterId.trim()
    : (typeof session?.adapterId === 'string' ? session.adapterId.trim() : '');
  const caller = sanitizeExternalPreview(
    String(task.delegatorBotName || agentLabel(adapterId) || ''),
    80
  );
  const delegated = task.dispatchSource === 'bot' || Boolean(task.delegatorBotName) || Boolean(session);
  const kind = delegated ? 'delegated' : 'mcp';
  const result = { kind };
  if (adapterId) result.adapterId = sanitizeExternalPreview(adapterId, 48);
  if (caller) result.caller = caller;
  if (task.delegatorBotName) result.delegatorBotName = sanitizeExternalPreview(String(task.delegatorBotName), 80);
  return result;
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

function subagentStatus(task) {
  return task.resultPending || task.completionStatus === 'unknown' ? 'unknown' : SUBAGENT_STATUS[task.status] || task.status;
}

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
    this.onTaskReflection = typeof options.onTaskReflection === 'function' ? options.onTaskReflection : null;
    this.authenticatedOwners = new WeakSet();
    this.reflectionTasks = new WeakSet();
    this.resolveCodexParent = options.resolveCodexParent || (async () => null);
    this.resolveStudioThreadByNativeId = typeof options.resolveStudioThreadByNativeId === 'function'
      ? options.resolveStudioThreadByNativeId
      : (typeof options.resolveDelegationChain === 'function' ? options.resolveDelegationChain : null);
    this.delegationRegistry = options.delegationRegistry || null;
    this.onSubagentChanged = typeof options.onSubagentChanged === 'function' ? options.onSubagentChanged : () => {};
    this.onExternalTaskEvent = typeof options.onExternalTaskEvent === 'function' ? options.onExternalTaskEvent : () => {};
    this.onExternalTaskProgress = typeof options.onExternalTaskProgress === 'function' ? options.onExternalTaskProgress : () => {};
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
    this.nativeHandoffOwnerAction = typeof options.nativeHandoffOwnerAction === 'function' ? options.nativeHandoffOwnerAction : null;
    this.getSubscriptionSummary = typeof options.getSubscriptionSummary === 'function' ? options.getSubscriptionSummary : null;
    this.publicationAdmin = options.publicationAdmin;
    this.benchmarkAction = options.benchmarkAction || null;
    this.workbench = options.workbench || null;
    this.settings = options.settings || null;
    this.feedbackProposals = options.feedbackProposals || null;
    this.mikaMcp = options.mikaMcp || null;
    this.mikaTaskProgress = new Map();
    this._mikaCallbackToken = null;
    this.antigravityMcp = options.antigravityMcp || null;
    this.antigravityTaskProgress = new Map();
    this.taskActivity = new Map();
    this.nativeStepIndex = new Map();
    this.subagentOptions = new Map();
    this.nativeAutomationGuards = new Map();
    this.subagentSpaceIds = new Map();
    this.knowledge = options.knowledge;
    this.grantAuthorizations = options.grantAuthorizations || (() => []);
    this.delegatedReadHost = options.delegatedReadHost || null;
    this.maxConcurrent = Number.isInteger(options.maxConcurrent) && options.maxConcurrent > 0 ? Math.min(options.maxConcurrent, 8) : 2;
    this.tokenFile = path.join(this.home, 'token');
    this.endpointFile = path.join(this.home, 'endpoint.json');
    this.journalFile = path.join(this.home, 'jobs.jsonl');
    this.taskSpacesFile = path.join(this.home, 'task-spaces.json');
    this.uiPreferencesFile = path.join(this.home, 'ui-preferences.json');
    this.onUiPreferencesChanged = typeof options.onUiPreferencesChanged === 'function' ? options.onUiPreferencesChanged : null;
    this.jobs = new Map();
    this.activeSyncJobs = new Set();
    this.server = null; this.executor = null; this.closing = false;
    this.loadTaskSpaces();
    for (const job of loadJournal(this.journalFile)) {
      if (typeof job.spaceId === 'string' && job.spaceId && job.spaceId !== 'personal') {
        this.subagentSpaceIds.set(job.id, job.spaceId);
      }
      // A task that was still running when the app stopped has an unknown
      // outcome: report it honestly and never re-run it automatically.
      if (ACTIVE.has(job.status)) this.jobs.set(job.id, { ...job, status: 'unknown', errorCode: 'CLI_RESTART_UNKNOWN', updatedAt: Date.now() });
      else this.jobs.set(job.id, job);
    }
    this.spaces = new CliBridgeSpaces(this, options.spaces || null);
  }

  get mikaCallbackToken() {
    return this._mikaCallbackToken;
  }

  ready() {
    if (this.closing) fail('SERVICE_CLOSED', 'CLI 桥已关闭。');
    this.assertOpen();
  }

  requiresReview(bot) {
    return this.nativeAdapter?.needsReview?.(bot) ?? needsReview(bot);
  }

  availabilityOf(bot) {
    try { return this.availabilityForBot(bot) || ''; }
    catch (_) { return 'MODEL_UNCONFIGURED'; }
  }

  isMikaBot(bot) {
    try { return Boolean(bot && this.mikaMcp && typeof this.mikaMcp.isBot === 'function' && this.mikaMcp.isBot(bot)); }
    catch (_) { return false; }
  }

  isAntigravityBot(bot) {
    try { return Boolean(bot && this.antigravityMcp && typeof this.antigravityMcp.isBot === 'function' && this.antigravityMcp.isBot(bot)); }
    catch (_) { return false; }
  }

  bots(principal = { kind: 'owner' }) {
    return (this.getState().bots || []).flatMap(bot => {
      const mika = this.isMikaBot(bot);
      const agy = this.isAntigravityBot(bot);
      if ((mika || agy) && principal.kind !== 'owner') return [];
      const caps = summarizeBotCapabilities(bot);
      const pendingReview = !mika && !agy && this.requiresReview(bot);
      const reason = pendingReview ? (principal.kind === 'owner' ? REVIEW_CODE : 'BOT_UNAVAILABLE')
        : (mika || agy) ? null : (this.availabilityOf(bot) || null);
      const textAvailable = (mika || agy) ? true : !reason;
      const workspaceAvailable = !pendingReview && !mika && !agy && principal.kind === 'owner' && this.nativeAdapter?.available(bot) === true;
      let subscription = null;
      if (!mika && !agy && bot.agent?.id && this.getSubscriptionSummary) {
        try { subscription = this.getSubscriptionSummary(bot) || null; } catch (_) {}
      }
      return [{
        id: bot.id,
        name: bot.name || bot.id,
        avatar: safeAvatar(bot.avatar),
        color: safeColor(bot.color),
        title: caps.title,
        capabilitySummary: caps.capabilitySummary,
        skillCount: caps.skillCount,
        skills: caps.skills,
        harness: mika ? 'mika-mcp' : (agy ? 'antigravity-mcp' : (bot.harness || '')),
        model: bot.model || '',
        providerId: bot.providerId || '',
        agentId: bot.agent?.id || null,
        nativeModel: bot.agent?.model || '',
        executionLocation: bot.executionLocation || 'local',
        ...(mika ? { phoneMode: 'mika-mcp' } : {}),
        ...(agy ? { antigravityMode: 'antigravity-mcp' } : {}),
        ...(subscription ? { subscription } : {}),
        textAvailable,
        workspaceAvailable,
        available: textAvailable || workspaceAvailable,
        reason,
        ...(pendingReview && principal.kind === 'owner' ? { action: 'review-previous', message: REVIEW_MESSAGE } : {}),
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
    if (this.isAntigravityBot(live)) {
      if (principal.kind !== 'owner') fail('CLI_SCOPE_DENIED', 'Antigravity 桌面控制 Bot 仅允许本机 owner 调用。');
      return live;
    }
    if (this.requiresReview(live)) {
      if (principal.kind !== 'owner') fail('BOT_UNAVAILABLE', '该 Bot 暂不可用。');
      fail(REVIEW_CODE, REVIEW_MESSAGE);
    }
    const reason = this.availabilityOf(live);
    if (reason) fail(reason, `该 Bot 当前不能经 CLI 执行（${reason}）。`);
    return live;
  }

  loadTaskSpaces() {
    try {
      if (!fs.existsSync(this.taskSpacesFile)) return;
      const stat = fs.lstatSync(this.taskSpacesFile);
      if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) || stat.size > 512 * 1024) return;
      const parsed = JSON.parse(fs.readFileSync(this.taskSpacesFile, 'utf8'));
      if (!plain(parsed) || !plain(parsed.tasks)) return;
      for (const [taskId, spaceId] of Object.entries(parsed.tasks)) {
        if (typeof taskId === 'string' && typeof spaceId === 'string' && spaceId && spaceId !== 'personal') {
          this.subagentSpaceIds.set(taskId, spaceId);
        }
      }
    } catch (_) {}
  }

  recordTaskSpace(taskId, spaceId) {
    if (!taskId || typeof spaceId !== 'string' || !spaceId || spaceId === 'personal') return;
    this.subagentSpaceIds.delete(taskId);
    this.subagentSpaceIds.set(taskId, spaceId);
    while (this.subagentSpaceIds.size > MAX_JOBS * 2) {
      const oldest = this.subagentSpaceIds.keys().next().value;
      if (oldest !== undefined) this.subagentSpaceIds.delete(oldest);
      else break;
    }
    try {
      privateDirectory(this.home);
      writeJson(this.taskSpacesFile, { version: 1, tasks: Object.fromEntries(this.subagentSpaceIds.entries()) });
      fs.chmodSync(this.taskSpacesFile, 0o600);
    } catch (_) {}
  }

  taskSpaceId(taskId, explicitSpaceId = null) {
    if (taskId && this.subagentSpaceIds.has(taskId)) return this.subagentSpaceIds.get(taskId);
    if (typeof explicitSpaceId === 'string' && explicitSpaceId) return explicitSpaceId;
    return 'personal';
  }

  journal(job, evidenceDigest) {
    try {
      fs.mkdirSync(this.home, { recursive: true, mode: 0o700 });
      fs.appendFileSync(this.journalFile, JSON.stringify({ id: job.id, botId: job.botId, botName: job.botName,
        status: job.status, createdAt: job.createdAt, updatedAt: job.updatedAt, errorCode: job.errorCode || null,
        ...(job.spaceId && job.spaceId !== 'personal' ? { spaceId: job.spaceId } : {}),
        ...(evidenceDigest ? { evidenceDigest } : {}) }) + '\n', { mode: 0o600 });
      return true;
    } catch (_) { this.journalError = true; return false; }
  }

  isReflectableTextBot(bot) {
    return Boolean(bot && bot.temporary !== true && !bot.organizationAdmission && !bot.organizationId && !bot.orgSpaceId &&
      !bot.workspaceInstanceId && (!bot.spaceId || bot.spaceId === 'personal') &&
      !['remote', 'node'].includes(bot.executionLocation) && !bot.nodeHostId &&
      !this.isMikaBot(bot) && !this.isAntigravityBot(bot));
  }

  canReflectTextTask(principal, bot, { tokenCtx, temporaryParent, spaceId } = {}) {
    return Boolean(this.onTaskReflection && this.authenticatedOwners.has(principal) && this.isReflectableTextBot(bot) &&
      !temporaryParent && (!tokenCtx?.spaceId || tokenCtx.spaceId === 'personal') && (!spaceId || spaceId === 'personal'));
  }

  taskBotMetadata(botId) {
    let bot = null;
    try { bot = this.getState().bots?.find(entry => entry.id === botId) || null; } catch (_) {}
    const isNative = Boolean(bot?.agent?.id);
    return {
      botAvatar: safeAvatar(bot?.avatar),
      botColor: safeColor(bot?.color),
      harness: this.isMikaBot(bot)
        ? 'mika-mcp'
        : (this.isAntigravityBot(bot)
          ? 'antigravity-mcp'
          : (bot?.harness || (isNative ? (bot.executorBinding?.transport || bot.agent.transport || bot.agent.id || '') : ''))),
      agentId: bot?.agent?.id || null,
      model: isNative ? (bot?.agent?.model || bot?.model || '') : (bot?.model || bot?.agent?.model || ''),
    };
  }

  setSubagentOptions(taskId, opts) {
    if (!taskId) return;
    this.subagentOptions.delete(taskId);
    this.subagentOptions.set(taskId, opts);
    while (this.subagentOptions.size > MAX_JOBS * 2) {
      const oldest = this.subagentOptions.keys().next().value;
      if (oldest !== undefined) this.subagentOptions.delete(oldest);
      else break;
    }
  }

  setTaskActivity(taskId, activity) {
    if (!taskId) return null;
    const normalized = cloneActivity(activity);
    this.taskActivity.delete(taskId);
    this.taskActivity.set(taskId, normalized);
    while (this.taskActivity.size > MAX_JOBS * 2) {
      const oldest = this.taskActivity.keys().next().value;
      if (oldest !== undefined) this.taskActivity.delete(oldest);
      else break;
    }
    try {
      this.onExternalTaskProgress({ id: taskId, activity: cloneActivity(activity) });
    } catch (_) {}
    return normalized;
  }

  recordTaskActivity(taskId, progress, kind = 'executor', fallbackPhase = 'running') {
    if (!taskId) return emptyActivity(fallbackPhase);
    const next = normalizeProgressIntoActivity(progress, this.taskActivity.get(taskId) || null, kind, fallbackPhase);
    return this.setTaskActivity(taskId, next);
  }

  recordNativeTaskEvent(taskId, event) {
    if (!taskId || !event || typeof event !== 'object') return null;
    const prev = cloneActivity(this.taskActivity.get(taskId) || null, 'running');
    if (event.statusOnly) {
      const phase = sanitizeExternalPreview(String(event.phase || prev.phase || 'running'), 40) || prev.phase;
      return this.setTaskActivity(taskId, { ...prev, phase });
    }
    const steps = prev.steps.map(step => ({ ...step }));
    let stepMap = this.nativeStepIndex.get(taskId);
    if (!stepMap) {
      while (this.nativeStepIndex.size >= MAX_JOBS * 2) {
        const oldest = this.nativeStepIndex.keys().next().value;
        if (oldest !== undefined) this.nativeStepIndex.delete(oldest);
        else break;
      }
      stepMap = new Map();
      this.nativeStepIndex.set(taskId, stepMap);
    }
    const now = Date.now();
    const callId = typeof event.callId === 'string' && event.callId
      ? event.callId
      : (typeof event.id === 'string' && event.id ? event.id : '');
    const nextStatus = ['running', 'completed', 'failed'].includes(event.status) ? event.status : 'running';
    const phase = sanitizeExternalPreview(String(event.phase || prev.phase || 'executing'), 40) || 'executing';
    let toolCount = prev.toolCount;

    const existingIdx = callId && stepMap.has(callId) ? stepMap.get(callId) : -1;
    const existing = existingIdx >= 0 && existingIdx < steps.length ? steps[existingIdx] : null;
    if (existing && existing.status === 'running') {
      existing.status = nextStatus;
      if (event.summary !== undefined && String(event.summary).trim()) {
        existing.summary = sanitizeExternalPreview(String(event.summary), STEP_SUMMARY_LIMIT);
      }
      if (event.label !== undefined && String(event.label).trim()) {
        existing.label = sanitizeExternalPreview(String(event.label), STEP_LABEL_LIMIT);
      }
      if (nextStatus === 'running') {
        existing.endedAt = null;
        existing.durationMs = null;
      } else {
        const endedAt = Number.isFinite(event.endedAt) ? event.endedAt : now;
        existing.endedAt = endedAt;
        existing.durationMs = Number.isFinite(event.durationMs) && event.durationMs >= 0
          ? event.durationMs
          : (Number.isFinite(existing.startedAt) ? Math.max(0, endedAt - existing.startedAt) : 0);
        stepMap.delete(callId);
      }
    } else {
      if (steps.length >= MAX_ACTIVITY_STEPS) {
        steps.shift();
        for (const [k, idx] of stepMap.entries()) {
          if (idx <= 0) stepMap.delete(k);
          else stepMap.set(k, idx - 1);
        }
      }
      const startedAt = Number.isFinite(event.startedAt) ? event.startedAt : now;
      const endedAt = nextStatus === 'running'
        ? null
        : (Number.isFinite(event.endedAt) ? event.endedAt : now);
      const durationMs = nextStatus === 'running'
        ? null
        : (Number.isFinite(event.durationMs) && event.durationMs >= 0
          ? event.durationMs
          : Math.max(0, endedAt - startedAt));
      const newStep = sanitizeActivityStep({
        name: event.name || 'native_tool',
        label: event.label || event.title || event.name || 'native_tool',
        summary: event.summary || '',
        status: nextStatus,
        startedAt,
        endedAt,
        durationMs,
      }, now);
      steps.push(newStep);
      if (callId && nextStatus === 'running') {
        stepMap.set(callId, steps.length - 1);
      }
      toolCount = Math.max(steps.length, toolCount + 1);
    }

    return this.setTaskActivity(taskId, {
      toolCount: Math.max(steps.length, toolCount),
      stepCount: steps.length,
      phase,
      steps,
    });
  }

  finalizeNativeTaskActivity(taskId, terminalStatus, task = null) {
    if (!taskId) return emptyActivity(terminalStatus);
    const endedAt = Number.isFinite(task?.endedAt) && task.endedAt > 0 ? task.endedAt : Date.now();
    const finalized = this.finalizeTaskActivity(taskId, terminalStatus, null, endedAt);
    this.nativeStepIndex.delete(taskId);
    try {
      let mapped = task;
      if (typeof this.nativeAdapter?.owns === 'function' && this.nativeAdapter.owns(taskId)) {
        try { mapped = this.nativeAdapter.get(taskId, { kind: 'owner' }); } catch (_) {}
      }
      if (mapped) {
        if (TERMINAL.has(terminalStatus)) {
          const errorCode = mapped.errorCode || task?.errorCode || (terminalStatus === 'unknown' ? 'CLI_NATIVE_OUTCOME_UNKNOWN' : null);
          if (mapped.status !== terminalStatus || mapped.errorCode !== errorCode) {
            mapped = { ...mapped, status: terminalStatus, errorCode };
          }
        }
        const previewSource = ['failed', 'canceled', 'unknown'].includes(terminalStatus)
          ? (task?.error || task?.errorMessage || mapped?.errorMessage || mapped?.errorCode || task?.output || task?.instruction || mapped?.promptPreview || '')
          : (terminalStatus === 'completed'
            ? (task?.output || mapped?.result?.text || task?.instruction || mapped?.promptPreview || '')
            : (task?.output || task?.error || task?.instruction || mapped?.promptPreview || ''));
        this.emitExternalTaskEvent(this.snapshot(mapped), previewSource);
      }
    } catch (_) {}
    return finalized;
  }

  notifyNativeTaskStatus(taskId, status, task = null) {
    if (!taskId || typeof status !== 'string') return null;
    const nextStatus = status.trim();
    if (!EXTERNAL_EVENT_STATUSES.has(nextStatus)) return null;
    if (TERMINAL.has(nextStatus)) {
      return this.finalizeNativeTaskActivity(taskId, nextStatus, task);
    }
    // The board may signal synchronously inside submit(), before dispatch
    // has recorded the owning workspace. dispatch publishes the first row.
    if (!this.taskActivity.has(taskId) || TERMINAL.has(this.lastExternalTaskStatus.get(taskId))) return null;
    let mapped = task;
    if (typeof this.nativeAdapter?.owns === 'function' && this.nativeAdapter.owns(taskId)) {
      try { mapped = this.nativeAdapter.get(taskId, { kind: 'owner' }); } catch (_) { return null; }
    }
    if (!mapped || mapped.id !== taskId || mapped.status !== nextStatus) return null;
    const prevActivity = this.taskActivity.get(taskId);
    if ((!prevActivity.phase || ACTIVE.has(prevActivity.phase)) && prevActivity.phase !== nextStatus) {
      this.setTaskActivity(taskId, { ...prevActivity, phase: nextStatus });
    }
    const snap = this.snapshot(mapped);
    this.emitExternalTaskEvent(snap, task?.instruction || task?.prompt || mapped?.promptPreview || '');
    return snap;
  }

  finalizeTaskActivity(taskId, terminalStatus, result = null, endedAt = Date.now()) {
    if (!taskId) return emptyActivity(terminalStatus);
    let current = this.taskActivity.get(taskId) || null;
    if (result && typeof result === 'object' && (Array.isArray(result.steps) || Number.isFinite(result.toolCount))) {
      current = normalizeProgressIntoActivity({
        phase: terminalStatus,
        toolCount: result.toolCount,
        steps: result.steps,
      }, current, 'executor', terminalStatus);
    }
    const finalized = finalizeActivity(current || emptyActivity(terminalStatus), terminalStatus, endedAt);
    return this.setTaskActivity(taskId, finalized);
  }

  activityForTask(taskId, status, { mikaProgress = null, antigravityProgress = null, existingActivity = null, endedAt = null } = {}) {
    const fallbackPhase = status || 'queued';
    let current = existingActivity ? cloneActivity(existingActivity, fallbackPhase) : (this.taskActivity.get(taskId) || null);
    if (!current && mikaProgress) {
      current = normalizeProgressIntoActivity(mikaProgress, null, 'mika', fallbackPhase);
    } else if (!current && antigravityProgress) {
      current = normalizeProgressIntoActivity(antigravityProgress, null, 'antigravity', fallbackPhase);
    }
    if (!current) current = emptyActivity(fallbackPhase);
    if (TERMINAL.has(status)) {
      return finalizeActivity(current, status, endedAt || Date.now());
    }
    return cloneActivity(current, fallbackPhase);
  }

  snapshot(job) {
    const { controller, evidenceDigest, ...view } = job;
    const promptSource = job.promptPreview ?? job.prompt ?? job.instruction ?? job.title ?? '';
    const activity = this.activityForTask(job.id, job.status, {
      mikaProgress: job.mika || null,
      antigravityProgress: job.antigravity || null,
      existingActivity: job.activity || null,
      endedAt: job.updatedAt || null,
    });
    if (job.status === 'queued' && job.queueBlock?.code === REVIEW_CODE) activity.phase = 'awaiting-review';
    const meta = this.taskBotMetadata(job.botId);
    const spaceId = this.taskSpaceId(job.id, job.spaceId);
    return {
      ...view,
      ...meta,
      ...(view.executionKind === 'native' && typeof view.model === 'string' ? { model: view.model } : {}),
      spaceId,
      promptPreview: sanitizeExternalPreview(promptSource),
      activity,
    };
  }

  buildOwnerResearchOption() {
    const { createOwnerResearchDependency } = require('./owner-research-tools');
    const allowKnowledge = typeof this.knowledge === 'function';
    return {
      invoke: createOwnerResearchDependency({
        knowledge: allowKnowledge ? this.knowledge : null,
      }),
      allowWebRead: true,
      allowKnowledge,
    };
  }

  buildOwnerWorkspaceOption({ botId, cwd, accessMode, guard, signal }) {
    const { createHarnessCodingDependency } = require('./harness-coding-tools');
    return {
      cwd,
      accessMode,
      harnessInvoke: createHarnessCodingDependency({
        scope: () => ({ botId, cwd }),
        guard,
        signal,
      }),
    };
  }

  readUiPreferencesRecord() {
    const fallback = { version: 1, mcpUiSkin: DEFAULT_MCP_UI_SKIN, updatedAt: null };
    try {
      if (!fs.existsSync(this.uiPreferencesFile)) return fallback;
      const stat = fs.lstatSync(this.uiPreferencesFile);
      if (!stat.isFile() || stat.size > 64 * 1024) return fallback;
      const parsed = JSON.parse(fs.readFileSync(this.uiPreferencesFile, 'utf8'));
      if (!plain(parsed)) return fallback;
      const skin = normalizeMcpUiSkin(parsed.mcpUiSkin);
      if (!skin) return fallback;
      return {
        version: 1,
        mcpUiSkin: skin,
        updatedAt: Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : null,
      };
    } catch (_) {
      return fallback;
    }
  }

  getUiPreferences(_principal = { kind: 'owner' }) {
    const record = this.readUiPreferencesRecord();
    return {
      ok: true,
      mcpUiSkin: record.mcpUiSkin,
      availableSkins: [...MCP_UI_SKINS],
      updatedAt: record.updatedAt,
    };
  }

  setUiPreferences(input, principal = { kind: 'owner' }) {
    if (principal?.kind !== 'owner') {
      throw Object.assign(new Error('仅本机拥有者可修改 MCP 展示皮肤。'), { code: 'CLI_SCOPE_DENIED', httpStatus: 403 });
    }
    if (!plain(input) || Object.keys(input).some(key => key !== 'mcpUiSkin') || !MCP_UI_SKINS.includes(input.mcpUiSkin)) {
      fail('INVALID_ARGUMENT', '无效的 MCP 展示皮肤。');
    }
    privateDirectory(this.home);
    const record = { version: 1, mcpUiSkin: input.mcpUiSkin, updatedAt: Date.now() };
    writeJson(this.uiPreferencesFile, record);
    fs.chmodSync(this.uiPreferencesFile, 0o600);
    const payload = this.getUiPreferences(principal);
    try { this.onUiPreferencesChanged?.(payload); } catch (_) {}
    return payload;
  }

  taskResponse(task, principal) {
    const uiSkin = this.getUiPreferences(principal).mcpUiSkin;
    try {
      const listed = this.tasks({ limit: 8 }, principal);
      const recentTasks = task && !listed.some(row => row.id === task.id) ? [task, ...listed].slice(0, 8) : listed;
      return { ok: true, task, recentTasks, uiSkin };
    } catch (_) {
      return { ok: true, task, recentTasks: [], recentTasksError: 'RECENT_TASKS_UNAVAILABLE', uiSkin };
    }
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
      temporaryParent: studioInfo?.thread?.temporary === true || parent?.temporary === true,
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
    const previous = this.lastExternalTaskStatus.get(id);
    if (previous === status || TERMINAL.has(previous) && ACTIVE.has(status) ||
        previous === 'running' && status === 'queued') return;
    this.lastExternalTaskStatus.set(id, status);
    if (this.lastExternalTaskStatus.size > MAX_JOBS * 2) {
      const oldestKey = this.lastExternalTaskStatus.keys().next().value;
      if (oldestKey !== undefined) this.lastExternalTaskStatus.delete(oldestKey);
    }
    const act = cloneActivity(task.activity || this.taskActivity.get(id) || null, status);
    if (status === 'queued' && task.queueBlock?.code === REVIEW_CODE) act.phase = 'awaiting-review';
    const provenance = taskProvenance(task);
    const payload = {
      id,
      botId: String(task.botId || ''),
      botName: sanitizeExternalPreview(String(task.botName || task.botId || ''), 80),
      status,
      errorCode: sanitizeExternalPreview(task.errorCode, 80) || null,
      createdAt: Number.isFinite(task.createdAt) ? task.createdAt : Date.now(),
      updatedAt: Number.isFinite(task.updatedAt) ? task.updatedAt : Date.now(),
      preview: sanitizeExternalPreview(rawPreview),
      ...(provenance ? { provenance } : {}),
      activity: {
        toolCount: act.toolCount,
        stepCount: act.stepCount,
        phase: act.phase,
        steps: act.steps.slice(-5),
      },
    };
    try {
      this.onExternalTaskEvent(payload);
    } catch (_) {}
  }

  activityView(task) {
    const view = { ...task, provenance: taskProvenance(task) };
    // Delivery can still be unknown after the underlying process exited.
    if (this.lastExternalTaskStatus.get(task.id) === 'unknown' && task.status !== 'unknown') {
      view.status = 'unknown';
      view.errorCode ||= 'CLI_NATIVE_OUTCOME_UNKNOWN';
    }
    return view;
  }

  emitSubagentChanged(task) {
    if (!task || task.acceptedCommand?.ownerNamespace !== SUBAGENT_NAMESPACE) return;
    const snap = this.subagentSnapshot(task);
    const threadId = task.studioThreadId || task.acceptedCommand?.studioThreadId || snap.parent?.threadId || task.conversationId || null;
    const nativeThreadId = snap.parent?.nativeThreadId || task.parentNativeThreadId || task.acceptedCommand?.parentNativeThreadId || null;
    try {
      this.onSubagentChanged({
        spaceId: this.taskSpaceId(task.id, task.spaceId),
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
      : (['failed', 'canceled', 'unknown'].includes(snap.status)
        ? (task.error || task.errorMessage || task.resultError || snap.errorCode || task.title || '')
        : (task.title || task.prompt || ''));
    this.emitExternalTaskEvent(snap, previewSource);
  }

  async dispatch({ bot, text, workspace, accessMode, requestId, parentThreadId, spaceId }, principal = { kind: 'owner' }, { delegationToken, codexThreadId, automationGuard } = {}) {
    this.ready();
    if (automationGuard) {
      if (typeof automationGuard !== 'function' || principal.kind !== 'owner' || (spaceId !== undefined && spaceId !== 'personal') ||
          !REQUEST_ID.test(requestId || '') || delegationToken || parentThreadId || codexThreadId) {
        fail('CLI_SCOPE_DENIED', '后台自动发单必须使用本机拥有者的固定请求。');
      }
      automationGuard();
    }
    const effectiveSpaceId = spaceId === undefined ? 'personal' : spaceId;
    if (effectiveSpaceId !== 'personal') {
      if (principal.kind !== 'owner') {
        throw Object.assign(new Error('仅本机 owner 可向工作空间派发任务。'), { code: 'CLI_SCOPE_DENIED', httpStatus: 403 });
      }
      const memberCheck = this.resolveBot(bot);
      await this.spaces.assertSpaceMember(effectiveSpaceId, memberCheck.id);
    }
    if ((requestId !== undefined || parentThreadId !== undefined || codexThreadId !== undefined) && principal.kind !== 'owner') {
      throw Object.assign(new Error('异步子任务仅可从本机 owner 入口派发。'), { code: 'CLI_SCOPE_DENIED', httpStatus: 403 });
    }
    this.requireScope(principal, 'bot:invoke');
    if (accessMode !== undefined) {
      if (principal.kind !== 'owner') {
        throw Object.assign(new Error('工程权限设置只允许本机 owner。'), { code: 'CLI_SCOPE_DENIED', httpStatus: 403 });
      }
      if (!['read-only', 'workspace-write'].includes(accessMode)) {
        fail('INVALID_ARGUMENT', 'accessMode 仅支持 read-only 或 workspace-write。');
      }
      if (workspace === undefined) {
        fail('INVALID_ARGUMENT', '指定 accessMode 时必须同时提供绝对工程目录 workspace。');
      }
    }
    if (codexThreadId !== undefined && (typeof codexThreadId !== 'string' || !UUID.test(codexThreadId))) {
      fail('INVALID_ARGUMENT', 'Codex 会话标识格式无效。');
    }
    let workspaceOptions = null;
    if (workspace !== undefined && accessMode === undefined) {
      // Case A: Native workspace execution (sync or async requestId)
      if (principal.kind !== 'owner') fail('CLI_SCOPE_DENIED', '工程派单只允许本机 owner。');
      const entry = this.resolveBot(bot);
      this.requireOwnBot(principal, entry.id);
      if (requestId !== undefined || parentThreadId !== undefined) {
        if (parentThreadId !== undefined || typeof requestId !== 'string' || !REQUEST_ID.test(requestId)) {
          fail('INVALID_ARGUMENT', '异步原生工程任务需要 UUID v4 请求 ID。');
        }
        const liveNative = this.getState().bots?.find(b => b.id === entry.id);
        // The adapter must see a repeated request ID even while a new dispatch is blocked.
        if (this.nativeAdapter?.supports?.(liveNative) ?? this.nativeAdapter?.available(liveNative)) {
          this.beforeMutation();
          automationGuard?.();
          const retainGuard = automationGuard && !this.nativeAutomationGuards.has(requestId);
          if (retainGuard) this.nativeAutomationGuards.set(requestId, automationGuard);
          let sub;
          try {
            sub = this.nativeAdapter.submit({
              botId: entry.id, text, workspace, requestId,
              ...(automationGuard ? { automation: true } : {}),
            }, principal);
          } catch (error) {
            if (retainGuard) this.nativeAutomationGuards.delete(requestId);
            throw error;
          }
          this.recordTaskSpace(sub.id, effectiveSpaceId);
          if (!this.taskActivity.has(sub.id)) this.setTaskActivity(sub.id, emptyActivity('queued'));
          const snap = this.snapshot(sub);
          this.emitExternalTaskEvent(snap, text);
          return snap;
        }
        fail('INVALID_ARGUMENT', '异步文字任务不支持直接传入 workspace；请为 DSH Bot 指定 accessMode，或选择原生执行器 Bot。');
      }
      if (!this.nativeAdapter) fail('CLI_NATIVE_UNAVAILABLE', '原生工程入口尚未接线。');
      this.beforeMutation();
      const task = await this.nativeAdapter.submit({ botId: entry.id, text, workspace }, principal);
      this.recordTaskSpace(task.id, effectiveSpaceId);
      if (!this.taskActivity.has(task.id)) this.setTaskActivity(task.id, emptyActivity(task.status));
      const snap = this.snapshot(task);
      this.emitExternalTaskEvent(snap, text);
      return snap;
    }
    if (accessMode !== undefined) {
      // Case B: DSH / API Bot real workspace tools
      const root = workspaceIdentity(workspace);
      const checkedBot = this.requireBot(bot, principal);
      if (this.isMikaBot(checkedBot) || this.isAntigravityBot(checkedBot)) {
        fail('INVALID_ARGUMENT', '仅 DSH / API Bot 支持 accessMode 工作区工具模式。');
      }
      if (requestId !== undefined || parentThreadId !== undefined) {
        if (typeof requestId !== 'string' || !REQUEST_ID.test(requestId) ||
            (parentThreadId !== undefined && (typeof parentThreadId !== 'string' || !UUID.test(parentThreadId)))) {
          fail('INVALID_ARGUMENT', '异步工作区任务需要 UUID v4 请求 ID 与有效的可选父会话 ID。');
        }
        if (parentThreadId !== undefined && codexThreadId !== undefined && parentThreadId !== codexThreadId) {
          fail('DELEGATION_PARENT_MISMATCH', '父会话标识与宿主会话标识不匹配。');
        }
        return this.dispatchSubagent({
          bot,
          text,
          requestId,
          parentThreadId: parentThreadId || codexThreadId,
          workspaceBinding: root,
          accessMode,
          spaceId: effectiveSpaceId,
        }, principal, { delegationToken, automationGuard });
      }
      workspaceOptions = { cwd: root.cwd, accessMode };
    } else if (requestId !== undefined || parentThreadId !== undefined) {
      // Case C async: No workspace, owner DSH/API/Mika/AGY Bot
      if (typeof requestId !== 'string' || !REQUEST_ID.test(requestId) ||
          (parentThreadId !== undefined && (typeof parentThreadId !== 'string' || !UUID.test(parentThreadId)))) {
        fail('INVALID_ARGUMENT', '异步任务需要 UUID v4 请求 ID，可选有效 Codex 会话 ID，且仅支持文字。');
      }
      if (parentThreadId !== undefined && codexThreadId !== undefined && parentThreadId !== codexThreadId) {
        fail('DELEGATION_PARENT_MISMATCH', '父会话标识与宿主会话标识不匹配。');
      }
      return this.dispatchSubagent({ bot, text, requestId, parentThreadId: parentThreadId || codexThreadId, spaceId: effectiveSpaceId }, principal, { delegationToken, automationGuard });
    }
    const delegationInfo = await this.resolveDelegationInput({ principal, parentThreadId: codexThreadId, delegationToken });
    // Visibility first: a grant principal must not learn anything about bots
    // outside its publication, including why they are unavailable.
    const entry = this.resolveBot(bot);
    this.requireOwnBot(principal, entry.id);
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
      spaceId: effectiveSpaceId,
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
      spaceId: effectiveSpaceId,
      delegationChain: nextChain, delegationDepth: nextChain.length,
      promptPreview: sanitizeExternalPreview(text),
      ...(workspaceOptions ? { workspace: workspaceOptions.cwd, accessMode: workspaceOptions.accessMode } : {}),
      ...(this.isMikaBot(live) ? { phoneMode: 'mika-mcp' } : {}),
      ...(this.isAntigravityBot(live) ? { antigravityMode: 'antigravity-mcp' } : {}),
      controller: new AbortController() };
    const reflectable = this.canReflectTextTask(principal, live, { ...delegationInfo, spaceId: effectiveSpaceId });
    this.jobs.set(id, job);
    this.recordTaskSpace(id, effectiveSpaceId);
    this.recordTaskActivity(id, { phase: 'running', toolCount: 0, stepCount: 0, steps: [] });
    this.journal(job);
    this.emitExternalTaskEvent(job, text);
    const finish = (status, extra = {}, rawResult = null, resultEvidence = rawResult) => {
      if (TERMINAL.has(job.status)) return;
      job.status = status; job.updatedAt = Date.now(); Object.assign(job, extra);
      this.finalizeTaskActivity(id, status, rawResult, job.updatedAt);
      let evidenceDigest;
      if (reflectable && !job.controller.signal.aborted &&
          (status === 'failed' || (status === 'completed' && extra.result?.text.trim()))) {
        try {
          if (!resultEvidence?.outcomeUnknown && !resultEvidence?.resultPending &&
              resultEvidence?.completionStatus !== 'unknown' && resultEvidence?.completion?.status !== 'unknown') {
            evidenceDigest = status === 'completed'
              ? crypto.createHash('sha256').update(extra.result.text).digest('hex')
              : crypto.createHash('sha256').update(JSON.stringify([id, extra.errorCode, extra.errorMessage])).digest('hex');
          }
        } catch (_) {}
      }
      const journaled = this.journal(job, evidenceDigest);
      if (journaled === true && evidenceDigest) {
        try {
          Promise.resolve(this.onTaskReflection({
            source: 'cli', spaceId: 'personal', botId: live.id, eventId: id, runId: id, taskId: id,
            title: job.promptPreview, outcome: status, evidenceDigest, settledAt: job.updatedAt,
            planText: extra.result?.text || '', requestPlan: text, criteria: [],
          })).catch(() => {});
        } catch (_) {}
      }
      const previewSource = status === 'completed'
        ? (extra?.result?.text || text)
        : (extra?.errorMessage || extra?.errorCode || text);
      this.emitExternalTaskEvent(job, previewSource);
    };
    const guard = () => {
      this.ready();
      const current = this.getState().bots?.find(bot2 => bot2.id === live.id);
      if (!current) fail('BOT_NOT_FOUND', 'Bot 已在执行期间被删除。');
      if (this.isMikaBot(current) || this.isAntigravityBot(current)) return;
      const reason = this.availabilityOf(current);
      if (reason) fail(reason, 'Bot 的执行配置已改变。');
    };
    const ownerResearch = principal.kind === 'owner' && !this.isMikaBot(live) && !this.isAntigravityBot(live)
      ? this.buildOwnerResearchOption()
      : null;
    const ownerWorkspace = principal.kind === 'owner' && workspaceOptions && !this.isMikaBot(live) && !this.isAntigravityBot(live)
      ? this.buildOwnerWorkspaceOption({
        botId: live.id,
        cwd: workspaceOptions.cwd,
        accessMode: workspaceOptions.accessMode,
        guard,
        signal: job.controller.signal,
      })
      : null;
    const mikaCallerNode = [...(delegationInfo.baseChain || [])].reverse().find(n => n?.kind === 'bot' && n.id);
    const mikaCallerBot = mikaCallerNode
      ? (this.getState()?.bots || []).find(b => b && b.id === mikaCallerNode.id) || { id: mikaCallerNode.id, name: mikaCallerNode.id }
      : live;
    const execute = () => this.isMikaBot(live)
      ? this.observeExecution({ id, botId: live.id, signal: job.controller.signal }, () =>
          this.mikaMcp.run({
            botId: live.id,
            callerBotId: mikaCallerBot.id,
            callerBotName: mikaCallerBot.name || mikaCallerBot.id,
            text,
            signal: job.controller.signal,
            guard,
            onProgress: progress => {
              job.mika = progress;
              this.recordTaskActivity(id, progress, 'mika');
              job.updatedAt = Date.now();
            },
          })
        )
      : this.isAntigravityBot(live)
        ? this.observeExecution({ id, botId: live.id, signal: job.controller.signal }, () =>
            this.antigravityMcp.run({
              botId: live.id,
              text,
              requestId: id,
              signal: job.controller.signal,
              guard,
              onProgress: progress => {
                job.antigravity = progress;
                this.recordTaskActivity(id, progress, 'antigravity');
                job.updatedAt = Date.now();
              },
            })
          )
      : runWithDelegationContext(syncCtx, () => this.executor.execute({
          id, botId: live.id, messages: [{ role: 'user', text }],
          signal: job.controller.signal, origin: { channel: 'cli' }, guard, delegationContext: syncCtx,
          ...(ownerWorkspace ? { ownerWorkspace } : {}),
          ...(ownerResearch ? { ownerResearch } : {}),
          onProgress: progress => {
            this.recordTaskActivity(id, progress, 'executor');
            job.updatedAt = Date.now();
          },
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
            ...(result.conversationId ? { conversationId: result.conversationId } : {}),
            ...(result.verified !== undefined && result.verified !== null ? { verified: result.verified } : {}),
          },
        }, result))
        .catch(error => {
          const status = (error?.outcomeUnknown === true || error?.completionStatus === 'unknown')
            ? 'unknown'
            : (job.controller.signal.aborted ? 'canceled' : 'failed');
          finish(status, { errorCode: error?.code || 'CLI_EXECUTION_ERROR', errorMessage: String(error?.message || error).slice(0, 300) }, null, error);
        })
        .finally(() => {
          this.activeSyncJobs.delete(syncEntry);
          resolveEntry();
        });
    });
    return this.snapshot(job);
  }

  async dispatchSubagent({ bot, text, requestId, parentThreadId, workspaceBinding, accessMode, spaceId }, principal = { kind: 'owner' }, { delegationToken, automationGuard } = {}) {
    const workspace = workspaceBinding?.cwd;
    if (typeof bot !== 'string' || !bot.trim() || typeof text !== 'string' || !text.trim() || text.length > TEXT_LIMIT) {
      fail('INVALID_ARGUMENT', '异步任务需要 Bot 和有效的文字指令。');
    }
    const effectiveSpaceId = typeof spaceId === 'string' && spaceId ? spaceId : 'personal';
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
      ...(automationGuard ? { automation: true } : {}),
      ...(delegationInfo.studioThreadId ? { studioThreadId: delegationInfo.studioThreadId } : {}),
      ...(workspace !== undefined ? { workspace, accessMode } : {}),
      ...(effectiveSpaceId !== 'personal' ? { spaceId: effectiveSpaceId } : {}) };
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
    automationGuard?.();
    if (this.runningCount() >= this.maxConcurrent) fail('CLI_BUSY', '本机派单正在执行，请稍后查询或提交。');
    const current = this.requireBot(live.id);
    const delegator = this.getState().bots?.find(entry => entry.id === delegationInfo.tokenCtx?.originBotId);
    const verifiedParent = subagentParent(delegationInfo.parent?.threadId);
    const conversationId = (verifiedParent && verifiedParent.provider === 'codex' && verifiedParent.nativeThreadId === parentThreadId)
      ? verifiedParent.threadId
      : (delegationInfo.studioThreadId || undefined);
    const ownerKind = resolveOwnerKind({ schemaVersion: 1, routerVersion: ROUTER_VERSION, entrypoint: 'taskboard', scopeRef: OWNER_SCOPE, kind: 'submit' });
    const hadSubOpts = this.subagentOptions.has(id);
    const hasOptions = workspace !== undefined || Boolean(automationGuard);
    if (hasOptions) {
      this.setSubagentOptions(id, { workspace, workspaceBinding, accessMode, automationGuard });
    }
    let acceptance;
    try {
      acceptance = board.accept({
        scopeRef: OWNER_SCOPE, logicalTarget: 'bot:' + current.id, ownerNamespace: SUBAGENT_NAMESPACE,
        idempotencyKey: requestId, ownerKind, requestDigest,
        cliWorkspace: workspaceBinding ? { ...workspaceBinding, accessMode } : null,
        delegationChain: nextChain,
        delegationDepth: nextChain.length,
        ...(delegationInfo.rootId ? { rootId: delegationInfo.rootId } : {}),
        ...(delegationInfo.cwd ? { cwd: delegationInfo.cwd } : {}),
        planHash: digest({ entrypoint: SUBAGENT_NAMESPACE, botId: current.id, providerId: current.providerId || '',
          model: current.model || '', harness: current.harness || '', conversationId: conversationId || null }),
        taskInput: {
          id, botId: current.id, botName: current.name || current.id, title: text,
          instruction: text, prompt: text, requestId,
          ...(automationGuard ? { automationRequestId: requestId } : {}),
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
    } catch (error) {
      if (hasOptions && !hadSubOpts) this.subagentOptions.delete(id);
      throw error;
    }
    if (!['accepted', 'duplicate'].includes(acceptance.status)) {
      if (hasOptions && !hadSubOpts) this.subagentOptions.delete(id);
      fail(acceptance.code || 'TASK_ACCEPTANCE_UNKNOWN', '受理未确认，请按原请求 ID 核对。');
    }
    const acceptedTask = board.get(id);
    if (acceptance.status === 'accepted') {
      this.recordTaskSpace(id, effectiveSpaceId);
      if (!automationGuard && acceptedTask && this.canReflectTextTask(principal, current, { ...delegationInfo, spaceId: effectiveSpaceId })) {
        this.reflectionTasks.add(acceptedTask);
      }
    }
    return this.subagentSnapshot(acceptedTask);
  }

  subagentSnapshot(task) {
    const chain = task.acceptedCommand?.delegationChain || task.delegationChain || [];
    const depth = Number.isInteger(task.acceptedCommand?.delegationDepth)
      ? task.acceptedCommand.delegationDepth
      : (Number.isInteger(task.delegationDepth) ? task.delegationDepth : chain.length);
    const studioThreadId = task.studioThreadId || task.acceptedCommand?.studioThreadId || null;
    const mikaProgress = this.mikaTaskProgress.get(task.id) || null;
    const antigravityProgress = this.antigravityTaskProgress.get(task.id) || null;
    const subOpts = this.subagentOptions.get(task.id) || null;
    const saved = task.acceptedCommand?.cliWorkspace;
    const workspace = saved?.cwd || subOpts?.workspace;
    const status = subagentStatus(task);
    const updatedAt = task.endedAt || task.startedAt || task.createdAt;
    const activity = this.activityForTask(task.id, status, {
      mikaProgress,
      antigravityProgress,
      endedAt: task.endedAt || updatedAt || null,
    });
    const receipt = { id: task.id, requestId: task.requestId, botId: task.botId, botName: task.botName,
      ...this.taskBotMetadata(task.botId),
      spaceId: this.taskSpaceId(task.id, task.spaceId),
      promptPreview: sanitizeExternalPreview(task.prompt || task.instruction || task.title || ''),
      status,
      createdAt: task.createdAt, updatedAt,
      parent: subagentParent(task.conversationId, task),
      ...(studioThreadId ? { studioThreadId } : {}),
      ...(workspace ? { workspace, accessMode: saved?.accessMode || subOpts?.accessMode } : {}),
      ...(saved !== undefined ? { workspaceIdentity: saved && { cwd: saved.cwd, dev: saved.dev, ino: saved.ino } } : {}),
      delegationChain: chain,
      delegationDepth: depth,
      ...(mikaProgress ? { mika: mikaProgress } : {}),
      ...(antigravityProgress ? { antigravity: antigravityProgress } : {}),
      activity,
      ...(status === 'completed' ? { result: { text: task.output } } : {}),
      ...(task.errorCode ? { errorCode: task.errorCode } : {}),
    };
    if (status !== 'queued' || task.startedAt) return receipt;
    const bot = this.getState().bots?.find(row => row.id === task.botId);
    return projectQueueState(receipt, bot, this.nativeAdapter?.inspectExecutor);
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
        status: subagentStatus(row),
        studioThreadId: row.studioThreadId || row.acceptedCommand.studioThreadId || null,
        conversationId: row.conversationId || null, parentNativeThreadId: row.parentNativeThreadId || null,
        parentTaskId, unresolvedParent: !parentTaskId && chain.at(-2)?.kind === 'bot' };
    });
  }

  agentDelegationSummary(task) {
    const receiptRef = row => ({ id: row.id, botName: row.botName, status: subagentStatus(row) });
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
    if (this.nativeAdapter?.owns(id)) return this.snapshot(this.nativeAdapter.get(id, principal));
    const job = this.jobs.get(id);
    if (!job) fail('CLI_TASK_NOT_FOUND', '任务不存在或不属于本机 CLI。');
    this.requireOwnBot(principal, job.botId);
    return this.snapshot(job);
  }

  tasks({ bot, status, spaceId, limit } = {}, principal = { kind: 'owner' }) {
    this.requireScope(principal, 'bot:read');
    const subagents = principal.kind === 'owner' ? this.executor?.board?.list()
      .filter(task => task.acceptedCommand?.ownerNamespace === SUBAGENT_NAMESPACE)
      .map(task => this.subagentSnapshot(task)) || [] : [];
    let list = [...this.jobs.values(), ...subagents, ...(principal.kind === 'owner' && this.nativeAdapter ? this.nativeAdapter.list(principal) : [])]
      .sort((a, b) => b.createdAt - a.createdAt);
    if (principal.kind === 'grant') list = list.filter(job => job.botId === principal.botId);
    if (bot) { const entry = this.resolveBot(bot); list = list.filter(job => job.botId === entry.id); }
    if (status) { if (!TERMINAL.has(status) && !ACTIVE.has(status)) fail('INVALID_ARGUMENT', 'status 过滤无效。'); list = list.filter(job => job.status === status); }
    if (typeof spaceId === 'string' && spaceId) { list = list.filter(job => this.taskSpaceId(job.id, job.spaceId) === spaceId); }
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
      return this.snapshot(this.nativeAdapter.cancel(id, principal));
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
    const blocked = active.filter(job => job.queueBlock?.code === REVIEW_CODE).length;
    return { ok: true, running: Boolean(this.server), port: this.server?.address()?.port || null,
      appVersion: this.appVersion(), maxConcurrent: this.maxConcurrent,
      authKind: principal.kind, active: active.length - blocked, ...(blocked ? { blocked } : {}),
      total: principal.kind === 'owner' ? visible.length : active.length,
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
      onTaskReflection: this.onTaskReflection,
      canReflectOwnerText: task => this.reflectionTasks.has(task) &&
        this.isReflectableTextBot(this.getState().bots?.find(bot => bot.id === task.botId)),
      onTaskChanged: publicTask => {
        const liveTask = executor.board.get(publicTask?.id) || publicTask;
        if (liveTask?.acceptedCommand?.ownerNamespace === SUBAGENT_NAMESPACE) {
          const status = subagentStatus(liveTask);
          if (TERMINAL.has(status) && owner.taskActivity.has(liveTask.id)) {
            owner.finalizeTaskActivity(liveTask.id, status, null, liveTask.endedAt || Date.now());
          }
          owner.emitSubagentChanged(liveTask);
        }
      },
      runOwnerText: async (task, { signal }) => {
        const subOpts = owner.subagentOptions.get(task.id);
        const automationGuard = subOpts?.automationGuard;
        if (task.automationRequestId && !automationGuard) {
          fail('AUTOMATION_ADMISSION_EXPIRED', '自动化 API 任务的当前运行授权已结束，请核对原回执。');
        }
        if (automationGuard?.revalidate) await automationGuard.revalidate();
        const guard = () => {
          owner.ready();
          automationGuard?.();
          if (subOpts?.workspaceBinding && digest(workspaceIdentity(subOpts.workspace)) !== digest(subOpts.workspaceBinding)) {
            fail('CLI_WORKSPACE_CHANGED', '工程目录已变化；本任务未继续执行。');
          }
          return owner.requireBot(task.botId);
        };
        const liveBot = guard();
        const trackOutcome = promise => promise.then(
          res => {
            owner.finalizeTaskActivity(task.id, res?.completion?.status === 'unknown' ? 'unknown' : 'completed', res);
            return res;
          },
          err => {
            const terminalStatus = (err?.outcomeUnknown === true || err?.completionStatus === 'unknown')
              ? 'unknown'
              : (signal?.aborted ? 'canceled' : 'failed');
            owner.finalizeTaskActivity(task.id, terminalStatus);
            if (terminalStatus === 'unknown' && err.completionStatus !== 'unknown') {
              throw Object.assign(new Error(err.message, { cause: err }), { code: err.code, completionStatus: 'unknown' });
            }
            throw err;
          }
        );
        if (owner.isMikaBot(liveBot)) {
          const chain = task.acceptedCommand?.delegationChain || task.delegationChain || [];
          const callerNode = [...chain].reverse().find(n => n?.kind === 'bot' && n.id && n.id !== liveBot.id);
          const callerBot = callerNode
            ? (owner.getState()?.bots || []).find(b => b && b.id === callerNode.id) || { id: callerNode.id, name: callerNode.id }
            : liveBot;
          return owner.observeExecution({ id: task.id, botId: task.botId, signal }, () =>
            trackOutcome(owner.mikaMcp.run({
              botId: task.botId,
              callerBotId: callerBot.id,
              callerBotName: callerBot.name || callerBot.id,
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
                owner.recordTaskActivity(task.id, progress, 'mika');
                owner.emitSubagentChanged(executor.board.get(task.id) || task);
              },
            }))
          );
        }
        if (owner.isAntigravityBot(liveBot)) {
          return owner.observeExecution({ id: task.id, botId: task.botId, signal }, () =>
            trackOutcome(owner.antigravityMcp.run({
              botId: task.botId,
              text: task.prompt,
              requestId: task.requestId,
              signal,
              guard,
              onProgress: progress => {
                owner.antigravityTaskProgress.set(task.id, progress);
                if (owner.antigravityTaskProgress.size > MAX_JOBS * 2) {
                  const oldest = owner.antigravityTaskProgress.keys().next().value;
                  if (oldest !== undefined) owner.antigravityTaskProgress.delete(oldest);
                }
                owner.recordTaskActivity(task.id, progress, 'antigravity');
                owner.emitSubagentChanged(executor.board.get(task.id) || task);
              },
            }))
          );
        }
        const chain = task.acceptedCommand?.delegationChain || task.delegationChain || [{ kind: 'bot', id: task.botId }];
        const delegationContext = {
          spaceId: owner.taskSpaceId(task.id, task.spaceId),
          chain,
          depth: Number.isInteger(task.acceptedCommand?.delegationDepth) ? task.acceptedCommand.delegationDepth : chain.length,
          parentThreadId: task.studioThreadId || task.acceptedCommand?.studioThreadId || task.conversationId || null,
          parentNativeThreadId: task.parentNativeThreadId || task.acceptedCommand?.parentNativeThreadId || null,
          parentRunId: task.id,
          rootId: task.rootId || task.acceptedCommand?.rootId || null,
          cwd: task.delegationCwd || task.acceptedCommand?.cwd || null,
          originBotId: task.botId,
        };
        const ownerResearch = task.automationRequestId ? null : owner.buildOwnerResearchOption();
        const ownerWorkspace = subOpts?.workspace
          ? owner.buildOwnerWorkspaceOption({
            botId: liveBot.id,
            cwd: subOpts.workspace,
            accessMode: subOpts.accessMode,
            guard,
            signal,
          })
          : null;
        return runWithDelegationContext(delegationContext, () =>
          trackOutcome(executor.execute({ id: task.id, botId: task.botId, messages: [{ role: 'user', text: task.prompt }],
            signal, origin: { channel: 'cli' }, guard, delegationContext,
            ...(task.automationRequestId ? { automation: true } : {}),
            ...(ownerWorkspace ? { ownerWorkspace } : {}),
            ...(ownerResearch ? { ownerResearch } : {}),
            getDelegationSummary: () => owner.agentDelegationSummary(task),
            onProgress: progress => {
              owner.recordTaskActivity(task.id, progress, 'executor');
              owner.emitSubagentChanged(executor.board.get(task.id) || task);
            } }))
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
      const principal = { kind: 'owner' };
      this.authenticatedOwners.add(principal);
      return principal;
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

  async readBody(req, maxBytes = BODY_LIMIT) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > maxBytes) fail('INVALID_ARGUMENT', '请求体过大。');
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

  assertNativeAutomationDispatch(requestId) {
    const guard = this.nativeAutomationGuards.get(requestId);
    if (!guard) fail('AUTOMATION_ADMISSION_EXPIRED', '原生自动任务的当前运行授权已结束，请核对原回执。');
    guard();
    return guard;
  }

  taskByRequestId(requestId, principal = { kind: 'owner' }, expectedRoute) {
    if (!REQUEST_ID.test(requestId || '')) fail('INVALID_ARGUMENT', '请求 ID 必须是 UUID v4。');
    if (expectedRoute !== 'native') {
      try {
        return this.task(subagentId(requestId), principal);
      } catch (error) {
        if (error?.code !== 'CLI_TASK_NOT_FOUND' || principal.kind !== 'owner' || expectedRoute === 'api') throw error;
      }
    }
    if (principal.kind !== 'owner') fail('CLI_SCOPE_DENIED', '原生工程任务仅允许本机拥有者。');
    const native = this.nativeAdapter?.findByRequestId?.(requestId, principal);
    if (!native) fail('CLI_TASK_NOT_FOUND', '没有查到对应的原请求。');
    if (TERMINAL.has(native.status)) this.nativeAutomationGuards.delete(requestId);
    return this.snapshot(native);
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
    if (url.pathname === '/v1/desktop-bridges/status' || url.pathname.startsWith('/v1/antigravity/')) {
      return this.routeAntigravity(req, res, principal, url, route);
    }
    if (url.pathname.startsWith('/v1/workbench/')) {
      return this.routeWorkbench(req, res, principal, url, route);
    }
    if (url.pathname === '/v1/proposals' || url.pathname.startsWith('/v1/proposals/')) {
      return this.routeProposals(req, res, principal, url, route);
    }
    if (url.pathname === '/v1/spaces' || url.pathname.startsWith('/v1/spaces/')) {
      return this.routeSpaces(req, res, principal, url, route);
    }
    if (url.pathname === '/v1/settings' || url.pathname.startsWith('/v1/settings/')) {
      return this.routeSettings(req, res, principal, url, route);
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
    if (route === 'GET /v1/ui-preferences') {
      return this.respond(res, 200, this.getUiPreferences(principal));
    }
    if (route === 'PUT /v1/ui-preferences') {
      if (principal.kind !== 'owner') {
        return this.respond(res, 403, { ok: false, code: 'CLI_SCOPE_DENIED', message: '仅本机拥有者可修改 MCP 展示皮肤。' });
      }
      const body = await this.readBody(req);
      return this.respond(res, 200, this.setUiPreferences(body, principal));
    }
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
    if (route === 'GET /v1/workspace/native-handoff/status') {
      if (!this.authenticatedOwners.has(principal) || req.headers['x-openbot-delegation-token'] !== undefined ||
          req.headers['x-openbot-codex-thread-id'] !== undefined) {
        return this.respond(res,403,{ok:false,code:'CLI_SCOPE_DENIED',message:'原生接续仅允许所有者操作。'});
      }
      this.ready();
      return this.respond(res,200,{ok:true,enabled:typeof this.nativeHandoffOwnerAction==='function'});
    }
    if (route === 'POST /v1/workspace/native-handoff') {
      if (!this.authenticatedOwners.has(principal) || req.headers['x-openbot-delegation-token'] !== undefined ||
          req.headers['x-openbot-codex-thread-id'] !== undefined) {
        return this.respond(res,403,{ok:false,code:'CLI_SCOPE_DENIED',message:'原生交接仅允许所有者操作。'});
      }
      if (!this.nativeHandoffOwnerAction) return this.respond(res,404,{ok:false,code:'UW_NATIVE_HANDOFF_UNAVAILABLE',message:'宿主尚未开启原生交接。'});
      this.ready();
      const body = await this.readBody(req,8192);
      if (!validNativeHandoffInput(body)) {
        fail('INVALID_ARGUMENT','交接请求仅允许动作、空间、操作标识和会话或事务标识。');
      }
      if (!['preview','resolve'].includes(body.action)) await this.beforeMutation();
      try { return this.respond(res,200,await this.nativeHandoffOwnerAction(body)); }
      catch(error) {
        const code = /^(UW_|BRIDGE_)[A-Z_]{1,72}$/.test(error?.code || '') ? error.code : 'UW_NATIVE_HANDOFF_FAILED';
        return this.respond(res,code === 'UW_NATIVE_HANDOFF_NOT_AUTHORIZED' ? 403 : 409,{ok:false,code,message:'宿主未确认本次原生交接。'});
      }
    }
    if (route === 'GET /v1/tasks') {
      const query = Object.fromEntries(url.searchParams);
      return this.respond(res, 200, { ok: true, tasks: this.tasks({ bot: query.bot, status: query.status, limit: query.limit === undefined ? undefined : Number(query.limit) }, principal) });
    }
    const byRequest = /^GET \/v1\/tasks\/by-request\/([^/]+)$/.exec(route);
    if (byRequest) {
      return this.respond(res, 200, this.taskResponse(this.taskByRequestId(byRequest[1], principal), principal));
    }
    if (/^GET \/v1\/tasks\/[^/]+$/.test(route)) {
      const task = this.task(decodeURIComponent(url.pathname.split('/')[3]), principal);
      return this.respond(res, 200, this.taskResponse(task, principal));
    }
    if (route === 'POST /v1/tasks') {
      const body = await this.readBody(req);
      if (!plain(body)) fail('INVALID_ARGUMENT', '请求体必须是对象。');
      if (Object.keys(body).some(key => !['bot', 'text', 'workspace', 'accessMode', 'requestId', 'parentThreadId'].includes(key))) fail('INVALID_ARGUMENT', '请求含无效字段。');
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
      const task = await this.dispatch(body, principal, { delegationToken, codexThreadId });
      return this.respond(res, 200, this.taskResponse(task, principal));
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

  resolveMikaCallerContext(body = {}, fallbackBot = null) {
    const cleanLabel = raw => {
      if (typeof raw !== 'string') return '';
      return raw.replace(/[\r\n\u0000-\u001F\u007F]+/g, ' ').trim().slice(0, 64);
    };
    const bots = Array.isArray(this.getState?.()?.bots) ? this.getState().bots : [];
    const rawCallerId = typeof body?.callerBotId === 'string' && body.callerBotId.trim()
      ? body.callerBotId.trim().slice(0, 80)
      : '';
    const rawProfileId = typeof body?.profileBotId === 'string' && body.profileBotId.trim()
      ? body.profileBotId.trim().slice(0, 80)
      : (typeof body?.botId === 'string' && body.botId.trim() ? body.botId.trim().slice(0, 80) : '');
    const lookupId = rawCallerId || fallbackBot?.id || rawProfileId || 'mika-phone';
    const matched = bots.find(b => b && b.id === lookupId) || fallbackBot || null;
    const callerBotId = rawCallerId || matched?.id || lookupId;
    const authoritativeName = cleanLabel(matched?.name);
    const explicitName = cleanLabel(body?.callerBotName);
    const callerBotName = authoritativeName || explicitName || null;
    return {
      ...(callerBotId ? { callerBotId } : {}),
      ...(callerBotName ? { callerBotName } : {}),
    };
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
        const caller = this.resolveMikaCallerContext(body);
        return this.respond(res, 200, await this.mikaMcp.runTool({ ...body, ...caller }));
      }
      if (route === 'POST /v1/mika/batches') {
        if (typeof this.mikaMcp.submitBatch !== 'function') fail('MIKA_UNAVAILABLE', '当前宿主未接入 Mika 批量任务列表接口。');
        const body = await this.readBody(req);
        if (!plain(body)) fail('INVALID_ARGUMENT', '批量任务请求体必须是对象。');
        const caller = this.resolveMikaCallerContext(body);
        return this.respond(res, 200, await this.mikaMcp.submitBatch({ ...body, ...caller }));
      }
      if (route === 'GET /v1/mika/batches') {
        if (typeof this.mikaMcp.listBatches !== 'function') fail('MIKA_UNAVAILABLE', '当前宿主未接入 Mika 批量任务列表接口。');
        const limitRaw = url.searchParams.get('limit');
        const items = await this.mikaMcp.listBatches({
          ...(limitRaw !== null ? { limit: Number(limitRaw) } : {}),
        });
        return this.respond(res, 200, { ok: true, items });
      }
      const batchCancelMatch = req.method === 'POST' ? /^\/v1\/mika\/batches\/([^/]+)\/cancel$/.exec(url.pathname) : null;
      if (batchCancelMatch) {
        let batchId;
        try { batchId = decodeURIComponent(batchCancelMatch[1]); } catch (_) { fail('INVALID_ARGUMENT', '无效的 batchId。'); }
        const body = await this.readBody(req);
        const itemId = plain(body) && typeof body.itemId === 'string' && body.itemId.trim() ? body.itemId.trim() : null;
        let result;
        if (itemId) {
          if (typeof this.mikaMcp.cancelBatchItem !== 'function') fail('MIKA_UNAVAILABLE', '当前宿主未接入 Mika 批量子任务取消接口。');
          result = await this.mikaMcp.cancelBatchItem({ batchId, itemId });
        } else {
          if (typeof this.mikaMcp.cancelBatch !== 'function') fail('MIKA_UNAVAILABLE', '当前宿主未接入 Mika 批量任务取消接口。');
          result = await this.mikaMcp.cancelBatch({ batchId });
        }
        if (result && result.ok === false && (result.code === 'MIKA_BATCH_NOT_FOUND' || result.code === 'MIKA_BATCH_ITEM_NOT_FOUND')) {
          return this.respond(res, 404, { ok: false, code: result.code, message: `未找到目标批次或子任务：${batchId}` });
        }
        return this.respond(res, 200, result);
      }
      const batchGetMatch = req.method === 'GET' ? /^\/v1\/mika\/batches\/([^/]+)$/.exec(url.pathname) : null;
      if (batchGetMatch) {
        if (typeof this.mikaMcp.getBatch !== 'function') fail('MIKA_UNAVAILABLE', '当前宿主未接入 Mika 批量任务列表接口。');
        let batchId;
        try { batchId = decodeURIComponent(batchGetMatch[1]); } catch (_) { fail('INVALID_ARGUMENT', '无效的 batchId。'); }
        const batch = await this.mikaMcp.getBatch({ batchId });
        if (!batch) {
          return this.respond(res, 404, { ok: false, code: 'MIKA_BATCH_NOT_FOUND', message: `未找到手机任务列表：${batchId}` });
        }
        return this.respond(res, 200, { ok: true, batch });
      }
      fail('INVALID_ROUTE', '无效 Mika 手机桥路由。');
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : 'MIKA_ERROR';
      const status = code === 'INVALID_ARGUMENT' || code.startsWith('MIKA_INVALID_') || code === 'MIKA_BATCH_INVALID_INPUT' ? 400
        : code === 'MIKA_AUTH_FAILED' ? 401
        : code === 'MIKA_UNAVAILABLE' || code === 'MIKA_BATCH_NOT_FOUND' || code === 'MIKA_BATCH_ITEM_NOT_FOUND' ? 404
        : 409;
      return this.respond(res, status, { ok: false, code, message: String(error?.message || code) });
    }
  }

  async routeAntigravity(req, res, principal, url, route) {
    if (principal.kind !== 'owner') {
      return this.respond(res, 403, { ok: false, code: 'CLI_SCOPE_DENIED', message: 'Antigravity 桌面控制与桥接状态仅允许本机 owner 访问。' });
    }
    if (!this.antigravityMcp) {
      return this.respond(res, 404, { ok: false, code: 'ANTIGRAVITY_UNAVAILABLE', message: '宿主未启用 Antigravity 桌面桥接。' });
    }
    this.ready();
    try {
      if (route === 'GET /v1/desktop-bridges/status') {
        const botId = url.searchParams.get('botId') || undefined;
        const result = typeof this.antigravityMcp.combinedStatus === 'function'
          ? await this.antigravityMcp.combinedStatus({ botId })
          : await this.antigravityMcp.status({ botId, includeCodex: true });
        return this.respond(res, 200, result);
      }
      if (route === 'GET /v1/antigravity/status') {
        const botId = url.searchParams.get('botId') || undefined;
        const includeCodex = ['1', 'true', 'yes'].includes(String(url.searchParams.get('includeCodex') || '').toLowerCase());
        return this.respond(res, 200, await this.antigravityMcp.status({ botId, includeCodex }));
      }
      if (route === 'POST /v1/antigravity/connect') {
        const body = await this.readBody(req);
        if (!plain(body)) fail('INVALID_ARGUMENT', '请求体必须是对象。');
        this.beforeMutation();
        return this.respond(res, 200, await this.antigravityMcp.connect(body));
      }
      if (route === 'POST /v1/antigravity/tool') {
        const body = await this.readBody(req);
        if (!plain(body) || typeof body.action !== 'string' || !body.action.trim()) {
          fail('INVALID_ARGUMENT', 'tool 需要有效的 action。');
        }
        const action = body.action.trim();
        const lower = action.toLowerCase();
        if (lower === 'delete' || lower === 'deleteconversation' || lower === 'delete_conversation') {
          return this.respond(res, 403, {
            ok: false,
            code: 'DELETE_CONVERSATION_DISABLED',
            message: 'DeleteConversation 已在 AntigravityBot 中物理禁用。',
          });
        }
        const params = {
          ...(plain(body.params) ? body.params : {}),
          ...(plain(body.arguments) ? body.arguments : {}),
          ...body,
        };
        if (params.delete !== undefined || params.DeleteConversation !== undefined ||
            (plain(params.patch) && (params.patch.delete !== undefined || params.patch.DeleteConversation !== undefined))) {
          return this.respond(res, 403, {
            ok: false,
            code: 'DELETE_CONVERSATION_DISABLED',
            message: 'DeleteConversation 已在 AntigravityBot 中物理禁用。',
          });
        }
        let result;
        if ((action === 'list' || action === 'sessions') && typeof this.antigravityMcp.listSessions === 'function') {
          result = await this.antigravityMcp.listSessions(params);
        } else if (action === 'projects' && typeof this.antigravityMcp.listProjects === 'function') {
          result = await this.antigravityMcp.listProjects(params);
        } else if (action === 'create' && typeof this.antigravityMcp.createSession === 'function') {
          this.beforeMutation();
          result = await this.antigravityMcp.createSession(params);
        } else if ((action === 'smartRename' || action === 'rename') && typeof this.antigravityMcp.smartRename === 'function') {
          this.beforeMutation();
          result = await this.antigravityMcp.smartRename(params);
        } else if (action === 'updateAnnotations' && typeof this.antigravityMcp.updateAnnotations === 'function') {
          this.beforeMutation();
          result = await this.antigravityMcp.updateAnnotations(params);
        } else if (action === 'releaseLease' && typeof this.antigravityMcp.releaseLease === 'function') {
          result = await this.antigravityMcp.releaseLease(params);
        } else if (action === 'requestSoftCancel' && typeof this.antigravityMcp.requestSoftCancel === 'function') {
          result = await this.antigravityMcp.requestSoftCancel(params);
        } else if (typeof this.antigravityMcp.tool === 'function') {
          result = await this.antigravityMcp.tool(body);
        } else {
          fail('INVALID_ARGUMENT', `不支持的 Antigravity 工具操作: ${action}`);
        }
        return this.respond(res, 200, result);
      }
      if (route === 'POST /v1/antigravity/steer') {
        const body = await this.readBody(req);
        if (!plain(body)) fail('INVALID_ARGUMENT', '请求体必须是对象。');
        const conversationId = typeof body.conversationId === 'string' && body.conversationId.trim()
          ? body.conversationId.trim()
          : (typeof body.conversation_id === 'string' ? body.conversation_id.trim() : '');
        const prompt = typeof body.prompt === 'string' && body.prompt.trim()
          ? body.prompt.trim()
          : (typeof body.text === 'string' ? body.text.trim() : '');
        if (!conversationId) fail('INVALID_ARGUMENT', 'steer 需要有效的 conversationId。');
        if (!prompt) fail('INVALID_ARGUMENT', 'steer 需要有效的 prompt。');
        return this.respond(res, 200, await this.antigravityMcp.steer({
          ...body,
          conversationId,
          prompt,
        }));
      }
      if (route === 'POST /v1/antigravity/batch') {
        const body = await this.readBody(req);
        if (!plain(body)) fail('INVALID_ARGUMENT', '请求体必须是对象。');
        const actions = Array.isArray(body.actions) ? body.actions : [];
        for (const item of actions) {
          const act = typeof item?.action === 'string' ? item.action.trim().toLowerCase() : '';
          if (act === 'delete' || act === 'deleteconversation' || act === 'delete_conversation') {
            return this.respond(res, 403, {
              ok: false,
              code: 'DELETE_CONVERSATION_DISABLED',
              message: 'DeleteConversation 已在 AntigravityBot 中物理禁用。',
            });
          }
        }
        const batchAction = typeof body.action === 'string' ? body.action.trim().toLowerCase() : '';
        this.beforeMutation();
        if (batchAction === 'undo' && typeof this.antigravityMcp.undoBatch === 'function') {
          return this.respond(res, 200, await this.antigravityMcp.undoBatch(body));
        }
        if ((batchAction === 'apply' || (body.dryRun === false && typeof body.planHash === 'string' && body.planHash.trim())) &&
            typeof this.antigravityMcp.applyBatch === 'function') {
          return this.respond(res, 200, await this.antigravityMcp.applyBatch(body));
        }
        if (typeof this.antigravityMcp.proposeBatch === 'function') {
          return this.respond(res, 200, await this.antigravityMcp.proposeBatch(body));
        }
        if (typeof this.antigravityMcp.batch === 'function') {
          return this.respond(res, 200, await this.antigravityMcp.batch(body));
        }
        fail('ANTIGRAVITY_UNAVAILABLE', '当前宿主未接入 Antigravity 批量计划接口。');
      }
      if (route === 'GET /v1/antigravity/events') {
        if (typeof this.antigravityMcp.pollEvents !== 'function') {
          fail('ANTIGRAVITY_UNAVAILABLE', '当前宿主未接入 Antigravity 事件流接口。');
        }
        const botId = url.searchParams.get('botId') || undefined;
        const sinceRaw = url.searchParams.get('sinceSeq') ?? url.searchParams.get('since');
        const limitRaw = url.searchParams.get('limit');
        const waitRaw = url.searchParams.get('waitSeconds') ?? url.searchParams.get('wait_s');
        return this.respond(res, 200, await this.antigravityMcp.pollEvents({
          botId,
          ...(sinceRaw !== null ? { sinceSeq: Number(sinceRaw) } : {}),
          ...(limitRaw !== null ? { limit: Number(limitRaw) } : {}),
          ...(waitRaw !== null ? { waitSeconds: Number(waitRaw) } : {}),
        }));
      }
      fail('INVALID_ROUTE', '无效 Antigravity 桌面桥路由。');
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : 'ANTIGRAVITY_ERROR';
      const status = Number.isInteger(error?.httpStatus)
        ? error.httpStatus
        : (code === 'INVALID_ARGUMENT' || code === 'ACTION_REQUIRED' || code === 'PROMPT_REQUIRED' ||
           code === 'INVALID_CONVERSATION_ID' || code === 'PLAN_HASH_REQUIRED' || code === 'BOTD_INVALID_CONFIG') ? 400
        : (code === 'BOTD_AUTH_FAILED') ? 401
        : (code === 'DELETE_CONVERSATION_DISABLED' || code === 'RECURSION_BLOCKED') ? 403
        : (code === 'ANTIGRAVITY_UNAVAILABLE' || code === 'BOTD_RUNTIME_NOT_FOUND') ? 404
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

  async routeSpaces(req, res, principal, url, route) {
    if (principal.kind !== 'owner') {
      return this.respond(res, 403, { ok: false, code: 'CLI_SCOPE_DENIED', message: '空间协作通道仅允许本机 owner 访问。' });
    }
    this.ready();
    try {
      if (route === 'GET /v1/spaces') {
        const query = url.searchParams.get('query') ?? url.searchParams.get('q') ?? undefined;
        const incRaw = url.searchParams.get('includePersonal');
        const includePersonal = incRaw === null ? true : !['false', '0', 'no'].includes(String(incRaw).toLowerCase());
        const limitRaw = url.searchParams.get('limit');
        const limit = limitRaw !== null ? Number(limitRaw) : undefined;
        return this.respond(res, 200, await this.spaces.listSpaces({ query, includePersonal, limit }, principal));
      }
      const overviewMatch = req.method === 'GET' ? /^\/v1\/spaces\/([^/]+)$/.exec(url.pathname) : null;
      if (overviewMatch) {
        const spaceId = decodeURIComponent(overviewMatch[1]);
        const msgLimitRaw = url.searchParams.get('messageLimit');
        const taskLimitRaw = url.searchParams.get('taskLimit');
        const wikiLimitRaw = url.searchParams.get('wikiLimit');
        return this.respond(res, 200, await this.spaces.getOverview(spaceId, {
          ...(msgLimitRaw !== null ? { messageLimit: Number(msgLimitRaw) } : {}),
          ...(taskLimitRaw !== null ? { taskLimit: Number(taskLimitRaw) } : {}),
          ...(wikiLimitRaw !== null ? { wikiLimit: Number(wikiLimitRaw) } : {}),
        }, principal));
      }
      const messagesMatch = /^\/v1\/spaces\/([^/]+)\/messages$/.exec(url.pathname);
      if (messagesMatch && req.method === 'GET') {
        const spaceId = decodeURIComponent(messagesMatch[1]);
        const sinceRaw = url.searchParams.get('sinceSeq');
        const limitRaw = url.searchParams.get('limit');
        const waitRaw = url.searchParams.get('waitSeconds');
        return this.respond(res, 200, await this.spaces.getMessages(spaceId, {
          ...(sinceRaw !== null ? { sinceSeq: Number(sinceRaw) } : {}),
          ...(limitRaw !== null ? { limit: Number(limitRaw) } : {}),
          ...(waitRaw !== null ? { waitSeconds: Number(waitRaw) } : {}),
        }, principal));
      }
      if (messagesMatch && req.method === 'POST') {
        const spaceId = decodeURIComponent(messagesMatch[1]);
        const body = await this.readBody(req);
        if (!plain(body)) fail('INVALID_ARGUMENT', '请求体必须是对象。');
        if (Object.keys(body).some(key => !['text', 'requestId', 'targetBot', 'callerName'].includes(key))) {
          fail('INVALID_ARGUMENT', '请求含无效字段。');
        }
        this.beforeMutation();
        return this.respond(res, 200, await this.spaces.postMessage(spaceId, body, principal));
      }
      const dispatchMatch = req.method === 'POST' ? /^\/v1\/spaces\/([^/]+)\/dispatch$/.exec(url.pathname) : null;
      if (dispatchMatch) {
        const spaceId = decodeURIComponent(dispatchMatch[1]);
        const body = await this.readBody(req);
        if (!plain(body)) fail('INVALID_ARGUMENT', '请求体必须是对象。');
        if (Object.keys(body).some(key => !['bot', 'text', 'requestId', 'workspace', 'accessMode', 'waitSeconds'].includes(key))) {
          fail('INVALID_ARGUMENT', '请求含无效字段。');
        }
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
        return this.respond(res, 200, await this.spaces.dispatchInSpace(spaceId, body, principal, { delegationToken, codexThreadId }));
      }
      const wikiSearchMatch = req.method === 'GET' ? /^\/v1\/spaces\/([^/]+)\/knowledge\/search$/.exec(url.pathname) : null;
      if (wikiSearchMatch) {
        const spaceId = decodeURIComponent(wikiSearchMatch[1]);
        const query = url.searchParams.get('q') ?? '';
        return this.respond(res, 200, await this.spaces.searchKnowledge(spaceId, query, principal));
      }
      const wikiPageMatch = req.method === 'GET' ? /^\/v1\/spaces\/([^/]+)\/knowledge\/pages\/([^/]+)$/.exec(url.pathname) : null;
      if (wikiPageMatch) {
        const spaceId = decodeURIComponent(wikiPageMatch[1]);
        const pageId = decodeURIComponent(wikiPageMatch[2]);
        return this.respond(res, 200, await this.spaces.readKnowledgePage(spaceId, pageId, principal));
      }
      fail('INVALID_ROUTE', '无效空间协作路由。');
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : 'SPACE_ERROR';
      const status = Number.isInteger(error?.httpStatus) ? error.httpStatus
        : (code === 'SPACE_NOT_FOUND' || code === 'BOT_NOT_FOUND') ? 404
        : (code === 'CLI_SCOPE_DENIED' || code === 'SPACE_MEMBER_REQUIRED' || code === 'ORG_SCOPE_DENIED') ? 403
        : (code === 'INVALID_ARGUMENT' || code === 'ORG_INVALID_INPUT' || code === 'CLI_BUSY') ? 400
        : 409;
      return this.respond(res, status, { ok: false, code, message: String(error?.message || code) });
    }
  }

  async routeSettings(req, res, principal, url, route) {
    if (principal.kind !== 'owner') {
      return this.respond(res, 403, { ok: false, code: 'CLI_SCOPE_DENIED', message: '设置控制平面仅允许本机 owner 访问。' });
    }
    this.ready();
    try {
      const settings = typeof this.settings === 'function' ? this.settings() : this.settings;
      if (!settings) fail('SETTINGS_BRIDGE_UNAVAILABLE', '宿主未接入设置控制平面。', { httpStatus: 404 });
      if (route === 'GET /v1/settings/describe') {
        const params = {};
        if (url.searchParams.has('domain')) params.domain = url.searchParams.get('domain');
        if (url.searchParams.has('query')) params.query = url.searchParams.get('query');
        if (url.searchParams.has('actionId')) params.actionId = url.searchParams.get('actionId');
        if (url.searchParams.has('offset')) params.offset = Number(url.searchParams.get('offset'));
        if (url.searchParams.has('limit')) params.limit = Number(url.searchParams.get('limit'));
        return this.respond(res, 200, { ok: true, ...await settings.describe(params) });
      }
      if (route === 'GET /v1/settings/read') {
        const params = {};
        if (url.searchParams.has('target')) params.target = url.searchParams.get('target');
        if (url.searchParams.has('botId')) params.botId = url.searchParams.get('botId');
        if (url.searchParams.has('spaceId')) params.spaceId = url.searchParams.get('spaceId');
        return this.respond(res, 200, { ok: true, ...await settings.read(params) });
      }
      if (route === 'POST /v1/settings/update') {
        const body = await this.readBody(req, 512 * 1024);
        this.beforeMutation();
        return this.respond(res, 200, await settings.update(body));
      }
      if (route === 'POST /v1/settings/import') {
        const body = await this.readBody(req, 512 * 1024);
        this.beforeMutation();
        return this.respond(res, 200, await settings.importSettings(body));
      }
      if (route === 'POST /v1/settings/action') {
        const body = await this.readBody(req, 512 * 1024);
        this.beforeMutation();
        return this.respond(res, 200, await settings.action(body));
      }
      if (route === 'GET /v1/settings/receipts') {
        const limitRaw = url.searchParams.get('limit');
        const limit = limitRaw !== null ? Number(limitRaw) : undefined;
        return this.respond(res, 200, { ok: true, receipts: settings.listReceipts({ ...(limit !== undefined ? { limit } : {}) }) });
      }
      const receiptMatch = req.method === 'GET' ? /^\/v1\/settings\/receipts\/([^/]+)$/.exec(url.pathname) : null;
      if (receiptMatch && !url.search) {
        let requestId;
        try { requestId = decodeURIComponent(receiptMatch[1]); } catch (_) { fail('INVALID_ARGUMENT', 'requestId 无效。'); }
        return this.respond(res, 200, { ok: true, receipt: settings.getReceipt(requestId) });
      }
      fail('INVALID_ROUTE', '无效设置控制平面路由。');
    } catch (error) {
      const code = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(error.code)
        ? error.code : 'SETTINGS_BRIDGE_ERROR';
      const status = Number.isInteger(error?.httpStatus)
        ? error.httpStatus
        : (['INVALID_ARGUMENT', 'SETTINGS_INVALID', 'BOT_SETTINGS_INVALID', 'WORKSPACE_INSTANCE_INVALID', 'BOT_SETTINGS_SOURCE_INVALID'].includes(code) ? 400
          : ['SETTINGS_SCOPE_DENIED', 'SETTINGS_DESKTOP_APPROVAL_REQUIRED', 'SETTINGS_APPROVAL_REQUIRED', 'SETTINGS_APPROVAL_DENIED', 'BOT_SETTINGS_SOURCE_PERMISSION_DENIED'].includes(code) ? 403
          : ['SETTINGS_NOT_FOUND', 'BOT_SETTINGS_NOT_FOUND', 'SETTINGS_RECEIPT_NOT_FOUND', 'SETTINGS_BRIDGE_UNAVAILABLE', 'SETTINGS_UNAVAILABLE'].includes(code) ? 404
          : 409);
      return this.respond(res, status, {
        ok: false,
        code,
        message: String(error?.message || code),
        ...(error?.receipt ? { receipt: error.receipt } : {}),
      });
    }
  }

  isBusy() {
    return this.status().active > 0 || this.workbench?.isBusy?.() === true;
  }

  async close() {
    this.closing = true;
    this._mikaCallbackToken = null;
    this.spaces?.close?.();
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

module.exports = { CliBridge, MCP_UI_SKINS, DEFAULT_MCP_UI_SKIN, normalizeMcpUiSkin };
