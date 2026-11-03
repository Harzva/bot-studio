'use strict';
// Exercises the production renderer with a synthetic in-memory plugin bridge.
// It does not load Electron, a user profile, or the real plugin host.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const root = path.resolve(__dirname, '..');
const { chromium } = require(path.join(root, 'node_modules/playwright-core'));
const output = path.resolve(process.env.OPENBOT_TEST_OUTPUT || path.join(require('node:os').tmpdir(), 'desktop-plugins-ui-' + Date.now()));
const browserPath = process.env.OPENBOT_TEST_CHROMIUM || '/Users/mac/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
fs.mkdirSync(output, { recursive: true });

const checks = [];
const screenshots = [];
const errors = [];
const check = (name, condition) => { assert.ok(condition, name); checks.push(name); console.log('PASS ' + name); };
const shot = async (page, name) => {
  const file = path.join(output, name + '.png');
  await page.screenshot({ path: file });
  screenshots.push(file);
};

function plugin(id, name, installed, version, availableVersion, previousVersion, enabled, capabilities) {
  return { id, name, installed, version, availableVersion, previousVersion, enabled, enabledIntent: enabled,
    safeMode: false, capabilities, busy: false, changing: false,
    state: enabled ? 'enabled' : installed ? 'installed' : 'not-installed',
    updateAvailable: installed && availableVersion !== version, error: null, bytes: 0, totalBytes: 0 };
}

(async () => {
  const browser = await chromium.launch({ executablePath: browserPath, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 940 }, colorScheme: 'light', reducedMotion: 'reduce' });
    page.setDefaultTimeout(10000);
    await page.route(/^https?:/, route => route.abort());
    page.on('pageerror', error => { errors.push(error.message); console.error('RENDERER_ERROR ' + error.message); });
    await page.addInitScript(() => {
      const noop = () => {};
      const copy = value => JSON.parse(JSON.stringify(value));
      const base = id => ({ id, name: id, avatar: 'pal-sprout', color: '#5b8cff', model: 'fixture', persona: '', temperature: .7, messages: [], files: [], skills: [], channels: {}, memory: { profile: '', journal: [] } });
      const plugin = (id, name, installed, version, availableVersion, previousVersion, enabled, capabilities) => ({ id, name, installed, version, availableVersion, previousVersion, enabled, enabledIntent: enabled,
        safeMode: false, capabilities, busy: false, changing: false, state: enabled ? 'enabled' : installed ? 'installed' : 'not-installed',
        updateAvailable: installed && availableVersion !== version, error: null, bytes: 0, totalBytes: 0 });
      const state = { version: 4, activeId: 'old', primaryBotId: 'old', view: 'chat', showProgress: true, showBotInteractions: false,
        bots: [base('old'), base('codex'), base('kimi')], shared: { files: [], skills: [] } };
      const executors = [{ id: 'dsh', name: 'DeepSeek Harness', authentication: 'api-config' }, { id: 'agent:codex', name: 'Codex' }].map(item => ({ ...item, available: true }));
      const plugins = [
        { ...plugin('superterminal', 'DSH SuperTerminal', true, '1.0.0', '2.0.0', '0.9.0', true,
          ['terminal.read', 'terminal.open', 'terminal.write', 'terminal.configure']), totalBytes: 0 },
        { ...plugin('desktop-capture', 'DSH Desktop Capture', false, null, '0.5.0', null, false,
          ['capture.observe', 'capture.record', 'capture.demo', 'capture.narrate']), legacy: { version: '0.4.0', enabledIntent: true } }
      ];
      const fixture = window.__fixture = { state, plugins, requests: [], listeners: [], proposals: Object.create(null),
        proposalId: 0, failNextPrepare: false, failNextCommit: false, contributionRequests: [], failNextContributionInvoke: false, imports: 0, importResult: 'cancel',
        contributions: [
          { pluginId: 'superterminal', id: 'terminal.list', title: '列出本机终端', description: '读取已打开的本机终端。', kind: 'tools',
            input: { type: 'object', properties: { terminalId: { type: 'string', title: '终端编号' } }, additionalProperties: false }, capabilities: ['terminal.read'], managedBy: null },
          { pluginId: 'superterminal', id: 'terminal.rerun', title: '重跑历史命令', description: '请使用终端命令历史入口。', kind: 'tools',
            input: { type: 'object', properties: { commandId: { type: 'string' } }, additionalProperties: false }, capabilities: ['terminal.write'], managedBy: 'terminal_manage' }
        ], bots: [{ id: 'old', name: '原有伙伴' }] };
      const list = () => ({ hostApi: '1.0.0', revision: 1, refreshError: '', plugins: copy(fixture.plugins) });
      window.grokbot = {
        superbotStatus: async () => ({ enabled: false }),
        isDesktop: true, uiLanguage: new URLSearchParams(location.search).get('uiLanguage') || 'zh-CN',
        info: async () => ({ version: '0.14.4' }), loadState: async () => state,
        saveState: async next => { Object.assign(state, next); return { ok: true }; },
        getConfig: async () => ({ hasKey: false, profiles: [], model: 'fixture' }), channelStatus: async () => ({}),
        listTasks: async () => ({ ok: true, tasks: [] }), listAgents: async () => ({ ok: true, agents: [] }),
        listCreationExecutors: async () => ({ ok: true, defaultExecutorId: 'dsh', executors }),
        createBot: async request => ({ ok: true, botId: 'created', state }), onDelta: noop, onDone: noop, onError: noop,
        onStatus: noop, onChannelStatus: noop, onChannelMessage: noop, onTaskUpdate: noop,
        onDesktopPluginChanged: callback => { fixture.listeners.push(callback); return () => { fixture.listeners = fixture.listeners.filter(item => item !== callback); }; },
        superterminalStatus: async () => ({ ok: true, status: { installed: true, enabled: true, version: '1.0.0', settings: { rows: 24, cols: 100, defaultLauncher: 'shell' }, launchers: [{ id: 'shell', label: 'Shell', available: true }], activeTerminals: 0 } }),
        importDesktopPlugin: async (...args) => {
          if (args.length) throw new Error('Renderer must not pass local paths');
          fixture.imports++;
          if (fixture.importResult === 'cancel') return { ok: true, canceled: true };
          if (fixture.importResult === 'error') return { ok: false, message: '签名目录不可信' };
          return { ok: true, ...list() };
        },
        desktopPluginAction: async request => {
          const action = request && request.action;
          const input = request && request.input || {};
          fixture.requests.push({ action, input: copy(input) });
          if (action === 'list' || action === 'refresh') return { ok: true, ...list() };
          if (action === 'prepare') {
            if (fixture.failNextPrepare) {
              fixture.failNextPrepare = false;
              return { ok: false, code: 'TEST_PREPARE_FAILED', message: '测试环境无法准备版本' };
            }
            const current = fixture.plugins.find(item => item.id === input.pluginId);
            if (!current) return { ok: false, code: 'TEST_UNKNOWN_PLUGIN', message: '找不到插件' };
            const targetVersion = input.operation === 'rollback' ? current.previousVersion : input.version || current.availableVersion || current.version;
            const proposal = { token: 'proposal-' + (++fixture.proposalId), expiresAt: Date.now() + 300000,
              pluginId: current.id, action: input.operation, name: current.name, version: targetVersion,
              releaseDigest: 'synthetic-only', capabilities: current.capabilities,
              enabled: input.operation === 'install' ? false : input.operation === 'enable' ? true : input.operation === 'disable' || input.operation === 'uninstall' ? false : current.enabled,
              previousVersion: current.version };
            fixture.proposals[proposal.token] = proposal;
            return { ok: true, proposal };
          }
          if (action === 'discard') { delete fixture.proposals[input.token]; return { ok: true }; }
          if (action === 'cancel-download') return { ok: true, ...list() };
          if (action === 'commit') {
            if (fixture.failNextCommit) {
              fixture.failNextCommit = false;
              return { ok: false, code: 'TEST_COMMIT_FAILED', message: '模拟提交失败' };
            }
            const proposal = fixture.proposals[input.token];
            if (!proposal) return { ok: false, code: 'TEST_UNKNOWN_PROPOSAL', message: '确认信息已过期' };
            delete fixture.proposals[input.token];
            const current = fixture.plugins.find(item => item.id === proposal.pluginId);
            if (!current) return { ok: false, code: 'TEST_UNKNOWN_PLUGIN', message: '找不到插件' };
            if (proposal.action === 'install') { current.installed = true; current.version = proposal.version; current.previousVersion = null; current.enabled = false; }
            else if (proposal.action === 'update' || proposal.action === 'rollback') { current.previousVersion = current.version; current.version = proposal.version; current.enabled = proposal.enabled; }
            else if (proposal.action === 'enable') current.enabled = true;
            else if (proposal.action === 'disable') current.enabled = false;
            else if (proposal.action === 'uninstall') { current.installed = false; current.version = null; current.enabled = false; }
            current.enabledIntent = current.enabled;
            current.state = current.enabled ? 'enabled' : current.installed ? 'installed' : 'not-installed';
            current.updateAvailable = current.installed && current.availableVersion !== current.version;
            fixture.listeners.forEach(callback => callback({}));
            return { ok: true, ...list() };
          }
          return { ok: false, code: 'TEST_UNKNOWN_ACTION', message: '未知操作' };
        },
        desktopPluginContribution: async request => {
          const action = request && request.action;
          const input = request && request.input || {};
          fixture.contributionRequests.push({ action, input: copy(input) });
          if (action === 'list') return { ok: true, contributions: copy(fixture.contributions.filter(item => item.pluginId === input.pluginId)), bots: copy(fixture.bots) };
          if (action === 'invoke') {
            if (fixture.failNextContributionInvoke) {
              fixture.failNextContributionInvoke = false;
              return { ok: false, code: 'TEST_INVOKE_FAILED', message: '模拟确认取消' };
            }
            return { ok: true, result: { text: '<img onerror="ignored">', botId: input.botId, accepted: true } };
          }
          return { ok: false, message: '未知插件功能操作' };
        }
      };
    });

    const url = pathToFileURL(path.join(root, 'renderer/index.html')).href + '?uiLanguage=zh-CN';
    await page.goto(url);
    await page.locator('#btn-settings').waitFor();
    await page.locator('#btn-settings').click();
    await page.locator('#set-tab-apps').click();
    const manager = page.locator('#desktop-plugin-manager-section');
    await manager.locator('.desktop-plugin-row').first().waitFor();
    await manager.scrollIntoViewIfNeeded();
    check('统一插件区挂载到应用连接设置', await manager.isVisible());
    const terminalRow = manager.locator('.desktop-plugin-row[data-plugin-id="superterminal"]');
    const captureRow = manager.locator('.desktop-plugin-row[data-plugin-id="desktop-capture"]');
    check('已安装插件显示当前、可更新和回退版本', (await terminalRow.innerText()).includes('1.0.0') && (await terminalRow.innerText()).includes('2.0.0'));
    check('未安装插件显示安装入口', await captureRow.locator('button').filter({ hasText: '安装' }).count() === 1);
    await shot(page, 'desktop-plugins-light');
    await manager.locator('#desktop-plugin-import-file').click();
    await page.waitForFunction(() => document.getElementById('desktop-plugins-message').textContent.includes('已取消文件选择'));
    check('文件选择取消不触发安装或启用', await page.evaluate(() => window.__fixture.imports === 1 && window.__fixture.requests.every(item => !['prepare', 'commit'].includes(item.action))));
    await page.evaluate(() => { window.__fixture.importResult = 'error'; });
    await manager.locator('#desktop-plugin-import-file').click();
    await page.waitForFunction(() => document.getElementById('desktop-plugins-message').textContent.includes('签名目录不可信'));
    check('签名错误保留未安装状态并恢复文件入口', !await manager.locator('#desktop-plugin-import-file').isDisabled() && await page.evaluate(() => !window.__fixture.plugins[1].installed && window.__fixture.imports === 2));

    await terminalRow.locator('button').filter({ hasText: '更新到 2.0.0' }).click();
    const dialog = page.locator('#desktop-plugin-review');
    await dialog.waitFor({ state: 'visible' });
    check('更新操作需 staged 后进入独立审阅框', (await dialog.innerText()).includes('2.0.0'));
    check('审阅框显示面向用户的功能说明而非内部摘要', (await dialog.innerText()).includes('输入命令并调整终端') && !(await dialog.innerText()).includes('releaseDigest'));
    await shot(page, 'desktop-plugin-update-review');
    await dialog.getByRole('button', { name: '取消', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    check('取消 staged 操作只 discard，未 commit', await page.evaluate(() => window.__fixture.requests.filter(item => item.action === 'commit').length === 0 && window.__fixture.requests.filter(item => item.action === 'discard').length === 1));

    await page.evaluate(() => { window.__fixture.failNextCommit = true; });
    await terminalRow.locator('button').filter({ hasText: '更新到 2.0.0' }).click();
    await dialog.waitFor({ state: 'visible' });
    await dialog.getByRole('button', { name: '确认并更新', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    await page.waitForFunction(() => document.getElementById('desktop-plugins-message').textContent.includes('模拟提交失败'));
    const afterFailure = await page.evaluate(() => ({ version: window.__fixture.plugins[0].version, commits: window.__fixture.requests.filter(item => item.action === 'commit').length }));
    check('提交失败保持旧版本且没有成功提示', afterFailure.version === '1.0.0' && afterFailure.commits === 1 && !(await page.locator('#desktop-plugins-message').innerText()).includes('操作已完成'));

    await terminalRow.locator('button').filter({ hasText: '更新到 2.0.0' }).click();
    await dialog.waitFor({ state: 'visible' });
    await dialog.getByRole('button', { name: '确认并更新', exact: true }).click();
    await page.waitForFunction(() => window.__fixture.plugins[0].version === '2.0.0');
    await terminalRow.locator('button').filter({ hasText: '回退到 1.0.0' }).waitFor();
    check('更新成功后显示回退到上一版本', true);
    await shot(page, 'desktop-plugin-updated-rollback-available');

    await terminalRow.locator('button').filter({ hasText: '回退到 1.0.0' }).click();
    await dialog.waitFor({ state: 'visible' });
    const rollbackVersion = await dialog.locator('.desktop-plugin-review-details dd').nth(1).innerText();
    check('回退审阅明确显示目标版本', rollbackVersion === '1.0.0');
    await shot(page, 'desktop-plugin-rollback-review');
    await dialog.getByRole('button', { name: '取消', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });

    await page.evaluate(() => { window.__fixture.failNextPrepare = true; });
    await captureRow.locator('button').filter({ hasText: '安装' }).click();
    await page.waitForFunction(() => document.getElementById('desktop-plugins-message').textContent.includes('无法准备版本'));
    const afterPrepareFailure = await page.evaluate(() => ({ installed: window.__fixture.plugins[1].installed,
      version: window.__fixture.plugins[1].version,
      commits: window.__fixture.requests.filter(item => item.action === 'commit').length }));
    check('准备失败不显示已安装且不会提交', !afterPrepareFailure.installed && afterPrepareFailure.version === null && afterPrepareFailure.commits === 2);
    check('旧版配置只显示兼容提示', (await captureRow.innerText()).includes('原配置和素材保留') && await captureRow.locator('.desktop-plugin-contribution').count() === 0);

    const featurePanel = terminalRow.locator('.desktop-plugin-contribution');
    await featurePanel.locator('summary').click();
    await page.waitForFunction(() => window.__fixture.contributionRequests.some(item => item.action === 'list'));
    const featureSelect = featurePanel.locator('#desktop-plugin-contribution-select-0');
    await featureSelect.waitFor();
    check('启用插件展开后列出签名声明的功能和 BOT', await featureSelect.locator('option').count() === 3 && await featurePanel.locator('#desktop-plugin-bot-select-0 option').count() === 2);
    await featurePanel.locator('.desktop-plugin-schema>summary').click();
    check('参数参考显示 JSON Schema 文本', (await featurePanel.locator('.desktop-plugin-schema-json').innerText()).includes('terminalId'));
    await featurePanel.locator('#desktop-plugin-bot-select-0').selectOption('old');
    const params = featurePanel.locator('#desktop-plugin-params-0');
    const run = featurePanel.locator('#desktop-plugin-run-0');
    await params.fill('{invalid');
    check('无效参数对象不会提交', await run.isDisabled() && await page.evaluate(() => window.__fixture.contributionRequests.filter(item => item.action === 'invoke').length === 0));
    await params.fill('{"terminalId":"terminal-1"}');
    const prepareCountBeforeInvoke = await page.evaluate(() => window.__fixture.requests.filter(item => item.action === 'prepare').length);
    await run.evaluate(element => element.click());
    await page.waitForFunction(() => window.__fixture.contributionRequests.filter(item => item.action === 'invoke').length === 1);
    await page.waitForFunction(() => document.querySelector('.desktop-plugin-result')?.textContent.includes('<img onerror='));
    check('插件功能调用显示纯文本结果且不触发本地二次批准', await featurePanel.locator('.desktop-plugin-result img').count() === 0 && await page.locator('#desktop-plugin-review').isHidden() && await page.evaluate(() => window.__fixture.requests.filter(item => item.action === 'prepare').length) === prepareCountBeforeInvoke);
    await shot(page, 'desktop-plugin-feature-result');

    await page.evaluate(() => { window.__fixture.failNextContributionInvoke = true; });
    await params.fill('{"terminalId":"terminal-2"}');
    await run.evaluate(element => element.click());
    await page.waitForFunction(() => document.querySelector('#desktop-plugin-manager-section .desktop-plugin-contribution-error')?.textContent.includes('模拟确认取消'));
    check('调用失败不会自动重发同一请求', await page.evaluate(() => window.__fixture.contributionRequests.filter(item => item.action === 'invoke').length === 2) && await run.isDisabled());

    await featureSelect.selectOption('terminal.rerun');
    check('managedBy 功能仅提示专用入口且不显示运行按钮', await featurePanel.innerText().then(text => text.includes('DSH SuperTerminal 区域')) && await featurePanel.locator('[data-plugin-contribution-operation="invoke-contribution"]').count() === 0 && (await page.evaluate(() => window.__fixture.contributionRequests.filter(item => item.action === 'invoke').length)) === 2);

    await page.emulateMedia({ colorScheme: 'dark' });
    const darkBackground = await page.locator('#desktop-plugin-manager-section').evaluate(el => getComputedStyle(el).backgroundColor);
    check('深色配色使用现有设置背景令牌', darkBackground !== 'rgba(0, 0, 0, 0)' && darkBackground !== 'rgb(255, 255, 255)');
    await shot(page, 'desktop-plugins-dark-zh');
    const english = page;
    await english.goto(pathToFileURL(path.join(root, 'renderer/index.html')).href + '?uiLanguage=en');
    await english.locator('#btn-settings').waitFor();
    await english.locator('#btn-settings').click();
    await english.locator('#set-tab-apps').click();
    await english.locator('#desktop-plugin-manager-section .desktop-plugin-row').first().waitFor();
    await english.locator('#desktop-plugin-manager-section').scrollIntoViewIfNeeded();
    check('英文界面显示桌面插件和检查更新操作', (await english.locator('#desktop-plugin-manager-section').innerText()).includes('Desktop plugins') && (await english.locator('#desktop-plugin-manager-section').innerText()).includes('Check for updates'));
    await shot(english, 'desktop-plugins-dark-en');
    await english.close();

    const source = fs.readFileSync(path.join(root, 'renderer/openbot-desktop-plugins.js'), 'utf8');
    check('插件名、错误和功能说明采用安全文本节点渲染', !/\.innerHTML\s*=|\.insertAdjacentHTML\s*\(/.test(source));
    check('合成桥接页面无 renderer 运行错误', errors.length === 0);
    fs.writeFileSync(path.join(output, 'verification.json'), JSON.stringify({
      scope: 'Production renderer in headless Chromium with a synthetic in-memory desktopPluginAction bridge; no Electron, real profile, account, or plugin host',
      checks, screenshots: screenshots.map(file => path.basename(file)), errors
    }, null, 2));
  } finally {
    await browser.close();
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
