'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {fixture,emptyInput}=require('./desktop-plugin-fixture');
const {openDesktopPluginStore}=require('../src/desktop-plugin-store');
const {createDesktopPluginService}=require('../src/desktop-plugin-service');
const {createDesktopPluginContributions,createDesktopPluginDependency}=require('../src/desktop-plugin-contributions');
const {desktopPluginContributionAction}=require('../src/desktop-plugin-ui');
async function setup(t){
  const f=await fixture(t),contributions=Object.fromEntries(['tools','actions','settings','panels'].map(kind=>[kind,[{id:'example.'+kind,title:kind,method:'read',input:emptyInput,capabilities:['example.read']}]]));
  const a=f.archive('1.0.0',{manifest:{contributions}}),b=f.archive('1.1.0',{manifest:{contributions}});
  const store=await openDesktopPluginStore({home:f.home,keys:f.keys});store.acceptCatalog(f.sign([a.release,b.release]));
  const service=createDesktopPluginService({store,authorize:async()=>true});f.cleanup.push(()=>service.close());
  const admitted=await service.admit({publisher:'test-publisher',channel:'stable',id:'example',version:'1.0.0',sourcePath:a.file});
  await service.activate(service.proposal('example',admitted.target),{enabled:true});
  const api=createDesktopPluginContributions({getService:()=>service});f.cleanup.push(()=>api.close());
  const scope={botId:'owned',cwd:f.root};
  return {f,a,b,store,service,api,scope,request:{pluginId:'example',contributionId:'example.tools',input:{}}};
}
test('all four contribution surfaces invoke real workers after exact version approval',async t=>{
  const s=await setup(t),seen=[];assert.deepEqual(s.api.list().map(x=>x.kind),['actions','panels','settings','tools']);
  for(const item of s.api.list())assert.equal(await s.api.invoke({...s.request,contributionId:item.id},{scope:s.scope,approve:p=>{seen.push(p);return true;}}),'1.0.0');
  assert.equal(seen.length,4);assert.ok(seen.every(p=>p.version==='1.0.0'&&/^[a-f0-9]{64}$/.test(p.releaseDigest)));
});
test('changed version during confirmation refuses the old contribution without invocation',async t=>{
  const s=await setup(t);const b=await s.service.admit({publisher:'test-publisher',channel:'stable',id:'example',version:'1.1.0',sourcePath:s.b.file});
  await assert.rejects(s.api.invoke(s.request,{scope:s.scope,approve:async()=>{await s.service.activate(s.service.proposal('example',b.target),{enabled:true});return true;}}),/version or BOT scope changed/);
  assert.equal(await s.api.invoke(s.request,{scope:s.scope,approve:()=>true}),'1.1.0');
});
test('revoked BOT and denied permission leave no worker request pending',async t=>{
  const s=await setup(t);let valid=true;
  await assert.rejects(s.api.invoke(s.request,{scope:s.scope,guard:()=>{if(!valid)throw new Error('revoked');},approve:()=>{valid=false;return true;}}),/revoked/);
  await assert.rejects(s.api.invoke(s.request,{scope:s.scope,approve:()=>false}),/未获批准/);
  assert.equal(s.service.list().plugins[0].runtime.pending,0);
});
test('closing cancels pending contribution confirmation',async t=>{
  const s=await setup(t);let started;const ready=new Promise(r=>{started=r;});
  const result=s.api.invoke(s.request,{scope:s.scope,approve:({signal})=>new Promise((_resolve,reject)=>{started();signal.addEventListener('abort',()=>reject(signal.reason),{once:true});})}).catch(e=>e);
  await ready;s.api.close();assert.equal((await result).name,'AbortError');
});
test('BOT dependency binds scope and the renderer rejects caller-supplied cwd',async t=>{
  const s=await setup(t),seen=[];const invoke=createDesktopPluginDependency({host:()=>s.api,scope:()=>s.scope,guard:()=>{},approve:p=>{seen.push(p);return true;}});
  assert.equal((await invoke({operation:'list'})).contributions.length,4);
  assert.equal(await invoke({operation:'invoke',pluginId:'example',contributionId:'example.tools',json:'{}'}),'1.0.0');assert.equal(seen.length,1);
  await assert.rejects(invoke({operation:'invoke',pluginId:'example',contributionId:'example.tools',json:'{}',botId:'other'}));
  const options={contributions:s.api,resolveScope:()=>s.scope,listBots:()=>[{id:'owned',name:'Owned'}],approve:()=>true,assertOpen:()=>{}};
  const result=await desktopPluginContributionAction({action:'invoke',input:{pluginId:'example',contributionId:'example.panels',botId:'owned',input:{}}},options);assert.equal(result.result,'1.0.0');
  await assert.rejects(desktopPluginContributionAction({action:'invoke',input:{pluginId:'example',contributionId:'example.panels',botId:'owned',cwd:'/other',input:{}}},options));
});

test('app-only visibility hides helpers from model while allowing app calls, 4-concurrency cap, abort-view, and 1 MiB read-detail',async t=>{
  const f=await fixture(t);
  let releasePending;
  const pendingPromise=new Promise(r=>{releasePending=r;});
  const code=`
    let hold;
    exports.createPlugin=async()=>({
      invoke:async(method,input)=>{
        if(method==='big')return {rows:Array.from({length:20},(_,i)=>({i,text:'x'.repeat(200)}))};
        if(method==='slow')return new Promise(()=>{});
        return {method,input};
      },
      close:async()=>{}
    });
  `;
  const manifest={contributions:{
    tools:[
      {id:'example.model',title:'Model',method:'ok',input:emptyInput,capabilities:['example.read'],visibility:['model','app']},
      {id:'example.helper',title:'App Helper',method:'ok',input:emptyInput,capabilities:['example.read'],visibility:['app']},
      {id:'example.big',title:'Big Output',method:'big',input:emptyInput,capabilities:['example.read'],visibility:['app']},
      {id:'example.slow',title:'Slow Call',method:'slow',input:emptyInput,capabilities:['example.read'],visibility:['app']}
    ],
    actions:[],settings:[],panels:[]
  }};
  const a=f.archive('1.0.0',{manifest,code});
  const store=await openDesktopPluginStore({home:f.home,keys:f.keys});
  store.acceptCatalog(f.sign([a.release]));
  const service=createDesktopPluginService({store,authorize:async()=>true});
  f.cleanup.push(()=>service.close());
  const admitted=await service.admit({publisher:'test-publisher',channel:'stable',id:'example',version:'1.0.0',sourcePath:a.file});
  await service.activate(service.proposal('example',admitted.target),{enabled:true});
  const api=createDesktopPluginContributions({getService:()=>service,maxPersistedBytes:512,maxConcurrentPerView:4});
  f.cleanup.push(()=>api.close());
  const scope={botId:'owned',cwd:f.root};

  const modelDep=createDesktopPluginDependency({host:()=>api,scope:()=>scope,guard:()=>{},approve:()=>true});
  const modelList=await modelDep({operation:'list'});
  assert.deepEqual(modelList.contributions.map(c=>c.id),['example.model']);
  await assert.rejects(modelDep({operation:'invoke',pluginId:'example',contributionId:'example.helper',json:'{}'}),{code:'DESKTOP_PLUGIN_APP_ONLY'});

  const uiOptions={contributions:api,resolveScope:id=>({botId:id,cwd:f.root}),listBots:()=>[{id:'owned',name:'Owned'}],approve:()=>true,assertOpen:()=>{}};
  const appList=await desktopPluginContributionAction({action:'list',input:{pluginId:'example'}},uiOptions);
  assert.equal(appList.contributions.length,4);
  const helperRes=await desktopPluginContributionAction({action:'invoke',input:{pluginId:'example',contributionId:'example.helper',botId:'owned',input:{},viewId:'plugin-panel:example'}},uiOptions);
  assert.equal(helperRes.result.method,'ok');

  const bigRes=await desktopPluginContributionAction({action:'invoke',input:{pluginId:'example',contributionId:'example.big',botId:'owned',input:{},viewId:'plugin-panel:example'}},uiOptions);
  assert.equal(bigRes.result.resultOmitted,true);
  assert.ok(bigRes.result.detailHandle);
  const page=await desktopPluginContributionAction({action:'read-detail',input:{detailHandle:bigRes.result.detailHandle,botId:'owned',pluginId:'example',offset:0,limit:1024}},uiOptions);
  assert.ok(page.detail.chunk.length>0);
  await assert.rejects(desktopPluginContributionAction({action:'read-detail',input:{detailHandle:bigRes.result.detailHandle,botId:'other-bot',pluginId:'example'}},uiOptions),{code:'DETAIL_SCOPE_DENIED'});

  // 4 concurrent calls on the same viewId are allowed; 5th fails; abort-view aborts all 4
  const gates=[];
  const slowCalls=Array.from({length:4},()=>desktopPluginContributionAction({
    action:'invoke',
    input:{pluginId:'example',contributionId:'example.slow',botId:'owned',input:{},viewId:'plugin-panel:slow'}
  },{...uiOptions,approve:({signal})=>new Promise((_res,rej)=>{gates.push({signal});signal.addEventListener('abort',()=>rej(signal.reason),{once:true});})}).catch(e=>e));
  await new Promise(r=>setTimeout(r,20));
  assert.equal(gates.length,4);
  await assert.rejects(desktopPluginContributionAction({
    action:'invoke',
    input:{pluginId:'example',contributionId:'example.slow',botId:'owned',input:{},viewId:'plugin-panel:slow'}
  },uiOptions),{code:'VIEW_CONCURRENCY_LIMIT'});
  const aborted=await desktopPluginContributionAction({action:'abort-view',input:{viewId:'plugin-panel:slow'}},uiOptions);
  assert.equal(aborted.aborted,4);
  const settled=await Promise.all(slowCalls);
  assert.ok(settled.every(err=>err?.code==='VIEW_CLOSED_ABORTED'));
  releasePending?.();
});

test('shared detailStore, shared viewLimiter, asMcpAppHandlers, and mcpAppHost UI bridge stay non-double-counted and scope-isolated',async t=>{
  const {createAppDetailStore}=require('../src/result-payload-guard');
  const {createViewCallLimiter}=require('../src/view-call-limiter');
  const {createMcpAppHost}=require('../src/mcp-app-host');
  const f=await fixture(t);
  const code=`
    exports.createPlugin=async()=>({
      invoke:async(method,input)=>{
        if(method==='big')return {rows:Array.from({length:20},(_,i)=>({i,text:'y'.repeat(120)}))};
        if(method==='slow')return new Promise(()=>{});
        return {method,input};
      },
      close:async()=>{}
    });
  `;
  const manifest={contributions:{
    tools:[
      {id:'example.model',title:'Model',method:'ok',input:emptyInput,capabilities:['example.read'],visibility:['model','app']},
      {id:'example.helper',title:'App Helper',method:'ok',input:emptyInput,capabilities:['example.read'],visibility:['app']},
      {id:'example.big',title:'Big Output',method:'big',input:emptyInput,capabilities:['example.read'],visibility:['app']},
      {id:'example.slow',title:'Slow Call',method:'slow',input:emptyInput,capabilities:['example.read'],visibility:['app']}
    ],
    actions:[],settings:[],panels:[]
  }};
  const a=f.archive('1.0.0',{manifest,code});
  const store=await openDesktopPluginStore({home:f.home,keys:f.keys});
  store.acceptCatalog(f.sign([a.release]));
  const service=createDesktopPluginService({store,authorize:async()=>true});
  f.cleanup.push(()=>service.close());
  const admitted=await service.admit({publisher:'test-publisher',channel:'stable',id:'example',version:'1.0.0',sourcePath:a.file});
  await service.activate(service.proposal('example',admitted.target),{enabled:true});

  const detailStore=createAppDetailStore();
  const viewLimiter=createViewCallLimiter({maxConcurrentPerView:4});
  const mcpAppHost=createMcpAppHost({detailStore,viewLimiter,maxPersistedBytes:512});
  f.cleanup.push(()=>mcpAppHost.close());
  const api=createDesktopPluginContributions({getService:()=>service,maxPersistedBytes:512,detailStore,viewLimiter});
  f.cleanup.push(()=>api.close());

  const scope={botId:'owned',cwd:f.root};
  let allowCalls=true;
  mcpAppHost.registerApp(api.asMcpAppHandlers('example',{
    resolveScope:botId=>({botId,cwd:f.root}),
    approve:({signal})=>allowCalls?true:new Promise((_res,rej)=>signal.addEventListener('abort',()=>rej(signal.reason),{once:true})),
  }));

  assert.deepEqual(mcpAppHost.listTools({caller:'model'}).map(x=>x.name),['example.model']);
  const uiBridge={mcpAppHost,resolveScope:id=>({botId:id,cwd:f.root}),listBots:()=>[{id:'owned',name:'Owned'}],approve:()=>true,assertOpen:()=>{}};
  const opened=await desktopPluginContributionAction({action:'open-view',input:{appId:'example',botId:'owned',viewId:'mcp:example:1'}},uiBridge);
  assert.match(opened.uri,/^ui:\/\/example\/[A-Za-z0-9_-]+\/index\.html$/);
  await desktopPluginContributionAction({action:'open-view',input:{appId:'example',botId:'other',viewId:'mcp:example:2'}},uiBridge);

  const bigRes=await desktopPluginContributionAction({action:'invoke',input:{pluginId:'example',contributionId:'example.big',botId:'owned',input:{},viewId:'mcp:example:1'}},uiBridge);
  assert.equal(bigRes.result.resultOmitted,true);
  assert.ok(bigRes.result.detailHandle);
  const page=await desktopPluginContributionAction({action:'read-detail',input:{detailHandle:bigRes.result.detailHandle,botId:'owned',viewId:'mcp:example:1',offset:0,limit:1024}},uiBridge);
  assert.ok(page.detail.chunk.length>0);
  await assert.rejects(desktopPluginContributionAction({action:'read-detail',input:{detailHandle:bigRes.result.detailHandle,botId:'other',viewId:'mcp:example:2'}},uiBridge),{code:'DETAIL_SCOPE_DENIED'});

  // Shared viewLimiter must allow full 4 concurrent calls (no double counting between host & contributions)
  allowCalls=false;
  const slowCalls=Array.from({length:4},()=>desktopPluginContributionAction({
    action:'invoke',
    input:{pluginId:'example',contributionId:'example.slow',botId:'owned',input:{},viewId:'mcp:example:1'}
  },uiBridge).catch(e=>e));
  await new Promise(r=>setTimeout(r,20));
  assert.equal(mcpAppHost.activeCallCount('mcp:example:1'),4);
  await assert.rejects(desktopPluginContributionAction({
    action:'invoke',
    input:{pluginId:'example',contributionId:'example.slow',botId:'owned',input:{},viewId:'mcp:example:1'}
  },uiBridge),{code:'VIEW_CONCURRENCY_LIMIT'});
  const aborted=await desktopPluginContributionAction({action:'abort-view',input:{viewId:'mcp:example:1'}},uiBridge);
  assert.equal(aborted.aborted,4);
  const settled=await Promise.all(slowCalls);
  assert.ok(settled.every(err=>err?.code==='VIEW_CLOSED_ABORTED'));

  // Closing contributions must NOT clear externally owned detailStore or close external viewLimiter
  const otherEntry=detailStore.put({keep:'alive'},{scope:{appId:'other',botId:'owned',viewId:'v'}});
  api.close();
  assert.equal(detailStore.has(otherEntry.handle),true);
  const lease=viewLimiter.acquire('post-close-check');
  lease.release();
});
