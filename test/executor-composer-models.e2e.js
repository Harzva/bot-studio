#!/usr/bin/env node
'use strict';

// Disposable renderer fixture for the composer executor entry. It proves the
// single switch is reachable beside the input, keeps focus behavior, and
// reads only the fixed Bot without launching Codex or any provider.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { _electron } = require('playwright-core');

const root = path.resolve(__dirname, '..');
const owned = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-composer-models-'));
const output = process.env.COMPOSER_MODELS_EVIDENCE || owned;
fs.mkdirSync(output, { recursive: true, mode: 0o700 });
const assets = path.join(owned, 'assets');
fs.mkdirSync(assets, { recursive: true, mode: 0o700 });
for (const name of ['agent-logos', 'agent-hud']) {
  fs.symlinkSync(path.join(root, 'renderer/assets', name), path.join(assets, name), 'dir');
}
const switchJs = pathToFileURL(path.join(root, 'renderer/openbot-executor-switch.js')).href;
const switchCss = pathToFileURL(path.join(root, 'renderer/openbot-executor-switch.css')).href;
const macCss = pathToFileURL(path.join(root, 'renderer/openbot-macos.css')).href;
const darkCss = pathToFileURL(path.join(root, 'renderer/openbot-dark-theme.css')).href;

const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<link rel="stylesheet" href="${macCss}"><link rel="stylesheet" href="${darkCss}">
<link rel="stylesheet" href="${switchCss}">
<style>
*{box-sizing:border-box}html,body{height:100%;margin:0}body{overflow:hidden;background:var(--bg);color:var(--text);font:14px -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif}
#app{display:flex;height:100vh}#sidebar{width:210px;flex:none;background:var(--bg-side);border-right:1px solid var(--border-soft)}
#main{display:flex;flex:1;min-width:0;flex-direction:column}#bot-header{height:68px;flex:none;display:flex;align-items:center;gap:10px;padding:0 22px;background:var(--bg-panel);border-bottom:1px solid var(--border-soft)}
.header-identity{display:flex;align-items:center;gap:10px}#messages{display:flex;flex:1;padding:32px;color:var(--text-2)}
#composer{flex:none;padding:16px 28px 20px;border-top:1px solid var(--border-soft)}
.composer-shell{border:1px solid var(--border);border-radius:14px;padding:12px;background:var(--bg-panel)}
.composer-tools{display:flex;align-items:center;gap:8px;min-height:28px;margin-top:8px;color:var(--text-3);font-size:11px}
</style>
<script>
window.OpenBotI18n = { locale:'zh', t:(zh,en,values) => String(zh).replace(/\\{([^}]+)\\}/g,
  (match,key) => values && Object.prototype.hasOwnProperty.call(values,key) ? String(values[key]) : match) };
window.__executorComposerFixture = (() => {
  const calls = [];
  const bot = { id:'fixture', name:'工程 Bot', harness:'agent:codex' };
  const binding = { executorId:'agent:codex', transport:'appserver', model:'gpt-6-sol',
    revision:2, generation:1, codexHomeId:'abcdef123456' };
  const executors = [
    { id:'agent:codex', name:'Codex', kind:'native', available:true, transport:'appserver',
      transports:{appserver:true,cli:true}, authentication:'native-config', verification:'declared',
      capabilities:{modelSelection:'thread-config',modelSelectionSupported:true,modelDiscovery:'appserver-model-list'},
      transportCapabilities:{appserver:{modelSelectionSupported:true},cli:{modelSelectionSupported:true}},
      description:'App Server 使用 Home 持续会话；Codex CLI 为一次性调用。' },
    { id:'dsh', name:'DeepSeek Harness', kind:'api', available:true, transports:{api:true},
      capabilities:{modelSelection:'api',modelSelectionSupported:true,modelDiscovery:'host-provider'},
      description:'默认执行器' },
    { id:'agent:kimi', name:'Kimi Code Harness', kind:'native', available:true, transport:'acp',
      transports:{acp:true,cli:true}, authentication:'unknown', verification:'declared',
      capabilities:{modelSelection:'acp-config-if-negotiated',modelSelectionSupported:false,modelDiscovery:'session-observation'},
      transportCapabilities:{acp:{modelSelectionSupported:false},cli:{modelSelectionSupported:false}},
      description:'ACP harness' }
  ];
  const bridge = {
    listExecutors:async () => { calls.push({ method:'unexpectedGlobalCatalog' }); return { ok:true, executors }; },
    inspectExecutor:async id => ({ ok:true, botId:id, binding:{...binding}, state:{status:'idle'}, busy:false }),
    inspectExecutorSettings:async id => {
      calls.push({ method:'inspectExecutorSettings', id });
      return { ...await bridge.inspectExecutor(id), row:executors.find(row=>row.id===binding.executorId) };
    },
    officeAvailability:async () => { calls.push({ method:'unexpectedOfficeAvailability' }); return {}; },
    magpieStatus:async () => { calls.push({ method:'unexpectedMagpieStatus' }); return {}; },
    listExecutorModels:async request => {
      calls.push({ method:'listExecutorModels', request:{...request} });
      return { ok:true, botId:request.botId, executorId:request.executorId,
        bindingRevision:binding.revision, bindingGeneration:binding.generation,
        providerId:'fixture', providerName:'Fixture API', preferredModel:'deepseek-flash',
        models:[{ id:'deepseek-flash', name:'DeepSeek Flash' },{ id:'deepseek-pro', name:'DeepSeek Pro' }] };
    },
    switchExecutor:async request => {
      calls.push({ method:'switchExecutor', request:{...request} });
      return { ok:true, botId:bot.id, binding:{...binding}, state:{status:'idle',busy:false,runId:null,reason:''}, busy:false };
    },
    onStateChanged:() => () => {}
  };
  return { bridge, bot, calls };
})();
</script></head>
<body><div id="app"><aside id="sidebar"></aside><div id="main">
  <header id="bot-header"><div class="header-identity"><strong>工程 Bot</strong></div></header>
  <main id="messages">工程会话</main>
  <div id="composer"><div class="composer-shell"><div id="chat-input"></div>
    <div class="composer-tools" role="toolbar"><span id="composer-executor-mount"></span><span>Enter 发送</span></div>
  </div></div>
</div></div>
<script src="${switchJs}"></script>
<script>
window.OpenBotExecutorSwitch.init({
  bridge:window.__executorComposerFixture.bridge,
  getActiveBot:() => window.__executorComposerFixture.bot,
  isChatView:() => true
});
</script></body></html>`;

fs.writeFileSync(path.join(owned, 'index.html'), html, { mode:0o600 });
fs.writeFileSync(path.join(owned, 'package.json'), JSON.stringify({
  name:'openbot-composer-executor-fixture', version:'1.0.0', main:'main.cjs', private:true
}), { mode:0o600 });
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
const checks = [];
const pass = label => { checks.push(label); console.log('PASS ' + label); };

(async () => {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(?:OPENBOT_|GROKBOT_)/.test(key) || /API_KEY|API_BASE|BASE_URL|TOKEN|SECRET|PASSWORD/.test(key) ||
        ['NODE_OPTIONS','ELECTRON_RUN_AS_NODE','CODEX_HOME','CLAUDE_CONFIG_DIR','KIMI_HOME'].includes(key)) delete env[key];
  }
  env.HOME = path.join(owned, 'home');
  fs.mkdirSync(env.HOME, { recursive:true, mode:0o700 });
  try {
    app = await _electron.launch({ executablePath:require('electron'), args:[owned], cwd:owned, env, timeout:30000 });
    page = await app.firstWindow();
    page.setDefaultTimeout(10000);
    page.on('pageerror', error => console.error('PAGEERROR ' + (error.stack || error)));
    page.on('console', message => {
      if (message.type() === 'error') console.error('CONSOLE ' + message.text());
    });
    await page.emulateMedia({ colorScheme:'light', reducedMotion:'reduce' });
    await page.setViewportSize({ width:980, height:720 });
    await page.waitForLoadState('domcontentloaded');
    await page.waitForFunction(() => window.OpenBotExecutorSwitch && window.__executorComposerFixture);

    const triggers = page.locator('[data-executor-switch-trigger]');
    const triggerCount = await triggers.count();
    assert.equal(triggerCount, 1, 'only the composer entry exists');
    assert.equal(await page.locator('#bot-header [data-executor-switch-trigger]').count(), 0);
    assert.equal(await page.locator('#composer-executor-mount [data-executor-switch-trigger]').isVisible(), true);
    pass('one executor switch is visible in the composer toolbar');

    await page.locator('#composer-executor-mount [data-executor-switch-trigger]').click();
    await page.locator('[data-executor-switch-overlay]').waitFor({ state:'visible' });
    const codex = page.locator('[data-executor-id="agent:codex"]');
    await codex.waitFor();
    assert.match(await codex.locator('.ob-executor-switch-option-badges').innerText(), /App Server[\s\S]*CLI/);
    assert.equal(await page.locator('[data-executor-id]').count(), 1);
    assert.deepEqual(await page.evaluate(() => window.__executorComposerFixture.calls),
      [{ method:'inspectExecutorSettings', id:'fixture' }]);
    assert.equal(await page.locator('[data-executor-switch-model-presets]').isVisible(), true);
    assert.equal(await page.locator('#ob-executor-switch-effort').isVisible(), true);
    pass('only the fixed Codex binding is queried and displayed with model presets & reasoning effort');

    await page.screenshot({ path:path.join(output, 'composer-executor-models-1.0.33.png'), animations:'disabled' });
    await page.locator('[data-executor-switch-close]').click();
    await page.locator('[data-executor-switch-overlay]').waitFor({ state:'hidden' });
    await page.waitForFunction(() => document.activeElement ===
      document.querySelector('#composer-executor-mount [data-executor-switch-trigger]'));
    pass('closing restores focus to the composer trigger');

    await page.evaluate(() => {
      const f = window.__executorComposerFixture;
      const origSwitch = f.bridge.switchExecutor;
      const origInspect = f.bridge.inspectExecutor;
      const origInspectSettings = f.bridge.inspectExecutorSettings;
      f.bridge.codexBotHomeAction = async req => {
        f.calls.push({ method: 'codexBotHomeAction', req: { ...req } });
        if (req && req.action === 'list-models') {
          return {
            ok: true,
            models: [
              { id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', isDefault: true, reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
              { id: 'gpt-6-astra', name: 'GPT-6 Astra', isDefault: false, reasoningEfforts: ['high', 'max', 'ultra'] }
            ],
            liveCount: 2,
            configuredModel: 'gpt-6-astra',
            defaultModel: 'gpt-6.1-sol',
            modelStatus: 'ready',
            authState: 'authenticated'
          };
        }
        if (req && req.action === 'set-tuning') {
          f.bot.agent = { ...(f.bot.agent || {}), id: 'codex', transport: 'appserver', model: req.model || '', reasoningEffort: req.reasoningEffort || undefined };
          f.bot.executorBinding = { ...(f.bot.executorBinding || {}), executorId: 'agent:codex', transport: 'appserver', model: req.model || '', reasoningEffort: req.reasoningEffort || '', codexHomeId: 'abcdef123456', revision: ((f.bot.executorBinding && f.bot.executorBinding.revision) || 2) + 1, generation: 1 };
          return { ok: true, switched: { binding: { ...f.bot.executorBinding } } };
        }
        return { ok: true, homes: [] };
      };
      f.bridge.inspectExecutor = async id => {
        const res = origInspect ? await origInspect(id) : { ok: true, botId: id };
        return f.bot.executorBinding ? { ...res, binding: { ...f.bot.executorBinding } } : res;
      };
      f.bridge.inspectExecutorSettings = async id => {
        const res = origInspectSettings ? await origInspectSettings(id) : { ok: true, botId: id };
        return f.bot.executorBinding ? { ...res, binding: { ...f.bot.executorBinding } } : res;
      };
      f.bridge.switchExecutor = async req => {
        const res = origSwitch ? await origSwitch(req) : { ok: true };
        f.calls.push({ method: 'switchExecutor', req: { ...req } });
        f.bot.agent = { ...(f.bot.agent || {}), id: 'codex', transport: 'appserver', model: req.model || '', reasoningEffort: req.reasoningEffort || undefined };
        f.bot.executorBinding = { ...((res && res.binding) || f.bot.executorBinding || {}), executorId: req.executorId || 'agent:codex', transport: 'appserver', model: req.model || '', reasoningEffort: req.reasoningEffort || '', codexHomeId: req.codexHomeId || 'abcdef123456', revision: 3, generation: 1 };
        return { ...(res && typeof res === 'object' ? res : {}), ok: true, botId: f.bot.id, binding: { ...f.bot.executorBinding } };
      };
      window.OpenBotExecutorSwitch.refresh();
    });
    assert.equal(await page.locator('#composer-codex-model-select').isVisible(), true);
    assert.equal(await page.locator('#composer-codex-effort-select').isVisible(), true);
    assert.equal(await page.locator('#composer-codex-model-select').inputValue(), '');
    await page.locator('#composer-executor-mount [data-executor-switch-trigger]').click();
    await page.locator('[data-executor-switch-overlay]').waitFor({ state: 'visible' });
    await page.locator('[data-model-preset="gpt-5.4"]').waitFor({ state: 'visible' });
    await page.locator('[data-model-preset="gpt-5.4"]').click();
    await page.locator('#ob-executor-switch-effort').waitFor({ state: 'visible' });
    await page.locator('#ob-executor-switch-effort').selectOption('high');
    await page.locator('[data-executor-switch-submit]').click();
    await page.waitForFunction(() => {
      const trigger = document.querySelector('#composer-executor-mount [data-executor-switch-trigger]');
      const modelSel = document.querySelector('#composer-codex-model-select');
      const effortSel = document.querySelector('#composer-codex-effort-select');
      return window.__executorComposerFixture.bot.agent?.model === 'gpt-5.4'
        && window.__executorComposerFixture.bot.agent?.reasoningEffort === 'high'
        && modelSel && modelSel.value === 'gpt-5.4'
        && effortSel && effortSel.value === 'high'
        && trigger && !trigger.textContent.includes('gpt-5.4');
    });
    await page.locator('[data-executor-switch-close]').click();
    await page.locator('[data-executor-switch-overlay]').waitFor({ state: 'hidden' });
    pass('single composer trigger opens modal and persists model & reasoning effort via switchExecutor');

    await page.locator('#composer-executor-mount [data-executor-switch-trigger]').click();
    await page.locator('[data-executor-switch-overlay]').waitFor({ state: 'visible' });
    await page.locator('#ob-executor-switch-effort').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#ob-executor-switch-effort').inputValue(), 'high');

    const fetchBtn = page.locator('[data-executor-switch-codex-model-refresh]');
    await fetchBtn.waitFor({ state: 'visible' });
    assert.equal(await fetchBtn.isEnabled(), true);
    await fetchBtn.click();
    const stateEl = page.locator('[data-executor-switch-codex-model-state]');
    await stateEl.waitFor({ state: 'visible' });
    await page.waitForFunction(() => {
      const el = document.querySelector('[data-executor-switch-codex-model-state]');
      return el && el.textContent.includes('2') && el.textContent.includes('gpt-6.1-sol');
    });
    await page.locator('[data-model-preset="gpt-6.1-sol"]').waitFor({ state: 'visible' });
    await page.locator('[data-model-preset="gpt-6-astra"]').waitFor({ state: 'visible' });
    await page.locator('[data-model-preset="gpt-6.1-sol"]').click();
    await page.locator('#ob-executor-switch-effort').selectOption('max');
    await page.locator('[data-executor-switch-submit]').click();
    await page.waitForFunction(() => {
      return window.__executorComposerFixture.bot.agent?.model === 'gpt-6.1-sol'
        && window.__executorComposerFixture.bot.agent?.reasoningEffort === 'max';
    });
    await page.locator('[data-executor-switch-close]').click();
    await page.locator('[data-executor-switch-overlay]').waitFor({ state: 'hidden' });
    pass('modal reflects updated reasoning effort and fetches live Codex models with max effort');

    await page.locator('#composer-codex-effort-select').selectOption('xhigh');
    await page.waitForFunction(() => {
      const effortSel = document.querySelector('#composer-codex-effort-select');
      return window.__executorComposerFixture.bot.agent?.reasoningEffort === 'xhigh'
        && effortSel && effortSel.value === 'xhigh';
    });
    pass('inline codex effort pill persists tuning update in the composer toolbar');

    await page.evaluate(() => {
      const f = window.__executorComposerFixture;
      f.bot.harness = 'dsh';
      f.bot.model = 'deepseek-flash';
      delete f.bot.agent;
      f.bot.executorBinding = { executorId: 'dsh', transport: null, model: 'deepseek-flash', revision: 4, generation: 1 };
      window.OpenBotExecutorSwitch.refresh();
    });
    assert.equal(await page.locator('#composer-codex-model-select').count(), 0);
    assert.equal(await page.locator('#composer-model-pill').isVisible(), true);
    assert.match(await page.locator('#composer-model-pill').innerText(), /deepseek-flash/);
    assert.equal(await page.locator('#composer-effort-select').isVisible(), false);
    pass('API bot displays active model pill at the bottom with effort hidden');

    await page.evaluate(() => {
      const f = window.__executorComposerFixture;
      f.bot.harness = '';
      f.bot.model = 'claude';
      f.bot.agent = { id: 'claude', transport: 'cli', model: 'claude-sonnet-4-5', reasoningEffort: 'medium' };
      f.bot.executorBinding = { executorId: 'agent:claude', transport: 'cli', model: 'claude-sonnet-4-5', reasoningEffort: 'medium', revision: 5, generation: 1 };
      f.bridge.switchExecutor = async req => {
        f.calls.push({ method: 'switchExecutor', req: { ...req } });
        f.bot.agent = { ...(f.bot.agent || {}), id: 'claude', transport: 'cli', model: req.model || f.bot.agent.model, reasoningEffort: req.reasoningEffort || undefined };
        f.bot.executorBinding = { ...(f.bot.executorBinding || {}), executorId: req.executorId, transport: req.transport || 'cli', model: f.bot.agent.model, reasoningEffort: req.reasoningEffort || '', revision: (req.expectedRevision || 5) + 1, generation: 1 };
        return { ok: true, botId: f.bot.id, binding: { ...f.bot.executorBinding }, state: { status: 'idle', busy: false, runId: null, reason: '' }, busy: false };
      };
      window.OpenBotExecutorSwitch.refresh();
    });
    assert.equal(await page.locator('#composer-model-pill').isVisible(), true);
    assert.match(await page.locator('#composer-model-pill').innerText(), /claude-sonnet-4-5/);
    assert.equal(await page.locator('#composer-effort-select').isVisible(), true);
    assert.equal(await page.locator('#composer-effort-select').inputValue(), 'medium');
    await page.locator('#composer-effort-select').selectOption('high');
    await page.waitForFunction(() => {
      const sel = document.querySelector('#composer-effort-select');
      return window.__executorComposerFixture.bot.agent?.reasoningEffort === 'high'
        && sel && sel.value === 'high';
    });
    pass('effort-capable non-Codex bot displays model & effort pills and switches effort inline');

    console.log(JSON.stringify({ ok:true, checks, screenshot:path.join(output, 'composer-executor-models-1.0.33.png') }));
  } finally {
    if (app) await app.close().catch(() => {});
    fs.rmSync(owned, { recursive:true, force:true });
  }
})().catch(error => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
