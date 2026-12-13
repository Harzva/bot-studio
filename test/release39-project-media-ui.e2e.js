'use strict';

// Exercises the production Project Media renderer with an in-memory contribution
// bridge, then opens the generated self-contained snapshot template offline.
// It never starts the plugin worker or registers a real HarvisBar extension.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright-core');

const repo = path.resolve(__dirname, '..');
const evidence = path.resolve(process.env.OPENBOT_UI_EVIDENCE || '');
assert(evidence && path.isAbsolute(evidence), 'OPENBOT_UI_EVIDENCE must be an absolute evidence directory');
fs.mkdirSync(evidence, { recursive: true, mode: 0o700 });
const taskTemp = path.join(evidence, 'tmp');
fs.mkdirSync(taskTemp, { recursive: true, mode: 0o700 });
process.env.TMPDIR = taskTemp;
const screenshots = [];
const checks = [];
const errors = [];
const externalRequests = [];
const pluginJs = path.join(repo, 'renderer/openbot-desktop-plugins.js');
const pluginCss = fs.readFileSync(path.join(repo, 'renderer/openbot-desktop-plugins.css'), 'utf8');
const buttonsCss = fs.readFileSync(path.join(repo, 'renderer/openbot-buttons.css'), 'utf8');
const workbenchTemplate = fs.readFileSync(path.join(repo, 'plugins/project-media/workbench.html'), 'utf8');
const report = { scope: 'production renderer component and offline template; synthetic bridge only', checks, screenshots, errors, externalRequests };
const check = (name, condition, detail) => {
  assert.ok(condition, name + (detail ? ': ' + JSON.stringify(detail) : ''));
  checks.push({ name, detail: detail || null });
  console.log('PASS ' + name);
};
const shot = async (page, name) => {
  const file = path.join(evidence, name + '.png');
  await page.screenshot({ path: file, fullPage: true });
  screenshots.push(path.basename(file));
};
const copy = value => JSON.parse(JSON.stringify(value));
const colorRgb = value => {
  if (/^#[0-9a-f]{6}$/i.test(value)) return value.match(/[0-9a-f]{2}/gi).map(part => parseInt(part, 16));
  const match = value.match(/\d+/g);
  return match ? match.slice(0, 3).map(Number) : null;
};
const contrastRatio = (foreground, background) => {
  const luminance = rgb => {
    const channels = rgb.map(value => value / 255).map(value => value <= 0.04045 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2));
    return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  };
  const a = colorRgb(foreground), b = colorRgb(background);
  if (!a || !b) return 0;
  const values = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (values[0] + 0.05) / (values[1] + 0.05);
};
const fixtureAssets = [
  { id: 'asset-1', name: '海边成片.mp4', kind: 'video', group: '成片', source: 'OpenBot SSD', folder: 'exports', size: 14680064 },
  { id: 'asset-2', name: '封面草图.webp', kind: 'image', group: '参考片', source: 'OpenBot SSD', folder: 'references/covers', size: 382104 },
  { id: 'asset-3', name: '旁白参考.m4a', kind: 'audio', group: '工程素材', source: 'Project Media', folder: 'audio', size: 1234567 }
];
const smallWebp = 'data:image/webp;base64,UklGRtgAAABXRUJQVlA4IMwAAADQCACdASpgAEAAPl0okEUjoqGYpAA4BcSgDRfiZCAvAHoA/gFx/84BwAHlHfuB8AH6qgoOvb9jMU0lgAJb+UeX59mbi/5VIOZxEISyVSyAAP7tjm7/8Wh/bz/g1tOn7b/Ae/5YR2eOknDpMfZPDC695/FUipxaaN3+4q2SfVnjr/+hRf6Mef2KKr2owpE1w1+weJSDqO+Val0XbE62rnU41neAaPyvFbs0L0J1qHru/7r0BgktQQ82YWeBGn7IkLQ3qGgR2QF91oAAAAA=';

async function exerciseRenderer(browser, language, viewport, scheme, rendererPath = pluginJs, genericPanel = false, hasTouch = false) {
  const page = await browser.newPage({ viewport, colorScheme: scheme, reducedMotion: 'reduce', hasTouch });
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => errors.push(String(error)));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  await page.route(/^https?:/, route => { externalRequests.push(route.request().url()); return route.abort(); });
  await page.setContent('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>:root{color-scheme:light dark;--bg:#fff;--bg-panel:#fafafa;--bg-hover:#e9e9ed;--border-soft:#e0e0e5;--text:#222226;--text-2:#51515a;--text-3:#686871;--settings-muted:#686871;--settings-line:#e0e0e5;--settings-control:#fff;--settings-surface:#fff;--settings-selected:#e9e9ed;--mac-control:#fff;--mac-inset:#f0f0f3;--accent:#0866d5;--danger:#bd332c;--ok:#237344}@media(prefers-color-scheme:dark){:root:not([data-theme=light]){--bg:#1e1e20;--bg-panel:#252527;--bg-hover:#353538;--border-soft:#3b3b40;--text:#f1f1f3;--text-2:#c4c4cc;--text-3:#aaaab4;--settings-muted:#aaaab4;--settings-line:#3b3b40;--settings-control:#353538;--settings-surface:#252527;--settings-selected:#353538;--mac-control:#353538;--mac-inset:#2c2c30;--accent:#8dbaff;--danger:#ff9d94;--ok:#87d6aa}}:root[data-theme=dark]{--bg:#1e1e20;--bg-panel:#252527;--bg-hover:#353538;--border-soft:#3b3b40;--text:#f1f1f3;--text-2:#c4c4cc;--text-3:#aaaab4;--settings-muted:#aaaab4;--settings-line:#3b3b40;--settings-control:#353538;--settings-surface:#252527;--settings-selected:#353538;--mac-control:#353538;--mac-inset:#2c2c30;--accent:#8dbaff;--danger:#ff9d94;--ok:#87d6aa}body{margin:0;background:var(--bg);color:var(--text);font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}.shell{width:min(980px,100%);margin:0 auto;padding:26px 30px}.apps-card{min-width:0;padding:0 22px 22px}h1{font-size:18px}.btn{font:inherit;color:var(--text);background:transparent;cursor:pointer}.btn.primary{background:#0866d5;color:#fff}</style></head><body><main class="shell"><h1>应用连接</h1><section id="set-panel-apps"><article class="apps-card" id="desktop-plugin-manager-section"><div id="desktop-plugins-root"></div></article></section></main></body></html>');
  await page.addStyleTag({ content: buttonsCss });
  await page.addStyleTag({ content: pluginCss });
  await page.evaluate(({ language }) => {
    const contributions = ['projects', 'browse', 'preview', 'export', 'workbench'].map(action => ({
      pluginId: 'project-media', id: 'project-media.' + action,
      title: action, description: '', kind: 'actions', input: { type: 'object' }, capabilities: ['project-media.' + action]
    }));
    const plugin = { id: 'project-media', name: 'Project Media', installed: true, version: '0.1.1', availableVersion: '0.1.1',
      previousVersion: null, enabled: true, enabledIntent: true, safeMode: false,
      capabilities: ['project-media.browse', 'project-media.preview', 'project-media.export', 'project-media.workbench'],
      busy: false, changing: false, state: 'enabled', updateAvailable: false, error: null, bytes: 0, totalBytes: 0 };
    const fixture = window.__fixture = { plugin, contributions, requests: [], failNext: false, deferNext: false,
      pendingReject: null, abortCount: 0 };
    window.OpenBotI18n = { ready: Promise.resolve(), t: (zh, en, params) => {
      let value = language === 'en' ? en : zh;
      Object.keys(params || {}).forEach(key => { value = value.replaceAll('{' + key + '}', String(params[key])); });
      return value;
    } };
    window.OpenBotN8nWorkflows = { close() {} };
    window.grokbot = {
      isDesktop: true, uiLanguage: language,
      desktopPluginAction: async request => ({ ok: true, hostApi: '1.2.0', revision: 1, refreshError: '', plugins: [fixture.plugin] }),
      desktopPluginContribution: async request => {
        const input = request && request.input || {};
        fixture.requests.push({ action: request.action, input: JSON.parse(JSON.stringify(input)) });
        if (request.action === 'list') return { ok: true, contributions: fixture.contributions, bots: [{ id: 'bot-demo', name: '工作室助手' }] };
        if (request.action === 'abort-view') {
          fixture.abortCount++;
          if (fixture.pendingReject) {
            const reject = fixture.pendingReject; fixture.pendingReject = null;
            const error = new Error('VIEW_CLOSED_ABORTED'); error.code = 'VIEW_CLOSED_ABORTED'; reject(error);
          }
          return { ok: true };
        }
        if (request.action !== 'invoke') return { ok: true };
        if (fixture.deferNext) {
          fixture.deferNext = false;
          return new Promise((resolve, reject) => { fixture.pendingReject = reject; });
        }
        if (fixture.failNext) { fixture.failNext = false; return { ok: false, message: '授权已取消，素材未读取' }; }
        if (input.contributionId === 'project-media.projects') return { ok: true, result: { projects: [{ id: 'project-demo', title: '海边短片项目', roots: 2 }] } };
        if (input.contributionId === 'project-media.browse') return { ok: true, result: {
          assets: JSON.parse(JSON.stringify(fixture.assets)), counts: { image: 1, video: 1, audio: 1 }, matching: 3,
          nextOffset: null, projectId: 'project-demo', revision: 7
        } };
        if (input.contributionId === 'project-media.preview') return { ok: true, result: { id: input.input.id, name: '海边成片.mp4', handedOff: true } };
        if (input.contributionId === 'project-media.export') return { ok: true, result: { status: 'saved', name: input.input.mode === 'poster' ? 'cover.webp' : 'video.mp4', sha256: 'a'.repeat(64), bytes: 1234 } };
        if (input.contributionId === 'project-media.workbench') return { ok: true, result: input.input.target === 'html'
          ? { status: 'saved', name: 'project-media.html', sha256: 'b'.repeat(64), bytes: 1234 }
          : { status: 'registered', extensionId: 'project-media.snapshot' } };
        return { ok: false, message: '未知操作' };
      },
      openScreenEngineAction: async () => ({ ok: true, status: { installed: false, version: null, availableVersion: null,
        latestVersion: null, previousVersion: null, busy: false, modelReady: false, updateReviewed: false, updateReason: '' } }),
      openScreenVideoAction: async request => request.action === 'listBots' ? { ok: true, bots: [] }
        : request.action === 'listJobs' ? { ok: true, jobs: [] } : { ok: true, recordings: [] },
      optionalPacksStatus: async () => ({ ok: true, packs: [] }),
      onDesktopPluginChanged: () => () => {}, onOptionalPacksChanged: () => () => {}
    };
    fixture.assets = [
      { id: 'asset-1', name: '海边成片.mp4', kind: 'video', group: '成片', source: 'OpenBot SSD', folder: 'exports', size: 14680064 },
      { id: 'asset-2', name: '封面草图.webp', kind: 'image', group: '参考片', source: 'OpenBot SSD', folder: 'references/covers', size: 382104 },
      { id: 'asset-3', name: '旁白参考.m4a', kind: 'audio', group: '工程素材', source: 'Project Media', folder: 'audio', size: 1234567 }
    ];
  }, { language });
  await page.addScriptTag({ path: rendererPath });
  const manager = page.locator('#desktop-plugin-manager-section');
  const row = manager.locator('.desktop-plugin-row[data-plugin-id="project-media"]');
  await page.locator('#desktop-plugin-tab-installed').waitFor();
  await page.locator('#desktop-plugin-tab-installed').click();
  await row.waitFor();
  await row.scrollIntoViewIfNeeded();
  await row.locator('.desktop-plugin-contribution > summary').click();
  if (genericPanel) {
    const feature = row.locator('select[data-contribution-field="contribution"]');
    await feature.locator('option[value="project-media.browse"]').waitFor({ state: 'attached' });
    await feature.selectOption('project-media.browse');
    await page.waitForFunction(() => document.querySelector('select[data-contribution-field="contribution"]')?.value === 'project-media.browse');
    const bot = row.locator('select[data-contribution-field="bot"]');
    await bot.locator('option[value="bot-demo"]').waitFor({ state: 'attached' });
    await bot.selectOption('bot-demo');
    await page.waitForFunction(() => document.querySelector('select[data-contribution-field="bot"]')?.value === 'bot-demo');
    await row.locator('textarea[data-contribution-field="params"]').fill('{"projectId":"project-demo","offset":0}');
    return { page, row, manager };
  }
  await row.locator('.desktop-project-media-bot select').selectOption('bot-demo');
  await row.getByRole('button', { name: language === 'en' ? 'Load projects' : '读取工程' }).click();
  await row.locator('.desktop-project-media-project select').waitFor();
  await row.locator('.desktop-project-media-project select').selectOption('project-demo');
  return { page, row, manager };
}

(async () => {
  const browserPath = process.env.OPENBOT_TEST_CHROMIUM || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const browser = await chromium.launch({ executablePath: browserPath, headless: true });
  try {
    const { page, row } = await exerciseRenderer(browser, 'zh-CN', { width: 1440, height: 940 }, 'light');
    await row.locator('.desktop-project-media-filters').waitFor();
    const geometry = await row.locator('.desktop-project-media').evaluate(el => {
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      const contentWidth = rect.width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      const filters = el.querySelector('.desktop-project-media-filters');
      const controls = [...filters.children].map(item => { const r = item.getBoundingClientRect(); return { x: r.x, y: r.y, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; });
      const actions = el.querySelector('.desktop-project-media-item-actions');
      const actionRects = actions ? [...actions.children].map(item => { const r = item.getBoundingClientRect(); return { x: r.x, y: r.y, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; }) : [];
      return { containerWidth: rect.width, contentWidth, scrollWidth: el.scrollWidth, clientWidth: el.clientWidth,
        filterControls: controls, assetActions: actionRects };
    });
    check('Project Media filters use measured content width and align as one row at desktop width', geometry.contentWidth > 600 && geometry.filterControls.length === 3 && geometry.filterControls.every(rect => Math.abs(rect.bottom - geometry.filterControls[0].bottom) < 2), geometry);
    await page.evaluate(() => { window.__fixture.failNext = true; });
    await row.getByRole('button', { name: '浏览素材' }).click();
    await row.locator('.desktop-plugin-contribution-error').filter({ hasText: '授权已取消' }).waitFor();
    await shot(page, 'project-media-error-desktop-light');
    check('Cancelled approval displays an inline, recoverable error', await row.locator('.desktop-plugin-contribution-error').innerText().then(text => text.includes('授权已取消')));
    await row.getByRole('button', { name: '浏览素材' }).click();
    await page.waitForFunction(() => window.__fixture.requests.filter(item => item.input.contributionId === 'project-media.browse').length >= 2);
    await row.locator('.desktop-project-media-item').nth(2).waitFor();
    const initialRows = await row.locator('.desktop-project-media-item').count();
    check('Browse renders authorized metadata without local absolute paths', initialRows === 3 && !(await row.innerText()).includes('/Users/'));
    const actionGeometry = await row.locator('.desktop-project-media-item-actions').first().evaluate(el => {
      const parent = el.closest('.desktop-project-media').getBoundingClientRect();
      const rects = [...el.children].map(item => { const r = item.getBoundingClientRect(); return { x: r.x, y: r.y, right: r.right, bottom: r.bottom, height: r.height }; });
      return { parentRight: parent.right, rects };
    });
    check('Three short actions on one asset share a row when the measured container has room', actionGeometry.rects.length === 3 && actionGeometry.rects.every(rect => Math.abs(rect.y - actionGeometry.rects[0].y) < 2 && rect.bottom <= actionGeometry.rects[0].bottom + 1 && rect.right <= actionGeometry.parentRight), actionGeometry);
    await shot(page, 'project-media-browse-desktop-light');

    await page.evaluate(() => { window.__fixture.deferNext = true; });
    await row.getByRole('button', { name: '浏览素材' }).click();
    await row.locator('.desktop-project-media-pending').waitFor();
    check('A slow host confirmation keeps an enabled Stop action visible', await row.getByRole('button', { name: '停止' }).isVisible() && await row.getByRole('button', { name: '停止' }).isEnabled());
    await shot(page, 'project-media-loading-desktop-light');
    await row.getByRole('button', { name: '停止' }).click();
    await row.locator('.desktop-plugin-contribution-error').filter({ hasText: '已停止' }).waitFor();
    const stopped = await page.evaluate(() => window.__fixture.abortCount === 1);
    check('Stop aborts the active plugin panel view and shows a settled state', stopped);
    await row.getByRole('button', { name: '浏览素材' }).click();
    await row.locator('.desktop-project-media-item').nth(2).waitFor();

    const video = row.locator('.desktop-project-media-item').filter({ hasText: '海边成片.mp4' });
    await video.getByRole('button', { name: '快速查看' }).hover();
    const hover = await video.getByRole('button', { name: '快速查看' }).evaluate(el => ({ border: getComputedStyle(el).borderTopWidth, background: getComputedStyle(el).backgroundColor }));
    check('Quick Look remains a borderless peer action on hover', hover.border === '0px', hover);
    await video.getByRole('button', { name: '快速查看' }).click();
    await row.getByText('已交给系统快速查看。').waitFor();
    const previewRequest = await page.evaluate(() => window.__fixture.requests.find(item => item.input.contributionId === 'project-media.preview'));
    check('Quick Look passes the authorized project and asset ID without a file path', previewRequest && previewRequest.input.input.id === 'asset-1' && !JSON.stringify(previewRequest).includes('/Users/'), previewRequest);
    const audio = row.locator('.desktop-project-media-item').filter({ hasText: '旁白参考.m4a' });
    check('Audio assets do not show an inapplicable poster export action', await audio.getByRole('button', { name: '另存封面' }).count() === 0);
    await video.locator('input[type=checkbox]').check();
    await video.getByRole('button', { name: '另存封面' }).click();
    await row.getByText(/已另存 cover.webp/).waitFor();
    const posterRequest = await page.evaluate(() => window.__fixture.requests.find(item => item.input.contributionId === 'project-media.export'));
    check('Poster export routes one selected asset through the host contribution bridge', posterRequest && posterRequest.input.input.mode === 'poster' && posterRequest.input.input.id === 'asset-1', posterRequest);
    await video.getByRole('button', { name: '另存兼容视频' }).click();
    await row.getByText(/已另存 video.mp4/).waitFor();
    const portableRequest = await page.evaluate(() => window.__fixture.requests.filter(item => item.input.contributionId === 'project-media.export').at(-1));
    check('Portable video export uses the portable mode for the selected video', portableRequest && portableRequest.input.input.mode === 'portable' && portableRequest.input.input.id === 'asset-1', portableRequest);
    await row.locator('.desktop-project-media-item').nth(1).locator('input[type=checkbox]').check();
    await row.getByRole('button', { name: '保存离线工作台' }).click();
    await row.getByText(/已保存离线工作台/).waitFor();
    const workbenchRequest = await page.evaluate(() => window.__fixture.requests.find(item => item.input.contributionId === 'project-media.workbench'));
    check('Offline workbench request contains only selected media IDs and target', workbenchRequest && workbenchRequest.input.input.target === 'html' && workbenchRequest.input.input.ids.length === 2 && !JSON.stringify(workbenchRequest).includes('/Users/'), workbenchRequest);
    check('HarvisBar button communicates desktop native confirmation before registration', await row.getByRole('button', { name: '添加到 HarvisBar…' }).count() === 1 && (await row.innerText()).includes('桌面版原生确认'));

    const keyboardControl = row.locator('.desktop-project-media-query input');
    await keyboardControl.focus();
    const focusStyle = await keyboardControl.evaluate(el => ({ outlineStyle: getComputedStyle(el).outlineStyle, outlineWidth: getComputedStyle(el).outlineWidth }));
    check('Search field keeps a visible keyboard focus ring', focusStyle.outlineStyle !== 'none' && parseFloat(focusStyle.outlineWidth) >= 2, focusStyle);
    await page.setViewportSize({ width: 375, height: 820 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.waitForTimeout(100);
    const mobile = await row.locator('.desktop-project-media').evaluate(el => {
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      const controls = [...el.querySelector('.desktop-project-media-filters').children].map(item => { const r = item.getBoundingClientRect(); return { x: r.x, y: r.y, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; });
      const actions = [...el.querySelector('.desktop-project-media-item-actions').children].map(item => { const r = item.getBoundingClientRect(); return { width: r.width, height: r.height }; });
      return { width: rect.width, contentWidth: rect.width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
        scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, viewportWidth: innerWidth, controls, actions,
        minActionHeight: Math.min(...actions.map(item => item.height)) };
    });
    check('Narrow dark layout wraps controls without overflow and preserves 40px action targets', mobile.contentWidth < 430 && mobile.scrollWidth <= mobile.clientWidth && mobile.clientWidth <= mobile.viewportWidth && mobile.minActionHeight >= 40, mobile);
    await shot(page, 'project-media-narrow-dark');
    await page.close();

    const snapshot = { projectTitle: '短片项目 <安全文本>', createdAt: '2026-12-12T09:00:00.000Z', items: [
      { name: '海边成片.mp4', kind: 'video', group: '成片', source: 'OpenBot SSD', folder: 'exports', size: 14680064, preview: smallWebp },
      { name: '封面草图.webp', kind: 'image', group: '参考片', source: 'OpenBot SSD', folder: 'references/covers', size: 382104, preview: smallWebp },
      { name: '</script><img src=x onerror=alert(1)>', kind: 'audio', group: '工程素材', source: 'Test', folder: 'audio', size: 12, preview: null }
    ] };
    const embedded = JSON.stringify(snapshot).replace(/</g, '\\u003c');
    const html = workbenchTemplate.replace('<!--MEDIA_SNAPSHOT-->', embedded);
    const dataFile = path.join(evidence, 'project-media-offline-fixture.html');
    fs.writeFileSync(dataFile, html, { mode: 0o600 });
    const scriptBlock = html.match(/<script>([\s\S]*?)<\/script>/);
    const styleBlock = html.match(/<style>([\s\S]*?)<\/style>/);
    const csp = html.match(/script-src 'sha256-([^']+)'; style-src 'sha256-([^']+)'/);
    const digest = value => crypto.createHash('sha256').update(value).digest('base64');
    check('Offline template has a single snapshot marker and exact content hashes in restrictive CSP', (html.match(/id="media-snapshot"/g) || []).length === 1 && csp && csp[1] === digest(scriptBlock[1]) && csp[2] === digest(styleBlock[1]) && /connect-src 'none'/.test(html) && /img-src data:/.test(html));
    const offline = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: 'light', reducedMotion: 'reduce' });
    offline.on('pageerror', error => errors.push(String(error)));
    offline.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    offline.on('request', request => { if (/^https?:/i.test(request.url())) externalRequests.push(request.url()); });
    await offline.goto(pathToFileURL(dataFile).href);
    await offline.getByRole('heading', { name: '短片项目 <安全文本>' }).waitFor();
    await offline.locator('#items .item').first().waitFor();
    check('Offline snapshot renders plain text and does not execute a script-shaped file name', await offline.locator('#items .item').count() === 3 && await offline.locator('img[src^="data:image/webp"]').count() === 4 && await offline.locator('img[src^="http"]').count() === 0 && await offline.locator('img[src="x"]').count() === 0);
    await shot(offline, 'project-media-workbench-light');
    await offline.locator('.item-actions button').first().click();
    await offline.locator('.large-preview:not([hidden])').first().waitFor();
    check('Cover expands inline and exposes expanded state to assistive technology', await offline.locator('.item-actions button').first().getAttribute('aria-expanded') === 'true');
    await offline.locator('#filter-items').fill('旁白不存在');
    await offline.locator('#empty-state:not([hidden])').waitFor();
    check('Offline name filter has an explicit no-match state', await offline.locator('#item-count').innerText().then(text => text.includes('0 / 3')));
    await offline.close();

    const offlineDark = await browser.newPage({ viewport: { width: 375, height: 820 }, colorScheme: 'dark', reducedMotion: 'reduce' });
    offlineDark.on('pageerror', error => errors.push(String(error)));
    offlineDark.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    offlineDark.on('request', request => { if (/^https?:/i.test(request.url())) externalRequests.push(request.url()); });
    await offlineDark.goto(pathToFileURL(dataFile).href);
    await offlineDark.locator('#items .item').first().waitFor();
    await offlineDark.locator('#filter-items').fill('海边');
    const offlineLayout = await offlineDark.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, viewport: innerWidth,
      buttonHeight: Math.min(...[...document.querySelectorAll('button')].map(button => button.getBoundingClientRect().height)),
      bg: getComputedStyle(document.body).backgroundColor, rootBg: getComputedStyle(document.documentElement).getPropertyValue('--bg').trim(),
      prefersDark: matchMedia('(prefers-color-scheme: dark)').matches,
      titleColor: getComputedStyle(document.querySelector('#project-title')).color }));
    const darkContrast = contrastRatio(offlineLayout.titleColor, offlineLayout.rootBg);
    check('Offline template adapts to narrow dark mode without horizontal overflow and retains dark contrast', offlineLayout.scrollWidth <= offlineLayout.viewport && offlineLayout.buttonHeight >= 40 && offlineLayout.prefersDark && offlineLayout.rootBg === '#171a17' && darkContrast >= 4.5, { ...offlineLayout, darkContrast });
    await shot(offlineDark, 'project-media-workbench-narrow-dark');
    await offlineDark.close();

    const { page: english, row: englishRow } = await exerciseRenderer(browser, 'en', { width: 768, height: 900 }, 'light');
    await englishRow.getByRole('button', { name: 'Browse media' }).click();
    await englishRow.locator('.desktop-project-media-item').nth(2).waitFor();
    const englishGeometry = await englishRow.locator('.desktop-project-media').evaluate(el => ({ width: el.clientWidth, scrollWidth: el.scrollWidth,
      text: el.innerText }));
    check('English labels and the complete browse flow work at medium width', englishGeometry.width > 500 && englishGeometry.scrollWidth <= englishGeometry.width && englishGeometry.text.includes('Quick Look') && englishGeometry.text.includes('Save offline workbench'), englishGeometry);
    await shot(english, 'project-media-medium-english-light');
    await english.close();

    const { page: touch, row: touchRow } = await exerciseRenderer(browser, 'zh-CN', { width: 375, height: 820 }, 'light', pluginJs, false, true);
    await touchRow.getByRole('button', { name: '浏览素材' }).click();
    await touchRow.locator('.desktop-project-media-item').nth(2).waitFor();
    const touchTargets = await touchRow.locator('.desktop-project-media').evaluate(el => {
      const buttons = [...el.querySelectorAll('button')].map(button => button.getBoundingClientRect().height);
      const fields = [...el.querySelectorAll('input:not([type=checkbox]), select')].map(field => field.getBoundingClientRect().height);
      const check = el.querySelector('.desktop-project-media-check').getBoundingClientRect();
      return { coarse: matchMedia('(pointer: coarse)').matches, buttons, fields,
        check: { width: check.width, height: check.height }, scrollWidth: el.scrollWidth, clientWidth: el.clientWidth };
    });
    check('Touch emulation activates coarse-pointer sizing with 44px controls and no overflow', touchTargets.coarse && touchTargets.buttons.every(height => height >= 44) && touchTargets.fields.every(height => height >= 44) && touchTargets.check.width >= 44 && touchTargets.check.height >= 44 && touchTargets.scrollWidth <= touchTargets.clientWidth, touchTargets);
    await shot(touch, 'project-media-touch-375-light');
    await touch.close();

    const beforeSource = execFileSync('git', ['show', 'HEAD:renderer/openbot-desktop-plugins.js'], { cwd: repo, encoding: 'utf8' });
    const beforeRendererPath = path.join(evidence, 'project-media-renderer-before.js');
    fs.writeFileSync(beforeRendererPath, beforeSource, { mode: 0o600 });
    const { page: before, row: beforeRow } = await exerciseRenderer(browser, 'zh-CN', { width: 1440, height: 940 }, 'light', beforeRendererPath, true);
    await shot(before, 'project-media-before-generic-1440-light');
    check('Before screenshot uses the HEAD generic contribution selector and raw JSON form', await beforeRow.locator('select[data-contribution-field="contribution"]').inputValue().then(value => value === 'project-media.browse') && await beforeRow.locator('textarea[data-contribution-field="params"]').inputValue().then(value => value.includes('project-demo')));
    report.beforeAfter = {
      before: { source: 'HEAD:renderer/openbot-desktop-plugins.js', sha256: crypto.createHash('sha256').update(beforeSource).digest('hex'), screenshot: 'project-media-before-generic-1440-light.png' },
      after: { source: 'current renderer/openbot-desktop-plugins.js', sha256: crypto.createHash('sha256').update(fs.readFileSync(pluginJs)).digest('hex'), screenshot: 'project-media-browse-desktop-light.png' }
    };
    await before.close();

    check('No external request occurred in the offline template or renderer fixture', externalRequests.length === 0, externalRequests);
    check('Project Media renderer and template emitted no runtime or CSP errors', errors.length === 0, errors);
    report.ok = true;
    fs.writeFileSync(path.join(evidence, 'report.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await browser.close();
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
