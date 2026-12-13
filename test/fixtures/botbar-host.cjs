'use strict';
// Production plugin manager, worker, native window and renderer on isolated data.
// Provider work/state is a deterministic fixture. No real BOTs or model accounts.
const {app, BrowserWindow, screen, ipcMain} = require('electron');
const fs = require('node:fs'), path = require('node:path');
const root = process.env.OPENBOT_BOTBAR_RUNTIME_ROOT || path.resolve(__dirname, '../..');
const {createDesktopPluginHost} = require(path.join(root, 'src/desktop-plugin-host'));
const {botbarView} = require(path.join(root, 'src/botbar-state'));
const home = process.env.OPENBOT_BOTBAR_TEST_HOME, fixtureFile = process.env.OPENBOT_BOTBAR_FIXTURE;
if (!home || !fixtureFile || !process.env.OPENBOT_BOTBAR_NODE) throw Error('Isolated test profile, signed fixture and Node executable are required');
app.setPath('userData', home);
let host;
app.whenReady().then(async () => {
  const visible = process.env.OPENBOT_BOTBAR_TEST_VISIBLE === '1';
  if (process.platform === 'darwin') app.setActivationPolicy(visible ? 'accessory' : 'prohibited');
  let ownedWindow;
  class HiddenWindow extends BrowserWindow {
    constructor(options) { super({...options, show: false, webPreferences: {...options.webPreferences, backgroundThrottling: false}}); ownedWindow = this; }
    showInactive() { if (visible) super.showInactive(); }
  }
  const data = JSON.parse(fs.readFileSync(fixtureFile));
  const avatars = ['openai', 'deepseek', 'qwen', 'kimi', 'glm', 'antigravity', 'grok', 'pi', 'claude', 'copilot', 'zcode', 'workbuddy'];
  const names = ['主脑', '开发伙伴', '研究伙伴', '内容伙伴', '资料伙伴', '设计伙伴', '数据伙伴', '测试伙伴', '写作伙伴', '代码伙伴', '交付伙伴', '运营伙伴'];
  const state = {activeId: 'bot-0', bots: avatars.map((avatar, i) => ({id: 'bot-' + i, name: names[i], avatar: 'agent-' + avatar, messages: ['PRIVATE-CHAT'], apiKey: 'PRIVATE-KEY'}))};
  const live = new Map(), approvals = new Map(), outcomes = new Map(); let tasks = [], opened = null;
  const getView = () => botbarView(state, tasks, live, approvals, outcomes);
  const status = {installed: false, enabled: false, settings: {}, launchers: [], activeTerminals: 0};
  host = await createDesktopPluginHost({home, trust: data.trust,
    fetch: async url => new Response(String(url).endsWith('catalog.json') ? JSON.stringify(data.catalog) : fs.readFileSync(data.archive), {status: 200}),
    nativeTerminal: {status: async () => status, close: async () => {}, isBusy: () => false},
    resolveTerminalScope: botId => ({botId, cwd: home}), resolveBot: id => state.bots.some(bot => bot.id === id),
    execPath: process.env.OPENBOT_BOTBAR_NODE, approve: async () => true,
    nativeBotBarOptions: {BrowserWindow: HiddenWindow, screen, ipcMain, root, dir: home,
      language: process.env.OPENBOT_BOTBAR_LANGUAGE || 'zh-CN', getView, openMain: id => { opened = id; }}
  });
  await host.start();
  if (!host.manager.status('botbar')?.installed) await host.perform('botbar', 'install');
  if (!host.manager.status('botbar').enabled) await host.perform('botbar', 'enable');
  const invoke = (method, input = {}) => host.manager.service.invoke('botbar', 'botbar.' + method, input,
    {scope: {botId: 'bot-0', cwd: home}, capabilities: ['botbar.display', 'botbar.read', 'botbar.configure']});
  globalThis.botbarTest = {host, state, getView, invoke, window: () => ownedWindow, opened: () => opened,
    scenario() {
      live.clear(); approvals.clear(); outcomes.clear(); tasks = [];
      for (const [index, received] of [[0, true], [1, false], [3, true], [8, true]]) {
        const c = new AbortController(); c.botId = 'bot-' + index; c.companionReceived = received; live.set('run-' + index, c);
      }
      approvals.set('approval', {runId: 'run-3', arguments: 'PRIVATE-ARGS'});
      tasks.push({botId: 'bot-2', status: 'queued', prompt: 'PRIVATE-PROMPT'});
      outcomes.set('bot-4', {status: 'done', at: Date.now()}); outcomes.set('bot-9', {status: 'failed', at: Date.now()});
    },
    empty() { state.bots = []; },
    remove(id) { state.bots = state.bots.filter(bot => bot.id !== id); }
  };
  globalThis.botbarTest.scenario();
  await invoke('show');
}).catch(error => {
  globalThis.botbarTestFailure = error.stack;
  fs.writeFileSync(path.join(home, 'startup-failure.txt'), error.stack);
  console.error(error);
});
app.on('before-quit', event => {
  if (!host) return;
  event.preventDefault(); const current = host; host = null;
  current.close().then(() => app.quit(), error => { console.error(error); app.exit(1); });
});
