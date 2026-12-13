'use strict';
// Real renderer with synthetic GitHub, device and sync replies. No network or user profile.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { seed } = require('./settings-renderer-fixture.cjs');
const source = process.env.OPENBOT_UI_ROOT || path.resolve(__dirname, '..');
const releaseVersion = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8')).version;
const out = process.env.OPENBOT_PLATFORM_UI_EVIDENCE;
if (out) fs.mkdirSync(out, { recursive: true });

function installBridge() {
  const now = Date.now();
  const makeAccount = (index) => ({
    id: 'account-' + index,
    provider: 'github', login: index === 1 ? 'alice-fixture' : 'bob-fixture',
    displayName: index === 1 ? 'Alice' : 'Bob',
  });
  const thisDevice = { id: 'mac-this', name: 'This Mac' };
  const other = { id: 'remote-laptop', name: 'Other device ' + 'with a long name '.repeat(8), lastSeenAt: now };
  const record = (id, kind, payload) => ({ id, kind, payload, updatedAt: now });
  const catalogs = {
    'account-1': {
      setting: [record('theme', 'setting', { key: 'theme', value: 'light' })],
      bot: [record('test-bot', 'bot', { name: 'Alice Bot' })],
      chat: [record('alice-chat', 'chat', { title: 'Alice only chat', createdAt: now })],
      message: [record('alice-message', 'message', { chatId: 'alice-chat', role: 'user', text: 'Alice only message <b>plain text</b>', createdAt: now })],
      task: [record('alice-task', 'task', { title: 'Alice only task', status: 'running', summary: 'Synthetic result from the original device' })],
    },
    'account-2': {
      chat: [record('bob-chat', 'chat', { title: 'Bob only chat', createdAt: now })],
    },
  };
  const fixture = window.platformFixture = {
    calls: [], account: null, flow: null, flowCount: 0, devices: [thisDevice, other], enabledKinds: [], cachedDevices: [],
    configured: true, syncState: 'idle', stalePoll: null, staleRecords: null, holdRecords: false, failSync: false,
    conflicts: [{ id: 'fixture-conflict', kind: 'task', title: 'Task record conflict', canKeepLocal: false }]
  };
  const status = () => ({ configured: fixture.configured, connected: !!fixture.account, account: fixture.account,
    device: fixture.account ? thisDevice : null, flow: fixture.flow, devices: fixture.cachedDevices,
    localService: fixture.configured, enabledKinds: fixture.enabledKinds, sync: { state: fixture.syncState, lastSyncedAt: now, pending: 0,
      counts: Object.fromEntries(Object.entries(catalogs[fixture.account?.id] || {}).map(([kind, records]) => [kind, records.length])),
      conflicts: fixture.account ? fixture.conflicts : [] } });
  window.grokbot.platformAccountAction = async ({ action, input }) => {
    fixture.calls.push({ action, input });
    if (action === 'start') {
      const index = ++fixture.flowCount;
      fixture.flow = { id: 'flow-' + index, userCode: 'TEST-' + index, status: 'pending', expiresAt: Date.now() + 600000, nextPollAt: Date.now() + 60000 };
    } else if (action === 'cancel') {
      if (input.flowId === fixture.flow?.id) fixture.flow = null;
    } else if (action === 'poll') {
      if (input.flowId === 'flow-1') return new Promise(resolve => {
        const stale = { ...status(), connected: true, account: makeAccount(1), flow: null };
        fixture.stalePoll = () => resolve({ ok: true, status: stale });
      });
      fixture.account = makeAccount(input.flowId === 'flow-2' ? 1 : 2);
      fixture.flow = null;
      fixture.enabledKinds = [];
      fixture.cachedDevices = [];
    } else if (action === 'openGitHub') {
      return { ok: input.flowId === fixture.flow?.id };
    } else if (action === 'logout') {
      if (input.accountId !== fixture.account?.id) return { ok: false, code: 'PLATFORM_ACCOUNT_CHANGED' };
      fixture.account = null; fixture.cachedDevices = [];
    } else if (action === 'syncNow') {
      if (fixture.failSync) return { ok: false, code: 'NETWORK' };
      fixture.syncState = 'synced';
    } else if (action === 'devices') {
      fixture.cachedDevices = fixture.devices;
      return { ok: true, devices: fixture.devices };
    } else if (action === 'revokeDevice') {
      fixture.devices = fixture.devices.filter(device => device.id !== input.deviceId);
      fixture.cachedDevices = fixture.devices;
    } else if (action === 'publishLocal') {
      fixture.enabledKinds = input.kinds;
    } else if (action === 'resolveConflict') {
      fixture.conflicts = fixture.conflicts.filter(conflict => conflict.id !== input.id);
    } else if (action === 'savePreference') {
      if (fixture.conflicts.some(conflict => conflict.id === 'theme-conflict')) return { ok: false, code: 'PLATFORM_RESOLVE_CONFLICT_FIRST' };
      const records = catalogs[fixture.account.id].setting || (catalogs[fixture.account.id].setting = []);
      const saved = records.find(record => record.id === input.key);
      if (saved) saved.payload.value = input.value;
      else records.push(record(input.key, 'setting', input));
    } else if (action === 'records') {
      let records = catalogs[fixture.account?.id]?.[input.kind] || [];
      if (input.kind === 'message') records = records.filter(record => record.payload.chatId === input.chatId);
      const reply = { ok: true, records };
      if (fixture.holdRecords && input.kind === 'message') return new Promise(resolve => { fixture.staleRecords = () => resolve(reply); });
      return reply;
    }
    return { ok: true, status: status() };
  };
}

async function visible(locator) { await locator.waitFor({ state: 'visible' }); }
async function hidden(locator) { await locator.waitFor({ state: 'hidden' }); }
async function focused(locator) { assert.equal(await locator.evaluate(el => document.activeElement === el), true); }
async function screenshot(page, filename) { if (out) await page.screenshot({ path: path.join(out, filename + '.png') }); }

async function scenario(browser, language) {
  const en = language === 'en';
  const t = (zh, english) => en ? english : zh;
  const errors = [], requests = [];
  const page = await browser.newPage({ viewport: { width: en ? 980 : 1440, height: en ? 720 : 940 }, colorScheme: en ? 'dark' : 'light' });
  page.setDefaultTimeout(5000);
  await page.route(/^https?:/i, route => { requests.push(route.request().url()); return route.abort(); });
  await page.addInitScript(version => {
    function attach(bridge) { bridge.info = async () => ({ version }); return bridge; }
    let value = window.grokbot;
    if (value) value = attach(value);
    Object.defineProperty(window, 'grokbot', { configurable: true, get: () => value, set: bridge => { value = attach(bridge); } });
  }, releaseVersion);
  try { await seed(page, { root: source, language, errors }); }
  catch (error) { throw new Error('Renderer startup failed: ' + errors.join('; '), { cause: error }); }
  await page.waitForFunction(version => document.querySelector('#app-ver')?.textContent === 'v' + version, releaseVersion);
  assert.equal(await page.locator('.ob-sidebar-brand #app-ver').innerText(), 'v' + releaseVersion);
  await page.evaluate(installBridge);
  await page.clock.install();
  const opener = page.locator('#btn-more');
  const footer = page.locator('#app-rail #ob-sidebar-account-trigger');
  const footerMenu = page.locator('#ob-sidebar-account-menu');
  const openAccount = async () => {
    await opener.focus();
    await opener.press('Enter');
    await page.locator('#btn-platform-account').press('Enter');
  };
  const dialog = page.locator('#openbot-platform-account');
  const control = (key) => dialog.locator('[data-pa-key=' + JSON.stringify(key) + ']');
  const action = (name) => page.evaluate(name => window.platformFixture.calls.filter(call => call.action === name).map(call => call.input), name);
  try {
    await page.evaluate(() => {
      window.platformFixture.configured = false;
      window.dispatchEvent(new Event('focus'));
    });
    await visible(page.locator('#ob-sidebar-account[data-account-state="unconfigured"]'));
    await footer.press('ArrowDown');
    const footerAccount = footerMenu.locator('[data-account-action="account"]');
    await focused(footerAccount);
    await page.keyboard.press('Enter');
    await hidden(footerMenu);
    await visible(dialog.getByText(t('此版本尚未配置账户服务。', 'The account service is not configured in this build.')));
    assert.equal(await control('start').count(), 0);
    await page.evaluate(() => {
      window.platformFixture.backgroundEscape = 0;
      document.addEventListener('keydown', event => { if (event.key === 'Escape') window.platformFixture.backgroundEscape++; });
    });
    await page.keyboard.press('Escape'); await hidden(dialog); await focused(footer);
    assert.equal(await page.evaluate(() => window.platformFixture.backgroundEscape), 0);
    assert.deepEqual(await action('start'), []);
    assert.deepEqual(await action('logout'), []);

    await page.evaluate(() => { window.platformFixture.configured = true; });
    await openAccount();
    await visible(control('start'));
    assert.equal(await dialog.getByRole('heading', { name: t('登录 OpenBot', 'Sign in to OpenBot') }).count(), 1);
    assert.deepEqual(await dialog.locator('.pa-scope li').allTextContents(), [t('设置', 'Settings'), t('聊天', 'Chats'), t('任务', 'Tasks')]);
    const localService = dialog.getByText(t('当前使用本机服务，仅用于同一台 Mac 上的隔离资料同步测试。跨设备同步需要各设备都能访问的账户服务。', 'The local service is for testing sync between isolated profiles on this Mac. Sync across devices requires an account service each device can reach.'));
    await visible(localService);
    assert.equal(await dialog.getByText(t('使用同一个 OpenBot 账户，在不同设备查看同步的设置、聊天和任务。', 'Use the same OpenBot account to see synced settings, chats, and tasks across devices.')).count(), 0);
    await screenshot(page, language + '-sign-in');
    await focused(control('close'));
    await page.keyboard.press('Shift+Tab'); await focused(control('start'));
    await page.keyboard.press('Tab'); await focused(control('close'));
    await control('start').press('Enter');
    await visible(dialog.getByText('TEST-1', { exact: true }));
    await focused(control('github'));
    await control('github').click();
    assert.deepEqual(await action('openGitHub'), [{ flowId: 'flow-1' }]);
    await control('poll').click();
    await page.waitForFunction(() => !!window.platformFixture.stalePoll);
    await control('cancel').click();
    await visible(control('start'));
    await control('start').click();
    await visible(dialog.getByText('TEST-2', { exact: true }));
    await page.evaluate(() => window.platformFixture.stalePoll());
    await visible(dialog.getByText('TEST-2', { exact: true }));
    assert.equal(await dialog.getByText('Alice', { exact: true }).count(), 0);
    assert.deepEqual(await action('cancel'), [{ flowId: 'flow-1' }]);
    await screenshot(page, language + '-device-code');
    await control('poll').click();
    await visible(dialog.getByText('GitHub · @alice-fixture', { exact: true }));
    await focused(control('nav-overview'));
    await visible(control('revoke:remote-laptop'));
    assert.deepEqual(await action('devices'), [{}]);
    assert.deepEqual(await action('publishLocal'), []);
    await screenshot(page, language + '-overview');

    await control('publish').click(); await focused(control('confirm-back'));
    const save = control('confirm-submit');
    assert.equal(await save.isDisabled(), true);
    await visible(localService);
    await visible(dialog.getByText(t('勾选聊天或设置时，对应的聊天正文或 Bot 人设会以纯文本上传。请先检查正文中是否包含敏感信息。', 'Selecting Chats or Settings uploads the corresponding chat or Bot persona text as plain text. Check that text for sensitive information first.')));
    await screenshot(page, language + '-sync-scope-unchanged');
    assert.deepEqual(await dialog.getByRole('checkbox').all().then(all => Promise.all(all.map(check => check.isChecked()))), [false, false, false]);
    const primaryStyle = () => save.evaluate(el => {
      const style = getComputedStyle(el);
      const swatch = document.createElement('span');
      swatch.style.backgroundColor = 'var(--mac-action)';
      el.append(swatch);
      const nativeAction = getComputedStyle(swatch).backgroundColor;
      swatch.remove();
      return { background: style.backgroundColor, text: style.color, transition: style.transitionDuration, nativeAction };
    });
    const unchanged = await primaryStyle();
    await control('publish:chat').check();
    assert.equal(await save.isEnabled(), true);
    const changed = await primaryStyle();
    assert.notEqual(changed.background, unchanged.background);
    assert.equal(changed.background, changed.nativeAction);
    assert.equal(changed.text, 'rgb(255, 255, 255)');
    assert.notEqual(changed.text, unchanged.text);
    console.log(language, 'scope primary fill', unchanged.background, '→', changed.background, 'with white text');
    await save.focus();
    await screenshot(page, language + '-sync-scope-enabled');
    await page.keyboard.press('Escape'); await focused(control('publish'));
    assert.deepEqual(await action('publishLocal'), []);
    await control('publish').click();
    await control('publish:setting').check(); await control('publish:chat').check();
    await save.click(); await visible(control('publish'));
    assert.deepEqual(await action('publishLocal'), [{ kinds: ['setting', 'chat'] }]);
    await control('publish').click();
    await control('publish:setting').uncheck(); await control('publish:chat').uncheck();
    await save.click(); await visible(control('publish'));
    assert.deepEqual(await action('publishLocal'), [{ kinds: ['setting', 'chat'] }, { kinds: [] }]);

    await control('nav-setting').click();
    await visible(dialog.getByText('Alice Bot', { exact: true }));
    assert.equal(await control('pref:theme').inputValue(), 'light');
    await page.evaluate(() => {
      window.platformFixture.conflicts.push({ id: 'theme-conflict', kind: 'setting', title: 'Theme preference conflict', canKeepLocal: true });
    });
    await control('pref:theme').selectOption('dark');
    await visible(dialog.getByRole('status').getByText(t('请先到「概览」处理这项设置的同步冲突，再保存。', 'Resolve this setting’s sync conflict in Overview before saving.')));
    assert.equal(await control('pref:theme').inputValue(), 'light');
    await control('nav-overview').click();
    await visible(dialog.getByText('Theme preference conflict'));
    await control('conflict:remote:theme-conflict').click();
    await save.click();
    await hidden(dialog.getByText('Theme preference conflict'));
    await control('nav-setting').click();
    await control('pref:theme').selectOption('dark');
    await visible(control('pref:theme'));
    assert.equal(await control('pref:theme').inputValue(), 'dark');
    assert.deepEqual(await action('savePreference'), [{ key: 'theme', value: 'dark' }, { key: 'theme', value: 'dark' }]);

    await control('nav-chat').click();
    await control('chat:alice-chat').click();
    const message = dialog.getByText('Alice only message <b>plain text</b>', { exact: true });
    await visible(message);
    assert.equal(await dialog.locator('.pa-record-text b').count(), 0);
    assert.deepEqual((await action('records')).at(-1), { kind: 'message', chatId: 'alice-chat' });
    await control('back-chats').click();
    await visible(control('chat:alice-chat'));
    await focused(control('chat:alice-chat'));

    await control('nav-task').click();
    await visible(dialog.getByText('Alice only task', { exact: true }));
    assert.equal(await dialog.locator('textarea,[contenteditable],input').count(), 0);
    assert.equal(await dialog.getByRole('button', { name: /run|resume|stop|运行|恢复|停止/i }).count(), 0);
    await dialog.locator('summary').click();
    await visible(dialog.getByText('Synthetic result from the original device'));
    await screenshot(page, language + '-task-record');

    await control('nav-overview').click();
    await page.evaluate(() => { window.platformFixture.failSync = true; });
    await control('sync').click();
    await visible(dialog.getByRole('status').getByText(t('操作未完成，请重试。', 'The action could not finish. Try again.')));
    await page.evaluate(() => { window.platformFixture.failSync = false; });
    await control('sync').click();
    await visible(dialog.getByText(t('已同步', 'Synced'), { exact: true }));
    assert.equal(await control('conflict:local:fixture-conflict').count(), 0);
    await control('conflict:remote:fixture-conflict').click(); await save.click();
    await hidden(dialog.getByText('Task record conflict'));
    assert.deepEqual(await action('resolveConflict'), [{ id: 'theme-conflict', choice: 'remote' }, { id: 'fixture-conflict', choice: 'remote' }]);
    assert.equal(await control('revoke:mac-this').count(), 0);
    await control('revoke:remote-laptop').click();
    await visible(dialog.getByRole('heading', { name: t('撤销设备登录？', 'Sign this device out?') }));
    assert.deepEqual(await action('revokeDevice'), []);
    await save.click(); await hidden(control('revoke:remote-laptop'));
    assert.deepEqual(await action('revokeDevice'), [{ deviceId: 'remote-laptop' }]);

    await control('nav-chat').click();
    await page.evaluate(() => { window.platformFixture.holdRecords = true; });
    await control('chat:alice-chat').click();
    await page.waitForFunction(() => !!window.platformFixture.staleRecords);
    await page.keyboard.press('Escape'); await hidden(dialog); await focused(opener);
    await openAccount();
    await control('logout').click(); await save.click();
    await visible(control('start'));
    assert.deepEqual(await action('logout'), [{ accountId: 'account-1' }]);
    await control('start').click(); await visible(dialog.getByText('TEST-3', { exact: true }));
    await control('poll').click();
    await visible(dialog.getByText('GitHub · @bob-fixture', { exact: true }));
    await control('nav-chat').click();
    await visible(dialog.getByText('Bob only chat', { exact: true }));
    await page.evaluate(() => window.platformFixture.staleRecords());
    await visible(dialog.getByText('Bob only chat', { exact: true }));
    assert.equal(await dialog.getByText(/Alice only/).count(), 0);
    const fit = await dialog.evaluate(el => {
      const b = el.getBoundingClientRect();
      return b.left >= 0 && b.top >= 0 && b.right <= innerWidth && b.bottom <= innerHeight && el.scrollWidth <= el.clientWidth;
    });
    assert.equal(fit, true);
    await page.evaluate(() => { window.platformFixture.account = null; window.platformFixture.syncState = 'signed_out'; });
    await page.clock.fastForward(10000);
    await visible(control('start'));
    assert.equal(await dialog.getByText(/Bob only/).count(), 0);
    await page.keyboard.press('Escape'); await hidden(dialog); await focused(opener);
    assert.equal(await page.locator('.ob-sidebar-brand #app-ver').innerText(), 'v' + releaseVersion);
    assert.deepEqual(errors, []);
    assert.deepEqual(requests, []);
    assert.equal(await page.evaluate(() => window.__fixture.dispatches.length + window.__fixture.tasks.length), 0);
    console.log('PASS', language, 'account entry, focus, stale login, scope, preferences, read-only replicas, retry, conflict, revocation, account switching');
  } catch (error) {
    await screenshot(page, language + '-failure');
    throw error;
  } finally {
    await page.close();
  }
}

(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.OPENBOT_TEST_CHROMIUM || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true
  });
  try {
    for (const language of ['zh-CN', 'en']) await scenario(browser, language);
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
