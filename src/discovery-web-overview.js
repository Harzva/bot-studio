'use strict';

// Local loopback interactive HTML overview server + standalone HTML generator
// for Local Project Discovery priority ranking, batch confirmation, and Bot handoff.
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const MAX_BODY_BYTES = 2 * 1024 * 1024;

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeJsonForInlineScript(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function reportPreview(payload, { staticSnapshot = false } = {}) {
  const projects = Array.isArray(payload.projects) ? payload.projects : [];
  const projectRoots = new Map(projects.map(project => [project.id, new Set(
    (project.roots || []).filter(root => root.status !== 'changed').map(root => root.path)
  )]));
  const discoveredBots = Array.isArray(payload.discoveredBots) ? payload.discoveredBots.map(bot => ({
    id: bot.id, name: bot.name, avatar: bot.avatar, source: bot.source, sourceLabel: bot.sourceLabel,
    configAvailable: bot.configAvailable === true, projectIds: bot.projectIds,
    ...(Array.isArray(bot.matchedRoots) ? { matchedRoots: bot.matchedRoots
      .filter(root => projectRoots.get(root?.projectId)?.has(root.rootPath))
      .map(({ projectId, rootPath }) => ({ projectId, rootPath })) } : {}),
    reason: bot.reason, alreadyImportedBotId: bot.alreadyImportedBotId
  })) : [];
  return {
    ok: payload.ok !== false,
    scanId: payload.scanId || '',
    spaceId: payload.spaceId || 'personal',
    scopeRevision: payload.scopeRevision ?? 0,
    defaultBotId: payload.defaultBotId || '',
    bots: Array.isArray(payload.bots) ? payload.bots : [],
    discoveredBots,
    starterProfiles: Array.isArray(payload.starterProfiles) ? payload.starterProfiles : [],
    starterRoleGroups: Array.isArray(payload.starterRoleGroups) ? payload.starterRoleGroups : [],
    botBindings: Array.isArray(payload.botBindings) ? payload.botBindings : [],
    agentSources: Array.isArray(payload.agentSources) ? payload.agentSources : [],
    relations: Array.isArray(payload.relations) ? payload.relations : [],
    generatedAt: payload.generatedAt || null,
    vaultName: payload.vaultName || '',
    coverage: payload.coverage ? {
      complete: payload.coverage.complete,
      entriesVisited: payload.coverage.entriesVisited,
      directoriesVisited: payload.coverage.directoriesVisited,
      filesRead: payload.coverage.filesRead,
      limitsReached: payload.coverage.limitsReached,
      exceptionCount: payload.coverage.exceptionCount ?? payload.coverage.exceptions?.length,
    } : null,
    projects: projects.map(project => {
      const { summary = {}, metrics = {}, reportDetails } = project;
      const { readmeTitle, readmeExcerpt, packageDescription, ...reportSummary } = summary;
      const profile = project.recommendedBotProfile;
      const recommendation = project.recommendedBot;
      const discovered = project.recommendedDiscoveredBot;
      return {
        id: project.id,
        name: project.name,
        type: project.type,
        tags: project.tags,
        workTags: project.workTags,
        status: project.status,
        canonicalPath: project.canonicalPath,
        roots: project.roots,
        existingProjects: project.existingProjects,
        priority: project.priority,
        recommendedBot: staticSnapshot && recommendation ? { ...recommendation, evidence: undefined } : recommendation,
        ...(discovered ? { recommendedDiscoveredBot: { id: discovered.id, name: discovered.name,
          source: discovered.source, sourceLabel: discovered.sourceLabel, reason: discovered.reason, matchKind: discovered.matchKind } } : {}),
        recommendedBotProfile: staticSnapshot && profile ? { ...profile, evidence: undefined } : profile,
        recommendedStarterProfileId: project.recommendedStarterProfileId,
        starterRecommendations: project.starterRecommendations,
        reportDetails,
        summary: staticSnapshot ? reportSummary : summary,
        metrics: {
          ...metrics,
          recentSessions: (Array.isArray(metrics.recentSessions) ? metrics.recentSessions : []).slice(0, 5).map(session => {
            const { title, ...reportSession } = session;
            return staticSnapshot ? reportSession : session;
          })
        }
      };
    })
  };
}

const RENDERER_ASSETS = path.join(__dirname, '..', 'renderer', 'assets');
const AGENT_LOGO_DIR = path.join(RENDERER_ASSETS, 'agent-logos');
const { starterProfiles } = require('./discovery-starter-profiles');
const STARTER_AVATARS = Object.freeze(Object.fromEntries(starterProfiles.map(profile => [profile.id, profile.avatar])));

function embeddedImage(mime, content) {
  return `data:${mime};base64,${Buffer.from(content).toString('base64')}`;
}
let reportLogos;
function getReportLogos() {
  if (reportLogos) return reportLogos;
  reportLogos = {};
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(AGENT_LOGO_DIR, 'manifest.json'), 'utf8'));
    for (const { brandId, file } of manifest.sources || []) {
      if (!/^[a-z0-9-]+\.(svg|png)$/.test(file)) continue;
      const asset = fs.readFileSync(path.join(AGENT_LOGO_DIR, file));
      const mime = file.endsWith('.svg') ? 'image/svg+xml' : 'image/png';
      reportLogos[brandId] = embeddedImage(mime, asset);
    }
  } catch { /* Source labels stay available even when artwork is absent. */ }
  return reportLogos;
}

function reportBotLogos(bots) {
  const ids = new Set([...Object.values(STARTER_AVATARS), ...(Array.isArray(bots) ? bots.map(bot => bot.avatar) : [])]);
  const artwork = {};
  try {
    const family = require('../renderer/openbot-characters');
    const studio = require('../renderer/openbot-studio-avatars');
    const agentAvatars = require('../renderer/openbot-agent-avatars');
    artwork.default = embeddedImage('image/svg+xml', fs.readFileSync(path.join(RENDERER_ASSETS, 'openbot-mark.svg')));
    for (const id of ids) {
      if (!id) continue;
      const display = agentAvatars.artworkFor(id);
      const vector = studio.svg(display, { size: 24 })
        || (display.startsWith('pal-') && family.svg(display.slice(4), { size: 24 }));
      if (vector) {
        artwork[id] = embeddedImage('image/svg+xml', vector);
      } else if (agentAvatars.ids.includes(display)) {
        const file = path.join(RENDERER_ASSETS, 'agent-hud', `${display.slice(6)}-light.png`);
        if (fs.existsSync(file)) artwork[id] = embeddedImage('image/png', fs.readFileSync(file));
      }
    }
  } catch { /* An unavailable avatar uses the Studio mark or text identity. */ }
  return artwork;
}

function renderDiscoveryOverviewHtml({
  payload = {},
  apiBaseUrl = '',
  token = '',
  staticSnapshot = false
} = {}) {
  const preview = reportPreview(payload, { staticSnapshot });
  const bootstrap = {
    payload: preview,
    logos: getReportLogos(),
    botLogos: reportBotLogos([...preview.bots, ...preview.discoveredBots]),
    starterAvatars: STARTER_AVATARS,
    apiBaseUrl: staticSnapshot ? '' : String(apiBaseUrl || ''),
    token: staticSnapshot ? '' : String(token || ''),
    staticSnapshot: Boolean(staticSnapshot)
  };

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'">
<title>工程发现与重点排序总览 · Bot Studio</title>
<style>
  :root {
    --bg: #f5f6f8;
    --surface: #ffffff;
    --surface-2: #f0f2f5;
    --text: #17191e;
    --text-2: #59606d;
    --text-3: #838a96;
    --border: #dfe2e8;
    --accent: #0b66d6;
    --accent-soft: rgba(11, 102, 214, 0.1);
    --high: #0f7b4c;
    --high-soft: rgba(15, 123, 76, 0.11);
    --warn: #a66208;
    --warn-soft: rgba(166, 98, 8, 0.11);
    --danger: #c6453d;
    --danger-soft: rgba(198, 69, 61, 0.1);
  }
  @media (prefers-color-scheme: dark) {
    :root:not([data-theme="light"]) {
      --bg: #101216;
      --surface: #181b21;
      --surface-2: #21252e;
      --text: #eceff4;
      --text-2: #a0a8b5;
      --text-3: #767e8b;
      --border: #2c313b;
      --accent: #529dff;
      --primary-label: #101216;
      --accent-soft: rgba(82, 157, 255, 0.15);
      --high: #3cd08b;
      --high-soft: rgba(60, 208, 139, 0.15);
      --warn: #f0b04d;
      --warn-soft: rgba(240, 176, 77, 0.15);
      --danger: #ff7a70;
      --danger-soft: rgba(255, 122, 112, 0.15);
    }
  }
  :root[data-theme="dark"] {
    --bg: #101216;
    --surface: #181b21;
    --surface-2: #21252e;
    --text: #eceff4;
    --text-2: #a0a8b5;
    --text-3: #767e8b;
    --border: #2c313b;
    --accent: #529dff;
    --primary-label: #101216;
    --accent-soft: rgba(82, 157, 255, 0.15);
    --high: #3cd08b;
    --high-soft: rgba(60, 208, 139, 0.15);
    --warn: #f0b04d;
    --warn-soft: rgba(240, 176, 77, 0.15);
    --danger: #ff7a70;
    --danger-soft: rgba(255, 122, 112, 0.15);
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", sans-serif;
    line-height: 1.5;
  }
  .topbar {
    position: sticky;
    top: 0;
    z-index: 20;
    background: color-mix(in srgb, var(--surface) 92%, transparent);
    backdrop-filter: blur(12px);
    border-bottom: 1px solid var(--border);
    padding: 14px 20px;
  }
  .topbar-inner {
    max-width: 1120px;
    margin: 0 auto;
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
  }
  .brand-title { margin: 0; font-size: 18px; font-weight: 650; letter-spacing: -0.01em; }
  .brand-sub { font-size: 12px; color: var(--text-2); margin-top: 2px; }
  .top-actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  .conn-pill {
    font-size: 11.5px;
    font-weight: 600;
    padding: 3px 10px;
    border-radius: 999px;
    background: var(--high-soft);
    color: var(--high);
  }
  .conn-pill.offline { background: var(--surface-2); color: var(--text-2); }
  .container { max-width: 1120px; margin: 0 auto; padding: 18px 20px 64px; display: grid; gap: 14px; }
  .kpi-row {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
    gap: 10px;
  }
  .kpi {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 11px 14px;
  }
  .kpi-label { font-size: 11.5px; color: var(--text-2); }
  .kpi-value { font-size: 20px; font-weight: 650; margin-top: 3px; font-variant-numeric: tabular-nums; }
  .toolbar {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 12px 14px;
    display: grid;
    gap: 10px;
  }
  .toolbar-line { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; justify-content: space-between; }
  .toolbar-group { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  input[type="search"], select {
    min-height: 34px;
    padding: 6px 10px;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--text);
    font: inherit;
    font-size: 12.5px;
  }
  input[type="search"] { min-width: 248px; }
  .btn {
    min-height: 34px;
    padding: 6px 12px;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: var(--surface-2);
    color: var(--text);
    font: inherit;
    font-size: 12.5px;
    font-weight: 500;
    cursor: pointer;
    text-decoration: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
  }
  .btn.primary {
    background: var(--accent);
    border-color: var(--accent);
    color: var(--primary-label, #fff);
    font-weight: 600;
  }
  .btn.tab { background: transparent; min-height: 30px; padding: 4px 10px; font-size: 12px; }
  .btn.tab.active { background: var(--accent-soft); border-color: var(--accent); color: var(--accent); font-weight: 600; }
  .btn:disabled { opacity: 0.5; cursor: default; }
  .btn:hover:not(:disabled) { filter: brightness(0.96); }
  .status-banner {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 14px 16px;
    display: none;
  }
  .status-banner.visible { display: grid; gap: 8px; }
  .status-banner.is-error { border-color: var(--danger); background: var(--danger-soft); }
  .status-banner.is-success { border-color: var(--high); }
  .receipt-list { display: grid; gap: 8px; }
  .receipt-item {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    gap: 8px;
    align-items: center;
    padding: 9px 12px;
    border-radius: 8px;
    background: var(--surface-2);
    border: 1px solid var(--border);
  }
  .projects-list { display: grid; gap: 12px; }
  .project-card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 15px 17px;
    display: grid;
    gap: 10px;
  }
  .project-card.is-selected {
    border-color: color-mix(in srgb, var(--accent) 55%, var(--border));
    box-shadow: 0 0 0 1px color-mix(in srgb, var(--accent) 22%, transparent);
  }
  .card-head {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: flex-start;
    gap: 10px;
  }
  .card-title-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; }
  .rank-tag {
    font-size: 11.5px;
    font-weight: 700;
    color: var(--text-2);
    background: var(--surface-2);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 2px 7px;
    font-variant-numeric: tabular-nums;
  }
  .proj-name { font-size: 16px; font-weight: 650; }
  .pill {
    display: inline-flex;
    align-items: center;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 600;
    background: var(--surface-2);
    color: var(--text-2);
    border: 1px solid var(--border);
  }
  .pill.high { background: var(--high-soft); color: var(--high); border-color: transparent; }
  .pill.medium { background: var(--warn-soft); color: var(--warn); border-color: transparent; }
  .pill.accent { background: var(--accent-soft); color: var(--accent); border-color: transparent; }
  .path-mono {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 11.5px;
    color: var(--text-2);
    word-break: break-all;
  }
  .metrics-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
    gap: 8px;
  }
  .metric-box {
    padding: 7px 10px;
    border-radius: 8px;
    background: var(--surface-2);
    border: 1px solid var(--border);
  }
  .metric-label { font-size: 11px; color: var(--text-2); }
  .metric-val { font-size: 12.5px; font-weight: 600; margin-top: 2px; font-variant-numeric: tabular-nums; }
  .digest-text { font-size: 12.5px; color: var(--text-2); margin: 0; }
  .chips { display: flex; flex-wrap: wrap; gap: 5px; }
  .chip {
    font-size: 11px;
    padding: 2px 7px;
    border-radius: 5px;
    background: var(--surface-2);
    border: 1px solid var(--border);
    color: var(--text-2);
  }
  .sessions-mini { display: grid; gap: 4px; font-size: 11.5px; color: var(--text-2); }
  .card-footer {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 10px;
    padding-top: 8px;
    border-top: 1px solid var(--border);
  }
  .roots-inline { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; font-size: 12px; }
  .root-opt { display: inline-flex; align-items: center; gap: 5px; cursor: pointer; }
  .bot-assign { display: flex; flex-wrap: wrap; align-items: center; gap: 7px; font-size: 12px; color: var(--text-2); min-width: 0; }
  .bot-assign select { max-width: 100%; }
  .proj-name, .chip, .root-opt, .receipt-item { overflow-wrap: anywhere; min-width: 0; }
  .discovery-note, .import-plan { margin: 0; font-size: 12.5px; color: var(--text-2); }
  .import-plan { flex: 1 1 250px; }
  .card-detail { border-top: 1px solid var(--border); padding-top: 8px; min-width: 0; }
  .card-detail summary { cursor: pointer; font-size: 13px; padding: 2px 0; }
  .card-detail[open] summary { margin-bottom: 8px; }
  .detail-content { display: grid; gap: 10px; }
  .detail-lines { display: grid; gap: 3px; font-size: 12px; color: var(--text-2); margin: 0; }
  .source-list, .binding-list { display: flex; flex-wrap: wrap; gap: 6px; }
  .identity { display: inline-flex; align-items: center; gap: 5px; min-width: 0; overflow-wrap: anywhere; }
  .identity img, .bot-mark { width: 17px; height: 17px; flex: 0 0 17px; }
  .bot-mark { display: grid; place-items: center; border-radius: 4px; background: var(--accent-soft); color: var(--accent); font-size: 10px; }
  .profile { margin: 0; padding: 10px 12px; background: var(--surface-2); border-radius: 8px; }
  .profile dl { margin: 6px 0 0; display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 5px 12px; font-size: 12px; color: var(--text-2); }
  .profile dd { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
  .sessions-mini > div { display: flex; gap: 5px 12px; align-items: center; flex-wrap: wrap; }
  .graph { padding: 12px 14px; border: 1px solid var(--border); border-radius: 12px; background: var(--surface); }
  .graph > summary { font-size: 14px; cursor: pointer; }
  .graph-control { display: flex; flex-wrap: wrap; gap: 8px; margin-block: 10px; }
  .graph-control select { max-width: 100%; }
  .graph-layout { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); align-items: stretch; gap: 16px; }
  .graph-lane { position: relative; display: grid; align-content: center; gap: 6px; min-width: 0; padding: 8px; border-inline-start: 1px solid var(--border); }
  .graph-lane:first-child { border-inline-start: 0; }
  .graph-lane + .graph-lane::before { content: ''; position: absolute; width: 15px; inset-inline-start: -16px; top: 50%; border-top: 1px solid var(--border); }
  .graph-label { color: var(--text-2); font-size: 11px; }
  .graph-node { padding: 6px 8px; color: var(--text); background: var(--surface-2); border-radius: 6px; overflow-wrap: anywhere; font-size: 12px; }
  .graph-node button { width: 100%; text-align: start; justify-content: start; }
  .view-panel { display: grid; gap: 14px; }
  .view-panel[hidden] { display: none; }
  .bot-directory { display: grid; gap: 8px; }
  .bot-directory > details { padding: 12px 14px; border: 1px solid var(--border); border-radius: 12px; background: var(--surface); }
  .bot-directory summary { cursor: pointer; font-size: 14px; overflow-wrap: anywhere; }
  .bot-directory summary .identity { margin-inline-start: 4px; }
  .bot-roster-section { margin-block: 10px 2px; }
  .bot-roster-section h3 { margin: 0 0 4px; font-size: 12px; font-weight: 600; }
  .bot-roster-section ul { list-style-type: none; margin: 0; padding: 0; }
  .bot-roster-section li { padding: 4px 0; display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; font-size: 12px; overflow-wrap: anywhere; }
  .bot-roster-section .btn { padding-block: 3px; min-height: 26px; }
  .bot-roster-section label { display: inline-flex; align-items: center; gap: 4px; }
  .bot-roster-section input[type="checkbox"] { margin: 0 3px 0 0; }

  :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  @media (max-width: 680px) {
    .topbar { position: static; }
    .container { padding-inline: 12px; }
    input[type="search"] { min-width: 0; width: 100%; }
    .project-card { padding: 12px; min-width: 0; }
    .metrics-grid { grid-template-columns: repeat(auto-fit, minmax(125px, 1fr)); }
    .graph-layout { gap: 8px; }
    .graph-lane { padding: 4px; }
    .graph-lane + .graph-lane::before { width: 7px; inset-inline-start: -8px; }
  }
</style>
</head>
<body>
  <header class="topbar">
    <div class="topbar-inner">
      <div>
        <h1 class="brand-title">工程发现与重点排序总览</h1>
        <div class="brand-sub" id="topbar-sub">按会话投入与活跃度查看本机工程</div>
      </div>
      <div class="top-actions">
        <span class="conn-pill${bootstrap.staticSnapshot ? ' offline' : ''}" id="conn-pill">${bootstrap.staticSnapshot ? '离线快照（只读）' : '已连接 Bot Studio'}</span>
        ${bootstrap.staticSnapshot ? '' : '<button type="button" class="btn" id="btn-refresh">刷新数据</button>'}
        <button type="button" class="btn" id="btn-theme">切换浅/深色</button>
      </div>
    </div>
  </header>

  <main class="container">
    <section class="kpi-row" id="kpi-row" aria-label="扫描概览"></section>
    <p class="discovery-note" id="discovery-note"></p>

    <nav class="toolbar-group" aria-label="总览视图">
      <button type="button" class="btn tab active" id="btn-view-projects" aria-controls="view-projects" aria-pressed="true">按工程查看</button>
      <button type="button" class="btn tab" id="btn-view-bots" aria-controls="view-bots" aria-pressed="false">按 BOT 查看</button>
    </nav>
    <section class="toolbar" aria-label="导入计划">
      <div class="toolbar-line">
        <p class="import-plan" id="import-plan" role="status"></p>
        <button type="button" class="btn primary" id="btn-confirm-import" disabled>确认导入</button>
      </div>
    </section>
    <section class="status-banner" id="status-banner" role="status" aria-live="polite"></section>
    <div class="view-panel" id="view-projects">
    <section class="toolbar">
      <div class="toolbar-line">
        <div class="toolbar-group">
          <input type="search" id="search-input" placeholder="搜索工程名、路径、Agent 或技术栈…" aria-label="搜索工程">
          <select id="sort-select" aria-label="排序方式">
            <option value="priority">综合重点优先（默认）</option>
            <option value="recent">最近活跃优先</option>
            <option value="sessions">会话数优先</option>
            <option value="tokens">Token 消耗优先</option>
            <option value="interventions">人干预次数优先</option>
            <option value="agents">Agent 数量优先</option>
          </select>
          <div class="toolbar-group" role="group" aria-label="工程筛选">
            <button type="button" class="btn tab active" data-filter="all">全部</button>
            <button type="button" class="btn tab" data-filter="new">未导入</button>
            <button type="button" class="btn tab" data-filter="unbound">当前 Bot 未绑定</button>
            <button type="button" class="btn tab" data-filter="high">核心重点</button>
            <button type="button" class="btn tab" data-filter="existing">已导入</button>
          </div>
        </div>
        <div class="toolbar-group">
          <button type="button" class="btn" id="btn-select-new">选筛选结果中的未导入</button>
          <button type="button" class="btn" id="btn-select-unbound">选当前 Bot 未绑定</button>
          <button type="button" class="btn" id="btn-select-top5">选当前前 5 项</button>
          <button type="button" class="btn" id="btn-clear">清空</button>
        </div>
      </div>
      <div class="toolbar-line">
        <div class="toolbar-group">
          <label for="batch-bot-select" style="font-size:12.5px;color:var(--text-2)">批量交接对象：</label>
          <select id="batch-bot-select"></select>
          <button type="button" class="btn" id="btn-apply-batch-bot">应用到已勾选</button>
        </div>
      </div>
    </section>

    <details class="graph" id="project-graph">
      <summary>工程关系图</summary>
      <div class="graph-control">
        <select id="graph-project-select" aria-label="查看工程关系"></select>
        <button type="button" class="btn" id="btn-view-graph-project">查看工程</button>
      </div>
      <div class="graph-layout" id="graph-layout" aria-label="工程来源与 BOT 关系"></div>
    </details>
    <section class="projects-list" id="projects-list"></section>
    </div>

    <div class="view-panel" id="view-bots" hidden>
      <div class="toolbar">
        <div class="toolbar-line">
          <p class="discovery-note" id="bot-directory-summary"></p>
          <select id="bot-filter" aria-label="筛选 BOT 关系">
            <option value="all">全部 BOT</option>
            <option value="confirmed">已有 BOT</option>
            <option value="recommended">有推荐工程</option>
            <option value="planned">本次导入计划</option>
          </select>
        </div>
      </div>
      <section class="bot-directory" id="bot-directory" aria-label="BOT 工程关系"></section>
    </div>
  </main>

  <script>
    (function () {
      var BOOT = ${safeJsonForInlineScript(bootstrap)};
      var payload = BOOT.payload || { projects: [], bots: [] };
      var apiBaseUrl = BOOT.apiBaseUrl || '';
      var token = BOOT.token || '';
      var staticSnapshot = !!BOOT.staticSnapshot;

      var sortBy = 'priority';
      var filterBy = 'all';
      var queryText = '';
      var importing = false;
      var importAttempts = new Map();
      var detailOpen = new Map();
      var graphProjectId = '';
      var activeView = 'projects';
      var botDirectoryOpen = new Map();

      // projectId -> { checked: boolean, rootPaths: Set<string>, botChoice: string }
      var draftMap = new Map();

      function createEl(tag, cls, text) {
        var node = document.createElement(tag);
        if (cls) node.className = cls;
        if (text !== undefined && text !== null) node.textContent = String(text);
        return node;
      }

      function fmtDate(ts) {
        if (!ts) return '未知';
        var d = new Date(ts);
        if (!isFinite(d.valueOf())) return '未知';
        var pad = function (n) { return String(n).padStart(2, '0'); };
        return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
      }

      function knownCount(value) {
        return typeof value === 'number' && Number.isFinite(value) && value >= 0;
      }

      function fmtTokens(m) {
        if (!m || !knownCount(m.tokenTotal) || !m.tokenStatus || m.tokenStatus === 'unavailable') return '暂无统计';
        var total = m.tokenTotal;
        var str = total >= 1e9 ? (total / 1e9).toFixed(2) + 'B'
          : total >= 1e6 ? (total / 1e6).toFixed(1) + 'M'
          : total >= 1e3 ? (total / 1e3).toFixed(1) + 'K'
          : String(total);
        return m.tokenStatus === 'partial' ? str + '（部分覆盖）' : str;
      }

      function fmtInterventions(m) {
        if (!m || !knownCount(m.humanInterventions) || !m.humanInterventionsSource || m.humanInterventionsSource === 'unavailable') return '暂无统计';
        var count = m.humanInterventions + ' 次';
        if (m.humanInterventionsSource === 'session-floor') return '至少 ' + count + '（会话估算）';
        if (m.humanInterventionsSource === 'mixed') return '至少 ' + count + '（含会话估算）';
        return count;
      }

      function starterProfile(id) {
        return (payload.starterProfiles || []).find(function (row) { return row && row.id === id; });
      }

      function starterBot(id) {
        var group = (payload.starterRoleGroups || []).find(function (entry) { return entry.profileId === id; });
        return (payload.bots || []).find(function (bot) {
          return bot.available !== false && (bot.starterProfileId === id || (group && group.existingBotRef && bot.ref && bot.ref.id === group.existingBotRef.id));
        });
      }

      function botSourceLabel(bot) {
        if (!bot) return '';
        return bot.sourceLabel || ({ grokbot: '来自 GrokBot', market: '来自 BOT 市场', generated: '工程发现生成' })[bot.source] || '';
      }

      function discoveredBot(id) {
        return (payload.discoveredBots || []).find(function (bot) { return bot.id === id; });
      }

      function installedDiscoveredBot(bot) {
        return bot.alreadyImportedBotId && (payload.bots || []).find(function (saved) {
          return saved.botId === bot.alreadyImportedBotId && saved.available !== false && saved.ref?.id;
        });
      }

      function discoveredChoice(project, bot, rootPaths) {
        if (!bot) return '';
        var installed = installedDiscoveredBot(bot);
        if (installed) return installed.ref.id;
        if (!bot.configAvailable || bot.alreadyImportedBotId ||
            bot.projectIds?.length && !bot.projectIds.includes(project.id)) return '';
        if (bot.matchedRoots?.length && !bot.matchedRoots.some(function (match) {
          return match.projectId === project.id && rootPaths.has(match.rootPath);
        })) return '';
        return ':discovered:' + bot.id;
      }

      function targetBindings(project, existingProjectId) {
        var target = (project.existingProjects || []).find(function (row) { return row.id === existingProjectId; });
        return target && Array.isArray(target.bots) ? target.bots : [];
      }

      function resolveDefaultBotRefId() {
        var bots = payload.bots || [];
        var defId = String(payload.defaultBotId || '');
        if (!defId) return '';
        var found = bots.find(function (b) {
          return b && b.available !== false && ((b.ref && b.ref.id === defId) || b.botId === defId || b.id === defId);
        });
        return found && found.ref && found.ref.id ? String(found.ref.id) : '';
      }

      function isBoundToDefaultBot(proj) {
        var defRefId = resolveDefaultBotRefId();
        if (!defRefId || !proj || !Array.isArray(proj.existingProjects)) return false;
        return proj.existingProjects.some(function (dest) {
          return dest && Array.isArray(dest.bots) && dest.bots.some(function (b) {
            return b && b.ref && String(b.ref.id || '') === defRefId;
          });
        });
      }

      function resolveDefaultBotChoice(project, existingProjectId, rootPaths) {
        var visible = new Set((payload.bots || []).filter(function (b) { return b.available !== false; }).map(function (b) { return b.ref && b.ref.id; }).filter(Boolean));
        var recommended = project.recommendedBot;
        var bound = targetBindings(project, existingProjectId).filter(function (b) { return b.ref && visible.has(b.ref.id); });
        if (bound.length) {
          var picked = bound.find(function (b) {
            return recommended && recommended.matchKind === 'binding' && recommended.botRef && b.ref.id === recommended.botRef.id;
          }) || bound.find(function (b) { return b.role === 'owner'; }) || bound[0];
          return picked.ref.id;
        }
        if (recommended?.matchKind === 'path' && visible.has(recommended.botRef?.id)) return recommended.botRef.id;
        var discovered = project.recommendedDiscoveredBot;
        if (discovered?.matchKind === 'path') {
          var reusable = discoveredChoice(project, discoveredBot(discovered.id), rootPaths);
          if (reusable) return reusable;
        }
        var starter = starterProfile(project.recommendedStarterProfileId);
        return starter ? ':starter:' + starter.id : ':project-only';
      }

      function useDefaultBotChoice(project, draft) {
        draft.botChoice = resolveDefaultBotChoice(project, draft.existingProjectId, draft.rootPaths);
        draft.botChoiceExplicit = false;
      }

      function resolveDefaultExistingProjectId(proj, rootSet) {
        var existingList = Array.isArray(proj && proj.existingProjects) ? proj.existingProjects : [];
        if (!existingList.length) return '';
        var selectedRoots = (proj.roots || []).filter(function (r) { return r && rootSet && rootSet.has(r.path); });
        var exactProjIds = [];
        selectedRoots.forEach(function (r) {
          (r.existingProjects || []).forEach(function (ep) {
            if (ep && ep.id && exactProjIds.indexOf(ep.id) < 0) exactProjIds.push(ep.id);
          });
        });
        if (exactProjIds.length >= 1) return exactProjIds[0];
        return existingList[0] && existingList[0].id ? String(existingList[0].id) : '';
      }

      function initDrafts(resetChecked, importedProjectIds) {
        var projects = payload.projects || [];
        var activeIds = new Set(projects.map(function (p) { return p && p.id; }).filter(Boolean));
        Array.from(draftMap.keys()).forEach(function (key) {
          if (!activeIds.has(key)) draftMap.delete(key);
        });
        var importedSet = new Set(Array.isArray(importedProjectIds) ? importedProjectIds : []);
        var validBotRefs = new Set((payload.bots || []).filter(function (b) { return b?.available !== false; })
          .map(function (b) { return b?.ref?.id || ''; }).filter(Boolean));
        projects.forEach(function (proj) {
          var existing = draftMap.get(proj.id);
          var readyRoots = (proj.roots || []).filter(function (r) { return r && r.status !== 'changed'; });
          var readyPathSet = new Set(readyRoots.map(function (r) { return r.path; }));
          var unimportedReady = readyRoots.filter(function (r) { return !(r.existingProjects && r.existingProjects.length); });
          var defaultRootSet = new Set((unimportedReady.length ? unimportedReady : readyRoots).map(function (r) { return r.path; }));
          if (existing && !resetChecked) {
            var prunedRoots = new Set();
            existing.rootPaths.forEach(function (p) {
              if (readyPathSet.has(p)) prunedRoots.add(p);
            });
            if (!prunedRoots.size && defaultRootSet.size) {
              defaultRootSet.forEach(function (p) { prunedRoots.add(p); });
            }
            existing.rootPaths = prunedRoots;
            if (!prunedRoots.size) existing.checked = false;
            var epList = Array.isArray(proj.existingProjects) ? proj.existingProjects : [];
            if (!epList.length) {
              existing.existingProjectId = '';
            } else if (existing.existingProjectId !== ':new-project' && !epList.some(function (ep) { return ep && ep.id === existing.existingProjectId; })) {
              existing.existingProjectId = resolveDefaultExistingProjectId(proj, prunedRoots);
            }
            var choice = existing.botChoice;
            var updatedChoice = '';
            if (choice.indexOf(':discovered:') === 0) {
              updatedChoice = discoveredChoice(proj, discoveredBot(choice.slice(12)), prunedRoots);
              if (updatedChoice) existing.botChoice = choice = updatedChoice;
            }
            var validChoice = choice === ':create-bot' || choice === ':project-only' || validBotRefs.has(choice)
              || choice.indexOf(':discovered:') === 0 && !!updatedChoice
              || choice.indexOf(':starter:') === 0 && starterProfile(choice.slice(9));
            if (importedSet.has(proj.id)) {
              existing.checked = false;
              existing.existingProjectId = resolveDefaultExistingProjectId(proj, prunedRoots);
              useDefaultBotChoice(proj, existing);
            } else if (!existing.botChoiceExplicit || !validChoice) {
              useDefaultBotChoice(proj, existing);
            }
            return;
          }
          var draft = {
            checked: false,
            rootPaths: defaultRootSet,
            existingProjectId: resolveDefaultExistingProjectId(proj, defaultRootSet)
          };
          useDefaultBotChoice(proj, draft);
          draftMap.set(proj.id, draft);
        });
      }

      function sortProjects(list) {
        var out = list.slice();
        var num = function (p, k) { return Number(p && p.metrics && p.metrics[k]) || 0; };
        var prio = function (p) { return Number(p && p.priority && p.priority.score) || 0; };
        out.sort(function (a, b) {
          if (sortBy === 'recent') return (num(b, 'lastActiveAt') - num(a, 'lastActiveAt')) || (prio(b) - prio(a));
          if (sortBy === 'sessions') return (num(b, 'sessionCount') - num(a, 'sessionCount')) || (num(b, 'lastActiveAt') - num(a, 'lastActiveAt'));
          if (sortBy === 'tokens') return (num(b, 'tokenTotal') - num(a, 'tokenTotal')) || (num(b, 'lastActiveAt') - num(a, 'lastActiveAt'));
          if (sortBy === 'interventions') return (num(b, 'humanInterventions') - num(a, 'humanInterventions')) || (num(b, 'lastActiveAt') - num(a, 'lastActiveAt'));
          if (sortBy === 'agents') return (num(b, 'agentCount') - num(a, 'agentCount')) || (num(b, 'sessionCount') - num(a, 'sessionCount'));
          return (prio(b) - prio(a)) || (num(b, 'lastActiveAt') - num(a, 'lastActiveAt')) || String(a.name || '').localeCompare(String(b.name || ''));
        });
        return out;
      }

      function filterProjects(list) {
        var q = queryText.trim().toLowerCase();
        return list.filter(function (proj) {
          if (filterBy === 'new' && proj.status === 'existing') return false;
          if (filterBy === 'unbound' && isBoundToDefaultBot(proj)) return false;
          if (filterBy === 'existing' && proj.status !== 'existing') return false;
          if (filterBy === 'high' && ((proj.priority && proj.priority.score) || 0) < 65) return false;
          if (!q) return true;
          var hay = [
            proj.name,
            (proj.roots || []).map(function (r) { return r.path; }).join(' '),
            (proj.metrics && proj.metrics.activeAgents || []).map(function (a) { return a.label + ' ' + a.runtime; }).join(' '),
            proj.recommendedDiscoveredBot?.name,
            botSourceLabel(proj.recommendedDiscoveredBot),
            (proj.summary && proj.summary.manifests || []).join(' '),
            projectTags(proj).join(' '),
            proj.summary && proj.summary.gitBranch || ''
          ].join(' ').toLowerCase();
          return hay.indexOf(q) >= 0;
        });
      }

      function populateBatchBotSelect() {
        var sel = document.getElementById('batch-bot-select');
        if (!sel) return;
        var prev = sel.value;
        sel.replaceChildren();
        sel.appendChild(createEl('option', '', '恢复每项默认推荐')).value = ':recommended';
        (payload.starterProfiles || []).forEach(function (profile) {
          var opt = createEl('option', '', profile.name + '（本机共享角色）');
          opt.value = ':starter:' + profile.id;
          sel.appendChild(opt);
        });
        (payload.bots || []).forEach(function (bot) {
          if (bot.available === false || !bot.ref?.id) return;
          var opt = createEl('option', '', '绑定至：' + bot.name);
          opt.value = bot.ref && bot.ref.id || '';
          sel.appendChild(opt);
        });
        sel.appendChild(createEl('option', '', '仅导入工程，稍后关联')).value = ':project-only';
        if (prev) sel.value = prev;
      }

      function starterRecommendations(project) {
        if (Array.isArray(project.starterRecommendations)) return project.starterRecommendations;
        return project.recommendedStarterProfileId ? [{ profileId: project.recommendedStarterProfileId }] : [];
      }

      function projectTags(project) {
        var detail = project.reportDetails || {};
        var tags = [project.workTags, project.tags, detail.tags].filter(Array.isArray).flat().filter(Boolean);
        var labels = {
          engineering: ['工程开发'],
          research: ['论文调研', '科研'],
          content: ['内容运营'],
          quality: ['测试验收'],
          release: ['部署运维']
        };
        if (project.type === 'software') tags.push('工程开发');
        if (project.type === 'content-candidate') tags.push('内容运营');
        starterRecommendations(project).forEach(function (recommendation) {
          (labels[recommendation.profileId] || []).forEach(function (label) { tags.push(label); });
        });
        return Array.from(new Set(tags.length ? tags : ['类型待确认']));
      }

      function identity(runtime, label, isBot) {
        var item = createEl('span', 'identity');
        var assets = isBot ? BOOT.botLogos : BOOT.logos;
        var logo = Object.hasOwn(assets, runtime) ? assets[runtime] : isBot ? assets.default : '';
        if (logo) {
          var img = createEl('img');
          img.src = logo;
          img.alt = '';
          item.appendChild(img);
        } else if (isBot) {
          var mark = createEl('span', 'bot-mark', (Array.from(label || 'B')[0] || 'B').toUpperCase());
          mark.setAttribute('aria-hidden', 'true');
          item.appendChild(mark);
        }
        item.appendChild(createEl('span', '', label));
        return item;
      }

      function displayBot(bot, label) {
        var saved = bot.ref && (payload.bots || []).find(function (candidate) { return candidate.ref && candidate.ref.id === bot.ref.id; });
        return identity(bot.avatar || (saved && saved.avatar) || BOOT.starterAvatars[bot.id] || '', label || bot.name || 'BOT', true);
      }

      function displaySource(agent, className) {
        var count = agent.sessions ?? agent.sessionCount;
        var label = agent.label || agent.runtimeLabel || ({ codex: 'Codex', claude: 'Claude Code', agy: 'Antigravity', gemini: 'Gemini', opencode: 'OpenCode', pi: 'Pi' })[agent.runtime] || agent.runtime || '未知来源';
        var account = agent.accountLabel || agent.accountName || agent.sourceLabel;
        var sourceName = account && account.indexOf(label + ' · ') === 0 ? account
          : label + (account && account !== label ? ' · ' + account : '');
        var row = identity(agent.runtime, sourceName + (knownCount(count) ? ' · ' + count + ' 个会话' : ''), false);
        if (className) row.classList.add(className);
        return row;
      }

      function addProfile(parent, profile, title, fallbackReason) {
        if (!profile) return;
        var box = createEl('div', 'profile');
        var heading = createEl('strong', '');
        heading.appendChild(displayBot(profile));
        heading.appendChild(document.createTextNode(' · ' + title));
        box.appendChild(heading);
        var fields = createEl('dl');
        [
          ['推荐依据', profile.reason || fallbackReason],
          ['用途', profile.description],
          ['角色提示词', profile.persona],
          ['推荐技能', Array.isArray(profile.skills) && profile.skills.length ? profile.skills.join('、') + '（可在 Studio 添加）' : '暂无技能建议'],
          ['推荐参考', Array.isArray(profile.evidence) ? profile.evidence.join('、') : '']
        ].forEach(function (row) {
          if (!row[1]) return;
          fields.appendChild(createEl('dt', '', row[0]));
          fields.appendChild(createEl('dd', '', row[1]));
        });
        box.appendChild(fields);
        parent.appendChild(box);
      }

      function createProjectDetails(proj) {
        var detail = createEl('details', 'card-detail');
        detail.open = !!detailOpen.get(proj.id);
        detail.addEventListener('toggle', function () { detailOpen.set(proj.id, detail.open); });
        detail.appendChild(createEl('summary', '', '工程证据、会话与 BOT Profile'));
        var content = createEl('div', 'detail-content');
        var lines = createEl('div', 'detail-lines');
        var summary = proj.summary || {};
        var report = proj.reportDetails || {};
        var branch = summary.gitBranch || (report.git && report.git.branch);
        var gitStatus = report.git === true || (report.git && report.git.present === true) || branch ? '已发现' : report.git === false ? '未观察到' : '暂无证据';
        [
          ['Git', gitStatus + (branch ? ' · ' + branch : '')],
          ['工程结构', (summary.manifests || report.manifests || []).concat(summary.ruleFiles || []).join('、') || '暂无入口或规则文件记录'],
          ['顶层目录与文件（样本）', (summary.topEntries || []).slice(0, 12).join('、')],
          ['根目录可见文件', knownCount(summary.rootVisibleFileCount) ? summary.rootVisibleFileCount + ' 个' : ''],
          ['文件数', knownCount(report.fileCount) ? String(report.fileCount) + (report.fileCountComplete === false ? '（已观察）' : '') : '暂无全量统计'],
          ['文件证据', knownCount(report.fileEvidenceCount) ? report.fileEvidenceCount + ' 条' : ''],
          ['发现证据', knownCount(report.evidenceCount) ? report.evidenceCount + ' 条' : ''],
          ['规范性', report.quality && knownCount(report.quality.score) ? report.quality.score + ' / 100（按目录证据）' : '暂无评分']
        ].forEach(function (row) {
          if (row[1]) lines.appendChild(createEl('span', '', row[0] + ' · ' + row[1]));
        });
        var signals = report.quality && report.quality.signals;
        var labels = { git: 'Git', manifest: '工程入口', readme: 'README', projectRules: '工程规则', structure: '目录结构' };
        if (Array.isArray(signals) && signals.length) {
          lines.appendChild(createEl('span', '', '评分依据 · ' + signals.map(function (signal) {
            return (labels[signal.id] || signal.id) + ' ' + (signal.present ? '+' + signal.weight : '未观察到');
          }).join('、')));
        }
        content.appendChild(lines);

        var m = proj.metrics || {};
        var sources = Array.isArray(report.sourceRecords) ? report.sourceRecords : [];
        if (sources.length) {
          var sourceList = createEl('div', 'source-list');
          sources.forEach(function (source) { sourceList.appendChild(displaySource(source, 'chip')); });
          if (sources.some(function (source) { return source.runtime === 'codex' && !source.accountLabel; })) {
            sourceList.appendChild(createEl('span', 'digest-text', '部分 Codex 历史无法归属账号'));
          }
          content.appendChild(sourceList);
        }

        if (!sources.length && (m.activeAgents || []).some(function (agent) { return agent.runtime === 'codex'; })) {
          content.appendChild(createEl('p', 'digest-text', 'Codex 账号归属暂无记录。'));
        }

        var samples = Array.isArray(m.recentSessions) ? m.recentSessions : [];
        var sampleBox = createEl('div', 'sessions-mini');
        sampleBox.appendChild(createEl('strong', '', '最近会话样本'));
        if (!samples.length) sampleBox.appendChild(createEl('span', '', '暂无详情'));
        samples.forEach(function (session) {
          var row = createEl('div', '');
          row.appendChild(identity(session.runtime, session.runtimeLabel || session.runtime || '未知来源', false));
          row.appendChild(createEl('span', '', fmtDate(session.updatedAtMs || session.updatedAt)));
          if (session.model) row.appendChild(createEl('span', '', session.model));
          if (session.accountLabel) row.appendChild(createEl('span', '', session.accountLabel));
          var usage = session.tokens == null ? session : { tokenTotal: session.tokens, tokenStatus: session.tokenStatus };
          var turns = knownCount(session.userTurns)
            ? session.userTurns + ' 次' + (session.userTurnsStatus === 'partial' ? '（部分覆盖）' : '')
            : fmtInterventions(session);
          row.appendChild(createEl('span', '', 'Token · ' + fmtTokens(usage)));
          row.appendChild(createEl('span', '', '用户输入 · ' + turns));
          sampleBox.appendChild(row);
        });
        content.appendChild(sampleBox);

        starterRecommendations(proj).forEach(function (recommendation) {
          var profile = starterProfile(recommendation.profileId);
          var reason = (recommendation.evidence || []).join('、') || '按工程类型推荐 · ' + projectTags(proj).join('、');
          addProfile(content, profile, '本机共享角色', reason);
        });
        addProfile(content, proj.recommendedBotProfile, '可选专属角色 · 工程发现生成', '采用本工程的建议配置');
        if (proj.recommendedDiscoveredBot) {
          var reusable = discoveredBot(proj.recommendedDiscoveredBot.id);
          if (reusable) {
            var hint = createEl('p', 'digest-text');
            hint.appendChild(displayBot(reusable));
            hint.appendChild(document.createTextNode(' · ' + botSourceLabel(reusable) + (reusable.reason ? ' · ' + reusable.reason : '')));
            content.appendChild(hint);
          }
        }
        if (proj.recommendedBot && proj.recommendedBot.matchKind !== 'binding') {
          content.appendChild(createEl('p', 'digest-text', '可考虑复用 · ' + (proj.recommendedBot.botName || '已有 BOT') + (proj.recommendedBot.reason ? ' · ' + proj.recommendedBot.reason : '')));
        }

        detail.appendChild(content);
        return detail;
      }

      function renderKpis() {
        var row = document.getElementById('kpi-row');
        if (!row) return;
        row.replaceChildren();
        var projects = payload.projects || [];
        var readyCount = projects.filter(function (p) {
          return (p.roots || []).some(function (r) { return r.status !== 'changed'; });
        }).length;
        var highCount = projects.filter(function (p) { return (p.priority && p.priority.score || 0) >= 65; }).length;
        var measuredSessions = projects.filter(function (p) { return p.metrics && knownCount(p.metrics.sessionCount); });
        var totalSessions = measuredSessions.reduce(function (s, p) { return s + p.metrics.sessionCount; }, 0);
        var tokenProjects = projects.filter(function (p) { return p.metrics && knownCount(p.metrics.tokenTotal) && ['measured', 'partial'].includes(p.metrics.tokenStatus); });
        var totalTokens = tokenProjects.reduce(function (s, p) { return s + p.metrics.tokenTotal; }, 0);
        var partialTokens = tokenProjects.length < measuredSessions.filter(function (p) { return p.metrics.sessionCount > 0; }).length
          || tokenProjects.some(function (p) { return p.metrics.tokenStatus === 'partial'; });
        var agentSet = new Set();
        projects.forEach(function (p) {
          (p.metrics && p.metrics.activeAgents || []).forEach(function (a) { agentSet.add(a.runtime || a.label); });
        });
        [
          ['已发现工程', String(projects.length)],
          ['目录可用，可导入', String(readyCount)],
          ['核心重点（≥65 分）', String(highCount)],
          ['有会话记录的智能体', String(agentSet.size)],
          ['扫描覆盖的会话', measuredSessions.length ? String(totalSessions) : '暂无记录'],
          ['已记录 Token', tokenProjects.length ? fmtTokens({ tokenTotal: totalTokens, tokenStatus: partialTokens ? 'partial' : 'measured' }) : '暂无统计']
        ].forEach(function (pair) {
          var card = createEl('div', 'kpi');
          card.appendChild(createEl('div', 'kpi-label', pair[0]));
          card.appendChild(createEl('div', 'kpi-value', pair[1]));
          row.appendChild(card);
        });
        var coverage = payload.coverage || {};
        var sources = payload.agentSources || [];
        var parts = [];
        if (payload.vaultName) parts.push('目标资料库 · ' + payload.vaultName);
        if (payload.generatedAt) parts.push('记录于 ' + fmtDate(payload.generatedAt));
        if (coverage.complete === false || (coverage.limitsReached || []).length || coverage.exceptionCount) parts.push('部分覆盖');
        else if (coverage.complete === true) parts.push('本轮扫描完成');
        if (knownCount(coverage.entriesVisited)) parts.push('检查 ' + coverage.entriesVisited + ' 个目录项');
        if (knownCount(coverage.filesRead)) parts.push('读取 ' + coverage.filesRead + ' 个文件');
        if (coverage.exceptionCount) parts.push(coverage.exceptionCount + ' 项读取异常');
        if (Array.isArray(coverage.limitsReached) && coverage.limitsReached.length) parts.push('达到 ' + coverage.limitsReached.length + ' 项扫描上限');
        if (sources.length) parts.push('发现 ' + sources.length + ' 个来源配置');
        document.getElementById('discovery-note').textContent = parts.join(' · ');
        document.getElementById('project-graph').hidden = !projects.length;
      }

      function updateImportCta() {
        var entries = buildSelectionEntries();
        var btn = document.getElementById('btn-confirm-import');
        var summary = document.getElementById('import-plan');
        var starterEntries = entries.filter(function (e) { return e.starterProfileId; });
        var newStarters = new Set(starterEntries.filter(function (e) { return !starterBot(e.starterProfileId); })
          .map(function (e) { return e.starterProfileId; }));
        var reusedStarters = starterEntries.filter(function (e) { return !!starterBot(e.starterProfileId); }).length;
        var dedicated = entries.filter(function (e) { return e.createBot; }).length;
        var existing = entries.filter(function (e) { return e.botRef; }).length;
        var discoveredEntries = entries.filter(function (e) { return e.discoveredBotId; });
        var discoveredCount = new Set(discoveredEntries.map(function (e) { return e.discoveredBotId; })).size;
        var bindings = existing + reusedStarters;
        var projectOnly = entries.length - starterEntries.length - dedicated - existing - discoveredEntries.length;
        var count = newStarters.size + dedicated;
        btn.disabled = importing || staticSnapshot || !entries.length;
        btn.textContent = importing ? '正在导入…' : '确认导入' + (entries.length ? ' ' + entries.length + ' 个工程' : '');
        summary.textContent = staticSnapshot
          ? '此报告可离线查看。导入请从 Bot Studio 打开网页版。'
          : entries.length
            ? '已选 ' + entries.length + ' 个工程 · 计划新建 ' + count + ' 个 BOT（' + newStarters.size + ' 个共享，' + dedicated + ' 个专属）· ' + bindings + ' 个工程关联已有 BOT' +
              (discoveredCount ? ' · 导入并复用 ' + discoveredCount + ' 个 BOT Profile' : '') + ' · ' + projectOnly + ' 个仅登记'
            : '请选择要导入的工程及其 BOT。确认后写入资料库。';
        document.getElementById('btn-apply-batch-bot').disabled = staticSnapshot || importing || !entries.length;
        if (document.getElementById('project-graph').open) renderGraph();
        if (activeView === 'bots') renderBotDirectory(entries);
      }

      function openProjectDetail(projectId) {
        showView('projects');
        var host = document.getElementById('projects-list');
        var findCard = function () {
          return Array.from(host.children).find(function (node) { return node.dataset.projectId === projectId; });
        };
        var card = findCard();
        if (!card) {
          queryText = '';
          document.getElementById('search-input').value = '';
          document.querySelector('[data-filter="all"]').click();
          card = findCard();
        }
        if (card) {
          var detail = card.querySelector('details');
          detail.open = true;
          detail.querySelector('summary').focus();
        }
      }

      function showView(view) {
        activeView = view;
        ['projects', 'bots'].forEach(function (id) {
          var current = view === id;
          var button = document.getElementById('btn-view-' + id);
          button.classList.toggle('active', current);
          button.setAttribute('aria-pressed', String(current));
          document.getElementById('view-' + id).hidden = !current;
        });
        if (view === 'bots') renderBotDirectory(buildSelectionEntries());
      }

      function botDirectoryRows(entries) {
        var projects = new Map((payload.projects || []).map(function (project) { return [project.id, project]; }));
        var rows = new Map();
        var newRow = function (key, bot, kind) {
          if (!rows.has(key)) rows.set(key, { key: key, bot: bot, kind: kind, confirmed: new Map(), recommended: new Map(), planned: new Map() });
          return rows.get(key);
        };
        (payload.bots || []).forEach(function (bot) {
          if (bot.ref) newRow(bot.ref.id, bot, 'existing');
        });
        (payload.discoveredBots || []).forEach(function (bot) {
          var installed = installedDiscoveredBot(bot);
          var row = installed ? rows.get(installed.ref.id) : newRow(':discovered:' + bot.id, bot, 'discovered');
          row.discovery = bot;
          (bot.projectIds || []).forEach(function (projectId) {
            var project = projects.get(projectId);
            var draft = draftMap.get(projectId);
            var matched = (bot.matchedRoots || []).filter(function (root) { return root.projectId === projectId; });
            if (project) row.recommended.set(projectId, {
              name: project.name, scanId: projectId, reason: bot.reason,
              paths: matched.map(function (root) { return root.rootPath; }),
              choice: draft ? discoveredChoice(project, bot, draft.rootPaths) : ''
            });
          });
        });
        function starterRow(id) {
          var profile = starterProfile(id);
          if (!profile) return null;
          var prior = starterBot(id);
          var row = prior ? rows.get(prior.ref.id) : newRow('starter:' + id, profile, 'starter');
          if (row) row.starterProfile = profile;
          return row;
        }
        function addConfirmed(entry, project, scanId) {
          if (!entry || !project.id) return;
          var previous = entry.confirmed.get(project.id);
          var role = (previous && previous.role === 'owner') || project.role === 'owner' ? 'owner' : 'participant';
          entry.confirmed.set(project.id, { id: project.id, name: project.name, scanId: scanId || (previous && previous.scanId), role: role });
        }
        (payload.botBindings || []).forEach(function (binding) {
          var entry = binding.botRef && rows.get(binding.botRef.id);
          (binding.projects || []).forEach(function (project) {
            var scanId = (project.scanProjectIds || []).find(function (id) { return projects.has(id); });
            addConfirmed(entry, project, scanId);
          });
        });
        projects.forEach(function (project) {
          (project.existingProjects || []).forEach(function (registered) {
            (registered.bots || []).forEach(function (bot) {
              addConfirmed(bot.ref && rows.get(bot.ref.id), { id: registered.id, name: registered.name, role: bot.role }, project.id);
            });
          });
          var explicit = project.recommendedBot;
          if (explicit && explicit.botRef && ['analysis', 'path', 'name'].includes(explicit.matchKind)) {
            var saved = rows.get(explicit.botRef.id);
            if (saved && !Array.from(saved.confirmed.values()).some(function (known) { return known.scanId === project.id; })) {
              saved.recommended.set(project.id, { name: project.name, scanId: project.id, reason: explicit.reason, choice: saved.key });
            }
          }
          starterRecommendations(project).forEach(function (recommendation) {
            var entry = starterRow(recommendation.profileId);
            if (entry) entry.recommended.set(project.id, {
              name: project.name,
              scanId: project.id,
              reason: (recommendation.evidence || []).join('、'),
              choice: ':starter:' + recommendation.profileId
            });
          });
        });
        entries.forEach(function (entry) {
          var project = projects.get(entry.projectId);
          var row = entry.botRef ? rows.get(entry.botRef.id) : entry.starterProfileId ? starterRow(entry.starterProfileId)
            : entry.discoveredBotId ? rows.get(':discovered:' + entry.discoveredBotId) : null;
          if (entry.createBot && project) row = newRow('dedicated:' + project.id, project.recommendedBotProfile || { name: project.name + ' BOT' }, 'dedicated');
          if (row && project) row.planned.set(project.id, {
            name: project.name,
            scanId: project.id,
            choice: entry.botRef ? entry.botRef.id : entry.starterProfileId ? ':starter:' + entry.starterProfileId
              : entry.discoveredBotId ? ':discovered:' + entry.discoveredBotId : ':create-bot'
          });
        });
        return Array.from(rows.values());
      }

      function chooseRosterProject(row, project, status, checked) {
        var draft = draftMap.get(project.scanId);
        if (!draft || !draft.rootPaths.size) return;
        draft.checked = checked;
        if (!checked) return;
        draft.botChoice = project.choice || row.key;
        draft.botChoiceExplicit = true;
        if (status === 'confirmed' && project.id) {
          var candidate = (payload.projects || []).find(function (p) { return p.id === project.scanId; });
          var compatible = candidate && (candidate.existingProjects || []).some(function (p) { return p.id === project.id; });
          var exact = candidate && (candidate.roots || []).filter(function (root) { return draft.rootPaths.has(root.path); })
            .flatMap(function (root) { return root.existingProjects || []; });
          if (compatible && (!exact.length || exact.some(function (p) { return p.id === project.id; }))) {
            draft.existingProjectId = project.id;
          }
        }
      }

      function createRosterSelection(row, project, status) {
        if (staticSnapshot || !project.scanId) return null;
        if (status === 'recommended' && row.discovery && !project.choice) return null;
        var draft = draftMap.get(project.scanId);
        if (!draft || !draft.rootPaths.size) return null;
        var planned = row.planned.has(project.scanId);
        if (status === 'planned' && (row.recommended.has(project.scanId)
          || Array.from(row.confirmed.values()).some(function (known) { return known.scanId === project.scanId; }))) return null;
        var action = createEl('input');
        action.type = 'checkbox';
        action.setAttribute('aria-label', '选择 ' + project.name + ' 给 ' + row.bot.name);
        action.dataset.focusKey = row.key + ':' + status + ':' + (project.id || project.scanId);
        action.checked = planned && (status !== 'confirmed' || draft.existingProjectId === project.id);
        action.disabled = importing;
        action.addEventListener('change', function () {
          chooseRosterProject(row, project, status, action.checked);
          renderProjects();
        });
        return action;
      }

      function renderBotDirectory(entries) {
        var rows = botDirectoryRows(entries);
        var host = document.getElementById('bot-directory');
        var filter = document.getElementById('bot-filter').value;
        var focused = document.activeElement;
        var focusKey = host.contains(focused) ? focused.dataset.focusKey : '';
        var existing = rows.filter(function (row) { return row.kind === 'existing'; }).length;
        var suggested = rows.filter(function (row) { return row.kind === 'starter' && row.recommended.size; }).length;
        var discovered = rows.filter(function (row) { return row.kind === 'discovered' && row.discovery.configAvailable && !row.discovery.alreadyImportedBotId; }).length;
        var discoveredRecords = rows.filter(function (row) { return row.kind === 'discovered' && !row.discovery.configAvailable; }).length;
        var plannedNew = rows.filter(function (row) { return ['starter', 'dedicated'].includes(row.kind) && row.planned.size; }).length;
        var plannedImports = rows.filter(function (row) { return row.kind === 'discovered' && row.planned.size; }).length;
        var plannedExisting = rows.filter(function (row) { return row.kind === 'existing' && row.planned.size; }).length;
        document.getElementById('bot-directory-summary').textContent = existing + ' 个已有 BOT · ' + suggested + ' 个建议新增共享角色' +
          (discovered || discoveredRecords ? ' · ' + discovered + ' 份可导入配置' : '') +
          (discoveredRecords ? ' · ' + discoveredRecords + ' 条本机 BOT 名录' : '') + ' · ' + plannedNew + ' 个计划新建 · ' +
          plannedExisting + ' 个计划复用' + (plannedImports ? ' · ' + plannedImports + ' 个计划导入并复用' : '');
        var statuses = [
          ['confirmed', '已绑定工程'],
          ['recommended', '推荐工程'],
          ['planned', '本次选中的工程']
        ];
        var visible = rows.filter(function (row) {
          if (filter === 'confirmed') return row.kind === 'existing';
          return filter === 'all' || row[filter].size;
        });
        host.replaceChildren();
        if (!visible.length) {
          host.appendChild(createEl('p', 'digest-text', '当前没有符合筛选条件的 BOT。'));
          if (focusKey) document.getElementById('bot-filter').focus();
          return;
        }
        visible.forEach(function (row) {
          var card = createEl('details', '');
          card.dataset.botKey = row.key;
          card.open = !!botDirectoryOpen.get(row.key);
          card.addEventListener('toggle', function () { botDirectoryOpen.set(row.key, card.open); });
          var heading = createEl('summary', '');
          heading.appendChild(displayBot(row.bot));
          var type = row.kind === 'existing' ? (row.bot.starterProfileId ? '已有共享 BOT' : '已有 BOT')
            : row.kind === 'starter' ? '本机共享角色' : row.kind === 'discovered'
              ? (row.bot.configAvailable && !row.bot.alreadyImportedBotId ? '可导入配置' : '档案参考') : '计划新建专属';
          var sourceLabel = botSourceLabel(row.discovery || row.bot) ||
            (row.kind === 'dedicated' ? '工程发现生成' : row.kind === 'existing' ? '当前资料库' : '');
          var counts = statuses.filter(function (entry) { return row[entry[0]].size; })
            .map(function (entry) { return row[entry[0]].size + ' ' + entry[1]; });
          heading.appendChild(document.createTextNode(' · ' + type + (sourceLabel ? ' · ' + sourceLabel : '') +
            (counts.length ? ' · ' + counts.join(' · ') : '')));
          card.appendChild(heading);
          statuses.forEach(function (entry) {
            var items = row[entry[0]];
            if (!items.size) return;
            var group = createEl('div', 'bot-roster-section');
            group.appendChild(createEl('h3', '', entry[1]));
            if (entry[0] === 'recommended' && !staticSnapshot) {
              var candidates = Array.from(items.values()).filter(function (project) {
                var draft = draftMap.get(project.scanId);
                return draft && draft.rootPaths.size && (!row.discovery || project.choice);
              });
              if (candidates.length > 1) {
                var selectAll = createEl('button', 'btn', '选择全部 ' + candidates.length + ' 个可导入推荐工程');
                selectAll.type = 'button';
                selectAll.dataset.focusKey = row.key + ':select-recommended';
                selectAll.disabled = importing || candidates.every(function (project) { return row.planned.has(project.scanId); });
                selectAll.addEventListener('click', function () {
                  candidates.forEach(function (project) { chooseRosterProject(row, project, 'recommended', true); });
                  renderProjects();
                });
                group.appendChild(selectAll);
              }
            }
            var list = createEl('ul', '');
            items.forEach(function (project) {
              var item = createEl('li', '');
              var selection = createRosterSelection(row, project, entry[0]);
              if (selection) item.appendChild(selection);
              if (project.scanId) {
                var btn = createEl('button', 'btn', project.name);
                btn.type = 'button';
                btn.addEventListener('click', function () { openProjectDetail(project.scanId); });
                item.appendChild(btn);
              } else {
                item.appendChild(createEl('span', '', project.name || project.id));
              }
              if (project.role) item.appendChild(createEl('span', 'chip', project.role === 'owner' ? '负责' : '参与'));
              if (project.reason) item.appendChild(createEl('span', 'digest-text', project.reason));
              (project.paths || []).forEach(function (rootPath) {
                item.appendChild(createEl('span', 'path-mono', rootPath));
              });
              list.appendChild(item);
            });
            group.appendChild(list);
            card.appendChild(group);
          });
          if (row.starterProfile) addProfile(card, row.starterProfile, '本机共享角色');
          if (card.childElementCount === 1) card.appendChild(createEl('p', 'digest-text', '当前没有工程关联。'));
          host.appendChild(card);
        });
        if (focusKey) {
          var next = Array.from(host.querySelectorAll('[data-focus-key]')).find(function (node) { return node.dataset.focusKey === focusKey; });
          if (next && !next.disabled) next.focus({ preventScroll: true });
          else (host.querySelector('summary') || document.getElementById('bot-filter')).focus({ preventScroll: true });
        }
      }

      function renderGraph() {
        var pane = document.getElementById('project-graph');
        var selector = document.getElementById('graph-project-select');
        var layout = document.getElementById('graph-layout');
        var projects = sortProjects(payload.projects || []);
        pane.hidden = !projects.length;
        if (!projects.length) return;
        var project = projects.find(function (p) { return p.id === graphProjectId; }) || projects[0];
        graphProjectId = project.id;
        if (selector.options.length !== projects.length
          || projects.some(function (p, index) { return selector.options[index].value !== p.id || selector.options[index].text !== p.name; })) {
          selector.replaceChildren();
          projects.forEach(function (p) { selector.appendChild(createEl('option', '', p.name)).value = p.id; });
        }
        selector.value = project.id;
        layout.replaceChildren();
        var draft = draftMap.get(project.id);
        var sources = (project.metrics || {}).activeAgents || [];
        var related = new Set();
        var ownPaths = new Set((project.roots || []).map(function (row) { return row.path; }));
        (payload.relations || []).forEach(function (edge) {
          if (ownPaths.has(edge.parentPath)) related.add(edge.childPath);
          if (ownPaths.has(edge.childPath)) related.add(edge.parentPath);
        });
        var connected = projects.filter(function (row) {
          return row.id !== project.id && (row.roots || []).some(function (root) { return related.has(root.path); });
        });
        var seen = new Set();
        var bindings = (project.existingProjects || []).flatMap(function (row) { return row.bots || []; })
          .filter(function (bot) {
            if (!bot.ref || seen.has(bot.ref.id)) return false;
            seen.add(bot.ref.id);
            return true;
          });
        var left = createEl('div', 'graph-lane');
        left.appendChild(createEl('span', 'graph-label', '会话来源'));
        if (!sources.length) left.appendChild(createEl('span', 'graph-node', '暂无记录'));
        sources.forEach(function (source) { left.appendChild(displaySource(source, 'graph-node')); });
        var center = createEl('div', 'graph-lane');
        center.appendChild(createEl('span', 'graph-label', '工程'));
        center.appendChild(createEl('strong', 'graph-node', project.name));
        connected.forEach(function (target) {
          var btn = createEl('button', 'btn', target.name);
          btn.type = 'button';
          btn.title = '查看关联工程';
          btn.addEventListener('click', function () {
            graphProjectId = target.id;
            renderGraph();
            selector.focus();
          });
          center.appendChild(btn);
        });
        var right = createEl('div', 'graph-lane');
        right.appendChild(createEl('span', 'graph-label', 'BOT 关系'));
        bindings.forEach(function (bot) {
          right.appendChild(displayBot(bot, '已绑定 · ' + bot.name));
        });
        if (draft && draft.botChoice.indexOf(':starter:') === 0) {
          var profile = starterProfile(draft.botChoice.slice(9));
          if (profile) {
            var prior = starterBot(profile.id);
            if (!prior || !prior.ref || !seen.has(prior.ref.id)) {
              right.appendChild(displayBot(prior || profile, (prior ? '复用共享角色 · ' : '共享角色 · ') + (prior || profile).name));
            }
          }
        } else if (draft && draft.botChoice.indexOf(':discovered:') === 0) {
          var profile = discoveredBot(draft.botChoice.slice(12));
          if (profile) right.appendChild(displayBot(profile, '导入并复用 · ' + profile.name + ' · ' + botSourceLabel(profile)));
        } else if (draft && draft.botChoice === ':create-bot') {
          var dedicated = project.recommendedBotProfile;
          right.appendChild(displayBot(dedicated || {}, '新建专属 · ' + (dedicated ? dedicated.name : project.name + ' BOT')));
        } else if (draft && draft.botChoice !== ':project-only' && !seen.has(draft.botChoice)) {
          var existing = (payload.bots || []).find(function (bot) { return bot.ref && bot.ref.id === draft.botChoice; });
          if (existing) right.appendChild(displayBot(existing, '计划关联 · ' + existing.name));
        }
        if (right.childNodes.length === 1) right.appendChild(createEl('span', 'graph-node', '仅登记工程'));
        layout.append(left, center, right);
      }

      function renderProjects() {
        var host = document.getElementById('projects-list');
        if (!host) return;
        var focused = document.activeElement;
        var key = host.contains(focused) ? focused.dataset.focusKey : '';
        host.replaceChildren();
        var ranked = sortProjects(payload.projects || []);
        var ranks = new Map(ranked.map(function (p, index) { return [p.id, index + 1]; }));
        var sorted = filterProjects(ranked);
        if (!sorted.length) {
          var empty = createEl('div', 'project-card');
          empty.appendChild(createEl('p', 'digest-text', '没有符合当前筛选条件的工程。'));
          host.appendChild(empty);
          updateImportCta();
          return;
        }
        sorted.forEach(function (proj) {
          var draft = draftMap.get(proj.id);
          var card = createEl('article', 'project-card' + (draft.checked ? ' is-selected' : ''));
          card.dataset.projectId = proj.id;

          var head = createEl('div', 'card-head');
          var titleRow = createEl('div', 'card-title-row');
          var cb = createEl('input');
          cb.type = 'checkbox';
          cb.checked = !!draft.checked;
          cb.disabled = staticSnapshot || !draft.rootPaths.size;
          cb.dataset.focusKey = proj.id + ':project';
          cb.setAttribute('aria-label', '选择导入 ' + proj.name);
          cb.addEventListener('change', function () {
            draft.checked = cb.checked;
            card.classList.toggle('is-selected', cb.checked);
            updateImportCta();
          });
          titleRow.appendChild(cb);
          titleRow.appendChild(createEl('span', 'rank-tag', '#' + ranks.get(proj.id)));
          titleRow.appendChild(createEl('span', 'proj-name', proj.name || proj.id));

          var score = proj.priority && proj.priority.score || 0;
          var tier = proj.priority && proj.priority.tier || 'normal';
          var tierPill = createEl('span', 'pill ' + (tier === 'high' ? 'high' : tier === 'medium' ? 'medium' : ''),
            (tier === 'high' ? '核心重点' : tier === 'medium' ? '活跃重点' : '常规') + ' · ' + score + ' 分');
          titleRow.appendChild(tierPill);

          var ready = (proj.roots || []).some(function (root) { return root.status !== 'changed'; });
          var statusPill = createEl('span', 'pill ' + (proj.status === 'existing' ? 'accent' : !ready ? 'medium' : ''),
            proj.status === 'existing' ? '已登记工程' : ready ? '可导入' : '目录待核对');
          titleRow.appendChild(statusPill);

          if (proj.summary && proj.summary.gitBranch) {
            titleRow.appendChild(createEl('span', 'pill', '分支：' + proj.summary.gitBranch));
          }
          projectTags(proj).forEach(function (tag) { titleRow.appendChild(createEl('span', 'pill', tag)); });
          head.appendChild(titleRow);

          if (proj.priority && Array.isArray(proj.priority.reasons) && proj.priority.reasons.length) {
            var reasonGroup = createEl('div', 'chips');
            proj.priority.reasons.forEach(function (r) { reasonGroup.appendChild(createEl('span', 'chip', r)); });
            head.appendChild(reasonGroup);
          }
          card.appendChild(head);

          var primaryPath = (proj.summary && proj.summary.canonicalPath) || (proj.roots && proj.roots[0] && proj.roots[0].path) || '';
          if (primaryPath) card.appendChild(createEl('div', 'path-mono', primaryPath));

          var m = proj.metrics || {};
          var metricsGrid = createEl('div', 'metrics-grid');
          [
            ['最近活跃', fmtDate(m.lastActiveAt)],
            ['扫描会话', knownCount(m.sessionCount) ? m.sessionCount + ' 个' : '暂无统计'],
            ['用户输入', fmtInterventions(m)],
            ['已记录 Token', fmtTokens(m)]
          ].forEach(function (pair) {
            var box = createEl('div', 'metric-box');
            box.appendChild(createEl('div', 'metric-label', pair[0]));
            box.appendChild(createEl('div', 'metric-val', pair[1]));
            metricsGrid.appendChild(box);
          });
          card.appendChild(metricsGrid);
          var agents = m.activeAgents || [];
          var agentStrip = createEl('div', 'source-list');
          agents.forEach(function (a) { agentStrip.appendChild(displaySource(a, 'chip')); });
          if (!agents.length) {
            var markers = m.markerAgents || [];
            agentStrip.appendChild(createEl('span', 'digest-text', markers.length ? '仅有智能体标记 · ' + markers.join('、') : '暂无会话来源'));
          }
          card.appendChild(agentStrip);

          var bindings = createEl('div', 'binding-list');
          (proj.existingProjects || []).forEach(function (target) {
            (target.bots || []).forEach(function (bot) {
              var saved = (payload.bots || []).find(function (row) { return row.ref?.id === bot.ref?.id; });
              var source = botSourceLabel(saved);
              bindings.appendChild(displayBot(bot, (bot.name || 'BOT') + (source ? ' · ' + source : '') +
                ' · ' + (bot.role === 'owner' ? '负责' : '参与') + ' ' + (target.name || '工程')));
            });
          });
          if (bindings.childNodes.length) card.appendChild(bindings);
          card.appendChild(createProjectDetails(proj));

          var footer = createEl('div', 'card-footer');
          var rootsBox = createEl('div', 'roots-inline');
          (proj.roots || []).forEach(function (r, rootIndex) {
            var lbl = createEl('label', 'root-opt');
            var rCb = createEl('input');
            rCb.type = 'checkbox';
            rCb.checked = draft.rootPaths.has(r.path);
            rCb.disabled = staticSnapshot || r.status === 'changed';
            rCb.dataset.focusKey = proj.id + ':root:' + rootIndex;
            lbl.title = r.path;
            rCb.addEventListener('change', function () {
              if (rCb.checked) draft.rootPaths.add(r.path);
              else draft.rootPaths.delete(r.path);
              draft.existingProjectId = resolveDefaultExistingProjectId(proj, draft.rootPaths);
              if (!draft.rootPaths.size) draft.checked = false;
              if (draft.botChoice.indexOf(':discovered:') === 0 &&
                  !discoveredChoice(proj, discoveredBot(draft.botChoice.slice(12)), draft.rootPaths)) draft.botChoiceExplicit = false;
              if (!draft.botChoiceExplicit) useDefaultBotChoice(proj, draft);
              renderProjects();
            });
            lbl.appendChild(rCb);
            lbl.appendChild(createEl('span', '', r.name || r.path));
            if (r.status === 'changed') lbl.appendChild(createEl('span', 'pill medium', '目录已变化'));
            if (r.existingProjects && r.existingProjects.length) {
              lbl.appendChild(createEl('span', 'pill accent', '已登记'));
            }
            rootsBox.appendChild(lbl);
          });
          footer.appendChild(rootsBox);

          var existingList = Array.isArray(proj.existingProjects) ? proj.existingProjects : [];
          if (existingList.length > 0) {
            var selectedRootsForCard = (proj.roots || []).filter(function (r) { return r && draft.rootPaths.has(r.path); });
            var hasBoundSelectedRoot = selectedRootsForCard.some(function (r) { return Array.isArray(r.existingProjects) && r.existingProjects.length > 0; });
            var targetWrap = createEl('div', 'bot-assign');
            targetWrap.appendChild(createEl('span', '', '目标工程：'));
            var targetSel = createEl('select');
            targetSel.setAttribute('aria-label', '为 ' + proj.name + ' 选择目标工程');
            targetSel.dataset.existingTargetFor = proj.id;
            targetSel.dataset.focusKey = proj.id + ':target';
            targetSel.disabled = staticSnapshot;
            var exactIdsForCard = new Set();
            selectedRootsForCard.forEach(function (r) {
              (r.existingProjects || []).forEach(function (ep) { if (ep && ep.id) exactIdsForCard.add(ep.id); });
            });
            var targetCandidates = exactIdsForCard.size > 0
              ? existingList.filter(function (ep) { return ep && exactIdsForCard.has(ep.id); })
              : existingList;
            if (!targetCandidates.length) targetCandidates = existingList;
            targetCandidates.forEach(function (ep) {
              var epOpt = createEl('option', '', '并入：' + (ep.name || ep.id));
              epOpt.value = ep.id;
              targetSel.appendChild(epOpt);
            });
            if (!hasBoundSelectedRoot) {
              var newOpt = createEl('option', '', '作为独立新工程登记');
              newOpt.value = ':new-project';
              targetSel.appendChild(newOpt);
            }
            var validTargetVals = new Set(Array.from(targetSel.options).map(function (o) { return o.value; }));
            if (!validTargetVals.has(draft.existingProjectId)) {
              draft.existingProjectId = targetCandidates[0] && targetCandidates[0].id ? targetCandidates[0].id : '';
              if (!draft.botChoiceExplicit) useDefaultBotChoice(proj, draft);
            }
            targetSel.value = draft.existingProjectId;
            targetSel.addEventListener('change', function () {
              draft.existingProjectId = targetSel.value;
              if (!draft.botChoiceExplicit) useDefaultBotChoice(proj, draft);
              renderProjects();
            });
            targetWrap.appendChild(targetSel);
            footer.appendChild(targetWrap);
          }

          var botWrap = createEl('div', 'bot-assign');
          botWrap.appendChild(createEl('span', '', '导入后的 BOT'));
          var botSel = createEl('select');
          botSel.setAttribute('aria-label', '为 ' + proj.name + ' 选择目标 Bot');
          botSel.dataset.focusKey = proj.id + ':bot';
          botSel.disabled = staticSnapshot;
          var defaultChoice = resolveDefaultBotChoice(proj, draft.existingProjectId, draft.rootPaths);
          var confirmedIds = new Set(targetBindings(proj, draft.existingProjectId).map(function (b) { return b.ref && b.ref.id; }));
          (payload.bots || []).forEach(function (bot) {
            if (!bot.ref || !bot.ref.id) return;
            var source = botSourceLabel(bot);
            var label = (confirmedIds.has(bot.ref.id) ? '沿用已绑定 · ' : '关联已有 · ') + bot.name + (source ? ' · ' + source : '');
            var option = createEl('option', '', label);
            option.value = bot.ref.id;
            option.disabled = bot.available === false;
            botSel.appendChild(option);
          });
          (payload.discoveredBots || []).forEach(function (bot) {
            var choice = discoveredChoice(proj, bot, draft.rootPaths);
            if (choice.indexOf(':discovered:') !== 0) return;
            var label = '导入并复用 · ' + bot.name + ' · ' + botSourceLabel(bot);
            botSel.appendChild(createEl('option', '', label + (choice === defaultChoice ? '（首选）' : ''))).value = choice;
          });
          var suggested = new Set(starterRecommendations(proj).map(function (item) { return item.profileId; }));
          (payload.starterProfiles || []).forEach(function (profile) {
            var prior = starterBot(profile.id);
            var label = prior ? '复用本机共享 · ' + prior.name : '本机共享 · ' + profile.name;
            var annotation = defaultChoice === ':starter:' + profile.id ? '（首选）' : suggested.has(profile.id) ? '（推荐）' : '';
            var opt = createEl('option', '', label + annotation);
            opt.value = ':starter:' + profile.id;
            botSel.appendChild(opt);
          });
          botSel.appendChild(createEl('option', '', '新建本工程专属 BOT')).value = ':create-bot';
          botSel.appendChild(createEl('option', '', '仅登记工程，稍后关联')).value = ':project-only';
          botSel.value = draft.botChoice;
          botSel.addEventListener('change', function () {
            draft.botChoice = botSel.value;
            draft.botChoiceExplicit = true;
            updateImportCta();
          });
          botWrap.appendChild(botSel);
          footer.appendChild(botWrap);
          card.appendChild(footer);
          host.appendChild(card);
        });
        if (key) {
          var next = Array.from(host.querySelectorAll('[data-focus-key]')).find(function (node) { return node.dataset.focusKey === key; });
          if (next) next.focus({ preventScroll: true });
        }
        updateImportCta();
      }

      function showBanner(kind, title, items) {
        var banner = document.getElementById('status-banner');
        if (!banner) return;
        banner.className = 'status-banner visible ' + (kind === 'error' ? 'is-error' : 'is-success');
        banner.replaceChildren();
        banner.appendChild(createEl('strong', '', title));
        if (Array.isArray(items) && items.length) {
          var list = createEl('div', 'receipt-list');
          items.forEach(function (p) {
            var row = createEl('div', 'receipt-item');
            var botStatus = p.botRef ? (p.discoveredBotId ? '已导入并复用 ' : p.botCreated ? '已新建并关联 ' : '已关联 ') +
              (p.botName || 'BOT') : '仅登记工程';
            var handoffStatus = p.handoff && p.handoff.delivered === true ? '交接材料已送达'
              : p.handoff && p.handoff.projectId ? '交接材料可查看'
                : p.botRef ? '交接材料待核查' : '';
            var info = createEl('div', '', p.name + ' · ' + botStatus + (handoffStatus ? ' · ' + handoffStatus : '') + (p.botProfileApplied === false ? ' · 建议配置待核查' : ''));
            row.appendChild(info);
            var links = createEl('div', 'toolbar-group');
            if (p.handoff && p.handoff.projectId && apiBaseUrl) {
              var htmlLink = createEl('a', 'btn', '打开交接网页 (HTML)');
              htmlLink.href = apiBaseUrl + '/handoff/' + encodeURIComponent(p.handoff.projectId) + '?token=' + encodeURIComponent(token) + '&format=html';
              htmlLink.target = '_blank';
              htmlLink.rel = 'noopener noreferrer';
              links.appendChild(htmlLink);
              var mdLink = createEl('a', 'btn', '查看交接文档 (MD)');
              mdLink.href = apiBaseUrl + '/handoff/' + encodeURIComponent(p.handoff.projectId) + '?token=' + encodeURIComponent(token) + '&format=md';
              mdLink.target = '_blank';
              mdLink.rel = 'noopener noreferrer';
              links.appendChild(mdLink);
            }
            if (links.childNodes.length) row.appendChild(links);
            list.appendChild(row);
          });
          banner.appendChild(list);
        }
      }

      function buildSelectionEntries() {
        var entries = [];
        (payload.projects || []).forEach(function (proj) {
          var d = draftMap.get(proj.id);
          if (!d || !d.checked || !d.rootPaths.size) return;
          var entry = {
            projectId: proj.id,
            rootPaths: Array.from(d.rootPaths).sort()
          };
          var selectedRoots = (proj.roots || []).filter(function (r) { return d.rootPaths.has(r.path); });
          var exactProjIds = new Set();
          selectedRoots.forEach(function (r) {
            (r.existingProjects || []).forEach(function (ep) { if (ep && ep.id) exactProjIds.add(ep.id); });
          });
          var existingList = Array.isArray(proj.existingProjects) ? proj.existingProjects : [];
          if (existingList.length > 0) {
            if (d.existingProjectId === ':new-project' && exactProjIds.size === 0) {
              entry.existingProjectId = null;
            } else if (d.existingProjectId && existingList.some(function (ep) { return ep && ep.id === d.existingProjectId; }) && (exactProjIds.size === 0 || exactProjIds.has(d.existingProjectId))) {
              entry.existingProjectId = d.existingProjectId;
            } else if (exactProjIds.size >= 1) {
              entry.existingProjectId = Array.from(exactProjIds)[0];
            } else {
              entry.existingProjectId = existingList[0].id;
            }
          }
          if (d.botChoice === ':create-bot') {
            entry.createBot = true;
            if (proj.recommendedBotProfile) {
              entry.useRecommendedProfile = true;
              if (proj.recommendedBotProfile.revision) entry.profileRevision = proj.recommendedBotProfile.revision;
            }
          } else if (d.botChoice.indexOf(':starter:') === 0) {
            entry.starterProfileId = d.botChoice.slice(9);
          } else if (d.botChoice.indexOf(':discovered:') === 0) {
            var template = discoveredBot(d.botChoice.slice(12));
            if (discoveredChoice(proj, template, d.rootPaths) === d.botChoice) entry.discoveredBotId = template.id;
          } else if (d.botChoice && d.botChoice !== ':project-only') entry.botRef = { type: 'BotInstanceRef', id: d.botChoice };
          entries.push(entry);
        });
        return entries;
      }

      function syncUnboundControls() {
        var hasDefBot = !!resolveDefaultBotRefId();
        var unboundTab = document.querySelector('[data-filter="unbound"]');
        if (unboundTab) unboundTab.style.display = hasDefBot ? '' : 'none';
        if (!hasDefBot && filterBy === 'unbound') {
          filterBy = 'all';
          document.querySelectorAll('[data-filter]').forEach(function (t) {
            t.classList.toggle('active', t.dataset.filter === 'all');
            t.setAttribute('aria-pressed', String(t.dataset.filter === 'all'));
          });
        }
        var selUnbound = document.getElementById('btn-select-unbound');
        if (selUnbound) selUnbound.style.display = hasDefBot ? '' : 'none';
      }

      async function importAttemptStorageKey(requestKey) {
        var bytes = new TextEncoder().encode(requestKey);
        var hash = await crypto.subtle.digest('SHA-256', bytes);
        return 'studio-discovery-import:' + Array.from(new Uint8Array(hash), function (byte) {
          return byte.toString(16).padStart(2, '0');
        }).join('');
      }

      async function runImport() {
        if (importing || staticSnapshot) return;
        var entries = buildSelectionEntries();
        if (!entries.length) {
          showBanner('error', '请至少勾选一个可导入的工程和目录。');
          return;
        }
        importing = true;
        updateImportCta();
        try {
          var scanId = payload.scanId;
          var requestKey = JSON.stringify([payload.spaceId, payload.scopeRevision, scanId, entries]);
          var storageKey = await importAttemptStorageKey(requestKey);
          var opId = importAttempts.get(requestKey);
          if (!opId) {
            try { opId = sessionStorage.getItem(storageKey); } catch (_) {}
            if (!opId) opId = 'web_import_' + crypto.randomUUID();
            importAttempts.set(requestKey, opId);
            try { sessionStorage.setItem(storageKey, opId); } catch (_) {}
          }
          var resp = await fetch(apiBaseUrl + '/api/import?token=' + encodeURIComponent(token), {
            method: 'POST',
            referrerPolicy: 'no-referrer',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              scanId: scanId,
              operationId: opId,
              projects: entries
            })
          });
          var data = await resp.json();
          if (!resp.ok || !data || data.ok === false || !Array.isArray(data.receipt && data.receipt.projects)) {
            showBanner('error', ((data && data.message) || '未收到确认回执。') + ' 可用同一选择重试，也可返回 Studio 检查资料库与目录授权后刷新。');
            if (data?.code === 'DPI_DISCOVERED_BOT_UNAVAILABLE') await refreshPreview({ importedProjectIds: [] });
            return;
          }
          var selectedSources = entries.filter(function (entry) { return entry.discoveredBotId; });
          var confirmedSources = new Map();
          var matchedSources = selectedSources.every(function (entry) {
            var rows = data.receipt.projects.filter(function (row) { return row.scanProjectId === entry.projectId; });
            var expectedBotRef = confirmedSources.get(entry.discoveredBotId);
            var row = rows[0];
            if (rows.length !== 1 || row.discoveredBotId !== entry.discoveredBotId || row.botRef?.type !== 'BotInstanceRef' ||
                !row.botRef.id || expectedBotRef && expectedBotRef !== row.botRef.id) return false;
            confirmedSources.set(entry.discoveredBotId, row.botRef.id);
            return true;
          });
          if (!matchedSources) {
            showBanner('error', '回执中的 BOT 与所选配置不一致。可用原选择重试，或回到 Studio 核对工程绑定。');
            return;
          }
          importAttempts.delete(requestKey);
          try { sessionStorage.removeItem(storageKey); } catch (_) {}
          var receiptProjects = data.receipt.projects;
          var created = new Set(receiptProjects.filter(function (p) { return p.botCreated && p.botRef; }).map(function (p) { return p.botRef.id; })).size;
          showBanner('success', '已确认导入 ' + receiptProjects.length + ' 个工程 · 实际新建 ' + created + ' 个 BOT', receiptProjects);
          var importedIds = receiptProjects.map(function (p) { return p && p.scanProjectId; }).filter(Boolean);
          importedIds.forEach(function (id) {
            var draft = draftMap.get(id);
            if (draft) draft.checked = false;
          });
          renderProjects();
          await refreshPreview({ importedProjectIds: importedIds, silentError: true });
        } catch (err) {
          showBanner('error', '暂未取得 Bot Studio 回执。可用同一选择重试，或回到 Studio 重新打开工程报告。');
        } finally {
          importing = false;
          updateImportCta();
        }
      }

      async function refreshPreview(options) {
        if (staticSnapshot || !apiBaseUrl) return;
        var opts = (options && typeof options === 'object' && !options.type) ? options : {};
        if (importing && !opts.importedProjectIds) return;
        try {
          var resp = await fetch(apiBaseUrl + '/api/preview?token=' + encodeURIComponent(token));
          var data = null;
          try { data = await resp.json(); } catch (_) { data = null; }
          if (!resp.ok || !data || data.ok === false || !Array.isArray(data.projects)) {
            if (!opts.silentError) {
              showBanner('error', (data && data.message) || '刷新数据失败，请返回 Bot Studio 检查状态后重试。');
            }
            return;
          }
          if (payload.scanId !== data.scanId) importAttempts.clear();
          payload = data;
          populateBatchBotSelect();
          syncUnboundControls();
          initDrafts(false, opts.importedProjectIds);
          renderKpis();
          renderProjects();
        } catch (err) {
          if (!opts.silentError) {
            showBanner('error', '刷新数据失败：' + ((err && err.message) || '连接 Bot Studio 异常'));
          }
        }
      }

      document.getElementById('project-graph').addEventListener('toggle', function (event) {
        if (event.currentTarget.open) renderGraph();
      });
      document.getElementById('graph-project-select').addEventListener('change', function (event) {
        graphProjectId = event.target.value;
        renderGraph();
      });
      document.getElementById('btn-view-graph-project').addEventListener('click', function () { openProjectDetail(graphProjectId); });
      document.getElementById('btn-view-projects').addEventListener('click', function () { showView('projects'); });
      document.getElementById('btn-view-bots').addEventListener('click', function () { showView('bots'); });
      document.getElementById('bot-filter').addEventListener('change', function () { renderBotDirectory(buildSelectionEntries()); });
      document.getElementById('search-input').addEventListener('input', function (e) {
        queryText = e.target.value || '';
        renderProjects();
      });
      document.getElementById('sort-select').addEventListener('change', function (e) {
        sortBy = e.target.value || 'priority';
        renderProjects();
      });
      document.querySelectorAll('[data-filter]').forEach(function (tab) {
        tab.setAttribute('aria-pressed', String(tab.dataset.filter === filterBy));
        tab.addEventListener('click', function () {
          filterBy = tab.dataset.filter || 'all';
          document.querySelectorAll('[data-filter]').forEach(function (t) {
            t.classList.toggle('active', t === tab);
            t.setAttribute('aria-pressed', String(t === tab));
          });
          renderProjects();
        });
      });
      document.getElementById('btn-select-new').addEventListener('click', function () {
        filterProjects(payload.projects || []).forEach(function (p) {
          var d = draftMap.get(p.id);
          if (d && p.status !== 'existing' && d.rootPaths.size > 0) d.checked = true;
        });
        renderProjects();
      });

      var selectUnboundEl = document.getElementById('btn-select-unbound');
      if (selectUnboundEl) {
        selectUnboundEl.addEventListener('click', function () {
          var defRefId = resolveDefaultBotRefId();
          (payload.projects || []).forEach(function (p) {
            var d = draftMap.get(p.id);
            if (d && !isBoundToDefaultBot(p) && d.rootPaths.size > 0) {
              d.checked = true;
              if (defRefId) {
                d.botChoice = defRefId;
                d.botChoiceExplicit = true;
              }
            }
          });
          renderProjects();
        });
      }
      document.getElementById('btn-select-top5').addEventListener('click', function () {
        var ranked = filterProjects(sortProjects(payload.projects || []));
        draftMap.forEach(function (d) { d.checked = false; });
        var picked = 0;
        for (var i = 0; i < ranked.length && picked < 5; i++) {
          var d = draftMap.get(ranked[i].id);
          if (d && d.rootPaths.size > 0) { d.checked = true; picked++; }
        }
        renderProjects();
      });
      document.getElementById('btn-clear').addEventListener('click', function () {
        draftMap.forEach(function (d) { d.checked = false; });
        renderProjects();
      });
      document.getElementById('btn-apply-batch-bot').addEventListener('click', function () {
        var val = document.getElementById('batch-bot-select').value;
        if (!val) return;
        (payload.projects || []).forEach(function (project) {
          var draft = draftMap.get(project.id);
          if (!draft.checked) return;
          if (val === ':recommended') useDefaultBotChoice(project, draft);
          else {
            draft.botChoice = val;
            draft.botChoiceExplicit = true;
          }
        });
        renderProjects();
      });
      document.getElementById('btn-confirm-import').addEventListener('click', runImport);
      var refreshBtn = document.getElementById('btn-refresh');
      if (refreshBtn) refreshBtn.addEventListener('click', function () { return refreshPreview(); });
      document.getElementById('btn-theme').addEventListener('click', function () {
        var root = document.documentElement;
        var cur = root.getAttribute('data-theme');
        var darkSys = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
        root.setAttribute('data-theme', cur ? (cur === 'dark' ? 'light' : 'dark') : (darkSys ? 'light' : 'dark'));
      });

      populateBatchBotSelect();
      syncUnboundControls();
      if (staticSnapshot) {
        ['btn-select-new', 'btn-select-unbound', 'btn-select-top5', 'btn-clear', 'batch-bot-select'].forEach(function (id) {
          document.getElementById(id).disabled = true;
        });
      }
      initDrafts(true);
      renderKpis();
      renderProjects();
    })();
  </script>
</body>
</html>`;
}

function writeStaticOverviewReport(reportsDir, payload) {
  if (typeof reportsDir !== 'string' || !path.isAbsolute(reportsDir)) return null;
  const resolvedDir = path.resolve(reportsDir);
  fs.mkdirSync(resolvedDir, { recursive: true, mode: 0o700 });
  const scanPart = String(payload?.scanId || 'latest').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 48) || 'latest';
  const target = path.join(resolvedDir, `discovery-overview-${scanPart}.html`);
  const tmp = path.join(resolvedDir, `.tmp-${process.pid}-${crypto.randomUUID()}.html`);
  const html = renderDiscoveryOverviewHtml({ payload, staticSnapshot: true });
  const file = fs.openSync(tmp, 'wx', 0o600);
  try {
    try { fs.writeFileSync(file, html, 'utf8'); }
    finally { fs.closeSync(file); }
    fs.renameSync(tmp, target);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return target;
}

class DiscoveryOverviewServer {
  constructor({ getPreview, onImport, resolveHandoff } = {}) {
    if (typeof getPreview !== 'function' || typeof onImport !== 'function') {
      throw new TypeError('DiscoveryOverviewServer requires getPreview and onImport handlers');
    }
    this.getPreview = getPreview;
    this.onImport = onImport;
    this.resolveHandoff = typeof resolveHandoff === 'function' ? resolveHandoff : () => null;
    this.token = crypto.randomBytes(24).toString('hex');
    this.server = null;
    this.baseUrl = '';
  }

  async ensureStarted() {
    if (this.server && this.baseUrl) return this.baseUrl;
    const server = http.createServer((req, res) => {
      void this._handleRequest(req, res);
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    this.server = server;
    const addr = server.address();
    this.baseUrl = `http://127.0.0.1:${addr.port}`;
    return this.baseUrl;
  }

  async overviewUrl() {
    const base = await this.ensureStarted();
    return `${base}/overview?token=${encodeURIComponent(this.token)}`;
  }

  _sendJson(res, status, data) {
    const body = JSON.stringify(data);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer'
    });
    res.end(body);
  }

  async _readJsonBody(req) {
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        const err = new Error('Request body too large');
        err.statusCode = 413;
        throw err;
      }
      chunks.push(chunk);
    }
    const raw = Buffer.concat(chunks).toString('utf8');
    if (!raw.trim()) return {};
    try {
      return JSON.parse(raw);
    } catch {
      const err = new Error('Invalid JSON payload');
      err.statusCode = 400;
      throw err;
    }
  }

  async _handleRequest(req, res) {
    try {
      const url = new URL(req.url || '/', this.baseUrl || 'http://127.0.0.1');
      if (req.headers.host !== new URL(this.baseUrl).host || url.origin !== this.baseUrl) {
        return this._sendJson(res, 403, { ok: false, code: 'FORBIDDEN', message: '请从 Bot Studio 打开本机报告' });
      }
      const providedToken = url.searchParams.get('token') || '';
      if (!timingSafeEqualStr(providedToken, this.token)) {
        return this._sendJson(res, 403, { ok: false, code: 'FORBIDDEN', message: '无效或已过期的访问令牌' });
      }

      if (req.method === 'GET' && url.pathname === '/overview') {
        const payload = await this.getPreview();
        const html = renderDiscoveryOverviewHtml({
          payload,
          apiBaseUrl: this.baseUrl,
          token: this.token,
          staticSnapshot: false
        });
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
          'Referrer-Policy': 'no-referrer'
        });
        res.end(html);
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/preview') {
        const payload = await this.getPreview();
        return this._sendJson(res, 200, reportPreview(payload));
      }

      if (req.method === 'POST' && url.pathname === '/api/import') {
        if (req.headers.origin && req.headers.origin !== this.baseUrl) {
          return this._sendJson(res, 403, { ok: false, code: 'FORBIDDEN', message: '请在本机报告页面确认导入' });
        }
        if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) {
          return this._sendJson(res, 415, { ok: false, code: 'UNSUPPORTED_MEDIA_TYPE', message: '请刷新本机报告后重试' });
        }
        const body = await this._readJsonBody(req);
        const receipt = await this.onImport(body);
        return this._sendJson(res, 200, { ok: true, receipt });
      }

      if (req.method === 'GET' && url.pathname.startsWith('/handoff/')) {
        const projectId = decodeURIComponent(url.pathname.slice('/handoff/'.length));
        const format = url.searchParams.get('format') === 'md' ? 'md' : 'html';
        const filePath = this.resolveHandoff(projectId, format);
        if (!filePath) return this._sendJson(res, 404, { ok: false, code: 'NOT_FOUND', message: '未找到该工程的交接文件' });
        const content = fs.readFileSync(filePath, 'utf8');
        res.writeHead(200, {
          'Content-Type': format === 'html' ? 'text/html; charset=utf-8' : 'text/markdown; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
          'Referrer-Policy': 'no-referrer'
        });
        res.end(content);
        return;
      }

      return this._sendJson(res, 404, { ok: false, code: 'NOT_FOUND', message: 'Unknown endpoint' });
    } catch (error) {
      const status = error?.statusCode || (error?.code?.startsWith('DPI_') || error?.code?.startsWith('DISCOVERY_') ? 400 : 500);
      return this._sendJson(res, status, {
        ok: false,
        code: error?.code || 'OVERVIEW_SERVER_ERROR',
        message: error?.message || '处理请求失败'
      });
    }
  }

  async close() {
    const srv = this.server;
    this.server = null;
    this.baseUrl = '';
    if (!srv) return;
    await new Promise(resolve => {
      try { srv.close(() => resolve()); }
      catch { resolve(); }
    });
  }
}

module.exports = {
  DiscoveryOverviewServer,
  renderDiscoveryOverviewHtml,
  writeStaticOverviewReport,
  escapeHtml
};
