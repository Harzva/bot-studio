'use strict';

// Local loopback interactive HTML overview server + standalone HTML generator
// for Local Project Discovery priority ranking, batch confirmation, and Bot handoff.
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { formatTokensHuman, formatHumanInterventions } = require('./project-handoff-pack');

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

function renderDiscoveryOverviewHtml({
  payload = {},
  apiBaseUrl = '',
  token = '',
  staticSnapshot = false
} = {}) {
  const bootstrap = {
    payload: {
      scanId: payload.scanId || '',
      spaceId: payload.spaceId || 'personal',
      scopeRevision: payload.scopeRevision ?? 0,
      defaultBotId: payload.defaultBotId || '',
      projects: Array.isArray(payload.projects) ? payload.projects : [],
      bots: Array.isArray(payload.bots) ? payload.bots : [],
      agentSources: Array.isArray(payload.agentSources) ? payload.agentSources : [],
      relations: Array.isArray(payload.relations) ? payload.relations : [],
      generatedAt: payload.generatedAt || new Date().toISOString()
    },
    apiBaseUrl: String(apiBaseUrl || ''),
    token: String(token || ''),
    staticSnapshot: Boolean(staticSnapshot)
  };

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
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
    color: #fff;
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
  .metric-label { font-size: 10.5px; color: var(--text-3); }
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
  .bot-assign { display: flex; flex-wrap: wrap; align-items: center; gap: 7px; font-size: 12px; color: var(--text-2); }
  @media (max-width: 680px) {
    input[type="search"] { min-width: 100%; }
  }
</style>
</head>
<body>
  <header class="topbar">
    <div class="topbar-inner">
      <div>
        <h1 class="brand-title">工程发现与重点排序总览</h1>
        <div class="brand-sub" id="topbar-sub">按最近活跃度、Agent 参与数、会话数、Token 消耗与人工干预综合评分排序</div>
      </div>
      <div class="top-actions">
        <span class="conn-pill" id="conn-pill">${bootstrap.staticSnapshot ? '离线快照（只读）' : '已连接 Bot Studio'}</span>
        ${bootstrap.staticSnapshot ? '' : '<button type="button" class="btn" id="btn-refresh">刷新数据</button>'}
        <button type="button" class="btn" id="btn-theme">切换浅/深色</button>
      </div>
    </div>
  </header>

  <main class="container">
    <section class="kpi-row" id="kpi-row"></section>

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
          <div class="toolbar-group" role="tablist" aria-label="工程筛选">
            <button type="button" class="btn tab active" data-filter="all">全部</button>
            <button type="button" class="btn tab" data-filter="new">未导入</button>
            <button type="button" class="btn tab" data-filter="unbound">当前 Bot 未绑定</button>
            <button type="button" class="btn tab" data-filter="high">核心重点</button>
            <button type="button" class="btn tab" data-filter="existing">已导入</button>
          </div>
        </div>
        <div class="toolbar-group">
          <button type="button" class="btn" id="btn-select-new">全选未导入</button>
          <button type="button" class="btn" id="btn-select-unbound">选当前 Bot 未绑定</button>
          <button type="button" class="btn" id="btn-select-top5">选前 5 重点</button>
          <button type="button" class="btn" id="btn-clear">清空</button>
        </div>
      </div>
      <div class="toolbar-line">
        <div class="toolbar-group">
          <label for="batch-bot-select" style="font-size:12.5px;color:var(--text-2)">批量交接对象：</label>
          <select id="batch-bot-select"></select>
          <button type="button" class="btn" id="btn-apply-batch-bot">应用到已勾选</button>
        </div>
        <button type="button" class="btn primary" id="btn-confirm-import">确认并一键导入所选工程 + 批量交接给 Bot (0)</button>
      </div>
    </section>

    <section class="status-banner" id="status-banner" role="status" aria-live="polite"></section>
    <section class="projects-list" id="projects-list"></section>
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

      function fmtTokens(m) {
        var total = Number(m && m.tokenTotal) || 0;
        if (!m || m.tokenStatus === 'unavailable' || (!total && m.tokenStatus !== 'measured')) return '暂无统计';
        var str = total >= 1e9 ? (total / 1e9).toFixed(2) + 'B'
          : total >= 1e6 ? (total / 1e6).toFixed(1) + 'M'
          : total >= 1e3 ? (total / 1e3).toFixed(1) + 'K'
          : String(total);
        return m.tokenStatus === 'partial' ? '约 ' + str : str;
      }

      function fmtInterventions(m) {
        var c = Number(m && m.humanInterventions) || 0;
        if (!c || m.humanInterventionsSource === 'unavailable') return '暂无统计';
        if (m.humanInterventionsSource === 'session-floor') return '≥' + c + ' 次';
        if (m.humanInterventionsSource === 'mixed') return '~' + c + ' 次';
        return c + ' 次';
      }

      function resolveDefaultBotRefId() {
        var bots = payload.bots || [];
        var defId = String(payload.defaultBotId || '');
        if (!defId) return '';
        var found = bots.find(function (b) {
          return b && ((b.ref && b.ref.id === defId) || b.botId === defId || b.id === defId);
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

      function resolveDefaultBotChoice(project) {
        var defRefId = resolveDefaultBotRefId();
        if (defRefId && !isBoundToDefaultBot(project)) {
          return defRefId;
        }
        if (project.recommendedBot && project.recommendedBot.botRef && project.recommendedBot.botRef.id) {
          return String(project.recommendedBot.botRef.id);
        }
        if (defRefId) return defRefId;
        return ':create-bot';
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
        var validBotRefs = new Set((payload.bots || []).map(function (b) { return b && b.ref && b.ref.id ? String(b.ref.id) : ''; }).filter(Boolean));
        var newCount = projects.filter(function (proj) {
          var readyRoots = (proj.roots || []).filter(function (r) { return r && r.status !== 'changed'; });
          var unimportedReady = readyRoots.filter(function (r) { return !(r.existingProjects && r.existingProjects.length); });
          return proj.status !== 'existing' && unimportedReady.length > 0;
        }).length;
        var defRefId = resolveDefaultBotRefId();
        var unboundBudget = newCount === 0 && defRefId ? 5 : 0;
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
            if (importedSet.has(proj.id)) {
              existing.checked = false;
              existing.botChoice = resolveDefaultBotChoice(proj);
              existing.existingProjectId = resolveDefaultExistingProjectId(proj, prunedRoots);
            } else {
              if (existing.botChoice && existing.botChoice !== ':create-bot' && existing.botChoice !== ':project-only' && !validBotRefs.has(existing.botChoice)) {
                existing.botChoice = resolveDefaultBotChoice(proj);
              }
              var epList = Array.isArray(proj.existingProjects) ? proj.existingProjects : [];
              if (!epList.length) {
                existing.existingProjectId = '';
              } else if (existing.existingProjectId !== ':new-project' && !epList.some(function (ep) { return ep && ep.id === existing.existingProjectId; })) {
                existing.existingProjectId = resolveDefaultExistingProjectId(proj, prunedRoots);
              }
            }
            return;
          }
          var isNew = proj.status !== 'existing' && unimportedReady.length > 0;
          var shouldPreselectUnbound = !isNew && unboundBudget > 0 && readyRoots.length > 0 && !isBoundToDefaultBot(proj);
          if (shouldPreselectUnbound) unboundBudget -= 1;
          draftMap.set(proj.id, {
            checked: isNew || shouldPreselectUnbound,
            rootPaths: defaultRootSet,
            botChoice: resolveDefaultBotChoice(proj),
            existingProjectId: resolveDefaultExistingProjectId(proj, defaultRootSet)
          });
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
            (proj.summary && proj.summary.manifests || []).join(' '),
            proj.summary && proj.summary.readmeExcerpt || '',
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
        sel.appendChild(createEl('option', '', '保持每项默认推荐')).value = '';
        sel.appendChild(createEl('option', '', '为每个工程新建专属 BOT')).value = ':create-bot';
        (payload.bots || []).forEach(function (bot) {
          var opt = createEl('option', '', '绑定至：' + bot.name);
          opt.value = bot.ref && bot.ref.id || '';
          sel.appendChild(opt);
        });
        sel.appendChild(createEl('option', '', '仅导入工程，稍后关联')).value = ':project-only';
        if (prev) sel.value = prev;
      }

      function renderKpis() {
        var row = document.getElementById('kpi-row');
        if (!row) return;
        row.replaceChildren();
        var projects = payload.projects || [];
        var highCount = projects.filter(function (p) { return (p.priority && p.priority.score || 0) >= 65; }).length;
        var totalSessions = projects.reduce(function (s, p) { return s + (Number(p.metrics && p.metrics.sessionCount) || 0); }, 0);
        var totalTokens = projects.reduce(function (s, p) { return s + (Number(p.metrics && p.metrics.tokenTotal) || 0); }, 0);
        var hasTokenData = projects.some(function (p) { return p.metrics && p.metrics.tokenStatus && p.metrics.tokenStatus !== 'unavailable'; });
        var agentSet = new Set();
        projects.forEach(function (p) {
          (p.metrics && p.metrics.activeAgents || []).forEach(function (a) { agentSet.add(a.label || a.runtime); });
        });
        [
          ['已发现工程', String(projects.length)],
          ['核心重点 (≥65 分)', String(highCount)],
          ['涉及 Agent 类型', String(agentSet.size)],
          ['累计会话数', String(totalSessions)],
          ['累计 Token', hasTokenData ? fmtTokens({ tokenTotal: totalTokens, tokenStatus: 'measured' }) : '暂无统计']
        ].forEach(function (pair) {
          var card = createEl('div', 'kpi');
          card.appendChild(createEl('div', 'kpi-label', pair[0]));
          card.appendChild(createEl('div', 'kpi-value', pair[1]));
          row.appendChild(card);
        });
      }

      function updateImportCta() {
        var btn = document.getElementById('btn-confirm-import');
        if (!btn) return;
        var selected = (payload.projects || []).filter(function (p) {
          var d = draftMap.get(p.id);
          return d && d.checked && d.rootPaths.size > 0;
        });
        btn.disabled = importing || staticSnapshot || !selected.length;
        btn.textContent = importing
          ? '正在导入并生成交接包…'
          : (staticSnapshot
            ? '离线快照（请在 Bot Studio 内点击打开网页版进行导入）'
            : '确认并一键导入所选工程 + 批量交接给 Bot (' + selected.length + ')');
      }

      function renderProjects() {
        var host = document.getElementById('projects-list');
        if (!host) return;
        host.replaceChildren();
        var sorted = filterProjects(sortProjects(payload.projects || []));
        if (!sorted.length) {
          var empty = createEl('div', 'project-card');
          empty.appendChild(createEl('p', 'digest-text', '没有符合当前筛选条件的工程。'));
          host.appendChild(empty);
          updateImportCta();
          return;
        }
        sorted.forEach(function (proj, idx) {
          var draft = draftMap.get(proj.id);
          if (!draft) {
            var fallbackRoots = new Set((proj.roots || []).filter(function (r) { return r && r.status !== 'changed'; }).map(function (r) { return r.path; }));
            draft = {
              checked: false,
              rootPaths: fallbackRoots,
              botChoice: resolveDefaultBotChoice(proj),
              existingProjectId: resolveDefaultExistingProjectId(proj, fallbackRoots)
            };
            draftMap.set(proj.id, draft);
          }
          var card = createEl('article', 'project-card' + (draft.checked ? ' is-selected' : ''));
          card.dataset.projectId = proj.id;

          var head = createEl('div', 'card-head');
          var titleRow = createEl('div', 'card-title-row');
          var cb = createEl('input');
          cb.type = 'checkbox';
          cb.checked = !!draft.checked;
          cb.disabled = !(proj.roots || []).some(function (r) { return r.status !== 'changed'; });
          cb.setAttribute('aria-label', '选择导入 ' + proj.name);
          cb.addEventListener('change', function () {
            draft.checked = cb.checked;
            card.classList.toggle('is-selected', cb.checked);
            updateImportCta();
          });
          titleRow.appendChild(cb);
          titleRow.appendChild(createEl('span', 'rank-tag', '#' + (idx + 1)));
          titleRow.appendChild(createEl('span', 'proj-name', proj.name || proj.id));

          var score = proj.priority && proj.priority.score || 0;
          var tier = proj.priority && proj.priority.tier || 'normal';
          var tierPill = createEl('span', 'pill ' + (tier === 'high' ? 'high' : tier === 'medium' ? 'medium' : ''),
            (tier === 'high' ? '核心重点' : tier === 'medium' ? '活跃重点' : '常规') + ' · ' + score + ' 分');
          titleRow.appendChild(tierPill);

          var statusPill = createEl('span', 'pill ' + (proj.status === 'existing' ? 'accent' : ''),
            proj.status === 'existing' ? '已导入工作区' : '待导入');
          titleRow.appendChild(statusPill);

          if (proj.summary && proj.summary.gitBranch) {
            titleRow.appendChild(createEl('span', 'pill', '分支：' + proj.summary.gitBranch));
          }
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
          var agentNames = (m.activeAgents || []).map(function (a) { return (a.label || a.runtime) + '(' + a.sessions + ')'; }).join(' · ');
          [
            ['最近活跃', fmtDate(m.lastActiveAt)],
            ['参与 Agent (' + (m.agentCount || 0) + ')', agentNames || ((m.markerAgents || []).length ? '标记：' + m.markerAgents.join(', ') : '暂无会话来源')],
            ['会话总数', String(Number(m.sessionCount) || 0) + ' 次'],
            ['人工干预', fmtInterventions(m)],
            ['Token 消耗', fmtTokens(m)]
          ].forEach(function (pair) {
            var box = createEl('div', 'metric-box');
            box.appendChild(createEl('div', 'metric-label', pair[0]));
            box.appendChild(createEl('div', 'metric-val', pair[1]));
            metricsGrid.appendChild(box);
          });
          card.appendChild(metricsGrid);

          var excerpt = (proj.summary && (proj.summary.readmeExcerpt || proj.summary.packageDescription)) || '';
          if (excerpt) card.appendChild(createEl('p', 'digest-text', excerpt));

          var metaChips = createEl('div', 'chips');
          (proj.summary && proj.summary.manifests || []).forEach(function (mf) { metaChips.appendChild(createEl('span', 'chip', '栈：' + mf)); });
          (proj.summary && proj.summary.ruleFiles || []).forEach(function (rf) { metaChips.appendChild(createEl('span', 'chip', '规则：' + rf)); });
          (proj.summary && proj.summary.topEntries || []).slice(0, 8).forEach(function (te) { metaChips.appendChild(createEl('span', 'chip', te)); });
          if (metaChips.childNodes.length) card.appendChild(metaChips);

          var recents = Array.isArray(m.recentSessions) ? m.recentSessions.slice(0, 2) : [];
          if (recents.length) {
            var sWrap = createEl('div', 'sessions-mini');
            recents.forEach(function (rs) {
              sWrap.appendChild(createEl('div', '', '[' + (rs.runtimeLabel || rs.runtime) + '] ' + (rs.title || '') + ' · ' + fmtDate(rs.updatedAt)));
            });
            card.appendChild(sWrap);
          }

          var footer = createEl('div', 'card-footer');
          var rootsBox = createEl('div', 'roots-inline');
          (proj.roots || []).forEach(function (r) {
            var lbl = createEl('label', 'root-opt');
            var rCb = createEl('input');
            rCb.type = 'checkbox';
            rCb.checked = draft.rootPaths.has(r.path);
            rCb.disabled = r.status === 'changed';
            rCb.addEventListener('change', function () {
              if (rCb.checked) draft.rootPaths.add(r.path);
              else draft.rootPaths.delete(r.path);
              draft.existingProjectId = resolveDefaultExistingProjectId(proj, draft.rootPaths);
              renderProjects();
            });
            lbl.appendChild(rCb);
            lbl.appendChild(createEl('span', '', r.name || r.path));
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
            }
            targetSel.value = draft.existingProjectId;
            targetSel.addEventListener('change', function () { draft.existingProjectId = targetSel.value; });
            targetWrap.appendChild(targetSel);
            footer.appendChild(targetWrap);
          }

          var botWrap = createEl('div', 'bot-assign');
          botWrap.appendChild(createEl('span', '', '交接 Bot：'));
          var botSel = createEl('select');
          botSel.setAttribute('aria-label', '为 ' + proj.name + ' 选择目标 Bot');
          botSel.appendChild(createEl('option', '', '为此工程新建 BOT')).value = ':create-bot';
          (payload.bots || []).forEach(function (bot) {
            var opt = createEl('option', '', bot.name);
            opt.value = bot.ref && bot.ref.id || '';
            botSel.appendChild(opt);
          });
          botSel.appendChild(createEl('option', '', '仅导入工程，稍后关联')).value = ':project-only';
          botSel.value = draft.botChoice || ':create-bot';
          botSel.addEventListener('change', function () { draft.botChoice = botSel.value; });
          botWrap.appendChild(botSel);
          if (proj.recommendedBot && proj.recommendedBot.reason) {
            botWrap.appendChild(createEl('span', 'chip', '推荐：' + proj.recommendedBot.reason));
          }
          footer.appendChild(botWrap);
          card.appendChild(footer);
          host.appendChild(card);
        });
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
            var info = createEl('div', '', p.name + '  →  ' + (p.botRef ? (p.botCreated ? '已新建并交接给 ' : '已交接给 ') + p.botName : '仅导入工程'));
            row.appendChild(info);
            var links = createEl('div', 'toolbar-group');
            if (p.handoff && p.handoff.projectId && apiBaseUrl) {
              var htmlLink = createEl('a', 'btn', '打开交接网页 (HTML)');
              htmlLink.href = apiBaseUrl + '/handoff/' + encodeURIComponent(p.handoff.projectId) + '?token=' + encodeURIComponent(token) + '&format=html';
              htmlLink.target = '_blank';
              htmlLink.rel = 'noopener';
              links.appendChild(htmlLink);
              var mdLink = createEl('a', 'btn', '查看交接文档 (MD)');
              mdLink.href = apiBaseUrl + '/handoff/' + encodeURIComponent(p.handoff.projectId) + '?token=' + encodeURIComponent(token) + '&format=md';
              mdLink.target = '_blank';
              mdLink.rel = 'noopener';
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
            rootPaths: Array.from(d.rootPaths)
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
          if (d.botChoice === ':create-bot') entry.createBot = true;
          else if (d.botChoice && d.botChoice !== ':project-only') entry.botRef = { type: 'BotInstanceRef', id: d.botChoice };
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
          });
        }
        var selUnbound = document.getElementById('btn-select-unbound');
        if (selUnbound) selUnbound.style.display = hasDefBot ? '' : 'none';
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
          var opId = 'web_import_' + (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()));
          var resp = await fetch(apiBaseUrl + '/api/import?token=' + encodeURIComponent(token), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              scanId: payload.scanId,
              operationId: opId,
              projects: entries
            })
          });
          var data = await resp.json();
          if (!resp.ok || !data || data.ok === false) {
            showBanner('error', (data && data.message) || '导入失败，请返回 Bot Studio 检查状态后重试。');
            return;
          }
          var receiptProjects = (data.receipt && data.receipt.projects) || [];
          showBanner('success', '已完成导入与批量交接：共 ' + receiptProjects.length + ' 个工程已同步到 Bot Studio 对应 Bot 工作区。', receiptProjects);
          var importedIds = receiptProjects.map(function (p) { return p && p.scanProjectId; }).filter(Boolean);
          if (!importedIds.length) importedIds = entries.map(function (e) { return e.projectId; });
          await refreshPreview({ importedProjectIds: importedIds, silentError: true });
        } catch (err) {
          showBanner('error', '连接 Bot Studio 失败：' + (err && err.message || '网络异常'));
        } finally {
          importing = false;
          updateImportCta();
        }
      }

      async function refreshPreview(options) {
        if (staticSnapshot || !apiBaseUrl) return;
        var opts = (options && typeof options === 'object' && !options.type) ? options : {};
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

      document.getElementById('search-input').addEventListener('input', function (e) {
        queryText = e.target.value || '';
        renderProjects();
      });
      document.getElementById('sort-select').addEventListener('change', function (e) {
        sortBy = e.target.value || 'priority';
        renderProjects();
      });
      document.querySelectorAll('[data-filter]').forEach(function (tab) {
        tab.addEventListener('click', function () {
          filterBy = tab.dataset.filter || 'all';
          document.querySelectorAll('[data-filter]').forEach(function (t) { t.classList.toggle('active', t === tab); });
          renderProjects();
        });
      });
      document.getElementById('btn-select-new').addEventListener('click', function () {
        (payload.projects || []).forEach(function (p) {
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
              if (defRefId) d.botChoice = defRefId;
            }
          });
          renderProjects();
        });
      }
      document.getElementById('btn-select-top5').addEventListener('click', function () {
        var ranked = sortProjects(payload.projects || []);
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
        draftMap.forEach(function (d) { if (d.checked) d.botChoice = val; });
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
  fs.writeFileSync(tmp, html, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, target);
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
      'X-Frame-Options': 'DENY'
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
          'X-Frame-Options': 'DENY'
        });
        res.end(html);
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/preview') {
        const payload = await this.getPreview();
        return this._sendJson(res, 200, payload);
      }

      if (req.method === 'POST' && url.pathname === '/api/import') {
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
          'X-Frame-Options': 'DENY'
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
