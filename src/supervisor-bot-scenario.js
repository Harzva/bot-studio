'use strict';

const { computeBlueprintDigest } = require('./smart-route-engine');

const SCENARIO_ID = 'project-supervisor';
const DSH_FORBIDDEN_RE = /\b(?:mentor|faculty|matrix|takeover)\b/i;

const L1_SUPERVISION_ACTIONS = Object.freeze([
  'continue_local',
  'commit_bot_branch',
  'push',
  'create_pr',
  'comment_external',
  'merge',
]);

const SCENARIO_PERSONA = [
  '你是项目监督官，一个普通协作者角色，没有任何宿主特权或免审批权限。',
  '默认以只读旁路方式巡检工程状态，结合独立测试核验结果与贾维斯只读审阅结论向用户汇报事实。',
  '所有编码改动必须在隔离 git worktree 与 bot 分支中执行，不得直接改写主工作区或跳过独立验证。',
  '所有推进动作（继续本地开发、提交 Bot 分支、推送、创建 PR、外部评论、合并）一律保持 L1 人工确认，绝不自动推进或越权决策。',
  '遇到上下文压缩达到阈值时，主动提醒用户整理交接摘要并开启新对话；执行结果不明时冻结现场等待人工核查。',
].join('\n');

const RECOMMENDED_SKILLS = Object.freeze([
  Object.freeze({
    id: 'project-watch-l1',
    name: '工程巡检与 L1 监督',
    summary: '在个人空间按温和频率巡检工程状态，发现停滞或风险时仅提醒与整理事实，由用户决定下一步。',
    readOnlyDefault: true,
  }),
  Object.freeze({
    id: 'isolated-worktree-review',
    name: '隔离工作树改动核验',
    summary: '为编码槽创建独立 git worktree 与 bot 分支，执行预登记测试与 diff 统计并拦截既有测试篡改标记。',
    readOnlyDefault: false,
  }),
  Object.freeze({
    id: 'readonly-sidecar-advice',
    name: '只读旁路复核建议',
    summary: '在无工具、无写权边界下邀请贾维斯或指定伙伴给出只读审阅建议与原文引文。',
    readOnlyDefault: true,
  }),
  Object.freeze({
    id: 'session-handoff-continuity',
    name: '会话健康与交接整理',
    summary: '在会话多次压缩后提示切换新会话，通过事务化交接保留源/目标双向跳转而不触发双执行。',
    readOnlyDefault: true,
  }),
]);

const RECOMMENDED_SKILL_IDS = Object.freeze(RECOMMENDED_SKILLS.map(skill => skill.id));

const DEFAULT_PERSONAL_PROJECT_WATCH_CONFIG = Object.freeze({
  spaceId: 'personal',
  mode: 'observe',
  executionSlot: 'personal_l1',
  autonomyLevel: 'L1',
  allowAutoAdvanceL2: false,
  intervalMs: 1800000,
  stalledAfterMs: 7200000,
  restartAllowed: false,
  notificationsEnabled: true,
  limits: Object.freeze({
    assessments24h: 8,
    assessmentsTotal: 32,
    dispatches24h: 2,
    dispatchesTotal: 4,
  }),
  actionPolicy: Object.freeze({
    autonomyLevel: 'L1',
    requireHumanConfirmation: true,
    actions: L1_SUPERVISION_ACTIONS,
  }),
});

const BLUEPRINT_SOURCE = Object.freeze({
  sourceKind: 'market',
  sourceId: 'scenario/' + SCENARIO_ID,
  sourceName: '项目监督官',
  persona: SCENARIO_PERSONA,
  skills: RECOMMENDED_SKILL_IDS,
  digest: computeBlueprintDigest({ persona: SCENARIO_PERSONA, skills: RECOMMENDED_SKILL_IDS }),
});

const SUPERVISOR_BOT_SCENARIO = Object.freeze({
  schemaVersion: 1,
  id: SCENARIO_ID,
  name: '项目监督官',
  title: '项目监督官 Bot',
  summary: '普通 Bot 角色模板：默认只读旁路巡检、支持个人工程 L1 隔离编码槽与交接整理，无宿主特权，全部关键动作保持 L1 人工确认。',
  roleKind: 'normal-bot',
  autonomyLevel: 'L1',
  privilegedHost: false,
  hostPrivileges: Object.freeze({
    supervisionEnabled: false,
    toolsEnabled: false,
    containerEnabled: false,
  }),
  sidecar: Object.freeze({
    mode: 'read_only',
    enabledByDefault: true,
    allowTools: false,
    allowWrites: false,
    advisorBotPreference: 'jarvis',
    label: '默认只读旁路建议',
  }),
  persona: SCENARIO_PERSONA,
  recommendedSkills: RECOMMENDED_SKILLS,
  recommendedSkillIds: RECOMMENDED_SKILL_IDS,
  projectWatchConfig: DEFAULT_PERSONAL_PROJECT_WATCH_CONFIG,
  defaultBotConfig: Object.freeze({
    name: '项目监督官',
    executorId: 'auto',
    model: 'auto',
    routingMode: 'auto',
    color: '#3b82f6',
  }),
  blueprintSource: BLUEPRINT_SOURCE,
});

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function assertCleanText(value, fieldName) {
  if (typeof value !== 'string' || value.includes('\0')) {
    fail('SCENARIO_INVALID_INPUT', `无效的 ${fieldName}`);
  }
  if (DSH_FORBIDDEN_RE.test(value)) {
    fail('SCENARIO_FORBIDDEN_TERM', `${fieldName} 包含未启用的术语`);
  }
  return value;
}

/**
 * Build a BotCreationService-compatible create payload for the Project Supervisor Bot scenario.
 * Explicitly strips any host privilege overrides and enforces L1-only persona boundaries.
 */
function buildSupervisorBotCreateRequest(overrides = {}) {
  if (overrides !== null && (typeof overrides !== 'object' || Array.isArray(overrides))) {
    fail('SCENARIO_INVALID_INPUT', '模板参数必须是对象');
  }
  const input = overrides || {};
  if (input.autonomyLevel !== undefined && input.autonomyLevel !== 'L1') {
    fail('SCENARIO_L2_FORBIDDEN', '当前版本仅支持 L1 人工确认，禁止启用 L2 自动推进');
  }
  if (input.supervisionEnabled === true || input.privilegedHost === true) {
    fail('SCENARIO_PRIVILEGE_FORBIDDEN', '项目监督官模板只创建普通 Bot，不允许授予宿主特权');
  }
  const rawName = input.name !== undefined ? assertCleanText(input.name, 'name').trim() : SUPERVISOR_BOT_SCENARIO.defaultBotConfig.name;
  const name = rawName ? rawName.slice(0, 40) : SUPERVISOR_BOT_SCENARIO.defaultBotConfig.name;
  const persona = input.persona !== undefined
    ? assertCleanText(input.persona, 'persona').slice(0, 8000)
    : SCENARIO_PERSONA;
  const executorId = input.executorId !== undefined
    ? assertCleanText(input.executorId, 'executorId').trim()
    : SUPERVISOR_BOT_SCENARIO.defaultBotConfig.executorId;

  const payload = {
    name,
    executorId,
    persona,
    color: typeof input.color === 'string' && /^#[a-f0-9]{6}$/i.test(input.color)
      ? input.color
      : SUPERVISOR_BOT_SCENARIO.defaultBotConfig.color,
    blueprintSource: {
      sourceKind: BLUEPRINT_SOURCE.sourceKind,
      sourceId: BLUEPRINT_SOURCE.sourceId,
      sourceName: BLUEPRINT_SOURCE.sourceName,
      persona,
      skills: [...RECOMMENDED_SKILL_IDS],
      digest: computeBlueprintDigest({ persona, skills: RECOMMENDED_SKILL_IDS }),
    },
  };

  if (executorId === 'auto') {
    payload.model = typeof input.model === 'string' && input.model.trim() ? input.model.trim() : 'auto';
    payload.routingMode = input.routingMode === 'fixed' ? 'fixed' : 'auto';
  } else {
    if (typeof input.model === 'string' && input.model.trim()) payload.model = input.model.trim();
    if (input.routingMode === 'auto' || input.routingMode === 'fixed') payload.routingMode = input.routingMode;
    if (typeof input.transport === 'string' && input.transport.trim()) payload.transport = input.transport.trim();
    if (typeof input.codexHomeId === 'string' && input.codexHomeId.trim()) payload.codexHomeId = input.codexHomeId.trim();
  }

  if (typeof input.avatar === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(input.avatar)) {
    payload.avatar = input.avatar;
  }
  if (typeof input.requestId === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(input.requestId)) {
    payload.requestId = input.requestId;
  }
  if (Array.isArray(input.knowledgePacks)) {
    payload.knowledgePacks = structuredClone(input.knowledgePacks);
  }
  return payload;
}

/**
 * Build default personal ProjectWatch L1 configuration for the scenario.
 */
function buildPersonalProjectWatchDefaults(overrides = {}) {
  if (overrides !== null && (typeof overrides !== 'object' || Array.isArray(overrides))) {
    fail('SCENARIO_INVALID_INPUT', '个人巡检配置必须是对象');
  }
  const input = overrides || {};
  if (input.autonomyLevel !== undefined && input.autonomyLevel !== 'L1') {
    fail('SCENARIO_L2_FORBIDDEN', '当前版本仅支持 L1 人工确认，禁止启用 L2 自动推进');
  }
  if (input.allowAutoAdvanceL2 === true) {
    fail('SCENARIO_L2_FORBIDDEN', '禁止开启 L2 自动推进');
  }
  const mode = input.mode === 'advance' ? 'advance' : 'observe';
  const intervalMs = Number.isSafeInteger(input.intervalMs) && input.intervalMs >= 1000
    ? input.intervalMs
    : DEFAULT_PERSONAL_PROJECT_WATCH_CONFIG.intervalMs;
  const stalledAfterMs = Number.isSafeInteger(input.stalledAfterMs) && input.stalledAfterMs >= 1000
    ? input.stalledAfterMs
    : DEFAULT_PERSONAL_PROJECT_WATCH_CONFIG.stalledAfterMs;
  return {
    spaceId: 'personal',
    mode,
    executionSlot: 'personal_l1',
    autonomyLevel: 'L1',
    allowAutoAdvanceL2: false,
    intervalMs,
    stalledAfterMs,
    restartAllowed: input.restartAllowed === true,
    notificationsEnabled: input.notificationsEnabled !== false,
    limits: {
      ...DEFAULT_PERSONAL_PROJECT_WATCH_CONFIG.limits,
      ...(input.limits && typeof input.limits === 'object' ? input.limits : {}),
    },
    actionPolicy: {
      autonomyLevel: 'L1',
      requireHumanConfirmation: true,
      actions: [...L1_SUPERVISION_ACTIONS],
    },
  };
}

/**
 * Return a deep-cloned, IPC-safe scenario preset including ready-to-use Bot creation request
 * and personal ProjectWatch L1 defaults.
 */
function getSupervisorBotScenarioPreset(overrides = {}) {
  const createRequest = buildSupervisorBotCreateRequest(overrides.bot || overrides);
  const projectWatchConfig = buildPersonalProjectWatchDefaults(overrides.projectWatch || {});
  return {
    ...structuredClone(SUPERVISOR_BOT_SCENARIO),
    projectWatchConfig,
    createRequest,
  };
}

module.exports = {
  SCENARIO_ID,
  L1_SUPERVISION_ACTIONS,
  SUPERVISOR_BOT_SCENARIO,
  getSupervisorBotScenarioPreset,
  buildSupervisorBotCreateRequest,
  buildPersonalProjectWatchDefaults,
};
