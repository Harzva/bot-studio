'use strict';

// Real renderer with a deterministic bridge fixture. This never starts the
// desktop app, attaches to real accounts, or asks the system to control apps.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright-core');
const { more } = require('./ui-helpers');

const root = path.resolve(__dirname, '..');
const runRoot = path.dirname(root);
const output = path.resolve(process.env.OPENBOT_CUA_UI_EVIDENCE || path.join(runRoot, 'evidence/cua-ui-next'));
fs.mkdirSync(output, { recursive: true });
const screenshots = [];
const checks = [];
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

function record(name, detail) {
  checks.push({ name, detail: detail || null });
  console.log('PASS ' + name);
}

function capabilitySnapshot(kind = 'local') {
  const local = kind === 'local';
  const unsupported = { state: 'unsupported', code: 'CUA_LOCAL_REQUIRED',
    reason: 'Cua requires a verified local Bot.', reasonZh: 'CUA 需要已确认的本机 Bot。', enabled: true, driverVersion: '0.38.0' };
  return {
    version: 1,
    target: { kind: local ? 'local' : 'node', id: local ? 'local' : 'node-fixture',
      name: local ? 'This device' : 'Fixture node', verified: true },
    executor: { kind: 'cli', id: 'codex', name: 'Codex fixture' },
    nativeBrowserSupported: local,
    permissionMode: 'tools',
    nativeMacSupported: local,
    nativeMacPermissionMode: 'tools',
    macComputer: local ? { state: 'ready', code: 'MAC_AVAILABLE',
      reason: 'Mac tools are available; each operation checks permissions again.',
      reasonZh: 'Mac 工具可用；每次操作仍会复核权限。', enabled: true } : unsupported,
    nativeCuaSupported: local,
    nativeCuaPermissionMode: 'tools',
    cuaComputer: local ? { state: 'unknown', code: 'CUA_PERMISSION_UNCHECKED',
      reason: 'Controls existing local application windows. Runtime integrity and macOS permissions are checked when the turn starts.',
      reasonZh: '操作本机已有应用窗口；执行时核对驱动完整性与 macOS 权限。', enabled: true, driverVersion: '0.38.0' } : unsupported,
    browserDom: { state: local ? 'ready' : 'unsupported',
      reason: local ? 'Website controls are available.' : 'This remote executor has no verified browser connection.',
      reasonZh: local ? '网页控件可用。' : '此远程执行器尚未确认浏览器连接。' },
    browserVisual: { state: local ? 'ready' : 'unsupported',
      reason: local ? 'Browser screenshots and pointer actions are available.' : 'Browser screenshots are unavailable.',
      reasonZh: local ? '浏览器截图与坐标操作可用。' : '浏览器截图不可用。' },
    nativeDesktop: local ? { state: 'ready', code: 'CUA_PERMISSION_UNCHECKED',
      reason: 'Controls existing local application windows.', reasonZh: '操作本机已有应用窗口。' } : unsupported,
    remoteDesktop: { state: 'unsupported', code: 'FIXTURE_REMOTE_VIEW_UNAVAILABLE',
      reason: 'Remote viewing is not available in this fixture.', reasonZh: '此样例不提供远程观看。' },
    requestRequired: true
  };
}

function chromiumPath() {
  const candidates = [
    process.env.OPENBOT_TEST_CHROMIUM,
    '/Users/mac/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  ].filter(Boolean);
  const executablePath = candidates.find(candidate => fs.existsSync(candidate));
  if (!executablePath) throw new Error('No existing headless Chromium executable was found.');
  return executablePath;
}

async function openFixture(browser, { language = 'zh-CN', width = 1280, kind = 'local' } = {}) {
  const context = await browser.newContext({ viewport: { width, height: 820 }, colorScheme: 'light', reducedMotion: 'reduce' });
  const page = await context.newPage();
  const errors = [];
  page.setDefaultTimeout(12000);
  await page.route(/^https?:/, route => route.abort());
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(({ language, kind }) => {
    const state = {
      version: 4, activeId: 'owned_cua', primaryBotId: 'owned_cua', botMode: 'normal', view: 'chat', configOpen: false,
      showProgress: false, showToolDetails: false, showBotInteractions: false,
      shared: { files: [], skills: [] },
      bots: [{ id: 'owned_cua', name: 'CUA UI Fixture', avatar: 'pal-sprout', color: '#5b8cff', model: 'fixture-model',
        providerId: '', persona: '', temperature: 0.2, toolsEnabled: true, containerEnabled: false,
        executionLocation: kind === 'local' ? 'local' : 'node', nodeHostId: kind === 'local' ? '' : 'node-fixture',
        permissionRevision: 1, settingsRevision: 1,
        agent: { id: 'codex', name: 'Codex fixture', transport: 'cli', model: 'fixture-model' },
        messages: [], files: [], skills: [], channels: {}, memory: { profile: '', journal: [] }, createdAt: 1 }]
    };
    const fixture = { state, snapshot: kind === 'local' ? {
      version: 1, target: { kind: 'local', id: 'local', name: 'This device', verified: true },
      executor: { kind: 'cli', id: 'codex', name: 'Codex fixture' }, nativeBrowserSupported: true, permissionMode: 'tools',
      nativeMacSupported: true, nativeMacPermissionMode: 'tools',
      macComputer: { state: 'ready', code: 'MAC_AVAILABLE', reason: 'Mac tools are available; each operation checks permissions again.', reasonZh: 'Mac 工具可用；每次操作仍会复核权限。', enabled: true },
      nativeCuaSupported: true, nativeCuaPermissionMode: 'tools',
      cuaComputer: { state: 'unknown', code: 'CUA_PERMISSION_UNCHECKED',
        reason: 'Controls existing local application windows. Runtime integrity and macOS permissions are checked when the turn starts.',
        reasonZh: '操作本机已有应用窗口；执行时核对驱动完整性与 macOS 权限。', enabled: true, driverVersion: '0.38.0' },
      browserDom: { state: 'ready', reason: 'Website controls are available.', reasonZh: '网页控件可用。' },
      browserVisual: { state: 'ready', reason: 'Browser screenshots and pointer actions are available.', reasonZh: '浏览器截图与坐标操作可用。' },
      nativeDesktop: { state: 'ready', code: 'CUA_PERMISSION_UNCHECKED', reason: 'Controls existing local application windows.', reasonZh: '操作本机已有应用窗口。' },
      remoteDesktop: { state: 'unsupported', code: 'FIXTURE_REMOTE_VIEW_UNAVAILABLE', reason: 'Remote viewing is not available in this fixture.', reasonZh: '此样例不提供远程观看。' }, requestRequired: true
    } : {
      version: 1, target: { kind: 'node', id: 'node-fixture', name: 'Fixture node', verified: true },
      executor: { kind: 'cli', id: 'codex', name: 'Codex fixture' }, nativeBrowserSupported: false, permissionMode: 'tools',
      nativeMacSupported: false, nativeMacPermissionMode: 'tools',
      macComputer: { state: 'unsupported', code: 'MAC_LOCAL_REQUIRED', reason: 'Mac control requires a verified local Bot.', reasonZh: 'Mac 操作需要已确认的本机 Bot。', enabled: false },
      nativeCuaSupported: false, nativeCuaPermissionMode: 'tools',
      cuaComputer: { state: 'unsupported', code: 'CUA_LOCAL_REQUIRED', reason: 'Cua requires a verified local Bot.', reasonZh: 'CUA 需要已确认的本机 Bot。', enabled: false, driverVersion: '0.38.0' },
      browserDom: { state: 'unsupported', reason: 'This remote executor has no verified browser connection.', reasonZh: '此远程执行器尚未确认浏览器连接。' },
      browserVisual: { state: 'unsupported', reason: 'Browser screenshots are unavailable.', reasonZh: '浏览器截图不可用。' },
      nativeDesktop: { state: 'unsupported', code: 'CUA_LOCAL_REQUIRED', reason: 'Cua requires a verified local Bot.', reasonZh: 'CUA 需要已确认的本机 Bot。' },
      remoteDesktop: { state: 'unsupported', code: 'FIXTURE_REMOTE_VIEW_UNAVAILABLE', reason: 'Remote viewing is not available in this fixture.', reasonZh: '此样例不提供远程观看。' }, requestRequired: true
    }, requests: [], callbacks: { done: [], error: [] } };
    if (kind === 'remote-browser') {
      fixture.snapshot.nativeBrowserSupported = true;
      fixture.snapshot.browserDom = { state: 'ready', reason: 'Browser controls are available on this remote executor.', reasonZh: '此远端执行器可使用浏览器控件。' };
      fixture.snapshot.browserVisual = { state: 'ready', reason: 'Browser screenshots are available.', reasonZh: '浏览器截图可用。' };
    }
    const noop = () => {};
    window.__cuaFixture = fixture;
    window.grokbot = {
      uiLanguage: language, isDesktop: true, platform: 'darwin',
      info: async () => ({ version: 'fixture' }),
      loadState: async () => structuredClone(fixture.state),
      saveState: async next => { Object.assign(fixture.state, structuredClone(next)); return { ok: true }; },
      getConfig: async () => ({ hasKey: false, profiles: [], activeProfileId: '', model: 'fixture-model' }),
      channelStatus: async () => ({}), listTasks: async () => ({ ok: true, tasks: [] }),
      listAgents: async () => ({ ok: true, agents: [] }),
      listCreationExecutors: async () => ({ ok: true, defaultExecutorId: 'dsh', executors: [] }),
      listBotShortcuts: async ({ botId }) => ({ ok: true, botId, revision: 0, items: [], features: [] }),
      superbotStatus: async () => ({ enabled: false }), superbotSetEnabled: async () => ({ ok: true, enabled: false }),
      computerCapabilities: async botId => fixture.probe ? fixture.probe(botId) : structuredClone(fixture.snapshot),
      toolPermissions: async () => ({ ok: true, alwaysAsk: [], delegated: [], autoRun: [] }),
      chat: async request => { fixture.requests.push(request); return { ok: true }; },
      llmStop: async () => ({ ok: true }),
      onDelta: noop, onDone: callback => { fixture.callbacks.done.push(callback); },
      onError: callback => { fixture.callbacks.error.push(callback); }, onStatus: noop,
      onChannelStatus: noop, onChannelMessage: noop, onTaskUpdate: noop, onToolApproval: noop,
      onToolEvent: noop, onScreenUpdate: noop, onStateChanged: noop, onConfigChanged: noop
    };
  }, { language, kind });
  const url = pathToFileURL(path.join(root, 'renderer/index.html'));
  url.searchParams.set('uiLanguage', language);
  await page.goto(url.href);
  await page.locator('#chat-input').waitFor({ state: 'attached' });
  try { await page.waitForFunction(() => !!window.grokbot && !!document.querySelector('#btn-more')); }
  catch (error) { console.error('Fixture boot diagnostics', { url: page.url(), errors, body: (await page.locator('body').innerText()).slice(0, 1800) }); throw error; }
  return { context, page, errors, kind, language, width };
}

async function revealComputerControls(page) {
  if (!await page.locator('#inspector-tools #computer-capabilities').isVisible()) await more(page, '#menu-native-computer');
  await page.locator('#inspector-tools #computer-capabilities').waitFor({ state: 'visible' });
}

async function waitForComputerMode(page, supported = true) {
  await revealComputerControls(page);
  await page.waitForFunction(() => !!document.querySelector('#computer-capabilities details summary'));
  await page.waitForFunction(expected => {
    const mode = document.querySelector('#native-browser-choice');
    return !!mode && mode.hidden === !expected;
  }, supported);
  if (supported) await page.locator('#native-computer-mode').waitFor({ state: 'visible' });
}

async function capture(page, name) {
  const file = name + '.png';
  await page.screenshot({ path: path.join(output, file) });
  if (name.startsWith('local-')) {
    const controlFile = name + '-computer-controls.png';
    await page.locator('#inspector-tools .native-computer-controls').screenshot({ path: path.join(output, controlFile) });
    screenshots.push(controlFile);
  }
  screenshots.push(file);
}

async function sendAndComplete(page, expectedMode, text) {
  const before = await page.evaluate(() => window.__cuaFixture.requests.length);
  await page.fill('#chat-input', text);
  await page.locator('#btn-send').click();
  await page.waitForFunction(count => window.__cuaFixture.requests.length === count + 1, before);
  const request = await page.evaluate(() => window.__cuaFixture.requests.at(-1));
  if (expectedMode === undefined) assert.equal(Object.hasOwn(request, 'computerUse'), false);
  else assert.equal(request.computerUse, expectedMode);
  await page.evaluate(request => {
    const fixture = window.__cuaFixture;
    fixture.callbacks.done.forEach(callback => callback({ streamId: request.streamId, botId: request.botId, text: 'fixture complete' }));
  }, request);
  await page.waitForFunction(() => !document.querySelector('#btn-send').getAttribute('aria-label')?.includes('停止'));
  return request;
}

(async () => {
  const browser = await chromium.launch({ executablePath: chromiumPath(), headless: true,
    args: ['--no-first-run', '--no-default-browser-check', '--disable-gpu', '--disable-background-networking'] });
  try {
    // Capture the actual renderer controls at the reference and narrower widths
    // in both product languages. The full page is the renderer; no HTML mock is used.
    for (const language of ['zh-CN', 'en']) {
      for (const width of [1280, 980]) {
        const fixture = await openFixture(browser, { language, width, kind: 'local' });
        const { page } = fixture;
        assert.equal(await page.locator('#config-panel').evaluate(panel => panel.classList.contains('collapsed')), true);
        assert.equal(await page.locator('.composer-tools-actions #native-computer-mode, .composer-tools-actions #native-browser-toggle').count(), 0);
        await waitForComputerMode(page);
        await page.waitForFunction(() => ['#native-computer-mode', '#native-browser-toggle'].every(selector => {
          const control = document.querySelector(selector);
          const { x, y, width, height } = control.getBoundingClientRect();
          return control.contains(document.elementFromPoint(x + width / 2, y + height / 2));
        }));
        assert.equal(await page.locator('#native-computer-mode option[value="cua"]').textContent(), language === 'en' ? 'Local apps (CUA)' : '本机应用（CUA）');
        assert.equal(await page.locator('#native-computer-mode option[value="cua"]').isDisabled(), false);
        await page.locator('#native-computer-mode').selectOption('cua');
        assert.equal(await page.locator('#native-computer-mode').inputValue(), 'cua');
        assert.equal(await page.locator('#native-browser-toggle').isVisible(), true);
        assert((await page.locator('#native-browser-toggle').getAttribute('title')).includes(language === 'en' ? 'current sign-in' : '当前登录状态'));
        const row = await page.locator('#inspector-tools').evaluate(element => {
          const mode = document.querySelector('#native-browser-choice').getBoundingClientRect();
          const next = document.querySelector('#native-browser-toggle').getBoundingClientRect();
          const tools = element.getBoundingClientRect();
          return { left: Math.min(mode.left, next.left), right: Math.max(mode.right, next.right), toolsLeft: tools.left, toolsRight: tools.right };
        });
        assert(row.toolsLeft <= row.left && row.right <= row.toolsRight, JSON.stringify(row));
        assert.equal(await page.locator('#config-panel').evaluate(panel => panel.classList.contains('collapsed')), false);
        await capture(page, 'local-' + language + '-' + width);
        assert.deepEqual(fixture.errors, [], fixture.errors.join('\n'));
        await fixture.context.close();
      }
    }
    record('More opens computer controls in the Bot tools pane in zh/en at 1280/980 widths');

    for (const language of ['zh-CN', 'en']) {
      const recovery = await openFixture(browser, { language, width: 980, kind: 'local' });
      const { page } = recovery;
      await page.evaluate(() => {
        const fixture = window.__cuaFixture;
        fixture.probeCount = 0;
        fixture.probe = () => {
          if (++fixture.probeCount === 1) return { ok: false, message: 'Internal probe failure fixture' };
          return new Promise(resolve => { fixture.resumeProbe = () => resolve(structuredClone(fixture.snapshot)); });
        };
      });
      await more(page, '#menu-native-computer');
      const retry = page.locator('#computer-probe-retry');
      await retry.waitFor({ state: 'visible' });
      assert.equal(await retry.textContent(), language === 'en' ? 'Retry' : '重试');
      assert.doesNotMatch(await page.locator('#computer-probe-status').textContent(), /Internal probe/);
      assert.equal(await page.locator('#native-computer-mode').isDisabled(), true);
      await capture(page, 'browser-retry-' + language + '-980');
      await retry.click();
      await page.waitForFunction(() => typeof window.__cuaFixture.resumeProbe === 'function');
      assert.equal(await retry.getAttribute('aria-disabled'), 'true');
      assert.equal(await page.locator('#computer-capabilities').getAttribute('aria-busy'), 'true');
      await page.evaluate(() => window.__cuaFixture.resumeProbe());
      await retry.waitFor({ state: 'hidden' });
      await page.waitForFunction(() => document.activeElement?.id === 'native-computer-mode');
      assert.equal(await page.locator('#native-browser-toggle').getAttribute('aria-pressed'), 'false');
      assert.equal(await page.evaluate(() => window.__cuaFixture.probeCount), 2);
      assert.deepEqual(recovery.errors, [], recovery.errors.join('\n'));
      await recovery.context.close();
    }
    record('failed capability checks show an in-place retry in zh/en and do not authorize turns');

    // An explicitly unsupported remote target keeps CUA disabled and explains why.
    for (const language of ['zh-CN', 'en']) {
      const fixture = await openFixture(browser, { language, width: 980, kind: 'remote' });
      const { page } = fixture;
      await waitForComputerMode(page, false);
      assert.equal(await page.locator('#native-computer-mode option[value="cua"]').isDisabled(), true);
      assert.equal(await page.locator('#native-computer-mode').isDisabled(), true);
      assert.equal(await page.locator('#native-browser-choice').isHidden(), true);
      assert.equal(await page.locator('#native-browser-toggle').isDisabled(), true);
      assert.equal(await page.locator('#native-browser-toggle').isHidden(), true);
      assert.equal(await page.locator('#native-browser-toggle').getAttribute('data-cua-ready'), 'false');
      assert((await page.locator('#native-computer-mode option[value="cua"]').getAttribute('title')).includes(language === 'en' ? 'verified local Bot' : '本机 Bot'));
      assert((await page.locator('#native-computer-mode option[value="cua"]').getAttribute('title')).includes(language === 'en' ? 'verified local Bot' : '本机 Bot'));
      await capture(page, 'remote-cua-disabled-' + language + '-980');
      assert.deepEqual(fixture.errors, [], fixture.errors.join('\n'));
      await fixture.context.close();
    }
    record('unsupported remote capability hides the controls and leaves the capability details visible');

    // A remote browser mode can be supported while Mac and CUA remain unavailable.
    const remoteBrowser = await openFixture(browser, { language: 'en', width: 980, kind: 'remote-browser' });
    await waitForComputerMode(remoteBrowser.page);
    assert.equal(await remoteBrowser.page.locator('#native-computer-mode').inputValue(), 'browser');
    assert.equal(await remoteBrowser.page.locator('#native-computer-mode option[value="browser"]').isDisabled(), false);
    assert.equal(await remoteBrowser.page.locator('#native-computer-mode option[value="mac"]').evaluate(option => option.disabled), true);
    assert.equal(await remoteBrowser.page.locator('#native-computer-mode option[value="cua"]').evaluate(option => option.disabled), true);
    assert.equal(await remoteBrowser.page.locator('#native-browser-toggle').getAttribute('data-cua-ready'), 'false');
    await capture(remoteBrowser.page, 'remote-browser-only-cua-disabled-en-980');
    assert.deepEqual(remoteBrowser.errors, [], remoteBrowser.errors.join('\n'));
    await remoteBrowser.context.close();
    record('browser-only remote snapshot offers Browser and keeps Mac/CUA disabled');

    // Route CUA, browser, and legacy Mac distinctly; each selection is consumed
    // on send and cannot leak into the following ordinary turn.
    const fixture = await openFixture(browser, { language: 'en', width: 1280, kind: 'local' });
    const { page } = fixture;
    await waitForComputerMode(page);
    const mode = page.locator('#native-computer-mode'), arm = page.locator('#native-browser-toggle');
    for (const value of ['cua', 'browser', 'mac']) {
      await mode.selectOption(value);
      await arm.click();
      assert.equal(await arm.getAttribute('aria-pressed'), 'true');
      const expected = value;
      await sendAndComplete(page, expected, 'fixture ' + value);
      assert.equal(await arm.getAttribute('aria-pressed'), 'false', value + ' selection is consumed after send');
      assert.equal(await arm.isDisabled(), false);
      await sendAndComplete(page, undefined, 'ordinary after ' + value);
    }
    record('CUA, browser, and legacy Mac dispatch independently and clear after one message');
    assert.deepEqual(fixture.errors, [], fixture.errors.join('\n'));
    await fixture.context.close();

    // A changed capability snapshot between selection and dispatch rejects the
    // stale CUA choice before chat reaches the bridge.
    const stale = await openFixture(browser, { language: 'zh-CN', width: 980, kind: 'local' });
    await waitForComputerMode(stale.page);
    await stale.page.locator('#native-computer-mode').selectOption('cua');
    await stale.page.locator('#native-browser-toggle').click();
    assert.equal(await stale.page.locator('#native-browser-toggle').getAttribute('aria-pressed'), 'true');
    await stale.page.evaluate(() => { window.__cuaFixture.snapshot.cuaComputer.reason = 'Changed after selection.'; });
    await stale.page.fill('#chat-input', 'stale CUA selection');
    await stale.page.locator('#btn-send').click();
    await stale.page.waitForFunction(() => document.querySelector('#toast')?.textContent.includes('电脑操作能力或权限已变化'));
    assert.equal(await stale.page.evaluate(() => window.__cuaFixture.requests.length), 0);
    assert.equal(await stale.page.locator('#native-browser-toggle').getAttribute('aria-pressed'), 'false');
    assert.deepEqual(stale.errors, [], stale.errors.join('\n'));
    await stale.context.close();
    record('stale CUA capability snapshot blocks dispatch and clears the one-message selection');

    fs.writeFileSync(path.join(output, 'checks.json'), JSON.stringify({ screenshots, checks }, null, 2));
  } finally {
    await browser.close();
  }
})().catch(error => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
