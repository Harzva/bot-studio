#!/usr/bin/env node
'use strict';

// A disposable Electron window loads the real executor-switch renderer with a
// deterministic ACP bridge. It never starts OpenBot or a provider process.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { _electron } = require('playwright-core');

const root = path.resolve(__dirname, '..');
const output = process.env.ROUTER_CONFIG_UI_EVIDENCE ||
  path.join(require('node:os').tmpdir(), 'openbot-executor-configuration-ui');
fs.mkdirSync(output, { recursive: true, mode: 0o700 });
const owned = fs.mkdtempSync(path.join(output, '.scratch-'));
const fixtureAssets = path.join(owned, 'assets');
fs.mkdirSync(fixtureAssets, { recursive: true });
fs.symlinkSync(path.join(root, 'renderer/assets/agent-logos'), path.join(fixtureAssets, 'agent-logos'), 'dir');
fs.symlinkSync(path.join(root, 'renderer/assets/agent-hud'), path.join(fixtureAssets, 'agent-hud'), 'dir');
const fixtureUrl = pathToFileURL(path.join(owned, 'index.html')).href;
const switchJs = pathToFileURL(path.join(root, 'renderer/openbot-executor-switch.js')).href;
const switchCss = pathToFileURL(path.join(root, 'renderer/openbot-executor-switch.css')).href;
const macCss = pathToFileURL(path.join(root, 'renderer/openbot-macos.css')).href;
const darkCss = pathToFileURL(path.join(root, 'renderer/openbot-dark-theme.css')).href;

const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${macCss}"><link rel="stylesheet" href="${darkCss}">
<link rel="stylesheet" href="${switchCss}">
<style>
  *{box-sizing:border-box}html,body{height:100%;margin:0}body{overflow:hidden;background:var(--bg);color:var(--text);font:14px -apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC",sans-serif}
  #app{display:flex;height:100vh}#sidebar{width:244px;flex:none;background:var(--bg-side);border-right:1px solid var(--border-soft);padding:20px 14px}
  .brand{display:flex;align-items:center;gap:9px;margin:0 4px 24px;color:var(--text);font-weight:650}.brand-mark{font-size:18px;color:var(--text-2)}
  .nav-label{margin:18px 8px 8px;color:var(--text-3);font-size:11px}.nav-item{padding:9px 10px;border-radius:7px;color:var(--text-2);font-size:12px}.nav-item.active{background:var(--bg-active);color:var(--text)}
  #main{display:flex;flex:1;min-width:0;flex-direction:column}#bot-header{height:68px;flex:none;display:flex;align-items:center;padding:0 22px;background:var(--bg-panel);border-bottom:1px solid var(--border-soft)}
  .header-identity{display:flex;align-items:center;gap:10px}.hd-name{font-size:14px;font-weight:600}.hd-sub{margin-top:2px;color:var(--text-3);font-size:11px}.header-spacer{flex:1}
  #messages{display:flex;flex:1;align-items:center;justify-content:center;color:var(--text-3);font-size:13px}
  #composer{height:70px;flex:none;border-top:1px solid var(--border-soft);display:flex;align-items:center;padding:12px 30px}.composer-field{width:100%;height:40px;border:1px solid var(--border);border-radius:9px;background:var(--bg-panel)}
</style>
<script>
  const params = new URLSearchParams(location.search);
  document.documentElement.lang = params.get('lang') === 'en' ? 'en' : 'zh-CN';
  window.OpenBotI18n = { locale:document.documentElement.lang === 'en' ? 'en' : 'zh',
    t:(zh,en,values) => String(document.documentElement.lang === 'en' ? en : zh).replace(/\\{([^}]+)\\}/g, (match,key) =>
      values && Object.prototype.hasOwnProperty.call(values,key) ? String(values[key]) : match) };
  window.__executorSwitchFixture = (() => {
    const calls = [];
    const scenario = params.get('start') || 'unbound';
    const mode = params.get('mode') || (scenario === 'ambiguous' ? 'ambiguous' : scenario === 'unavailable' ? 'unavailable' : 'available');
    const hasAcpBinding = scenario === 'bound' || scenario === 'ambiguous' || scenario === 'unavailable' || scenario === 'slow' ||
      scenario.indexOf('auth-') === 0;
    const agentId = scenario.indexOf('auth-') === 0 ? 'workbuddy' : 'opencode';
    const agentName = agentId === 'workbuddy' ? 'WorkBuddy' : 'OpenCode fixture';
    const initialized = scenario === 'ambiguous' || scenario === 'unavailable';
    const binding = hasAcpBinding
      ? { executorId:'agent:' + agentId, transport:'acp', model:'fixture-stored', revision:4, generation:2 }
      : { executorId:'dsh', transport:'cli', model:'fixture-default', revision:2, generation:1 };
    const state = { binding, initialized, mode, status:'idle', authentication:'unknown',
      failInitializeOnce:scenario === 'unbound', failAuthenticationOnce:scenario === 'auth-failed', pendingInit:null, pendingAuthentication:null };
    const bot = hasAcpBinding
      ? { id:'switcher', name:'接力 Bot', harness:'', agent:{ id:agentId, name:agentName, transport:'acp' } }
      : { id:'switcher', name:'接力 Bot', harness:'dsh', agent:null };
    const copyBinding = () => ({ ...state.binding });
    const inspect = () => ({ ok:true, binding:copyBinding(), state:{ status:state.status, busy:state.status !== 'idle', runId:null, reason:'' }, busy:state.status !== 'idle' });
    const config = () => {
      const available = state.initialized && state.mode === 'available';
      const options = available ? [
        { value:'fixture-stored', name:'Fixture stored model' },
        { value:'fixture-alternate', name:'Fixture alternate model' }
      ] : [];
      return { ok:true, binding:copyBinding(), initialized:state.initialized, busy:state.status !== 'idle',
        protocol:'ACP fixture', agentInfo:{ name:agentName, version:'1.0' }, authentication:state.authentication,
        authMethods:scenario === 'auth-no-method' ? [] : [
          { id:'fixture-browser', name:'Browser sign-in', type:'browser' },
          { id:'fixture-terminal', name:'Terminal sign-in', type:'terminal' }
        ], modelOptions:options,
        modelConfiguration:state.mode, currentModel:available ? state.binding.model : null,
        capabilities:{ modelSelectionSupported:true } };
    };
    const executors = [
      { id:'dsh', name:'DeepSeek Harness', kind:'native', available:true, transport:'cli', transports:{cli:true},
        transportCapabilities:{cli:{ modelSelectionSupported:false }}, description:'Default executor' },
      { id:'agent:opencode', name:'OpenCode fixture', kind:'native', available:true, transport:'acp', transports:{acp:true,cli:true},
        transportCapabilities:{acp:{modelSelectionSupported:true},cli:{modelSelectionSupported:true}},
        description:'Local ACP test adapter' },
      { id:'agent:codebuddy', name:'CodeBuddy Code', kind:'native', available:true, transport:'acp', transports:{acp:true},
        transportCapabilities:{acp:{modelSelectionSupported:true}},
        description:'腾讯 CodeBuddy 命令行智能体，通过公开 ACP 协议接入；不是 WorkBuddy 桌面；权限由该 CLI 自身配置管理' },
      { id:'agent:workbuddy', name:'WorkBuddy', kind:'native', available:true, transport:'acp', transports:{acp:true},
        transportCapabilities:{acp:{modelSelectionSupported:true}}, description:'WorkBuddy Desktop via ACP' },
      { id:'agent:pi', name:'Pi', kind:'native', available:true, transport:'cli', transports:{cli:true},
        transportCapabilities:{cli:{modelSelectionSupported:true}}, description:'CLI model input test' },
      { id:'api:fixture', name:'API fixture', kind:'api', available:true,
        capabilities:{modelSelectionSupported:true}, description:'API model input test' }
    ];
    const bridge = {
      listExecutors:async () => ({ ok:true, executors, defaultExecutorId:'dsh' }),
      inspectExecutor:async () => { calls.push({ method:'inspectExecutor' }); return inspect(); },
      getExecutorConfiguration:async botId => {
        calls.push({ method:'getExecutorConfiguration', botId });
        if (params.get('lag') === 'read' && calls.filter(call => call.method === 'getExecutorConfiguration').length === 1)
          return new Promise(resolve => setTimeout(() => resolve(config()), 500));
        return config();
      },
      initializeExecutor:request => {
        calls.push({ method:'initializeExecutor', request:{...request} });
        if (state.failInitializeOnce) {
          state.failInitializeOnce = false;
          return Promise.resolve({ ok:false, message:'Owned fixture initialization failure' });
        }
        if (scenario === 'slow' && !state.pendingInit) {
          return new Promise(resolve => { state.pendingInit = () => resolve({ ok:false, message:'Owned fixture initialization stopped' }); });
        }
        if (request.botId !== 'switcher' || request.expectedRevision !== state.binding.revision)
          return Promise.resolve({ ok:false, message:'Fixture revision mismatch' });
        if (scenario.indexOf('auth-') === 0) {
          state.authentication = 'required';
          state.initialized = false;
          state.binding.revision += 1;
          return Promise.resolve(config());
        }
        state.initialized = true;
        state.binding.revision += 1;
        return Promise.resolve(config());
      },
      authenticateExecutor:request => {
        calls.push({ method:'authenticateExecutor', request:{...request} });
        if (request.botId !== 'switcher' || request.expectedRevision !== state.binding.revision || state.authentication !== 'required')
          return Promise.resolve({ ok:false, message:'Fixture sign-in revision or state mismatch' });
        if (scenario === 'auth-failed' && state.failAuthenticationOnce) {
          state.failAuthenticationOnce = false;
          return Promise.resolve({ ok:false, message:'Fixture sign-in denied by the provider' });
        }
        if (scenario === 'auth-slow' && !state.pendingAuthentication) {
          return new Promise(resolve => { state.pendingAuthentication = () => resolve({ ok:false, message:'Fixture sign-in stopped' }); });
        }
        if (scenario === 'auth-late') {
          const bindingAfterLogin = { ...state.binding, revision:state.binding.revision + 1 };
          return new Promise(resolve => setTimeout(() => resolve({ ok:true, binding:bindingAfterLogin,
            initialized:true, authentication:'authenticated', authMethods:[], modelOptions:[], modelConfiguration:'available' }), 400));
        }
        state.authentication = 'authenticated';
        state.initialized = true;
        state.binding.revision += 1;
        return Promise.resolve(config());
      },
      stopExecutor:async botId => {
        calls.push({ method:'stopExecutor', botId });
        if (state.pendingInit) setTimeout(() => { const finish=state.pendingInit; state.pendingInit=null; finish(); }, 120);
        if (state.pendingAuthentication) setTimeout(() => { const finish=state.pendingAuthentication; state.pendingAuthentication=null; finish(); }, 120);
        return inspect();
      },
      switchExecutor:async request => {
        calls.push({ method:'switchExecutor', request:{...request} });
        const same = state.binding.executorId === request.executorId && state.binding.transport === (request.transport || '');
        state.binding = { executorId:request.executorId, transport:request.transport || '',
          model:request.model || (same ? state.binding.model : 'fixture-stored'),
          revision:state.binding.revision+1, generation:state.binding.generation+(same ? 0 : 1) };
        if (request.executorId.indexOf('agent:') === 0) {
          bot.harness = ''; bot.agent = { id:request.executorId.slice(6), name:'OpenCode fixture', transport:request.transport || 'cli' };
        } else { bot.agent = null; bot.harness = request.executorId; }
        state.initialized = false;
        state.authentication = 'unknown';
        return inspect();
      },
      resolveExecutor:async () => inspect(),
      onStateChanged:() => () => {}
    };
    return { calls, state, bot, bridge };
  })();
</script>
</head>
<body>
<div id="app">
  <aside id="sidebar"><div class="brand"><span class="brand-mark">◈</span><span>OpenBot</span></div>
    <div class="nav-label">WORKSPACE</div><div class="nav-item active">Bots</div><div class="nav-item">Team</div><div class="nav-item">Files</div>
  </aside>
  <div id="main"><header id="bot-header"><div class="header-identity"><div><div class="hd-name">接力 Bot</div><div class="hd-sub">OpenBot workspace</div></div></div><div class="header-spacer"></div></header>
    <main id="messages">这个 Bot 的对话和工作文件仍保留在此处。</main><div id="composer"><div class="composer-field"></div><span id="composer-executor-mount"></span></div>
  </div>
</div>
<script src="${switchJs}"></script>
<script>
  window.OpenBotExecutorSwitch.init({ bridge:window.__executorSwitchFixture.bridge,
    getActiveBot:() => window.__executorSwitchFixture.bot, isChatView:() => true });
</script>
</body></html>`;
fs.writeFileSync(path.join(owned, 'index.html'), html, { mode:0o600 });
fs.writeFileSync(path.join(owned, 'package.json'), JSON.stringify({ name:'openbot-router-config-ui-fixture', version:'1.0.0', main:'main.cjs', private:true }), { mode:0o600 });
fs.writeFileSync(path.join(owned, 'main.cjs'), `
  const { app, BrowserWindow } = require('electron');
  const path = require('node:path');
  app.commandLine.appendSwitch('disable-gpu');
  app.setPath('userData', path.join(__dirname, 'profile'));
  app.whenReady().then(async () => {
    const win = new BrowserWindow({ width:980, height:720, frame:false, show:true, autoHideMenuBar:true,
      webPreferences:{ contextIsolation:false, nodeIntegration:false, sandbox:true } });
    await win.loadFile(path.join(__dirname, 'index.html'));
  });
  app.on('window-all-closed', () => app.quit());
`);

let app;
let page;
const report = { checks:[], screenshots:[], evidence:'Disposable Electron renderer fixture with fake ACP bridge; no provider or account access.' };
const pass = label => { report.checks.push(label); console.log('PASS ' + label); };
const screenshot = async name => {
  await page.screenshot({ path:path.join(output, name), animations:'disabled' });
  report.screenshots.push(name);
};
const fixtureCalls = () => page.evaluate(() => window.__executorSwitchFixture.calls.slice());
const waitFor = async (fn, label) => page.waitForFunction(fn, undefined, { timeout:10000 }).catch(async error => {
  const diagnostics = await page.evaluate(() => ({ status:document.querySelector('.ob-executor-switch-acp-status')?.textContent,
    initialize:document.querySelector('[data-executor-switch-acp-initialize]')?.outerHTML,
    options:document.querySelector('.ob-executor-switch-acp-model-group')?.outerHTML,
    calls:window.__executorSwitchFixture?.calls }));
  throw new Error(label + ': ' + error.message + '\n' + JSON.stringify(diagnostics));
});
const layoutInsideDialog = async label => {
  const result = await page.evaluate(() => {
    const box = selector => {
      const node = document.querySelector(selector);
      if (!node || node.hidden || getComputedStyle(node).display === 'none' || !node.getClientRects().length) return null;
      const rect = node.getBoundingClientRect();
      return { left:rect.left,top:rect.top,right:rect.right,bottom:rect.bottom,width:rect.width,height:rect.height };
    };
    return { width:innerWidth,height:innerHeight,dialog:box('.ob-executor-switch-dialog'),
      targets:{ panel:box('.ob-executor-switch-acp'), status:box('.ob-executor-switch-acp-status'),
        model:box('[data-executor-switch-acp-model]'), authMethod:box('[data-executor-switch-acp-auth-method]'),
        authLogin:box('[data-executor-switch-acp-login]'), authNote:box('.ob-executor-switch-acp-auth-note'),
        actions:box('.ob-executor-switch-acp-actions'),
        footer:box('.ob-executor-switch-footer'), cancel:box('[data-executor-switch-cancel]'), submit:box('[data-executor-switch-submit]') } };
  });
  assert(result.dialog, label + ': dialog is visible');
  for (const [name, rect] of Object.entries(result.targets)) {
    if (!rect) continue;
    assert(rect.left >= 0 && rect.top >= 0 && rect.right <= result.width && rect.bottom <= result.height,
      label + ': ' + name + ' fits viewport ' + JSON.stringify({result,name}));
    assert(rect.left >= result.dialog.left && rect.top >= result.dialog.top &&
      rect.right <= result.dialog.right && rect.bottom <= result.dialog.bottom,
      label + ': ' + name + ' fits dialog ' + JSON.stringify({result,name}));
  }
  return result;
};
const openDialog = async () => {
  await page.locator('[data-executor-switch-trigger]').click();
  await page.locator('[data-executor-switch-overlay]').waitFor({ state:'visible' });
  await page.locator('[data-executor-switch-search]').waitFor({ state:'visible' });
  assert.equal(await page.locator('[data-executor-switch-search]').evaluate(node => node === document.activeElement), true,
    'opening focuses executor search');
};
const enterAuthRequired = async ({ start='auth-required', lang='zh', theme='light', width=980, height=720 } = {}) => {
  await page.goto(fixtureUrl + '?start=' + encodeURIComponent(start) + '&lang=' + encodeURIComponent(lang));
  await page.emulateMedia({ colorScheme:theme, reducedMotion:'reduce' });
  await page.setViewportSize({ width, height });
  await openDialog();
  await page.locator('[data-executor-switch-acp-initialize]').click();
  await waitFor(() => /ACP reports that sign-in is required|ACP 报告需要登录/.test(
    document.querySelector('.ob-executor-switch-acp-status')?.textContent || ''), 'initialize should report required sign-in');
  assert.equal(await page.locator('[data-executor-switch-acp-model]').isVisible(), false,
    'required sign-in cannot expose model choices before authentication');
  assert.equal(await page.locator('[data-executor-switch-acp-login]').isVisible(), true,
    'the sign-in action appears only after ACP reports it is required');
  assert.equal(await page.locator('[data-executor-switch-acp-login]').isDisabled(), true,
    'sign-in requires an explicit method selection');
  await page.locator('[data-executor-switch-acp-auth-method]').selectOption('fixture-browser');
  assert.equal(await page.locator('[data-executor-switch-acp-login]').isEnabled(), true,
    'an advertised browser method enables explicit sign-in');
};

(async () => {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(?:OPENBOT_|GROKBOT_)/.test(key) || /API_KEY|API_BASE|BASE_URL|TOKEN|SECRET|PASSWORD/.test(key) ||
        ['NODE_OPTIONS','ELECTRON_RUN_AS_NODE','CODEX_HOME','CLAUDE_CONFIG_DIR','KIMI_HOME'].includes(key)) delete env[key];
  }
  env.HOME = path.join(owned, 'home');
  fs.mkdirSync(env.HOME, { recursive:true, mode:0o700 });
  app = await _electron.launch({ executablePath:require('electron'), args:[owned], cwd:owned, env, timeout:30000 });
  page = await app.firstWindow();
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => { throw error; });
  await page.setViewportSize({ width:980, height:720 });
  await page.emulateMedia({ colorScheme:'light', reducedMotion:'reduce' });

  await openDialog();
  await page.locator('[data-executor-switch-search]').fill('WorkBuddy');
  assert.equal(await page.locator('[data-executor-id="agent:workbuddy"]').isVisible(), true,
    'the WorkBuddy catalog row is searchable');
  assert.equal(await page.locator('[data-executor-id="agent:workbuddy"] .ob-executor-switch-option-logo img').getAttribute('src'),
    'assets/agent-hud/workbuddy-light.png', 'WorkBuddy uses the existing light agent-hud art');
  assert.equal(await page.locator('[data-executor-id="agent:workbuddy"] .ob-executor-switch-option-logo source').getAttribute('srcset'),
    'assets/agent-hud/workbuddy-dark.png', 'WorkBuddy uses the existing dark agent-hud art');
  await page.locator('[data-executor-switch-search]').fill('');
  pass('WorkBuddy keeps its existing light/dark brand artwork in the executor catalog');
  const callsBeforeAcp = await fixtureCalls();
  assert.equal(callsBeforeAcp.filter(call => call.method === 'initializeExecutor').length, 0,
    'opening the dialog does not initialize');
  assert.equal(callsBeforeAcp.filter(call => call.method === 'getExecutorConfiguration').length, 0,
    'the unbound ACP choice is not read automatically');
  await page.locator('[data-executor-switch-search]').fill('CodeBuddy');
  const codebuddyRow = page.locator('[data-executor-id="agent:codebuddy"]');
  await codebuddyRow.click();
  assert.equal(await codebuddyRow.getAttribute('aria-selected'), 'true');
  assert.equal(await page.locator('.ob-executor-switch-acp-current').isVisible(), false,
    'a DSH binding model is not shown as the unbound CodeBuddy ACP model');
  assert.doesNotMatch(await page.locator('.ob-executor-switch-acp').innerText(), /fixture-default/,
    'the current DSH model must not leak into CodeBuddy ACP status');
  assert.equal((await fixtureCalls()).filter(call => call.method === 'getExecutorConfiguration').length, 0,
    'selecting unbound CodeBuddy does not inspect or initialize its ACP session');
  pass('unbound CodeBuddy does not inherit the current DSH model as its stored ACP model');
  await page.locator('[data-executor-switch-search]').fill('OpenCode');
  await page.locator('[data-executor-id="agent:opencode"]').click();
  assert.match(await page.locator('.ob-executor-switch-acp-status').innerText(), /先切换并绑定|Switch this Bot to the ACP executor first/);
  assert.equal(await page.locator('[data-executor-switch-acp-initialize]').isVisible(), false,
    'an unbound ACP cannot be initialized');
  assert.equal((await fixtureCalls()).filter(call => call.method === 'initializeExecutor').length, 0);
  pass('unbound ACP prompts switch-first and never initializes or reads');
  await screenshot('01-unbound-acp-switch-first-zh-light-980.png');

  await page.locator('[data-executor-switch-submit]').click();
  await waitFor(() => {
    const status=document.querySelector('.ob-executor-switch-acp-status');
    return status && /会话尚未初始化|session is not initialized/.test(status.textContent);
  }, 'switched ACP must be shown as uninitialized');
  assert.equal(await page.locator('.ob-executor-switch-acp-model-group').isVisible(), false,
    'uninitialized ACP does not expose a guessed model selection');
  assert.equal((await fixtureCalls()).filter(call => call.method === 'getExecutorConfiguration').length, 1,
    'the bound ACP snapshot is read without initialization');
  await screenshot('02-acp-uninitialized-zh-light-980.png');

  await page.locator('[data-executor-switch-acp-initialize]').click();
  await waitFor(() => document.querySelector('[data-executor-switch-acp-initialize]')?.textContent.includes('重试初始化'),
    'failed initialize should offer retry');
  assert.equal(await page.locator('.ob-executor-switch-acp-model-group').isVisible(), false,
    'a failed initialize still has no selectable model');
  await page.locator('[data-executor-switch-acp-initialize]').click();
  await waitFor(() => {
    const group=document.querySelector('.ob-executor-switch-acp-model-group');
    return group && !group.hidden && group.querySelectorAll('option').length === 3;
  }, 'successful initialization must expose only actual offered choices');
  const initCalls = (await fixtureCalls()).filter(call => call.method === 'initializeExecutor');
  assert.equal(initCalls.length, 2, 'first failure and explicit retry are the only initialize requests');
  assert.deepEqual(initCalls.map(call => Object.keys(call.request).sort()), [['botId','expectedRevision'],['botId','expectedRevision']],
    'initialization sends only bot id and expected revision');
  assert((await fixtureCalls()).some(call => call.method === 'inspectExecutor'), 'binding is inspected after init revision changes');
  assert.match(await page.locator('.ob-executor-switch-acp-details').innerText(), /会话已建立，订阅调用待验证/);
  assert.equal(await page.locator('[data-executor-switch-acp-auth-method]').isVisible(), false,
    'advertised methods do not expose authentication unless ACP reports it is required');
  assert.equal(await page.locator('[data-executor-switch-acp-login]').isVisible(), false,
    'authentication action stays hidden while sign-in is not required');
  const choices = await page.locator('[data-executor-switch-acp-model] option').evaluateAll(nodes => nodes.map(node => ({value:node.value,text:node.textContent})));
  assert.deepEqual(choices, [
    { value:'', text:'选择模型…' },
    { value:'fixture-stored', text:'Fixture stored model' },
    { value:'fixture-alternate', text:'Fixture alternate model' }
  ]);
  await page.locator('[data-executor-switch-acp-model]').selectOption('fixture-alternate');
  assert.equal(await page.locator('[data-executor-switch-submit]').isEnabled(), true,
    'a model actually offered by ACP enables the existing switch action');
  const layout = await layoutInsideDialog('initialized ACP choices at 980x720');
  await screenshot('03-acp-real-model-choices-zh-light-980.png');
  pass('explicit init retries safely, re-inspects revision, and displays the real selectable models');
  pass('initialized ACP model controls and footer fit 980x720');

  await page.locator('[data-executor-switch-submit]').focus();
  await page.keyboard.press('Tab');
  assert.equal(await page.locator('[data-executor-switch-close]').evaluate(node => node === document.activeElement), true,
    'Tab wraps from the last enabled control to the first dialog control');
  await page.keyboard.press('Shift+Tab');
  assert.equal(await page.locator('[data-executor-switch-submit]').evaluate(node => node === document.activeElement), true,
    'Shift+Tab wraps to the last enabled control');
  await page.locator('[data-executor-switch-submit]').click();
  const saved = (await fixtureCalls()).filter(call => call.method === 'switchExecutor').at(-1);
  assert.equal(saved.request.executorId, 'agent:opencode');
  assert.equal(saved.request.transport, 'acp');
  assert.equal(saved.request.model, 'fixture-alternate', 'model persistence goes through switchExecutor');
  pass('selected ACP model is saved through the existing executor switch request');
  await page.locator('[data-executor-switch-transport]').selectOption('cli');
  assert.equal(await page.locator('[data-executor-switch-acp-model]').isVisible(), false);
  assert.equal(await page.locator('[data-executor-switch-model]').isVisible(), true,
    'the existing CLI model text field remains available');
  await page.locator('[data-executor-switch-search]').fill('API fixture');
  await page.locator('[data-executor-id="api:fixture"]').click();
  assert.equal(await page.locator('[data-executor-switch-api-model]').isVisible(), true,
    'the API model chooser remains available');
  assert.equal(await page.locator('[data-executor-switch-api-model]').getAttribute('aria-required'), 'true');
  pass('CLI keeps its text model input and API keeps its model chooser');
  await page.keyboard.press('Escape');
  await page.locator('[data-executor-switch-overlay]').waitFor({ state:'hidden' });
  await waitFor(() => document.activeElement === document.querySelector('[data-executor-switch-trigger]'), 'close restores trigger focus');
  pass('Escape closes the dialog and restores trigger focus');

  await enterAuthRequired({ start:'auth-required', lang:'zh', theme:'light', width:980, height:720 });
  const authChoices = await page.locator('[data-executor-switch-acp-auth-method] option').evaluateAll(nodes =>
    nodes.map(node => ({ value:node.value, text:node.textContent })));
  assert.deepEqual(authChoices, [
    { value:'', text:'选择登录方式…' },
    { value:'fixture-browser', text:'Browser sign-in' }
  ], 'only advertised non-terminal sign-in choices are shown');
  assert.match(await page.locator('.ob-executor-switch-acp-auth-note').innerText(), /已有登录状态可能被替换/);
  assert.equal(await page.locator('.ob-executor-switch-acp input[type="password"]').count(), 0,
    'OpenBot never requests provider credentials');
  await page.locator('[data-executor-switch-acp-auth-method]').focus();
  await page.keyboard.press('Tab');
  assert.equal(await page.locator('[data-executor-switch-acp-login]').evaluate(node => node === document.activeElement), true,
    'keyboard navigation reaches the explicit sign-in action');
  await page.keyboard.press('Shift+Tab');
  assert.equal(await page.locator('[data-executor-switch-acp-auth-method]').evaluate(node => node === document.activeElement), true,
    'keyboard navigation returns to the sign-in method selector');
  const authLayout980 = await layoutInsideDialog('required sign-in at 980x720');
  await screenshot('05-auth-required-zh-light-980.png');
  pass('required sign-in shows an explicit method and consequence note, with no credential form');
  await page.locator('[data-executor-switch-acp-login]').click();
  await waitFor(() => {
    const group=document.querySelector('.ob-executor-switch-acp-model-group');
    return group && !group.hidden && group.querySelectorAll('option').length === 3;
  }, 'successful explicit sign-in should expose ACP model choices');
  assert.match(await page.locator('.ob-executor-switch-acp-details').innerText(), /已登录；订阅调用仍待验证/);
  assert.equal(await page.locator('[data-executor-switch-acp-login]').isVisible(), false,
    'login action hides after the explicit flow reports authenticated');
  const authCalls = (await fixtureCalls()).filter(call => call.method === 'authenticateExecutor');
  assert.equal(authCalls.length, 1);
  assert.deepEqual(Object.keys(authCalls[0].request).sort(), ['botId','expectedRevision','methodId']);
  assert.equal(authCalls[0].request.methodId, 'fixture-browser');
  assert.equal(authCalls[0].request.expectedRevision, 5, 'sign-in uses the revision returned by initialization');
  pass('initialization → required sign-in → authenticated model choices uses the exact revision and advertised method');

  await enterAuthRequired({ start:'auth-required', lang:'en', theme:'dark', width:1440, height:900 });
  assert.match(await page.locator('.ob-executor-switch-acp-status').innerText(), /Choose a method offered by the executor/);
  const authLayout1440 = await layoutInsideDialog('required sign-in at 1440x900');
  await screenshot('06-auth-required-en-dark-1440.png');
  pass('English dark sign-in controls and stop/switch actions fit 1440x900');

  await page.goto(fixtureUrl + '?start=auth-no-method&lang=en');
  await page.emulateMedia({ colorScheme:'dark', reducedMotion:'reduce' });
  await page.setViewportSize({ width:980, height:720 });
  await openDialog();
  await page.locator('[data-executor-switch-acp-initialize]').click();
  await waitFor(() => /offers no supported method/.test(document.querySelector('.ob-executor-switch-acp-status')?.textContent || ''),
    'required authentication without a supported choice');
  assert.equal(await page.locator('[data-executor-switch-acp-auth-method]').isVisible(), false);
  assert.equal(await page.locator('[data-executor-switch-acp-login]').isVisible(), false,
    'no sign-in action appears without a supported advertised method');
  assert.equal(await page.locator('[data-executor-switch-acp-refresh]').isVisible(), true,
    'refresh remains available when the executor requires sign-in but provides no supported method');
  pass('missing supported sign-in methods are reported without inventing a login action');

  await enterAuthRequired({ start:'auth-failed', lang:'zh', theme:'light', width:980, height:720 });
  await page.locator('[data-executor-switch-acp-login]').click();
  await waitFor(() => {
    const button=document.querySelector('[data-executor-switch-acp-login]');
    return button && button.textContent.includes('重试登录');
  }, 'denied sign-in should offer an explicit retry');
  assert.match(await page.locator('.ob-executor-switch-acp-status').innerText(), /Fixture sign-in denied by the provider/);
  assert.equal(await page.locator('[data-executor-switch-acp-model]').isVisible(), false,
    'a denied sign-in does not expose models');
  assert.equal(await page.locator('[data-executor-switch-acp-auth-method]').inputValue(), 'fixture-browser',
    'the selected sign-in method remains available after denial');
  await page.locator('[data-executor-switch-acp-login]').click();
  await waitFor(() => {
    const details=document.querySelector('.ob-executor-switch-acp-details');
    const group=document.querySelector('.ob-executor-switch-acp-model-group');
    return details?.textContent.includes('已登录；订阅调用仍待验证') && group && !group.hidden;
  }, 'retry after denied sign-in should succeed and reveal models');
  assert.equal((await fixtureCalls()).filter(call => call.method === 'authenticateExecutor').length, 2);
  pass('denied sign-in preserves the method, reports the failure, and retries successfully');

  await enterAuthRequired({ start:'auth-slow', lang:'en', theme:'dark', width:980, height:720 });
  await page.locator('[data-executor-switch-acp-login]').click();
  await page.locator('[data-executor-switch-acp-stop]').waitFor({ state:'visible' });
  assert.equal(await page.locator('[data-executor-switch-acp-stop]').innerText(), 'Stop sign-in');
  assert.equal(await page.locator('[data-executor-switch-submit]').isDisabled(), true,
    'executor switching remains disabled while browser sign-in is pending');
  await page.locator('[data-executor-switch-acp-stop]').click();
  await waitFor(() => document.querySelector('[data-executor-switch-acp-login]')?.textContent.includes('Retry sign-in'),
    'stopped sign-in should settle to a retryable state');
  assert.equal((await fixtureCalls()).filter(call => call.method === 'stopExecutor').length, 1);
  assert.equal(await page.locator('[data-executor-switch-submit]').isDisabled(), true,
    'stopping sign-in does not switch the executor');
  pass('pending sign-in keeps a visible stop action and never switches implicitly');

  await enterAuthRequired({ start:'auth-late', lang:'en', theme:'dark', width:980, height:720 });
  await page.locator('[data-executor-switch-acp-login]').click();
  await waitFor(() => /Waiting for the executor sign-in flow/.test(
    document.querySelector('.ob-executor-switch-acp-status')?.textContent || ''), 'delayed sign-in state');
  await page.keyboard.press('Escape');
  await page.locator('[data-executor-switch-overlay]').waitFor({ state:'hidden' });
  await openDialog();
  await waitFor(() => /ACP reports that sign-in is required/.test(
    document.querySelector('.ob-executor-switch-acp-status')?.textContent || ''), 'new dialog reads the current required sign-in state');
  await page.waitForTimeout(500);
  assert.equal(await page.locator('[data-executor-switch-acp-model]').isVisible(), false,
    'a late sign-in response from a closed dialog cannot update the new context');
  assert.equal(await page.locator('[data-executor-switch-acp-login]').isVisible(), true);
  pass('late sign-in results are discarded after the dialog context changes');

  await page.goto(fixtureUrl + '?start=bound&lang=en');
  await page.emulateMedia({ colorScheme:'dark', reducedMotion:'reduce' });
  await openDialog();
  await waitFor(() => {
    const status=document.querySelector('.ob-executor-switch-acp-status');
    return status && /ACP session is not initialized/.test(status.textContent);
  }, 'English dark uninitialized state');
  assert.match(await page.locator('.ob-executor-switch-acp-current').innerText(), /Stored model: fixture-stored \(not revalidated in this session\)/,
    'stored model is explicitly marked unvalidated');
  assert.equal(await page.locator('.ob-executor-switch-acp-model-group').isVisible(), false);
  assert.equal(await page.locator('[data-executor-switch-acp-initialize]').isVisible(), true);
  await layoutInsideDialog('uninitialized ACP at 980x720');
  await screenshot('04-acp-uninitialized-en-dark-980.png');
  pass('English/dark state marks the stored model unvalidated and offers explicit initialization');

  await page.goto(fixtureUrl + '?start=ambiguous&lang=en');
  await page.emulateMedia({ colorScheme:'dark', reducedMotion:'reduce' });
  await openDialog();
  await waitFor(() => /ACP exposes multiple model settings/.test(document.querySelector('.ob-executor-switch-acp-status')?.textContent || ''),
    'ambiguous model state');
  assert.equal(await page.locator('.ob-executor-switch-acp-model-group').isVisible(), false,
    'ambiguous model configuration has no synthetic choices');
  assert.equal(await page.locator('[data-executor-switch-acp-initialize]').isVisible(), false,
    'already initialized session does not offer redundant initialization');
  pass('ambiguous ACP configuration renders no model choices');

  await page.goto(fixtureUrl + '?start=unavailable&lang=en');
  await page.emulateMedia({ colorScheme:'light', reducedMotion:'reduce' });
  await openDialog();
  await waitFor(() => /did not provide a selectable model option/.test(document.querySelector('.ob-executor-switch-acp-status')?.textContent || ''),
    'unavailable model state');
  assert.equal(await page.locator('.ob-executor-switch-acp-model-group').isVisible(), false,
    'unavailable model configuration has no synthetic choices');
  pass('unavailable ACP configuration renders no model choices');

  await page.goto(fixtureUrl + '?start=slow&lang=en');
  await page.emulateMedia({ colorScheme:'dark', reducedMotion:'reduce' });
  await openDialog();
  await page.locator('[data-executor-switch-acp-initialize]').click();
  await page.locator('[data-executor-switch-acp-stop]').waitFor({ state:'visible' });
  assert.equal(await page.locator('[data-executor-switch-submit]').isDisabled(), true,
    'switching stays disabled while ACP initialization is in flight');
  await page.locator('[data-executor-switch-acp-stop]').click();
  await waitFor(() => document.querySelector('[data-executor-switch-acp-initialize]')?.textContent.includes('Retry initialization'),
    'stopped init returns to a retryable state');
  assert.equal((await fixtureCalls()).filter(call => call.method === 'stopExecutor').length, 1);
  assert.equal(await page.locator('[data-executor-switch-submit]').isDisabled(), true,
    'stopping initialization does not silently switch the executor');
  pass('in-flight initialization exposes stop and settles back to a retryable state');

  await page.goto(fixtureUrl + '?start=bound&lang=en&lag=read');
  await page.emulateMedia({ colorScheme:'light', reducedMotion:'reduce' });
  await openDialog();
  await waitFor(() => /Reading existing ACP session configuration/.test(document.querySelector('.ob-executor-switch-acp-status')?.textContent || ''),
    'delayed pure ACP read');
  await page.locator('[data-executor-id="agent:pi"]').click();
  assert.equal(await page.locator('[data-executor-switch-model]').isVisible(), true,
    'CLI input replaces ACP panel after selection changes during the read');
  await page.waitForTimeout(650);
  assert.equal(await page.locator('.ob-executor-switch-acp').isVisible(), false,
    'late configuration cannot overwrite the selected CLI executor');
  pass('late ACP configuration response is ignored after executor selection changes');

  await page.goto(fixtureUrl + '?start=bound&lang=en&lag=read');
  await page.emulateMedia({ colorScheme:'dark', reducedMotion:'reduce' });
  await openDialog();
  await waitFor(() => /Reading existing ACP session configuration/.test(document.querySelector('.ob-executor-switch-acp-status')?.textContent || ''),
    'second delayed pure ACP read');
  await page.keyboard.press('Escape');
  await page.locator('[data-executor-switch-overlay]').waitFor({ state:'hidden' });
  await page.waitForTimeout(650);
  assert.equal(await page.locator('[data-executor-switch-overlay]').isVisible(), false,
    'late configuration cannot reopen or update a closed dialog');
  await waitFor(() => document.activeElement === document.querySelector('[data-executor-switch-trigger]'), 'close focus after delayed read');
  pass('late ACP configuration response is ignored after dialog closure');

  report.layout980x720 = layout;
  report.authLayout980x720 = authLayout980;
  report.authLayout1440x900 = authLayout1440;
  fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n', { mode:0o600 });
  console.log(JSON.stringify(report, null, 2));
})().catch(error => {
  report.error = error && error.stack || String(error);
  try { fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n', { mode:0o600 }); } catch (_) {}
  console.error(error && error.stack || error);
  process.exitCode = 1;
}).finally(async () => {
  if (app) { try { await app.close(); } catch (_) {} }
  try { fs.rmSync(owned, { recursive:true, force:true }); } catch (_) {}
});
