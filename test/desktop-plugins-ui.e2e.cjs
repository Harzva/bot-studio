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
      const openScreenStatus = { installed: false, version: null, availableVersion: '1.0.0', latestVersion: null,
        previousVersion: null, busy: false, modelReady: false, updateReviewed: null, updateReason: '' };
      const fixture = window.__fixture = { state, plugins, requests: [], listeners: [], proposals: Object.create(null),
        proposalId: 0, failNextPrepare: false, failNextCommit: false, contributionRequests: [], failNextContributionInvoke: false, imports: 0, importResult: 'cancel',
        openScreenStatus, openScreenEngineRequests: [], openScreenVideoRequests: [], failNextOpenScreenEngineAction: false,
        failNextOpenScreenProcess: false, pendingOpenScreenProcess: null,
        deferOpenScreenModelPreparation: false, finishOpenScreenModelPreparation: null,
        deferOpenScreenInstall: false, finishOpenScreenInstall: null,
        deferOpenScreenUpgrade: false, finishOpenScreenUpgrade: null,
        openScreenBots: [{ id: 'bot-alpha', name: '录屏伙伴 A' }, { id: 'bot-beta', name: '录屏伙伴 B' }],
        openScreenRecordings: {
          'bot-alpha': [{ recordingId: 'recording-alpha-1', at: '2026-11-02 09:15', durationSeconds: 65, targetName: '桌面' }],
          'bot-beta': [
            { recordingId: 'recording-beta-1', at: '2026-11-02 10:20', durationSeconds: 132, targetName: '代码窗口' },
            { recordingId: 'recording-beta-2', at: '2026-11-02 10:42', durationSeconds: 48, targetName: '设置页' }
          ]
        },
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
        listBotShortcuts: async ({ botId }) => ({ ok: true, botId, revision: 0, items: [], features: [] }),
        saveState: async next => { Object.assign(state, next); return { ok: true }; },
        getConfig: async () => ({ hasKey: false, profiles: [], model: 'fixture' }), channelStatus: async () => ({}),
        listTasks: async () => ({ ok: true, tasks: [] }), listAgents: async () => ({ ok: true, agents: [] }),
        superbotStatus: async () => ({ enabled: false }), superbotSetEnabled: async enabled => ({ enabled: !!enabled }),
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
          if (fixture.deferDesktopAction === action) {
            fixture.deferDesktopAction = '';
            await new Promise(resolve => { fixture.resumeDesktopAction = resolve; });
            fixture.resumeDesktopAction = null;
          }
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
        },
        openScreenEngineAction: async request => {
          const action = request && request.action;
          fixture.openScreenEngineRequests.push(action);
          if (fixture.failNextOpenScreenEngineAction) {
            fixture.failNextOpenScreenEngineAction = false;
            return { ok: false, message: 'OpenScreen 引擎暂时无法更新' };
          }
          if (action === 'status' || action === 'check') return { ok: true, status: copy(fixture.openScreenStatus) };
          const status = fixture.openScreenStatus;
          const installTarget = status.availableVersion || status.latestVersion;
          const latestTarget = status.latestVersion || status.availableVersion;
          if (action === 'install') {
            if (!installTarget) return { ok: false, message: '已审核安装版本不可用' };
            if (fixture.deferOpenScreenInstall) {
              status.busy = true;
              return new Promise(resolve => {
                fixture.finishOpenScreenInstall = canceled => {
                  status.busy = false;
                  if (canceled) resolve({ ok: false, code: 'CANCELLED', message: '运行环境下载已取消' });
                  else {
                    status.installed = true; status.version = installTarget; status.previousVersion = null;
                    resolve({ ok: true, status: copy(status), message: '测试安装完成' });
                  }
                };
              });
            }
            status.installed = true; status.version = installTarget; status.previousVersion = null;
          } else if (action === 'upgrade') {
            if (!latestTarget || status.updateReviewed !== true) return { ok: false, message: status.updateReason || '版本尚未完成核验' };
            if (fixture.deferOpenScreenUpgrade) {
              status.busy = true;
              return new Promise(resolve => {
                fixture.finishOpenScreenUpgrade = canceled => {
                  status.busy = false;
                  if (canceled) resolve({ ok: false, code: 'CANCELLED', message: '运行环境下载已取消' });
                  else {
                    status.previousVersion = status.version; status.version = latestTarget;
                    resolve({ ok: true, status: copy(status), message: '测试升级完成' });
                  }
                };
              });
            }
            status.previousVersion = status.version; status.version = latestTarget;
          } else if (action === 'rollback') {
            if (!status.previousVersion) return { ok: false, message: '没有可回退版本' };
            status.version = status.previousVersion; status.previousVersion = null;
          } else if (action === 'prepare-model') {
            if (!status.installed) return { ok: false, message: '请先安装 OpenScreen 运行环境' };
            status.busy = true;
            if (fixture.deferOpenScreenModelPreparation) {
              return new Promise(resolve => {
                fixture.finishOpenScreenModelPreparation = canceled => {
                  status.modelReady = !canceled; status.busy = false;
                  resolve(canceled
                    ? { ok: false, code: 'CANCELLED', message: '字幕模型准备已取消' }
                    : { ok: true, status: copy(status), message: '字幕模型已准备' });
                };
              });
            }
            status.modelReady = true; status.busy = false;
          } else if (action === 'cancel-model') {
            if (!status.busy) return { ok: true, status: copy(status) };
            return { ok: true, status: copy(status), message: '正在停止字幕模型准备' };
          } else if (action === 'cancel-engine') {
            if (!status.busy) return { ok: true, status: copy(status) };
            return { ok: true, status: copy(status), message: '正在停止运行环境下载' };
          } else return { ok: false, message: '未知 OpenScreen 引擎操作' };
          return { ok: true, status: copy(status), message: action === 'install' ? '测试安装完成' : action === 'upgrade' ? '测试升级完成' : action === 'rollback' ? '测试回退完成' : action === 'prepare-model' ? '字幕模型已准备' : '' };
        },
        openScreenVideoAction: async request => {
          const action = request && request.action;
          fixture.openScreenVideoRequests.push(copy(request));
          if (action === 'listBots') return { ok: true, bots: copy(fixture.openScreenBots) };
          if (action === 'listJobs') return {ok:true,jobs:[]};
          if (action === 'listRecordings') return { ok: true, recordings: copy(fixture.openScreenRecordings[request.botId] || []) };
          if (action === 'process') {
            if (fixture.failNextOpenScreenProcess) {
              fixture.failNextOpenScreenProcess = false;
              return { ok: false, message: 'OpenScreen 插件尚未安装，请先在桌面插件列表中安装' };
            }
            fixture.pendingOpenScreenProcess = 'running'; return {ok:true,id:'a'.repeat(32),state:'running'};
          }
          if (action === 'status') return {ok:true,state:fixture.pendingOpenScreenProcess || 'cancelled',message:fixture.pendingOpenScreenProcess ? '' : '处理已停止'};
          if (action === 'cancel') {fixture.pendingOpenScreenProcess=null;return {ok:true,state:'cancelled'};}
          return { ok: false, message: '未知 OpenScreen 视频操作' };
        }
      };
      if (new URLSearchParams(location.search).get('openscreenUnavailable') === '1') {
        delete window.grokbot.openScreenEngineAction;
        delete window.grokbot.openScreenVideoAction;
      }
    });

    const url = pathToFileURL(path.join(root, 'renderer/index.html')).href + '?uiLanguage=zh-CN';
    await page.goto(url);
    await page.locator('#btn-settings').waitFor();
    await page.locator('#btn-settings').click();
    await page.locator('#set-tab-plugins').click();
    const manager = page.locator('#desktop-plugin-manager-section');
    await manager.locator('.desktop-plugin-row').first().waitFor();
    await manager.scrollIntoViewIfNeeded();
    check('统一插件区挂载到插件与组件设置', await manager.isVisible());
    const terminalRow = manager.locator('.desktop-plugin-row[data-plugin-id="superterminal"]');
    const captureRow = manager.locator('.desktop-plugin-row[data-plugin-id="desktop-capture"]');
    const installedTab = manager.locator('#desktop-plugin-tab-installed');
    const discoverTab = manager.locator('#desktop-plugin-tab-discover');
    await installedTab.click();
    check('切换到已安装区不会显示待安装项目', await installedTab.getAttribute('aria-selected') === 'true' && !await captureRow.count());
    check('已安装插件显示当前、可更新和回退版本', (await terminalRow.innerText()).includes('1.0.0') && (await terminalRow.innerText()).includes('2.0.0'));
    await discoverTab.click();
    check('未安装插件显示安装入口', await captureRow.locator('button').filter({ hasText: '安装' }).count() === 1);
    await shot(page, 'desktop-plugins-light');
    await manager.locator('#desktop-plugin-import-file').click();
    await page.waitForFunction(() => document.getElementById('desktop-plugins-message').textContent.includes('已取消文件选择'));
    check('文件选择取消不触发安装或启用', await page.evaluate(() => window.__fixture.imports === 1 && window.__fixture.requests.every(item => !['prepare', 'commit'].includes(item.action))));
    await page.evaluate(() => { window.__fixture.importResult = 'error'; });
    await manager.locator('#desktop-plugin-import-file').click();
    const importError = manager.locator('#desktop-plugin-import-error');
    await importError.getByText('从文件安装失败：签名目录不可信').waitFor();
    check('签名错误标明来自文件安装且保留未安装状态', await importError.getAttribute('role') === 'alert' && !await manager.locator('#desktop-plugin-import-file').isDisabled() && await page.evaluate(() => !window.__fixture.plugins[1].installed && window.__fixture.imports === 2));
    check('文件签名错误不占用通用操作状态', await importError.isVisible() && await manager.locator('#desktop-plugins-message').isHidden());

    const tools = manager.locator('#desktop-plugin-utilities > summary');
    check('录屏后处理默认收起', !await manager.locator('.desktop-openscreen-engine').isVisible());
    await tools.press('Enter');
    const engineRow = manager.locator('.desktop-openscreen-engine');
    const videoRow = manager.locator('.desktop-openscreen-video');
    await engineRow.waitFor();
    await page.waitForFunction(() => window.__fixture.openScreenEngineRequests.includes('status'));
    await page.waitForFunction(() => document.querySelector('#openscreen-video-recording option[value="recording-alpha-1"]'));
    check('后续 OpenScreen 状态与文件安装错误来源分开显示', await importError.isVisible() && (await importError.innerText()).includes('从文件安装失败') && await manager.locator('#desktop-plugins-message').isHidden());
    check('OpenScreen 状态来自引擎桥，不会把未安装状态显示成已安装', (await engineRow.innerText()).includes('未安装') && (await engineRow.innerText()).includes('1.0.0'));
    check('录屏入口只列出 BOT 与录屏 ID 对应的选项', await videoRow.locator('#openscreen-video-bot option').count() === 3 && await videoRow.locator('#openscreen-video-recording option').count() === 2 && await videoRow.locator('input[type="file"]').count() === 0);
    await videoRow.scrollIntoViewIfNeeded();
    await shot(page, 'openscreen-video-selection');

    check('初次安装的固定已审核版本不依赖上游检查结果', await engineRow.locator('#openscreen-engine-install').isEnabled() && (await engineRow.innerText()).includes('可安装已审核版本 1.0.0'));
    await page.evaluate(() => {
      window.__fixture.openScreenStatus.latestVersion = '2.0.0';
      window.__fixture.openScreenStatus.updateReviewed = false;
      window.__fixture.openScreenStatus.updateReason = '此版本尚未完成兼容性核验';
    });
    await engineRow.locator('#openscreen-engine-check').click();
    await page.waitForFunction(() => document.querySelector('.desktop-openscreen-engine')?.innerText.includes('上游最新版 2.0.0'));
    check('首次安装仍显示固定已审核版本，同时明确展示未审核的上游最新版', await engineRow.locator('#openscreen-engine-install').isEnabled() && await engineRow.locator('#openscreen-engine-upgrade').count() === 0 && (await engineRow.innerText()).includes('上游最新版 2.0.0（未审核）'));
    await engineRow.scrollIntoViewIfNeeded();
    await shot(page, 'openscreen-engine-fixed-install-unreviewed-latest');

    await page.evaluate(() => { window.__fixture.deferOpenScreenInstall = true; });
    await engineRow.locator('#openscreen-engine-install').click();
    await page.waitForFunction(() => window.__fixture.openScreenStatus.busy && window.__fixture.openScreenEngineRequests.includes('install'));
    check('运行环境下载等待期间显示可操作的停止按钮', await engineRow.locator('#openscreen-engine-cancel-engine').isVisible() && await engineRow.locator('#openscreen-engine-cancel-engine').isEnabled());
    await engineRow.scrollIntoViewIfNeeded();
    await shot(page, 'openscreen-engine-install-downloading');
    await engineRow.locator('#openscreen-engine-cancel-engine').focus();
    await engineRow.locator('#openscreen-engine-cancel-engine').press('Enter');
    await page.waitForFunction(() => window.__fixture.openScreenEngineRequests.includes('cancel-engine'));
    check('键盘停止下载调用引擎 cancel-engine 并把焦点放在状态上，未调用视频 cancel', await engineRow.locator('#openscreen-engine-cancel-engine').isDisabled() && await page.evaluate(() => document.activeElement.id === 'openscreen-engine-status' && !window.__fixture.openScreenVideoRequests.some(item => item.action === 'cancel')));
    await page.evaluate(() => window.__fixture.finishOpenScreenInstall(true));
    await page.waitForFunction(() => document.querySelector('.desktop-openscreen-engine')?.innerText.includes('运行环境下载已停止') && document.querySelector('#openscreen-engine-status')?.textContent === '运行环境未安装');
    check('取消安装保留未安装状态并恢复安装入口', await engineRow.locator('#openscreen-engine-install').isEnabled() && await engineRow.locator('#openscreen-engine-cancel-engine').count() === 0 && await page.evaluate(() => window.__fixture.openScreenStatus.version === null));
    await page.evaluate(() => { window.__fixture.deferOpenScreenInstall = false; });
    await engineRow.locator('#openscreen-engine-install').click();
    await page.waitForFunction(() => window.__fixture.openScreenStatus.installed && window.__fixture.openScreenStatus.version === '1.0.0');
    check('安装完成后按引擎回执显示版本', (await engineRow.innerText()).includes('当前运行环境版本 1.0.0'));
    await page.evaluate(() => {
      window.__fixture.openScreenStatus.latestVersion = '2.0.0';
      window.__fixture.openScreenStatus.updateReviewed = false;
      window.__fixture.openScreenStatus.updateReason = '此版本尚未完成兼容性核验';
    });
    await engineRow.locator('#openscreen-engine-check').click();
    await page.waitForFunction(() => window.__fixture.openScreenEngineRequests.filter(action => action === 'check').length >= 2 && document.querySelector('.desktop-openscreen-engine')?.innerText.includes('上游最新版 2.0.0'));
    check('已安装后未审核的上游最新版仍显示，但不生成升级入口', await engineRow.locator('#openscreen-engine-upgrade').count() === 0 && (await engineRow.innerText()).includes('上游最新版 2.0.0（未审核）') && (await engineRow.innerText()).includes('当前运行环境版本 1.0.0'));
    await engineRow.scrollIntoViewIfNeeded();
    await shot(page, 'openscreen-engine-unreviewed-version');
    await page.evaluate(() => { window.__fixture.failNextOpenScreenEngineAction = true; });
    await engineRow.locator('#openscreen-engine-check').click();
    await page.waitForFunction(() => document.querySelector('.desktop-openscreen-engine .desktop-plugin-error')?.textContent.includes('暂时无法更新'));
    check('引擎检查失败显示错误且不伪报升级完成', (await engineRow.innerText()).includes('暂时无法更新') && !(await engineRow.innerText()).includes('升级完成'));
    await page.evaluate(() => {
      window.__fixture.openScreenStatus.updateReviewed = true;
      window.__fixture.openScreenStatus.updateReason = '';
    });
    await engineRow.locator('#openscreen-engine-check').click();
    await engineRow.locator('#openscreen-engine-upgrade').waitFor({ state: 'visible' });
    check('兼容性核验通过后开放明确版本的升级', !(await engineRow.locator('#openscreen-engine-upgrade').isDisabled()) && (await engineRow.innerText()).includes('升级运行环境至 2.0.0'));
    await page.evaluate(() => { window.__fixture.deferOpenScreenUpgrade = true; });
    await engineRow.locator('#openscreen-engine-upgrade').click();
    await page.waitForFunction(() => window.__fixture.openScreenStatus.busy && window.__fixture.openScreenEngineRequests.includes('upgrade'));
    check('运行环境升级下载期间仍可停止', await engineRow.locator('#openscreen-engine-cancel-engine').isVisible() && await engineRow.locator('#openscreen-engine-cancel-engine').isEnabled());
    await engineRow.scrollIntoViewIfNeeded();
    await shot(page, 'openscreen-engine-upgrade-downloading');
    await engineRow.locator('#openscreen-engine-cancel-engine').click();
    await page.waitForFunction(() => window.__fixture.openScreenEngineRequests.filter(action => action === 'cancel-engine').length === 2);
    await page.evaluate(() => window.__fixture.finishOpenScreenUpgrade(true));
    await page.waitForFunction(() => document.querySelector('.desktop-openscreen-engine')?.innerText.includes('运行环境下载已停止') && document.querySelector('#openscreen-engine-status')?.textContent === '运行环境已安装');
    check('取消升级保留原版本并再次允许升级', await engineRow.locator('#openscreen-engine-upgrade').isEnabled() && await page.evaluate(() => window.__fixture.openScreenStatus.version === '1.0.0' && window.__fixture.openScreenStatus.previousVersion === null));
    await page.evaluate(() => { window.__fixture.deferOpenScreenUpgrade = false; });
    await engineRow.locator('#openscreen-engine-upgrade').click();
    await page.waitForFunction(() => window.__fixture.openScreenStatus.version === '2.0.0');
    check('升级后回退目标低于当前版本', (await engineRow.innerText()).includes('当前运行环境版本 2.0.0') && (await engineRow.innerText()).includes('可回退至 1.0.0') && await page.evaluate(() => window.__fixture.openScreenStatus.previousVersion === '1.0.0'));
    await engineRow.scrollIntoViewIfNeeded();
    await shot(page, 'openscreen-engine-updated-rollback-available');
    await engineRow.locator('#openscreen-engine-rollback').click();
    await page.waitForFunction(() => window.__fixture.openScreenStatus.version === '1.0.0' && window.__fixture.openScreenStatus.previousVersion === null);
    check('回退成功后清除已用的回退目标', (await engineRow.innerText()).includes('当前运行环境版本 1.0.0') && await engineRow.locator('#openscreen-engine-rollback').count() === 0);
    await importError.getByRole('button', { name: '关闭提示', exact: true }).click();
    check('文件安装错误提供关闭入口并将焦点还给重试操作', await importError.isHidden() && await manager.locator('#desktop-plugin-import-file').evaluate(button => document.activeElement === button));

    await page.evaluate(() => { window.__fixture.deferOpenScreenModelPreparation = true; });
    await engineRow.locator('#openscreen-engine-prepare-model').click();
    await page.waitForFunction(() => window.__fixture.openScreenStatus.busy && window.__fixture.openScreenEngineRequests.includes('prepare-model'));
    check('字幕模型准备可能长时间等待时，独立停止按钮仍可点击', await engineRow.locator('#openscreen-engine-cancel-model').isVisible() && await engineRow.locator('#openscreen-engine-cancel-model').isEnabled());
    await engineRow.scrollIntoViewIfNeeded();
    await shot(page, 'openscreen-engine-model-preparing');
    await engineRow.locator('#openscreen-engine-cancel-model').click();
    await page.waitForFunction(() => window.__fixture.openScreenEngineRequests.includes('cancel-model'));
    check('停止按钮调用引擎 cancel-model，未调用视频 cancel', await engineRow.locator('#openscreen-engine-cancel-model').isDisabled() && !(await page.evaluate(() => window.__fixture.openScreenVideoRequests.some(item => item.action === 'cancel'))));
    await page.evaluate(() => window.__fixture.finishOpenScreenModelPreparation(true));
    await page.waitForFunction(() => document.querySelector('.desktop-openscreen-engine')?.innerText.includes('字幕模型准备已停止'));
    check('模型取消完成后恢复准备入口并保留未准备状态', await engineRow.locator('#openscreen-engine-prepare-model').isEnabled() && await engineRow.locator('#openscreen-engine-cancel-model').count() === 0 && await page.evaluate(() => window.__fixture.openScreenStatus.modelReady === false));
    await page.evaluate(() => { window.__fixture.deferOpenScreenModelPreparation = false; });
    await engineRow.locator('#openscreen-engine-prepare-model').click();
    await page.waitForFunction(() => window.__fixture.openScreenStatus.modelReady === true && !document.getElementById('openscreen-engine-prepare-model'));
    check('停止后可重新准备字幕模型', await page.evaluate(() => window.__fixture.openScreenEngineRequests.filter(action => action === 'prepare-model').length === 2));
    assert.equal((await engineRow.innerText()).split('字幕模型已准备。').length - 1, 1, 'prepared model status appears once');
    check('字幕模型准备成功只显示一次状态', (await engineRow.innerText()).split('字幕模型已准备。').length - 1 === 1);

    await videoRow.locator('#openscreen-video-bot').selectOption('bot-beta');
    await page.waitForFunction(() => document.querySelector('#openscreen-video-recording option[value="recording-beta-1"]'));
    await videoRow.locator('#openscreen-video-recording').selectOption('recording-beta-2');
    await videoRow.locator('#openscreen-video-captions').uncheck();
    await videoRow.locator('#openscreen-video-annotation').fill('检查这一段的窗口切换');
    check('选择另一 BOT 后读取其录屏并可关闭字幕', await videoRow.locator('#openscreen-video-recording option').count() === 3 && !(await videoRow.locator('#openscreen-video-captions').isChecked()));
    await videoRow.scrollIntoViewIfNeeded();
    assert((await videoRow.innerText()).includes('需要单独安装 OpenScreen 插件'), 'uninstalled plugin explains installation');
    await page.evaluate(() => { window.__fixture.plugins.push({id:'openscreen',name:'OpenScreen',installed:true,enabled:false,version:'0.2.0',capabilities:[],state:'disabled'}); window.__fixture.listeners.forEach(fn=>fn({})); });
    await page.waitForFunction(() => document.querySelector('.desktop-openscreen-video .desktop-plugin-version')?.textContent.includes('启用 OpenScreen 插件'));
    check('已安装但停用时提示启用而非安装', true);
    await page.evaluate(() => { window.__fixture.plugins.find(p=>p.id==='openscreen').enabled=true;window.__fixture.listeners.forEach(fn=>fn({})); });
    await page.waitForFunction(() => document.querySelector('.desktop-openscreen-video .desktop-plugin-version')?.textContent.includes('为已保存的录屏添加字幕'));
    check('已启用时说明处理用途而非要求安装', true);
    await page.evaluate(() => { window.__fixture.plugins=window.__fixture.plugins.filter(p=>p.id!=='openscreen');window.__fixture.listeners.forEach(fn=>fn({})); });
    await page.waitForFunction(() => document.querySelector('.desktop-openscreen-video .desktop-plugin-version')?.textContent.includes('需要单独安装 OpenScreen 插件'));
    await shot(page, 'openscreen-video-ready-to-process');
    await videoRow.locator('#openscreen-video-process').click();
    await page.waitForFunction(() => window.__fixture.openScreenVideoRequests.some(item => item.action === 'process'));
    check('处理期间明确显示可操作的停止入口', await videoRow.locator('#openscreen-video-status').innerText() === '正在处理' && await videoRow.locator('#openscreen-video-cancel').isVisible() && await videoRow.locator('#openscreen-video-cancel').isEnabled());
    const processRequest = await page.evaluate(() => window.__fixture.openScreenVideoRequests.find(item => item.action === 'process'));
    check('处理请求只发送所选 BOT、录屏、字幕开关和标注', processRequest.botId === 'bot-beta' && processRequest.recordingId === 'recording-beta-2' && processRequest.captions === false && processRequest.annotation === '检查这一段的窗口切换');
    assert(!(await videoRow.innerText()).includes('需要单独安装 OpenScreen 插件'), 'processing does not claim installation is still required');
    assert((await videoRow.innerText()).includes('为已保存的录屏添加字幕或文字标注。'));
    check('处理中不显示相互矛盾的安装提示', !(await videoRow.innerText()).includes('需要单独安装 OpenScreen 插件'));
    await shot(page, 'openscreen-video-processing');
    await videoRow.locator('#openscreen-video-cancel').click();
    await page.waitForFunction(() => window.__fixture.openScreenVideoRequests.some(item => item.action === 'cancel'));
    await page.waitForFunction(() => document.getElementById('openscreen-video-feedback')?.textContent === '处理已停止');
    check('停止处理后显示取消结果', (await videoRow.innerText()).includes('处理已停止') && await videoRow.locator('#openscreen-video-process').isVisible());
    await page.evaluate(() => { window.__fixture.failNextOpenScreenProcess = true; });
    await videoRow.locator('#openscreen-video-captions').check();
    await videoRow.locator('#openscreen-video-process').click();
    await page.waitForFunction(() => document.querySelector('.desktop-openscreen-video .desktop-plugin-contribution-error')?.textContent.includes('OpenScreen 插件尚未安装'));
    check('录屏处理失败显示原因且停止按钮退出处理中状态', (await videoRow.innerText()).includes('OpenScreen 插件尚未安装') && await videoRow.locator('#openscreen-video-process').isVisible() && await videoRow.locator('#openscreen-video-cancel').count() === 0);

    await installedTab.click();
    await terminalRow.locator('button').filter({ hasText: '更新到 2.0.0' }).click();
    const dialog = page.locator('#desktop-plugin-review');
    await dialog.waitFor({ state: 'visible' });
    check('更新操作需 staged 后进入独立审阅框', (await dialog.innerText()).includes('2.0.0'));
    check('审阅框显示面向用户的功能说明而非内部摘要', (await dialog.innerText()).includes('输入命令并调整终端') && !(await dialog.innerText()).includes('releaseDigest'));
    await shot(page, 'desktop-plugin-update-review');
    await dialog.getByRole('button', { name: '取消', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    check('取消 staged 操作只 discard，未 commit', await page.evaluate(() => window.__fixture.requests.filter(item => item.action === 'commit').length === 0 && window.__fixture.requests.filter(item => item.action === 'discard').length === 1));
    check('关闭审阅后焦点回到原插件操作', await terminalRow.locator('[data-desktop-plugin-operation="update"]').evaluate(button => document.activeElement === button));

    await page.evaluate(() => {
      window.__fixture.failNextCommit = true;
      window.__fixture.deferDesktopAction = 'commit';
    });
    await terminalRow.locator('button').filter({ hasText: '更新到 2.0.0' }).click();
    await dialog.waitFor({ state: 'visible' });
    await dialog.getByRole('button', { name: '确认并更新', exact: true }).click();
    await page.waitForFunction(() => typeof window.__fixture.resumeDesktopAction === 'function');
    check('提交期间在审阅框内展示状态并停用关闭按钮', (await dialog.locator('.desktop-plugin-review-status').innerText()).includes('正在应用') && await dialog.locator('.desktop-plugin-review-close').isDisabled());
    await page.evaluate(() => window.__fixture.resumeDesktopAction());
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

    await discoverTab.click();
    await page.evaluate(() => { window.__fixture.failNextPrepare = true; });
    await captureRow.locator('button').filter({ hasText: '安装' }).click();
    await page.waitForFunction(() => document.getElementById('desktop-plugins-message').textContent.includes('无法准备版本'));
    const afterPrepareFailure = await page.evaluate(() => ({ installed: window.__fixture.plugins[1].installed,
      version: window.__fixture.plugins[1].version,
      commits: window.__fixture.requests.filter(item => item.action === 'commit').length }));
    check('准备失败不显示已安装且不会提交', !afterPrepareFailure.installed && afterPrepareFailure.version === null && afterPrepareFailure.commits === 2);
    check('旧版配置只显示兼容提示', (await captureRow.innerText()).includes('原配置和素材保留') && await captureRow.locator('.desktop-plugin-contribution').count() === 0);

    await installedTab.click();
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

    await discoverTab.click();
    const discardCount = await page.evaluate(() => {
      window.__fixture.deferDesktopAction = 'prepare';
      return window.__fixture.requests.filter(item => item.action === 'discard').length;
    });
    await captureRow.locator('[data-desktop-plugin-operation="install"]').click();
    await page.waitForFunction(() => typeof window.__fixture.resumeDesktopAction === 'function');
    await page.locator('#set-close').click();
    await page.evaluate(() => window.__fixture.resumeDesktopAction());
    await page.waitForFunction(count => window.__fixture.requests.filter(item => item.action === 'discard').length === count + 1, discardCount);
    check('退出设置后释放迟到的确认，设置可重新打开', await dialog.evaluate(element => !element.matches(':modal')) && await page.locator('#btn-settings').isEnabled());
    await page.locator('#btn-settings').click();
    await page.locator('#set-tab-plugins').click();
    await captureRow.waitFor();

    await page.emulateMedia({ colorScheme: 'dark' });
    const darkBackground = await page.locator('#desktop-plugin-manager-section').evaluate(el => getComputedStyle(el).backgroundColor);
    check('深色配色使用现有设置背景令牌', darkBackground !== 'rgba(0, 0, 0, 0)' && darkBackground !== 'rgb(255, 255, 255)');
    await shot(page, 'desktop-plugins-dark-zh');
    const english = page;
    await english.goto(pathToFileURL(path.join(root, 'renderer/index.html')).href + '?uiLanguage=en');
    await english.locator('#btn-settings').waitFor();
    await english.locator('#btn-settings').click();
    await english.locator('#set-tab-plugins').click();
    await english.locator('#desktop-plugin-manager-section .desktop-plugin-row').first().waitFor();
    await english.locator('#desktop-plugin-utilities > summary').click();
    await english.locator('.desktop-openscreen-video').scrollIntoViewIfNeeded();
    check('英文界面显示桌面插件和检查更新操作', (await english.locator('#desktop-plugin-manager-section').innerText()).includes('Desktop plugins') && (await english.locator('#desktop-plugin-manager-section').innerText()).includes('Check for updates'));
    check('英文 OpenScreen 入口提供对应的引擎和录屏操作名称', (await english.locator('.desktop-openscreen-video').innerText()).includes('Recording post-processing') && (await english.locator('.desktop-openscreen-video').innerText()).includes('Process and save'));
    await shot(english, 'openscreen-video-english');
    await english.goto(pathToFileURL(path.join(root, 'renderer/index.html')).href + '?uiLanguage=en&openscreenUnavailable=1');
    await english.locator('#btn-settings').waitFor();
    await english.locator('#btn-settings').click();
    await english.locator('#set-tab-plugins').click();
    await english.locator('#desktop-plugin-utilities > summary').click();
    await english.waitForFunction(() => document.querySelector('#openscreen-engine-status')?.textContent === 'Unavailable' && document.querySelector('.desktop-openscreen-video')?.textContent.includes('does not provide recording processing'));
    const unavailableVideoText = await english.locator('.desktop-openscreen-video').innerText();
    check('缺少 bridge 时只显示一份不可用提示且不提供伪造安装或重试入口', unavailableVideoText.split('does not provide recording processing').length === 2 && await english.locator('.desktop-openscreen-engine #openscreen-engine-install').count() === 0 && await english.locator('.desktop-openscreen-video #openscreen-video-process').isDisabled() && await english.locator('#openscreen-video-retry-bots').count() === 0);
    await english.locator('.desktop-openscreen-video').scrollIntoViewIfNeeded();
    await shot(english, 'openscreen-bridge-unavailable');
    await english.close();

    const source = fs.readFileSync(path.join(root, 'renderer/openbot-desktop-plugins.js'), 'utf8');
    check('插件名、错误和功能说明采用安全文本节点渲染', !/\.innerHTML\s*=|\.insertAdjacentHTML\s*\(/.test(source));
    if (errors.length) console.log('Renderer errors:', JSON.stringify(errors));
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
