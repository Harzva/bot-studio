'use strict';
// Full renderer with local, deterministic responses. No real account, provider,
// OS permissions, shared Bot setup or live service is touched by this journey.
const { chromium } = require('playwright-core');
const { seed } = require('./settings-renderer-fixture.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const out = path.resolve(process.env.OPENBOT_UI_EVIDENCE || path.join(__dirname,'..','dist','settings-ui-journey'));
const report = [];
const errors = [];
const unavailable = [];
const routes = ['general','model','apps','plugins','channels','data'];
fs.mkdirSync(out,{recursive:true});
function pluginCatalog() {
  const base = path.resolve(__dirname, '../plugins');
  const ordered = ['team-planner','obsidian','project-media','desktop-capture','asset-evolution','virtual-office','botbar','form-draft'];
  const installedIds = new Set(['openscreen','superterminal','contextstudio','nas']);
  const position = id => ordered.includes(id) ? ordered.indexOf(id) : ordered.length;
  return fs.readdirSync(base).map(entry=>path.join(base,entry,'desktop-plugin.json')).filter(file=>fs.existsSync(file)).map(file=>{
    const {id,name,version,capabilities} = JSON.parse(fs.readFileSync(file,'utf8'));
    const installed = installedIds.has(id),enabled=installed && id!=='nas';
    return {id,name,installed,enabled,version:installed ? version:null,availableVersion:version,
      state:enabled?'enabled':installed?'installed':'not-installed',capabilities,bytes:0,totalBytes:0};
  }).sort((a,b)=>position(a.id)-position(b.id)||a.id.localeCompare(b.id));
}

async function prepare(page, {language, plan, connected = true, root}){
  await page.route(/^https?:/, r=>{unavailable.push(r.request().resourceType()); return r.abort();});
  await page.addInitScript(({plan,connected,plugins})=>{
    const id = '123456789abc';
    const providerId='chatgpt-plan_'+id;
    const bot={name:'晨光',model:'Studio Mini',providerId,executionLocation:'local',executorBinding:{executorId:'legacy',model:'Studio Mini',transport:null,revision:2,generation:1,modelSource:{kind:'chatgpt-plan',accountId:id}}};
    const session=window.settingsFixture={
      policy:{ok:true,defaultMode:'always',autoEnableTools:true,overriddenCount:1,botModes:{ui_other:'ask'}},
      plugins,pluginCalls:[],skinCalls:[],policyCalls:[],routeCalls:[],accountCalls:[],permCalls:[],permListeners:[],policyListeners:[],
      snapshot:{ok:true,supported:true,allCoreGranted:false,screenCaptureNeedsRestart:false,bundleId:'app.openbot.desktop',
        items:['accessibility','post_event','screen_capture','microphone'].map(id=>({id,granted:id==='screen_capture'}))},
      accounts:connected?[{id,providerId,label:'个人账号',welcomeSeen:true,planEnabled:true,status:'connected'}]:[]
    };
    let bridge;
    Object.defineProperty(window,'grokbot',{configurable:true,get(){return bridge;},set(value){
      bridge=value;
      const fx=window.__fixture;
      if(!fx || !bridge) return;
      // Stable avatars let same-data comparisons detect identity regressions.
      fx.state.bots[0].avatar='pal-sprout';
      fx.state.bots[1].avatar='pal-moon';
      if(plan) Object.assign(fx.state.bots[0],bot);
      else if(connected) Object.assign(fx.state.bots[1],bot);
      Object.assign(bridge,{
        hasNativePermissionGuide:true,
        mobileWebStatus:async()=>({ok:true,running:false,devices:[],addresses:[{address:'192.0.2.12',label:'Wi-Fi · 192.0.2.12'}]}),
        nativeVoiceStatus:async()=>({ok:true,running:false,devices:[],addresses:[{address:'192.0.2.12',label:'Wi-Fi · 192.0.2.12'}]}),
        nativeVoiceAction:async()=>{throw Error('No real voice actions during review');},
        nasPlugin:async({action})=>action==='status'?{ok:true,plugin:{installed:false,enabled:false}}:{ok:false},
        desktopPluginAction:async({action})=>{
          session.pluginCalls.push(action);
          return ['list','refresh'].includes(action)?
            {ok:true,hostApi:'1.2.0',revision:1,refreshError:'',plugins:structuredClone(session.plugins)}:{ok:false};
        },
        importDesktopPlugin:async()=>({ok:true,cancelled:true}),
        desktopCompanionStatus:async()=>({enabled:false,pinnedBots:[]}),
        onDesktopCompanionChanged:cb=>{session.onCompanion=cb;return()=>{session.onCompanion=null;};},
        setDesktopCompanion:async(enabled,opts)=>{
          (session.companionCalls??=[]).push({enabled,opts});
          const result={enabled,pinnedBots:opts?.pinnedBots||session.companionPins||[]};
          session.companionPins=result.pinnedBots;
          session.onCompanion?.(result);
          return result;
        },
        dshHubState:async()=>({ok:true,state:{boundPlugins:[],preference:{autoInstall:false,revision:1}}}),
        dshHubOpen:async()=>({ok:false,message:'External market disabled during review'}),
        dshHubSetPreference:async()=>({ok:false}),
        openScreenEngineAction:async({action})=>action==='status'?{ok:true,status:{
          installed:true,version:'1.0.0',availableVersion:'1.0.0',busy:false,modelReady:true}}:{ok:false},
        openScreenVideoAction:async({action})=>action==='listBots'?{ok:true,bots:fx.state.bots.map(({id,name})=>({id,name}))}:
          action==='listRecordings'?{ok:true,recordings:[]}:action==='listJobs'?{ok:true,jobs:[]}:{ok:false},
        officeRuntimeAction:async({action})=>action==='status'?{ok:true,status:{ok:false,state:'missing',sourceState:'missing'}}:{ok:false},
        magpieStatus:async()=>({ok:true,status:{installed:false,enabled:false,state:'stopped',services:[],models:[]}}),
        jevStatus:async()=>({ok:true,model:'jev-1.13.0',hasKey:false,recent:[],
          bots:fx.state.bots.map(({id,name})=>({id,name})),
          settings:{revision:1,bots:{},enabled:false,features:{memory:false,routing:false,quality:false}}}),
        tencentMeetingAction:async({action})=>action==='status'?{ok:true,ready:false,hasToken:false,cliInstalled:false}:{ok:false},
        nodeVaultList:async()=>({ok:true,nodes:[],items:[],vaults:[]}),
        hardwareStatus:async()=>({ok:true,devices:[],serial:{status:'available',devices:[]}}),
        hardwareInventory:async()=>({ok:true,items:[]}),
        memoryMigrationSources:async()=>{
          session.scanReads=(session.scanReads||0)+1;
          const result={ok:true,
            sources:[
              {id:'codex-source-demo',kind:'agent',label:'Codex',detail:'codex',sessionCount:2,status:'available'},
              {id:'claude-source-demo',kind:'agent',label:'Claude Code',detail:'claude',sessionCount:1,status:'available'}
            ],
            providers:[{id:'studio',name:'工作账号',model:'Studio Mini'}],
            magpie:{available:true,sessionCount:3,agentCount:2,addedSources:1}
          };
          if(session.scanMode==='hold')return new Promise(resolve=>{session.finishScan=()=>resolve(result);});
          if(session.scanMode==='fail')throw Error('Local fixture unavailable');
          if(session.scanMode==='empty')return{ok:true,sources:[]};
          return result;
        },
        memoryMigrationSessions:async({sourceId})=>({ok:true,sessions:sourceId==='codex-source-demo'?
          [{id:'demo-1',title:'整理产品反馈',updatedAt:'2026-12-10T06:30:00.000Z',messageCount:8},
           {id:'demo-2',title:'回顾本周进展',updatedAt:'2026-12-09T02:15:00.000Z',messageCount:5}]:
          [{id:'demo-3',title:'设计同步会纪要',updatedAt:'2026-12-08T09:00:00.000Z',messageCount:6}]}),
        memoryMigrationPreview:async()=>({ok:true,session:{title:'整理产品反馈'},total:2,
          messages:[{role:'user',text:'把周会里的反馈分组。'},{role:'assistant',text:'已按登录、界面和消息提醒整理。'}]}),
        memoryMigrationApply:async()=>{throw Error('No migration is allowed during a visual review');},
        grokbotSyncStatus:async()=>({ok:true,enabled:true,intervalMinutes:30,sourceLabel:'默认配置',changes:[]}),
        grokbotSyncCheck:async()=>({ok:true,enabled:true,intervalMinutes:30,sourceLabel:'默认配置',
          changes:[{name:'晨光',kind:'changed',oldValue:'研究',newValue:'研究与整理'},{name:'项目助理',kind:'new'}]}),
        desktopBridgesStatus:async()=>({ok:true,items:[
          {provider:'codexhost',displayName:'Codex Desktop',installed:true,configured:true,connected:true,overallState:'ready'},
          {provider:'antigravity',displayName:'Antigravity Desktop',installed:true,configured:false,connected:false,overallState:'needs_config'}
        ]}),
        aguiConnectionsStatus:async()=>({ok:true,connections:[{id:'ui_demo',name:'团队小助手',endpoint:'https://assistant.example.invalid',enabled:true,revision:1}]}),
        onMcpUiPreferencesChanged:callback=>{session.skinUpdate=callback;return()=>{session.skinUpdate=null;};},
        getMcpUiPreferences:async()=>{
          const skin=session.skin || 'studio';
          if(session.holdSkinRead) await new Promise(resolve=>session.finishSkinRead=resolve);
          return {ok:true,mcpUiSkin:skin};
        },
        setMcpUiPreferences:async({mcpUiSkin})=>{
          session.skinCalls.push(mcpUiSkin);
          if(session.holdSkin) await new Promise(resolve=>session.finishSkin=resolve);
          if(session.failSkin)throw Error('Unable to save this theme');
          return {ok:true,mcpUiSkin:session.skin=mcpUiSkin};
        },
        botDispatchDirectory:async req=>({
          running:true,bots:fx.state.bots.filter(bot=>req.all||bot.id===req.botId)
            .map(({id,name})=>({id,name,textAvailable:true,workspaceAvailable:false})),
        }),
        botServiceStatus:async()=>({
          ok:true,running:false,port:4818,bots:fx.state.bots.map(({id,name})=>({id,name,available:true})),
          publications:[],grants:[],metrics:{requests:0,failures:0,inFlight:0}
        }),
        getSystemPermissions:async()=>{
          if(session.failRead) throw Error('permission-read-failed');
          if(session.holdRead) await new Promise(r=>session.finishRead=r);
          return structuredClone(session.snapshot);
        },
        onSystemPermissionsChanged:cb=>session.permListeners.push(cb),
        openSystemPermissionGuide:async req=>{session.permCalls.push({action:'guide',...req});return {ok:true,started:true};},
        repairSystemPermissions:async req=>{session.permCalls.push({action:'repair',...req});return {ok:true};},
        onBotPermissionPolicyChanged:cb=>session.policyListeners.push(cb),
        botPermissionPolicyAction:async req=>{
          session.policyCalls.push(req);
          if(session.failPolicy) return {ok:false};
          const {policy}=session;
          if(req.action==='set-default'){
            policy.defaultMode=req.mode;
            if(typeof req.autoEnableTools==='boolean') policy.autoEnableTools=req.autoEnableTools;
          } else if(req.action==='apply-to-all'){
            policy.defaultMode=req.mode;policy.autoEnableTools=req.enableTools;
            policy.botModes={};policy.overriddenCount=0;
            return {...policy,toolsEnabledCount:req.enableTools?1:0,appliedBotsCount:2};
          } else if(req.action!=='get') throw Error('Unplanned permission write');
          return structuredClone(policy);
        },
        smartRouteAction:async req=>{
          if(req.action!=='set-policy') return {ok:true,routes:[]};
          session.routeCalls.push(req);
          if(session.failRoute) throw Error('route not saved');
          const target=fx.state.bots.find(b=>b.id===req.botId);
          target.routingPolicy={...target.routingPolicy,fallbackEnabled:req.fallbackEnabled};
          return {ok:true,state:structuredClone(fx.state)};
        },
        multiCodexHomeAction:async req=>{
          session.accountCalls.push(req.action);
          if(req.action==='directPlanAccounts')return {ok:true,directPlan:{ok:true,available:true,accounts:session.accounts,login:{status:'idle'}}};
          if(req.action==='directPlanModels')return {ok:true,accountId:id,models:[{id:'studio-mini',name:'Studio Mini'}]};
          if(req.action==='scan')return {ok:true,candidates:[{id:'demo',label:'开发账号',path:'/Users/demo/.codex-dev'}]};
          if(req.action==='status')return {ok:true,status:{
            available:true,homes:[{id:'account_a',label:'工作账号',alias:'work',path:'/Users/demo/.codex',available:true,hasAuth:true,hasConfig:true,authKind:'native-codex'}],
            bots:fx.state.bots.map(({id,name},i)=>({id,name,binding:{codexHomeId:i===0?'account_a':null,revision:2}})),
            runtime:{available:true},servers:[],bindings:[]}};
          throw Error('No sign-in or provider writes allowed');
        }
      });
    }});
  },{plan,connected,plugins:pluginCatalog()});
  await seed(page,{root,language,errors});
  await page.locator('#btn-settings').click();
  await page.locator('#set-mask:not(.hidden)').waitFor();
}
async function settle(page){
  await page.evaluate(()=>document.fonts.ready);
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
}
async function capture(page,name){
  await settle(page);
  const record=await page.evaluate(()=>{
    const main=document.querySelector('#set-mask .settings-main');
    const scroll=document.querySelector('#set-mask .settings-panels');
    const active=document.activeElement;
    const pages=document.querySelectorAll('#set-mask .settings-panel:not([hidden])');
    const rects={}; 
    for (const el of document.querySelectorAll('.settings-page-head,.settings-sidebar,.settings-panel:not([hidden]),#set-page-rail-menu:not([hidden])')){
      const r=el.getBoundingClientRect();
      rects[el.id||el.className]=[r.x,r.y,r.width,r.height].map(Math.round);
    }
    const outliers=[];
    for(const el of document.querySelectorAll('#set-mask :is(button, input, select, label, h2, h3, h4, [role="switch"], summary, .setting-row)')){
      const r=el.getBoundingClientRect();
      if(r.width && r.height && !el.closest('.settings-tabs') && (r.right>innerWidth+1 || r.x < -1)) outliers.push(el.id||el.className||el.nodeName);
    }
    return {width:innerWidth,height:innerHeight,rects,active:active.id||active.tagName,panels:pages.length,
     overflow:Math.max(main.scrollWidth-main.clientWidth,scroll.scrollWidth-scroll.clientWidth),
     scrollHeight:scroll.scrollHeight,top:scroll.scrollTop,outliers:outliers.slice(0,16)};
  });
  report.push({name,...record});
  await page.screenshot({path:path.join(out,name+'.png'),animations:'disabled',caret:'hide'});
  console.log(name,record.overflow,record.scrollHeight,record.outliers.join(','));
  return record;
}
async function tour(page,tag) {
  const click=id=>page.locator('#'+id).click();
  const press=(id,key)=>page.locator('#'+id).press(key);
  await capture(page,tag+'-general');
  await click('set-display-detail-label');
  assert.equal(await page.locator('#set-display-detail').getAttribute('aria-checked'),'true');
  await capture(page,tag+'-details');
  await press('set-display-detail','Space');
  assert.equal(await page.locator('#set-display-detail').getAttribute('aria-checked'),'false');
  await press('set-page-more','Enter');
  await page.locator('#set-page-rail-menu').waitFor();
  assert.equal(await page.evaluate(()=>document.activeElement.id),'set-pin-to-rail');
  await capture(page,tag+'-menu-keyboard');
  await page.keyboard.press('ArrowDown');
  assert.equal(await page.evaluate(()=>document.activeElement.id),'set-manage-rail');
  await page.keyboard.press('Escape');
  assert.equal(await page.evaluate(()=>document.activeElement.id),'set-page-more');
  assert(await page.locator('#set-page-rail-menu').isHidden());
  assert(await page.locator('#set-mask').isVisible());
  await click('set-page-more');
  await click('set-page-title');
  assert(await page.locator('#set-page-rail-menu').isHidden());
  const pin=page.locator('#set-pin-to-rail');
  const previous=await pin.getAttribute('aria-pressed');
  await click('set-page-more');await pin.click();
  assert.notEqual(await pin.getAttribute('aria-pressed'),previous);
  await click('set-page-more');await pin.click();
  assert.equal(await pin.getAttribute('aria-pressed'),previous);
  for(const key of routes) {
    if(key!=='general') {
      await click('set-tab-'+key);
      await page.waitForFunction(tab=>document.getElementById('set-tab-'+tab).getAttribute('aria-selected')==='true',key);
      await capture(page,tag+'-'+key);
    }
    if(tag==='desktop'){
      const max=await page.evaluate(()=>{const el=document.querySelector('.settings-panels');return el.scrollHeight-el.clientHeight;});
      for(let y=610; y<max+610 && max>0; y+=610){
        await page.evaluate(y=>{document.querySelector('.settings-panels').scrollTop=y;},y);
        await capture(page,tag+'-'+key+'-'+y);
      }
      await page.evaluate(()=>{document.querySelector('.settings-panels').scrollTop=0;});
    }
  }
  await page.locator('#set-search').fill('ChatGPT');
  await page.locator('#set-search-results').waitFor();
  await capture(page,tag+'-search');
  await page.keyboard.press('Escape');
  assert(await page.locator('#set-mask').isVisible());
  assert(await page.locator('#set-search-results').isHidden());
  await click('set-tab-general');
}
module.exports={prepare,settle,capture,report,errors,unavailable};
if(require.main===module)(async()=>{
const browser=await chromium.launch({headless:true,executablePath:process.env.OPENBOT_TEST_CHROMIUM || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',args:['--disable-background-networking']});
try{
  const modes=[
   ['desktop',1357,746,'light','zh-CN',false,true],
   ['tablet',980,740,'light','zh-CN',true,true],
   ['narrow',390,844,'dark','zh-CN',true,true],
   ['en',560,790,'dark','en',false,false],
  ];
  for(const [tag,width,height,colorScheme,language,plan,connected] of modes){
    if(process.env.SETTINGS_VIEW && !process.env.SETTINGS_VIEW.split(',').includes(tag)) continue;
    const page=await browser.newPage({viewport:{width,height},locale:language,colorScheme,hasTouch:width<600,reducedMotion:'reduce',serviceWorkers:'block'});
    page.setDefaultTimeout(5400);
    await prepare(page,{language,plan,connected});
    try{await tour(page,tag);}catch(e){await capture(page,tag+'-failure');throw e;}
    await page.close();
  }
  assert.deepEqual(errors,[]);
  console.log('PASS settings journey',report.length,'captures');
} finally{
 fs.writeFileSync(path.join(out,'report.json'),JSON.stringify({report,errors,blockedResources:unavailable},null,2));
 await browser.close();
}
})().catch(e=>{console.error(e);process.exitCode=1;});
