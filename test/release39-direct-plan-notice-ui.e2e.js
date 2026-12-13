'use strict';

// Synthetic account projection in a hidden, provider-guarded source Electron
// process. This never starts sign-in or uses a real account.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { _electron } = require('playwright-core');

const repo = process.cwd();
if (!fs.existsSync(path.join(repo, 'renderer', 'index.html'))) throw new Error('Run this test from the BotStudio repository root.');
if (!process.env.BOTSTUDIO_RELEASE39_EVIDENCE_ROOT) throw new Error('Set BOTSTUDIO_RELEASE39_EVIDENCE_ROOT to the private evidence directory.');
const evidenceRoot = path.resolve(process.env.BOTSTUDIO_RELEASE39_EVIDENCE_ROOT);
const out = path.join(evidenceRoot, 'ui', 'settings-discovery-refresh', 'direct-plan');
const postOut = path.join(out, 'post-change');
fs.mkdirSync(postOut, { recursive: true, mode: 0o700 });
fs.chmodSync(out, 0o700);
fs.chmodSync(postOut, 0o700);
const electronPackage = process.env.BOTSTUDIO_RELEASE39_ELECTRON_PACKAGE || path.join(evidenceRoot, 'integration-source', 'node_modules', 'electron');
const guardPath = process.env.BOTSTUDIO_SIWC_GUARD_PATH || path.join(evidenceRoot, 'provider', 'desktop-siwc-acceptance', 'guard.cjs');
const guard = require(guardPath).prepare(undefined, false);
const electronExecutable = require(electronPackage);
const synthetic = {
  id: 'a1b2c3d4e5f6',
  label: '合成订阅账号 · UI 验收',
  status: 'connected',
  planEnabled: true,
  requiresSignIn: false,
  welcomeSeen: false,
};
const projection = () => ({ ok: true, available: true, accounts: [{ ...synthetic }] });
const report = {
  scope: 'Hidden source Electron, isolated empty guard profile, synthetic account only; no sign-in or real account access.',
  screenshots: [],
  checks: [],
  isolation: null,
};
let app, page;

async function capture(name, wholeWindow = false) {
  if (wholeWindow) await page.screenshot({ path: path.join(postOut, name) });
  else await page.locator('#direct-plan-accounts-root').screenshot({ path: path.join(postOut, name) });
  fs.chmodSync(path.join(postOut, name), 0o600);
  report.screenshots.push(name);
}

(async () => {
  app = await _electron.launch({
    executablePath: electronExecutable,
    cwd: repo,
    env: { ...guard.env, OPENBOT_NO_FOREGROUND: '1', BOTSTUDIO_HIDDEN_PROBE: '1' },
    args: [guard.entry, ...guard.args],
    timeout: 45000,
  });
  page = await app.firstWindow({ timeout: 25000 });
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => report.pageErrors = [...(report.pageErrors || []), error.message]);
  await page.locator('#app').waitFor({ state: 'visible' });
  const ready = await guard.assertReady(app, page);
  report.isolation = ready.info;
  assert.equal(ready.state.count, 0, 'Guard profile must start without any account');
  const windowState = await app.evaluate(({ BrowserWindow }) => ({
    visible: BrowserWindow.getAllWindows().some(win => win.isVisible()),
    size: BrowserWindow.getAllWindows()[0].getSize(),
  }));
  assert.equal(windowState.visible, false, 'App remains hidden and cannot interfere with the active login window');

  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(980, 780));
  await page.waitForFunction(() => typeof window.grokbot?.loadState === 'function' &&
    typeof window.OpenBotOpenSystemPermissionsSettings === 'function', null, { timeout: 30000 });
  await page.locator('#btn-settings').click();
  await page.waitForTimeout(120);
  const settingsAfterButton = await page.evaluate(() => ({
    maskClass: document.querySelector('#set-mask')?.className || null,
    bodySettingsOpen: document.body.classList.contains('settings-open'),
    discoveryOpen: !!document.querySelector('.owld-dialog'),
    active: document.activeElement?.id || '',
  }));
  report.settingsEntry = settingsAfterButton;
  await page.locator('#set-mask:not(.hidden)').waitFor({ state: 'visible', timeout: 12000 });
  const generalMetrics = await page.locator('.settings-panels').evaluate(panel => {
    const style = getComputedStyle(panel);
    return {
      viewport: { width: innerWidth, height: innerHeight },
      scrollportWidth: panel.clientWidth,
      contentWidth: Math.round(panel.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)),
      padding: [style.paddingTop, style.paddingRight, style.paddingBottom, style.paddingLeft],
      horizontalOverflow: panel.scrollWidth > panel.clientWidth,
    };
  });
  report.settingsGeneralMetrics = generalMetrics;
  assert.equal(generalMetrics.viewport.width, 980);
  assert.equal(generalMetrics.horizontalOverflow, false, 'General Settings must fit the 980px window');
  await capture('01-settings-general-zh-light-980.png', true);
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
  await capture('02-settings-general-zh-dark-980.png', true);
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
  await page.locator('#set-tab-apps').click();
  const host = page.locator('#direct-plan-accounts-root');
  await host.waitFor({ state: 'visible' });
  const mountSynthetic = async (locale) => page.evaluate(async (language) => {
    const host = document.querySelector('#direct-plan-accounts-root');
    const account = window.__syntheticPlanAccount;
    account.label = language === 'en' ? 'Synthetic account · visual review' : '合成账号 · 视觉验收';
    window.__syntheticPlanPanel?.dispose();
    window.__syntheticPlanPanel = window.OpenBotDirectPlanAccounts.mount(host, {
      translate: (zh, en) => language === 'en' ? en : zh,
      showRefresh: false,
      invoke: async ({ action }) => {
        if (action === 'directPlanSignIn') {
          window.__syntheticPlanSignedIn = true;
          return { ok: true, directPlan: { ok: true, available: true, accounts: [{ ...account, welcomeSeen: false }] } };
        }
        if (action === 'directPlanAcknowledge') {
          window.__syntheticPlanAcknowledgements++;
          return { ok: true, directPlan: { ok: true, available: true, accounts: [{ ...account, welcomeSeen: true }] } };
        }
        return { ok: true, directPlan: {
          ok: true, available: true, accounts: window.__syntheticPlanSignedIn ? [{ ...account, welcomeSeen: false }] : [],
        } };
      },
    });
    await window.__syntheticPlanPanel.refresh();
  }, locale);

  await page.evaluate(() => {
    window.__syntheticPlanAccount = {
      id: 'a1b2c3d4e5f6', label: '合成账号 · 视觉验收', status: 'connected',
      planEnabled: true, requiresSignIn: false, welcomeSeen: false,
    };
    window.__syntheticPlanAcknowledgements = 0;
    window.__syntheticPlanSignedIn = false;
    document.documentElement.setAttribute('data-theme', 'light');
    document.body.removeAttribute('data-theme');
    document.body.classList.remove('dark');
    window.__syntheticPlanPanel?.dispose();
  });
  await mountSynthetic('zh');
  const signIn = page.locator('[data-direct-plan-action="sign-in"]');
  await signIn.waitFor({ state: 'visible' });
  await page.evaluate(() => {
    const panel = document.querySelector('.settings-panels');
    if (!panel) throw new Error('Settings panel scroll container is missing');
    panel.scrollTop = 0;
  });
  const scrollBeforeSignIn = await page.evaluate(() => ({
    panel: document.querySelector('.settings-panels')?.scrollTop ?? null,
    windowY: window.scrollY,
  }));
  await signIn.click();
  const acknowledgeZh = page.locator('[data-direct-plan-action^="ack-"]');
  await acknowledgeZh.waitFor({ state: 'visible' });
  await page.waitForFunction(() => {
    const panel = document.querySelector('.settings-panels');
    const notice = document.querySelector('#direct-plan-accounts-root .multi-home-plan-welcome');
    const button = document.querySelector('#direct-plan-accounts-root [data-direct-plan-action^="ack-"]');
    if (!panel || !notice || !button) return false;
    const panelRect = panel.getBoundingClientRect();
    const rect = notice.getBoundingClientRect();
    return document.activeElement === button && rect.top >= panelRect.top && rect.bottom <= panelRect.bottom;
  });
  const revealState = await page.evaluate(() => ({
    panel: document.querySelector('.settings-panels')?.scrollTop ?? null,
    windowY: window.scrollY,
    focus: document.activeElement?.dataset?.directPlanAction || '',
    noticeText: document.querySelector('#direct-plan-accounts-root .multi-home-plan-welcome')?.innerText || '',
    buttonText: document.querySelector('#direct-plan-accounts-root [data-direct-plan-action^="ack-"]')?.textContent || '',
    noticeBounds: (() => {
      const notice = document.querySelector('#direct-plan-accounts-root .multi-home-plan-welcome');
      const panel = document.querySelector('.settings-panels');
      if (!notice || !panel) return null;
      const n = notice.getBoundingClientRect(), p = panel.getBoundingClientRect();
      return { top: Math.round(n.top - p.top), bottom: Math.round(p.bottom - n.bottom), height: Math.round(n.height) };
    })(),
  }));
  assert.equal(revealState.focus, 'ack-a1b2c3d4e5f6');
  assert.equal(revealState.buttonText, '知道了');
  assert.equal(revealState.windowY, scrollBeforeSignIn.windowY, 'Only the Settings panel may scroll to reveal the notice');
  const addAccountState = await page.locator('[data-direct-plan-action="sign-in"]').evaluate(button => ({
    label: button.textContent,
    primary: button.classList.contains('primary'),
  }));
  assert.deepEqual(addAccountState, { label: '添加账号', primary: false });
  assert.equal(await page.locator('#direct-plan-accounts-root [data-direct-plan-action="refresh"]').count(), 0,
    'The shared Connections refresh replaces a duplicate subscription-only refresh button.');
  assert.equal(await page.locator('#multi-codex-home-refresh').textContent(), '刷新连接');
  report.checks.push({
    name: 'Synthetic sign-in reveals the one-time notice inside the Settings scroll panel and focuses its visible acknowledgment.',
    ok: true,
    before: scrollBeforeSignIn,
    after: revealState,
    addAccount: addAccountState,
  });
  await page.keyboard.press('Tab');
  await page.keyboard.press('Shift+Tab');
  assert.equal(await page.evaluate(() => document.activeElement?.dataset?.directPlanAction || ''), 'ack-a1b2c3d4e5f6');
  await capture('03-post-login-notice-zh-light-980.png');
  await capture('06-post-login-settings-window-zh-light-980.png', true);
  const connectionDetails = page.locator('#multi-codex-home-connection-details');
  await connectionDetails.locator(':scope > summary').click();
  const detailAvailability = await page.evaluate(() => ({
    open: document.querySelector('#multi-codex-home-connection-details')?.open === true,
    managerVersion: document.querySelector('#multi-codex-home-manager-info')?.textContent.includes('CodexHome Manager') === true,
    registry: document.querySelector('#multi-codex-home-meta')?.textContent.includes('Home 注册表') === true,
    runtime: document.querySelector('#multi-codex-home-meta')?.textContent.includes('Codex 运行时') === true,
  }));
  assert.deepEqual(detailAvailability, { open: true, managerVersion: true, registry: true, runtime: true });
  report.checks.push({ name: 'Connection details keeps the manager version, Home registry, and runtime source accessible behind one disclosure.', ok: true, detailAvailability });
  await capture('07-connection-details-expanded-zh-light-980.png', true);
  await connectionDetails.locator(':scope > summary').click();
  assert.equal(await connectionDetails.evaluate(details => details.open), false);

  await page.evaluate(() => {
    document.documentElement.setAttribute('data-theme', 'dark');
    document.querySelector('.settings-panels').scrollTop = 0;
  });
  await mountSynthetic('en');
  const acknowledgeEn = page.locator('[data-direct-plan-action^="ack-"]');
  await acknowledgeEn.waitFor({ state: 'visible' });
  await acknowledgeEn.focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Shift+Tab');
  assert.equal(await page.evaluate(() => document.activeElement?.textContent || ''), 'Got it');
  await capture('04-notice-en-dark-keyboard-980.png');
  report.checks.push({ name: 'English dark theme keeps the notice readable and keyboard focus on the explicit acknowledgment.', ok: true });

  await acknowledgeEn.click();
  await page.locator('[data-direct-plan-action^="ack-"]').waitFor({ state: 'detached' });
  const acknowledged = await page.evaluate(() => ({
    calls: window.__syntheticPlanAcknowledgements,
    status: document.querySelector('#direct-plan-accounts-root .multi-home-plan-account')?.textContent || '',
    noticeVisible: !!document.querySelector('#direct-plan-accounts-root .multi-home-plan-welcome'),
  }));
  assert.equal(acknowledged.calls, 1);
  assert.equal(acknowledged.noticeVisible, false);
  report.checks.push({ name: 'The visible acknowledgment updates the synthetic account state exactly once.', ok: true, acknowledged });
  await capture('05-after-explicit-acknowledgment.png');
  report.ok = report.checks.every(check => check.ok);
  fs.writeFileSync(path.join(postOut, 'post-change-report.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  console.log(JSON.stringify(report, null, 2));
})().catch(error => {
  report.failure = String(error && error.stack || error);
  try { fs.writeFileSync(path.join(postOut, 'post-change-debug.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 }); } catch (_) {}
  console.error(error);
  process.exitCode = 1;
}).finally(async () => {
  try { await app?.close(); } catch (_) {}
});
