'use strict';

// Session context distillation engine & selective Bot Studio Meta Profile builder.
// Zero raw private paths or secrets; every Meta Profile validates against src/meta-profile.js.

const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { redactSecrets } = require('./secret-redactor');
const { computeSkillContentHashes, detectSecretMaterial } = require('./control-plane-sync');
const { slugifySkill } = require('./bot-skill-registry');
const { SCHEMA: META_PROFILE_SCHEMA, MAX_BOTS, MAX_SKILLS, validateProfile } = require('./meta-profile');
const { starterProfiles: defaultStarterProfiles } = require('./discovery-starter-profiles');
const {
  EVOLUTION_STAGES,
  normalizeEvolutionMeta,
  scanPayloadForLeaks,
  skeletonizeCommand,
  extractStructuredFeatures,
  partitionEpisodes,
} = require('./evolution-core');

const SYNTH_SCHEMA = 'openbot.synthesized-asset/1';
const PRIVATE_PATH_RE = /(?:\/(?:Users|home|Volumes|private\/var)\/[^\s"'`]+|[A-Za-z]:\\Users\\[^\s"'`]+)/g;
const DENIED_IDS = new Set(['__proto__', 'constructor', 'prototype']);

const RUNTIME_ALIASES = Object.freeze({
  'codex cli': 'codex',
  'claude code': 'claude',
  'kimi code': 'kimi',
  'kimi cli': 'kimi',
  antigravity: 'agy',
  'antigravity cli': 'agy',
  'antigravity ide': 'agy',
  'gemini cli': 'gemini',
  't3 code': 't3',
  cursor: 'cursor-agent',
});

const RUNTIME_DISPLAY = Object.freeze({
  codex: 'Codex',
  claude: 'Claude Code',
  kimi: 'Kimi Code',
  agy: 'Antigravity',
  gemini: 'Gemini CLI',
  workbuddy: 'WorkBuddy',
  codebuddy: 'CodeBuddy',
  zcode: 'ZCode',
  opencode: 'OpenCode',
  grok: 'Grok',
  pi: 'Pi',
  hermes: 'Hermes',
  t3: 'T3 Code',
  'cursor-agent': 'Cursor',
  harvis: 'Harvis',
});

const ROLE_AVATARS = Object.freeze({
  engineering: 'studio-t1',
  research: 'studio-kb',
  content: 'studio-o1',
  quality: 'studio-acceptance',
  release: 'studio-t2',
  general: 'studio-b',
});

function sanitizeText(raw, max = 240) {
  if (typeof raw !== 'string') return '';
  let text = redactSecrets(raw).text.replace(PRIVATE_PATH_RE, m => {
    const base = path.posix.basename(m.replace(/\\/g, '/'));
    return base && base !== '.' && base !== '..' ? `[dir]/${base}` : '[path]';
  });
  text = text.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (text.length > max) text = text.slice(0, max).trimEnd();
  return text;
}

function sanitizeMultiline(raw, max = 8000) {
  if (typeof raw !== 'string') return '';
  let text = redactSecrets(raw).text.replace(PRIVATE_PATH_RE, m => {
    const base = path.posix.basename(m.replace(/\\/g, '/'));
    return base && base !== '.' && base !== '..' ? `[dir]/${base}` : '[path]';
  });
  text = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
  if (text.length > max) text = text.slice(0, max).trimEnd();
  return text;
}

function normalizeRuntime(raw) {
  const key = String(raw || '').trim().toLowerCase();
  if (!key) return '';
  return RUNTIME_ALIASES[key] || key;
}

function runtimeDisplayName(runtime) {
  const rt = normalizeRuntime(runtime);
  return RUNTIME_DISPLAY[rt] || (rt ? rt.toUpperCase() : '本机 Agent');
}

function toSafeMetaId(raw, prefix = 'item', taken = new Set(), cap = 80) {
  const seed = String(raw || '').normalize('NFKC').trim();
  let cleaned = seed
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '');
  if (!cleaned || !/^[A-Za-z0-9]/.test(cleaned) || DENIED_IDS.has(cleaned)) {
    const h = crypto.createHash('sha256').update(seed || prefix).digest('hex').slice(0, 10);
    cleaned = `${prefix}-${h}`;
  }
  if (cleaned.length > cap - 6) cleaned = cleaned.slice(0, cap - 6);
  let candidate = cleaned;
  let n = 2;
  while (taken.has(candidate) || DENIED_IDS.has(candidate)) {
    const suffix = `-${n++}`;
    candidate = cleaned.slice(0, cap - suffix.length) + suffix;
  }
  taken.add(candidate);
  return candidate;
}

function uniqueBotName(raw, takenNames, fallback = '协作 BOT') {
  let base = sanitizeText(String(raw || ''), 40) || fallback;
  if (base.length > 40) base = base.slice(0, 40).trim();
  if (!takenNames.has(base)) {
    takenNames.add(base);
    return base;
  }
  for (let i = 2; i < 1000; i++) {
    const suffix = ` ${i}`;
    const next = base.slice(0, Math.max(1, 40 - suffix.length)).trimEnd() + suffix;
    if (!takenNames.has(next)) {
      takenNames.add(next);
      return next;
    }
  }
  return base;
}

function safeAvatar(raw, fallback = 'studio-b') {
  const val = sanitizeText(String(raw || ''), 32);
  return /^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(val) ? val : fallback;
}

function projectRuntimes(project) {
  const set = new Set();
  const activeAgents = Array.isArray(project?.metrics?.activeAgents) ? project.metrics.activeAgents : [];
  for (const ag of activeAgents) {
    const rt = normalizeRuntime(ag?.runtime || ag?.name || ag?.label);
    if (rt) set.add(rt);
  }
  const sourceRecords = Array.isArray(project?.reportDetails?.sourceRecords) ? project.reportDetails.sourceRecords : [];
  for (const sr of sourceRecords) {
    const rt = normalizeRuntime(sr?.runtime || sr?.name);
    if (rt) set.add(rt);
  }
  const sourceCounts = Array.isArray(project?.sourceCounts) ? project.sourceCounts : [];
  for (const sc of sourceCounts) {
    const rt = normalizeRuntime(sc?.runtime || sc?.name);
    if (rt) set.add(rt);
  }
  const recent = Array.isArray(project?.metrics?.recentSessions) ? project.metrics.recentSessions : [];
  for (const s of recent) {
    const rt = normalizeRuntime(s?.runtime || s?.source || s?.agent);
    if (rt) set.add(rt);
  }
  return set;
}

function projectManifests(project) {
  const raw = [
    ...(Array.isArray(project?.manifests) ? project.manifests : []),
    ...(Array.isArray(project?.summary?.manifests) ? project.summary.manifests : []),
    ...(Array.isArray(project?.reportDetails?.manifests) ? project.reportDetails.manifests : []),
    ...(Array.isArray(project?.markers) ? project.markers : []),
  ];
  return [...new Set(raw.map(item => sanitizeText(String(item || ''), 60)).filter(Boolean))];
}

function projectScripts(project) {
  const raw = [
    ...(Array.isArray(project?.scripts) ? project.scripts : []),
    ...(Array.isArray(project?.summary?.scripts) ? project.summary.scripts : []),
  ];
  return [...new Set(raw.map(item => sanitizeText(String(item || ''), 60)).filter(Boolean))];
}

function projectTags(project) {
  const raw = [
    ...(Array.isArray(project?.workTags) ? project.workTags : []),
    ...(Array.isArray(project?.tags) ? project.tags : []),
  ];
  return [...new Set(raw.map(item => sanitizeText(String(item || ''), 40)).filter(Boolean))];
}

function inferRoles({ manifests = [], tags = [], scripts = [], bucket = '', textHint = '' }) {
  const roles = [];
  const add = role => { if (!roles.includes(role)) roles.push(role); };
  const hay = `${manifests.join(' ')} ${tags.join(' ')} ${scripts.join(' ')} ${textHint}`.toLowerCase();

  if (/论文|科研|文献|research|arxiv|paper/.test(hay)) add('research');
  if (/媒体|视频|内容|运营|youtube|bilibili|storyboard|editorial/.test(hay)) add('content');
  if (/测试|验收|回归|test:e2e|test:acceptance|vitest|playwright|benchmark/.test(hay) || bucket === 't3') add('quality');
  if (/发布|运维|部署|dockerfile|compose|release|deploy/.test(hay) || bucket === 'automated') add('release');
  if (/package\.json|pyproject\.toml|cargo\.toml|go\.mod|package\.swift|工程开发|智能体/.test(hay) || !roles.length) add('engineering');
  return roles.slice(0, 4);
}

function collectExistingCapabilitySlugs(agentCapabilities, targetRuntime) {
  const slugs = new Set();
  const agents = Array.isArray(agentCapabilities?.agents) ? agentCapabilities.agents : [];
  for (const agent of agents) {
    const rt = normalizeRuntime(agent?.runtime);
    if (targetRuntime && rt !== targetRuntime && !agent.isSharedPool) continue;
    for (const bucket of ['skills', 'workflows', 'rules', 'subagents']) {
      for (const item of agent?.[bucket] || []) {
        const s = slugifySkill(item?.identity?.slug || item?.name || '');
        if (s) slugs.add(s);
      }
    }
  }
  for (const entry of agentCapabilities?.catalog || []) {
    if (entry?.sharedPool || !targetRuntime || (entry?.agents || []).some(a => normalizeRuntime(a.runtime) === targetRuntime)) {
      const s = slugifySkill(entry?.name || '');
      if (s) slugs.add(s);
    }
  }
  return slugs;
}

function findReusableSharedSkills(agentCapabilities, suggestedRoles, targetRuntime) {
  const catalog = Array.isArray(agentCapabilities?.catalog) ? agentCapabilities.catalog : [];
  const roleSet = new Set(suggestedRoles);
  const candidates = catalog.filter(item =>
    item && item.kind === 'skill' && (item.shared || item.sharedPool || (item.suggestedRoles || []).some(r => roleSet.has(r)))
  );
  candidates.sort((a, b) => {
    const aMatch = (a.suggestedRoles || []).filter(r => roleSet.has(r)).length;
    const bMatch = (b.suggestedRoles || []).filter(r => roleSet.has(r)).length;
    if (aMatch !== bMatch) return bMatch - aMatch;
    return (b.agents?.length || 0) - (a.agents?.length || 0);
  });
  return candidates.slice(0, 6).map(item => ({
    name: sanitizeText(item.name, 60),
    slug: slugifySkill(item.name),
    description: sanitizeText(item.description || '', 140),
    shared: Boolean(item.shared || item.sharedPool),
    sourceRuntime: targetRuntime && (item.agents || []).some(a => normalizeRuntime(a.runtime) === targetRuntime)
      ? targetRuntime
      : (item.sharedPool ? 'shared' : normalizeRuntime(item.agents?.[0]?.runtime) || 'shared'),
    suggestedRoles: Array.isArray(item.suggestedRoles) ? item.suggestedRoles.slice(0, 3) : [],
  }));
}

function deduplicateSlug(baseSlug, existingSlugs) {
  const clean = slugifySkill(baseSlug || 'synthesized-asset') || 'synthesized-asset';
  if (!existingSlugs.has(clean)) return clean;
  if (!existingSlugs.has(`${clean}-sop`)) return `${clean}-sop`;
  for (let i = 2; i < 200; i++) {
    const candidate = `${clean}-v${i}`;
    if (!existingSlugs.has(candidate)) return candidate;
  }
  return `${clean}-${crypto.randomBytes(2).toString('hex')}`;
}

function extractContextSignals({ scopeKind, runtime, projectId, bucketKey, payload }) {
  const safePayload = payload && typeof payload === 'object' ? payload : {};
  const projects = Array.isArray(safePayload.projects) ? safePayload.projects : [];
  const analyticsMap = safePayload.agentAnalytics && typeof safePayload.agentAnalytics === 'object' ? safePayload.agentAnalytics : {};
  const coverageList = Array.isArray(safePayload.agentCoverage) ? safePayload.agentCoverage : [];
  const machineSummary = safePayload.machineSummary && typeof safePayload.machineSummary === 'object' ? safePayload.machineSummary : null;
  const agentCapabilities = safePayload.agentCapabilities && typeof safePayload.agentCapabilities === 'object' ? safePayload.agentCapabilities : null;

  let targetRuntime = normalizeRuntime(runtime);
  let bucket = 'all';
  if (scopeKind === 'session-bucket' && bucketKey) {
    const parts = String(bucketKey).split(':');
    if (parts.length >= 2) {
      if (!targetRuntime && parts[0]) targetRuntime = normalizeRuntime(parts[0]);
      bucket = parts[1] || 'all';
    } else {
      bucket = String(bucketKey).replace(/^:/, '') || 'all';
    }
  }

  let matchedProjects = [];
  let focusProject = null;
  if (scopeKind === 'project' && projectId) {
    focusProject = projects.find(p => p && (p.id === projectId || p.name === projectId)) || null;
    if (focusProject) {
      matchedProjects = [focusProject];
      if (!targetRuntime) {
        const rts = [...projectRuntimes(focusProject)];
        if (rts.length === 1) targetRuntime = rts[0];
      }
    }
  } else if (targetRuntime) {
    matchedProjects = projects.filter(p => p && projectRuntimes(p).has(targetRuntime));
  } else if (scopeKind === 'session-bucket') {
    if (bucket === 'automated') matchedProjects = projects.filter(p => (p?.metrics?.automatedSessions || 0) > 0);
    else if (bucket === 'resume') matchedProjects = projects.filter(p => (p?.metrics?.mainSessions || 0) > 0 || p?.sessionImportMode === 'resume');
    else if (bucket === 't3') matchedProjects = projects.filter(p => (p?.metrics?.t3Sessions || p?.t3 || 0) > 0);
    else matchedProjects = projects.slice(0, 8);
  } else {
    matchedProjects = projects.slice(0, 8);
  }

  // Analytics lookup
  let analytics = null;
  if (targetRuntime) {
    analytics = analyticsMap[targetRuntime]
      || Object.values(analyticsMap).find(item => item && normalizeRuntime(item.runtime || item.name) === targetRuntime)
      || null;
  }

  let totalSessions = 0;
  let main = 0;
  let confirmedMain = 0;
  let delegated = 0;
  let automated = 0;
  let importedT3 = 0;
  let resumeReady = 0;
  let unmatchedSessions = 0;
  const unmatchedTopDirs = [];

  if (focusProject) {
    const m = focusProject.metrics || {};
    totalSessions = Number(m.sessionCount ?? focusProject.sessionTotal) || 0;
    main = Number(m.mainSessions ?? focusProject.main) || 0;
    confirmedMain = Number(focusProject.confirmed ?? m.humanMeasuredSessions ?? main) || 0;
    delegated = Number(m.delegatedSessions ?? focusProject.delegated) || 0;
    automated = Number(m.automatedSessions ?? focusProject.automated) || 0;
    importedT3 = Number(m.t3Sessions ?? focusProject.t3) || 0;
    resumeReady = focusProject.sessionImportMode === 'resume' ? confirmedMain : 0;
  } else if (analytics) {
    const comp = analytics.composition || {};
    totalSessions = Number(analytics.totalSessions) || 0;
    main = Number(comp.main) || 0;
    confirmedMain = Number(comp.confirmedMain ?? main) || 0;
    delegated = Number(comp.delegated) || 0;
    automated = Number(comp.automated) || 0;
    importedT3 = Number(comp.importedT3) || 0;
    resumeReady = Number(analytics.resumeReady) || 0;
    unmatchedSessions = Number(analytics.unmatchedSessions) || 0;
    for (const dir of Array.isArray(analytics.unmatchedTopDirs) ? analytics.unmatchedTopDirs : []) {
      const label = sanitizeText(typeof dir === 'string' ? dir : (dir?.name || dir?.label || dir?.path || ''), 48);
      if (label && !unmatchedTopDirs.includes(label)) unmatchedTopDirs.push(label);
    }
  } else {
    // Aggregate across matched projects / coverage / machineSummary
    for (const p of matchedProjects) {
      const m = p?.metrics || {};
      totalSessions += Number(m.sessionCount ?? p?.sessionTotal) || 0;
      main += Number(m.mainSessions ?? p?.main) || 0;
      confirmedMain += Number(p?.confirmed ?? m.humanMeasuredSessions) || 0;
      delegated += Number(m.delegatedSessions ?? p?.delegated) || 0;
      automated += Number(m.automatedSessions ?? p?.automated) || 0;
      importedT3 += Number(m.t3Sessions ?? p?.t3) || 0;
    }
    if (totalSessions === 0 && targetRuntime) {
      const cov = coverageList.find(c => normalizeRuntime(c?.runtime || c?.name) === targetRuntime);
      if (cov) totalSessions = Number(cov.sessions ?? cov.total) || 0;
    }
    if (machineSummary) {
      unmatchedSessions = Number(machineSummary.unmatchedSessions) || 0;
      if (totalSessions === 0) totalSessions = Number(machineSummary.totalSessions) || 0;
    }
  }

  const manifests = [...new Set(matchedProjects.flatMap(projectManifests))];
  const scripts = [...new Set(matchedProjects.flatMap(projectScripts))];
  const tags = [...new Set(matchedProjects.flatMap(projectTags))];
  const projectNames = [...new Set(matchedProjects.map(p => sanitizeText(p?.name || '', 48)).filter(Boolean))].slice(0, 8);
  const projectIds = [...new Set(matchedProjects.map(p => String(p?.id || '')).filter(Boolean))];
  const multiAgentProjectCount = matchedProjects.filter(p => projectRuntimes(p).size >= 2).length;

  const evidence = [];
  if (projectNames.length) {
    evidence.push(`关联工程（${matchedProjects.length} 个）：${projectNames.slice(0, 4).join('、')}${matchedProjects.length > 4 ? ' 等' : ''}`);
  }
  if (manifests.length) evidence.push(`技术栈清单：${manifests.slice(0, 6).join('、')}`);
  if (scripts.length) evidence.push(`常用脚本：${scripts.slice(0, 5).join('、')}`);
  if (totalSessions > 0 || main > 0 || automated > 0) {
    evidence.push(
      `会话构成：总会话 ${totalSessions} · 主会话 ${main}（确认 ${confirmedMain}）· 子代理 ${delegated} · 自动化 ${automated}`
      + (importedT3 > 0 ? ` · T3 副本 ${importedT3}` : '')
      + (resumeReady > 0 ? ` · 可 Resume ${resumeReady}` : '')
    );
  }
  if (multiAgentProjectCount > 0) {
    evidence.push(`多 Agent 协作：${multiAgentProjectCount} 个工程存在跨 Agent 协同记录`);
  }
  if (unmatchedSessions > 0) {
    evidence.push(
      `未归属会话：${unmatchedSessions} 条`
      + (unmatchedTopDirs.length ? `（代表目录：${unmatchedTopDirs.slice(0, 3).join('、')}）` : '')
    );
  }
  if (!evidence.length) {
    evidence.push(`基于 ${runtimeDisplayName(targetRuntime)} 本地发现基线摘要`);
  }

  return {
    scopeKind,
    targetRuntime,
    bucket,
    focusProject,
    matchedProjects,
    projectNames,
    projectIds,
    manifests,
    scripts,
    tags,
    multiAgentProjectCount,
    totalSessions,
    main,
    confirmedMain,
    delegated,
    automated,
    importedT3,
    resumeReady,
    unmatchedSessions,
    unmatchedTopDirs,
    agentCapabilities,
    evidence,
  };
}

function buildDefaultTitle(signals, targetType) {
  const rtLabel = runtimeDisplayName(signals.targetRuntime);
  const projName = signals.focusProject ? sanitizeText(signals.focusProject.name, 28) : '';
  if (targetType === 'skill') {
    if (projName) return `${projName} 工程操作指南`;
    if (signals.scopeKind === 'session-bucket') {
      const map = {
        automated: `${rtLabel} 自动化巡检与验收规范`,
        unmatched: `${rtLabel} 未归属会话目录梳理指南`,
        resume: `${rtLabel} 主会话接续与交接规范`,
        t3: 'T3 与本机会话协同衔接规范',
        all: `${rtLabel} 会话上下文工程规范`,
      };
      return map[signals.bucket] || `${rtLabel} 会话沉淀技能`;
    }
    return `${rtLabel} 会话沉淀技能`;
  }
  if (targetType === 'workflow') {
    if (projName) return `${projName} 验证与交付流水线`;
    if (signals.scopeKind === 'session-bucket' && signals.bucket === 'automated') {
      return `${rtLabel} 定时巡检流水线`;
    }
    return `${rtLabel} 跨会话协作工作流`;
  }
  if (projName) return `${projName} 专属 BOT`;
  if (signals.scopeKind === 'session-bucket' && signals.bucket === 'unmatched') {
    return `${rtLabel} 目录盘点 BOT`;
  }
  return `${rtLabel} 协作 BOT`;
}

function ensureSafeMarkdown(rawContent) {
  let content = sanitizeMultiline(rawContent, 32000);
  const scan = detectSecretMaterial(content);
  if (!scan.safe) {
    // Strip any accidental secret-like token before final re-check
    content = redactSecrets(content).text;
  }
  const finalScan = detectSecretMaterial(content);
  return { content, safety: finalScan };
}

/**
 * Distill real session, project, and capability signals into a ready-to-save Skill, Workflow, or BOT draft.
 */
function synthesizeFromSessionContext({
  targetType = 'skill',
  scopeKind = 'agent',
  runtime = '',
  projectId = '',
  bucketKey = ':all',
  customName = '',
  payload = {},
} = {}) {
  const normalizedType = ['skill', 'workflow', 'bot'].includes(targetType) ? targetType : 'skill';
  const normalizedScope = ['agent', 'project', 'session-bucket'].includes(scopeKind) ? scopeKind : 'agent';
  const signals = extractContextSignals({
    scopeKind: normalizedScope,
    runtime,
    projectId,
    bucketKey,
    payload,
  });

  const suggestedRoles = inferRoles({
    manifests: signals.manifests,
    tags: signals.tags,
    scripts: signals.scripts,
    bucket: signals.bucket,
    textHint: `${customName} ${signals.projectNames.join(' ')}`,
  });

  const existingSlugs = collectExistingCapabilitySlugs(signals.agentCapabilities, signals.targetRuntime);
  const reusableSkills = findReusableSharedSkills(signals.agentCapabilities, suggestedRoles, signals.targetRuntime);

  const cleanCustom = sanitizeText(customName, 40);
  const title = cleanCustom || buildDefaultTitle(signals, normalizedType);
  const slug = deduplicateSlug(cleanCustom || title, existingSlugs);
  const stackLine = signals.manifests.length ? signals.manifests.slice(0, 6).join(' / ') : '通用本地工程';
  const projectLine = signals.projectNames.length ? signals.projectNames.join('、') : '当前作用域全部可见工程';

  if (normalizedType === 'skill') {
    const triggers = [
      ...(signals.manifests.slice(0, 3)),
      ...(signals.scripts.slice(0, 2)),
      ...(signals.targetRuntime ? [signals.targetRuntime] : []),
    ].filter(Boolean);
    const yamlTags = [...new Set([...suggestedRoles, ...signals.tags])].slice(0, 6);
    const description = sanitizeText(
      `基于 ${runtimeDisplayName(signals.targetRuntime)} 真实会话（${signals.totalSessions} 条）与工程结构（${stackLine}）沉淀的实操指南。`,
      180
    );

    const rawMd = [
      '---',
      `name: ${slug}`,
      `description: "${description.replace(/"/g, "'")}"`,
      `triggers: [${triggers.map(t => `"${sanitizeText(t, 40).replace(/"/g, "'")}"`).join(', ')}]`,
      `tags: [${yamlTags.map(t => `"${sanitizeText(t, 40).replace(/"/g, "'")}"`).join(', ')}]`,
      `source: "session-distill:${normalizedScope}:${signals.targetRuntime || 'multi'}"`,
      '---',
      '',
      `# ${title}`,
      '',
      '## 适用场景',
      `- 作用工程：${projectLine}`,
      `- 技术栈与清单：${stackLine}`,
      ...(reusableSkills.length
        ? [`- 可联动共享技能：${reusableSkills.map(s => `\`${s.slug}\``).join('、')}`]
        : []),
      '',
      '## 前置检查',
      '1. 确认当前工作目录、Git 分支状态与关联清单文件存在且未跨越未授权根目录。',
      `2. 核对会话上下文边界（主会话 ${signals.main} 条，人工确认 ${signals.confirmedMain} 条，自动化 ${signals.automated} 条）。`,
      '3. 禁止读取 `.env`、密钥文件或未脱敏凭据。',
      '',
      '## 执行步骤',
      `1. 按工程清单（${stackLine}）定位源码、测试与交付产物目录。`,
      signals.scripts.length
        ? `2. 优先复用已有校验脚本（${signals.scripts.slice(0, 4).join(' / ')}）执行增量修改与验证。`
        : '2. 采用最小改动原则实施变更，并保留可核验的命令回执。',
      signals.multiAgentProjectCount > 0
        ? `3. 当前范围包含 ${signals.multiAgentProjectCount} 个多 Agent 协同工程，交接前需核对最近变更摘要。`
        : '3. 完成后输出变更摘要与实测命令结果。',
      '',
      '## 验收标准',
      '- 目标构建/测试全部通过，无未处理报错与越界修改。',
      '- 输出中仅引用实际观察到的文件与命令结果。',
      '',
      '## 安全边界',
      '- 仅在显式授权目录内只读核验或经审批写入。',
      '- 任何对外发布、凭据修改或破坏性操作必须先经用户确认。',
      '',
    ].join('\n');

    const { content, safety } = ensureSafeMarkdown(rawMd);
    const hashes = computeSkillContentHashes(content);
    return {
      schemaVersion: SYNTH_SCHEMA,
      kind: 'skill',
      scopeKind: normalizedScope,
      targetRuntime: signals.targetRuntime,
      slug,
      name: title.slice(0, 40),
      title,
      filename: `${slug}/SKILL.md`,
      content,
      canonicalHash: hashes.canonicalHash,
      safety,
      suggestedRoles,
      evidence: signals.evidence,
      reusableSkills,
      syncProposalAction: {
        type: 'promote-to-shared-pool',
        slug,
        sourceRuntime: signals.targetRuntime || 'shared',
        content,
      },
    };
  }

  if (normalizedType === 'workflow') {
    const schedule = (signals.automated > 0 || signals.bucket === 'automated')
      ? 'RRULE:FREQ=DAILY;BYHOUR=9;BYMINUTE=0'
      : '';
    const description = sanitizeText(
      `覆盖 ${projectLine} 的分阶段协作与门禁流水线（会话基线 ${signals.totalSessions} 条）。`,
      180
    );

    const rawWf = [
      '---',
      `name: ${slug}`,
      'kind: workflow',
      ...(schedule ? [`schedule: "${schedule}"`] : []),
      `description: "${description.replace(/"/g, "'")}"`,
      `source: "session-distill:${normalizedScope}:${signals.targetRuntime || 'multi'}"`,
      '---',
      '',
      `# ${title}`,
      '',
      '## 阶段 1：范围与前置核验',
      `- 核对目标范围：${projectLine}`,
      `- 检查清单与脚本入口：${stackLine}${signals.scripts.length ? `（${signals.scripts.slice(0, 4).join('、')}）` : ''}`,
      '',
      '## 阶段 2：执行流水线',
      '1. 汇总当前范围未完成任务与历史交接摘要。',
      `2. 按主会话（${signals.main} 条）与子代理/自动化（${signals.delegated + signals.automated} 条）分工推进。`,
      '',
      '## 阶段 3：门禁校验',
      '- 运行项目对应测试/检查命令并记录真实通过数。',
      '- 确认无敏感凭据、无私有路径泄漏、无越权修改。',
      '',
      '## 失败回滚步骤',
      '1. 保留失败现场日志并停止后续写入步骤。',
      '2. 若涉及受控同步或状态变更，触发事务回滚并报告失败原因。',
      '',
    ].join('\n');

    const { content, safety } = ensureSafeMarkdown(rawWf);
    const hashes = computeSkillContentHashes(content);
    return {
      schemaVersion: SYNTH_SCHEMA,
      kind: 'workflow',
      scopeKind: normalizedScope,
      targetRuntime: signals.targetRuntime,
      slug,
      name: title.slice(0, 40),
      title,
      filename: `${slug}.workflow.md`,
      schedule,
      content,
      canonicalHash: hashes.canonicalHash,
      safety,
      suggestedRoles,
      evidence: signals.evidence,
    };
  }

  // targetType === 'bot'
  const primaryRole = suggestedRoles[0] || 'general';
  const botName = title.slice(0, 40);
  const botId = toSafeMetaId(`synth-${slug}`, 'bot', new Set(), 80);
  const avatar = ROLE_AVATARS[primaryRole] || 'studio-b';
  const persona = sanitizeMultiline(
    [
      `你负责协助「${projectLine}」相关的工程与会话任务。`,
      `技术栈与依据：${stackLine}；会话基线共 ${signals.totalSessions} 条（主会话 ${signals.main}，确认 ${signals.confirmedMain}）。`,
      '每次开始前先核对当前工作目录、分支与最近会话，按最小改动原则实施并通过测试验收后再交付。',
      '严禁在输出或外部同步中携带密钥、Token 或未授权目录内容。',
    ].join('\n'),
    1000
  );
  const description = sanitizeText(
    `由 ${runtimeDisplayName(signals.targetRuntime)} 会话上下文蒸馏的协作 BOT，覆盖 ${projectLine}。`,
    220
  );

  const skillIdSet = new Set();
  const botSkills = [];
  for (const rs of reusableSkills.slice(0, 6)) {
    const sid = toSafeMetaId(rs.slug, 'skill', skillIdSet, 80);
    botSkills.push({
      id: sid,
      name: sanitizeText(rs.name, 40) || sid.slice(0, 40),
      desc: sanitizeText(rs.description || `共享复用技能：${rs.name}`, 600),
    });
  }
  if (!botSkills.length) {
    botSkills.push({
      id: toSafeMetaId(slug, 'skill', skillIdSet, 80),
      name: sanitizeText(botName, 40),
      desc: sanitizeText(description, 600),
    });
  }

  const attachedLocalSkills = reusableSkills.slice(0, 6).map(rs => ({
    slug: rs.slug,
    sourceRuntime: rs.sourceRuntime || signals.targetRuntime || 'shared',
    syncPolicy: 'pinned',
  }));

  const botDraft = {
    id: botId,
    name: botName,
    avatar,
    executorId: signals.targetRuntime || 'auto',
    persona,
    description,
    skills: botSkills,
    attachedLocalSkills,
    boundProjectIds: signals.projectIds,
  };

  const built = buildSelectiveMetaProfile({
    vaultName: botName,
    generatedBots: [botDraft],
    payload,
  });

  const content = JSON.stringify(built.metaProfile, null, 2);
  const hashes = computeSkillContentHashes(content);
  const safety = detectSecretMaterial(content);

  return {
    schemaVersion: SYNTH_SCHEMA,
    kind: 'bot',
    scopeKind: normalizedScope,
    targetRuntime: signals.targetRuntime,
    slug,
    name: botName,
    title,
    filename: `${slug}-meta-profile.json`,
    botDraft,
    metaProfile: built.metaProfile,
    content,
    canonicalHash: hashes.canonicalHash,
    safety,
    suggestedRoles,
    evidence: signals.evidence,
  };
}

function normalizeMetaBotEntry(rawBot, takenIds, takenNames, providerId) {
  const id = toSafeMetaId(rawBot.id || rawBot.name, 'bot', takenIds, 80);
  const name = uniqueBotName(rawBot.name || id, takenNames, '协作 BOT');
  const skillIds = new Set();
  const skills = (Array.isArray(rawBot.skills) ? rawBot.skills : [])
    .slice(0, MAX_SKILLS)
    .map((s, idx) => {
      if (typeof s === 'string') {
        const sName = sanitizeText(s, 40) || `技能 ${idx + 1}`;
        return { id: toSafeMetaId(s, `skill-${idx + 1}`, skillIds, 80), name: sName, desc: '' };
      }
      const sName = sanitizeText(s?.name || s?.title || s?.id || `技能 ${idx + 1}`, 40) || `技能 ${idx + 1}`;
      const sDesc = sanitizeText(s?.desc || s?.description || s?.reason || '', 600);
      return {
        id: toSafeMetaId(s?.id || sName, `skill-${idx + 1}`, skillIds, 80),
        name: sName,
        desc: sDesc,
      };
    });

  return {
    id,
    name,
    ...(rawBot.title ? { title: sanitizeText(String(rawBot.title), 80) } : {}),
    avatar: safeAvatar(rawBot.avatar || rawBot.avatarKey, 'studio-b'),
    color: sanitizeText(String(rawBot.color || ''), 20),
    persona: sanitizeMultiline(String(rawBot.persona || rawBot.systemPrompt || rawBot.description || ''), 8000),
    model: '',
    providerId,
    harness: 'dsh',
    temperature: 0.7,
    skills,
    agent: null,
    toolsEnabled: false,
    containerEnabled: false,
    channels: [],
  };
}

/**
 * Build a selective, validated openbot.meta-profile/1 bundle from user-selected
 * projects, external discovered BOTs, starter roles, or synthesized BOT drafts.
 */
function buildSelectiveMetaProfile({
  vaultName = '',
  selectedProjectIds = [],
  selectedAgentRuntimes = [],
  selectedExternalBots = [],
  selectedStarterProfileIds = [],
  generatedBots = [],
  payload = {},
} = {}) {
  const safePayload = payload && typeof payload === 'object' ? payload : {};
  const projects = Array.isArray(safePayload.projects) ? safePayload.projects : [];
  const starterPool = [
    ...(Array.isArray(safePayload.starterProfiles) ? safePayload.starterProfiles : []),
    ...defaultStarterProfiles,
  ];
  const starterById = new Map(starterPool.filter(p => p && p.id).map(p => [p.id, p]));
  const extSources = Array.isArray(safePayload.discoveredBotSources?.sources) ? safePayload.discoveredBotSources.sources : [];

  const normalizedRuntimes = [...new Set(
    (Array.isArray(selectedAgentRuntimes) ? selectedAgentRuntimes : [])
      .map(normalizeRuntime)
      .filter(Boolean)
  )];

  const providerId = 'selective-default';
  const takenIds = new Set();
  const takenNames = new Set();
  const bots = [];
  const notes = [];

  let externalBotCount = 0;
  let starterBotCount = 0;
  let generatedBotCount = 0;
  const matchedProjects = [];

  // 1) Selected external discovered BOT candidates
  for (const sel of Array.isArray(selectedExternalBots) ? selectedExternalBots : []) {
    let cand = null;
    if (typeof sel === 'string') {
      const idx = sel.indexOf(':');
      const sourceId = idx >= 0 ? sel.slice(0, idx) : '';
      const candId = idx >= 0 ? sel.slice(idx + 1) : sel;
      const src = extSources.find(s => !sourceId || s.id === sourceId);
      cand = src?.candidates?.find(c => c.id === candId || `${src.id}:${c.id}` === sel) || null;
    } else if (sel && typeof sel === 'object') {
      if (sel.sourceId && sel.candidateId) {
        const src = extSources.find(s => s.id === sel.sourceId);
        cand = src?.candidates?.find(c => c.id === sel.candidateId) || sel;
      } else {
        cand = sel;
      }
    }
    if (!cand) continue;
    const label = sanitizeText(cand.name || cand.id || '外部 BOT', 40);
    const desc = sanitizeText(cand.description || cand.persona || '', 1000);
    const sourceTag = cand.sourceName || cand.sourceId || '外部来源';
    bots.push(normalizeMetaBotEntry({
      id: `ext-${cand.sourceId || 'bot'}-${cand.id || label}`,
      name: label,
      avatar: cand.avatar || 'studio-b',
      persona: desc || `由 ${sourceTag} 选择性导入的协作 BOT。`,
      skills: Number.isSafeInteger(cand.skillCount) && cand.skillCount > 0
        ? [{ id: 'inherited-skills', name: '原配置技能摘要', desc: `原配置共声明 ${cand.skillCount} 项技能（仅迁移安全摘要）` }]
        : [],
    }, takenIds, takenNames, providerId));
    externalBotCount++;
  }

  // 2) Selected starter roles
  for (const pid of Array.isArray(selectedStarterProfileIds) ? selectedStarterProfileIds : []) {
    const spec = starterById.get(pid);
    if (!spec) continue;
    bots.push(normalizeMetaBotEntry({
      id: `starter-${spec.id}`,
      name: spec.name || spec.title,
      avatar: spec.avatar || spec.avatarKey || ROLE_AVATARS[spec.id] || 'studio-b',
      persona: spec.persona || spec.systemPrompt || spec.description,
      skills: (spec.skills || []).map((s, idx) => typeof s === 'string'
        ? { id: `starter-skill-${idx + 1}`, name: s, desc: '建议能力' }
        : { id: s.id || `starter-skill-${idx + 1}`, name: s.name, desc: s.reason || s.desc || '' }),
    }, takenIds, takenNames, providerId));
    starterBotCount++;
  }

  // 3) Selected projects
  const selectedProjSet = new Set(Array.isArray(selectedProjectIds) ? selectedProjectIds : []);
  for (const proj of projects) {
    if (!proj || !selectedProjSet.has(proj.id)) continue;
    matchedProjects.push(proj);
    const recProfile = proj.recommendedBotProfile;
    const starter = proj.recommendedStarterProfileId ? starterById.get(proj.recommendedStarterProfileId) : null;
    const manifests = projectManifests(proj);
    const tags = projectTags(proj);
    const pName = sanitizeText(proj.name || '工程', 32) || '工程';

    if (recProfile && typeof recProfile === 'object') {
      bots.push(normalizeMetaBotEntry({
        id: `proj-${proj.id}`,
        name: recProfile.name || `${pName} BOT`,
        avatar: recProfile.avatar || starter?.avatar || 'studio-t1',
        persona: recProfile.persona || starter?.persona || `协助维护工程「${pName}」。`,
        skills: (recProfile.skills || starter?.skills || manifests.map(m => ({ name: m, desc: '工程清单' }))),
      }, takenIds, takenNames, providerId));
      starterBotCount++;
    } else if (starter) {
      bots.push(normalizeMetaBotEntry({
        id: `proj-${proj.id}`,
        name: `${pName} BOT`,
        avatar: starter.avatar || 'studio-t1',
        persona: `${starter.persona}\n关联工程：${pName}${manifests.length ? `（${manifests.slice(0, 4).join('、')}）` : ''}`,
        skills: [
          ...(starter.skills || []),
          ...manifests.slice(0, 4).map(m => ({ name: m, desc: '关联工程清单' })),
        ],
      }, takenIds, takenNames, providerId));
      starterBotCount++;
    } else {
      bots.push(normalizeMetaBotEntry({
        id: `proj-${proj.id}`,
        name: `${pName} BOT`,
        avatar: 'studio-b',
        persona: `协助开展工程「${pName}」的日常开发与验收。${tags.length ? `工作标签：${tags.slice(0, 4).join('、')}` : ''}`,
        skills: manifests.slice(0, 5).map(m => ({ name: m, desc: '工程清单' })),
      }, takenIds, takenNames, providerId));
      starterBotCount++;
    }
  }

  // 4) Synthesized / generated BOT drafts
  for (const raw of Array.isArray(generatedBots) ? generatedBots : []) {
    const draft = raw?.botDraft ? raw.botDraft : raw;
    if (!draft || typeof draft !== 'object') continue;
    bots.push(normalizeMetaBotEntry(draft, takenIds, takenNames, providerId));
    generatedBotCount++;
  }

  // 5) Fallback when caller selected only Agent runtimes without explicit projects/external bots
  if (bots.length === 0 && normalizedRuntimes.length > 0) {
    for (const rt of normalizedRuntimes.slice(0, 12)) {
      const synth = synthesizeFromSessionContext({
        targetType: 'bot',
        scopeKind: 'agent',
        runtime: rt,
        payload: safePayload,
      });
      bots.push(normalizeMetaBotEntry(synth.botDraft, takenIds, takenNames, providerId));
      generatedBotCount++;
    }
    notes.push(`已按所选 ${normalizedRuntimes.length} 个 Agent 上下文生成专属协作 BOT。`);
  }

  if (bots.length === 0) {
    return {
      ok: false,
      code: 'EMPTY_SELECTION',
      message: '请至少选择一个工程、外部 BOT、共享角色、Agent 或会话生成 BOT 后再导出 Meta Profile。',
    };
  }

  const trimmedBots = bots.slice(0, MAX_BOTS);
  const safePlatform = /^[A-Za-z0-9_-]{1,32}$/.test(process.platform) ? process.platform : 'unknown';
  const safeArch = /^[A-Za-z0-9_-]{1,32}$/.test(process.arch) ? process.arch : 'unknown';
  const safeDevice = sanitizeText(String(safePayload.deviceName || os.hostname() || ''), 80);

  const metaProfile = {
    schema: META_PROFILE_SCHEMA,
    app: 'Bot Studio',
    appVersion: '1.0.34',
    exportedAt: Date.now(),
    mode: 'config',
    source: {
      platform: safePlatform,
      arch: safeArch,
      device: safeDevice,
    },
    primaryBotId: trimmedBots[0].id,
    activeProfileId: providerId,
    bots: trimmedBots,
    profiles: [
      {
        id: providerId,
        name: '默认 API 配置（导入后补全密钥）',
        baseUrl: '',
        model: '',
      },
    ],
    preferences: {
      orgMinimal: false,
      showProgress: true,
      showToolDetails: false,
      showBotInteractions: true,
      chatHistorySide: 'left',
      companionMode: 'natural',
      configOpen: true,
      view: 'chat',
      boardLayout: 'grid',
      workspacePerspectiveExperiment: false,
    },
    shared: {
      skills: [],
    },
  };

  const validation = validateProfile(metaProfile);
  if (!validation.ok) {
    return {
      ok: false,
      code: validation.code || 'INVALID_META_PROFILE',
      message: validation.message || '生成的 Meta Profile 未通过格式校验',
    };
  }

  const secretCheck = detectSecretMaterial(JSON.stringify(metaProfile));
  if (!secretCheck.safe) {
    return {
      ok: false,
      code: 'UNSAFE_META_PROFILE',
      message: `检测到潜在敏感凭据：${secretCheck.reasons.join(', ')}`,
    };
  }

  const cleanVaultName = sanitizeText(vaultName, 80);
  const fileSlug = slugifySkill(cleanVaultName || 'bot-studio-selective') || 'bot-studio-selective';

  return {
    ok: true,
    filename: `${fileSlug}-meta-profile.json`,
    metaProfile,
    selectionSummary: {
      vaultName: cleanVaultName,
      botCount: trimmedBots.length,
      projectCount: matchedProjects.length,
      agentRuntimes: normalizedRuntimes,
      externalBotCount,
      starterBotCount,
      generatedBotCount,
      notes,
    },
  };
}

function buildT0CandidateContract(features, asset) {
  const topTrap = features.boundaryTrapSignatures[0] || null;
  const topThrash = features.compilerThrashSignatures[0] || null;
  const topDelta = features.actionDeltaPairs[0] || null;

  const activationTrigger = topTrap
    ? { skeleton: topTrap.skeleton }
    : topThrash
      ? { skeleton: topThrash.skeleton }
      : topDelta
        ? { skeleton: topDelta.fromSkeleton }
        : { pattern: asset?.slug || 'session-distill' };

  const guardSignature = topTrap
    ? { trapCode: topTrap.trapCode, skeleton: topTrap.skeleton }
    : topThrash
      ? { skeleton: topThrash.skeleton, pattern: topThrash.errorCategory || 'nonzero' }
      : topDelta
        ? { skeleton: topDelta.fromSkeleton }
        : { pattern: 'guard-check' };

  const content = String(asset?.content || '');
  return {
    activationTrigger,
    guardSignature,
    skillTokens: Math.ceil(content.length / 4),
    content,
  };
}

/**
 * T0 deterministic zero-PII session distillation engine with bounded time budget
 * and Fail-Closed leak scanning.
 */
function distillSessionT0({
  scope = {},
  sessions = [],
  episodes = [],
  repoContext = {},
  budgetMs = 90000,
  assetKind = 'skill',
  targetAssetId = '',
} = {}) {
  const deadline = Date.now() + Math.max(1, Number(budgetMs) || 90000);
  const safeScope = scope && typeof scope === 'object' ? scope : {};
  const sessionList = Array.isArray(sessions) ? sessions : [];
  const episodeList = Array.isArray(episodes) ? episodes : [];

  let budgetTruncated = false;
  const boundedSessions = [];
  const evidenceRefs = [];
  const seenRefs = new Set();

  const pushRef = (sessionId, agentId, turnRange, lineRef, seed) => {
    const sid = sanitizeText(String(sessionId || ''), 80);
    const aid = sanitizeText(String(agentId || ''), 40);
    const tr = sanitizeText(String(turnRange || '1-1'), 32) || '1-1';
    const lr = sanitizeText(String(lineRef || 'L1'), 32) || 'L1';
    if (!sid) return;
    const key = `${sid}\0${aid}\0${tr}\0${lr}`;
    if (seenRefs.has(key) || evidenceRefs.length >= 64) return;
    seenRefs.add(key);
    evidenceRefs.push({
      sessionId: sid,
      agentId: aid || 'agent',
      turnRange: tr,
      snippetHash: crypto.createHash('sha256').update(String(seed || key), 'utf8').digest('hex'),
      lineRef: lr,
    });
  };

  for (let i = 0; i < sessionList.length; i++) {
    if ((i & 15) === 0 && Date.now() >= deadline) {
      budgetTruncated = true;
      break;
    }
    const s = sessionList[i];
    if (!s || typeof s !== 'object') continue;
    boundedSessions.push(s);
    pushRef(
      s.sessionId || s.id || `sess-${i + 1}`,
      s.agentId || s.runtime || safeScope.agentIds?.[0] || 'agent',
      s.turnRange || `1-${Math.max(1, Number(s.turns || s.userTurns || 1))}`,
      s.lineRef || `L${i + 1}`,
      `${s.sessionId || s.id || i}:${s.updatedAtMs || s.createdAtMs || 0}`
    );
  }

  const boundedEpisodes = [];
  for (let i = 0; i < episodeList.length; i++) {
    if ((i & 15) === 0 && Date.now() >= deadline) {
      budgetTruncated = true;
      break;
    }
    const ep = episodeList[i];
    if (!ep || typeof ep !== 'object') continue;
    const rawSteps = Array.isArray(ep.steps) ? ep.steps : (Array.isArray(ep.commands) ? ep.commands : []);
    const skeletonSteps = rawSteps.map(step => ({
      skeleton: step?.skeleton || skeletonizeCommand(step?.cmd || step?.command || ''),
      exitCode: Number.isFinite(step?.exitCode) ? step.exitCode : undefined,
      errorCode: step?.errorCode || step?.trapCode || undefined,
      errorCategory: step?.errorCategory || undefined,
    }));
    const cleanEp = {
      id: sanitizeText(String(ep.id || `ep-${i + 1}`), 64),
      sessionId: sanitizeText(String(ep.sessionId || `sess-${i + 1}`), 80),
      agentId: sanitizeText(String(ep.agentId || ep.runtime || safeScope.agentIds?.[0] || 'agent'), 40),
      outcome: ep.outcome,
      trapCode: ep.trapCode ? String(ep.trapCode).replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 48) : undefined,
      retryCount: Number.isFinite(ep.retryCount) ? ep.retryCount : undefined,
      userRollback: Boolean(ep.userRollback),
      reverted: Boolean(ep.reverted),
      userCorrection: Boolean(ep.userCorrection),
      steps: skeletonSteps,
      ...(ep.cmd ? { skeleton: skeletonizeCommand(ep.cmd) } : {}),
      ...(Number.isFinite(ep.exitCode) ? { exitCode: ep.exitCode } : {}),
    };
    boundedEpisodes.push(cleanEp);
    pushRef(
      cleanEp.sessionId,
      cleanEp.agentId,
      ep.turnRange || `1-${Math.max(1, skeletonSteps.length)}`,
      ep.lineRef || `E${i + 1}`,
      JSON.stringify(skeletonSteps)
    );
  }

  const partition = partitionEpisodes(boundedEpisodes);
  const cleanRepoContext = {
    manifests: Array.isArray(repoContext?.manifests) ? repoContext.manifests.map(m => sanitizeText(String(m), 48)).filter(Boolean) : [],
    languages: Array.isArray(repoContext?.languages) ? repoContext.languages.map(l => sanitizeText(String(l), 32)).filter(Boolean) : [],
    packageManager: sanitizeText(String(repoContext?.packageManager || ''), 32),
    testFrameworks: Array.isArray(repoContext?.testFrameworks) ? repoContext.testFrameworks.map(t => sanitizeText(String(t), 32)).filter(Boolean) : [],
    hasGit: Boolean(repoContext?.hasGit),
    runtime: normalizeRuntime(repoContext?.runtime || safeScope.agentIds?.[0] || ''),
  };

  const features = extractStructuredFeatures(boundedEpisodes, cleanRepoContext);
  const patternCount =
    features.actionDeltaPairs.length +
    features.compilerThrashSignatures.length +
    features.redundantDiscoveryChains.length +
    features.boundaryTrapSignatures.length;

  const targetRuntime = cleanRepoContext.runtime || normalizeRuntime(safeScope.agentIds?.[0] || '');
  const projectIds = Array.isArray(safeScope.projectIds) ? safeScope.projectIds.map(id => sanitizeText(String(id), 80)).filter(Boolean) : [];
  const syntheticPayload = {
    projects: projectIds.map((pid, idx) => ({
      id: pid,
      name: `Project-${idx + 1}`,
      summary: { manifests: cleanRepoContext.manifests, scripts: cleanRepoContext.testFrameworks },
      metrics: {
        sessionCount: boundedSessions.length || boundedEpisodes.length,
        mainSessions: partition.smooth.length,
        automatedSessions: partition.friction.length,
        activeAgents: targetRuntime ? [{ runtime: targetRuntime, sessions: boundedSessions.length || 1 }] : [],
      },
    })),
    agentAnalytics: targetRuntime
      ? {
        [targetRuntime]: {
          runtime: targetRuntime,
          totalSessions: boundedSessions.length || boundedEpisodes.length,
          composition: {
            main: partition.smooth.length,
            confirmedMain: partition.smooth.length,
            delegated: partition.ambiguous.length,
            automated: partition.friction.length,
          },
        },
      }
      : {},
  };

  const asset = synthesizeFromSessionContext({
    targetType: ['skill', 'workflow', 'bot'].includes(assetKind) ? assetKind : 'skill',
    scopeKind: projectIds.length === 1 ? 'project' : 'agent',
    runtime: targetRuntime,
    projectId: projectIds[0] || '',
    customName: targetAssetId ? sanitizeText(String(targetAssetId), 40) : '',
    payload: syntheticPayload,
  });

  const candidateContract = buildT0CandidateContract(features, asset);
  const funnel = {
    rawSessions: boundedSessions.length || boundedEpisodes.length,
    l1Patterns: Math.max(patternCount, evidenceRefs.length),
    l2Rules: 1,
  };
  const evolutionMeta = normalizeEvolutionMeta({
    stage: EVOLUTION_STAGES.DRAFT,
    tier: 'T0',
    version: 0,
    funnel,
    evidenceRefs,
    holdout: null,
    managedMode: 'auto',
    qualityTier: 'T0-Deterministic',
  });

  asset.evolutionMeta = evolutionMeta;

  const resultPayload = {
    ok: true,
    budgetTruncated,
    targetAssetId: sanitizeText(String(targetAssetId || asset.slug), 80),
    asset,
    evolutionMeta,
    funnel,
    evidenceRefs,
    features,
    candidateContract,
    partitionSummary: {
      friction: partition.friction.length,
      smooth: partition.smooth.length,
      ambiguous: partition.ambiguous.length,
    },
  };

  const leakScan = scanPayloadForLeaks(resultPayload);
  if (!leakScan.ok) {
    return {
      ok: false,
      code: 'LEAK_DETECTED',
      findings: leakScan.findings,
      message: 'T0 蒸馏产物未通过零 PII/凭据安全校验，已阻断输出。',
    };
  }

  return resultPayload;
}

module.exports = {
  SYNTH_SCHEMA,
  synthesizeFromSessionContext,
  buildSelectiveMetaProfile,
  distillSessionT0,
};
