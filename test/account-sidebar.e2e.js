'use strict';
// Complete renderer, synthetic account bridge only, no external or native actions.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { seed } = require('./settings-renderer-fixture.cjs');
const source = path.resolve(__dirname, '..');
const releaseVersion = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8')).version;
const evidence = process.env.OPENBOT_ACCOUNT_SIDEBAR_EVIDENCE;
if (evidence) fs.mkdirSync(evidence, { recursive: true });

function accountFixture(version) {
  const people = [
    { id: 'account-alice', provider: 'github', displayName: 'Alice Fixture', login: 'alice-fixture' },
    { id: 'account-bob', provider: 'github', displayName: 'Bob Fixture with a very long displayed name', login: 'bob-fixture' }
  ];
  const fixture = window.sidebarFixture = { account: null, flow: null, calls: [], unexpected: [], loginCount: 0, configured: true, hold: false, release: null, firstAccount: people[0], externalAccount: { id: 'account-other', provider: 'github', displayName: 'Other fixture', login: 'other-fixture' } };
  const status = () => ({ configured: fixture.configured, connected: !!fixture.account, account: fixture.account,
    flow: fixture.flow, sync: { state: 'idle', counts: {}, enabledKinds: [] }, devices: [] });
  function attach(bridge) {
    bridge.info = async () => ({ version });
    bridge.cloudChoices = async () => ({ ok: true, bots: [], jobs: [] });
    for (const name of ['chat', 'cloudInspect', 'cloudPrepare', 'cloudDeploy', 'cloudFinish', 'cloudTunnel', 'cloudCancel']) {
      bridge[name] = async () => { fixture.unexpected.push(name); return { ok: false, code: 'UNEXPECTED_TEST_ACTION' }; };
    }
    bridge.platformAccountAction = async ({ action, input }) => {
      fixture.calls.push({ action, input });
      if (action === 'status' && fixture.hold) {
        fixture.hold = false;
        const stale = status();
        return new Promise(resolve => { fixture.release = () => resolve({ ok: true, status: stale }); });
      }
      if (action === 'start') {
        fixture.flow = { id: 'test-' + fixture.loginCount, userCode: 'TEST-' + fixture.loginCount,
          status: 'pending', expiresAt: Date.now() + 600000, nextPollAt: Date.now() + 60000 };
      } else if (action === 'poll' && input.flowId === fixture.flow?.id) {
        fixture.account = people[fixture.loginCount++]; fixture.flow = null;
      } else if (action === 'logout') {
        if (input.accountId !== fixture.account?.id) return { ok: false, code: 'PLATFORM_ACCOUNT_CHANGED' };
        fixture.account = null;
      }
      else if (action === 'devices') return { ok: true, devices: [] };
      return { ok: true, status: status() };
    };
    return bridge;
  }
  // Independent of the order in which the shared fixture installs its preload.
  let value = window.grokbot;
  if (value) value = attach(value);
  Object.defineProperty(window, 'grokbot', { configurable: true, get: () => value, set: bridge => { value = attach(bridge); } });
}

async function scenario(browser, language) {
  const isEnglish = language === 'en';
  const t = (zh, en) => isEnglish ? en : zh;
  const errors = [], requests = [];
  const page = await browser.newPage({
    viewport: { width: isEnglish ? 980 : 1440, height: isEnglish ? 720 : 940 },
    colorScheme: isEnglish ? 'dark' : 'light',
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/142.0.0.0 Safari/537.36 Electron/39.0.0',
    reducedMotion: 'reduce'
  });
  page.setDefaultTimeout(5500);
  await page.route(/^https?:/i, route => { requests.push(route.request().url()); return route.abort(); });
  await page.addInitScript(accountFixture, releaseVersion);
  await seed(page, { root: source, language, errors });
  await page.clock.install();
  const sidebar = page.locator('#sidebar');
  const account = page.locator('#app-rail #ob-sidebar-account');
  const trigger = account.locator('#ob-sidebar-account-trigger');
  const menu = page.locator('#ob-sidebar-account-menu');
  const modal = page.locator('#openbot-platform-account');
  const method = key => menu.locator('[data-account-action=' + JSON.stringify(key) + ']');
  const destinations = [
    ['#btn-cloud', '#cloud-mask', '#cloud-close'],
    ['#btn-agents', '#agent-mask', '#agent-close']
  ];
  const entry = id => menu.locator(id);
  const settingsButton = page.locator('#app-rail #btn-settings');
  const control = key => modal.locator('[data-pa-key=' + JSON.stringify(key) + ']');
  const currentState = state => account.and(page.locator('[data-account-state=' + JSON.stringify(state) + ']')).waitFor({ state: 'visible' });
  const inputs = action => page.evaluate(action => window.sidebarFixture.calls.filter(call => call.action === action).map(call => call.input), action);
  const actionCount = async action => (await inputs(action)).length;
  const focused = async loc => assert.equal(await loc.evaluate(e => e.isConnected && e === document.activeElement), true);
  const focusId = () => page.evaluate(() => document.activeElement?.isConnected ? document.activeElement.id : null);
  const assertFooterFocus = async () => assert.equal(await focusId(), 'ob-sidebar-account-trigger');
  const navigationEffects = () => page.evaluate(() => ({
    account: window.sidebarFixture.calls.filter(call => call.action !== 'status').map(call => call.action),
    unexpected: [...window.sidebarFixture.unexpected],
    tasks: window.__fixture.tasks.length,
    dispatches: window.__fixture.dispatches.length,
    approvals: window.__fixture.approvals.length
  }));
  const updateAccount = async configured => {
    await page.evaluate(configured => {
      window.sidebarFixture.configured = configured;
      window.dispatchEvent(new Event('focus'));
    }, configured);
    await currentState(configured ? 'signed-out' : 'unconfigured');
  };
  async function checkRoutes(state, sessionItems) {
    await currentState(state);
    const before = await navigationEffects();
    await trigger.press('ArrowUp');
    await menu.waitFor({ state: 'visible' });
    assert.equal(await trigger.getAttribute('aria-expanded'), 'true');
    assert.equal(await menu.getByRole('separator').count(), 1);
    assert.deepEqual(await menu.evaluate(el => [...el.querySelectorAll('button')]
      .filter(button => !button.disabled && button.getClientRects().length)
      .map(button => button.id ? '#' + button.id : button.dataset.accountAction)),
    [...sessionItems, ...destinations.map(([id]) => id)]);
    for (const [id] of destinations) {
      assert.equal(await page.locator(id).count(), 1, 'Duplicate app entry: ' + id);
      assert.equal(await entry(id).isVisible(), true, 'Missing bottom account menu entry: ' + id);
      assert.equal(await entry(id).getAttribute('role'), 'menuitem');
    }
    assert.equal(await page.locator('#menu-cloud,#menu-agents,#menu-app-settings').count(), 0,
      'App entries must not also live in the header More menu');
    await focused(entry('#btn-agents'));
    await page.keyboard.press('ArrowUp'); await focused(entry('#btn-cloud'));
    await page.keyboard.press('Escape'); await menu.waitFor({ state: 'hidden' }); await assertFooterFocus();
    assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
    assert.equal(await settingsButton.count(), 1, 'Settings entry must exist once at the bottom of the app rail');
    assert.equal(await entry('#btn-settings').count(), 0, 'Settings must not be duplicated in the account menu');
    for (const [id, surface, close] of destinations) {
      assert.equal(await page.locator(id).isVisible(), false, 'App entry is visible outside the footer menu: ' + id);
      await trigger.press('Enter');
      await entry(id).focus(); await focused(entry(id));
      await page.keyboard.press('Enter');
      await page.locator(surface).waitFor({ state: 'visible' });
      await menu.waitFor({ state: 'hidden' });
      await page.locator(close).click();
      await page.locator(surface).waitFor({ state: 'hidden' });
      await assertFooterFocus();
    }
    assert.equal(await settingsButton.isVisible(), true, 'Settings must stay reachable without opening the account menu');
    await settingsButton.click();
    await page.locator('#set-mask').waitFor({ state: 'visible' });
    await page.locator('#set-close').click();
    await page.locator('#set-mask').waitFor({ state: 'hidden' });
    await focused(settingsButton);
    assert.deepEqual(await navigationEffects(), before, 'App navigation unexpectedly invoked account or business actions');
  }
  const capture = label => evidence && page.screenshot({ path: path.join(evidence, language + '-' + label + '.png') });
  async function geometry() {
    const base = await page.evaluate(() => {
      const el = document.querySelector('#sidebar'), rail = document.querySelector('#app-rail');
      const rect = q => (el.querySelector(q) || rail.querySelector(q)).getBoundingClientRect();
      const brand = rect('.ob-sidebar-brand'), account = rect('#ob-sidebar-account'), nav = rect('#bot-list');
      const grip = rect('.ob-sidebar-window-space');
      const frame = el.getBoundingClientRect(), railFrame = rail.getBoundingClientRect();
      return { width: Math.round(frame.width), stacked: grip.bottom <= brand.top + 1 && brand.bottom <= nav.top + 1 &&
        account.bottom <= railFrame.bottom + 1 && railFrame.bottom - account.bottom <= 14,
        drag: grip.height >= 32, contained: account.left >= railFrame.left && account.right <= railFrame.right };
    });
    assert.equal(base.stacked && base.drag && base.contained, true, JSON.stringify(base));
    return base.width;
  }
  async function visibleBrandAndFooter() {
    await menu.waitFor({ state: 'hidden' });
    const check = await page.evaluate(() => {
      const el = document.querySelector('#sidebar'), rail = document.querySelector('#app-rail');
      const details = selector => {
        const element = el.querySelector(selector) || rail.querySelector(selector), box = element.getBoundingClientRect();
        return { visible: element.checkVisibility({ opacityProperty: true, visibilityProperty: true }),
          width: box.width, height: box.height, inside: box.left >= 0 && box.top >= 0 && box.right <= innerWidth && box.bottom <= innerHeight,
          top: box.top, bottom: box.bottom };
      };
      return { brand: details('.ob-sidebar-brand'), logo: details('.ob-sidebar-brand .logo svg, .ob-sidebar-brand .logo img'),
        version: details('#app-ver'), avatar: details('.ob-account-avatar') };
    });
    for (const item of Object.values(check)) assert.ok(item.visible && item.width > 0 && item.height > 0 && item.inside, JSON.stringify(check));
    assert.ok(check.brand.bottom <= check.avatar.top && check.logo.bottom <= check.avatar.top && check.version.bottom <= check.avatar.top, JSON.stringify(check));
    assert.equal(await sidebar.locator('.ob-sidebar-brand').count(), 1);
    assert.equal(await sidebar.locator(':scope > .ob-sidebar-window-space + .ob-sidebar-brand').count(), 1);
    assert.equal(await sidebar.locator('.ob-sidebar-brand .name').textContent(), 'OpenBot');
    assert.equal(await sidebar.locator('#app-ver').innerText(), 'v' + releaseVersion);
  }
  async function fitPopover() {
    const anchor = await trigger.boundingBox(), panel = await menu.boundingBox();
    const size = page.viewportSize();
    assert.ok(panel.x >= 0 && panel.y >= 0 && panel.x + panel.width <= size.width && panel.y + panel.height <= anchor.y, JSON.stringify({ anchor, panel, size }));
  }
  async function signIn(index) {
    await trigger.press('ArrowDown');
    await focused(method('github'));
    await method('github').press('Enter');
    await modal.getByText('TEST-' + index, { exact: true }).waitFor();
    await focused(control('github'));
    await control('poll').click();
    await currentState('connected');
    await control('close').click();
    await modal.waitFor({ state: 'hidden' });
    await focused(trigger);
  }
  try {
    await currentState('signed-out');
    assert.equal(await sidebar.locator('.ob-sidebar-brand #app-ver').innerText(), 'v' + releaseVersion);
    assert.equal(await sidebar.locator('#btn-cloud:visible,#btn-agents:visible').count(), 0);
    assert.equal(await settingsButton.isVisible(), true);
    assert.ok(await sidebar.locator('#bot-list .bot-select').count() >= 1);
    const handle = page.locator('#sidebar-resize-handle');
    async function dragTo(width) {
      const bounds = await handle.boundingBox();
      const startX = bounds.x + bounds.width / 2;
      const startWidth = await sidebar.evaluate(node => node.getBoundingClientRect().width);
      await page.mouse.move(startX, bounds.y + bounds.height / 2);
      await page.mouse.down();
      await page.mouse.move(startX + width - startWidth, bounds.y + bounds.height / 2);
      await page.mouse.up();
    }
    await dragTo(232);
    assert.equal(await geometry(), 232);
    await visibleBrandAndFooter();
    await checkRoutes('signed-out', ['github']);
    await trigger.press('Enter');
    await entry('#btn-agents').focus();
    const beforeRefresh = await navigationEffects();
    await page.evaluate(() => { window.sidebarFixture.hold = true; window.dispatchEvent(new Event('focus')); });
    await page.waitForFunction(() => !!window.sidebarFixture.release);
    await page.evaluate(async () => {
      const fixture = window.sidebarFixture;
      const release = fixture.release;
      fixture.release = null;
      release();
      await Promise.resolve();
    });
    await focused(entry('#btn-agents'));
    assert.equal(await menu.isVisible(), true, 'Same account refresh closed the menu');
    await updateAccount(false);
    await menu.waitFor({ state: 'hidden' });
    await assertFooterFocus();
    assert.deepEqual(await navigationEffects(), beforeRefresh, 'Account refresh caused a business action');
    await checkRoutes('unconfigured', ['account']);
    await trigger.press('Enter');
    const outside = page.locator('#chat-input');
    await outside.focus();
    await menu.waitFor({ state: 'hidden' });
    await updateAccount(true);
    assert.equal(await focusId(), 'chat-input', 'Account refresh stole focus from a surviving outside control');
    assert.equal(await menu.isVisible(), false, 'Account refresh reopened a dismissed menu');
    assert.deepEqual(await navigationEffects(), beforeRefresh);
    await trigger.press('ArrowDown');
    assert.equal(await menu.getAttribute('aria-label'), t('登入方式', 'Sign-in method'));
    assert.equal(await method('google').isDisabled(), true);
    assert.equal(await method('google').getAttribute('aria-disabled'), 'true');
    await focused(method('github'));
    await page.keyboard.press('ArrowDown'); await focused(entry('#btn-cloud'));
    await page.keyboard.press('ArrowUp'); await focused(method('github'));
    assert.equal(await actionCount('start'), 0);
    await fitPopover();
    await capture('232-sign-in-methods');
    await method('github').press('Escape'); await focused(trigger);
    await menu.waitFor({ state: 'hidden' });
    await trigger.press('ArrowDown');
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await menu.waitFor({ state: 'hidden' });
    assert.equal(await trigger.evaluate(el => document.activeElement === el), false);
    await trigger.click();
    await page.locator('#bot-header').click({ position: { x: 1, y: 2 } });
    await menu.waitFor({ state: 'hidden' });
    await signIn(0);
    assert.equal(await trigger.locator('.ob-account-name').innerText(), 'Alice Fixture');
    assert.equal(await trigger.locator('.ob-account-meta').innerText(), '@alice-fixture · GitHub');
    await visibleBrandAndFooter();
    await capture('232-connected-closed');
    await checkRoutes('connected', ['account', 'switch', 'logout']);
    await trigger.press('Enter');
    await fitPopover();
    await capture('232-connected-menu');
    await page.keyboard.press('Escape');
    await assertFooterFocus();

    // The popup still shows Alice when the next status already belongs to a different account.
    await trigger.press('Enter');
    await page.evaluate(() => { window.sidebarFixture.account = window.sidebarFixture.externalAccount; });
    await method('switch').click();
    await modal.getByText('GitHub · @other-fixture', { exact: true }).waitFor();
    assert.equal(await control('confirm-submit').count(), 0);
    assert.equal(await actionCount('logout'), 0);
    await page.evaluate(() => { window.sidebarFixture.account = window.sidebarFixture.firstAccount; });
    await control('close').click();
    await trigger.locator('.ob-account-meta').getByText('@alice-fixture · GitHub', { exact: true }).waitFor();

    // A fresh identity arriving while Alice's confirmation is visible dismisses that confirmation.
    await trigger.press('Enter');
    await method('logout').click();
    await modal.getByText(t('当前账号：@alice-fixture', 'Current account: @alice-fixture'), { exact: true }).waitFor();
    await page.evaluate(() => { window.sidebarFixture.account = window.sidebarFixture.externalAccount; });
    await page.clock.fastForward(10000);
    await modal.getByText('GitHub · @other-fixture', { exact: true }).waitFor();
    assert.equal(await control('confirm-submit').count(), 0);
    assert.equal(await actionCount('logout'), 0);
    await page.evaluate(() => { window.sidebarFixture.account = window.sidebarFixture.firstAccount; });
    await control('close').click();
    await trigger.locator('.ob-account-meta').getByText('@alice-fixture · GitHub', { exact: true }).waitFor();

    await trigger.press('Enter');
    await focused(method('account'));
    await page.keyboard.press('End'); await focused(entry('#btn-agents'));
    for (const loc of [entry('#btn-cloud'), method('logout')]) {
      await page.keyboard.press('ArrowUp'); await focused(loc);
    }
    await page.keyboard.press('Enter');
    await modal.getByRole('heading', { name: t('退出 OpenBot 账户？', 'Sign out of OpenBot?') }).waitFor();
    assert.equal(await actionCount('logout'), 0);
    await control('confirm-back').press('Escape');
    await control('nav-overview').waitFor();
    await control('close').click();
    await focused(trigger);

    // Capture an old account status, then ensure it cannot repaint after sign-out.
    await page.evaluate(() => { window.sidebarFixture.hold = true; window.dispatchEvent(new Event('focus')); });
    await page.waitForFunction(() => !!window.sidebarFixture.release);
    await trigger.press('Enter');
    await method('switch').click();
    await modal.getByRole('heading', { name: t('切换 OpenBot 账号？', 'Switch OpenBot account?') }).waitFor();
    assert.equal(await actionCount('logout'), 0);
    await control('confirm-submit').click();
    await currentState('signed-out');
    assert.doesNotMatch(await trigger.textContent(), /Alice Fixture|alice-fixture/);
    await page.evaluate(() => window.sidebarFixture.release());
    await control('close').click();
    await signIn(1);
    assert.equal(await trigger.locator('.ob-account-meta').innerText(), '@bob-fixture · GitHub');
    assert.doesNotMatch(await trigger.textContent(), /Alice Fixture|alice-fixture/);

    await dragTo(60);
    assert.equal(await geometry(), 60);
    assert.equal(await account.locator('.ob-account-words').isVisible(), false);
    assert.match(await trigger.getAttribute('aria-label'), /Bob Fixture.*@bob-fixture · GitHub/);
    await visibleBrandAndFooter();
    await capture('060-connected-closed');
    await trigger.press('ArrowDown');
    await fitPopover();
    await capture('060-connected-menu');
    const composer = page.locator('#chat-input');
    const beforeComposer = await composer.inputValue();
    await composer.click();
    await menu.waitFor({ state: 'hidden' });
    await focused(composer);
    assert.equal(await composer.inputValue(), beforeComposer);
    assert.equal(await page.evaluate(() => window.__fixture.tasks.length + window.__fixture.dispatches.length), 0);
    await handle.press('End');
    assert.equal(await geometry(), 360);
    await trigger.press('Enter');
    await fitPopover();
    await capture('360-connected-menu');
    await method('account').press('Escape');
    await focused(trigger);

    await trigger.press('ArrowUp');
    await focused(entry('#btn-agents'));
    for (const loc of [entry('#btn-cloud'), method('logout')]) {
      await page.keyboard.press('ArrowUp'); await focused(loc);
    }
    await page.keyboard.press('Enter');
    await modal.getByRole('heading', { name: t('退出 OpenBot 账户？', 'Sign out of OpenBot?') }).waitFor();
    assert.equal(await actionCount('logout'), 1);
    await control('confirm-submit').click();
    await currentState('signed-out');
    assert.doesNotMatch(await trigger.textContent(), /Bob Fixture|bob-fixture/);
    await control('close').click();
    await focused(trigger);
    assert.deepEqual(await inputs('logout'), [{ accountId: 'account-alice' }, { accountId: 'account-bob' }]);
    assert.deepEqual(await page.evaluate(() => window.sidebarFixture.unexpected), []);
    assert.equal(await page.evaluate(() => window.__fixture.tasks.length + window.__fixture.dispatches.length + window.__fixture.approvals.length), 0);
    assert.deepEqual(errors, []);
    assert.deepEqual(requests, []);
    console.log('PASS', language, 'visible logo/version and 60/232/360 geometry, composer click-through, sign-in method, stale status, account switch, confirmed logout, app settings, focus');
  } catch (error) { await capture('failure'); throw error; }
  finally { await page.close(); }
}
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.OPENBOT_TEST_CHROMIUM || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
  try { for (const language of ['zh-CN', 'en']) await scenario(browser, language); }
  finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
