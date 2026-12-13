import assert from 'node:assert/strict'
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { createRequire, stripTypeScriptTypes } from 'node:module'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const websiteDir = resolve(scriptDir, '..')
const themeDir = resolve(websiteDir, '.vitepress/theme')
const showcaseSrcDir = resolve(websiteDir, 'public/images/showcase-20261118')
assert(process.env.OPENBOT_COMPARE_STANDALONE_DIR, 'Set OPENBOT_COMPARE_STANDALONE_DIR to a dedicated export directory')
const outDir = resolve(process.env.OPENBOT_COMPARE_STANDALONE_DIR)

const require = createRequire(import.meta.url)

async function loadThemeTsModules() {
  const dataPath = join(themeDir, 'compare-data.ts')
  const marksPath = join(themeDir, 'compare-marks.ts')
  try {
    const esbuild = require('esbuild')
    const resData = esbuild.buildSync({
      entryPoints: [dataPath],
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'neutral',
      logLevel: 'silent',
    })
    const resMarks = esbuild.buildSync({
      entryPoints: [marksPath],
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'neutral',
      logLevel: 'silent',
    })
    const dataMod = await import(
      'data:text/javascript;base64,' + Buffer.from(resData.outputFiles[0].text, 'utf8').toString('base64')
    )
    const marksMod = await import(
      'data:text/javascript;base64,' + Buffer.from(resMarks.outputFiles[0].text, 'utf8').toString('base64')
    )
    return { dataMod, marksMod }
  } catch {
    const rawDataJs = stripTypeScriptTypes(readFileSync(dataPath, 'utf8'), { mode: 'strip' })
    const dataUri =
      'data:text/javascript;base64,' + Buffer.from(rawDataJs, 'utf8').toString('base64')
    const rawMarksSource = readFileSync(marksPath, 'utf8').replace(
      /from\s+['"]\.\/compare-data['"]/g,
      `from ${JSON.stringify(dataUri)}`,
    )
    const rawMarksJs = stripTypeScriptTypes(rawMarksSource, { mode: 'strip' })
    const dataMod = await import(dataUri)
    const marksMod = await import(
      'data:text/javascript;base64,' + Buffer.from(rawMarksJs, 'utf8').toString('base64')
    )
    return { dataMod, marksMod }
  }
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function copyShowcaseAssets(gallery) {
  const assetsDir = join(outDir, 'assets')
  mkdirSync(assetsDir, { recursive: true })
  const copied = []
  for (const item of gallery) {
    const src = join(showcaseSrcDir, item.filename)
    const srcStat = lstatSync(src)
    assert(
      !srcStat.isSymbolicLink() && srcStat.isFile(),
      `Showcase source must be a regular non-symlink file: ${src}`,
    )
    const dest = join(assetsDir, item.filename)
    const destStat = lstatSync(dest, { throwIfNoEntry: false })
    if (destStat) {
      assert(!destStat.isDirectory(), `Asset destination must not be a directory: ${dest}`)
      unlinkSync(dest)
    }
    copyFileSync(src, dest)
    const finalStat = lstatSync(dest)
    assert(
      !finalStat.isSymbolicLink() && finalStat.isFile() && finalStat.nlink === 1,
      `Copied asset must be a regular file with nlink === 1: ${dest}`,
    )
    copied.push(item.filename)
  }
  return copied
}

function buildStandaloneCss() {
  const compareCss = readFileSync(join(themeDir, 'compare.css'), 'utf8')
  return `
:root {
  --vp-c-bg: #ffffff;
  --vp-c-bg-soft: #f6f6f7;
  --vp-c-bg-alt: #f6f6f7;
  --vp-c-divider: #e2e2e3;
  --vp-c-text-1: #18181b;
  --vp-c-text-2: #52525b;
  --vp-c-brand-1: #075bff;
  --vp-c-brand-2: #004cde;
  --vp-c-brand-3: #075bff;
  --vp-c-brand-soft: rgba(7, 91, 255, 0.08);
  --vp-font-family-base: "PingFang SC", "Hiragino Sans GB", "Noto Sans CJK SC", system-ui, -apple-system, sans-serif;
  --vp-font-family-mono: "SFMono-Regular", Consolas, "Liberation Mono", monospace;
}

html.dark {
  --vp-c-bg: #16181d;
  --vp-c-bg-soft: #1f2229;
  --vp-c-bg-alt: #1f2229;
  --vp-c-divider: #2d313b;
  --vp-c-text-1: #f4f4f5;
  --vp-c-text-2: #a1a1aa;
  --vp-c-brand-1: #8bb4ff;
  --vp-c-brand-2: #6d9fff;
  --vp-c-brand-3: #075bff;
  --vp-c-brand-soft: rgba(139, 180, 255, 0.14);
}

html, body {
  margin: 0;
  padding: 0;
  background: var(--vp-c-bg);
  color: var(--vp-c-text-1);
  font-family: var(--vp-font-family-base);
  -webkit-font-smoothing: antialiased;
}

.cmp-topbar {
  position: sticky;
  top: 0;
  z-index: 20;
  border-bottom: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
}

.cmp-topbar-inner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  width: min(1160px, calc(100% - 48px));
  min-height: 64px;
  margin: 0 auto;
}

.cmp-topbar-brand {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  color: var(--vp-c-text-1);
  font-size: 16px;
  font-weight: 700;
  text-decoration: none;
}

.cmp-topbar-actions {
  display: flex;
  align-items: center;
  gap: 14px;
}

.cmp-topbar-link {
  color: var(--vp-c-text-2);
  font-size: 14px;
  font-weight: 500;
  text-decoration: none;
  white-space: nowrap;
}

.cmp-topbar-link:hover,
.cmp-topbar-link[aria-current="page"] {
  color: var(--vp-c-brand-1);
}

.cmp-theme-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 36px;
  padding: 6px 12px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 8px;
  background: var(--vp-c-bg-soft);
  color: var(--vp-c-text-1);
  font-family: inherit;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}

.cmp-theme-btn:hover {
  border-color: var(--vp-c-brand-1);
}

.cmp-theme-btn:focus-visible,
.cmp-topbar a:focus-visible {
  outline: 2px solid var(--vp-c-brand-1);
  outline-offset: 2px;
}

.cmp-standalone-footer {
  border-top: 1px solid var(--vp-c-divider);
  padding: 28px 0;
  color: var(--vp-c-text-2);
  font-size: 13.5px;
}

.cmp-standalone-footer-inner {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  width: min(1160px, calc(100% - 48px));
  margin: 0 auto;
}

.cmp-standalone-footer a {
  color: var(--vp-c-brand-1);
  text-decoration: none;
}

.cmp-standalone-footer a:hover {
  text-decoration: underline;
}

@media (max-width: 760px) {
  .cmp-topbar-inner,
  .cmp-standalone-footer-inner {
    width: calc(100% - 32px);
  }
}

${compareCss}
`
}

function renderHead({ title, description, css }) {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(title)} | Bot Studio</title>
  <meta name="description" content="${escapeHtml(description)}">
  <script>
    (function () {
      try {
        var saved = localStorage.getItem('botstudio-compare-theme');
        var dark = saved ? saved === 'dark' : window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
        if (dark) document.documentElement.classList.add('dark');
      } catch (e) {}
    })();
  </script>
  <style>${css}</style>
</head>`
}

function renderTopbar({ renderCmpMarkSvg, homeHref, roundupHref, current }) {
  return `<header class="cmp-topbar">
  <div class="cmp-topbar-inner">
    <a class="cmp-topbar-brand" href="${escapeHtml(homeHref)}">
      ${renderCmpMarkSvg('bot-studio', 30)}
      <span>Bot Studio · 产品对比</span>
    </a>
    <nav class="cmp-topbar-actions" aria-label="对比导航">
      <a class="cmp-topbar-link" href="${escapeHtml(homeHref)}"${current === 'hub' ? ' aria-current="page"' : ''}>对比中心</a>
      <a class="cmp-topbar-link" href="${escapeHtml(roundupHref)}"${current === 'roundup' ? ' aria-current="page"' : ''}>2026 横评</a>
      <button type="button" id="cmp-theme-toggle" class="cmp-theme-btn" aria-pressed="false">切换主题</button>
    </nav>
  </div>
</header>`
}

function renderFooter(homeHref, roundupHref) {
  return `<footer class="cmp-standalone-footer">
  <div class="cmp-standalone-footer-inner">
    <span>Bot Studio · 多伙伴桌面工作台</span>
    <span><a href="${escapeHtml(homeHref)}">返回对比中心</a> · <a href="${escapeHtml(roundupHref)}">9 款产品横评</a></span>
  </div>
</footer>`
}

function renderThemeScript() {
  return `<script>
(function () {
  var btn = document.getElementById('cmp-theme-toggle');
  if (!btn) return;
  function syncLabel() {
    var dark = document.documentElement.classList.contains('dark');
    btn.setAttribute('aria-pressed', dark ? 'true' : 'false');
    btn.textContent = dark ? '浅色模式' : '深色模式';
  }
  syncLabel();
  btn.addEventListener('click', function () {
    var nextDark = !document.documentElement.classList.contains('dark');
    document.documentElement.classList.toggle('dark', nextDark);
    try { localStorage.setItem('botstudio-compare-theme', nextDark ? 'dark' : 'light'); } catch (e) {}
    syncLabel();
  });
})();
</script>`
}

function renderHubHtml({ dataMod, marksMod, css }) {
  const { COMPARE_HUB_META, COMPARE_HUB_TABS, SHOWCASE_GALLERY, getHubArticles } = dataMod
  const { renderCmpMarkSvg } = marksMod
  const { spotlight, duels } = getHubArticles()
  const roundupMarks = [
    'bot-studio',
    'claude-code',
    'codex',
    'cursor',
    'antigravity',
    'devin',
    'manus',
    'openclaw',
    'hermes',
  ]

  const tabsHtml = COMPARE_HUB_TABS.map(
    (tab, idx) =>
      `<button type="button" role="tab" id="cmp-tab-${escapeHtml(tab.id)}" class="cmp-tab" data-category="${escapeHtml(tab.id)}" aria-selected="${idx === 0 ? 'true' : 'false'}" tabindex="${idx === 0 ? '0' : '-1'}">${escapeHtml(tab.label)}</button>`,
  ).join('')

  const spotlightHtml = `<article class="cmp-spotlight-card" data-card-category="${escapeHtml(spotlight.category)}">
  <div class="cmp-art cmp-art--brand cmp-spotlight-art" aria-hidden="true">
    <div class="cmp-lockup-cluster">${roundupMarks.map(m => renderCmpMarkSvg(m, 36)).join('')}</div>
  </div>
  <div class="cmp-spotlight-body">
    <span class="cmp-cat-tag">${escapeHtml(spotlight.categoryLabel)}</span>
    <h2 class="cmp-card-title cmp-spotlight-title"><a class="cmp-card-heading-link" href="./${escapeHtml(spotlight.slug)}/index.html">${escapeHtml(spotlight.cardTitle)}</a></h2>
    <p class="cmp-card-summary">${escapeHtml(spotlight.cardSummary)}</p>
    <a class="cmp-read-link" href="./${escapeHtml(spotlight.slug)}/index.html"><span>阅读完整横评</span><span aria-hidden="true">→</span></a>
  </div>
</article>`

  const duelsHtml = duels
    .map(
      item => `<article class="cmp-duel-card" data-card-category="${escapeHtml(item.category)}">
  <div class="cmp-art cmp-art--${escapeHtml(item.gradientTone)}" aria-hidden="true">
    <div class="cmp-lockup-pill">
      ${renderCmpMarkSvg(item.sides.a.mark, 36)}
      <span class="cmp-vs-chip">VS</span>
      ${item.sides.b ? renderCmpMarkSvg(item.sides.b.mark, 36) : ''}
    </div>
  </div>
  <div class="cmp-duel-body">
    <span class="cmp-cat-tag">${escapeHtml(item.categoryLabel)}</span>
    <h2 class="cmp-card-title"><a class="cmp-card-heading-link" href="./${escapeHtml(item.slug)}/index.html">${escapeHtml(item.cardTitle)}</a></h2>
    <p class="cmp-card-summary">${escapeHtml(item.cardSummary)}</p>
    <a class="cmp-read-link" href="./${escapeHtml(item.slug)}/index.html"><span>阅读完整对比</span><span aria-hidden="true">→</span></a>
  </div>
</article>`,
    )
    .join('')

  const galleryHtml = SHOWCASE_GALLERY.map(
    shot => `<figure class="cmp-gallery-card">
  <div class="cmp-gallery-frame"><img src="./assets/${escapeHtml(shot.filename)}" alt="${escapeHtml(shot.alt)}" width="1440" height="900"></div>
  <figcaption class="cmp-gallery-caption"><strong>${escapeHtml(shot.title)}</strong><span>${escapeHtml(shot.caption)}</span></figcaption>
</figure>`,
  ).join('')

  const tabsScript = `<script>
(function () {
  var tablist = document.querySelector('.cmp-tablist');
  var panel = document.getElementById('cmp-hub-panel');
  if (!tablist || !panel) return;
  var tabs = Array.prototype.slice.call(tablist.querySelectorAll('[role="tab"]'));
  var cards = Array.prototype.slice.call(panel.querySelectorAll('[data-card-category]'));
  var grid = panel.querySelector('.cmp-card-grid');
  function activate(cat, focusTab) {
    tabs.forEach(function (tab) {
      var selected = tab.getAttribute('data-category') === cat;
      tab.setAttribute('aria-selected', selected ? 'true' : 'false');
      tab.setAttribute('tabindex', selected ? '0' : '-1');
      if (selected) {
        panel.setAttribute('aria-labelledby', tab.id);
        tab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        if (focusTab) tab.focus();
      }
    });
    var visibleDuels = 0;
    cards.forEach(function (card) {
      var match = cat === 'all' || card.getAttribute('data-card-category') === cat;
      card.hidden = !match;
      card.style.display = match ? '' : 'none';
      if (match && card.classList.contains('cmp-duel-card')) visibleDuels++;
    });
    if (grid) {
      grid.hidden = visibleDuels === 0;
      grid.style.display = visibleDuels === 0 ? 'none' : '';
    }
  }
  tabs.forEach(function (tab) {
    tab.addEventListener('click', function () {
      activate(tab.getAttribute('data-category'), false);
    });
  });
  tablist.addEventListener('keydown', function (ev) {
    if (ev.isComposing || ev.keyCode === 229 || ev.altKey || ev.ctrlKey || ev.metaKey) return;
    var currentIdx = tabs.findIndex(function (t) { return t.getAttribute('aria-selected') === 'true'; });
    if (currentIdx < 0) return;
    var nextIdx = -1;
    if (ev.key === 'ArrowRight') nextIdx = (currentIdx + 1) % tabs.length;
    else if (ev.key === 'ArrowLeft') nextIdx = (currentIdx - 1 + tabs.length) % tabs.length;
    else if (ev.key === 'Home') nextIdx = 0;
    else if (ev.key === 'End') nextIdx = tabs.length - 1;
    if (nextIdx >= 0) {
      ev.preventDefault();
      activate(tabs[nextIdx].getAttribute('data-category'), true);
    }
  });
})();
</script>`

  return `${renderHead({
    title: '产品对比中心',
    description: COMPARE_HUB_META.standfirst,
    css,
  })}
<body>
${renderTopbar({ renderCmpMarkSvg, homeHref: './index.html', roundupHref: './best-ai-agent-apps/index.html', current: 'hub' })}
<main class="cmp-page cmp-hub">
  <section class="cmp-hero" aria-labelledby="cmp-hub-title">
    <div class="cmp-hero-grid" aria-hidden="true"></div>
    <div class="cmp-container cmp-hero-inner">
      <p class="cmp-eyebrow">${escapeHtml(COMPARE_HUB_META.eyebrow)}</p>
      <h1 id="cmp-hub-title" class="cmp-h1">${escapeHtml(COMPARE_HUB_META.title)}</h1>
      <p class="cmp-lead">${escapeHtml(COMPARE_HUB_META.standfirst)}</p>
    </div>
  </section>

  <section class="cmp-container cmp-hub-catalog" aria-label="产品对比目录">
    <div class="cmp-tablist" role="tablist" aria-label="对比分类筛选">${tabsHtml}</div>
    <div id="cmp-hub-panel" class="cmp-hub-panel" role="tabpanel" aria-labelledby="cmp-tab-all">
      ${spotlightHtml}
      <div class="cmp-card-grid">${duelsHtml}</div>
    </div>
  </section>

  <section class="cmp-container cmp-section" aria-labelledby="cmp-showcase-title">
    <div class="cmp-section-head">
      <h2 id="cmp-showcase-title" class="cmp-h2">${escapeHtml(COMPARE_HUB_META.showcaseHeading)}</h2>
      <p class="cmp-section-lead">${escapeHtml(COMPARE_HUB_META.showcaseLead)}</p>
    </div>
    <div class="cmp-gallery-grid">${galleryHtml}</div>
  </section>

  <section class="cmp-container cmp-cta-band" aria-labelledby="cmp-hub-cta-title">
    <div class="cmp-cta-copy">
      <h2 id="cmp-hub-cta-title" class="cmp-h2">${escapeHtml(COMPARE_HUB_META.closingHeading)}</h2>
      <p>${escapeHtml(COMPARE_HUB_META.closingBody)}</p>
    </div>
    <a class="cmp-cta-btn" href="./best-ai-agent-apps/index.html"><span>查看 9 款产品完整横评</span><span aria-hidden="true">→</span></a>
  </section>
</main>
${renderFooter('./index.html', './best-ai-agent-apps/index.html')}
${renderThemeScript()}
${tabsScript}
</body>
</html>
`
}

function renderCheckBadge() {
  return `<span class="cmp-adv-badge" title="此项更占优"><svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M3.5 8.5 6.5 11.5 12.5 4.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg><span class="cmp-sr-only">占优：</span></span>`
}

function renderArticleHtml({ article, dataMod, marksMod, css }) {
  const { COMPARE_HUB_META, SHOWCASE_GALLERY, getCompareArticle } = dataMod
  const { renderCmpMarkSvg } = marksMod
  const isRoundup = article.kind === 'roundup'
  const isMatchup = article.kind === 'matchup'
  const roundupMarks = [
    'bot-studio',
    'claude-code',
    'codex',
    'cursor',
    'antigravity',
    'devin',
    'manus',
    'openclaw',
    'hermes',
  ]

  const heroStageHtml = isRoundup
    ? `<div class="cmp-lockup-cluster cmp-lockup-cluster--stage">${roundupMarks.map(m => renderCmpMarkSvg(m, 40)).join('')}</div>`
    : `<div class="cmp-stage-duel">
        <div class="cmp-stage-side">${renderCmpMarkSvg(article.sides.a.mark, 44)}<span class="cmp-stage-name">${escapeHtml(article.sides.a.name)}</span><span class="cmp-stage-tag">${escapeHtml(article.sides.a.tagline)}</span></div>
        <span class="cmp-vs-chip cmp-vs-chip--lg">VS</span>
        ${article.sides.b ? `<div class="cmp-stage-side">${renderCmpMarkSvg(article.sides.b.mark, 44)}<span class="cmp-stage-name">${escapeHtml(article.sides.b.name)}</span><span class="cmp-stage-tag">${escapeHtml(article.sides.b.tagline)}</span></div>` : ''}
      </div>`

  const plansHtml = article.plansNote
    ? `<section class="cmp-container cmp-section" aria-labelledby="cmp-plans-title">
        <div class="cmp-plans-box">
          <h2 id="cmp-plans-title" class="cmp-h2">${escapeHtml(article.plansNote.heading)}</h2>
          <div class="cmp-plans-grid">
            <div class="cmp-plans-col"><h3>${isMatchup ? '共同配合与订阅方式' : 'Bot Studio 的订阅策略'}</h3><p>${escapeHtml(article.plansNote.lead)}</p></div>
            <div class="cmp-plans-col"><h3>${isMatchup ? '接入 Bot Studio 协同' : `${escapeHtml(article.sides.b?.name || '对比产品')} 的计费方式`}</h3><p>${escapeHtml(article.plansNote.rivalPolicy)}</p></div>
          </div>
        </div>
      </section>`
    : ''

  const tableHtml = isRoundup
    ? `<table class="cmp-table cmp-table--roundup">
        <caption class="cmp-sr-only">${escapeHtml(article.title)} 核心矩阵</caption>
        <thead><tr><th scope="col">产品</th><th scope="col">最适合什么场景</th><th scope="col">运行位置与订阅策略</th></tr></thead>
        <tbody>${article.matrixRows
          .map(
            r =>
              `<tr><th scope="row">${escapeHtml(r.dimension)}</th><td>${escapeHtml(r.sideA)}</td><td>${escapeHtml(r.sideB)}</td></tr>`,
          )
          .join('')}</tbody>
      </table>`
    : `<table class="cmp-table">
        <caption class="cmp-sr-only">${escapeHtml(article.sides.a.name)} 与 ${escapeHtml(article.sides.b?.name || '')} 核心差异对照表</caption>
        <thead><tr><th scope="col">对比维度</th><th scope="col"${!isMatchup ? ' class="cmp-col-highlight"' : ''}>${escapeHtml(article.sides.a.name)}</th><th scope="col">${escapeHtml(article.sides.b?.name || '')}</th></tr></thead>
        <tbody>${article.matrixRows
          .map(
            r =>
              `<tr><th scope="row">${escapeHtml(r.dimension)}</th><td${!isMatchup ? ' class="cmp-col-highlight"' : ''}>${r.advantage === 'a' ? renderCheckBadge() : ''}<span>${escapeHtml(r.sideA)}</span></td><td>${r.advantage === 'b' ? renderCheckBadge() : ''}<span>${escapeHtml(r.sideB)}</span></td></tr>`,
          )
          .join('')}</tbody>
      </table>`

  const breakdownsHtml = article.roundupBreakdowns?.length
    ? `<section class="cmp-container cmp-section" aria-labelledby="cmp-breakdowns-title">
        <div class="cmp-section-head"><h2 id="cmp-breakdowns-title" class="cmp-h2">三类订阅与架构路线拆解</h2></div>
        <div class="cmp-breakdown-grid">${article.roundupBreakdowns
          .map(
            c =>
              `<div class="cmp-breakdown-card"><h3>${escapeHtml(c.title)}</h3><p class="cmp-breakdown-tools">${escapeHtml(c.tools)}</p><p>${escapeHtml(c.summary)}</p></div>`,
          )
          .join('')}</div>
      </section>`
    : ''

  const entriesHtml = article.roundupEntries?.length
    ? `<section class="cmp-container cmp-section" aria-labelledby="cmp-entries-title">
        <div class="cmp-section-head"><h2 id="cmp-entries-title" class="cmp-h2">9 款产品逐一实测评价</h2></div>
        <ol class="cmp-roundup-list">${article.roundupEntries
          .map(
            e => `<li class="cmp-roundup-item">
            <div class="cmp-roundup-head">
              <div class="cmp-roundup-title-group"><span class="cmp-rank-num">${e.rank}</span>${renderCmpMarkSvg(e.mark, 36)}<h3 id="cmp-entry-${escapeHtml(e.mark)}">${escapeHtml(e.name)}</h3></div>
              ${e.compareSlug ? `<a class="cmp-pill-link" href="../${escapeHtml(e.compareSlug)}/index.html">查看 1v1 深度对比 →</a>` : ''}
            </div>
            <dl class="cmp-roundup-specs">
              <div><dt>最适合</dt><dd>${escapeHtml(e.bestFor)}</dd></div>
              <div><dt>运行位置</dt><dd>${escapeHtml(e.runsOn)}</dd></div>
              <div><dt>模型与订阅</dt><dd>${escapeHtml(e.models)}</dd></div>
              <div><dt>费用方式</dt><dd>${escapeHtml(e.pricing)}</dd></div>
            </dl>
            <p class="cmp-roundup-summary">${escapeHtml(e.summary)}</p>
          </li>`,
          )
          .join('')}</ol>
      </section>`
    : ''

  const topicsHtml = article.topics
    .map(
      t => `<section class="cmp-topic-block">
      <h3 id="cmp-topic-${t.index}">${escapeHtml(t.title)}</h3>
      <div class="cmp-topic-grid">
        <div class="cmp-topic-card${!isMatchup && !isRoundup ? ' cmp-topic-card--highlight' : ''}"><h4>${escapeHtml(t.leftName)}</h4><p>${escapeHtml(t.leftBody)}</p></div>
        <div class="cmp-topic-card"><h4>${escapeHtml(t.rightName)}</h4><p>${escapeHtml(t.rightBody)}</p></div>
      </div>
    </section>`,
    )
    .join('')

  const synergyHtml = article.synergyNote
    ? `<div class="cmp-synergy-box"><h3 id="cmp-synergy">两者都能在 Bot Studio 中一起用</h3><p>${escapeHtml(article.synergyNote)}</p></div>`
    : ''

  const galleryHtml = isRoundup
    ? `<section class="cmp-container cmp-section" aria-labelledby="cmp-article-gallery-title">
        <div class="cmp-section-head"><h2 id="cmp-article-gallery-title" class="cmp-h2">${escapeHtml(COMPARE_HUB_META.showcaseHeading)}</h2></div>
        <div class="cmp-gallery-grid">${SHOWCASE_GALLERY.map(
          shot => `<figure class="cmp-gallery-card">
            <div class="cmp-gallery-frame"><img src="../assets/${escapeHtml(shot.filename)}" alt="${escapeHtml(shot.alt)}" width="1440" height="900"></div>
            <figcaption class="cmp-gallery-caption"><strong>${escapeHtml(shot.title)}</strong><span>${escapeHtml(shot.caption)}</span></figcaption>
          </figure>`,
        ).join('')}</div>
      </section>`
    : ''

  const faqHtml = article.faqs
    .map(
      f => `<details class="cmp-faq-item">
      <summary class="cmp-faq-q"><span>${escapeHtml(f.question)}</span><span class="cmp-faq-chevron" aria-hidden="true"></span></summary>
      <div class="cmp-faq-a"><p>${escapeHtml(f.answer)}</p></div>
    </details>`,
    )
    .join('')

  const related = article.relatedSlugs.map(s => getCompareArticle(s)).filter(Boolean)
  const relatedHtml = related.length
    ? `<section class="cmp-container cmp-section" aria-labelledby="cmp-related-title">
        <div class="cmp-section-head"><h2 id="cmp-related-title" class="cmp-h2">继续阅读更多对比</h2></div>
        <div class="cmp-related-grid">${related
          .map(
            rel => `<a class="cmp-related-card" href="../${escapeHtml(rel.slug)}/index.html"><span class="cmp-cat-tag">${escapeHtml(rel.categoryLabel)}</span><strong>${escapeHtml(rel.cardTitle)}</strong><span class="cmp-read-link">阅读对比 →</span></a>`,
          )
          .join('')}</div>
      </section>`
    : ''

  return `${renderHead({
    title: article.title,
    description: article.description,
    css,
  })}
<body>
${renderTopbar({
  renderCmpMarkSvg,
  homeHref: '../index.html',
  roundupHref: '../best-ai-agent-apps/index.html',
  current: isRoundup ? 'roundup' : 'article',
})}
<article class="cmp-page cmp-article">
  <header class="cmp-hero cmp-hero--article">
    <div class="cmp-hero-grid" aria-hidden="true"></div>
    <div class="cmp-container cmp-article-hero-grid">
      <div class="cmp-article-hero-copy">
        <nav class="cmp-breadcrumb" aria-label="面包屑导航"><a href="../index.html">← 返回产品对比中心</a></nav>
        <p class="cmp-eyebrow">${escapeHtml(article.eyebrow)} · ${escapeHtml(article.categoryLabel)}</p>
        <h1 id="cmp-article-title" class="cmp-h1">${escapeHtml(article.title)}</h1>
        <p class="cmp-lead">${escapeHtml(article.standfirst)}</p>
        <p class="cmp-meta-date">核对日期：${escapeHtml(article.checkedDate)}</p>
      </div>
      <div class="cmp-art cmp-hero-stage cmp-art--${escapeHtml(article.gradientTone)}" aria-hidden="true">${heroStageHtml}</div>
    </div>
  </header>

  <section class="cmp-container cmp-section" aria-labelledby="cmp-short-answer">
    <div class="cmp-answer-box">
      <h2 id="cmp-short-answer" class="cmp-answer-label">一句话结论</h2>
      <p class="cmp-answer-text">${escapeHtml(article.shortAnswer)}</p>
      ${article.disclosure ? `<p class="cmp-disclosure">${escapeHtml(article.disclosure)}</p>` : ''}
    </div>
    <div class="cmp-decision-grid">
      <div class="cmp-decision-card cmp-decision-card--a">
        <h3>${escapeHtml(article.chooseA.heading)}</h3>
        <ul>${article.chooseA.bullets.map(b => `<li>${escapeHtml(b)}</li>`).join('')}</ul>
      </div>
      ${article.chooseB ? `<div class="cmp-decision-card cmp-decision-card--b"><h3>${escapeHtml(article.chooseB.heading)}</h3><ul>${article.chooseB.bullets.map(b => `<li>${escapeHtml(b)}</li>`).join('')}</ul></div>` : ''}
    </div>
  </section>

  ${plansHtml}

  <section class="cmp-container cmp-section" aria-labelledby="cmp-matrix-title">
    <div class="cmp-section-head">
      <h2 id="cmp-matrix-title" class="cmp-h2">核心差异一览</h2>
      <p class="cmp-section-lead">${escapeHtml(article.matrixIntro)}</p>
    </div>
    <div class="cmp-table-wrap" tabindex="0" role="region" aria-labelledby="cmp-matrix-title">${tableHtml}</div>
  </section>

  ${breakdownsHtml}
  ${entriesHtml}

  <section class="cmp-container cmp-section" aria-labelledby="cmp-topics-title">
    <div class="cmp-section-head"><h2 id="cmp-topics-title" class="cmp-h2">五大维度深度对比</h2></div>
    <div class="cmp-topics-list">${topicsHtml}</div>
    ${synergyHtml}
  </section>

  ${galleryHtml}

  <section class="cmp-container cmp-section" aria-labelledby="cmp-faq-title">
    <div class="cmp-section-head"><h2 id="cmp-faq-title" class="cmp-h2">常见问题</h2></div>
    <div class="cmp-faq-list">${faqHtml}</div>
  </section>

  ${relatedHtml}

  <section class="cmp-container cmp-cta-band" aria-labelledby="cmp-article-cta-title">
    <div class="cmp-cta-copy">
      <h2 id="cmp-article-cta-title" class="cmp-h2">${escapeHtml(COMPARE_HUB_META.closingHeading)}</h2>
      <p>${escapeHtml(COMPARE_HUB_META.closingBody)}</p>
    </div>
    <a class="cmp-cta-btn" href="../index.html"><span>返回产品对比中心</span><span aria-hidden="true">→</span></a>
  </section>
</article>
${renderFooter('../index.html', '../best-ai-agent-apps/index.html')}
${renderThemeScript()}
</body>
</html>
`
}

function verifyStandaloneOutput(htmlFiles, copiedAssets) {
  const banned = /兜底|Dual-Auto|双 Auto|harzva|Grok Bot|KBot|openbot\.run|by dsh complete|SMART_RESCUED_OK|fonts\.googleapis\.com|fonts\.gstatic\.com|\bbot_[a-z0-9_]+|\bbsvc_[a-z0-9_]+/i
  for (const filename of copiedAssets) {
    const p = join(outDir, 'assets', filename)
    const st = lstatSync(p)
    assert(!st.isSymbolicLink() && st.isFile() && st.nlink === 1, `Bad asset file: ${p}`)
  }
  for (const file of htmlFiles) {
    const html = readFileSync(file, 'utf8')
    assert(html.includes('Bot Studio'), `Missing Bot Studio title in ${file}`)
    const hit = banned.exec(html)
    assert(!hit, `Forbidden term "${hit?.[0]}" found in ${file}`)
    for (const match of html.matchAll(/\b(?:href|src)=["']([^"']+)["']/g)) {
      const val = match[1]
      if (/^(?:https?:|mailto:|tel:|data:|#)/.test(val)) continue
      const target = resolve(dirname(file), val.split(/[?#]/)[0])
      assert(target === outDir || target.startsWith(outDir + sep), `Link escapes standalone outDir in ${file}: ${val}`)
      assert(existsSync(target) && lstatSync(target).isFile(), `Missing standalone target in ${file}: ${val}`)
    }
  }
}

async function main() {
  const { dataMod, marksMod } = await loadThemeTsModules()
  mkdirSync(outDir, { recursive: true })
  const css = buildStandaloneCss()
  const copiedAssets = copyShowcaseAssets(dataMod.SHOWCASE_GALLERY)
  const htmlFiles = []

  const hubPath = join(outDir, 'index.html')
  writeFileSync(hubPath, renderHubHtml({ dataMod, marksMod, css }), 'utf8')
  htmlFiles.push(hubPath)

  for (const article of dataMod.COMPARE_ARTICLES) {
    const slugDir = join(outDir, article.slug)
    mkdirSync(slugDir, { recursive: true })
    const filePath = join(slugDir, 'index.html')
    writeFileSync(filePath, renderArticleHtml({ article, dataMod, marksMod, css }), 'utf8')
    htmlFiles.push(filePath)
  }

  verifyStandaloneOutput(htmlFiles, copiedAssets)
  console.log(
    JSON.stringify(
      {
        ok: true,
        outDir,
        htmlPages: htmlFiles.length,
        assets: copiedAssets.length,
      },
      null,
      2,
    ),
  )
}

main().catch(err => {
  console.error(err.stack || err.message)
  process.exit(1)
})
