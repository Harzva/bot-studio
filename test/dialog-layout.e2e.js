'use strict';
const {more, revealInspector}=require('./ui-helpers');
// Render the shipped renderer with an isolated, deterministic bridge. No real
// model, CLI, credential store, shared directory or approval is touched.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
const {chromium}=require('playwright-core');
const root=process.env.OPENBOT_UI_ROOT||path.resolve(__dirname,'..');
const out=process.env.OPENBOT_DIALOG_EVIDENCE||fs.mkdtempSync(path.join(os.tmpdir(),'openbot-dialog-evidence-'));
fs.mkdirSync(out,{recursive:true});
let browser;
const checks=[],errors=[];
function check(name,ok){assert.ok(ok,name);checks.push(name);}
async function capture(page,name,selector){
  await page.waitForFunction(()=>!document.querySelector('#toast').classList.contains('show'));
  await page.waitForTimeout(260);
  await page.screenshot({path:path.join(out,name+'.png')});
  if(selector)await page.locator(selector).screenshot({path:path.join(out,name+'-detail.png')});
}
async function withinViewport(page,selector){
  const r=await page.locator(selector).boundingBox(),s=page.viewportSize();
  return r && r.x>=0 && r.y>=0 && r.x+r.width<=s.width+1 && r.y+r.height<=s.height+1;
}
async function seed(page){
  await page.addInitScript(()=>{
    const noop=()=>{};
    const state={version:4,activeId:'ui_bot',primaryBotId:'ui_bot',view:'chat',showProgress:true,showToolDetails:false,
      bots:[{id:'ui_bot',name:'门门',avatar:'peek',color:'#2878f2',model:'grok-4',persona:'帮我把事情安排好。',temperature:.7,
        messages:[],files:[{id:'brief',name:'会议记录与验收标准（包含需求边界及注意事项）.md',content:'Synthetic UI fixture',ts:Date.now()}],skills:[],channels:{},memory:{profile:'',journal:[]}}],shared:{files:[],skills:[]}};
    const config={hasKey:false,apiKeyMasked:'',baseUrl:'https://fixture.invalid/v1',source:'none',profiles:[],activeProfileId:''};
    const agents=[{id:'fixture',name:'本地工作助手',installed:true,path:'/fixture/worker',vendor:'UI fixture',version:'1.0',desc:'仅用于交互验收，不执行实际任务',transports:{cli:true,acp:false}},
      {id:'unavailable',name:'另一位助手',installed:false,bin:'unavailable',desc:'安装后可接入',transports:{cli:true,acp:false}}];
    window.__fixture={state,config,agents,dispatches:[],tasks:[],approvals:[],agentMode:'ready',connectionMode:'success'};
    window.grokbot={isDesktop:true,
      loadState:async()=>state,saveState:async(next)=>{Object.assign(state,next);return {ok:true};},getConfig:async()=>config,
      setConfig:async(next)=>{Object.assign(config,next);return config;},
      testConnection:()=>new Promise((resolve,reject)=>{window.__fixture.finishConnection=()=>window.__fixture.connectionMode==='failure'?reject(new Error('连接未成功。请检查网关地址与密钥后重试。'+('详细原因 '.repeat(36)))):resolve({ok:true,message:'连接成功'});}),
      channelStatus:async()=>({}),listTasks:async(botId)=>({ok:true,tasks:window.__fixture.tasks.filter(t=>t.botId===botId)}),
      listAgents:()=>window.__fixture.agentMode==='loading'?new Promise(resolve=>{window.__fixture.finishAgents=()=>resolve({ok:true,agents});}):window.__fixture.agentMode==='failure'?Promise.reject(new Error('无法读取本机智能体，请关闭后重试')):Promise.resolve({ok:true,agents}),
      listCreationExecutors:async()=>({ok:true,defaultExecutorId:'agent:codex',executors:[{id:'agent:codex',name:'Codex',kind:'agent',authentication:'unknown',available:true}]}),
      createBot:async(request)=>{const bot={...structuredClone(state.bots[0]),id:'created_bot',name:request.name,avatar:request.avatar||'peek',messages:[]};state.bots.unshift(bot);state.activeId=bot.id;return {ok:true,botId:bot.id,state};},
      dispatchTask:async(args)=>{window.__fixture.dispatches.push(args);const task={...args,id:'fixture_task',status:'queued',createdAt:Date.now()};window.__fixture.tasks.push(task);return {ok:true,task};},
      nodeGet:async()=>({}),vaultInfo:async()=>({ok:true,dir:'/fixture/shared',files:[]}),
      superbotStatus:async()=>({enabled:false}),superbotSetEnabled:async()=>({enabled:false}),
      toolApprove:async(args)=>{window.__fixture.approvals.push(args);return {ok:true};},
      onToolApproval:fn=>{window.__fixture.approval=fn;},
      onDelta:noop,onDone:noop,onError:noop,onStatus:noop,onChannelStatus:noop,onChannelMessage:noop,onTaskUpdate:noop
    };
  });
  page.on('pageerror',e=>{errors.push(e.message);console.error('dialog fixture pageerror:',e.message);});
  await page.goto('file://'+path.join(root,'renderer/index.html'));
  await page.waitForSelector('#chat-input');
}
(async()=>{
  browser=await chromium.launch({executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true});
  const page=await browser.newPage({viewport:{width:1440,height:900},colorScheme:'light',reducedMotion:'reduce'});
  await seed(page);
  await capture(page,'01-empty-chat');
  for(const width of [1440,1024]){
    await page.setViewportSize({width,height:900});await page.click('#btn-more');
    check('More menu has full-width, single-line actions at '+width+'px',await page.locator('#more-menu .more-item').evaluateAll(items=>items.length>0 && items.every(e=>{const label=e.querySelector('.ob-action-label'),r=e.getBoundingClientRect();if(!label||getComputedStyle(label).display==='none')return r.width>150 && r.height>28;const l=label.getBoundingClientRect();return r.width>150 && getComputedStyle(label).display!=='none' && l.height>10 && l.height<28 && l.right<=r.right;})));
    await page.keyboard.press('Escape');
  }
  await page.setViewportSize({width:1440,height:900});
  await more(page,'#btn-jarvis-toggle');await more(page,'#btn-jarvis-toggle');
  check('Main-bot mode remains reachable through More and returns keyboard focus there',await page.locator('#btn-more').evaluate(e=>document.activeElement===e) && await page.locator('#btn-jarvis-toggle').getAttribute('aria-checked')==='false');
  await page.click('#btn-settings');
  check('Settings opens on everyday preferences; credentials and model actions stay out of the initial view',await page.locator('#set-show-progress').isVisible() && await page.locator('#set-key').isHidden() && await page.locator('#set-save').isHidden());
  check('Settings retires the app rail so navigation starts at the window edge',await page.locator('#app-rail').evaluate(e=>getComputedStyle(e).visibility==='hidden' && e.inert===true));
  check('Settings navigation and its search field are clear of the rail',await page.locator('.settings-sidebar').evaluate((e,railEnd)=>{const r=e.getBoundingClientRect(),s=document.querySelector('#set-search').getBoundingClientRect();return r.x>=0 && r.x<railEnd && s.x>=r.x && s.right<=r.right;},52));
  await capture(page,'02-general-settings','#set-mask .modal');
  check('Settings is a full-window destination with category navigation beside the content',await page.locator('.settings-modal').evaluate(e=>e.offsetWidth===innerWidth && e.offsetHeight===innerHeight) && await page.locator('.settings-tabs').getAttribute('aria-orientation')==='vertical');
  await page.fill('#set-search','工具调用细节');
  check('Settings search locates a specific preference without changing its value',await page.locator('.settings-search-result').count()===1 && !await page.locator('#set-show-tool-details').isChecked());
  await page.locator('#set-search').press('ArrowDown');await page.keyboard.press('Enter');
  check('A keyboard search result returns to its category and focuses the real control',await page.locator('#set-show-tool-details').evaluate(e=>e===document.activeElement) && await page.locator('#set-search').inputValue()==='');
  await page.fill('#set-search','宠物');await capture(page,'02a-search-settings');
  check('Search aliases find both companion preferences',await page.locator('.settings-search-result').count()===2);
  await page.fill('#set-search','missing-setting-fixture');
  check('A search with no matches offers recovery without leaving an empty list',await page.locator('#set-search-list').isHidden() && /没有找到/.test(await page.locator('#set-search-status').innerText()));
  await page.locator('#set-search').press('Escape');
  check('Escape first clears a search and keeps settings open',await page.locator('#set-mask').isVisible() && await page.locator('#set-show-progress').isVisible() && await page.locator('#set-search').inputValue()==='');
  await page.locator('#set-show-progress').uncheck();
  await page.waitForFunction(()=>window.__fixture.state.showProgress===false);
  check('Display preferences save immediately without requiring a model save',!await page.locator('#set-show-progress').isChecked());
  await page.locator('#set-tab-general').focus();await page.keyboard.press('ArrowDown');
  check('Settings tabs support arrow keys and move selection and keyboard focus together',await page.locator('#set-tab-model').evaluate(e=>e.getAttribute('aria-selected')==='true' && document.activeElement===e));
  await page.fill('#set-base','https://draft.invalid/v1');
  await page.fill('#set-key','draft-credential-fixture');await page.fill('#set-search','draft-credential-fixture');
  check('Search never indexes credential input values',await page.locator('.settings-search-result').count()===0);
  await page.fill('#set-search','API key');await page.locator('.settings-search-result').click();
  check('Cross-category search retains unsaved input and focuses its target',await page.locator('#set-key').evaluate(e=>e===document.activeElement) && await page.locator('#set-key').inputValue()==='draft-credential-fixture');
  await page.fill('#set-key','');
  await page.click('#set-tab-general');await page.click('#set-tab-model');
  check('Switching settings categories preserves unsaved form input',(await page.locator('#set-base').inputValue())==='https://draft.invalid/v1');
  await capture(page,'03-model-settings','#set-mask .modal');
  await page.click('#set-test');
  check('Connection test shows progress and blocks duplicate test and save actions',await page.locator('#set-test').isDisabled() && await page.locator('#set-save').isDisabled());
  await capture(page,'04-connection-loading');
  await page.click('#set-tab-general');
  await page.evaluate(()=>{window.__fixture.connectionMode='failure';window.__fixture.finishConnection();});
  await page.waitForSelector('#set-status.error');
  check('A late connection failure reveals its category and a readable recovery message',await page.locator('#set-status').isVisible() && /检查网关/.test(await page.locator('#set-status').innerText()));
  await page.setViewportSize({width:1024,height:700});
  check('Long connection errors keep the modal and close action in a compact viewport',await withinViewport(page,'#set-mask .modal') && await withinViewport(page,'#set-close'));
  check('Compact settings keeps the rail retired and the category navigation fully visible',await page.locator('#app-rail').evaluate(e=>getComputedStyle(e).visibility==='hidden' && e.inert===true) && await withinViewport(page,'.settings-sidebar'));
  await capture(page,'05-connection-error-compact');
  await page.locator('#set-close').focus();await page.keyboard.press('Tab');
  check('Tab wraps within settings instead of reaching the background',await page.locator('.settings-back').evaluate(e=>e===document.activeElement));
  await page.keyboard.press('Shift+Tab');check('Shift-Tab wraps back to the last visible control',await page.locator('#set-close').evaluate(e=>e===document.activeElement));
  await page.keyboard.press('Escape');check('Escape closes only the active dialog and returns to its trigger',await page.locator('#set-mask').isHidden() && await page.locator('#btn-settings').evaluate(e=>e===document.activeElement));
  check('Closing settings restores the app rail for the next destination',await page.locator('#app-rail').evaluate(e=>getComputedStyle(e).visibility==='visible' && e.inert===false && !e.hasAttribute('aria-hidden')));
  await page.setViewportSize({width:1440,height:900});
  await page.click('#btn-settings');await page.click('#set-tab-model');await page.click('#set-test');
  await page.evaluate(()=>{window.__fixture.connectionMode='success';window.__fixture.finishConnection();});
  await page.waitForFunction(()=>document.querySelector('#set-status').textContent.includes('连接成功'));
  check('Connection failure can be retried successfully',!await page.locator('#set-test').isDisabled());
  await page.click('#set-save');await page.locator('#set-mask').waitFor({state:'hidden'});
  check('Saving model settings completes the flow',(await page.evaluate(()=>window.__fixture.config.baseUrl))==='https://draft.invalid/v1');

  await page.click('#btn-sidebar-create');await page.click('#btn-new-bot');
  check('Creating a Bot starts with name, purpose and model while appearance has an explicit entry',await page.locator('#m-persona').isVisible() && await page.locator('#m-avatars').isHidden());
  await capture(page,'06-create-bot','#modal-mask .modal');
  await page.fill('#m-name','排班小伙伴');await page.fill('#m-persona','帮我整理这周的安排。');
  await page.locator('#m-appearance>summary').press('Enter');
  await page.locator('#m-avatars .avatar-option[data-avatar="pal-ink"]').click();
  await page.locator('#m-colors .swatch').nth(2).focus();await page.keyboard.press('Enter');
  check('Keyboard appearance selection retains focus and shows the selected identity in the summary',await page.locator('#m-appearance-preview [data-avatar="pal-ink"]').count()===1 && await page.locator('#m-colors .swatch').nth(2).evaluate(e=>e===document.activeElement && e.getAttribute('aria-pressed')==='true'));
  await page.locator('#m-appearance>summary').press('Enter');await page.click('#m-create');
  await page.locator('#modal-mask').waitFor({state:'hidden'});
  check('Collapsed appearance choices are preserved when the Bot is created',/排班小伙伴/.test(await page.locator('#bot-header').innerText()) && (await page.locator('#bot-header .ob-avatar').getAttribute('data-avatar'))==='pal-ink');
  await page.locator('#bot-list [data-id="ui_bot"]').click();
  await page.evaluate(()=>{window.__fixture.agentMode='loading';});
  await page.click('#btn-more');await page.click('#btn-task');
  check('Delegation starts at the instruction and cannot submit during executor discovery',await page.locator('#task-instruction').evaluate(e=>e===document.activeElement) && await page.locator('#task-start').isDisabled() && await page.locator('#task-title').isHidden());
  await capture(page,'07-task-loading');
  await page.evaluate(()=>window.__fixture.finishAgents());await page.waitForFunction(()=>!document.querySelector('#task-start').disabled);
  await page.fill('#task-instruction','请根据附件整理本周待办，并标明负责人。');
  await page.locator('#task-options>summary').press('Enter');await page.locator('#task-files input').first().check();
  await page.locator('#task-options>summary').press('Enter');
  check('Selected attachments stay visible as a count when optional task details are collapsed',/1 个附件/.test(await page.locator('#task-options-summary').innerText()));
  await capture(page,'08-task-ready','#task-mask .modal');
  await page.click('#task-start');await page.locator('#task-mask').waitFor({state:'hidden'});
  const sent=await page.evaluate(()=>window.__fixture.dispatches[0]);
  check('Delegation preserves the full instruction and attachment and derives an optional title',sent.instruction==='请根据附件整理本周待办，并标明负责人。' && sent.attach.length===1 && sent.title.length>0);
  await page.evaluate(()=>{window.__fixture.agentMode='failure';});
  await page.click('#btn-more');await page.click('#btn-task');await page.locator('#task-agent-retry').waitFor({state:'visible'});
  check('Executor discovery failure preserves the bound API and provides a retry', await page.locator('#task-start').isEnabled()
    && await page.locator('#task-agent').inputValue()==='bound:api' && /暂时无法读取/.test(await page.locator('#task-note').innerText()));
  await capture(page,'09-task-error');
  await page.fill('#task-instruction','重试时保留这份草稿。');
  await page.evaluate(()=>{window.__fixture.agentMode='ready';});
  await page.click('#task-agent-retry');
  await page.locator('#task-agent option[value="fixture"]').waitFor({state:'attached'});
  check('Retry discovers local executors without losing the draft or the bound API choice',
    await page.locator('#task-instruction').inputValue()==='重试时保留这份草稿。'
    && await page.locator('#task-agent').inputValue()==='bound:api' && await page.locator('#task-agent-retry').isHidden());
  await page.keyboard.press('Escape');
  check('Delegation Escape returns to the visible More trigger',await page.locator('#btn-more').evaluate(e=>e===document.activeElement));

  await page.click('#btn-settings');await page.click('#set-tab-data');await page.click('#set-node');
  check('Node connection is visible while shared storage and migration stay collapsed',await page.locator('#node-url').isVisible() && await page.locator('#vault-pick').isHidden() && await page.locator('#fleet-export').isHidden());
  await capture(page,'10-node','#node-mask .modal');
  await page.locator('#node-vault>summary').press('Enter');check('Shared storage remains reachable by keyboard',await page.locator('#vault-pick').isVisible());
  await page.locator('#node-transfer>summary').press('Enter');check('Configuration migration remains reachable by keyboard',await page.locator('#fleet-export').isVisible());
  await page.keyboard.press('Escape');
  await page.locator('#app-rail #ob-sidebar-account-trigger').click();
  check('The local-agent workspace remains reachable from the account menu',await page.locator('#ob-sidebar-account-menu #btn-agents').isVisible());
  await page.keyboard.press('Escape');
  await page.click('#btn-more');await page.click('#btn-ctx');await capture(page,'12-context');await page.keyboard.press('Escape');
  check('Context inspection exits to More without moving focus into a closed menu',await page.locator('#btn-more').evaluate(e=>e===document.activeElement));
  await page.evaluate(()=>window.__fixture.approval({id:'fixture_approval',botId:window.__fixture.state.activeId,title:'删除临时机器人',summary:'这会移除它的配置和工作区。',risk:'高风险',args:{botId:'temporary'}}));
  await page.waitForSelector('[data-approval-deny]');await capture(page,'13-approval');
  check('Approval purpose and risk remain visible with progress and tool details disabled',/移除它的配置/.test(await page.locator('#messages').innerText()) && /高风险/.test(await page.locator('#messages').innerText()));
  await page.click('[data-approval-deny]');check('Refusing an approval completes the interaction with a deny decision',(await page.evaluate(()=>window.__fixture.approvals[0])).allow===false);
  await page.emulateMedia({colorScheme:'dark'});await page.click('#btn-settings');await capture(page,'14-settings-dark','#set-mask .modal');await page.click('#set-close');
  await page.emulateMedia({colorScheme:'light'});await page.setViewportSize({width:390,height:844});await page.click('#btn-settings');
  check('Narrow settings changes to horizontal navigation and avoids horizontal overflow',await page.locator('.settings-tabs').getAttribute('aria-orientation')==='horizontal' && await page.locator('.settings-modal').evaluate(e=>e.scrollWidth<=e.clientWidth) && await withinViewport(page,'#set-close'));
  await capture(page,'14a-settings-narrow');await page.click('#set-tab-model');await page.fill('#set-base','https://a-very-long-local-model-gateway-name.example.invalid/compatibility/v1');
  check('Narrow model settings keeps inputs and save controls reachable',await withinViewport(page,'#set-base') && await withinViewport(page,'#set-save'));
  await capture(page,'14b-settings-model-narrow');await page.click('#set-close');await page.setViewportSize({width:1440,height:900});await page.emulateMedia({colorScheme:'dark'});
  await page.click('#btn-sidebar-create');await page.click('#btn-new-bot');await page.setViewportSize({width:1024,height:700});await page.click('#m-appearance>summary');
  check('Expanded appearance stays within a compact viewport',await withinViewport(page,'#modal-mask .modal'));
  await capture(page,'15-create-dark-compact');await page.keyboard.press('Escape');
  await page.emulateMedia({colorScheme:'light'});await page.setViewportSize({width:1440,height:900});
  await more(page,'#toggle-config');await page.locator('#inspector-appearance-toggle').press('Enter');
  await page.locator('#config-panel .swatch').nth(1).focus();await page.keyboard.press('Enter');
  check('Inspector colors also support keyboard selection without losing focus',await page.locator('#config-panel .swatch').nth(1).evaluate(e=>e===document.activeElement && e.getAttribute('aria-pressed')==='true'));
  await more(page,'#toggle-config');await page.fill('#chat-input','查看办公室时，这段草稿也应保留。');await page.click('#btn-organize');
  const composerBox=await page.locator('.composer').boundingBox(),drawerBox=await page.locator('#org-drawer').boundingBox();
  check('Wide workspace docks beside the conversation without covering its composer or losing the draft',composerBox.x+composerBox.width<=drawerBox.x && (await page.locator('#chat-input').inputValue())==='查看办公室时，这段草稿也应保留。');
  for(const tab of ['bots','office','companion','tasks','screens','audit']){
    await page.click('[data-org-tab="'+tab+'"]');
    check('Workspace '+tab+' stays inside its scrollable panel',await withinViewport(page,'#org-drawer'));
    await capture(page,'17-workspace-'+tab);
  }
  await page.click('#org-close');
  check('Closing the workspace restores the full conversation width',await page.locator('#main').evaluate(e=>e.getBoundingClientRect().right===innerWidth));
  const touch=await browser.newPage({viewport:{width:1024,height:768},hasTouch:true});await seed(touch);await touch.click('[data-view="space"]');
  check('Touch users can discover secondary file actions without hover',await touch.locator('.space-item .mini').first().evaluate(e=>getComputedStyle(e).opacity==='1'));
  await capture(touch,'16-space-touch');await touch.close();
  check('All checked screens are free of renderer exceptions',errors.length===0);
  fs.writeFileSync(path.join(out,'dialog-verification.json'),JSON.stringify({ok:true,checks,fixture:'Renderer with deterministic isolated bridge; no real model, CLI, credentials or external actions'},null,2));
  console.log('PASS dialog layouts: '+checks.length+' checks\n'+out);
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(async()=>{if(browser)await browser.close();});
