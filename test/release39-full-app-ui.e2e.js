'use strict';

// Real source Electron window, isolated empty profile, and blocked outbound DNS.
// This records the main empty state and the actual Settings > App connections
// view that mounts the Multi Codex Home and subscription account modules.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { _electron } = require('playwright-core');

const repo = path.resolve(__dirname, '..');
const evidence = path.resolve(process.env.OPENBOT_UI_EVIDENCE || '');
assert(evidence && path.isAbsolute(evidence), 'OPENBOT_UI_EVIDENCE must be an absolute evidence directory');
fs.mkdirSync(evidence, { recursive: true, mode: 0o700 });
const profile = path.join(evidence, 'profile');
const home = path.join(evidence, 'home');
const tmp = path.join(evidence, 'tmp');
for (const dir of [profile, home, tmp]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

const sha = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const report = { app: 'source Electron', network: 'external host resolution blocked', pages: [], errors: [] };

(async () => {
  const env = { ...process.env, HOME: home, CFFIXED_USER_HOME: home, TMPDIR: tmp,
    OPENBOT_USERDATA: profile, OPENBOT_DISABLE_BG_DISCOVERY: '1',
    GROKBOT_SMOKE: '', ELECTRON_RUN_AS_NODE: '' };
  delete env.NODE_OPTIONS;
  const app = await _electron.launch({ executablePath: require('electron'), args: [repo,
    '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost'],
    cwd: repo, env, timeout: 45000 });
  const page = await app.firstWindow();
  page.setDefaultTimeout(12000);
  page.on('pageerror', error => report.errors.push(String(error)));
  page.on('console', message => { if (message.type() === 'error') report.errors.push(message.text()); });
  try {
    await page.locator('#app').waitFor({ state: 'visible' });
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1440, 900));
    await page.waitForTimeout(600);
    const identity = await app.evaluate(({ app }) => ({ userData: app.getPath('userData'),
      title: app.getName(), version: app.getVersion() }));
    assert.equal(identity.userData, profile);
    await page.screenshot({ path: path.join(evidence, '01-home-empty-1440.png') });
    report.pages.push({ name: 'Home empty state', path: 'renderer/index.html', width: 1440, height: 900,
      language: await page.locator('html').getAttribute('lang'), screenshot: '01-home-empty-1440.png',
      mainText: await page.locator('#app').innerText().then(text => text.slice(-550)) });

    await page.locator('#btn-settings').click();
    await page.locator('#set-mask:not(.hidden)').waitFor();
    await page.locator('#set-tab-apps').click();
    const panel = page.locator('#set-panel-apps');
    await panel.waitFor({ state: 'visible' });
    const multi = page.locator('#multi-codex-home-section');
    await multi.waitFor({ state: 'visible' });
    await page.locator('#multi-codex-home-header').waitFor({ state: 'visible' }).catch(() => {});
    await multi.scrollIntoViewIfNeeded();
    await page.waitForTimeout(250);
    const layout = await multi.evaluate(el => {
      const rect = el.getBoundingClientRect();
      const refresh = el.querySelector('.multi-home-title-row .btn');
      const style = refresh ? getComputedStyle(refresh) : null;
      return { x: rect.x, y: rect.y, width: rect.width, height: rect.height,
        scrollWidth: el.scrollWidth, clientWidth: el.clientWidth,
        refreshBorderWidth: style && style.borderTopWidth,
        refreshBackground: style && style.backgroundColor,
        heading: el.querySelector('h3')?.textContent || '' };
    });
    assert(layout.width > 0 && layout.height > 0, 'Multi Codex Home is mounted in the actual App settings panel');
    await page.screenshot({ path: path.join(evidence, '02-settings-app-connections-multi-codex-1440.png') });
    report.pages.push({ name: 'Settings > App connections > Multi Codex Home', path: 'renderer/index.html',
      width: 1440, height: 900, screenshot: '02-settings-app-connections-multi-codex-1440.png', layout,
      controls: await multi.locator('button, input, select, summary').evaluateAll(nodes => nodes.map(el => ({
        tag: el.tagName.toLowerCase(), name: el.getAttribute('aria-label') || el.innerText || el.getAttribute('placeholder') || '',
        disabled: Boolean(el.disabled), focusable: el.tabIndex >= 0
      })).filter(x => x.name).slice(0, 40)) });

    const accounts = page.locator('#direct-plan-accounts-root');
    report.directPlanAccountsMounted = await accounts.count() === 1;
    if (report.directPlanAccountsMounted) {
      const rect = await accounts.boundingBox();
      report.directPlanAccountsMounted = Boolean(rect && rect.width > 0 && rect.height > 0);
    }
    report.modules = await page.evaluate(() => ({
      directPlanAccounts: typeof window.OpenBotDirectPlanAccounts === 'object',
      nativeHandoff: typeof window.OpenBotNativeHandoff === 'object',
      loadedScripts: Array.from(document.scripts).map(script => script.getAttribute('src')).filter(Boolean)
        .filter(src => /openbot-(direct-plan-accounts|native-handoff|multi-codex-home)\.js$/.test(src))
    }));
    report.errors = [...new Set(report.errors)];
    report.source = { index: sha(path.join(repo, 'renderer/index.html')),
      multiCodex: sha(path.join(repo, 'renderer/openbot-multi-codex-home.js')),
      directPlanAccounts: sha(path.join(repo, 'renderer/openbot-direct-plan-accounts.js')),
      nativeHandoff: sha(path.join(repo, 'renderer/openbot-native-handoff.js')) };
    report.identity = identity;
    report.ok = report.errors.length === 0 && report.pages.length === 2 && layout.scrollWidth <= layout.clientWidth;
    fs.writeFileSync(path.join(evidence, 'report.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
    assert.equal(report.ok, true, 'Source Electron UI smoke and settings panel checks');
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await app.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
