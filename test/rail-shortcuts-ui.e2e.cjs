#!/usr/bin/env node
'use strict';
// Visual and interaction regression for the production left-rail customizer.
// This renders only synthetic UI state in headless Chromium; no App or profile is opened.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');

const root = path.resolve(__dirname, '..');
const beforeDir = process.env.OPENBOT_UI_BEFORE_DIR;
const output = path.resolve(process.env.OPENBOT_UI_EVIDENCE || '');
const executablePath = process.env.OPENBOT_TEST_CHROMIUM;
assert(executablePath && fs.existsSync(executablePath), 'Set OPENBOT_TEST_CHROMIUM to the verified local Chromium headless shell');
assert(process.env.OPENBOT_UI_EVIDENCE, 'Set OPENBOT_UI_EVIDENCE to an isolated evidence directory');
fs.mkdirSync(output, { recursive: true, mode: 0o700 });

const hasBefore = Boolean(beforeDir && fs.existsSync(path.join(beforeDir, 'openbot-rail-shortcuts.css')) && fs.existsSync(path.join(beforeDir, 'openbot-rail-shortcuts.js')));
const before = hasBefore ? {
  css: fs.readFileSync(path.join(beforeDir, 'openbot-rail-shortcuts.css'), 'utf8'),
  js: fs.readFileSync(path.join(beforeDir, 'openbot-rail-shortcuts.js'), 'utf8')
} : null;
const current = {
  css: fs.readFileSync(path.join(root, 'renderer/openbot-rail-shortcuts.css'), 'utf8'),
  js: fs.readFileSync(path.join(root, 'renderer/openbot-rail-shortcuts.js'), 'utf8')
};
const fileHash = value => crypto.createHash('sha256').update(value).digest('hex');
const checks = [];
const screenshots = [];
const externalRequests = [];
function check(name, value, detail) {
  assert.ok(value, name + (detail ? '\n' + JSON.stringify(detail) : ''));
  checks.push(name);
  console.log('PASS ' + name);
}

const shell = `
<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>
*{box-sizing:border-box}
:root{--bg:#fff;--bg-side:#f9f9f9;--bg-panel:#fff;--bg-hover:#f3f3f3;--text:#202124;--text-2:#55575a;--text-3:#85878b;--border-soft:#e5e5e7;--accent:#0866d5;--danger:#c63f38}
:root[data-theme="dark"]{--bg:#202124;--bg-side:#252629;--bg-panel:#2b2c30;--bg-hover:#383a3e;--text:#eceef2;--text-2:#c0c2c7;--text-3:#93969d;--border-soft:#45464a;--accent:#8dbaff;--danger:#f07c74}
html,body{margin:0;min-width:0;min-height:100%;background:var(--bg);color:var(--text);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
body{height:100vh;overflow:hidden}
.demo-shell{display:grid;grid-template-columns:52px 220px minmax(0,1fr) 252px;height:100vh;background:var(--bg)}
.demo-rail{display:flex;flex-direction:column;align-items:center;gap:8px;padding:14px 6px;background:var(--bg-side)}
.demo-rail button,.demo-top button{border:0;background:transparent;color:var(--text-2);font:inherit;cursor:pointer}
.demo-rail button{width:36px;height:36px;border-radius:8px}
.demo-rail button:hover{background:var(--bg-hover)}
.demo-rail .spacer{flex:1}
.demo-bots{padding:20px 16px;background:var(--bg-side);overflow:hidden}
.demo-bots h2{font-size:13px;font-weight:600;margin:0 0 18px}
.demo-bot{display:flex;align-items:center;gap:10px;padding:10px 4px;color:var(--text-2);font-size:13px}
.demo-bot-mark{width:28px;height:28px;border-radius:10px;background:#d6e9ff;color:#0866d5;display:grid;place-items:center;font-weight:700}
.demo-main{padding:26px 32px;min-width:0}
.demo-top{display:flex;align-items:center;justify-content:space-between;color:var(--text-2);font-size:12px}
.demo-main h1{margin:100px auto 10px;text-align:center;font-size:22px;font-weight:600}
.demo-main p{margin:0 auto;text-align:center;color:var(--text-3);font-size:13px}
.demo-main-actions{display:flex;justify-content:center;gap:24px;margin-top:28px;color:var(--accent);font-size:13px}
.demo-right{padding:24px 18px;border-left:1px solid var(--border-soft);background:var(--bg-side);font-size:12px;color:var(--text-2)}
.demo-right h3{font-size:13px;color:var(--text);margin:0 0 18px}
.demo-right p{line-height:1.5;margin:0 0 14px}
#rail-custom-shortcuts{margin-top:12px}
@media(max-width:700px){.demo-shell{grid-template-columns:46px minmax(0,1fr)}.demo-bots,.demo-right{display:none}.demo-main{padding:20px 14px}.demo-main h1{margin-top:80px}}
</style></head><body>
<div class="demo-shell">
  <nav class="demo-rail" id="app-rail" aria-label="App rail">
    <div id="sidebar-bot-tools">
      <button type="button" id="btn-search-bots" title="Search Bots">⌕</button>
      <button type="button" id="btn-sidebar-filter" title="Visible groups">☷</button>
      <button type="button" id="btn-sidebar-suggest" title="Smart groups">✣</button>
      <button type="button" id="btn-sidebar-create" title="Create">＋</button>
      <div class="ob-rail-divider"></div>
    </div>
    <div id="rail-custom-shortcuts" role="group" aria-label="Left rail shortcuts"></div>
    <button type="button" id="btn-rail-customize" aria-label="Customize left rail shortcuts" aria-haspopup="dialog" aria-expanded="false" title="Customize left rail shortcuts">⊞</button>
    <div class="spacer"></div><button type="button" aria-label="Settings">⚙</button>
  </nav>
  <aside class="demo-bots"><h2>BOT STUDIO</h2><div class="demo-bot"><span class="demo-bot-mark">B</span><span>Jarvis</span></div><div class="demo-bot"><span class="demo-bot-mark">A</span><span>Analysis</span></div><div class="demo-bot"><span class="demo-bot-mark">R</span><span>Reviewer</span></div><p id="set-rail-shortcuts-summary"></p></aside>
  <main class="demo-main"><div class="demo-top"><span>工作区</span><span>会话　空间　矩阵</span><span>···</span></div><h1>开始使用 Bot Studio</h1><p>接入模型或绑定本机智能体后即可开始对话。</p><div class="demo-main-actions"><span>＋ 接入模型</span><span>▱ 导入已有工程</span></div><div style="height:48vh"></div><button id="set-open-rail-customizer" type="button">管理快捷入口</button></main>
  <aside class="demo-right"><h3>工作台</h3><p>快速查看当前会话的文件、技能和相关工程。</p><p>关联会话</p><p>固定快捷方式</p></aside>
</div></body></html>`;

async function prepare(page, variant, scenario, initialShortcuts) {
  await page.setViewportSize({ width: scenario.width, height: scenario.height });
  await page.emulateMedia({ colorScheme: scenario.theme, reducedMotion: 'reduce' });
  await page.setContent(shell);
  await page.evaluate(({ theme, lang, longName }) => {
    document.documentElement.dataset.theme = theme;
    document.documentElement.lang = lang === 'en' ? 'en' : 'zh-CN';
    window.OpenBotI18n = { t: (zh, en) => {
      if (longName && zh === '常规设置') return lang === 'en'
        ? 'General settings for appearance, language, workspace behavior, accessibility, and linked account preferences'
        : '常规设置以及语言、主题外观、工作区操作、无障碍和关联账户偏好设置的完整入口';
      return document.documentElement.lang === 'en' ? en : zh;
    } };
  }, scenario);
  await page.addStyleTag({ content: variant === 'before' ? before.css : current.css });
  await page.addScriptTag({ content: variant === 'before' ? before.js : current.js });
  await page.evaluate(shortcuts => {
    const key = OpenBotRailShortcuts.STORAGE_KEY;
    const map = new Map([[key, JSON.stringify({ version: 1, shortcuts, hiddenTopTools: [] })]]);
    window.__railStorage = {
      getItem: name => map.has(name) ? map.get(name) : null,
      setItem: (name, value) => map.set(name, String(value)),
      removeItem: name => map.delete(name)
    };
    window.__railTargets = [];
    OpenBotRailShortcuts.init({ storage: window.__railStorage, onOpenTarget: id => window.__railTargets.push(id) });
  }, initialShortcuts);
  await page.locator('#btn-rail-customize').click();
  await page.locator('#ob-rail-customizer-dialog[open]').waitFor({ state: 'visible' });
}

async function capturePair(browser, scenario) {
  for (const variant of hasBefore ? ['before', 'after'] : ['after']) {
    const context = await browser.newContext({
      viewport: { width: scenario.width, height: scenario.height },
      isMobile: scenario.width <= 390,
      hasTouch: scenario.width <= 390,
      colorScheme: scenario.theme,
      reducedMotion: 'reduce'
    });
    const page = await context.newPage();
    page.on('request', request => {
      if (/^https?:/.test(request.url())) externalRequests.push(request.url());
    });
    await page.route('**/*', route => route.abort());
    await prepare(page, variant, scenario, ['bot-health', 'skin-market', 'settings-model', 'settings-plugins', 'bot-dashboard']);
    const file = `${variant}-${scenario.width}-${scenario.lang}-${scenario.theme}.png`;
    await page.screenshot({ path: path.join(output, file), fullPage: false });
    screenshots.push(file);
    if (variant === 'after') {
      const layout = await page.evaluate(() => {
        const dialog = document.querySelector('.ob-rail-customizer-surface');
        const box = dialog.getBoundingClientRect();
        const buttons = Array.from(dialog.querySelectorAll('button')).map(button => {
          const rect = button.getBoundingClientRect();
          return { id: button.dataset.railKey || button.id, left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom,
            width: rect.width, height: rect.height, visible: rect.width > 0 && rect.height > 0 };
        });
        const titles = Array.from(dialog.querySelectorAll('.ob-rail-catalog-title')).map(node => ({
          text: node.textContent, width: node.clientWidth, scrollWidth: node.scrollWidth, height: node.clientHeight,
          lineHeight: parseFloat(getComputedStyle(node).lineHeight),
          whiteSpace: getComputedStyle(node).whiteSpace, textOverflow: getComputedStyle(node).textOverflow
        }));
        return { viewport: { width: innerWidth, height: innerHeight }, dialog: { left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height },
          documentWidth: document.documentElement.scrollWidth, buttons, titles };
      });
      check(`${scenario.width}px ${scenario.lang}/${scenario.theme} dialog stays within viewport`,
        layout.dialog.left >= 0 && layout.dialog.right <= scenario.width + 1 && layout.dialog.top >= 0 && layout.dialog.bottom <= scenario.height + 1 && layout.documentWidth <= scenario.width + 1, layout);
      check(`${scenario.width}px ${scenario.lang}/${scenario.theme} catalogue names wrap without clipping`,
        layout.titles.every(title => title.scrollWidth <= title.width + 1 && title.whiteSpace !== 'nowrap' && title.textOverflow !== 'ellipsis'), layout.titles);
      if (scenario.longName) {
        check(`${scenario.width}px ${scenario.lang}/${scenario.theme} long catalogue names wrap onto multiple lines`,
          layout.titles.some(title => title.height > title.lineHeight + 1), layout.titles);
      }
    }
    await context.close();
  }
}

async function runInteractions(browser) {
  const context = await browser.newContext({ viewport: { width: 980, height: 780 }, colorScheme: 'light', reducedMotion: 'reduce' });
  const page = await context.newPage();
  page.on('request', request => { if (/^https?:/.test(request.url())) externalRequests.push(request.url()); });
  await page.route('**/*', route => route.abort());
  await prepare(page, 'after', { width: 980, height: 780, theme: 'light', lang: 'zh' },
    ['bot-health', 'skin-market', 'settings-model', 'settings-plugins', 'bot-dashboard']);

  check('current pinned shortcuts are represented in a semantic ordered list',
    await page.locator('#ob-rail-active-list[role="list"] [role="listitem"]').count() === 5);
  check('catalog keeps full descriptions available to assistive technology without duplicate visible copy',
    await page.locator('#ob-rail-catalog-settings button[data-rail-key="settings-model"]').getAttribute('aria-description') === '直达设置 · 模型接入（API 配置、密钥与网关地址）'
    && await page.locator('.ob-rail-catalog-desc').count() === 0);

  const manage = page.locator('#btn-rail-customize');
  await page.keyboard.press('Escape');
  check('Escape closes the dialog and restores focus to the rail opener', await page.locator('#ob-rail-customizer-dialog').evaluate(node => !node.open)
    && await manage.evaluate(node => document.activeElement === node));
  await manage.focus();
  await page.keyboard.press('Enter');
  check('keyboard activation opens the dialog and preserves a visible focus indicator',
    await page.locator('#ob-rail-customizer-dialog[open]').count() === 1
    && await page.locator('#ob-rail-customizer-close').evaluate(node => document.activeElement === node && getComputedStyle(node).outlineStyle !== 'none'));

  const settingsData = page.locator('#ob-rail-catalog-settings button[data-rail-key="settings-data"]');
  await settingsData.focus();
  await page.keyboard.press('Enter');
  check('Enter adds a settings shortcut, updates the rail and restores focus to its action',
    await page.locator('#ob-rail-active-list [data-rail-active-key="settings-data"]').count() === 1
    && await page.locator('#rail-custom-shortcuts [data-rail-shortcut="settings-data"]').count() === 1
    && await page.locator('#ob-rail-catalog-settings button[data-rail-key="settings-data"]').evaluate(node => document.activeElement === node));

  for (let step = 0; step < 4; step++) {
    await page.locator('#ob-rail-active-list [data-rail-active-key="bot-dashboard"] [data-rail-customizer-action="up"]').click();
  }
  check('up/down controls reorder the same rail shortcut immediately',
    await page.locator('#ob-rail-active-list [role="listitem"]').evaluateAll(nodes => nodes[0]?.dataset.railActiveKey === 'bot-dashboard')
    && await page.locator('#rail-custom-shortcuts > button').evaluateAll(nodes => nodes[0]?.dataset.railShortcut === 'bot-dashboard'));

  await page.locator('#ob-rail-active-list [data-rail-active-key="settings-data"] [data-rail-customizer-action="remove"]').click();
  check('Remove clears the active row and its left rail shortcut',
    await page.locator('#ob-rail-active-list [data-rail-active-key="settings-data"]').count() === 0
    && await page.locator('#rail-custom-shortcuts [data-rail-shortcut="settings-data"]').count() === 0);

  const searchTool = page.locator('#ob-rail-toptools-list [data-rail-key="btn-search-bots"]');
  await searchTool.click();
  check('top Bot tools toggle reports state and updates its actual rail control',
    await searchTool.getAttribute('aria-pressed') === 'false'
    && await page.locator('#btn-search-bots').evaluate(node => node.classList.contains('ob-rail-tool-hidden')));

  await page.locator('#ob-rail-customizer-reset').click();
  check('Restore defaults returns the two default shortcuts and restores top tools',
    JSON.stringify(await page.evaluate(() => OpenBotRailShortcuts.getState())) === JSON.stringify({ version: 1, shortcuts: ['bot-health', 'skin-market'], hiddenTopTools: [] })
    && await page.locator('#rail-custom-shortcuts > button').evaluateAll(nodes => nodes.map(node => node.dataset.railShortcut).join(',') === 'bot-health,skin-market')
    && await page.locator('#btn-search-bots').evaluate(node => !node.classList.contains('ob-rail-tool-hidden')));

  // Close the modal before activating the real rail target underneath it.
  await page.keyboard.press('Escape');
  await page.locator('#btn-rail-health').click();
  check('restored rail shortcut retains its original target activation', await page.evaluate(() => __railTargets.includes('bot-health')));

  await manage.focus();
  await page.keyboard.press('Enter');
  await page.evaluate(() => { document.documentElement.lang = 'en'; });
  await page.keyboard.press('Escape');
  await manage.focus();
  await page.keyboard.press('Enter');
  check('English copy renders naturally after reopening',
    await page.locator('#ob-rail-customizer-title').textContent().then(text => text === 'Customize left rail shortcuts')
    && await page.locator('#ob-rail-sec-settings').textContent().then(text => text === 'Settings page shortcuts'));
  await page.screenshot({ path: path.join(output, 'after-980-en-light-keyboard.png') }); screenshots.push('after-980-en-light-keyboard.png');
  await context.close();
}

async function runTouch(browser) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, colorScheme: 'dark', reducedMotion: 'reduce' });
  const page = await context.newPage();
  page.on('request', request => { if (/^https?:/.test(request.url())) externalRequests.push(request.url()); });
  await page.route('**/*', route => route.abort());
  await prepare(page, 'after', { width: 390, height: 844, theme: 'dark', lang: 'zh' }, ['bot-health', 'skin-market']);
  const targetAudit = await page.locator('#ob-rail-customizer-dialog[open] button').evaluateAll(buttons => buttons.map(button => {
    const rect = button.getBoundingClientRect();
    return { key: button.dataset.railKey || button.id, width: rect.width, height: rect.height };
  }));
  check('touch targets in the customizer are at least 44 CSS pixels high', targetAudit.every(item => item.height >= 44), targetAudit);
  await page.screenshot({ path: path.join(output, 'after-390-zh-dark-top.png') }); screenshots.push('after-390-zh-dark-top.png');
  await page.locator('.ob-rail-customizer-body').evaluate(node => { node.scrollTop = node.scrollHeight; });
  await page.screenshot({ path: path.join(output, 'after-390-zh-dark-bottom.png') }); screenshots.push('after-390-zh-dark-bottom.png');
  const lastControl = page.locator('#ob-rail-toptools-list [data-rail-key="btn-hide-active-bot"]');
  await lastControl.scrollIntoViewIfNeeded();
  await lastControl.tap();
  check('touch toggles the final Bot tool without clipping the control', await lastControl.getAttribute('aria-pressed') === 'false');
  await context.close();
}

(async () => {
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--disable-background-networking'] });
  try {
    await capturePair(browser, { width: 1440, height: 940, lang: 'zh', theme: 'light' });
    await capturePair(browser, { width: 980, height: 760, lang: 'en', theme: 'dark', longName: true });
    await capturePair(browser, { width: 390, height: 844, lang: 'zh', theme: 'dark', longName: true });
    await runInteractions(browser);
    await runTouch(browser);
    check('No external network requests', externalRequests.length === 0, externalRequests);
    const report = {
      schema: 'openbot.rail-shortcuts-ui/1',
      status: 'passed',
      scope: 'isolated synthetic Chromium rendering of production rail shortcut renderer; not packaged App acceptance',
      source: {
        before: before ? { cssSha256: fileHash(before.css), jsSha256: fileHash(before.js) } : null,
        after: { cssSha256: fileHash(current.css), jsSha256: fileHash(current.js) }
      },
      baselineScreenshots: hasBefore,
      checks, screenshots, externalRequests,
      dimensions: ['1440x940 zh/light', '980x760 en/dark', '390x844 zh/dark', '980x780 zh/light keyboard', '390x844 touch/dark'],
      generatedAt: new Date().toISOString()
    };
    fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
    console.log('PASS rail shortcuts UI checks=' + checks.length + ' screenshots=' + screenshots.length);
  } catch (error) {
    fs.writeFileSync(path.join(output, 'failure.json'), JSON.stringify({ error: String(error), checks, screenshots, externalRequests }, null, 2) + '\n', { mode: 0o600 });
    throw error;
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
