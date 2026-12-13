'use strict';

// Read model for the desktop owner. A selected view never grants a Bot an
// execution permission, organization capability, or access to private history.
const { normalizeRoleLabels } = require('./bot-role-labels');
const { validBotId } = require('./persistence');
const { primaryIdentity } = require('./primary-identity');
const { normalizeOrganization } = require('./organization-scopes');
const { normalizeCallStats } = require('./bot-call-stats');
const { buildBotActivity } = require('./bot-activity-query');
const { normalizeTags } = require('./bot-scope');
const { looksLikeSecretValue } = require('./protocol-sanitizer');

const TASK_FIELDS = ['taskCount', 'activeTasks', 'startedTasks', 'doneTasks', 'failedTasks',
  'canceledTasks', 'interruptedTasks', 'incomingDelegations', 'outgoingDelegations'];
const STATUSES = ['queued', 'running', 'done', 'failed', 'canceled', 'interrupted'];
const plain = value => !!value && Object.getPrototypeOf(value) === Object.prototype;
const safeInt = value => Number.isSafeInteger(value) && value >= 0;
const fail = (code, message) => ({ ok: false, code, message });

const SECRET_TEXT = /(?:https?:\/\/|file:\/\/|(?:^|\s)(?:\/[^\s]|[A-Za-z]:[\\/])|(?:sk-|xai-|obn_|Bearer\s|Basic\s)[A-Za-z0-9._~+/=-]{6,}|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|(?:api[_-]?key|password|x-api-key|x-goog-api-key|access[_-]?token|refresh[_-]?token|client[_-]?secret|secret[_-]?key|auth[_-]?token)\s*[:=]\s*\S{6,}|\b(?:\d{1,3}\.){3}\d{1,3}\b)/i;

function text(value, cap = 120) {
  if (typeof value !== 'string') return '';
  const result = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (SECRET_TEXT.test(result) || looksLikeSecretValue(result, { includeXApiKey: true })) return '';
  return Array.from(result).slice(0, cap).join('');
}

function organizationView(input, primaryBotId, knownIds) {
  if (input && input.status === 'uninitialized') return { status: 'uninitialized', spaces: [], message: '尚未创建工作空间。' };
  if (input && input.status === 'ready') {
    try {
      const organization = normalizeOrganization(input.organization);
      if (!primaryBotId || organization.primaryBotId !== primaryBotId ||
          organization.spaces.some(space => space.memberBotIds.some(id => !knownIds.has(id)))) throw new Error('stale organization');
      return { status: 'ready', spaces: organization.spaces, message: '' };
    } catch (_) { /* Fail closed: damaged metadata is not an empty organization. */ }
  }
  return { status: 'unavailable', spaces: null, message: '组织资料暂不可安全读取，空间统计未知。' };
}

function publicBot(bot, primaryBotId, organization) {
  const spaces = organization.spaces;
  const managed = spaces ? spaces.filter(space => space.leaderBotId === bot.id).length : null;
  const member = spaces ? spaces.filter(space => space.memberBotIds.includes(bot.id)).length : null;
  const isPrimary = bot.id === primaryBotId;
  const native = plain(bot.agent) ? bot.agent : {};
  const profile = plain(bot.agentWorkspaceProfile) ? bot.agentWorkspaceProfile : {};
  const specialties = Array.isArray(profile.specialties) ? profile.specialties : [];
  return { roleLabelOverrides: normalizeRoleLabels(bot.roleLabelOverrides), id: bot.id, name: text(bot.name, 80) || bot.id,
    avatar: text(bot.avatar, 300), color: /^#[0-9a-f]{3}(?:[0-9a-f]{3})?$/i.test(bot.color || '') ? bot.color : '',
    isPrimary, roleLabel: isPrimary ? '主脑' : managed > 0 ? '空间负责人' : 'Bot',
    title: text(bot.title, 80), section: text(bot.section, 80), description: text(bot.description, 240),
    specialties: specialties.slice(0, 30).map(item => text(item, 200)).filter(Boolean),
    tags: normalizeTags(bot.tags).map(tag => ({ type: tag.type, label: text(tag.label, 40) })).filter(tag => tag.label),
    model: text(bot.model || native.model || profile.model, 160),
    harness: text(bot.harness, 80) || text(native.id, 80),
    executionLocation: ['local', 'node', 'remote'].includes(bot.executionLocation) ? bot.executionLocation : 'unknown',
    managedSpaceCount: managed, memberSpaceCount: member };
}

function retainedTasks(input) {
  if (!Array.isArray(input)) return { tasks: null, invalid: true, duplicates: false };
  if (input.length > 100000) return { tasks: null, invalid: true, duplicates: false };
  const byId = new Map(); let invalid = false, duplicates = false;
  for (const task of input) {
    if (!plain(task) || typeof task.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(task.id) ||
        !validBotId(task.botId) || !STATUSES.includes(task.status)) { invalid = true; continue; }
    if (byId.has(task.id)) { duplicates = true; continue; }
    // No prompt, title, output, host address or file path enters this model.
    byId.set(task.id, { id: task.id, botId: task.botId, status: task.status,
      started: safeInt(task.startedAt) && task.startedAt > 0,
      delegatorBotId: task.dispatchSource === 'bot' && validBotId(task.delegatorBotId) ? task.delegatorBotId : null });
  }
  return { tasks: invalid ? null : [...byId.values()], invalid, duplicates };
}

function taskMetrics(tasks, ids) {
  const metrics = Object.fromEntries(TASK_FIELDS.map(key => [key, tasks ? 0 : null]));
  if (!tasks) return metrics;
  for (const task of tasks) {
    if (ids.has(task.botId)) {
      metrics.taskCount++;
      if (task.status === 'queued' || task.status === 'running') metrics.activeTasks++;
      if (task.started) metrics.startedTasks++;
      const field = { done: 'doneTasks', failed: 'failedTasks', canceled: 'canceledTasks', interrupted: 'interruptedTasks' }[task.status];
      if (field) metrics[field]++;
      if (task.delegatorBotId) metrics.incomingDelegations++;
    }
    if (task.delegatorBotId && ids.has(task.delegatorBotId)) metrics.outgoingDelegations++;
  }
  return metrics;
}

function callView(input) {
  const status = input && ['not-started', 'recorded', 'unavailable'].includes(input.status) ? input.status : 'unavailable';
  const since = input && safeInt(input.since) ? input.since : null;
  if (status !== 'recorded') return { status, since, document: null };
  try {
    const document = normalizeCallStats({ schema: 1, since: input.since, bots: input.bots, spaces: input.spaces, incomplete: false });
    return { status, since: document.since, document };
  } catch (_) { return { status: 'unavailable', since: null, document: null }; }
}

function invocations(calls, ids, spaceIds) {
  if (!calls.document) return null;
  let total = 0;
  if (spaceIds) {
    for (const spaceId of spaceIds) for (const [id, row] of Object.entries(calls.document.spaces[spaceId] || {})) if (ids.has(id)) total += row.total;
  } else {
    for (const id of ids) total += calls.document.bots[id]?.total || 0;
  }
  return Number.isSafeInteger(total) ? total : null;
}

function buildBotDashboard(input = {}, request = {}) {
  if (!plain(request) || Reflect.ownKeys(request).some(key => !['view', 'botId', 'spaceId', 'range', 'from', 'to', 'timeZone', 'scope', 'instanceId'].includes(key)) ||
      (request.view !== undefined && !['ceo', 'leader', 'bot'].includes(request.view)) ||
      (request.botId !== undefined && !validBotId(request.botId)) ||
      (request.spaceId !== undefined && !validBotId(request.spaceId))) return fail('INVALID_DASHBOARD_REQUEST', '面板请求无效。');
  const state = plain(input.state) ? input.state : {};
  const identity = primaryIdentity(state), primaryBotId = identity.primaryBotId;
  const rawBots = Array.isArray(state.bots) ? state.bots : [];
  const counts = new Map();
  for (const bot of rawBots) if (plain(bot) && validBotId(bot.id)) counts.set(bot.id, (counts.get(bot.id) || 0) + 1);
  const bots = rawBots.filter(bot => plain(bot) && validBotId(bot.id) && counts.get(bot.id) === 1);
  const knownIds = new Set(bots.map(bot => bot.id));
  const org = organizationView(input.organization, primaryBotId, knownIds);
  const selectedBotId = request.botId || primaryBotId;
  if (!selectedBotId) return fail('PRIMARY_UNAVAILABLE', '尚未配置唯一的主 Bot。');
  if (!knownIds.has(selectedBotId)) return fail('BOT_NOT_FOUND', '此 Bot 已不存在或身份不唯一。');
  const ledSpaces = org.spaces ? org.spaces.filter(space => space.leaderBotId === selectedBotId) : [];
  const view = request.view || (selectedBotId === primaryBotId ? 'ceo' : ledSpaces.length ? 'leader' : 'bot');
  if (view === 'ceo' && (!primaryBotId || selectedBotId !== primaryBotId)) return fail('PRIMARY_UNAVAILABLE', '总览仅对应明确配置的主 Bot。');
  if (view === 'leader' && (!org.spaces || !ledSpaces.length)) return fail('LEADER_NOT_FOUND', '没有可核实的负责空间。');
  if (request.spaceId !== undefined && (!org.spaces || !org.spaces.some(space => space.id === request.spaceId &&
      (view === 'ceo' || view === 'leader' && space.leaderBotId === selectedBotId || view === 'bot' && space.memberBotIds.includes(selectedBotId))))) {
    return fail('INVALID_DASHBOARD_REQUEST', '此空间不属于当前面板范围。');
  }
  const scopeSpaces = org.spaces === null ? null : view === 'ceo' ? org.spaces : view === 'leader' ? ledSpaces : org.spaces.filter(space => space.memberBotIds.includes(selectedBotId));
  const ids = view === 'ceo' ? knownIds : view === 'leader' ? new Set(ledSpaces.flatMap(space => space.memberBotIds)) : new Set([selectedBotId]);
  const subjects = bots.map(bot => publicBot(bot, primaryBotId, org));
  const profile = subjects.find(bot => bot.id === selectedBotId);
  const calls = callView(input.calls), retained = retainedTasks(input.tasks);
  const taskSource = view === 'leader' ? null : retained.tasks;
  const spaceIds = view === 'leader' ? ledSpaces.map(space => space.id) : null;
  const metrics = scopedIds => ({ invocations: invocations(calls, scopedIds, spaceIds), ...taskMetrics(taskSource, scopedIds) });
  const errors = [];
  if (org.status === 'unavailable') errors.push('ORGANIZATION_UNAVAILABLE');
  if (calls.status === 'unavailable') errors.push('CALLS_UNAVAILABLE');
  if (retained.invalid) errors.push('TASK_RECORDS_INCOMPLETE');
  if (retained.duplicates) errors.push('DUPLICATE_TASK_IDS');
  let activity;
  if (request.range !== undefined && !input.deferActivity) {
    try {
      const query = Object.fromEntries(['range', 'from', 'to', 'timeZone', 'scope', 'instanceId', 'spaceId']
        .filter(key => request[key] !== undefined).map(key => [key, request[key]]));
      activity = buildBotActivity(input.activity, query, { now: input.generatedAt, bots: subjects,
        botIds: [...ids], ...(view === 'leader' ? { spaceIds } : {}), selectedBotId, view });
    } catch (_) { return fail('INVALID_ACTIVITY_REQUEST', '统计时间或实例范围无效。'); }
  }
  return { ok: true, schema: 1, at: safeInt(input.generatedAt) ? input.generatedAt : null, view, selectedBotId, primaryBotId,
    ...(activity ? { activity } : {}),
    organization: { status: org.status, message: org.message }, subjects, profile,
    summary: { botCount: ids.size, spaceCount: scopeSpaces === null ? null : scopeSpaces.length,
      managedSpaceCount: profile.managedSpaceCount, memberSpaceCount: profile.memberSpaceCount, ...metrics(ids) },
    bots: subjects.filter(bot => ids.has(bot.id)).map(bot => ({ ...bot, metrics: metrics(new Set([bot.id])) })),
    spaces: (scopeSpaces || []).map(space => ({ id: space.id, name: text(space.name, 120) || space.id,
      leaderBotId: space.leaderBotId, memberCount: space.memberBotIds.length,
      role: space.leaderBotId === selectedBotId ? 'leader' : view === 'ceo' ? 'oversight' : 'member' })),
    coverage: { callsSince: calls.since, callsStatus: calls.status, errors,
      taskScope: view === 'leader' ? 'space-unattributed' : 'retained-global',
      taskNote: view === 'leader' ? '现有任务没有可靠的空间归属，团队任务数暂未知；未将成员的其他任务计入空间。' :
        '仅当前 Bot 的已保留任务和当前已连接节点投影，按任务 ID 去重；不是完整历史。活动含排队与执行中，已开始以真实开始时间为准；完成表示执行返回，不代表业务验收成功。',
      callsNote: view === 'leader' ? '仅统计当前成员在这些负责空间内、本机已记录且明确归属的调用尝试；不计其他空间或私聊。远端独立 Node、微信和 MCP 入口未汇总；旧历史未知，不等于零。' :
        '仅统计本版起本机宿主已记录的当前 Bot 调用入口尝试，不是模型轮次或成功次数。远端独立 Node、微信和 MCP 入口未汇总；旧历史未知，不与任务、工具或 CLI 记录相加。' } };
}

module.exports = { buildBotDashboard };
