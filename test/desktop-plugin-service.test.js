'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {fixture,emptyInput}=require('./desktop-plugin-fixture');
const {openDesktopPluginStore}=require('../src/desktop-plugin-store');
const {createDesktopPluginService}=require('../src/desktop-plugin-service');
const context={scope:{bot:'owned',task:'task'},capabilities:['example.read']};
async function setup(t,options={}){
  const f=await fixture(t),store=await openDesktopPluginStore({home:f.home,keys:f.keys});f.cleanup.push(()=>store.close());
  const service=createDesktopPluginService({store,authorize:async(request,proof)=>proof==='explicit-user-approval',processOptions:{startupMs:1000,shutdownMs:150},...options});f.cleanup.push(()=>service.close());
  let sequence=0;
  async function add(version,code){const a=f.archive(version,{code});await service.acceptCatalog(f.sign([a.release],{sequence:++sequence}));return service.admit({publisher:'test-publisher',id:'example',version,sourcePath:a.file});}
  async function activate(target,rollback=false){return service.activate(service.proposal('example',target,{rollback}),{enabled:true,approval:'explicit-user-approval'});}
  return {...f,store,service,add,activate};
}
test('independent versions run and roll back on one unchanged host process',async t=>{
  const f=await setup(t),a=await f.add('1.0.0');await f.activate(a.target);assert.equal(await f.service.invoke('example','example.read',{},context),'1.0.0');
  const b=await f.add('1.1.0');await f.activate(b.target);assert.equal(await f.service.invoke('example','example.read',{},context),'1.1.0');
  await f.activate('previous',true);assert.equal(await f.service.invoke('example','example.read',{},context),'1.0.0');assert.equal(f.service.contributions().length,1);
});
test('failed candidate health restores old version and enabled intent',async t=>{
  const f=await setup(t),a=await f.add('1.0.0');await f.activate(a.target);const b=await f.add('1.1.0','throw new Error("candidate-broken");');
  await assert.rejects(f.activate(b.target));assert.equal(f.service.list().plugins[0].installed,'1.0.0');assert.equal(f.service.list().plugins[0].enabled,true);
  assert.equal(await f.service.invoke('example','example.read',{},context),'1.0.0');assert.equal(f.store.view().plugins.example.pending,null);
});
test('missing or stale approvals never run a candidate',async t=>{
  const f=await setup(t),a=await f.add('1.0.0');const p=f.service.proposal('example',a.target);
  await assert.rejects(f.service.activate(p,{enabled:true}),{code:'DESKTOP_PLUGIN_APPROVAL'});
  await f.add('1.1.0');await assert.rejects(f.service.activate(p,{enabled:true,approval:'explicit-user-approval'}),{code:'DESKTOP_PLUGIN_APPROVAL'});
  assert.equal(f.service.contributions().length,0);assert.equal(f.store.view().plugins.example.active,null);
});
test('a live resource blocks update until explicit disable closes it',async t=>{
  let stopped=0;
  const f=await setup(t,{broker:{'example.read':{capability:'example.read',input:emptyInput,output:{type:'null'},invoke:async(input,ctx)=>{ctx.own(()=>{stopped++;});return null;}}}});
  const a=await f.add('1.0.0','exports.createPlugin=async()=>({invoke:async(m,i,c)=>c.call("example.read",{})});');await f.activate(a.target);
  await f.service.invoke('example','example.read',{},context);const b=await f.add('1.1.0');await assert.rejects(f.activate(b.target),{code:'DESKTOP_PLUGIN_BUSY'});assert.equal(stopped,0);
  const epoch=f.service.binding('example').epoch;
  await assert.rejects(f.service.uninstall('example',{approval:'explicit-user-approval'}),{code:'DESKTOP_PLUGIN_BUSY'});
  assert.equal(stopped,0);assert.equal(f.service.binding('example').epoch,epoch);
  await f.service.setEnabled('example',false,{approval:'explicit-user-approval'});assert.equal(stopped,1);await f.activate(b.target);assert.equal(await f.service.invoke('example','example.read',{},context),'1.1.0');
});
test('three explicit failed starts enter safe mode and boot does not repeat the invocation',async t=>{
  const f=await setup(t),a=await f.add('1.0.0','exports.createPlugin=async()=>({invoke:async()=>process.exit(9)});');await f.activate(a.target);
  for(let i=0;i<3;i++){
    await assert.rejects(f.service.invoke('example','example.read',{},context),{code:'DESKTOP_PLUGIN_EXIT'});
    if(i<2)await f.service.setEnabled('example',true,{approval:'explicit-user-approval'});
  }
  assert.equal(f.service.list().plugins[0].safeMode,true);assert.deepEqual(await f.service.startEnabled(),[]);assert.equal(f.service.contributions().length,0);
});
test('normal close/reopen retains active version; restart only starts health, never a user command',async t=>{
  const f=await setup(t),a=await f.add('1.0.0');await f.activate(a.target);await f.service.close();
  const store=await openDesktopPluginStore({home:f.home,keys:f.keys});f.cleanup.push(()=>store.close());const service=createDesktopPluginService({store,authorize:async()=>true});f.cleanup.push(()=>service.close());
  assert.deepEqual(await service.startEnabled(),[{id:'example',started:true}]);assert.equal(service.list().plugins[0].runtime.pending,0);assert.equal(await service.invoke('example','example.read',{},context),'1.0.0');
});
test('newly accepted revocation immediately fences and stops an active version',async t=>{
  let closed=0;
  const f=await setup(t,{broker:{'example.read':{capability:'example.read',input:emptyInput,output:{type:'null'},invoke:async(i,c)=>{c.own(()=>{closed++;});return null;}}}});
  const a=await f.add('1.0.0','exports.createPlugin=async()=>({invoke:async(m,i,c)=>c.call("example.read",{})});');await f.activate(a.target);await f.service.invoke('example','example.read',{},context);
  const record=f.store.view().releases[a.target];await f.service.acceptCatalog(f.sign([],{sequence:2,revocations:[{id:'example',version:'1.0.0',bundleSha256:record.release.artifact.bundleSha256}]}));
  assert.equal(closed,1);assert.equal(f.service.contributions().length,0);await assert.rejects(f.service.invoke('example','example.read',{},context),{code:'DESKTOP_PLUGIN_DISABLED'});assert.match(f.service.list().plugins[0].error,/revoked/);
});
test('uninstall removes executable registration and requires new approval to use cached versions',async t=>{
  const f=await setup(t),a=await f.add('1.0.0');await f.activate(a.target);
  await assert.rejects(f.service.uninstall('example'),{code:'DESKTOP_PLUGIN_APPROVAL'});
  await f.service.uninstall('example',{approval:'explicit-user-approval'});assert.equal(f.service.list().plugins[0].installed,null);assert.equal(f.service.contributions().length,0);
  await assert.rejects(f.service.invoke('example','example.read',{},context),{code:'DESKTOP_PLUGIN_DISABLED'});assert.equal(f.store.verify(a.target).release.manifest.version,'1.0.0');
  await f.activate(a.target);assert.equal(await f.service.invoke('example','example.read',{},context),'1.0.0');
});
