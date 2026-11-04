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
  const fixture = window.sidebarFixture = { account: null, flow: null, calls: [], loginCount: 0, configured: true, hold: false, release: null, firstAccount: people[0], externalAccount: { id: 'account-other', provider: 'github', displayName: 'Other fixture', login: 'other-fixture' } };
  const status = () => ({ configured: fixture.configured, connected: !!fixture.account, account: fixture.account,
    flow: fixture.flow, sync: { state: 'idle', counts: {}, enabledKinds: [] }, devices: [] });
  function attach(bridge) {
    bridge.info = async () => ({ version });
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
  const account = sidebar.locator('#ob-sidebar-account');
  const trigger = account.locator('#ob-sidebar-account-trigger');
  const menu = page.locator('#ob-sidebar-account-menu');
  const modal = page.locator('#openbot-platform-account');
  const method = key => menu.locator('[data-account-action=' + JSON.stringify(key) + ']');
  const control = key => modal.locator('[data-pa-key=' + JSON.stringify(key) + ']');
  const currentState = state => account.and(page.locator('[data-account-state=' + JSON.stringify(state) + ']')).waitFor({ state: 'visible' });
  const inputs = action => page.evaluate(action => window.sidebarFixture.calls.filter(call => call.action === action).map(call => call.input), action);
  const actionCount = async action => (await inputs(action)).length;
  const focused = async loc => assert.equal(await loc.evaluate(e => e === document.activeElement), true);
  const capture = label => evidence && page.screenshot({ path: path.join(evidence, language + '-' + label + '.png') });
  async function geometry() {
    const base = await sidebar.evaluate(el => {
      const rect = q => el.querySelector(q).getBoundingClientRect();
      const brand = rect('.ob-sidebar-brand'), account = rect('#ob-sidebar-account'), nav = rect('.side-navigation');
      const grip = rect('.ob-sidebar-window-space');
      const frame = el.getBoundingClientRect();
      return { width: Math.round(frame.width), stacked: nav.bottom <= brand.top && brand.bottom <= account.top && account.bottom <= frame.bottom && frame.bottom - account.bottom <= 10,
        drag: grip.height >= 40, contained: account.left >= frame.left && account.right <= frame.right };
    });
    assert.equal(base.stacked && base.drag && base.contained, true, JSON.stringify(base));
    return base.width;
  }
  async function visibleFooter() {
    await menu.waitFor({ state: 'hidden' });
    const check = await sidebar.evaluate(el => {
      const details = selector => {
        const element = el.querySelector(selector), box = element.getBoundingClientRect();
        return { visible: element.checkVisibility({ opacityProperty: true, visibilityProperty: true }),
          width: box.width, height: box.height, inside: box.left >= 0 && box.top >= 0 && box.right <= innerWidth && box.bottom <= innerHeight,
          top: box.top, bottom: box.bottom };
      };
      return { brand: details('.ob-sidebar-brand'), logo: details('.ob-sidebar-brand .logo svg, .ob-sidebar-brand .logo img'),
        version: details('#app-ver'), avatar: details('.ob-account-avatar') };
    });
    for (const item of Object.values(check)) assert.ok(item.visible && item.width > 0 && item.height > 0 && item.inside, JSON.stringify(check));
    assert.ok(check.brand.bottom <= check.avatar.top && check.logo.bottom <= check.avatar.top && check.version.bottom <= check.avatar.top, JSON.stringify(check));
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
    assert.equal(await sidebar.locator('.side-navigation button:visible').count(), 3);
    assert.ok(await sidebar.locator('#bot-list .bot-select').count() >= 1);
    const handle = page.locator('#sidebar-resize-handle');
    async function dragTo(width) {
      const bounds = await handle.boundingBox();
      await page.mouse.move(bounds.x + 4, bounds.y + bounds.height / 2);
      await page.mouse.down();
      await page.mouse.move(width, bounds.y + bounds.height / 2);
      await page.mouse.up();
    }
    await dragTo(232);
    assert.equal(await geometry(), 232);
    await trigger.press('ArrowDown');
    assert.equal(await menu.getAttribute('aria-label'), t('登入方式', 'Sign-in method'));
    assert.equal(await method('google').isDisabled(), true);
    assert.equal(await method('google').getAttribute('aria-disabled'), 'true');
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
    await visibleFooter();
    await capture('232-connected-closed');
    await trigger.press('Enter');
    await fitPopover();
    await capture('232-connected-menu');
    await method('account').press('ArrowDown'); await focused(method('settings'));
    await method('settings').press('Enter');
    await page.locator('#set-mask').waitFor({ state: 'visible' });
    await page.locator('#set-close').click();
    await focused(trigger);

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
    await method('account').press('End'); await focused(method('logout'));
    await method('logout').press('Enter');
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
    await visibleFooter();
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
    await focused(method('logout'));
    await method('logout').press('Enter');
    await modal.getByRole('heading', { name: t('退出 OpenBot 账户？', 'Sign out of OpenBot?') }).waitFor();
    assert.equal(await actionCount('logout'), 1);
    await control('confirm-submit').click();
    await currentState('signed-out');
    assert.doesNotMatch(await trigger.textContent(), /Bob Fixture|bob-fixture/);
    await control('close').click();
    await focused(trigger);
    assert.deepEqual(await inputs('logout'), [{ accountId: 'account-alice' }, { accountId: 'account-bob' }]);
    assert.equal(await page.evaluate(() => window.__fixture.tasks.length + window.__fixture.dispatches.length), 0);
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
