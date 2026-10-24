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
