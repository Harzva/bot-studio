'use strict';
// 真实 renderer + 合成 bridge：不启动 Electron、不连账号、不读真实资料。
// 这里要证明的是「界面说的是不是执行时会做的事」，以及读不到时会不会假装没事。
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright-core');
const { revealInspector } = require('./ui-helpers');

const root = path.resolve(__dirname, '..');
const out = process.env.OPENBOT_PERMISSION_EVIDENCE || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-perm-evidence-'));
fs.mkdirSync(out, { recursive: true });
const checks = [];
let browser;

const CATALOG = {
  ok: true,
  scope: 'builtin-local',
  alwaysAsk: [
    { name: 'files_write', title: '写文件', risk: 'confirm' },
    { name: 'screen_click', title: '点击屏幕', risk: 'danger' }
  ],
  delegated: [
    { name: 'settings_update', title: '修改配置', risk: 'confirm' }
  ],
  autoRun: [
    { name: 'files_read', title: '读文件', risk: 'safe' },
    { name: 'browser_snapshot', title: '读取网页', risk: 'safe' },
    { name: 'phone_observe', title: '查看手机画面', risk: 'safe' }
  ]
};

function bot(id, name) {
  return { id, name, avatar: 'pal-sprout', color: '#5b8cff', model: 'fixture', persona: '',
    temperature: 0.7, toolsEnabled: true, messages: [], files: [], skills: [], channels: {},
    memory: { profile: '', journal: [] } };
}

async function openPage(catalogResponse) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 940 }, colorScheme: 'light', reducedMotion: 'reduce' });
  page.setDefaultTimeout(10000);
  const errors = [];
  await page.route(/^https?:/, route => route.abort());
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(({ catalog }) => {
    const noop = () => {};
    const state = { version: 4, activeId: 'owned', primaryBotId: 'owned', view: 'chat', configOpen: true,
      showProgress: true, showBotInteractions: false,
      bots: [Object.assign({}, {
        id: 'owned', name: 'Owned Bot', avatar: 'pal-sprout', color: '#5b8cff', model: 'fixture', persona: '',
        temperature: 0.7, toolsEnabled: true, messages: [], files: [], skills: [], channels: {},
        memory: { profile: '', journal: [] }
      })], shared: { files: [], skills: [] } };
    window.__permCalls = 0;
    window.grokbot = {
      isDesktop: true,
      info: async () => ({ version: 'fixture' }),
      loadState: async () => state,
      saveState: async next => { Object.assign(state, next); return { ok: true }; },
      getConfig: async () => ({ hasKey: false, profiles: [], model: 'fixture' }),
      channelStatus: async () => ({}),
      listTasks: async () => ({ ok: true, tasks: [] }),
      listAgents: async () => ({ ok: true, agents: [] }),
      listCreationExecutors: async () => ({ ok: true, defaultExecutorId: 'dsh', executors: [] }),
      toolPermissions: async () => { window.__permCalls += 1; return catalog; },
      onDelta: noop, onDone: noop, onError: noop, onStatus: noop, onChannelStatus: noop,
      onChannelMessage: noop, onTaskUpdate: noop, onToolApproval: noop, onToolEvent: noop
    };
  }, { catalog: catalogResponse });
  await page.goto(pathToFileURL(path.join(root, 'renderer/index.html')).href);
  await page.locator('#chat-input').waitFor();
  return { page, errors };
}

(async () => {
  browser = await chromium.launch({
    executablePath: process.env.OPENBOT_TEST_CHROMIUM ||
      '/Users/mac/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    headless: true
  });

  // 1. 正常目录：三组、条数、风险标签。
  {
    const { page, errors } = await openPage(CATALOG);
    await revealInspector(page, '#cfg-perm-always-list');
    await page.locator('#cfg-permissions').waitFor({ state: 'visible' });
    assert.deepEqual(errors, []);

    assert.equal(await page.locator('#cfg-perm-always-count').textContent(), '2');
    assert.equal(await page.locator('#cfg-perm-delegated-count').textContent(), '1');
    assert.equal(await page.locator('#cfg-perm-auto-count').textContent(), '3');
    checks.push('three groups show the counts from the catalog');

    assert.equal(await page.locator('#cfg-perm-always-list .perm-item').count(), 2);
    assert.equal(await page.locator('#cfg-perm-delegated-list .perm-item').count(), 1);
    assert.equal(await page.locator('#cfg-perm-auto-list .perm-item').count(), 3);
    checks.push('each list has exactly as many rows as its count');

    const alwaysRisks = await page.locator('#cfg-perm-always-list .perm-risk').allTextContents();
    assert.deepEqual(alwaysRisks, ['会改状态', '危险']);
    const autoRisks = await page.locator('#cfg-perm-auto-list .perm-risk').allTextContents();
    assert.deepEqual(autoRisks, ['只读', '只读', '只读']);
    checks.push('risk labels are read literally from each entry');

    // 设置内改动不能被说成「直接执行」：它列在自己的组里，并有那行说明。
    assert.equal(await page.locator('#cfg-perm-auto-list [data-tool="settings_update"]').count(), 0);
    assert.equal(await page.locator('#cfg-perm-delegated-list [data-tool="settings_update"]').count(), 1);
    assert.equal(await page.locator('#cfg-perm-delegated .perm-sub').count(), 1);
    checks.push('settings-side actions stay out of runs-without-asking');

    // 目录只应取一次：面板重绘不能反复打 IPC。
    const callsAfterFirst = await page.evaluate(() => window.__permCalls);
    assert.equal(callsAfterFirst, 1);
    checks.push('catalog is fetched once, not once per render');

    await page.screenshot({ path: path.join(out, 'permission-catalog.png') , fullPage: false });

    // 默认只展开「会先问我」：另外两组要点开才看，避免一屏塞不下。
    assert.equal(await page.locator('#cfg-perm-auto .perm-list').isVisible(), false);
    await page.locator('#cfg-perm-delegated > summary').click();
    await page.locator('#cfg-perm-auto > summary').click();
    assert.equal(await page.locator('#cfg-perm-delegated .perm-item').first().isVisible(), true);
    assert.equal(await page.locator('#cfg-perm-auto .perm-item').first().isVisible(), true);
    checks.push('collapsed groups reveal their rows when opened');
    await page.locator('#cfg-perm-auto-list').scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(out, 'permission-catalog-expanded.png') });
    await page.close();
  }

  // 2. 读不到：如实说读不到，不留空表冒充「没有需要确认的动作」。
  {
    const { page } = await openPage({ ok: false, code: 'IPC_FAILED', message: '宿主没有接通权限清单' });
    await revealInspector(page, '#cfg-perm-note');
    await page.locator('#cfg-permissions').waitFor({ state: 'visible' });
    await page.waitForFunction(() => document.querySelector('#cfg-perm-note')?.textContent?.includes('宿主没有接通权限清单'));
    assert.equal(await page.locator('#cfg-perm-always').isHidden(), true);
    assert.equal(await page.locator('#cfg-perm-delegated').isHidden(), true);
    assert.equal(await page.locator('#cfg-perm-auto').isHidden(), true);
    checks.push('a failed read says so instead of showing empty groups');
    await page.screenshot({ path: path.join(out, 'permission-catalog-error.png') });
    await page.close();
  }

  await browser.close();
  for (const name of checks) console.log('PASS ' + name);
  console.log(checks.length + ' end-to-end checks');
})().catch(async error => {
  console.error(error && error.stack || error);
  if (browser) await browser.close().catch(() => {});
  process.exitCode = 1;
});
