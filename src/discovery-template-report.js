'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { runtimeLabel } = require('./discovery-priority');
const { starterProfiles: builtinStarterProfiles } = require('./discovery-starter-profiles');

const TEMPLATE_DIR = path.join(__dirname, 'discovery-template-assets');
const RENDERER_ASSETS = path.join(__dirname, '..', 'renderer', 'assets');
const SCAN_ID_RE = /^scan_[A-Za-z0-9_-]{1,43}$/;
const ASSETS = [
  ['bot-view.js', '/*__BOT_VIEW_JS__*/', '</script'],
  ['import-graph.css', '/*__IMPORT_GRAPH_CSS__*/', '</style'],
  ['import-graph.js', '/*__IMPORT_GRAPH_JS__*/', '</script'],
  ['knowledge-graph.css', '/*__KNOWLEDGE_GRAPH_CSS__*/', '</style'],
  ['knowledge-data.js', '/*__KNOWLEDGE_GRAPH_DATA__*/', '</script'],
  ['knowledge-graph.js', '/*__KNOWLEDGE_GRAPH_JS__*/', '</script']
];

const STUDIO_SVG_FILES = Object.freeze({
  'studio-kb': 'role-knowledge.svg',
  'studio-support': 'role-support.svg',
  'studio-acceptance': 'role-acceptance.svg',
  'studio-b': 'letter-b.svg',
  'studio-o1': 'letter-o1.svg',
  'studio-t1': 'letter-t1.svg',
  'studio-s': 'letter-s.svg',
  'studio-t2': 'letter-t2.svg',
  'studio-u': 'letter-u.svg',
  'studio-d': 'letter-d.svg',
  'studio-i': 'letter-i.svg',
  'studio-o2': 'letter-o2.svg'
});

const safe = value => typeof value === 'string' ? value
  .replace(/(?:sk-|ghp_|github_pat_|AIza)[A-Za-z0-9_-]{12,}/g, '[redacted]')
  .replace(/(?:api[_ -]?key|token|password|secret|authorization)\s*[:=]\s*["']?[^"'\r\n]+/ig, '[redacted]')
  .replace(/Bearer\s+[A-Za-z0-9._~+\/-]+/ig, 'Bearer [redacted]')
  .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[redacted]')
  .replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 2000) : '';
const integer = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const list = value => Array.isArray(value) ? value : [];
const rows = value => Array.isArray(value) ? value.filter(row => row && typeof row === 'object') : [];
const sumKnown = values => values.length && values.every(value => Number.isSafeInteger(value))
  ? values.reduce((sum, value) => sum + value, 0) : values.length ? null : 0;
const escapeHtml = value => String(value ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const inlineJson = value => JSON.stringify(value)
  .replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026')
  .replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

const CANONICAL_AGENT_NAMES = Object.freeze({
  codex: 'Codex',
  'codex cli': 'Codex',
  claude: 'Claude Code',
  'claude code': 'Claude Code',
  kimi: 'Kimi Code',
  'kimi code': 'Kimi Code',
  gemini: 'Gemini CLI',
  'gemini cli': 'Gemini CLI',
  agy: 'Antigravity',
  antigravity: 'Antigravity',
  'antigravity cli': 'Antigravity',
  'antigravity ide': 'Antigravity',
  t3: 'T3 Code',
  't3 code': 'T3 Code',
  workbuddy: 'WorkBuddy',
  codebuddy: 'CodeBuddy',
  zcode: 'ZCode',
  opencode: 'OpenCode',
  hermes: 'Hermes',
  pi: 'Pi',
  grok: 'Grok',
  dsh: 'DSH',
  studio: 'Bot Studio'
});

function canonicalAgentName(raw) {
  const label = runtimeLabel(raw);
  const key = String(label || raw || '').trim().toLowerCase();
  return CANONICAL_AGENT_NAMES[key] || label;
}

function mergeAgentSources(sources) {
  const merged = new Map();
  const seenSourceKeys = new Set();
  for (const source of rows(sources)) {
    const rawRuntime = safe(source.runtime || source.id || source.name || 'Agent');
    const name = canonicalAgentName(rawRuntime);
    if (!name) continue;
    const sourceKey = safe(source.id) ? `${name}\0${safe(source.id)}` : null;
    if (sourceKey && seenSourceKeys.has(sourceKey)) continue;
    if (sourceKey) seenSourceKeys.add(sourceKey);

    const existing = merged.get(name) || {
      name,
      runtime: rawRuntime,
      evidenceList: [],
      sessions: null,
      profileCount: null,
      packageProfileCount: null,
      botCount: null
    };
    const evItems = Array.isArray(source.evidence)
      ? source.evidence
      : (typeof source.evidence === 'string' ? source.evidence.split('、') : []);
    for (const item of evItems) {
      const clean = safe(item);
      if (clean && !existing.evidenceList.includes(clean)) existing.evidenceList.push(clean);
    }
    const sCount = integer(source.sessions);
    if (sCount !== null) existing.sessions = (existing.sessions ?? 0) + sCount;
    for (const field of ['profileCount', 'packageProfileCount', 'botCount']) {
      const val = integer(source[field]);
      if (val !== null) existing[field] = (existing[field] ?? 0) + val;
    }
    merged.set(name, existing);
  }
  return [...merged.values()].map(entry => ({
    name: entry.name,
    runtime: entry.runtime,
    evidence: entry.evidenceList.length ? entry.evidenceList.join('、') : '本机发现来源',
    sessions: entry.sessions,
    profileCount: entry.profileCount,
    packageProfileCount: entry.packageProfileCount,
    botCount: entry.botCount
  }));
}

function loadConventionsModule() {
  try { return require('./discovery-conventions'); } catch (_) { return null; }
}

function loadSessionLedgerModule() {
  try { return require('./discovery-session-ledger'); } catch (_) { return null; }
}

function mapLookup(store, keys) {
  if (!store) return null;
  const candidates = (Array.isArray(keys) ? keys : [keys]).filter(k => typeof k === 'string' && k);
  if (store instanceof Map) {
    for (const key of candidates) if (store.has(key)) return store.get(key);
    return null;
  }
  if (typeof store === 'object') {
    for (const key of candidates) if (Object.prototype.hasOwnProperty.call(store, key)) return store[key];
  }
  return null;
}

const packageRowsForReport = value => Array.isArray(value) ? value.filter(row => row && typeof row === 'object').map(row => ({
  name: safe(row.name), schema: safe(row.schema), profileCount: integer(row.profileCount),
  profileNames: list(row.profileNames).map(safe).filter(Boolean), botCount: integer(row.botCount)
})) : null;

const vaultRowsForReport = value => Array.isArray(value) ? value.filter(row => row && typeof row === 'object').map(row => ({
  name: safe(row.name), count: integer(row.count)
})) : null;

// Keep the report self-contained. Embed artwork shipped with Bot Studio so a
// report can be opened from a file:// URL without depending on a running app.
function embeddedAsset(file, mime) {
  try {
    const bytes = fs.readFileSync(file);
    if (!bytes.length || bytes.length > 1024 * 1024) return null;
    return `data:${mime};base64,${bytes.toString('base64')}`;
  } catch (_) { return null; }
}

function reportAgentLogos() {
  const ids = {
    Codex: 'codex.svg', 'Claude Code': 'claude.svg', 'Kimi Code': 'kimi.svg',
    Antigravity: 'agy.svg', Pi: 'pi.svg', CodeBuddy: 'codebuddy.svg',
    WorkBuddy: 'workbuddy.png', Hermes: 'hermes.png', ZCode: 'zcode.png',
    OpenCode: 'opencode.svg', 'Gemini CLI': 'gemini.svg', Grok: 'grok.svg',
    Muse: 'muse.svg', Cline: 'cline.svg', Cursor: 'cursor-agent.svg',
    Qwen: 'qwen.svg', Aider: 'aider.png', Goose: 'goose.svg',
    OpenClaw: 'openclaw.png'
  };
  const out = {};
  try {
    const shared = require('./discovery-web-overview').getReportLogos?.() || {};
    const aliases = {
      codex: 'Codex', claude: 'Claude Code', kimi: 'Kimi Code', agy: 'Antigravity',
      pi: 'Pi', codebuddy: 'CodeBuddy', workbuddy: 'WorkBuddy', hermes: 'Hermes', zcode: 'ZCode',
      opencode: 'OpenCode', gemini: 'Gemini CLI', grok: 'Grok', muse: 'Muse', cline: 'Cline',
      cursor: 'Cursor', qwen: 'Qwen', aider: 'Aider', goose: 'Goose', openclaw: 'OpenClaw'
    };
    for (const [id, label] of Object.entries(aliases)) if (shared[id]) out[label] = shared[id];
  } catch (_) {}
  for (const [label, file] of Object.entries(ids)) {
    const isSvg = file.endsWith('.svg');
    const value = embeddedAsset(path.join(RENDERER_ASSETS, 'agent-logos', file), isSvg ? 'image/svg+xml' : 'image/png')
      || embeddedAsset(path.join(RENDERER_ASSETS, 'agent-hud', file.replace(/\.(svg|png)$/, '-light.png')), 'image/png')
      || embeddedAsset(path.join(__dirname, '..', 'vendor', 'agent-hud-artwork', 'src', 'assets', file), 'image/png');
    if (value) out[label] = value;
  }
  out['Antigravity CLI'] ||= out.Antigravity;
  out['Antigravity IDE'] ||= out.Antigravity;
  out['Codex CLI'] ||= out.Codex;
  out.Gemini ||= out['Gemini CLI'];
  out.Kimi ||= out['Kimi Code'];
  out.Claude ||= out['Claude Code'];
  out['T3 Code'] ||= out.Codex;
  return out;
}

function reportAgentLogoNotices() {
  const files = [
    path.join(RENDERER_ASSETS, 'agent-logos', 'LOBE-ICONS-LICENSE.txt'),
    path.join(RENDERER_ASSETS, 'agent-logos', 'PI-LICENSE.txt'),
    path.join(__dirname, '..', 'vendor', 'agent-hud-artwork', 'LICENSE')
  ];
  return files.map(file => {
    try { return fs.readFileSync(file, 'utf8').trim(); } catch (_) { return ''; }
  }).filter(Boolean).join('\n\n');
}

function reportBotLogos(bots = [], starterProfiles = [], sharedRoles = [], projectRows = []) {
  const avatars = new Set([
    ...Object.keys(STUDIO_SVG_FILES),
    ...starterProfiles.map(profile => profile && profile.avatar).filter(Boolean),
    ...rows(sharedRoles).map(group => group.profile?.avatarKey).filter(Boolean),
    ...rows(projectRows).map(row => row.initialProfile?.avatarKey).filter(Boolean),
    ...rows(bots).map(bot => bot.avatar).filter(Boolean)
  ]);
  const out = {};
  const defaultLogo = embeddedAsset(path.join(RENDERER_ASSETS, 'openbot-mark.svg'), 'image/svg+xml');
  if (defaultLogo) out[''] = defaultLogo;

  let studio = null;
  let agents = null;
  let family = null;
  try { studio = require('../renderer/openbot-studio-avatars'); } catch (_) {}
  try { agents = require('../renderer/openbot-agent-avatars'); } catch (_) {}
  try { family = require('../renderer/openbot-characters'); } catch (_) {}

  for (const raw of avatars) {
    const id = String(raw);
    let display = id;
    try { display = agents?.artworkFor?.(id) || id; } catch (_) {}
    let vector = null;
    try { vector = studio?.svg?.(display, { size: 24 }); } catch (_) {}
    if (!vector && display.startsWith('pal-')) {
      try { vector = family?.svg?.(display.slice(4), { size: 24 }); } catch (_) {}
    }
    if (vector) {
      out[id] = `data:image/svg+xml;base64,${Buffer.from(vector).toString('base64')}`;
      continue;
    }
    if (STUDIO_SVG_FILES[display]) {
      const studioAsset = embeddedAsset(path.join(RENDERER_ASSETS, 'bot-studio', STUDIO_SVG_FILES[display]), 'image/svg+xml');
      if (studioAsset) { out[id] = studioAsset; continue; }
    }
    const png = path.join(RENDERER_ASSETS, 'agent-hud', `${display.replace(/^agent-/, '')}-light.png`);
    const value = embeddedAsset(png, 'image/png');
    if (value) out[id] = value;
  }

  for (const bot of rows(bots)) {
    if (!bot || typeof bot !== 'object') continue;
    const logo = bot.avatar && out[bot.avatar];
    if (typeof bot.name === 'string' && bot.name.trim()) {
      const resolved = logo || defaultLogo;
      if (!resolved) continue;
      out[bot.name] = resolved;
      const base = bot.name.split('（')[0].trim();
      if (base) out[base] = resolved;
    }
  }
  for (const profile of starterProfiles) {
    const avatarKey = profile && (profile.avatar || profile.avatarKey);
    const logo = avatarKey && out[avatarKey];
    if (logo) out['proposal:' + avatarKey] = logo;
  }
  for (const group of rows(sharedRoles)) {
    const avatarKey = group.profile?.avatarKey;
    const logo = avatarKey && out[avatarKey];
    if (logo) out['proposal:' + avatarKey] = logo;
  }
  for (const key of Object.keys(STUDIO_SVG_FILES)) {
    if (out[key]) out['proposal:' + key] = out[key];
  }
  return out;
}

function resolveScanId(input) {
  const explicit = input?.scanId;
  const candidate = explicit !== undefined
    ? explicit
    : (input?.preview?.scanId ?? input?.inventory?.id ?? '');
  return typeof candidate === 'string' && SCAN_ID_RE.test(candidate) ? candidate : '';
}

function isSmokeFixtureInput(input) {
  return input?.isSmokeFixture === true || input?.deviceId === 'local-acceptance';
}

function isReferenceBindingAllowed(binding, targetDeviceId, allowAlias) {
  if (!binding || typeof binding !== 'object') return true;
  if (binding.rejected === true || binding.allowed === false) return false;
  if (typeof binding.deviceId === 'string' && binding.deviceId &&
      typeof targetDeviceId === 'string' && targetDeviceId &&
      binding.deviceId !== targetDeviceId && allowAlias !== true) {
    return false;
  }
  return true;
}

function readExplicitOriginalReport(originalPath) {
  if (typeof originalPath !== 'string' || !originalPath || !path.isAbsolute(originalPath)) return null;
  if (!originalPath.toLowerCase().endsWith('.html')) return null;
  try {
    const stat = fs.lstatSync(originalPath);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 32 * 1024 * 1024) return null;
    const page = fs.readFileSync(originalPath, 'utf8');
    const marker = '<script type="application/json" id="report-data">';
    const start = page.indexOf(marker);
    const end = start >= 0 ? page.indexOf('</script>', start + marker.length) : -1;
    if (start >= 0 && end > start) {
      const parsed = JSON.parse(page.slice(start + marker.length, end));
      if (parsed && typeof parsed === 'object' && parsed.audit && Array.isArray(parsed.rows)) {
        return parsed;
      }
    }
  } catch (_) {}
  return null;
}

function supplementalData(input) {
  if (!input || typeof input !== 'object') return {};
  const targetDeviceId = typeof input.deviceId === 'string' ? input.deviceId : '';
  const allowAlias = input.allowReferenceDeviceAlias === true;
  const binding = input.referenceBinding || input.preview?.referenceBinding || input.inventory?.referenceBinding || null;
  if (!isReferenceBindingAllowed(binding, targetDeviceId, allowAlias)) return {};

  const original = [input.originalReport, input.preview?.originalReport, input.inventory?.originalReport]
    .find(value => typeof value === 'string' && path.isAbsolute(value) && value.toLowerCase().endsWith('.html')) || '';
  const loaded = original ? readExplicitOriginalReport(original) : null;

  const candidates = [
    input.templateData,
    input.reportData,
    input.groundTruth,
    input.preview?.templateData,
    input.preview?.reportData,
    input.inventory?.templateData,
    input.inventory?.reportData,
    loaded
  ];

  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'object') continue;
    if (!candidate.audit || typeof candidate.audit !== 'object' || !Array.isArray(candidate.rows)) continue;
    const candidateDeviceId = typeof candidate.device?.id === 'string' ? candidate.device.id : '';
    if (candidateDeviceId && targetDeviceId && candidateDeviceId !== targetDeviceId && !allowAlias) {
      return {};
    }
    if (!isReferenceBindingAllowed(candidate.referenceBinding, targetDeviceId, allowAlias)) {
      return {};
    }
    return {
      ...candidate,
      ...(original && !candidate.originalReport ? { originalReport: original } : {})
    };
  }
  return {};
}

function tierFor(project) {
  const tier = project && project.priority && project.priority.tier;
  if (tier === 'high') return '优先导入';
  if (tier === 'medium') return '按需导入';
  const sessions = integer(project?.metrics?.sessionCount);
  if (sessions === 0) return '不建议单独导入';
  if (project?.status === 'existing' || project?.existingProjects?.length > 0) return '建议归并';
  return '先核对';
}

function fallbackWorkTags(project) {
  const tags = new Set(list(project && project.workTags).map(safe).filter(Boolean));
  for (const tag of list(project && project.tags).map(safe).filter(Boolean)) tags.add(tag);
  const name = safe(project && project.name);
  const manifests = list(project && (project.manifests || project.summary?.manifests)).map(safe);
  const scripts = list(project && project.summary?.scripts).map(safe);
  if (project?.type === 'software' || manifests.some(file => /(?:package\.json|pyproject\.toml|Cargo\.toml|go\.mod|Package\.swift)/i.test(file))) tags.add('工程开发');
  if (project?.agentMarkers?.length || /agent|bot|codex|智能体|多智能体/i.test(name)) tags.add('智能体研发');
  if (scripts.some(script => /test|e2e|accept|regression/i.test(script)) || /test|accept|验收|回归/i.test(name)) tags.add('测试验收');
  if (/research|paper|literature|arxiv|论文|科研|文献/i.test(name)) tags.add('论文科研');
  if (/media|video|content|marketing|运营|视频|媒体|内容/i.test(name)) tags.add('媒体运营');
  if (/deploy|release|devops|部署|发布|运维/i.test(name)) tags.add('发布运维');
  return [...tags].slice(0, 6);
}

function profileData(source, profileId) {
  if (!source || typeof source !== 'object') return null;
  return {
    id: safe(source.id || profileId),
    title: safe(source.name || source.title || profileId),
    description: safe(source.description || '本地发现建议的基础 BOT Profile。'),
    avatarKey: safe(source.avatar || source.avatarKey || ''),
    executor: safe(source.executor || source.executorId || '自动选择'),
    systemPrompt: safe(source.persona || source.systemPrompt || ''),
    context: list(source.context).map(safe).filter(Boolean).length
      ? list(source.context).map(safe).filter(Boolean)
      : ['打开工程时读取工作目录、约定与相关历史。'],
    skills: list(source.skills).map(skill => ({
      name: safe(typeof skill === 'string' ? skill : skill?.name),
      reason: safe(skill?.reason || '能力建议')
    })).filter(skill => skill.name),
    evidence: safe(source.evidence || source.reason || ''),
    starterPrompt: safe(source.starterPrompt || '')
  };
}

function existingProfileFor(project) {
  const profile = project && project.profile;
  if (!profile || typeof profile !== 'object') return null;
  return { ...profile };
}

function evidenceList(item) {
  const values = Array.isArray(item && item.evidence) ? item.evidence : [item && item.reason];
  return [...new Set(values.filter(value => typeof value === 'string').map(safe).filter(Boolean))];
}

function sessionRows(project) {
  return rows(project && project.metrics && project.metrics.recentSessions).map(session => ({
    source: canonicalAgentName(session.source || session.runtimeLabel || session.runtime || 'Agent'),
    agent: canonicalAgentName(session.agent || session.source || session.runtimeLabel || session.runtime || 'Agent'),
    when: safe(session.when || session.updatedAt || (Number.isFinite(session.updatedAtMs) ? new Date(session.updatedAtMs).toISOString() : '')),
    status: safe(session.status || '发现记录'),
    totalTokens: integer(session.tokens),
    userInputs: integer(session.userTurns),
    tokenStatus: safe(session.tokenStatus || 'unavailable'),
    userTurnsStatus: safe(session.userTurnsStatus || 'unavailable'),
    tokenBasis: safe(session.tokenBasis || ''),
    userBasis: safe(session.userBasis || '')
  }));
}

function buildDeviceAndInventoryEnvelope(input, { scanId, isSmokeFixture, reportKind, agentRows, fallbackObservedAt }) {
  const preview = input.preview || {};
  const inventory = input.inventory || {};
  const coverage = preview.coverage || inventory.coverage || null;
  const coveragePartial = coverage && (coverage.complete === false || list(coverage.limitsReached).length || integer(coverage.exceptionCount) > 0);
  const historySummary = (preview.historySummary && typeof preview.historySummary === 'object' ? preview.historySummary : inventory.historySummary) || null;
  const packageRows = packageRowsForReport(inventory.packages);
  const vaultRows = vaultRowsForReport(inventory.botVaults);
  const rootRows = list(inventory.roots).map(root => {
    if (root && typeof root === 'object' && root.path && root.status) {
      return { path: safe(root.path), status: safe(root.status) };
    }
    const pathName = typeof root === 'string' ? root : root && (root.path || root.canonicalPath);
    return pathName ? { path: safe(pathName), status: coveragePartial ? 'partial' : 'scanned' } : null;
  }).filter(Boolean);
  const deviceStatus = input.deviceStatus
    || (inventory.status === 'complete' && !coveragePartial ? 'live' : inventory.status === 'historical' ? 'historical' : 'partial');
  const coverageReason = isSmokeFixture
    ? '本报告来自验收夹具（smoke-fixture），仅用于验证报告渲染与结构。'
    : (coveragePartial ? '本轮扫描存在限制或读取异常，部分统计保留为待核对。' : '本轮扫描已完成。');
  const sourceName = safe(input.deviceSource) || (isSmokeFixture ? 'Bot Studio 验收夹具' : 'Bot Studio 本地发现');

  return {
    coverage,
    coveragePartial,
    historySummary,
    packageRows,
    vaultRows,
    rootRows,
    deviceStatus,
    device: {
      id: safe(input.deviceId || 'local-device') || 'local-device',
      name: safe(input.deviceName || os.hostname()),
      scanId: scanId || null,
      reportKind,
      ...(isSmokeFixture ? { isSmokeFixture: true } : {}),
      ip: safe(input.deviceIp || ''),
      route: sourceName,
      status: deviceStatus,
      source: sourceName,
      reason: '由同一扫描回执生成的独立工程发现报告。' + coverageReason
    },
    inventoryPayload: {
      host: { name: os.hostname(), os: process.platform + ' ' + os.release() },
      agents: agentRows,
      botVaults: vaultRows,
      packages: packageRows,
      roots: rootRows,
      notes: list(inventory.notes).map(safe).filter(Boolean),
      observedAt: inventory.generatedAt || preview.generatedAt || fallbackObservedAt || new Date().toISOString(),
      packageCoverage: inventory.packageCoverage || null,
      coverage,
      historySummary
    }
  };
}

function buildReferenceReportData(input, supplemental, meta) {
  const preview = input.preview || {};
  const inventory = input.inventory || {};
  const starterProfiles = rows(preview.starterProfiles).length ? rows(preview.starterProfiles) : builtinStarterProfiles;
  const refRows = supplemental.rows.map((row, index) => ({
    ...row,
    rank: Number.isSafeInteger(row.rank) ? row.rank : (index + 1)
  }));
  const refT3 = Array.isArray(supplemental.t3) ? supplemental.t3.map(item => ({ ...item })) : [];
  const refSharedRoles = rows(supplemental.sharedRoles);
  const explicitAgents = rows(preview.agentSources).length ? rows(preview.agentSources) : rows(inventory.agentSources);
  const agentRows = Array.isArray(supplemental.inventory?.agents) && !explicitAgents.length
    ? supplemental.inventory.agents
    : mergeAgentSources(explicitAgents);

  const env = buildDeviceAndInventoryEnvelope(input, {
    ...meta,
    agentRows,
    fallbackObservedAt: supplemental.audit.generatedAt
  });
  const refAudit = supplemental.audit;
  const hasHistory = Number.isFinite(env.historySummary?.projectCount) || Number.isFinite(env.historySummary?.sessionCount)
    || Number.isFinite(refAudit.historyProjectTotal) || Number.isFinite(refAudit.historySessionTotal);
  const auditUsage = refAudit.usage && typeof refAudit.usage === 'object' ? { ...refAudit.usage } : null;
  const usageStatus = refAudit.usageStatus
    || (auditUsage ? 'measured' : (env.deviceStatus === 'partial' ? 'partial' : 'not_available'));
  const usageReason = refAudit.usageReason
    || (auditUsage ? '来自本机历史索引与来源回执的聚合用量。各来源按可核对范围分别标注，未取得回执的字段保持未知。' : '本轮没有可读取的会话 usage 索引。');

  const audit = {
    ...refAudit,
    statisticsBasis: refAudit.statisticsBasis || 'reference',
    generatedAt: refAudit.generatedAt || preview.generatedAt || inventory.generatedAt || new Date().toISOString(),
    count: Number.isSafeInteger(refAudit.count) ? refAudit.count : refRows.length,
    scanRootCount: integer(refAudit.scanRootCount) ?? integer(refAudit.roots) ?? env.rootRows.length,
    historyProjectTotal: hasHistory ? (integer(env.historySummary?.projectCount) ?? integer(refAudit.historyProjectTotal)) : null,
    historySessionTotal: hasHistory ? (integer(env.historySummary?.sessionCount) ?? integer(refAudit.historySessionTotal)) : null,
    historySourceCount: hasHistory ? (integer(env.historySummary?.sourceCount) ?? integer(refAudit.historySourceCount)) : null,
    historyCoverage: hasHistory ? safe(env.historySummary?.coverage || refAudit.historyCoverage) : '',
    agentSourceCount: integer(refAudit.agentSourceCount) ?? (agentRows.length || integer(auditUsage?.agentCount)),
    projectProfileCount: Number.isSafeInteger(refAudit.projectProfileCount)
      ? refAudit.projectProfileCount
      : refRows.filter(row => row.profile && typeof row.profile === 'object').length,
    sharedProfileCount: Number.isSafeInteger(refAudit.sharedProfileCount)
      ? refAudit.sharedProfileCount
      : refSharedRoles.length,
    projectProfileRecommendationCount: Number.isSafeInteger(refAudit.projectProfileRecommendationCount)
      ? refAudit.projectProfileRecommendationCount
      : refRows.filter(row => row.initialProfile && typeof row.initialProfile === 'object').length,
    packageCount: integer(refAudit.packageCount) ?? (env.packageRows ? env.packageRows.length : null),
    packageProfileCount: integer(refAudit.packageProfileCount) ?? (env.packageRows ? sumKnown(env.packageRows.map(item => integer(item.profileCount))) : null),
    vaultCount: integer(refAudit.vaultCount) ?? (env.vaultRows ? env.vaultRows.length : null),
    vaultBotCount: integer(refAudit.vaultBotCount) ?? (env.vaultRows ? sumKnown(env.vaultRows.map(item => integer(item.count))) : null),
    usage: auditUsage,
    usageStatus,
    usageReason
  };

  return {
    schema: 'template-v1-report-data/1',
    scanId: meta.scanId || null,
    reportKind: meta.reportKind,
    hasDeviceIndex: meta.hasDeviceIndex,
    device: env.device,
    inventory: env.inventoryPayload,
    algorithmVersion: supplemental.algorithmVersion || 'template-v1',
    originalReport: safe(supplemental.originalReport || ''),
    audit,
    rows: refRows,
    t3: refT3,
    taxonomy: Array.isArray(supplemental.taxonomy)
      ? supplemental.taxonomy.map(safe).filter(Boolean)
      : [...new Set(refRows.flatMap(row => list(row.workTags).map(safe).filter(Boolean)))],
    agentLogos: supplemental.agentLogos && typeof supplemental.agentLogos === 'object'
      ? supplemental.agentLogos
      : reportAgentLogos(),
    agentLogoNotices: safe(supplemental.agentLogoNotices || reportAgentLogoNotices()),
    botLogos: supplemental.botLogos && typeof supplemental.botLogos === 'object'
      ? supplemental.botLogos
      : reportBotLogos(preview.bots, starterProfiles, refSharedRoles, refRows),
    marketReference: safe(supplemental.marketReference || ''),
    conventionMethod: supplemental.conventionMethod || {
      file: '由 Bot Studio 本地发现回执提供的元数据',
      score: '完整文件统计请在导入前按范围复核。'
    },
    rosterSnapshotCount: Number.isSafeInteger(supplemental.rosterSnapshotCount)
      ? supplemental.rosterSnapshotCount
      : (env.vaultRows ? sumKnown(env.vaultRows.map(item => integer(item.count))) : integer(inventory.rosterSnapshotCount ?? preview.rosterSnapshotCount)),
    sharedRoles: refSharedRoles
  };
}

function normalizeSourceCountsWithTotals(rawSourceCounts, totalSessions, derivedMain) {
  const byName = new Map();
  for (const source of rows(rawSourceCounts)) {
    const rawRuntime = safe(source.runtime || source.name || 'Agent');
    const name = canonicalAgentName(rawRuntime);
    const current = byName.get(name) || {
      name,
      runtime: rawRuntime,
      main: null,
      total: null,
      exact: null,
      imported: null
    };
    const m = integer(source.main);
    const t = integer(source.total ?? source.sessionCount);
    const ex = integer(source.exact);
    const im = integer(source.imported);
    if (m !== null) current.main = (current.main ?? 0) + m;
    if (t !== null) current.total = (current.total ?? 0) + t;
    if (ex !== null) current.exact = (current.exact ?? 0) + ex;
    if (im !== null) current.imported = (current.imported ?? 0) + im;
    byName.set(name, current);
  }
  const sourceCounts = [...byName.values()];
  if (sourceCounts.length === 1) {
    if (sourceCounts[0].main === null && derivedMain !== null) sourceCounts[0].main = derivedMain;
    if (sourceCounts[0].total === null && totalSessions !== null) sourceCounts[0].total = totalSessions;
  } else if (sourceCounts.length > 1) {
    if (derivedMain === 0) {
      for (const s of sourceCounts) if (s.main === null) s.main = 0;
    }
    if (totalSessions === 0) {
      for (const s of sourceCounts) if (s.total === null) s.total = 0;
    }
  }
  return sourceCounts;
}

function normalizeT3Rows(rawT3, rankedProjects) {
  if (!Array.isArray(rawT3)) return [];
  const rankByFolder = new Map(rankedProjects.map(row => [row.folder, row]));
  return rawT3.filter(item => item && typeof item === 'object').map(item => {
    const folder = safe(item.folder || item.path);
    const linked = rankByFolder.get(safe(item.linkedFolder)) || rankByFolder.get(folder) || null;
    return {
      name: safe(item.name) || path.basename(folder || 'T3 工程'),
      folder,
      stage: safe(item.stage) || (linked ? '精确命中候选目录' : '本轮发现索引未覆盖'),
      imported: integer(item.imported),
      native: integer(item.native),
      active: integer(item.active),
      codexSameId: integer(item.codexSameId),
      codexExact: integer(item.codexExact),
      claudeExact: integer(item.claudeExact),
      piExact: integer(item.piExact),
      main: integer(item.main),
      exec: integer(item.exec),
      delegated: integer(item.delegated),
      gitStatus: safe(item.gitStatus) || '待核对',
      exactSourceCounts: rows(item.exactSourceCounts).map(s => ({ name: canonicalAgentName(s.name || s.runtime), total: integer(s.total) })),
      ...(linked ? { linkedRank: linked.rank, linkedName: linked.name } : (Number.isSafeInteger(item.linkedRank) ? { linkedRank: item.linkedRank, linkedName: safe(item.linkedName) } : {}))
    };
  }).sort((a, b) => ((b.imported ?? 0) - (a.imported ?? 0)) || a.folder.toLowerCase().localeCompare(b.folder.toLowerCase()));
}

function buildReportData(input = {}) {
  const meta = {
    scanId: resolveScanId(input),
    isSmokeFixture: isSmokeFixtureInput(input),
    reportKind: isSmokeFixtureInput(input) ? 'smoke-fixture' : 'device-scan',
    hasDeviceIndex: input?.hasDeviceIndex === true
  };
  const supplemental = supplementalData(input);
  if (supplemental.audit && Array.isArray(supplemental.rows)) {
    return buildReferenceReportData(input, supplemental, meta);
  }

  const preview = input.preview || {};
  const inventory = input.inventory || {};
  const starterProfiles = rows(preview.starterProfiles).length ? rows(preview.starterProfiles) : builtinStarterProfiles;
  const conventionsMod = loadConventionsModule();
  const ledgerMod = loadSessionLedgerModule();

  const previewRows = rows(preview.projects);
  const projectInputs = previewRows.length ? previewRows : rows(inventory.projects);
  const approvedRoots = list(inventory.roots).map(r => typeof r === 'string' ? r : (r?.path || r?.canonicalPath)).filter(Boolean);

  let ledger = input.ledger && typeof input.ledger === 'object' ? input.ledger : null;
  if (!ledger && ledgerMod?.collectFullSessionLedger && (
    (Array.isArray(input.agentHomes) && input.agentHomes.length)
    || input.t3Home || input.insightsBundle || input.computeFullLedger === true
  )) {
    ledger = ledgerMod.collectFullSessionLedger({
      projects: projectInputs,
      roots: inventory.roots || [],
      agentHomes: input.agentHomes || [],
      t3Home: input.t3Home || null,
      workspace: input.workspace || null,
      insightsBundle: input.insightsBundle || null,
      snapshotRoot: input.snapshotRoot || null,
      observedAt: inventory.generatedAt || preview.generatedAt || new Date().toISOString()
    });
  }

  let conventionsByProject = input.conventionsByProject || inventory.conventionsByProject || null;
  if (!conventionsByProject && conventionsMod?.collectProjectConventions && projectInputs.length && (
    input.computeConventions === true
    || ledger
    || (Array.isArray(input.agentHomes) && input.agentHomes.length)
    || approvedRoots.length
    || projectInputs.some(p => typeof (p.canonicalPath || p.folder) === 'string' && fs.existsSync(p.canonicalPath || p.folder))
  )) {
    try {
      conventionsByProject = conventionsMod.collectProjectConventions(projectInputs, {
        seconds: 20,
        ...(approvedRoots.length ? { approvedRoots } : {})
      });
    } catch (_) { conventionsByProject = null; }
  }

  const gitByProject = input.gitByProject || input.gitStatusByProject || inventory.gitByProject || null;
  const preliminaryStatus = input.deviceStatus
    || (inventory.status === 'historical' ? 'historical' : inventory.status === 'complete' ? 'live' : 'partial');

  const rawRows = projectInputs.map((project, index) => {
    const folder = safe(project.canonicalPath || project.folder || project.path || '');
    const keys = [project.id, folder].filter(Boolean);
    const ledgerEntry = mapLookup(ledger?.byProject, keys);
    const convEntry = mapLookup(conventionsByProject, keys);
    const explicitGit = mapLookup(gitByProject, keys);
    let gitInfo = explicitGit;
    if (!gitInfo && conventionsMod?.inspectGitRepositoryStatus && folder && (input.computeConventions === true || fs.existsSync(folder))) {
      try {
        gitInfo = conventionsMod.inspectGitRepositoryStatus(
          { ...project, canonicalPath: folder, folder },
          approvedRoots.length ? approvedRoots : undefined
        );
      } catch (_) {}
    }

    const metrics = project.metrics || {};
    const details = project.reportDetails || {};
    const convObj = convEntry?.conventions || details.conventions || project.conventions || null;
    const conventions = convObj && typeof convObj === 'object' ? {
      fileCount: integer(convObj.fileCount),
      fileStatus: safe(convObj.fileStatus || (integer(convObj.fileCount) !== null ? 'complete' : 'unavailable')),
      skipped: integer(convObj.skipped),
      fileTypes: convObj.fileTypes && typeof convObj.fileTypes === 'object' ? convObj.fileTypes : {},
      score: integer(convObj.score),
      rubric: Array.isArray(convObj.rubric) ? convObj.rubric : [],
      ...(convObj.note ? { note: safe(convObj.note) } : {})
    } : {
      fileCount: integer(details.fileCount),
      fileStatus: integer(details.fileCount) !== null ? 'complete' : 'unavailable',
      score: integer(details.quality?.score),
      rubric: [],
      fileTypes: {}
    };

    const manifests = [...new Set([
      ...list(details.manifests).map(safe),
      ...list(project.manifests).map(safe),
      ...list(project.summary?.manifests).map(safe)
    ].filter(Boolean))];

    const git = typeof gitInfo?.git === 'boolean'
      ? gitInfo.git
      : (typeof details.git === 'boolean' ? details.git : (typeof project.git === 'boolean' ? project.git : null));
    const gitStatus = safe(gitInfo?.gitStatus) || safe(details.gitStatus) || safe(project.gitStatus)
      || (git === true ? '有 Git' : git === false ? '未检测到 Git' : '待核对');
    const files = integer(convEntry?.files ?? project.files ?? convObj?.deliverables);
    const strongEvidence = Boolean(
      convEntry?.strongEvidence
      ?? (files > 0 || (git === true && manifests.length > 0) || project.type === 'software' || project.resumeEvidence)
    );

    let total;
    let derivedMain;
    let derivedConfirmed;
    let recent;
    let latest;
    let latestMs;
    let archived;
    let user;
    let legacy;
    let claude;
    let pi;
    let delegated;
    let automated;
    let unknown;
    let workBuddyPlayground;
    let t3Val;
    let sourceCounts;
    let sourceNames;
    let usage;
    let sessionCoverage;
    let hasFullLedger = Boolean(ledgerEntry);

    if (ledgerEntry) {
      total = integer(ledgerEntry.sessionTotal);
      derivedMain = integer(ledgerEntry.main);
      derivedConfirmed = integer(ledgerEntry.confirmed);
      recent = integer(ledgerEntry.recent);
      latest = safe(ledgerEntry.latest || (Number.isFinite(ledgerEntry.latestMs) ? new Date(ledgerEntry.latestMs).toISOString() : ''));
      latestMs = integer(ledgerEntry.latestMs);
      archived = integer(ledgerEntry.archived);
      user = integer(ledgerEntry.user);
      legacy = integer(ledgerEntry.legacy);
      claude = integer(ledgerEntry.claude);
      pi = integer(ledgerEntry.pi);
      delegated = integer(ledgerEntry.delegated);
      automated = integer(ledgerEntry.automated);
      unknown = integer(ledgerEntry.unknown);
      workBuddyPlayground = integer(ledgerEntry.workBuddyPlayground);
      t3Val = integer(ledgerEntry.t3);
      sourceCounts = normalizeSourceCountsWithTotals(ledgerEntry.sourceCounts, total, derivedMain);
      sourceNames = Array.isArray(ledgerEntry.sources) && ledgerEntry.sources.length
        ? [...new Set(ledgerEntry.sources.map(s => canonicalAgentName(s)))]
        : [...new Set(sourceCounts.map(s => s.name))];
      usage = ledgerEntry.usage && typeof ledgerEntry.usage === 'object' ? {
        ...ledgerEntry.usage,
        ...(Array.isArray(ledgerEntry.usage.agents)
          ? { agents: [...new Set(ledgerEntry.usage.agents.map(canonicalAgentName))] }
          : {})
      } : null;
      if (usage && Array.isArray(usage.agents)) usage.agentCount = usage.agents.length;
      sessionCoverage = safe(ledgerEntry.sessionCoverage || 'verified');
    } else {
      const sourceRecords = rows(details.sourceRecords);
      total = integer(metrics.sessionCount);
      const tokenValue = integer(metrics.tokenTotal);
      const tokenStatus = safe(metrics.tokenStatus || 'unavailable');
      const userValue = integer(metrics.humanInterventions);
      const userStatus = safe(metrics.humanInterventionsSource || 'unavailable');
      const tokenKnown = tokenValue !== null && ['measured', 'partial'].includes(tokenStatus);
      const userKnown = userValue !== null && !['unavailable', ''].includes(userStatus);
      const measuredMain = integer(metrics.mainSessions ?? metrics.humanMeasuredSessions);
      const floorMain = integer(metrics.humanFloorSessions);
      derivedMain = measuredMain === null ? null : Math.min(total ?? measuredMain, measuredMain + (floorMain || 0));
      derivedConfirmed = measuredMain === null ? null : measuredMain;
      recent = integer(metrics.recentSessionsCount ?? (derivedMain !== null ? Math.min(derivedMain, 30) : null));
      latestMs = integer(metrics.lastActiveAt);
      latest = latestMs !== null ? new Date(latestMs).toISOString() : '';
      archived = integer(metrics.archivedSessions);
      user = userKnown ? userValue : null;
      legacy = integer(metrics.legacySessions);
      claude = integer(metrics.claudeSessions);
      pi = integer(metrics.piSessions);
      delegated = integer(metrics.delegatedSessions);
      automated = integer(metrics.automatedSessions);
      unknown = integer(metrics.unknownSessions ?? (total !== null && derivedMain !== null ? Math.max(0, total - derivedMain) : null));
      workBuddyPlayground = integer(metrics.workBuddyPlayground);
      t3Val = integer(metrics.t3Sessions);

      const accountCounts = new Map();
      sourceRecords.forEach(source => {
        const label = safe(source.accountLabel);
        if (!label) return;
        const current = accountCounts.get(label) || { label, main: null, count: 0 };
        const countVal = integer(source.sessionCount);
        if (countVal !== null) current.count += countVal;
        accountCounts.set(label, current);
      });

      const sourceCountMap = new Map();
      rows(metrics.activeAgents).forEach(source => {
        const rawRuntime = safe(source.runtime || source.name || source.label || 'Agent');
        const name = canonicalAgentName(rawRuntime);
        const current = sourceCountMap.get(name) || { name, runtime: rawRuntime, main: null, total: null, exact: null, imported: null };
        const m = integer(source.main);
        const s = integer(source.sessions);
        if (m !== null) current.main = (current.main ?? 0) + m;
        if (s !== null) current.total = (current.total ?? 0) + s;
        sourceCountMap.set(name, current);
      });
      sourceRecords.forEach(source => {
        const rawRuntime = safe(source.runtime || source.name || 'Agent');
        const name = canonicalAgentName(rawRuntime);
        const current = sourceCountMap.get(name) || { name, runtime: rawRuntime, main: null, total: null, exact: null, imported: null };
        if (current.total === null) current.total = integer(source.sessionCount);
        if (current.main === null && integer(source.main) !== null) current.main = integer(source.main);
        sourceCountMap.set(name, current);
      });
      sourceCounts = normalizeSourceCountsWithTotals([...sourceCountMap.values()], total, derivedMain);
      sourceNames = [...new Set([
        ...sourceCounts.map(s => s.name),
        ...rows(metrics.activeAgents).map(s => canonicalAgentName(s.runtime || s.name || s.label || 'Agent'))
      ].filter(Boolean))];
      usage = tokenKnown || userKnown || total !== null ? {
        tokens: tokenKnown ? tokenValue : null,
        tokenKnown: tokenKnown ? 1 : 0,
        tokenPartial: tokenKnown && tokenStatus === 'partial' ? 1 : 0,
        mainTokens: null,
        mainTokenKnown: 0,
        mainTokenPartial: 0,
        userInputs: userKnown ? userValue : null,
        userKnown: userKnown ? 1 : 0,
        userPartial: userKnown && ['mixed', 'session-floor'].includes(userStatus) ? 1 : 0,
        mainUserInputs: null,
        mainUserKnown: 0,
        mainUserPartial: 0,
        agents: sourceNames,
        agentCount: sourceNames.length,
        codexAccounts: [...accountCounts.values()].map(account => ({
          label: safe(account.label), main: integer(account.main), count: integer(account.count)
        })),
        mainCount: derivedMain,
        count: total,
        sessions: sessionRows(project),
        sessionCoverage: 'recent-5'
      } : null;
      sessionCoverage = 'recent-5';
    }

    const workTags = fallbackWorkTags(project);
    const profile = existingProfileFor(project);
    const recommendations = rows(project.starterRecommendations).map(item => ({
      profileId: safe(item.profileId),
      evidence: evidenceList(item)
    }));

    const explicitTier = conventionsMod?.TIERS?.includes(project.tier) ? project.tier : '';
    const explicitReason = safe(project.tierReason || (explicitTier ? project.reason : '') || (project.priority?.reasons || []).join('、'));
    return {
      id: safe(project.id),
      name: safe(project.name || path.basename(folder || '工程')),
      folder,
      checkouts: list(project.checkouts).map(safe).filter(Boolean),
      gitCommonDir: safe(project.gitCommonDir || ''),
      remoteKey: safe(gitInfo?.remoteKey || project.remoteKey || ''),
      ...(project.duplicate ? { duplicate: true } : {}),
      ...(project.duplicateName ? { duplicateName: safe(project.duplicateName) } : {}),
      markers: manifests,
      scripts: list(project.summary?.scripts).map(safe).filter(Boolean),
      type: safe(project.type || (manifests.length ? 'software' : 'history-candidate')),
      tier: explicitTier || tierFor(project),
      _explicitTier: explicitTier,
      _explicitReason: explicitReason,
      reason: explicitReason,
      evidence: safe(manifests.join('、')),
      files,
      strongEvidence,
      git,
      gitStatus,
      confirmed: derivedConfirmed,
      main: derivedMain,
      recent,
      latest,
      latestMs,
      archived,
      user,
      legacy,
      claude,
      pi,
      delegated,
      automated,
      unknown,
      workBuddyPlayground,
      t3: t3Val,
      sessionTotal: total,
      sessionCoverage,
      hasFullLedger,
      sources: sourceNames,
      sourceCounts,
      bots: recommendations.map(item => {
        const sp = starterProfiles.find(p => p && p.id === item.profileId);
        return { name: safe(sp?.name || sp?.title || item.profileId), kind: '协作建议', reason: item.evidence.join('、') };
      }),
      boundBots: rows(project.existingProjects).flatMap(item => rows(item.bots).map(bot => safe(bot.name || bot))).filter(Boolean),
      profile: profile ? { ...profile, workDirectory: folder, workTags } : null,
      _recommendedBotProfile: project.recommendedBotProfile && typeof project.recommendedBotProfile === 'object'
        ? project.recommendedBotProfile : null,
      initialProfile: null,
      sharedRecommendations: recommendations,
      conventions,
      workTags,
      resumeEvidence: strongEvidence,
      usage,
      _sourceIndex: index
    };
  });

  // Classify tiers using discovery-conventions when available
  if (conventionsMod?.classifyProjectTier) {
    const tierContext = {
      approvedRoots,
      projects: rawRows,
      gitCommonDirs: new Map(),
      remoteKeys: new Map()
    };
    for (const row of rawRows) {
      if (row.gitCommonDir) {
        const listForKey = tierContext.gitCommonDirs.get(row.gitCommonDir) || [];
        listForKey.push(row);
        tierContext.gitCommonDirs.set(row.gitCommonDir, listForKey);
      }
      if (row.remoteKey) {
        const listForKey = tierContext.remoteKeys.get(row.remoteKey) || [];
        listForKey.push(row);
        tierContext.remoteKeys.set(row.remoteKey, listForKey);
      }
    }
    for (const row of rawRows) {
      const tierInput = {
        ...row,
        tier: row._explicitTier || undefined,
        tierReason: row._explicitReason || undefined,
        reason: row._explicitReason || undefined
      };
      const classified = conventionsMod.classifyProjectTier(tierInput, preliminaryStatus, tierContext);
      if (classified && typeof classified === 'object') {
        if (classified.tier) row.tier = classified.tier;
        if (classified.reason) row.reason = classified.reason;
        if (classified.duplicateName) row.duplicateName = classified.duplicateName;
      }
      if (!row.reason) row.reason = '来自本机目录与会话元数据。';
      delete row._explicitTier;
      delete row._explicitReason;
    }
  } else {
    for (const row of rawRows) {
      if (!row.reason) row.reason = '来自本机目录与会话元数据。';
      delete row._explicitTier;
      delete row._explicitReason;
    }
  }

  // Rank projects using fixed rankTemplateProjects
  const rankedRows = conventionsMod?.rankTemplateProjects
    ? conventionsMod.rankTemplateProjects(rawRows)
    : rawRows.map((row, index) => ({ ...row, rank: index + 1 }));
  rankedRows.forEach(row => { delete row._sourceIndex; });

  // Generic base profile projection from recommendedBotProfile for eligible tiers
  // (never copies initialProfile into profile, and excludes 不建议单独导入 / 建议归并).
  for (const row of rankedRows) {
    if (!row.profile && row._recommendedBotProfile && row.tier !== '不建议单独导入' && row.tier !== '建议归并') {
      const projected = profileData(row._recommendedBotProfile, row._recommendedBotProfile.id || ('project-' + row.id));
      if (projected) {
        row.profile = { ...projected, workDirectory: row.folder, workTags: row.workTags };
      }
    }
    delete row._recommendedBotProfile;
  }

  // Session import classification per project
  const canClassifyImport = rankedRows.some(row => row.hasFullLedger || (row.main !== null && row.sessionCoverage !== 'recent-5'));
  for (const row of rankedRows) {
    if ((row.hasFullLedger || (row.main !== null && row.sessionCoverage !== 'recent-5')) && conventionsMod?.classifySessionImport) {
      const guidance = conventionsMod.classifySessionImport(row, preliminaryStatus, row.strongEvidence);
      row.sessionImportMode = guidance.mode;
      row.sessionImportLabel = guidance.label;
      row.sessionImportReason = guidance.reason;
      row.resumeSessions = guidance.resumeSessions;
      row.readonlySessions = guidance.readonlySessions;
    } else {
      row.sessionImportMode = row.sessionTotal !== null ? 'pending' : null;
      row.sessionImportLabel = row.sessionTotal !== null ? '待核对会话边界' : null;
      row.sessionImportReason = row.sessionTotal !== null ? '本地发现仅嵌入最近 5 条明细，无法将其直接归类为 Resume 或只读。' : null;
      row.resumeSessions = null;
      row.readonlySessions = null;
    }
  }
  const importTotals = canClassifyImport && conventionsMod?.summarizeSessionImports
    ? conventionsMod.summarizeSessionImports(rankedRows)
    : {
      resumeProjectCount: null, readonlyProjectCount: null, pendingProjectCount: null,
      resumeSessionTotal: null, readonlySessionTotal: null, pendingSessionTotal: null
    };

  // Compute sharedRoles (only attaches sharedRecommendations + initialProfile, NEVER touches row.profile!)
  let sharedRoles = [];
  if (conventionsMod?.computeSharedRoles) {
    const computed = conventionsMod.computeSharedRoles(rankedRows, starterProfiles);
    if (Array.isArray(computed)) sharedRoles = computed;
    else if (computed && Array.isArray(computed.sharedRoles)) sharedRoles = computed.sharedRoles;
  } else {
    sharedRoles = rows(preview.starterRoleGroups).map(group => {
      const source = starterProfiles.find(profile => profile && profile.id === group.profileId);
      return {
        profileId: safe(group.profileId),
        projectRanks: Array.isArray(group.projectRanks) ? group.projectRanks.map(integer).filter(Number.isSafeInteger)
          : list(group.projectIds).map(id => rankedRows.find(project => project.id === id)?.rank).filter(Number.isSafeInteger),
        evidence: evidenceList(group),
        profile: group.profile && typeof group.profile === 'object' ? group.profile : profileData(source, group.profileId)
      };
    }).filter(group => group.profile);
  }

  for (const row of rankedRows) {
    delete row.hasFullLedger;
    delete row.strongEvidence;
    delete row.markers;
    delete row.scripts;
    delete row.gitCommonDir;
    delete row.remoteKey;
    delete row.checkouts;
  }

  // Agents & Health (canonicalized & deduplicated by canonical name)
  const explicitAgentSources = mergeAgentSources(
    rows(preview.agentSources).length ? rows(preview.agentSources) : rows(inventory.agentSources)
  );
  const observedAgentSources = [...new Set(rankedRows.flatMap(project => project.sourceCounts || []).map(source => canonicalAgentName(source.name)).filter(Boolean))]
    .map(name => ({ id: name, name, runtime: name, evidence: ['工程会话归属'] }));
  const agentSourceRows = explicitAgentSources.length ? explicitAgentSources : observedAgentSources;
  const agents = agentSourceRows.map(source => {
    const rawRuntime = safe(source.runtime || source.id || source.name);
    const runtime = canonicalAgentName(source.name || rawRuntime);
    const values = rankedRows.map(project => project.sourceCounts.find(item => item.name === runtime)?.total).filter(value => value !== undefined);
    const sessions = values.length && values.every(value => value !== null) ? values.reduce((sum, value) => sum + value, 0) : null;
    const matchedProjects = rankedRows.filter(project => project.sourceCounts.some(item => item.name === runtime && (item.total || 0) > 0));
    const botNames = [...new Set(matchedProjects.flatMap(project => [
      ...list(project.boundBots),
      ...rows(project.bots).map(b => safe(b.name))
    ]).filter(Boolean))].sort();
    const health = mapLookup(ledger?.agentHealthByName, [runtime, rawRuntime, runtime.toLowerCase()]);
    return {
      name: runtime,
      evidence: Array.isArray(source.evidence) && source.evidence.length ? source.evidence.join('、') : (safe(source.evidence) || '本机发现来源'),
      sessions: integer(sessions ?? source.sessions),
      projectCount: (sessions !== null || integer(source.sessions) !== null) ? matchedProjects.length : null,
      botNames,
      profileCount: integer(source.profileCount),
      packageProfileCount: integer(source.packageProfileCount),
      botCount: integer(source.botCount),
      ...(health ? { health } : {})
    };
  });
  if (ledger?.agentHealthByName) {
    const entries = ledger.agentHealthByName instanceof Map
      ? [...ledger.agentHealthByName.entries()]
      : Object.entries(ledger.agentHealthByName);
    for (const [name, health] of entries) {
      const label = canonicalAgentName(name);
      if (!agents.some(a => a.name === label)) {
        const matchedProjects = rankedRows.filter(project => project.sourceCounts.some(item => item.name === label && (item.total || 0) > 0));
        const botNames = [...new Set(matchedProjects.flatMap(project => [
          ...list(project.boundBots),
          ...rows(project.bots).map(b => safe(b.name))
        ]).filter(Boolean))].sort();
        agents.push({
          name: label,
          evidence: '本机 Agent Home 测量',
          sessions: integer(health?.sessionCount),
          projectCount: integer(health?.sessionCount) !== null ? matchedProjects.length : null,
          botNames,
          profileCount: null,
          packageProfileCount: null,
          botCount: null,
          health
        });
      }
    }
  }

  const env = buildDeviceAndInventoryEnvelope(input, {
    ...meta,
    agentRows: agents,
    fallbackObservedAt: inventory.generatedAt || preview.generatedAt
  });
  if (Array.isArray(ledger?.notes) && ledger.notes.length) {
    env.inventoryPayload.notes = [...new Set([...env.inventoryPayload.notes, ...ledger.notes.map(safe).filter(Boolean)])];
  }

  // Aggregates
  const tiers = { '优先导入': 0, '按需导入': 0, '建议归并': 0, '先核对': 0, '不建议单独导入': 0 };
  rankedRows.forEach(project => { tiers[project.tier] = (tiers[project.tier] || 0) + 1; });

  const totalSessions = sumKnown(rankedRows.map(project => project.sessionTotal));
  const knownMainRows = rankedRows.filter(project => integer(project.main) !== null);
  const knownConfirmedRows = rankedRows.filter(project => integer(project.confirmed) !== null);
  const derivedProjectMain = rankedRows.length && knownMainRows.length === rankedRows.length
    ? knownMainRows.reduce((sum, project) => sum + project.main, 0) : (rankedRows.length ? null : 0);
  const derivedProjectConfirmed = rankedRows.length && knownConfirmedRows.length === rankedRows.length
    ? knownConfirmedRows.reduce((sum, project) => sum + project.confirmed, 0) : (rankedRows.length ? null : 0);

  const sourceTotals = new Map();
  rankedRows.flatMap(project => project.sourceCounts).forEach(source => {
    const current = sourceTotals.get(source.name) || { name: source.name, main: null, total: null, mainUnknown: false, totalUnknown: false };
    if (source.total !== null && !current.totalUnknown) current.total = (current.total || 0) + source.total;
    else if (source.total === null) current.totalUnknown = true;
    if (source.main !== null && !current.mainUnknown) current.main = (current.main || 0) + source.main;
    else if (source.main === null) current.mainUnknown = true;
    sourceTotals.set(source.name, current);
  });

  // Usage aggregate
  const usages = rankedRows.map(project => project.usage).filter(Boolean);
  const usageAgents = [...new Set(usages.flatMap(row => (row.agents || []).map(canonicalAgentName)))];
  const tokenUsages = usages.filter(row => integer(row.tokens) !== null);
  const userUsages = usages.filter(row => integer(row.userInputs) !== null);
  const knownMainTotal = rankedRows.length && rankedRows.every(project => integer(project.main) !== null)
    ? rankedRows.reduce((sum, project) => sum + project.main, 0) : null;
  const knownMainUserInputs = rankedRows.length && rankedRows.every(project => integer(project.usage?.mainUserInputs) !== null)
    ? rankedRows.reduce((sum, project) => sum + project.usage.mainUserInputs, 0) : null;
  const derivedUsage = tokenUsages.length || userUsages.length || (totalSessions !== null && totalSessions > 0) ? {
    agentCount: usageAgents.length,
    count: totalSessions,
    tokens: tokenUsages.length ? tokenUsages.reduce((sum, row) => sum + row.tokens, 0) : null,
    tokenKnown: tokenUsages.length,
    tokenPartial: tokenUsages.filter(row => row.tokenPartial > 0).length,
    mainCount: knownMainTotal,
    agents: usageAgents,
    codexAccounts: [...new Map(usages.flatMap(row => row.codexAccounts || []).map(account => [account.label, account])).values()],
    userInputs: userUsages.length ? userUsages.reduce((sum, row) => sum + row.userInputs, 0) : null,
    userKnown: userUsages.length,
    userPartial: userUsages.filter(row => row.userPartial > 0).length,
    mainUserInputs: knownMainUserInputs,
    mainUserKnown: knownMainUserInputs === null ? 0 : rankedRows.reduce((sum, project) => sum + (integer(project.usage?.mainUserKnown) || 0), 0),
    mainUserPartial: 0
  } : null;

  const finalUsage = ledger?.auditUsage ? {
    ...ledger.auditUsage,
    ...(Array.isArray(ledger.auditUsage.agents)
      ? { agents: [...new Set(ledger.auditUsage.agents.map(canonicalAgentName))] }
      : {})
  } : derivedUsage;
  if (finalUsage && Array.isArray(finalUsage.agents)) {
    finalUsage.agentCount = finalUsage.agents.length;
  }
  const hasTokenMetric = integer(finalUsage?.tokens) !== null;
  const hasUserMetric = integer(finalUsage?.userInputs) !== null || integer(finalUsage?.mainUserInputs) !== null;
  let usageStatus = ledger?.usageStatus
    || (finalUsage && hasTokenMetric && hasUserMetric && !finalUsage.tokenPartial && !finalUsage.userPartial
      ? 'measured'
      : (hasTokenMetric || hasUserMetric ? 'partial' : 'not_available'));
  if (usageStatus === 'measured' && !hasTokenMetric && !hasUserMetric) {
    usageStatus = 'not_available';
  }
  const usageReason = safe(ledger?.usageReason) || (usageStatus === 'measured'
    ? '来自本机历史索引与来源回执的聚合用量。各来源按可核对范围分别标注，未取得回执的字段保持未知。'
    : (usageStatus === 'partial'
      ? '来自当前本机发现回执。部分来源或字段未取得可读索引，保持未知或下限标注。'
      : '本轮没有可读取的会话 usage 索引。'));

  // T3 aggregate (preserve null when unmeasured!)
  const rawT3Input = ledger ? ledger.t3Rows : (Array.isArray(inventory.t3) ? inventory.t3 : null);
  const t3Measured = Array.isArray(rawT3Input);
  const t3Rows = t3Measured ? normalizeT3Rows(rawT3Input, rankedRows) : [];
  const t3Stats = ledger?.t3Stats && t3Measured ? ledger.t3Stats : null;
  const t3Stages = t3Measured
    ? (t3Stats?.t3Stages || t3Rows.reduce((acc, row) => {
      const key = row.stage || '本轮发现索引未覆盖';
      acc[key] = (acc[key] || 0) + 1;
      return acc;
    }, {}))
    : null;

  const derivedSourceCoverage = agentSourceRows.map(source => {
    const runtime = canonicalAgentName(source.name || source.runtime || source.id || 'Agent');
    const total = rankedRows.flatMap(project => project.sourceCounts || [])
      .filter(row => row.name === runtime).reduce((sum, row) => sum + (integer(row.total) || 0), 0);
    return {
      name: runtime,
      runtime: source.runtime || source.id || '',
      status: env.coveragePartial ? 'partial' : 'verified',
      total,
      reason: Array.isArray(source.evidence) && source.evidence.length ? source.evidence.join('、') : (safe(source.evidence) || '本机 Agent 来源扫描')
    };
  });
  if (env.coverage) {
    derivedSourceCoverage.push({
      name: '本地扫描',
      status: env.coveragePartial ? 'partial' : 'verified',
      total: integer(env.coverage.entriesVisited),
      reason: env.coveragePartial ? '本轮扫描存在限制或读取异常，部分统计保留为待核对。' : '本轮扫描已完成。'
    });
  }

  const codexStats = ledger?.codexStats || {};
  const taxonomy = [...new Set(rankedRows.flatMap(project => project.workTags || []))];
  const allBots = rows(preview.bots).length ? rows(preview.bots) : rows(input.bots);
  const hasGitMeasured = rankedRows.some(project => project.git !== null);
  const inheritedGitCount = rankedRows.filter(project => project.gitStatus === '属于父级 Git 仓库').length;

  const audit = {
    generatedAt: preview.generatedAt || inventory.generatedAt || new Date().toISOString(),
    count: rankedRows.length,
    scanRootCount: env.rootRows.length,
    discoveredRows: integer(inventory.discoveredRows ?? env.coverage?.directoriesVisited ?? preview.discoveredRows),
    projectSessionTotal: totalSessions,
    historyProjectTotal: integer(env.historySummary?.projectCount),
    historySessionTotal: integer(env.historySummary?.sessionCount),
    historySourceCount: integer(env.historySummary?.sourceCount),
    historyCoverage: safe(env.historySummary?.coverage),
    projectMain: derivedProjectMain,
    projectConfirmed: derivedProjectConfirmed,
    zeroPrimary: knownMainRows.length ? knownMainRows.filter(project => project.main === 0).length : null,
    tiers,
    sourceCoverage: Array.isArray(ledger?.sourceCoverage) ? ledger.sourceCoverage
      : (Array.isArray(inventory.sourceCoverage) ? inventory.sourceCoverage : derivedSourceCoverage),
    agentSourceCount: agents.length,
    projectProfileCount: rankedRows.filter(project => project.profile && typeof project.profile === 'object').length,
    sharedProfileCount: sharedRoles.length,
    projectProfileRecommendationCount: rankedRows.filter(project => project.initialProfile && typeof project.initialProfile === 'object').length,
    packageCount: env.packageRows ? env.packageRows.length : null,
    packageProfileCount: env.packageRows ? sumKnown(env.packageRows.map(item => integer(item.profileCount))) : null,
    vaultCount: env.vaultRows ? env.vaultRows.length : null,
    vaultBotCount: env.vaultRows ? sumKnown(env.vaultRows.map(item => integer(item.count))) : null,
    usage: finalUsage,
    usageStatus,
    usageReason,
    ...importTotals,
    gitCount: hasGitMeasured ? rankedRows.filter(project => project.git === true).length : null,
    inheritedGitCount: hasGitMeasured ? inheritedGitCount : null,
    multiAgentCount: rankedRows.filter(project => project.sourceCounts.filter(source => source.total !== null && source.total > 0).length > 1).length,
    boundProjectCount: rankedRows.filter(project => project.boundBots.length > 0).length,
    inCandidateSourceTotals: [...sourceTotals.values()].map(({ name, main, total, mainUnknown, totalUnknown }) => ({
      name, main: mainUnknown ? null : main, total: totalUnknown ? null : total
    })),
    projectMainCoverage: { known: knownMainRows.length, total: rankedRows.length },
    projectSessionsCoverage: { known: rankedRows.filter(project => project.sessionTotal !== null).length, total: rankedRows.length },
    codexIndexCount: integer(codexStats.codexIndexCount),
    codexDiscoveryCount: integer(codexStats.codexDiscoveryCount),
    codexRows: integer(codexStats.codexRows),
    codexDistinct: integer(codexStats.codexDistinct),
    indexedNonempty: integer(codexStats.indexedNonempty),
    indexFailures: integer(codexStats.indexFailures),
    remoteExcluded: integer(codexStats.remoteExcluded),
    t3Count: t3Measured ? (integer(t3Stats?.t3Count) ?? t3Rows.length) : null,
    t3Imported: t3Measured ? (integer(t3Stats?.t3Imported) ?? sumKnown(t3Rows.map(r => r.imported))) : null,
    t3Native: t3Measured ? (integer(t3Stats?.t3Native) ?? sumKnown(t3Rows.map(r => r.native))) : null,
    t3Zero: t3Measured ? (integer(t3Stats?.t3Zero) ?? t3Rows.filter(r => r.imported === 0 && r.native === 0).length) : null,
    t3MatchedId: t3Measured ? (integer(t3Stats?.t3MatchedId) ?? sumKnown(t3Rows.map(r => r.codexSameId))) : null,
    t3Main: t3Measured ? (integer(t3Stats?.t3Main) ?? sumKnown(t3Rows.map(r => r.main))) : null,
    t3Exec: t3Measured ? (integer(t3Stats?.t3Exec) ?? sumKnown(t3Rows.map(r => r.exec))) : null,
    t3Delegated: t3Measured ? (integer(t3Stats?.t3Delegated) ?? sumKnown(t3Rows.map(r => r.delegated))) : null,
    t3ScopeExcluded: t3Measured ? integer(t3Stats?.t3ScopeExcluded) : null,
    ...(t3Stages ? { t3Stages } : {}),
    ...(t3Measured ? { t3InCandidates: integer(t3Stats?.t3InCandidates) ?? sumKnown(t3Rows.filter(r => r.linkedRank).map(r => r.imported)) } : {})
  };

  return {
    schema: 'template-v1-report-data/1',
    scanId: meta.scanId || null,
    reportKind: meta.reportKind,
    hasDeviceIndex: meta.hasDeviceIndex,
    device: env.device,
    inventory: env.inventoryPayload,
    algorithmVersion: 'template-v1',
    originalReport: '',
    audit,
    rows: rankedRows,
    t3: t3Rows,
    taxonomy,
    agentLogos: reportAgentLogos(),
    agentLogoNotices: safe(reportAgentLogoNotices()),
    botLogos: reportBotLogos(allBots, starterProfiles, sharedRoles, rankedRows),
    marketReference: '',
    conventionMethod: {
      file: '由 Bot Studio 本地发现回执提供的元数据',
      score: '按五维工程规范性评分规则统计，缺少证据时保持未评分。'
    },
    rosterSnapshotCount: env.vaultRows
      ? sumKnown(env.vaultRows.map(item => integer(item.count)))
      : integer(inventory.rosterSnapshotCount ?? preview.rosterSnapshotCount),
    sharedRoles,
    ...((ledger?.agentAnalytics || input.agentAnalytics) && typeof (ledger?.agentAnalytics || input.agentAnalytics) === 'object' ? {
      agentAnalytics: ledger?.agentAnalytics || input.agentAnalytics
    } : {}),
    ...((ledger?.machineSummary || input.machineSummary) && typeof (ledger?.machineSummary || input.machineSummary) === 'object' ? {
      machineSummary: ledger?.machineSummary || input.machineSummary
    } : {}),
    ...(input.agentCapabilities && typeof input.agentCapabilities === 'object' ? {
      agentCapabilities: {
        summary: input.agentCapabilities.summary || null,
        agents: Array.isArray(input.agentCapabilities.agents) ? input.agentCapabilities.agents : [],
        catalog: Array.isArray(input.agentCapabilities.catalog) ? input.agentCapabilities.catalog : []
      }
    } : {})
  };
}

function assemble(data) {
  let page = fs.readFileSync(path.join(TEMPLATE_DIR, 'report-template.html'), 'utf8');
  ASSETS.forEach(function (asset) {
    const content = fs.readFileSync(path.join(TEMPLATE_DIR, asset[0]), 'utf8');
    if (page.split(asset[1]).length !== 2 || content.toLowerCase().indexOf(asset[2].toLowerCase()) >= 0) {
      throw new Error('模板资源契约失败：' + asset[0]);
    }
    page = page.replace(asset[1], content);
  });
  page = page.replace('__REPORT_DATA__', inlineJson(data));
  page = page.replace(
    '<title>工程推荐导入顺序 · Bot Studio</title>',
    '<title>' + escapeHtml(safe(data.device.name || '本机')) + ' · 工程推荐导入顺序 · Bot Studio</title>'
  );
  return page;
}

function writeTemplateReport(reportsDir, input = {}) {
  if (!path.isAbsolute(reportsDir)) throw new Error('报告目录必须是绝对路径');
  fs.mkdirSync(reportsDir, { recursive: true, mode: 0o700 });
  const scanId = resolveScanId(input);
  const safeId = String(input.deviceId || 'local-device').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 48) || 'local-device';
  const target = path.join(reportsDir, scanId ? '工程发现-' + scanId + '.html' : '工程发现-' + safeId + '.html');
  const temp = path.join(reportsDir, '.tmp-template-' + process.pid + '-' + crypto.randomUUID() + '.html');
  const data = buildReportData(input);
  fs.writeFileSync(temp, assemble(data), { mode: 0o600 });
  fs.renameSync(temp, target);
  return { path: target, data };
}

module.exports = { buildReportData, writeTemplateReport };
