'use strict';

// Isolated renderer-only fixture. It loads no OpenBot main process, profile,
// account credentials, remote hosts, or plugin runtime.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { _electron } = require('playwright-core');
const { fileURLToPath, pathToFileURL } = require('node:url');

const repo = path.resolve(__dirname, '..');
const outputRoot = process.env.OPENBOT_NAS_UI_EVIDENCE;
assert(outputRoot && path.isAbsolute(outputRoot), 'Set OPENBOT_NAS_UI_EVIDENCE to the verified T7 evidence root');
assert(outputRoot.startsWith('/Volumes/T7/OpenBot/build-runs/') || outputRoot.startsWith('/Volumes/SanDisk/OpenBot/'), 'NAS UI evidence must stay on an approved external OpenBot volume');
fs.mkdirSync(outputRoot, { recursive: true, mode: 0o700 });
const out = fs.mkdtempSync(path.join(outputRoot, 'run-'));
const runner = path.join(out, 'electron-fixture.cjs');
const html = path.join(out, 'fixture.html');
const productionBlankHtml = path.join(out, 'production-markup-fixture.html');
const productionIndexPath = path.join(repo, 'renderer/index.html');
const checks = [];
let app;

function check(name, condition) {
  assert.ok(condition, name);
  checks.push({ name, ok: true });
  console.log('PASS | ' + name);
}

fs.writeFileSync(runner, String.raw`
const { app, BrowserWindow } = require('electron');
const path = require('node:path');
app.setPath('userData', path.join(__dirname, 'electron-user-data'));
app.setPath('cache', path.join(__dirname, 'electron-cache'));
app.setPath('crashDumps', path.join(__dirname, 'electron-crash-dumps'));
app.disableHardwareAcceleration();
app.whenReady().then(() => {
  const window = new BrowserWindow({
    show: false,
    width: 1440,
    height: 940,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true }
  });
  window.loadFile(process.env.OPENBOT_NAS_FIXTURE_HTML);
});
`, { mode: 0o600 });

fs.writeFileSync(html, `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>NAS card isolated fixture</title></head><body>
<div id="set-mask"><div class="settings-modal">
  <aside class="settings-sidebar"><div class="settings-sidebar-heading"><h1 id="set-title">设置</h1></div>
    <div class="settings-search">⌕ <span>搜索设置</span></div><div class="settings-sidebar-section">应用</div>
    <nav class="settings-tabs"><button type="button">常规</button><button type="button" aria-selected="true">应用连接</button><button type="button">数据与同步</button></nav>
  </aside>
  <main class="settings-main"><div class="settings-panels"><section id="set-panel-apps" class="settings-panel">
    <div class="settings-page-head"><h2>应用连接</h2><p class="settings-intro">双向连接：查看已保存的 NAS 或远程主机，并打开对应 BOT。</p></div>
    <h3 class="apps-channel-heading">软件应用</h3><div class="apps-grid">
      <article class="apps-card" id="nas-app-section" data-app="nas"><div id="nas-app-root"></div></article>
      <article class="apps-card" data-app="telegram"><header><span class="app-connection-icon" aria-hidden="true">↗</span><div><h3>Telegram</h3><span class="apps-status">未连接</span></div></header><p class="apps-description">在 Telegram 中与主 Bot 对话，接收任务结果。</p><button class="btn" type="button">连接</button></article>
    </div>
  </section></div></main>
</div></div></body></html>`, { mode: 0o600 });
fs.writeFileSync(productionBlankHtml, '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"></head><body></body></html>\n', { mode: 0o600 });

async function main() {
  const electronPath = require('electron');
  app = await _electron.launch({
    executablePath: electronPath,
    args: [runner],
    env: { ...process.env, OPENBOT_NAS_FIXTURE_HTML: html },
    timeout: 30000
  });
  const page = await app.firstWindow();
  page.setDefaultTimeout(5000);
  const pageErrors = [];
  const externalRequests = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  page.on('request', request => { if (/^https?:/i.test(request.url())) externalRequests.push(request.url()); });
  await page.route(/^https?:/i, route => route.abort());

  const cssFiles = [
    'renderer/openbot-macos.css',
    'renderer/openbot-quiet-ui.css',
    'renderer/openbot-settings.css',
    'renderer/openbot-dark-theme.css',
    'renderer/openbot-nas.css'
  ];
  for (const file of cssFiles) await page.addStyleTag({ path: path.join(repo, file) });
  await page.addStyleTag({ content: `
    html,body{margin:0;min-width:0;height:100%;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif}
    #set-mask{position:static;display:block;min-height:100vh;background:var(--bg);backdrop-filter:none}
    #set-mask .settings-modal{height:100vh;min-height:100vh}
    #set-mask .settings-panels{overflow:auto}
    .settings-page-head h2{margin:0 0 18px;font-size:24px;font-weight:600;line-height:1.4}
    .settings-page-head .settings-intro{margin:0 0 22px;color:var(--text-3);font-size:13px;line-height:1.65}
    .apps-channel-heading{margin:0 0 10px;font-size:14px;font-weight:600}
    .apps-grid .apps-card{min-height:136px}
  ` });
  await page.addScriptTag({ path: path.join(repo, 'renderer/openbot-nas.js') });
  await page.setViewportSize({ width: 1440, height: 940 });

  const initialStatus = {
    ok: true,
    plugin: { installed: true, enabled: true, state: 'ready', version: '0.1.0', error: '' },
    overview: {
      selectedBotId: 'bot-primary',
      nodes: [
        { id: 'node-nas-1', name: '工作室 NAS', hostId: 'host-1', connected: true, bots: [
          { id: 'bot-primary', name: '主 BOT', desktopAvailable: true },
          { id: 'bot-limited', name: '只读 BOT', desktopAvailable: false }
        ] },
        { id: 'node-unverified', name: '尚未核验的已保存主机', hostId: '', connected: false, bots: [] }
      ]
    }
  };
  await page.evaluate(status => {
    const fixture = window.nasFixture = {
      status,
      calls: [],
      navigationEvents: [],
      navigationListeners: [],
      cancelledListeners: [],
      pluginChangedListeners: [],
      order: [],
      managed: 0,
      holdClaim: false,
      importResult: { ok: true, canceled: true }
    };
    window.OpenBotI18n = { locale: 'zh-CN', t: (zh, en) => document.documentElement.lang === 'en' ? en : zh };
    window.nasBridge = {
      nasPlugin(request) {
        fixture.calls.push(request);
        if (request.action === 'status') return Promise.resolve(fixture.status);
        if (request.action === 'import') return Promise.resolve(fixture.importResult);
        if (request.action === 'invoke') {
          const view = request.method === 'open-connection' ? 'connection' : request.method === 'open-desktop' ? 'desktop' : 'workspace';
          const event = { requestId: 'request-' + (fixture.navigationEvents.length + 1), view,
            ...(request.input || {}) };
          fixture.navigationEvents.push(event);
          fixture.navigationListeners.slice().forEach(listener => listener(event));
          return Promise.resolve({ ok: true, result: { opened: true, view } });
        }
        return Promise.resolve({ ok: false });
      },
      nasNavigation(request) {
        fixture.order.push(request.action);
        if (request.action === 'claim') {
          if (fixture.holdClaim) return new Promise(resolve => { fixture.resolveClaim = resolve; });
          return Promise.resolve({ ok: true });
        }
        fixture.completed = request;
        return Promise.resolve({ ok: true });
      },
      onNasNavigation(listener) { fixture.navigationListeners.push(listener); return () => { fixture.navigationListeners = fixture.navigationListeners.filter(item => item !== listener); }; },
      onNasNavigationCancelled(listener) { fixture.cancelledListeners.push(listener); return () => { fixture.cancelledListeners = fixture.cancelledListeners.filter(item => item !== listener); }; },
      onDesktopPluginChanged(listener) { fixture.pluginChangedListeners.push(listener); return () => { fixture.pluginChangedListeners = fixture.pluginChangedListeners.filter(item => item !== listener); }; }
    };
    window.nasCard = window.OpenBotNas.init({
      bridge: window.nasBridge,
      root: document.getElementById('nas-app-root'),
      onNavigate(intent) { fixture.order.push('navigate'); fixture.lastNavigation = intent; return true; },
      onManagePlugin() { fixture.managed += 1; return true; }
    });
    fixture.pluginChanged = () => fixture.pluginChangedListeners.slice().forEach(listener => listener({}));
  }, initialStatus);
  await page.evaluate(() => window.nasCard.refresh());
  await page.waitForSelector('.nas-app-node-name');
  await page.waitForFunction(() => document.querySelector('#nas-app-root').getAttribute('aria-busy') === 'false');

  const initial = await page.evaluate(() => ({
    calls: window.nasFixture.calls,
    nodeNames: Array.from(document.querySelectorAll('.nas-app-node-name')).map(item => item.textContent),
    nodeStates: Array.from(document.querySelectorAll('.nas-app-node-state')).map(item => item.textContent),
    nodeNotes: Array.from(document.querySelectorAll('.nas-app-node-empty')).map(item => item.textContent),
    desktopButtons: Array.from(document.querySelectorAll('[data-nas-action="open-desktop"]')).map(item => ({ disabled: item.disabled, target: [item.dataset.nodeId, item.dataset.hostId, item.dataset.botId] })),
    workspaceButtons: Array.from(document.querySelectorAll('[data-nas-action="open-workspace"]')).map(item => ({ disabled: item.disabled, target: [item.dataset.nodeId, item.dataset.hostId, item.dataset.botId] })),
    visibleText: document.querySelector('#nas-app-root').innerText
  }));
  check('status read does not invoke NAS navigation automatically', initial.calls.length === 1 && initial.calls[0].action === 'status');
  check('saved unverified node remains visible without a host identifier', initial.nodeNames.includes('尚未核验的已保存主机'));
  check('unverified disconnected nodes do not imply that their Bots are absent', initial.nodeStates.includes('未核验') && initial.nodeNotes.some(text => text.includes('核验并连接后')));
  check('available desktop control carries the exact node/host/BOT target', initial.desktopButtons[0].disabled === false && JSON.stringify(initial.desktopButtons[0].target) === JSON.stringify(['node-nas-1', 'host-1', 'bot-primary']));
  check('unavailable desktop control stays disabled', initial.desktopButtons[1].disabled === true);
  check('workspace control requires the same available desktop and exact target', initial.workspaceButtons[0].disabled === false && initial.workspaceButtons[1].disabled === true && JSON.stringify(initial.workspaceButtons[0].target) === JSON.stringify(['node-nas-1', 'host-1', 'bot-primary']));
  check('host identifiers are not displayed as card text', !initial.visibleText.includes('host-1'));

  await page.emulateMedia({ colorScheme: 'light' });
  await page.screenshot({ path: path.join(out, 'nas-card-light.png'), fullPage: true });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.screenshot({ path: path.join(out, 'nas-card-dark.png'), fullPage: true });
  await page.setViewportSize({ width: 640, height: 840 });
  await page.emulateMedia({ colorScheme: 'light' });
  await page.screenshot({ path: path.join(out, 'nas-card-compact.png'), fullPage: true });

  await page.locator('[data-nas-action="open-desktop"]:not(:disabled)').click();
  await page.waitForFunction(() => window.nasFixture.completed && window.nasFixture.completed.opened === true);
  const navigation = await page.evaluate(() => ({
    invocation: window.nasFixture.calls.find(item => item.action === 'invoke'),
    event: window.nasFixture.lastNavigation,
    order: window.nasFixture.order
  }));
  check('desktop invocation uses the selected exact target', JSON.stringify(navigation.invocation.input) === JSON.stringify({ nodeId: 'node-nas-1', hostId: 'host-1', botId: 'bot-primary' }));
  check('navigation is claimed before the parent opens it and completion follows', navigation.order.indexOf('claim') < navigation.order.indexOf('navigate') && navigation.order.indexOf('navigate') < navigation.order.indexOf('complete'));
  check('parent navigation receives the intended desktop view and target', navigation.event.view === 'desktop' && navigation.event.nodeId === 'node-nas-1' && navigation.event.botId === 'bot-primary');

  await page.locator('[data-nas-action="open-workspace"]:not(:disabled)').click();
  await page.waitForFunction(() => window.nasFixture.calls.some(item => item.action === 'invoke' && item.method === 'open-workspace'));
  await page.waitForFunction(() => window.nasFixture.completed && window.nasFixture.completed.opened === true &&
    window.nasFixture.lastNavigation && window.nasFixture.completed.requestId === window.nasFixture.lastNavigation.requestId &&
    window.nasFixture.lastNavigation.view === 'workspace');
  const workspace = await page.evaluate(() => ({
    invocation: window.nasFixture.calls.filter(item => item.action === 'invoke').at(-1),
    event: window.nasFixture.lastNavigation
  }));
  check('workspace action routes the selected BOT desktop file region through the parent', workspace.invocation.method === 'open-workspace' && workspace.invocation.input.botId === 'bot-primary' && workspace.event.view === 'workspace');

  await page.locator('[data-nas-action="open-connection"]').click();
  await page.waitForFunction(() => window.nasFixture.completed && window.nasFixture.completed.opened === true &&
    window.nasFixture.lastNavigation && window.nasFixture.completed.requestId === window.nasFixture.lastNavigation.requestId &&
    window.nasFixture.lastNavigation.view === 'connection');
  const connection = await page.evaluate(() => window.nasFixture.calls.filter(item => item.action === 'invoke').at(-1));
  check('connection action asks the host to open its existing connection flow', connection.method === 'open-connection' && JSON.stringify(connection.input) === '{}');

  const navigationCount = await page.evaluate(() => window.nasFixture.order.filter(item => item === 'navigate').length);
  await page.evaluate(() => {
    const fixture = window.nasFixture;
    fixture.holdClaim = true;
    const intent = { requestId: 'request-cancelled', view: 'desktop', nodeId: 'node-nas-1', hostId: 'host-1', botId: 'bot-primary' };
    fixture.navigationListeners.slice().forEach(listener => listener(intent));
  });
  await page.waitForFunction(() => typeof window.nasFixture.resolveClaim === 'function');
  await page.evaluate(() => {
    const fixture = window.nasFixture;
    fixture.cancelledListeners.slice().forEach(listener => listener({ requestId: 'request-cancelled' }));
    fixture.resolveClaim({ ok: true });
  });
  await page.waitForFunction(() => window.nasFixture.completed && window.nasFixture.completed.requestId === 'request-cancelled');
  const cancelled = await page.evaluate(() => ({ opened: window.nasFixture.completed.opened,
    navigationCount: window.nasFixture.order.filter(item => item === 'navigate').length }));
  check('a cancelled navigation is invalidated before the parent callback and completed closed', cancelled.opened === false && cancelled.navigationCount === navigationCount);
  await page.evaluate(() => { window.nasFixture.holdClaim = false; });

  await page.evaluate(() => {
    window.nasFixture.status = { ok: true, plugin: { installed: true, enabled: false, state: 'disabled', version: '0.1.0', error: '' }, overview: null };
    window.nasFixture.pluginChanged();
  });
  await page.waitForFunction(() => document.querySelector('.nas-app-empty')?.textContent.includes('已停用'));
  check('plugin manager change refreshes the card and disabled state hides node actions', await page.locator('[data-nas-action="open-desktop"]').count() === 0);

  await page.evaluate(() => {
    window.nasFixture.status = { ok: true, plugin: { installed: true, enabled: true, state: 'ready', version: '0.1.0', error: '' }, overview: { selectedBotId: '', nodes: [] } };
    window.nasFixture.pluginChanged();
  });
  await page.waitForFunction(() => document.querySelector('.nas-app-empty')?.textContent.includes('没有已保存'));
  check('empty node overview has a dedicated empty state', true);

  await page.evaluate(() => {
    window.nasFixture.status = { ok: false, message: 'private path and credential details' };
    window.nasFixture.pluginChanged();
  });
  await page.waitForSelector('.nas-app-message.is-error');
  check('status failures are announced and do not echo host details', await page.locator('.nas-app-message[role="alert"]').count() === 1 && !(await page.locator('#nas-app-root').innerText()).includes('private path'));

  await page.evaluate(() => {
    window.nasFixture.status = { ok: true, plugin: { installed: false, enabled: false, state: 'missing', version: '', error: '' }, overview: null };
    window.nasFixture.pluginChanged();
  });
  await page.waitForSelector('[data-nas-action="import"]');
  await page.locator('[data-nas-action="import"]').click();
  await page.waitForFunction(() => window.nasFixture.calls.some(item => item.action === 'import'));
  await page.waitForFunction(() => document.querySelector('.nas-app-message')?.textContent.includes('已取消安装'));
  check('install-from-file routes through the native bridge and handles picker cancellation', true);

  const finalDom = await page.evaluate(() => ({
    errors: window.nasFixture.calls.filter(item => item.action === 'invoke').length,
    hiddenHostId: document.querySelector('#nas-app-root').innerText.includes('host-1'),
    liveRegion: !!document.querySelector('.nas-app-message[aria-live]'),
    pluginChangeUnsubscribedOnDestroy: typeof window.nasCard.destroy === 'function'
  }));
  check('status messages retain a live region and target metadata stays hidden', finalDom.liveRegion && !finalDom.hiddenHostId);
  await page.evaluate(() => window.nasCard.destroy());
  check('renderer instance exposes cleanup for its bridge listeners', true);

  // Production-context visual pass: parse the actual renderer HTML without
  // executing any of its scripts, clone only #set-mask, then load every real
  // inline style and local stylesheet in source order. The prior three card
  // captures remain explicitly the small synthetic fixture above.
  await page.goto(pathToFileURL(productionBlankHtml).href);
  await page.setViewportSize({ width: 1440, height: 940 });
  const productionSource = fs.readFileSync(productionIndexPath, 'utf8');
  const production = await page.evaluate(source => {
    const parsed = new DOMParser().parseFromString(source, 'text/html');
    const sourceMask = parsed.querySelector('#set-mask');
    const appsPanel = sourceMask && sourceMask.querySelector('#set-panel-apps');
    const nasCard = appsPanel && appsPanel.querySelector('#nas-app-section');
    if (!sourceMask || !appsPanel || !nasCard || nasCard.parentElement !== appsPanel) throw new Error('Production NAS card is not in its native Apps panel position');
    const mask = sourceMask.cloneNode(true);
    mask.querySelectorAll('script').forEach(script => script.remove());
    [mask, ...mask.querySelectorAll('*')].forEach(element => {
      Array.from(element.attributes).filter(attribute => /^on/i.test(attribute.name)).forEach(attribute => element.removeAttribute(attribute.name));
    });
    const styles = Array.from(parsed.querySelectorAll('style,link[rel~="stylesheet"]')).map(style => {
      if (style.tagName.toLowerCase() === 'style') return { type: 'inline', content: style.textContent || '', media: style.getAttribute('media') || '' };
      return { type: 'link', href: style.getAttribute('href') || '', media: style.getAttribute('media') || '', disabled: style.hasAttribute('disabled') };
    });
    return {
      maskHtml: mask.outerHTML,
      styles,
      cardParentId: nasCard.parentElement.id,
      cardSetting: nasCard.getAttribute('data-setting') || '',
      cardOrder: Array.from(appsPanel.children).indexOf(nasCard),
      previousSiblingId: nasCard.previousElementSibling && nasCard.previousElementSibling.id,
      nextSiblingId: nasCard.nextElementSibling && nasCard.nextElementSibling.id,
      hasGridAncestor: !!nasCard.closest('.apps-grid')
    };
  }, productionSource);
  const rendererDir = path.join(repo, 'renderer');
  const styleEvidence = { inline: 0, linked: 0, nasCssLoaded: false, unavailable: [] };
  for (const stylesheet of production.styles) {
    if (stylesheet.type === 'inline') {
      await page.addStyleTag({ content: stylesheet.content });
      styleEvidence.inline++;
      continue;
    }
    assert(stylesheet.href, 'Production stylesheet link needs a local href');
    const href = new URL(stylesheet.href, pathToFileURL(productionIndexPath).href);
    assert.equal(href.protocol, 'file:', 'Production renderer must use local stylesheets in this fixture');
    const cssPath = path.resolve(fileURLToPath(href));
    assert(cssPath.startsWith(rendererDir + path.sep), 'Stylesheet must resolve within renderer source');
    if (!fs.existsSync(cssPath)) {
      styleEvidence.unavailable.push(stylesheet.href);
      throw new Error('Missing production renderer stylesheet: ' + stylesheet.href);
    }
    const fileHref = pathToFileURL(cssPath).href;
    await page.evaluate(({ url, media, disabled }) => new Promise((resolve, reject) => {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = url;
      if (media) link.media = media;
      if (disabled) link.disabled = true;
      link.addEventListener('load', () => resolve(true), { once: true });
      link.addEventListener('error', () => reject(new Error('Could not load production stylesheet: ' + url)), { once: true });
      document.head.appendChild(link);
    }), { url: fileHref, media: stylesheet.media, disabled: stylesheet.disabled });
    styleEvidence.linked++;
    if (path.basename(cssPath) === 'openbot-nas.css') styleEvidence.nasCssLoaded = true;
  }
  check('actual renderer inline CSS and local stylesheet links were loaded in source order', styleEvidence.inline > 0 && styleEvidence.linked > 0 && styleEvidence.nasCssLoaded && styleEvidence.unavailable.length === 0);
  check('actual NAS article keeps its direct Apps panel position between the plugin manager and SuperTerminal', production.cardSetting === 'NAS' && production.cardParentId === 'set-panel-apps' && production.previousSiblingId === 'desktop-plugin-manager-section' && production.nextSiblingId === 'superterminal-section' && !production.hasGridAncestor);

  await page.evaluate(markup => {
    const template = document.createElement('template');
    template.innerHTML = markup;
    const mask = template.content.firstElementChild;
    if (!mask || mask.id !== 'set-mask') throw new Error('Could not attach the parsed settings markup');
    document.body.classList.add('desktop');
    document.body.appendChild(mask);
    mask.classList.remove('hidden');
    const tabs = mask.querySelectorAll('[data-settings-tab]');
    tabs.forEach(tab => {
      const selected = tab.dataset.settingsTab === 'apps';
      tab.setAttribute('aria-selected', selected ? 'true' : 'false');
      if (selected) tab.removeAttribute('tabindex');
      else tab.setAttribute('tabindex', '-1');
    });
    const title = mask.querySelector('#set-page-title');
    if (title) title.textContent = '应用连接';
    mask.querySelectorAll('.settings-panel').forEach(panel => {
      panel.hidden = panel.id !== 'set-panel-apps';
      if (panel.hidden) panel.setAttribute('hidden', '');
      else panel.removeAttribute('hidden');
    });
  }, production.maskHtml);
  await page.addScriptTag({ path: path.join(repo, 'renderer/openbot-nas.js') });
  await page.evaluate(status => {
    const fixture = window.productionNasFixture = { status, calls: [], listeners: [], changed: [] };
    window.OpenBotI18n = { locale: 'zh-CN', t: (zh, en) => document.documentElement.lang === 'en' ? en : zh };
    const bridge = {
      nasPlugin(request) { fixture.calls.push(request); return request.action === 'status' ? Promise.resolve(fixture.status) : Promise.resolve({ ok: false }); },
      nasNavigation() { return Promise.resolve({ ok: false }); },
      onNasNavigation(listener) { fixture.listeners.push(listener); return () => {}; },
      onNasNavigationCancelled() { return () => {}; },
      onDesktopPluginChanged(listener) { fixture.changed.push(listener); return () => {}; }
    };
    window.productionNasCard = window.OpenBotNas.init({ bridge, root: document.querySelector('#nas-app-root'), onNavigate() { return false; }, onManagePlugin() { return true; } });
    return window.productionNasCard.refresh();
  }, initialStatus);
  await page.waitForSelector('#nas-app-section .nas-app-node-name');
  const nasLocator = page.locator('#nas-app-section');
  await nasLocator.scrollIntoViewIfNeeded();
  const productionMetrics = await page.evaluate(() => {
    const mask = document.querySelector('#set-mask');
    const panel = document.querySelector('#set-panel-apps');
    const scroller = document.querySelector('.settings-panels');
    const card = document.querySelector('#nas-app-section');
    const parent = card && card.parentElement;
    const root = document.querySelector('#nas-app-root');
    const box = card.getBoundingClientRect();
    const clip = scroller.getBoundingClientRect();
    const visible = box.width > 0 && box.height > 0 && box.bottom > clip.top && box.top < clip.bottom && box.right > clip.left && box.left < clip.right;
    const overflowIds = [document.documentElement, document.body, mask, mask.querySelector('.settings-modal'), scroller, panel, parent, card, root]
      .filter(Boolean).filter(element => element.scrollWidth > element.clientWidth + 1).map(element => element.id || element.className || element.tagName.toLowerCase());
    return {
      visible,
      fullyVisible: box.top >= clip.top - 1 && box.bottom <= clip.bottom + 1,
      scrollTop: scroller.scrollTop,
      viewport: { width: innerWidth, height: innerHeight },
      card: { left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height },
      parentDisplay: getComputedStyle(parent).display,
      cardParentId: parent.id,
      previousSiblingId: card.previousElementSibling && card.previousElementSibling.id,
      nextSiblingId: card.nextElementSibling && card.nextElementSibling.id,
      cardFitsParent: box.left >= parent.getBoundingClientRect().left - 1 && box.right <= parent.getBoundingClientRect().right + 1,
      overflowIds,
      status: card.querySelector('.nas-app-status')?.textContent || '',
      nodeCount: card.querySelectorAll('.nas-app-node').length,
      titleVisible: !!card.querySelector('.nas-app h3')?.textContent.includes('NAS')
    };
  });
  check('actual apps panel scroll places the NAS card fully within the visible settings viewport', productionMetrics.visible && productionMetrics.fullyVisible && productionMetrics.scrollTop > 0 && productionMetrics.titleVisible);
  check('actual production card row fits its Apps panel and has no horizontal overflow', productionMetrics.cardParentId === 'set-panel-apps' && productionMetrics.previousSiblingId === 'desktop-plugin-manager-section' && productionMetrics.nextSiblingId === 'superterminal-section' && productionMetrics.cardFitsParent && productionMetrics.overflowIds.length === 0);

  await page.emulateMedia({ colorScheme: 'light' });
  await nasLocator.scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(out, 'nas-production-context-light.png') });
  await page.emulateMedia({ colorScheme: 'dark' });
  await nasLocator.scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(out, 'nas-production-context-dark.png') });
  await page.setViewportSize({ width: 640, height: 840 });
  await page.emulateMedia({ colorScheme: 'light' });
  await nasLocator.scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(out, 'nas-production-context-compact.png') });
  const compactMetrics = await page.evaluate(() => {
    const card = document.querySelector('#nas-app-section');
    const scroller = document.querySelector('.settings-panels');
    const parent = card.parentElement;
    const box = card.getBoundingClientRect();
    const clip = scroller.getBoundingClientRect();
    return { visible: box.width > 0 && box.height > 0 && box.bottom > clip.top && box.top < clip.bottom && box.right > clip.left && box.left < clip.right,
      overflow: [document.documentElement, document.body, document.querySelector('#set-mask'), scroller, parent, card]
        .some(element => element.scrollWidth > element.clientWidth + 1), cardParentId: parent.id,
      cardFitsParent: box.left >= parent.getBoundingClientRect().left - 1 && box.right <= parent.getBoundingClientRect().right + 1,
      scrollTop: scroller.scrollTop };
  });
  check('actual compact apps panel keeps the scrolled NAS card visible without horizontal overflow', compactMetrics.visible && !compactMetrics.overflow && compactMetrics.cardParentId === 'set-panel-apps' && compactMetrics.cardFitsParent && compactMetrics.scrollTop > 0);
  fs.writeFileSync(path.join(out, 'production-context-metrics.json'), JSON.stringify({ styleEvidence, production: productionMetrics, compact: compactMetrics }, null, 2) + '\n', { mode: 0o600 });

  check('no browser page errors or external requests', pageErrors.length === 0 && externalRequests.length === 0);

  fs.writeFileSync(path.join(out, 'checks.json'), JSON.stringify({ checks,
    syntheticFixtureScreenshots: ['nas-card-light.png', 'nas-card-dark.png', 'nas-card-compact.png'],
    productionMarkupContextScreenshots: ['nas-production-context-light.png', 'nas-production-context-dark.png', 'nas-production-context-compact.png'],
    pageErrors, externalRequests }, null, 2) + '\n', { mode: 0o600 });
  console.log('EVIDENCE_DIR | ' + out);
}

main().catch(error => {
  fs.writeFileSync(path.join(out, 'failure.txt'), String(error && error.stack || error) + '\n', { mode: 0o600 });
  console.error(error && error.stack || error);
  process.exitCode = 1;
}).finally(async () => {
  if (app) {
    try { await app.close(); } catch (_) {}
  }
});
