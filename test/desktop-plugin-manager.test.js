'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {fixture}=require('./desktop-plugin-fixture');
const {createDesktopPluginManager}=require('../src/desktop-plugin-manager');
const {desktopPluginAction}=require('../src/desktop-plugin-ui');
const {unavailableDesktopPluginHost}=require('../src/desktop-plugin-host');
async function setup(t,{fetchOverride,assertUnreferenced}={}){
  const f=await fixture(t),a=f.archive('1.0.0'),b=f.archive('1.1.0');let catalog=f.sign([a.release,b.release]),corrupt=false;
  const trust={keys:f.keys,catalogs:[{publisher:'test-publisher',channel:'stable',url:'https://example.org/catalog.json'}]};
  const fetch=fetchOverride|| (async url=>{
    if(url.endsWith('catalog.json'))return new Response(JSON.stringify(catalog));
    const found=[a,b].find(x=>x.release.artifact.url===url);if(!found)return new Response('missing',{status:404});
    return new Response(corrupt?Buffer.from('bad'):fs.readFileSync(found.file));
  });
  const manager=await createDesktopPluginManager({home:f.home,trust,fetch,assertUnreferenced});f.cleanup.push(()=>manager.close());
  return {f,a,b,manager,trust,setCatalog:value=>{catalog=value;},corrupt:()=>{corrupt=true;},ui:request=>desktopPluginAction(manager,request,()=>{})};
}
test('UI stages signed bytes, then consumes one exact approval to install/enable/update/rollback',async t=>{
  const s=await setup(t),m=s.manager;
  const staged=await s.ui({action:'prepare',input:{pluginId:'example',operation:'install',version:'1.0.0'}});
  assert.equal(m.status('example').installed,false);assert.equal(m.service.contributions().length,0);
  await assert.rejects(s.ui({action:'commit',input:{token:'invented'}}),/expired/);
  await s.ui({action:'commit',input:{token:staged.proposal.token}});assert.equal(m.status('example').version,'1.0.0');assert.equal(m.status('example').enabled,false);
  await assert.rejects(m.commit(staged.proposal.token),/expired/);
  await m.commit((await m.prepare('example','enable')).token);
  const context={scope:{botId:'one'},capabilities:['example.read']};assert.equal(await m.service.invoke('example','example.read',{},context),'1.0.0');
  await m.commit((await m.prepare('example','update')).token);assert.equal(await m.service.invoke('example','example.read',{},context),'1.1.0');
  assert.equal(m.status('example').previousVersion,'1.0.0');
  await m.commit((await m.prepare('example','rollback')).token);assert.equal(await m.service.invoke('example','example.read',{},context),'1.0.0');
  await m.commit((await m.prepare('example','disable')).token);assert.equal(m.status('example').enabled,false);
  await m.commit((await m.prepare('example','uninstall')).token);assert.equal(m.status('example').installed,false);
});
test('failed archive download leaves the old executable and its data usable',async t=>{
  const s=await setup(t),m=s.manager;
  await m.commit((await m.prepare('example','install',{version:'1.0.0',enabled:true})).token);
  const data=path.join(s.f.root,'user-note');fs.writeFileSync(data,'keep');s.corrupt();
  await assert.rejects(m.prepare('example','update'),/incomplete|digest/);
  assert.equal(m.status('example').version,'1.0.0');assert.equal(m.status('example').enabled,true);
  assert.equal(await m.service.invoke('example','example.read',{}, {scope:{botId:'one'},capabilities:['example.read']}),'1.0.0');assert.equal(fs.readFileSync(data,'utf8'),'keep');
});
test('changed lifecycle state invalidates a previously prepared approval',async t=>{
  const s=await setup(t),m=s.manager;await m.commit((await m.prepare('example','install',{version:'1.0.0'})).token);
  const old=await m.prepare('example','enable');await m.commit((await m.prepare('example','disable')).token);
  await assert.rejects(m.commit(old.token),/approved/);assert.equal(m.status('example').enabled,false);
});
test('uninstall checks for references acquired after its manager proposal',async t=>{
  let referenced=false;
  const s=await setup(t,{assertUnreferenced:()=>{if(referenced)throw Object.assign(new Error('still referenced'),{code:'DESKTOP_PLUGIN_REFERENCED'});}}),m=s.manager;
  await m.commit((await m.prepare('example','install',{enabled:true})).token);
  const prior=m.service.binding('example').epoch, remove=await m.prepare('example','uninstall');
  referenced=true;
  await assert.rejects(m.commit(remove.token),{code:'DESKTOP_PLUGIN_REFERENCED'});
  assert.equal(m.service.binding('example').epoch,prior);
  referenced=false;
  await m.commit((await m.prepare('example','uninstall')).token);
  assert.equal(m.status('example').installed,false);
});
test('renderer request cannot import a chosen path or supply private activation fields',async t=>{
  const s=await setup(t);
  await assert.rejects(s.ui({action:'prepare',input:{pluginId:'example',operation:'install',sourcePath:'/etc/passwd'}}));
  await assert.rejects(s.ui({action:'commit',input:{token:'x',enabled:true}}));
  await assert.rejects(s.ui({action:'execute',input:{}}));
});
test('optional store error view retains an explicit failure without claiming plugins installed',()=>{
  const h=unavailableDesktopPluginHost(new Error('state damaged'));
  assert.deepEqual(h.manager.list().plugins.map(p=>p.id).sort(),['botbar','desktop-capture','mac-computer','nas','superterminal']);assert.equal(h.capturePlugin.status().enabled,false);assert.equal(h.nas.status().enabled,false);assert.match(h.terminal.status().error,/state damaged/);
  assert.throws(()=>h.capturePlugin.backend(),/原配置已保留/);
});
test('workflow diagnosis distinguishes disabled plugins from a degraded host, without reading an absent service',async()=>{
  const routes = new Map();
  const webContents = {mainFrame:{}};
  const ctx = {win:{webContents,isDestroyed:()=>false},assertExecutionOpen(){}};
  const ipcMain={handle:(id,fn)=>routes.set(id,fn),removeHandler:id=>routes.delete(id)};
  require('../src/main-domains/plugin-hosts').registerPluginHostsIpc({ctx,ipcMain});
  const call = action => routes.get('n8n-workflows:action')({sender:webContents,senderFrame:webContents.mainFrame},{action});
  for(const host of [undefined,unavailableDesktopPluginHost(new Error('internal startup detail'))]){
    ctx.desktopPluginHost=host;
    for(const action of ['health','skill-references','status']){
      const result=await call(action);
      assert.equal(result.ok,false);
      assert.equal(result.code,'DESKTOP_PLUGIN_UNAVAILABLE');
      assert.match(result.message,/原有配置已保留/);
      assert.doesNotMatch(result.message,/binding|undefined|internal startup/);
      assert.equal(ctx.n8nWorkflowsHost,undefined);
    }
  }
  ctx.desktopPluginHost={manager:{service:{binding(){throw Object.assign(new Error('disabled'),{code:'DESKTOP_PLUGIN_DISABLED'});}}}};
  assert.deepEqual(await call('health'),{ok:true,availability:'plugin-disabled',instances:[]});
  assert.deepEqual(await call('skill-references'),{ok:true,availability:'plugin-disabled',instances:[]});
  assert.equal((await call('status')).code,'DESKTOP_PLUGIN_DISABLED');
  assert.equal(ctx.n8nWorkflowsHost,undefined);
});

test('staged approval discard never activates or executes the package',async t=>{
  const s=await setup(t),p=await s.manager.prepare('example','install');s.manager.discard(p.token);
  await assert.rejects(s.manager.commit(p.token),/expired/);assert.equal(s.manager.status('example').installed,false);
});
test('closing cancels an active catalog request and releases the store',async t=>{
  let started;const ready=new Promise(resolve=>{started=resolve;});
  const s=await setup(t,{fetchOverride:async(_url,{signal})=>new Promise((_resolve,reject)=>{
    started();signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
  })});
  const result=s.manager.refresh().then(()=>({ok:true}),error=>({error}));await ready;
  await s.manager.close();assert.ok((await result).error);assert.equal(s.manager.busy(),false);
});
test('cancel download also cancels initial catalog discovery before staging any bytes',async t=>{
  let started;const ready=new Promise(resolve=>{started=resolve;});
  const s=await setup(t,{fetchOverride:async(_url,{signal})=>new Promise((_resolve,reject)=>{
    started();signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
  })});
  const result=s.manager.prepare('example','install').then(()=>({ok:true}),error=>({error}));await ready;
  assert.equal(s.manager.status('example').state,'downloading');s.manager.cancelDownload('example');
  assert.ok((await result).error);assert.equal(s.manager.status('example').installed,false);assert.equal(s.manager.busy(),false);
});
