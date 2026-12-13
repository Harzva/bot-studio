#!/usr/bin/env node
'use strict';

// Disposable renderer fixture for retained executor provenance. The bridge and
// task records are synthetic; this never starts OpenBot, a provider, or an account.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { _electron } = require('playwright-core');

const root = path.resolve(__dirname, '..');
const output = process.env.EXECUTOR_TRACE_UI_EVIDENCE ||
  require('node:path').join(require('node:os').tmpdir(), 'openbot-public-acceptance', "20261022-harness-router/evidence/router-trace-ui");
const stage = process.argv.includes('--after') ? 'after' : 'before';
const owned = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-executor-trace-ui-'));
const fixtureAssets = path.join(owned, 'assets');
fs.mkdirSync(output, { recursive: true, mode: 0o700 });
fs.mkdirSync(fixtureAssets, { recursive: true });
fs.symlinkSync(path.join(root, 'renderer/assets/agent-logos'), path.join(fixtureAssets, 'agent-logos'), 'dir');
fs.symlinkSync(path.join(root, 'renderer/assets/openbot-mark.svg'), path.join(fixtureAssets, 'openbot-mark.svg'));

const files = name => pathToFileURL(path.join(root, 'renderer', name)).href;
const handoffsJs = files('openbot-chat-handoffs.js');
const handoffsCss = files('openbot-chat-handoffs.css');
const macCss = files('openbot-macos.css');
const darkCss = files('openbot-dark-theme.css');
const avatarCss = files('openbot-avatars.css');
const avatarThemeCss = files('openbot-avatar-theme.css');
const avatarJs = files('openbot-avatars.js');
const characterJs = files('openbot-characters.js');
const produceCharacterJs = files('openbot-produce-characters.js');
const switchCss = files('openbot-executor-switch.css');

const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="${macCss}"><link rel="stylesheet" href="${darkCss}">
<link rel="stylesheet" href="${avatarCss}"><link rel="stylesheet" href="${avatarThemeCss}">
<link rel="stylesheet" href="${files('openbot-agent-brand.css')}"><link rel="stylesheet" href="${handoffsCss}"><link rel="stylesheet" href="${switchCss}">
<style>
  *{box-sizing:border-box}html,body{height:100%;margin:0}body{overflow:hidden;background:var(--bg);color:var(--text);font:14px -apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC",sans-serif}
  #app{display:flex;height:100vh}#sidebar{width:212px;flex:none;background:var(--bg-side);border-right:1px solid var(--border-soft);padding:19px 10px}
  .brand{display:flex;align-items:center;gap:8px;margin:0 8px 24px;color:var(--text);font-size:14px;font-weight:650}.brand-mark{color:#216be0;font-size:19px}.nav-label{margin:18px 10px 9px;color:var(--text-3);font-size:11px}
  .bot-row{display:flex;align-items:center;gap:9px;min-height:55px;padding:8px;border-radius:8px;color:var(--text-2);font-size:12px}.bot-row.active{background:var(--bg-active);color:var(--text)}.bot-row .ob-avatar{width:34px;height:34px}.bot-copy{min-width:0}.bot-sub{margin-top:3px;color:var(--text-3);font-size:10px}
  .side-footer{position:absolute;bottom:12px;left:20px;display:flex;flex-direction:column;gap:13px;color:var(--text-3);font-size:11px}
  #main{display:flex;flex:1;min-width:0;flex-direction:column}#bot-header{height:68px;flex:none;display:flex;align-items:center;padding:0 22px;background:var(--bg-panel);border-bottom:1px solid var(--border-soft)}
  .header-identity{display:flex;align-items:center;gap:10px}.hd-name{font-size:14px;font-weight:600}.hd-sub{margin-top:2px;color:var(--text-3);font-size:11px}.header-spacer{flex:1}
  #messages{display:flex;flex:1;min-width:0;flex-direction:column;justify-content:space-between;padding:18px 30px 26px;color:var(--text-2)}.message-line{align-self:flex-start;max-width:70%;padding:10px 14px;border-radius:11px;background:var(--bg-side);font-size:13px;line-height:1.55}.message-line.user{align-self:flex-end;background:var(--mac-inset)}
  .task-card{align-self:flex-end;width:430px;padding:13px;border:1px solid var(--border-soft);border-radius:12px;background:var(--bg-panel);color:var(--text-3);font-size:12px}.task-row{padding:12px 4px;border-bottom:1px solid var(--border-soft)}.task-row:last-child{border:0}
  #composer{height:72px;flex:none;display:flex;align-items:center;padding:12px 30px;border-top:1px solid var(--border-soft)}.composer-field{height:44px;width:100%;border:1px solid var(--border);border-radius:11px;background:var(--bg-panel)}
</style>
<script>
  const params=new URLSearchParams(location.search);
  document.documentElement.lang=params.get('lang')==='en'?'en':'zh-CN';
  window.OpenBotI18n={locale:document.documentElement.lang==='en'?'en':'zh',t:(zh,en)=>document.documentElement.lang==='en'?en:zh};
</script></head><body>
<div id="app"><aside id="sidebar"><div class="brand"><span class="brand-mark">◉</span><span>OpenBot</span></div><div class="nav-label">机器人</div>
  <div class="bot-row active"><span class="ob-avatar" data-avatar="orbit"></span><div class="bot-copy">协作主脑<div class="bot-sub">owned-interactions-brain</div></div></div>
  <div class="bot-row"><span class="ob-avatar" data-avatar="sprout"></span><div class="bot-copy">分析伙伴<div class="bot-sub">owned-interactions-alpha</div></div></div>
  <div class="bot-row"><span class="ob-avatar" data-avatar="pebble"></span><div class="bot-copy">校验伙伴<div class="bot-sub">owned-interactions-beta</div></div></div>
  <div class="bot-row"><span class="ob-avatar" data-avatar="pebble"></span><div class="bot-copy">资料伙伴<div class="bot-sub">owned-interactions-gamma</div></div></div>
  <div class="bot-row"><span class="ob-avatar" data-avatar="nook"></span><div class="bot-copy">整理伙伴<div class="bot-sub">owned-interactions-delta</div></div></div>
  <div class="side-footer"><span>☁　连接云端</span><span>▣　智能体工作空间</span><span>⚙　设置</span></div>
</aside><main id="main"><header id="bot-header"><div class="header-identity"><div><div class="hd-name">协作主脑</div><div class="hd-sub">主 bot · 已接入</div></div></div><span class="header-spacer"></span></header>
  <section id="messages"><div class="message-line">这一轮完成了，可以查看结果。<br><span style="color:var(--text-3);font-size:11px">已完成 · 点击和我互动</span></div>
    <div class="task-card"><div class="task-row">4 个 Bot　4 项任务</div><div class="task-row">分析伙伴　任务已完成　　查看交流</div><div class="task-row">校验伙伴　正在运行　　查看交流</div></div>
    <div class="message-line user">请分析这份材料，返回一段文字结果。</div></section><div id="composer"><div class="composer-field"></div></div>
</main></div>
<script src="${produceCharacterJs}"></script><script src="${characterJs}"></script><script src="${avatarJs}"></script><script src="${files('openbot-agent-brand.js')}"></script><script src="${handoffsJs}"></script>
<script>
  const date=Date.parse('2026-10-21T11:06:00+08:00');
  const execution={schema:1,runId:'trace_run_1',executorId:'agent:opencode',transport:'acp',generation:3,adapterVersion:'1.2.0',agentVersion:'2.4.0'};
  const completed={schema:1,type:'task.snapshot',taskId:'trace_task_1',runId:'trace_run_1',botId:'alpha',phase:'completed',execution};
  const resultText='分析结果：已核对三项事实。\\n<details>这是普通结果文本，不应当作 HTML 执行。</details>\\n'+('分析记录。 '.repeat(190));
  const sample=[
    {id:'dispatch:trace_task_1',taskId:'trace_task_1',kind:'dispatch',fromBotId:'brain',toBotId:'alpha',text:'INTERACT_CHILD_ALPHA 只返回文字结果，不操作屏幕。',at:date-2500,status:'done',resultPending:false,execution,executionEvent:completed},
    {id:'result:trace_task_1',taskId:'trace_task_1',kind:'result',fromBotId:'alpha',toBotId:'brain',text:resultText,at:date,status:'done',resultPending:false,execution,executionEvent:completed}
  ];
  const bots={sourceBot:{id:'brain',name:'协作主脑',avatar:'orbit',color:'#3b9fe5'},peerBot:{id:'alpha',name:'分析伙伴',avatar:'sprout',color:'#83bd62'}};
  window.__traceFixture={execution:execution,sample:sample,open:function(items){return window.OpenBotChatHandoffs.openExchange({sourceBot:bots.sourceBot,peerBot:bots.peerBot,items:items,taskCount:1,selectedTaskId:'trace_task_1',onOpenTask:function(){}});}};
  document.querySelectorAll('.bot-row .ob-avatar').forEach(function(node){node.innerHTML=window.OpenBotAvatars.markup(node.dataset.avatar,'#719be9',{size:'list',pose:'idle'});});
</script></body></html>`;

fs.writeFileSync(path.join(owned, 'index.html'), html, { mode: 0o600 });
fs.writeFileSync(path.join(owned, 'package.json'), JSON.stringify({ name: 'openbot-executor-trace-ui-fixture', version: '1.0.0', main: 'main.cjs', private: true }), { mode: 0o600 });
fs.writeFileSync(path.join(owned, 'main.cjs'), `
  const {app,BrowserWindow}=require('electron');const path=require('node:path');
  app.commandLine.appendSwitch('disable-gpu');app.setPath('userData',path.join(__dirname,'profile'));
  app.whenReady().then(async()=>{const win=new BrowserWindow({width:980,height:720,frame:false,show:true,autoHideMenuBar:true,
    webPreferences:{contextIsolation:false,nodeIntegration:false,sandbox:true}});await win.loadFile(path.join(__dirname,'index.html'));});
  app.on('window-all-closed',()=>app.quit());
`);

let app;
let page;
const report = { ok: false, stage, checks: [], screenshots: [], evidence: 'Disposable Electron renderer fixture with synthetic retained task records; no provider or account access.' };
const pass = label => { report.checks.push(label); console.log('PASS ' + label); };
const pageErrors = [];
const capture = async name => {
  const file = path.join(output, name);
  if (stage === 'before' && fs.existsSync(file)) { report.screenshots.push(name + ' (preserved)'); return; }
  await page.screenshot({ path: file, animations: 'disabled' });
  report.screenshots.push(name);
};

(async () => {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(?:OPENBOT_|GROKBOT_)/.test(key) || /API_KEY|API_BASE|BASE_URL|TOKEN|SECRET|PASSWORD/.test(key) ||
        ['NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'KIMI_HOME'].includes(key)) delete env[key];
  }
  env.HOME = path.join(owned, 'home');
  fs.mkdirSync(env.HOME, { recursive: true, mode: 0o700 });
  app = await _electron.launch({ executablePath: require('electron'), args: [owned], cwd: owned, env, timeout: 30000 });
  page = await app.firstWindow();
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => pageErrors.push(error.stack || error.message));
  await page.setViewportSize({ width: 980, height: 720 });
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await page.evaluate(() => window.__traceFixture.open(window.__traceFixture.sample));
  await page.locator('[data-chat-handoff-exchange]').waitFor({ state: 'visible' });

  if (stage === 'before') {
    await capture('00-pair-exchange-before-zh-980.png');
    pass('captured existing 980×720 exchange renderer before provenance UI');
  } else {
    const initial = await page.locator('[data-chat-handoff-exchange]').evaluate(node => ({
      attributionCount: node.querySelectorAll('[data-executor-attribution]').length,
      names: Array.from(node.querySelectorAll('[data-executor-attribution]')).map(item => item.textContent.trim()),
      titles: Array.from(node.querySelectorAll('[data-executor-attribution]')).map(item => item.title),
      logos: Array.from(node.querySelectorAll('[data-executor-attribution] img')).map(img => img.getAttribute('src')),
      loadedLogos: Array.from(node.querySelectorAll('[data-executor-attribution] img')).map(img => img.naturalWidth > 0),
      completed: Array.from(node.querySelectorAll('.chat-handoff-exchange-status')).map(item => item.textContent.trim())
    }));
    assert.equal(initial.attributionCount, 2, 'actual task trace is attributed on instruction and result');
    assert.deepEqual(initial.names, ['OpenCode', 'OpenCode']);
    assert(initial.titles.every(title => title.includes('适配版本 1.2.0') && title.includes('智能体版本 2.4.0')),
      'validated provenance versions are available in a tooltip: ' + JSON.stringify(initial.titles));
    assert(initial.logos.every(src => src === 'assets/agent-logos/opencode.svg'), 'logo uses fixed local asset path');
    assert(initial.loadedLogos.every(Boolean), 'local executor artwork loaded in the isolated fixture');
    assert(initial.completed.includes('已完成'), 'completed phase remains completed');
    pass('renders recorded executor name and fixed local logo on the exchange items');
    await page.evaluate(() => document.activeElement && document.activeElement.blur());
    await capture('01-pair-exchange-trace-zh-light-980.png');

    await page.evaluate(() => {
      const fixture = window.__traceFixture;
      document.documentElement.lang = 'en';
      fixture.open(fixture.sample);
    });
    await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
    await page.evaluate(() => document.activeElement && document.activeElement.blur());
    assert.deepEqual(await page.locator('[data-executor-attribution] img').evaluateAll(images => images.map(img => getComputedStyle(img).filter)), ['none', 'none'],
      'light appearance keeps its native logo colors');
    await capture('02-pair-exchange-trace-en-light-980.png');
    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
    await page.evaluate(() => document.activeElement && document.activeElement.blur());
    assert.deepEqual(await page.locator('[data-executor-attribution] img').evaluateAll(images => images.map(img => getComputedStyle(img).filter)), ['invert(1)', 'invert(1)'],
      'dark appearance updates already-rendered monochrome executor logos');
    await capture('03-pair-exchange-trace-en-dark-980.png');
    const bounds = await page.locator('.chat-handoff-exchange-dialog').boundingBox();
    assert(bounds && bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= 980 && bounds.y + bounds.height <= 720,
      'dialog fits the 980×720 viewport');
    pass('language and dark appearance stay within the compact viewport');

    const cases = [
      { phase: 'unknown', label: 'Outcome unknown' },
      { phase: 'unmet', label: 'Requirements unmet' },
      { phase: 'result-pending', label: 'Result not saved yet', pending: true }
    ];
    for (const item of cases) {
      await page.evaluate(({ phase, pending }) => {
        const fixture = window.__traceFixture;
        const item = { id:'feedback:trace_task_1', taskId:'trace_task_1', kind:'feedback', fromBotId:'alpha', toBotId:'brain',
          text:'保存的任务状态示例。', at:Date.now(), status:'done', resultPending:pending === true,
          execution:fixture.execution, executionEvent:{schema:1,type:'task.snapshot',taskId:'trace_task_1',runId:'trace_run_1',botId:'alpha',phase,execution:fixture.execution} };
        fixture.open([item]);
      }, { phase: item.phase, pending: item.pending });
      const statuses = await page.locator('.chat-handoff-exchange-status, .chat-handoff-exchange-pending').allInnerTexts();
      const status = statuses[0] || '';
      assert.equal(status, item.label, item.phase + ' event phase overrides the older done status');
    }
    pass('unknown, unmet, and result-pending phases never render as completed');

    await page.evaluate(() => {
      const fixture = window.__traceFixture;
      const records = ['pi', 'agent:pi', 'dsh'].map((executorId, index) => {
        const taskId = 'mapping_' + index;
        const runId = 'mapping_run_' + index;
        const execution = {...fixture.execution,executorId,runId};
        return {id:'result:'+taskId,taskId,kind:'result',fromBotId:'alpha',toBotId:'brain',text:'执行器映射。',at:Date.now()+index,
          status:'done',execution,executionEvent:{schema:1,type:'task.snapshot',taskId,runId,botId:'alpha',phase:'completed',execution}};
      });
      fixture.open(records);
    });
    assert.deepEqual(await page.locator('[data-executor-attribution]').allInnerTexts(), ['Pi Core', 'Pi CLI', 'DeepSeek Harness']);
    pass('API Pi Core, native Pi CLI, and DSH are labeled distinctly');

    await page.evaluate(() => {
      const fixture = window.__traceFixture;
      const old = { id:'result:historical', taskId:'historical', kind:'result', fromBotId:'alpha', toBotId:'brain', text:'历史结果。',
        status:'done', executionEvent:{schema:1,type:'task.snapshot',taskId:'historical',runId:'historical',botId:'alpha',phase:'completed',execution:fixture.execution} };
      fixture.open([old]);
    });
    assert.equal(await page.locator('[data-executor-attribution]').count(), 0, 'nested event or current Bot cannot fill a missing item.execution');
    pass('historical item without its own execution record has no inferred attribution');

    await page.evaluate(() => {
      const fixture = window.__traceFixture;
      const invalid = { id:'feedback:invalid', taskId:'invalid', kind:'feedback', fromBotId:'alpha', toBotId:'brain', text:'无效来源。',
        execution:{...fixture.execution,executorId:'../../outside'},executionEvent:{schema:1,type:'task.snapshot',taskId:'invalid',runId:'trace_run_1',botId:'alpha',phase:'unknown'} };
      fixture.open([invalid]);
    });
    assert.equal(await page.locator('[data-executor-attribution]').count(), 0, 'invalid executor IDs cannot become a logo path');
    pass('invalid trace IDs do not create logo paths or labels');

    await page.evaluate(() => { document.documentElement.lang = 'zh-CN'; window.OpenBotChatHandoffs.closeExchange(); });
    assert.equal(await page.locator('[data-chat-handoff-exchange]').count(), 0);
    pass('exchange closes cleanly after the fixture updates');
  }
  assert.deepEqual(pageErrors, [], 'renderer fixture has no uncaught page errors');
  pass('renderer fixture has no uncaught page errors');
  report.ok = true;
})().catch(error => {
  report.failure = error.stack || String(error);
  console.error(report.failure);
  process.exitCode = 1;
}).finally(async () => {
  if (app) await app.close().catch(() => {});
  fs.writeFileSync(path.join(output, 'executor-trace-ui-' + stage + '-receipt.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
});
