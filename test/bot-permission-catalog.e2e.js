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
const captures = [];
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

async function openPage(catalogResponse, { language = 'zh-CN', width = 1440, colorScheme = 'light' } = {}) {
  const page = await browser.newPage({ viewport: { width, height: 940 }, colorScheme, reducedMotion: 'reduce' });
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
  const url = pathToFileURL(path.join(root, 'renderer/index.html'));
  url.searchParams.set('uiLanguage', language);
  await page.goto(url.href);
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

  // Additive matrix: retain the original assertions above and use the real startup
  // language query plus browser media emulation. These captures require visual review.
  for (const language of ['zh-CN', 'en']) {
    for (const width of [1440, 980]) {
      for (const colorScheme of ['light', 'dark']) {
        const variant = { language, width, colorScheme };
        const label = `${language}-${width}-${colorScheme}`;
        const english = language === 'en';
        const { page, errors } = await openPage(CATALOG, variant);
        await revealInspector(page, '#cfg-perm-always-list');
        assert.equal(await page.locator('html').getAttribute('lang'), language);
        assert.equal(await page.evaluate(() => innerWidth), width);
        assert.equal(await page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches), colorScheme === 'dark');
        assert.deepEqual(await page.locator('#cfg-permissions .perm-group-title').allTextContents(), english
          ? ['Asks me first', 'Settings changes', 'Runs without asking']
          : ['会先问我', '设置内改动', '直接执行']);
        assert.equal(await page.locator('#cfg-perm-note').textContent(), english
          ? 'Same rule as execution: read-only runs, everything else asks first.'
          : '判定规则和执行时同一条：只读的直接跑，其余都先问你。');
        assert.equal(await page.locator('#cfg-perm-delegated .perm-sub').textContent(), english
          ? 'No confirmation card at the tool layer; the settings service rechecks role and scope, and asks separately for permission grants, credentials and remote code.'
          : '工具层不弹确认卡；由设置服务按角色和范围再校验，权限提升、凭据与远程代码会另行批准。');
        assert.equal(await page.locator('#cfg-perm-foot').textContent(), english
          ? 'The list covers the local executor’s built-in tools; tools added by plugins at runtime are not included. If this Bot runs on a remote host, that host decides the real tools and approvals.'
          : '清单来自本机执行器的内置工具表，插件在运行时追加的工具不在其中；若这个 Bot 使用的是远端执行主机，实际工具与审批由那台主机决定。');
        assert.equal(await page.locator('#cfg-perm-always').getAttribute('open'), '');
        for (const group of ['delegated', 'auto']) {
          assert.equal(await page.locator(`#cfg-perm-${group} .perm-list`).isVisible(), false);
        }
        await page.screenshot({ path: path.join(out, `${label}-catalog.png`) });
        for (const [group, count] of [['always', 2], ['delegated', 1], ['auto', 3]]) {
          if (group !== 'always') await page.locator(`#cfg-perm-${group} > summary`).click();
          assert.equal(await page.locator(`#cfg-perm-${group}-count`).textContent(), String(count));
          assert.equal(await page.locator(`#cfg-perm-${group}-list .perm-item`).count(), count);
          assert.equal(await page.locator(`#cfg-perm-${group}-list .perm-item`).first().isVisible(), true);
        }
        assert.deepEqual(await page.locator('#cfg-perm-always-list .perm-risk').allTextContents(), english
          ? ['Changes state', 'Risky'] : ['会改状态', '危险']);
        assert.deepEqual(await page.locator('#cfg-perm-auto-list .perm-risk').allTextContents(), english
          ? ['Read-only', 'Read-only', 'Read-only'] : ['只读', '只读', '只读']);
        assert.equal(await page.locator('#cfg-perm-auto-list [data-tool="settings_update"]').count(), 0);
        assert.equal(await page.locator('#cfg-perm-delegated-list [data-tool="settings_update"]').count(), 1);
        await page.locator('#cfg-perm-delegated .perm-sub').scrollIntoViewIfNeeded();
        await page.screenshot({ path: path.join(out, `${label}-delegated-expanded.png`) });
        await page.locator('#cfg-perm-foot').scrollIntoViewIfNeeded();
        await page.screenshot({ path: path.join(out, `${label}-scope.png`) });
        assert.equal(await page.evaluate(() => window.__permCalls), 1);
        assert.deepEqual(errors, []);
        await page.close();
        checks.push(`${label}: three groups, explanations, risk labels and one catalog request`);

        const message = 'Synthetic permission channel unavailable';
        const failed = await openPage({ ok: false, code: 'IPC_FAILED', message }, variant);
        await revealInspector(failed.page, '#cfg-perm-note');
        assert.equal(await failed.page.locator('#cfg-perm-note').textContent(),
          (english ? 'Cannot read the permission list: ' : '读不到权限清单：') + message);
        assert.equal(await failed.page.locator('#cfg-perm-note').evaluate(el => el.classList.contains('perm-note-error')), true);
        for (const group of ['always', 'delegated', 'auto']) {
          assert.equal(await failed.page.locator(`#cfg-perm-${group}`).isHidden(), true);
        }
        assert.equal(await failed.page.evaluate(() => window.__permCalls), 1);
        assert.deepEqual(failed.errors, []);
        await failed.page.screenshot({ path: path.join(out, `${label}-error.png`) });
        await failed.page.close();
        checks.push(`${label}: failed request retains explicit error and hides all groups`);
        captures.push({ ...variant, files: ['catalog', 'delegated-expanded', 'scope', 'error'].map(name => `${label}-${name}.png`) });
      }
    }
  }
  fs.writeFileSync(path.join(out, 'matrix.json'), JSON.stringify({
    fixture: 'Real renderer with synthetic bridge; no native App acceptance',
    visualReview: 'Pending parent agent and native Luna review', captures, checks
  }, null, 2) + '\n');
  console.log('Evidence: ' + out);

  await browser.close();
  for (const name of checks) console.log('PASS ' + name);
  console.log(checks.length + ' end-to-end checks');
})().catch(async error => {
  console.error(error && error.stack || error);
  if (browser) await browser.close().catch(() => {});
  process.exitCode = 1;
});
