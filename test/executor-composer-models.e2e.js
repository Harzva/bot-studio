#!/usr/bin/env node
'use strict';

// Disposable renderer fixture for the composer executor entry. It proves the
// switch is reachable beside the input, keeps shared focus behavior, and shows
// per-harness model inventory without launching Codex or any provider.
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
  const magpieModels = [
    { id:'deepseek-flash', name:'DeepSeek Flash' },
    { id:'deepseek-pro', name:'DeepSeek Pro' }
  ];
  const bridge = {
    listExecutors:async () => ({ ok:true, defaultExecutorId:'agent:codex', executors }),
    inspectExecutor:async id => {
      calls.push({ method:'inspectExecutor', id });
      return { ok:true, botId:id, binding:{...binding}, state:{status:'idle',busy:false,runId:null,reason:''}, busy:false };
    },
    officeAvailability:async () => ({
      observedAt:new Date().toISOString(), bots:[],
      harnesses:[
        { id:'agent:codex', name:'Codex', kind:'native', installed:'yes', configured:'yes', readiness:'unknown',
          modelStatus:'live', models:[{id:'gpt-6-sol',name:'GPT-6 Sol'},{id:'gpt-6-astra',name:'GPT-6 Astra'}] },
        { id:'dsh', name:'DeepSeek Harness', kind:'api', installed:'yes', configured:'unknown', readiness:'unknown',
          modelStatus:'unknown', models:[] },
        { id:'agent:kimi', name:'Kimi Code Harness', kind:'native', installed:'yes', configured:'unknown', readiness:'unknown',
          modelStatus:'unknown', models:[] }
      ],
      magpie:{ installed:true, enabled:true, state:'active', modelCount:2, models:[] }
    }),
    magpieStatus:async () => ({ ok:true, status:{ installed:true, enabled:true, state:'active', models:magpieModels } }),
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
    if (triggerCount !== 2) {
      console.error(JSON.stringify(await page.evaluate(() => ({
        body: document.body.innerHTML.slice(0, 700),
        header: !!document.querySelector('#bot-header'),
        mount: !!document.querySelector('#composer-executor-mount'),
        bot: window.__executorComposerFixture?.bot,
        hasSwitch: !!window.OpenBotExecutorSwitch,
        sync: (() => { try { window.OpenBotExecutorSwitch.sync(); return 'ok'; } catch (error) { return String(error.stack || error); } })(),
        afterSync: document.querySelectorAll('[data-executor-switch-trigger]').length
      })), null, 2));
    }
    assert.equal(triggerCount, 2, 'header and composer entries both exist');
    assert.equal(await page.locator('#composer-executor-mount [data-executor-switch-trigger]').isVisible(), true);
    pass('executor switch is visible in the composer toolbar');

    await page.locator('#composer-executor-mount [data-executor-switch-trigger]').click();
    await page.locator('[data-executor-switch-overlay]').waitFor({ state:'visible' });
    await page.waitForFunction(() => {
      const sources = document.querySelector('.ob-executor-switch-sources');
      return sources && /Magpie：已启用 · 2 个模型/.test(sources.textContent) &&
        /执行器目录：3 个 harness/.test(sources.textContent);
    });
    pass('dialog reports Magpie and harness catalog status');

    await page.locator('[data-executor-switch-search]').fill('Codex');
    const codex = page.locator('[data-executor-id="agent:codex"]');
    await page.waitForFunction(() => {
      const models = document.querySelector('[data-executor-id="agent:codex"] .ob-executor-switch-option-models');
      return models && /GPT-6 Sol/.test(models.textContent) && /GPT-6 Astra/.test(models.textContent);
    });
    assert.match(await codex.locator('.ob-executor-switch-option-badges').innerText(), /App Server[\s\S]*CLI/);
    assert.match(await codex.locator('.ob-executor-switch-option-models').getAttribute('title'), /GPT-6 Sol/);
    await page.screenshot({ path:path.join(output, 'composer-codex-models-1.0.33.png'), animations:'disabled' });
    pass('Codex shows App Server/CLI harnesses and the available model list');

    await page.locator('[data-executor-switch-search]').fill('DeepSeek Harness');
    const api = page.locator('[data-executor-id="dsh"]');
    await page.waitForFunction(() => {
      const models = document.querySelector('[data-executor-id="dsh"] .ob-executor-switch-option-models');
      return models && /DeepSeek Flash/.test(models.textContent) && /DeepSeek Pro/.test(models.textContent);
    });
    assert.match(await api.locator('.ob-executor-switch-option-source').innerText(), /Magpie 网关/);
    await page.screenshot({ path:path.join(output, 'composer-magpie-models-1.0.33.png'), animations:'disabled' });
    pass('API harness shows the Magpie model list without opening a second panel');

    await page.locator('[data-executor-switch-search]').fill('Kimi');
    assert.match(await page.locator('[data-executor-id="agent:kimi"] .ob-executor-switch-option-models').innerText(),
      /ACP 协商/);
    pass('unread ACP model inventory is labeled unknown instead of fabricated');

    await page.screenshot({ path:path.join(output, 'composer-executor-models-1.0.33.png'), animations:'disabled' });
    await page.locator('[data-executor-switch-close]').click();
    await page.locator('[data-executor-switch-overlay]').waitFor({ state:'hidden' });
    await page.waitForFunction(() => document.activeElement ===
      document.querySelector('#composer-executor-mount [data-executor-switch-trigger]'));
    pass('closing restores focus to the composer trigger');
    console.log(JSON.stringify({ ok:true, checks, screenshot:path.join(output, 'composer-executor-models-1.0.33.png') }));
  } finally {
    if (app) await app.close().catch(() => {});
    fs.rmSync(owned, { recursive:true, force:true });
  }
})().catch(error => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
