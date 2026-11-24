'use strict';

// Generates per-project Handoff Packs (handoff.md + self-contained handoff.html + handoff.json)
// strictly inside Bot Studio's managed userData directory (never polluting user git repos),
// and delivers concise, secret-redacted project basics to bound Bots.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { redactSecrets } = require('./secret-redactor');
const { safeText } = require('./local-discovery');

function redact(value, max = 4000) {
  const s = redactSecrets(String(value || '')).text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ');
  return s.length > max ? s.slice(0, max) + '…' : s;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeProjectDirId(projectId) {
  const raw = String(projectId || '').trim();
  if (/^[A-Za-z0-9][A-Za-z0-9_.-]{0,120}$/.test(raw) && !raw.includes('..')) return raw;
  return 'proj_' + crypto.createHash('sha256').update(raw || 'unknown').digest('hex').slice(0, 24);
}

function safeFileSlug(name, fallbackId) {
  const cleaned = String(name || '')
    .trim()
    .replace(/[^A-Za-z0-9\u4e00-\u9fff._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return cleaned || safeProjectDirId(fallbackId).slice(0, 24);
}

function atomicWriteText(targetPath, content, mode = 0o600) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.tmp-${process.pid}-${crypto.randomUUID()}`);
  fs.writeFileSync(tmp, content, { encoding: 'utf8', mode });
  fs.renameSync(tmp, targetPath);
}

function formatTokensHuman(metrics = {}) {
  const total = Number(metrics.tokenTotal) || 0;
  if (metrics.tokenStatus === 'unavailable' || (!total && metrics.tokenStatus !== 'measured')) {
    return '暂无原生 Token 统计';
  }
  let formatted;
  if (total >= 1e9) formatted = (total / 1e9).toFixed(2) + 'B';
  else if (total >= 1e6) formatted = (total / 1e6).toFixed(1) + 'M';
  else if (total >= 1e3) formatted = (total / 1e3).toFixed(1) + 'K';
  else formatted = String(total);
  return metrics.tokenStatus === 'partial' ? `约 ${formatted}（部分采样）` : formatted;
}

function formatHumanInterventions(metrics = {}) {
  const count = Number(metrics.humanInterventions) || 0;
  if (!count || metrics.humanInterventionsSource === 'unavailable') return '暂无干预统计';
  if (metrics.humanInterventionsSource === 'session-floor') return `至少 ${count} 次（按会话数估算下界）`;
  if (metrics.humanInterventionsSource === 'mixed') return `${count} 次（含采样估算）`;
  return `${count} 次`;
}

function formatDateTime(ts) {
  if (!ts) return '未知';
  const d = new Date(ts);
  if (!Number.isFinite(d.valueOf())) return '未知';
  return d.toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
}

function buildProjectHandoffPack({
  project = {},
  metrics = {},
  summary = {},
  priority = {},
  bot = null,
  generatedAt = new Date().toISOString()
} = {}) {
  const projectId = String(project.id || project.projectId || 'project');
  const name = safeText(project.name || summary.readmeTitle || path.basename(summary.canonicalPath || '') || projectId, 120) || '未命名工程';
  const canonicalPath = String(
    summary.canonicalPath ||
    project.canonicalPath ||
    project.roots?.[0]?.path ||
    project.roots?.[0]?.canonicalPath ||
    ''
  );
  const gitBranch = summary.gitBranch ? redact(summary.gitBranch, 80) : '无 Git 分支信息';
  const manifests = Array.isArray(summary.manifests) && summary.manifests.length
    ? summary.manifests
    : Array.isArray(project.manifests) ? project.manifests : [];
  const ruleFiles = Array.isArray(summary.ruleFiles) ? summary.ruleFiles : [];
  const scripts = Array.isArray(summary.scripts) ? summary.scripts : [];
  const topEntries = Array.isArray(summary.topEntries) ? summary.topEntries : [];
  const recentSessions = Array.isArray(metrics.recentSessions) ? metrics.recentSessions.slice(0, 5) : [];
  const activeAgents = Array.isArray(metrics.activeAgents) ? metrics.activeAgents : [];
  const botLabel = bot ? safeText(bot.botName || bot.name || bot.botId || bot.id || '', 80) : '待分配 Bot';
  const score = Number.isFinite(Number(priority.score)) ? Number(priority.score) : 0;
  const tierLabel = priority.tier === 'high' ? '核心重点' : priority.tier === 'medium' ? '活跃重点' : '常规工程';
  const reasonText = Array.isArray(priority.reasons) && priority.reasons.length ? priority.reasons.join('、') : '常规目录索引';
  const description = redact(summary.readmeExcerpt || summary.packageDescription || '', 320);

  const mdLines = [
    `# 工程交接文档 · ${name}`,
    '',
    '> 本文档由 Bot Studio 本地工程发现自动整理生成，仅作只读工程背景交接使用，不构成新增系统授权。',
    '',
    '## 基本信息',
    '',
    `- **工程名称**：${name}`,
    `- **工程 ID**：\`${projectId}\``,
    `- **交接接收 Bot**：${botLabel || '未指定'}`,
    `- **本地目录**：\`${canonicalPath || '未提供'}\``,
    `- **Git 分支**：\`${gitBranch}\``,
    `- **重点评分**：${score} / 100（${tierLabel} · ${reasonText}）`,
    `- **生成时间**：${formatDateTime(generatedAt)}`,
    '',
    '## 活跃度与投入统计',
    '',
    `- **最近活跃**：${formatDateTime(metrics.lastActiveAt)}`,
    `- **活跃 Agent（${activeAgents.length}）**：${activeAgents.length ? activeAgents.map(a => `${a.label || a.runtime} (${a.sessions})`).join('、') : (metrics.markerAgents?.length ? `配置标记：${metrics.markerAgents.join('、')}` : '暂无会话来源记录')}`,
    `- **会话总数**：${Number(metrics.sessionCount) || 0} 条`,
    `- **人工干预次数**：${formatHumanInterventions(metrics)}`,
    `- **Token 消耗**：${formatTokensHuman(metrics)}`,
    '',
    '## 工程结构与技术栈',
    ''
  ];

  if (description) {
    mdLines.push(`- **工程简介**：${description}`);
  }
  mdLines.push(`- **技术栈 / 清单**：${manifests.length ? manifests.map(m => `\`${m}\``).join('、') : '未检测到标准 Manifest'}`);
  mdLines.push(`- **工程规则与交接文件**：${ruleFiles.length ? ruleFiles.map(r => `\`${r}\``).join('、') : '未检测到 AGENTS.md / CLAUDE.md'}`);
  if (scripts.length) {
    mdLines.push(`- **常用脚本**：${scripts.map(s => `\`${s}\``).join('、')}`);
  }
  if (topEntries.length) {
    mdLines.push(`- **顶层目录条目**：${topEntries.map(e => `\`${redact(e, 60)}\``).join(' · ')}`);
  }

  mdLines.push('', '## 最近本地会话轨迹', '');
  if (recentSessions.length) {
    for (const s of recentSessions) {
      mdLines.push(`- [${s.runtimeLabel || s.runtime || 'Agent'}] **${redact(s.title || '未命名会话', 120)}** · ${formatDateTime(s.updatedAt)} · Session ID: \`${redact(s.id, 80)}\``);
    }
  } else {
    mdLines.push('- 暂无本地 Agent 历史会话记录，可直接在 Bot Studio 中开启新对话或补充需求。');
  }

  mdLines.push(
    '',
    '## 给接收 Bot 的接手建议',
    '',
    `1. 该工程根目录为 \`${canonicalPath || '未知目录'}\`，回答或规划前请先以用户当前工作区授权范围与实际文件为准。`,
    ruleFiles.length
      ? `2. 项目根目录存在规则文档（${ruleFiles.join('、')}），实际动手改动代码前建议先核对其中约束。`
      : '2. 建议先从 Manifest（如 package.json / README）和顶层目录梳理模块职责，再开始实现。',
    recentSessions.length
      ? `3. 可结合上方最近会话（如“${redact(recentSessions[0].title, 60)}”）快速承接上下文。`
      : '3. 如需接入历史上下文，可在工作区“工程/历史”面板导入关联会话。'
  );

  const markdown = redact(mdLines.join('\n') + '\n', 28000);

  const briefParts = [
    `工程「${name}」`,
    canonicalPath ? `路径：${canonicalPath}` : '',
    gitBranch !== '无 Git 分支信息' ? `分支：${gitBranch}` : '',
    manifests.length ? `技术栈：${manifests.join('、')}` : '',
    ruleFiles.length ? `规则文档：${ruleFiles.join('、')}` : '',
    `重点评分 ${score}/100（会话 ${Number(metrics.sessionCount) || 0}、人干预 ${formatHumanInterventions(metrics)}、Token ${formatTokensHuman(metrics)}）`,
    activeAgents.length ? `活跃 Agent：${activeAgents.map(a => a.label || a.runtime).join('、')}` : '',
    description ? `简介：${description.slice(0, 160)}` : '',
    recentSessions.length ? `最近议题：${recentSessions.slice(0, 2).map(s => redact(s.title, 60)).join('；')}` : ''
  ].filter(Boolean);
  const briefText = redact(briefParts.join(' | '), 950);

  const html = renderProjectHandoffHtml({
    projectId,
    name,
    canonicalPath,
    gitBranch,
    manifests,
    ruleFiles,
    scripts,
    topEntries,
    recentSessions,
    activeAgents,
    markerAgents: metrics.markerAgents || [],
    botLabel,
    score,
    tierLabel,
    reasonText,
    description,
    metrics,
    generatedAt,
    markdown
  });

  return {
    projectId,
    name,
    canonicalPath,
    gitBranch,
    manifests,
    ruleFiles,
    metrics: {
      lastActiveAt: Number(metrics.lastActiveAt) || 0,
      lastActiveIso: metrics.lastActiveIso || null,
      sessionCount: Number(metrics.sessionCount) || 0,
      agentCount: Number(metrics.agentCount) || 0,
      activeAgents,
      tokenTotal: Number(metrics.tokenTotal) || 0,
      tokenStatus: metrics.tokenStatus || 'unavailable',
      humanInterventions: Number(metrics.humanInterventions) || 0,
      humanInterventionsSource: metrics.humanInterventionsSource || 'unavailable'
    },
    priority: {
      score,
      tier: priority.tier || 'normal',
      reasons: Array.isArray(priority.reasons) ? priority.reasons : []
    },
    briefText,
    markdown,
    html,
    updatedAt: generatedAt
  };
}

function renderProjectHandoffHtml(data) {
  const chips = (arr, emptyText) => arr.length
    ? arr.map(v => `<span class="chip">${escapeHtml(v)}</span>`).join('')
    : `<span class="muted">${escapeHtml(emptyText)}</span>`;
  const sessionItems = data.recentSessions.length
    ? data.recentSessions.map(s => `
      <li class="session-row">
        <div class="session-main">
          <span class="badge">${escapeHtml(s.runtimeLabel || s.runtime || 'Agent')}</span>
          <strong>${escapeHtml(s.title || '未命名会话')}</strong>
        </div>
        <div class="session-meta">
          <span>${escapeHtml(formatDateTime(s.updatedAt))}</span>
          <code>${escapeHtml(s.id || '')}</code>
        </div>
      </li>`).join('')
    : '<li class="muted">暂无本地 Agent 会话记录。</li>';

  const safeMdScriptJson = JSON.stringify(data.markdown).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
  const safePathScriptJson = JSON.stringify(data.canonicalPath).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(data.name)} · 工程交接 dossier · Bot Studio</title>
<style>
  :root {
    --bg: #f6f7f9;
    --surface: #ffffff;
    --surface-2: #f1f3f6;
    --text: #181a1f;
    --text-2: #5b616e;
    --border: #e1e4ea;
    --accent: #0b66d6;
    --accent-soft: rgba(11, 102, 214, 0.1);
    --high: #0f7b4c;
    --high-soft: rgba(15, 123, 76, 0.1);
    --warn: #a66208;
    --warn-soft: rgba(166, 98, 8, 0.1);
  }
  @media (prefers-color-scheme: dark) {
    :root:not([data-theme="light"]) {
      --bg: #111317;
      --surface: #191c22;
      --surface-2: #22262f;
      --text: #eceff4;
      --text-2: #9ba3b0;
      --border: #2d323c;
      --accent: #529dff;
      --accent-soft: rgba(82, 157, 255, 0.14);
      --high: #3cd08b;
      --high-soft: rgba(60, 208, 139, 0.14);
      --warn: #f0b04d;
      --warn-soft: rgba(240, 176, 77, 0.14);
    }
  }
  :root[data-theme="dark"] {
    --bg: #111317;
    --surface: #191c22;
    --surface-2: #22262f;
    --text: #eceff4;
    --text-2: #9ba3b0;
    --border: #2d323c;
    --accent: #529dff;
    --accent-soft: rgba(82, 157, 255, 0.14);
    --high: #3cd08b;
    --high-soft: rgba(60, 208, 139, 0.14);
    --warn: #f0b04d;
    --warn-soft: rgba(240, 176, 77, 0.14);
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", sans-serif;
    background: var(--bg);
    color: var(--text);
    line-height: 1.55;
    padding: 28px 20px 56px;
  }
  .wrap { max-width: 940px; margin: 0 auto; display: grid; gap: 16px; }
  .card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 18px 20px;
  }
  .head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-start; gap: 12px; }
  .eyebrow { font-size: 12px; color: var(--text-2); margin-bottom: 4px; }
  h1 { margin: 0; font-size: 22px; font-weight: 650; letter-spacing: -0.01em; }
  .head-actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  .btn {
    border: 1px solid var(--border);
    background: var(--surface-2);
    color: var(--text);
    border-radius: 8px;
    padding: 6px 12px;
    font: inherit;
    font-size: 12.5px;
    font-weight: 500;
    cursor: pointer;
  }
  .btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  .btn:hover { filter: brightness(0.96); }
  .path-row {
    margin-top: 12px;
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    align-items: center;
  }
  code, .mono {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 12px;
  }
  .path-code {
    padding: 4px 8px;
    border-radius: 6px;
    background: var(--surface-2);
    border: 1px solid var(--border);
    word-break: break-all;
  }
  .kpi-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(156px, 1fr));
    gap: 10px;
  }
  .kpi {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 12px 14px;
  }
  .kpi-label { font-size: 12px; color: var(--text-2); }
  .kpi-val { font-size: 18px; font-weight: 650; margin-top: 4px; font-variant-numeric: tabular-nums; }
  .kpi-sub { font-size: 11.5px; color: var(--text-2); margin-top: 2px; }
  .pill {
    display: inline-flex;
    align-items: center;
    padding: 2px 9px;
    border-radius: 999px;
    font-size: 11.5px;
    font-weight: 600;
    background: var(--accent-soft);
    color: var(--accent);
  }
  .pill.high { background: var(--high-soft); color: var(--high); }
  .pill.medium { background: var(--warn-soft); color: var(--warn); }
  h2 { margin: 0 0 10px; font-size: 15px; font-weight: 650; }
  .chips { display: flex; flex-wrap: wrap; gap: 6px; }
  .chip {
    display: inline-block;
    padding: 3px 8px;
    border-radius: 6px;
    background: var(--surface-2);
    border: 1px solid var(--border);
    font-size: 12px;
  }
  .muted { color: var(--text-2); font-size: 13px; }
  .grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 16px; }
  .sessions { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
  .session-row {
    padding: 9px 11px;
    border-radius: 8px;
    background: var(--surface-2);
    border: 1px solid var(--border);
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    gap: 6px 12px;
    align-items: center;
  }
  .session-main { display: flex; align-items: center; gap: 8px; min-width: 0; }
  .badge {
    font-size: 11px;
    font-weight: 600;
    padding: 2px 6px;
    border-radius: 5px;
    background: var(--accent-soft);
    color: var(--accent);
    white-space: nowrap;
  }
  .session-meta { font-size: 11.5px; color: var(--text-2); display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
  pre.md {
    margin: 10px 0 0;
    padding: 12px;
    border-radius: 8px;
    background: var(--surface-2);
    border: 1px solid var(--border);
    white-space: pre-wrap;
    word-break: break-word;
    font-size: 12px;
    max-height: 420px;
    overflow: auto;
  }
</style>
</head>
<body>
<main class="wrap">
  <section class="card">
    <div class="head">
      <div>
        <div class="eyebrow">Bot Studio · 工程交接网页 · 接收 Bot：<strong>${escapeHtml(data.botLabel || '未指定')}</strong></div>
        <h1>${escapeHtml(data.name)}</h1>
      </div>
      <div class="head-actions">
        <span class="pill ${escapeHtml(data.score >= 65 ? 'high' : data.score >= 35 ? 'medium' : '')}">${escapeHtml(data.tierLabel)} · ${escapeHtml(String(data.score))} 分</span>
        <button type="button" class="btn" id="btn-copy-md">复制 Markdown</button>
        <button type="button" class="btn" id="btn-theme">切换浅/深色</button>
      </div>
    </div>
    ${data.description ? `<p class="muted" style="margin:10px 0 0">${escapeHtml(data.description)}</p>` : ''}
    <div class="path-row">
      <code class="path-code">${escapeHtml(data.canonicalPath || '未提供路径')}</code>
      ${data.canonicalPath ? '<button type="button" class="btn" id="btn-copy-path">复制路径</button>' : ''}
      <span class="chip">分支：${escapeHtml(data.gitBranch)}</span>
      <span class="muted">生成时间：${escapeHtml(formatDateTime(data.generatedAt))}</span>
    </div>
  </section>

  <section class="kpi-grid">
    <div class="kpi"><div class="kpi-label">最近活跃</div><div class="kpi-val" style="font-size:14px">${escapeHtml(formatDateTime(data.metrics.lastActiveAt))}</div><div class="kpi-sub">${escapeHtml(data.reasonText)}</div></div>
    <div class="kpi"><div class="kpi-label">参与 Agent</div><div class="kpi-val">${escapeHtml(String(data.activeAgents.length))} 个</div><div class="kpi-sub">${escapeHtml(data.activeAgents.map(a => a.label || a.runtime).join(' · ') || '仅目录标记')}</div></div>
    <div class="kpi"><div class="kpi-label">会话数量</div><div class="kpi-val">${escapeHtml(String(Number(data.metrics.sessionCount) || 0))}</div><div class="kpi-sub">跨来源累计会话</div></div>
    <div class="kpi"><div class="kpi-label">人工干预</div><div class="kpi-val">${escapeHtml(formatHumanInterventions(data.metrics))}</div><div class="kpi-sub">用户介入交互</div></div>
    <div class="kpi"><div class="kpi-label">Token 消耗</div><div class="kpi-val">${escapeHtml(formatTokensHuman(data.metrics))}</div><div class="kpi-sub">${escapeHtml(data.metrics.tokenStatus === 'measured' ? '真实累计统计' : data.metrics.tokenStatus === 'partial' ? '部分会话采样' : '未记录用量')}</div></div>
  </section>

  <section class="grid-2">
    <div class="card">
      <h2>技术栈与工程规则</h2>
      <div style="margin-bottom:10px">
        <div class="eyebrow">清单 / Manifests</div>
        <div class="chips">${chips(data.manifests, '未检测到清单文件')}</div>
      </div>
      <div style="margin-bottom:10px">
        <div class="eyebrow">项目规则文件</div>
        <div class="chips">${chips(data.ruleFiles, '未检测到 AGENTS.md / CLAUDE.md')}</div>
      </div>
      <div>
        <div class="eyebrow">常用脚本</div>
        <div class="chips">${chips(data.scripts, '暂无 package scripts')}</div>
      </div>
    </div>
    <div class="card">
      <h2>顶层目录结构</h2>
      <div class="chips">${chips(data.topEntries, '目录为空或不可读取')}</div>
    </div>
  </section>

  <section class="card">
    <h2>最近本地会话轨迹</h2>
    <ul class="sessions">${sessionItems}</ul>
  </section>

  <section class="card">
    <details>
      <summary style="cursor:pointer;font-weight:600;font-size:14px">查看完整 Markdown 交接原文（可用于复制粘贴或外部审阅）</summary>
      <pre class="md">${escapeHtml(data.markdown)}</pre>
    </details>
  </section>
</main>
<script>
(function(){
  var md = ${safeMdScriptJson};
  var canonical = ${safePathScriptJson};
  var copyBtn = document.getElementById('btn-copy-md');
  if (copyBtn) copyBtn.addEventListener('click', function(){
    navigator.clipboard && navigator.clipboard.writeText(md).then(function(){
      copyBtn.textContent = '已复制 Markdown';
      setTimeout(function(){ copyBtn.textContent = '复制 Markdown'; }, 1600);
    }).catch(function(){});
  });
  var pathBtn = document.getElementById('btn-copy-path');
  if (pathBtn && canonical) pathBtn.addEventListener('click', function(){
    navigator.clipboard && navigator.clipboard.writeText(canonical).then(function(){
      pathBtn.textContent = '已复制路径';
      setTimeout(function(){ pathBtn.textContent = '复制路径'; }, 1600);
    }).catch(function(){});
  });
  var themeBtn = document.getElementById('btn-theme');
  if (themeBtn) themeBtn.addEventListener('click', function(){
    var root = document.documentElement;
    var cur = root.getAttribute('data-theme');
    var darkSys = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    var next = cur ? (cur === 'dark' ? 'light' : 'dark') : (darkSys ? 'light' : 'dark');
    root.setAttribute('data-theme', next);
  });
})();
</script>
</body>
</html>`;
}

function writeProjectHandoffPack({ baseDir, project, metrics, summary, priority, bot }) {
  if (typeof baseDir !== 'string' || !path.isAbsolute(baseDir)) {
    throw new TypeError('Handoff baseDir must be an absolute path');
  }
  const resolvedBase = path.resolve(baseDir);
  const pack = buildProjectHandoffPack({ project, metrics, summary, priority, bot });
  const safeId = safeProjectDirId(pack.projectId);
  const targetDir = path.resolve(resolvedBase, safeId);
  if (!targetDir.startsWith(resolvedBase + path.sep)) {
    throw new Error('Unsafe handoff directory path');
  }
  const mdPath = path.join(targetDir, 'handoff.md');
  const htmlPath = path.join(targetDir, 'handoff.html');
  const jsonPath = path.join(targetDir, 'handoff.json');

  atomicWriteText(mdPath, pack.markdown, 0o600);
  atomicWriteText(htmlPath, pack.html, 0o600);
  const metaRecord = {
    schemaVersion: 'openbot.project-handoff/1',
    projectId: pack.projectId,
    name: pack.name,
    canonicalPath: pack.canonicalPath,
    gitBranch: pack.gitBranch,
    manifests: pack.manifests,
    ruleFiles: pack.ruleFiles,
    metrics: pack.metrics,
    priority: pack.priority,
    briefText: pack.briefText,
    botId: bot ? (bot.botId || bot.id || null) : null,
    botName: bot ? (bot.botName || bot.name || null) : null,
    mdPath,
    htmlPath,
    jsonPath,
    updatedAt: pack.updatedAt
  };
  atomicWriteText(jsonPath, JSON.stringify(metaRecord, null, 2), 0o600);
  return metaRecord;
}

function resolveSafeHandoffFile({ baseDir, projectId, format = 'html' }) {
  if (typeof baseDir !== 'string' || !path.isAbsolute(baseDir)) return null;
  if (!['html', 'md', 'json'].includes(format)) return null;
  const resolvedBase = path.resolve(baseDir);
  const safeId = safeProjectDirId(projectId);
  const dir = path.resolve(resolvedBase, safeId);
  if (!dir.startsWith(resolvedBase + path.sep)) return null;
  const filename = format === 'html' ? 'handoff.html' : format === 'md' ? 'handoff.md' : 'handoff.json';
  const filePath = path.resolve(dir, filename);
  if (!filePath.startsWith(dir + path.sep)) return null;
  try {
    const st = fs.lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    const real = fs.realpathSync(filePath);
    const realBase = fs.realpathSync(resolvedBase);
    if (!real.startsWith(realBase + path.sep)) return null;
    return real;
  } catch {
    return null;
  }
}

function fitShortcutLabel(value) {
  const s = String(value || '').replace(/[\x00-\x1f\x7f]/g, ' ').trim();
  if (!s) return '工程交接页';
  return s.length > 80 ? s.slice(0, 79) + '…' : s;
}

function deliverHandoffToBot({ bot, handoff, botSpaceDir = '' }) {
  if (!bot || typeof bot !== 'object' || !handoff || !handoff.projectId) return bot;
  const entry = {
    projectId: String(handoff.projectId),
    name: safeText(handoff.name || handoff.projectId, 120),
    canonicalPath: String(handoff.canonicalPath || ''),
    gitBranch: String(handoff.gitBranch || ''),
    manifests: Array.isArray(handoff.manifests) ? handoff.manifests.slice(0, 8) : [],
    metrics: handoff.metrics ? {
      lastActiveAt: handoff.metrics.lastActiveAt || 0,
      lastActiveIso: handoff.metrics.lastActiveIso || null,
      sessionCount: handoff.metrics.sessionCount || 0,
      agentCount: handoff.metrics.agentCount || 0,
      tokenTotal: handoff.metrics.tokenTotal || 0,
      tokenStatus: handoff.metrics.tokenStatus || 'unavailable',
      humanInterventions: handoff.metrics.humanInterventions || 0
    } : undefined,
    priority: handoff.priority ? {
      score: handoff.priority.score || 0,
      tier: handoff.priority.tier || 'normal'
    } : undefined,
    briefText: String(handoff.briefText || ''),
    mdPath: String(handoff.mdPath || ''),
    htmlPath: String(handoff.htmlPath || ''),
    updatedAt: String(handoff.updatedAt || new Date().toISOString())
  };

  const existingHandoffs = Array.isArray(bot.projectHandoffs) ? bot.projectHandoffs.filter(h => h && h.projectId !== entry.projectId) : [];
  bot.projectHandoffs = [entry, ...existingHandoffs].slice(0, 12);

  if (!bot.workspace && entry.canonicalPath) {
    bot.workspace = {
      projectId: entry.projectId,
      name: entry.name,
      canonicalPath: entry.canonicalPath
    };
  }

  // Copy markdown dossier into the Bot's own managed space directory and attach metadata into bot.files
  const fileName = `${safeFileSlug(entry.name, entry.projectId)}-handoff.md`;
  let mdContent = entry.briefText;
  let mdSize = Buffer.byteLength(entry.briefText || '', 'utf8');
  if (entry.mdPath && fs.existsSync(entry.mdPath)) {
    try {
      const rawMd = fs.readFileSync(entry.mdPath, 'utf8');
      mdContent = rawMd.slice(0, 12000);
      mdSize = Buffer.byteLength(rawMd, 'utf8');
      if (botSpaceDir && path.isAbsolute(botSpaceDir)) {
        fs.mkdirSync(botSpaceDir, { recursive: true });
        atomicWriteText(path.join(botSpaceDir, fileName), rawMd, 0o600);
      }
    } catch {}
  }

  if (!Array.isArray(bot.files)) bot.files = [];
  const fileRecord = {
    id: 'f_handoff_' + safeProjectDirId(entry.projectId),
    name: fileName,
    size: mdSize,
    updatedAt: Date.now(),
    kind: 'project-handoff',
    projectId: entry.projectId,
    content: mdContent
  };
  const existingFileIdx = bot.files.findIndex(f => f && (f.id === fileRecord.id || f.name === fileRecord.name));
  if (existingFileIdx >= 0) bot.files[existingFileIdx] = fileRecord;
  else bot.files.push(fileRecord);

  // Also pin clickable HTML dossier shortcut if within Bot shortcut capacity (cap 40)
  if (entry.htmlPath && path.isAbsolute(entry.htmlPath)) {
    if (!Array.isArray(bot.pinnedShortcuts)) bot.pinnedShortcuts = [];
    const resolvedHtml = path.resolve(entry.htmlPath);
    const alreadyPinned = bot.pinnedShortcuts.some(sc => sc && sc.kind === 'file' && path.resolve(String(sc.target || '')) === resolvedHtml);
    if (!alreadyPinned && bot.pinnedShortcuts.length < 38) {
      bot.pinnedShortcuts.push({
        id: 'sc_handoff_' + safeProjectDirId(entry.projectId).slice(0, 24),
        kind: 'file',
        label: fitShortcutLabel(entry.name + ' · 交接页'),
        target: resolvedHtml,
        createdAt: Date.now()
      });
      bot.pinnedShortcutsRevision = (Number.isInteger(bot.pinnedShortcutsRevision) && bot.pinnedShortcutsRevision >= 0 ? bot.pinnedShortcutsRevision : 0) + 1;
    }
  }

  return bot;
}

module.exports = {
  buildProjectHandoffPack,
  writeProjectHandoffPack,
  deliverHandoffToBot,
  resolveSafeHandoffFile,
  safeProjectDirId,
  formatTokensHuman,
  formatHumanInterventions
};
