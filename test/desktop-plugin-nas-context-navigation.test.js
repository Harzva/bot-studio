'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createNasEntryContext}=require('../src/desktop-plugin-nas-context');
const {createNasNavigation}=require('../src/desktop-plugin-nas-navigation');
const {validateValue}=require('../src/desktop-plugin-contract');
const {outputs}=require('../src/desktop-plugin-nas-protocol');
const scoped={code:'DESKTOP_PLUGIN_NAS_SCOPE'},navigation={code:'DESKTOP_PLUGIN_NAS_NAVIGATION'};
function contextFixture(){
  let open=true;
  const state={botMode:'all',activeId:'default',bots:[{id:'default',name:'Default',executionLocation:'remote',settingsRevision:1},{id:'fixed',name:'Fixed',executionLocation:'node',settingsRevision:2},{id:'local',name:'Local',executionLocation:'local'}]};
  const nodes=[{id:'node-a',name:'One',hostId:'host-a',token:'secret-a',url:'https://private-a',path:'/private/a'},{id:'node-b',name:'Two',hostId:'host-b',credentialId:'private-b'},{id:'unverified',name:'Saved',hostId:'',token:'secret-c'}];
  const statuses=[{id:'node-a',hostId:'host-a',connected:true,epoch:1,bots:[{id:'default',token:'hidden'}],screenDrivers:[{id:'linux-desktop'}],token:'private-status'},{id:'node-b',hostId:'host-b',connected:true,epoch:2,bots:[{id:'fixed'}],screenDrivers:[{id:'linux-desktop'}]}];
  const mapping={default:'host-a',fixed:'host-b'};
  const remote={status:()=>({nodes:statuses,password:'hidden'}),resolvedBotHost:id=>mapping[id]};
  const ctx=createNasEntryContext({getState:()=>state,getNodes:()=>nodes,remote,assertOpen:()=>{if(!open)throw new Error('closed');}});
  return {state,nodes,statuses,mapping,ctx,close(){open=false;}};
}
function navigationFixture(options={}){
  const events=[],life=new AbortController();let current=true,open=true;
  const guard=()=>{if(!current)throw Object.assign(new Error('binding changed'),{code:'TEST_SCOPE'});};
  const nav=createNasNavigation({send:(channel,payload)=>events.push({channel,payload}),assertOpen:()=>{if(!open)throw new Error('closed');},timeoutMs:1000,...options});
  return {nav,events,life,start(intent={view:'desktop',nodeId:'node-a',hostId:'host-a',botId:'bot-a'}){const pending=nav.navigate(intent,{signal:life.signal,guard});return {pending,id:events.findLast(event=>event.channel==='nas:navigate')?.payload.requestId};},stale(){current=false;},closeHost(){open=false;}};
}
const reply=(nav,id,action,opened)=>nav.receive({action,requestId:id,...(opened===undefined?{}:{opened})});

test('NAS context allows only actual personal profile modes',async t=>{
  for(const mode of ['all','jarvis',undefined])await t.test(String(mode),()=>{
    const f=contextFixture();f.state.botMode=mode;assert.equal(f.ctx.scope().mode,'private');
  });
  for(const mode of ['space','organization','private','unknown','',null,{},[]])await t.test(JSON.stringify(mode),()=>{
    const f=contextFixture();f.state.botMode=mode;assert.throws(()=>f.ctx.scope(),scoped);assert.throws(()=>f.ctx.overview(),scoped);
  });
});
test('NAS context projects safe data from current host mappings, including saved unverified connections',()=>{
  const f=contextFixture(),value=f.ctx.overview();validateValue(outputs.overview,value);
  assert.deepEqual(value,{selectedBotId:'default',nodes:[{id:'node-a',name:'One',hostId:'host-a',connected:true,bots:[{id:'default',name:'Default',desktopAvailable:true}]},{id:'node-b',name:'Two',hostId:'host-b',connected:true,bots:[{id:'fixed',name:'Fixed',desktopAvailable:true}]},{id:'unverified',name:'Saved',hostId:'',connected:false,bots:[]}]});
  assert.deepEqual(Object.keys(f.ctx.scope()).sort(),['botId','hostId','kind','mode','nodeId','revision']);
  for(const value of [f.ctx.scope(),f.ctx.scope('fixed'),f.ctx.overview()])assert.doesNotMatch(JSON.stringify(value),/secret|private-|https:|\/private|credentialId|token|password/);
  assert.equal(f.ctx.scope('default').hostId,'host-a');assert.equal(f.ctx.scope('fixed').hostId,'host-b');
  f.state.bots[0].hostId='ignored-request-host';assert.equal(f.ctx.scope('default').hostId,'host-a');
  f.mapping.default='host-b';assert.equal(f.ctx.scope('default').nodeId,'node-b');
  assert.deepEqual(f.ctx.resolveScope({botId:'default'}),f.ctx.scope('default'));
});
test('local, absent, ambiguous and unverified BOT targets cannot create a NAS scope',()=>{
  const f=contextFixture();for(const id of ['local','absent',null,42,{}])assert.throws(()=>f.ctx.scope(id),scoped);
  f.mapping.default='';assert.throws(()=>f.ctx.scope('default'),scoped);
  f.mapping.default='missing';assert.throws(()=>f.ctx.scope('default'),scoped);
  f.mapping.default='host-a';f.nodes.push({id:'duplicate',hostId:'host-a'});assert.throws(()=>f.ctx.scope('default'),scoped);
});
test('offline, mismatched host, unadvertised BOT and missing driver suppress desktop availability',async t=>{
  for(const mutate of [f=>f.statuses[0].connected=false,f=>f.statuses[0].hostId='other',f=>f.statuses[0].bots=[],f=>f.statuses[0].screenDrivers=[{id:'other'}]])await t.test(String(mutate),()=>{
    const f=contextFixture();mutate(f);const bot=f.ctx.overview().nodes[0].bots[0];assert.equal(bot.id,'default');assert.equal(bot.desktopAvailable,false);
  });
  const f=contextFixture();f.state.activeId='local';assert.equal(f.ctx.overview().selectedBotId,'');f.close();assert.throws(()=>f.ctx.overview(),/closed/);
});
test('NAS scope revisions fence epoch, advertised BOT, drivers and host rebinding',async t=>{
  const changes=[f=>f.statuses[0].epoch++,f=>f.statuses[0].bots.push({id:'new'}),f=>f.statuses[0].screenDrivers=[],f=>f.mapping.default='host-b',f=>f.state.bots[0].settingsRevision++,f=>f.statuses[0].connected=false,f=>f.nodes[0].hostId='rebound'];
  for(const mutate of changes)await t.test(String(mutate),()=>{
    const f=contextFixture(),before=f.ctx.scope().revision;mutate(f);assert.notEqual(f.ctx.scope().revision,before);
  });
  const f=contextFixture();f.statuses[0].bots.push({id:'z'});f.statuses[0].screenDrivers.push({id:'other'});const before=f.ctx.scope().revision;
  f.statuses[0].bots.reverse();f.statuses[0].screenDrivers.reverse();assert.equal(f.ctx.scope().revision,before);
});
test('switching legitimate personal views preserves pending NAS identity',()=>{
  const f=contextFixture(),before=f.ctx.scope('default');f.state.botMode='jarvis';assert.deepEqual(f.ctx.resolveScope(before),before);
  f.state.activeId='fixed';assert.deepEqual(f.ctx.resolveScope(before),before);
});

test('NAS navigation requires guarded claim then completion and preserves the requested view',async()=>{
  const f=navigationFixture(),{id,pending}=f.start();assert.equal(f.nav.pendingCount,1);
  assert.match(id,/^[a-f0-9-]{36}$/);assert.deepEqual(f.events[0],{channel:'nas:navigate',payload:{view:'desktop',nodeId:'node-a',hostId:'host-a',botId:'bot-a',requestId:id}});
  assert.deepEqual(reply(f.nav,id,'claim'),{ok:true});assert.deepEqual(reply(f.nav,id,'complete',true),{ok:true});
  assert.deepEqual(await pending,{opened:true,view:'desktop'});assert.equal(f.nav.pendingCount,0);assert.throws(()=>reply(f.nav,id,'complete',true),navigation);f.nav.close();
});
test('navigation can report a declined UI action without claiming it opened',async()=>{
  const f=navigationFixture(),{id,pending}=f.start({view:'connection'});reply(f.nav,id,'claim');reply(f.nav,id,'complete',false);assert.deepEqual(await pending,{opened:false,view:'connection'});f.nav.close();
});
test('unclaimed completion and duplicate claims cancel the request, preventing replay',async t=>{
  for(const duplicate of [false,true])await t.test(String(duplicate),async()=>{
    const f=navigationFixture(),{id,pending}=f.start();if(duplicate)reply(f.nav,id,'claim');
    assert.throws(()=>reply(f.nav,id,duplicate?'claim':'complete',duplicate?undefined:true),navigation);await assert.rejects(pending,navigation);assert.equal(f.nav.pendingCount,0);
    assert.throws(()=>reply(f.nav,id,'claim'),navigation);assert.equal(f.events.at(-1).channel,'nas:navigation-cancelled');f.nav.close();
  });
});
test('unknown and malformed replies do not consume another pending request',async()=>{
  const f=navigationFixture(),{id,pending}=f.start();
  const bad=[{action:'claim',requestId:'wrong'},{action:'claim',requestId:id,opened:false},{action:'complete',requestId:id,opened:'yes'},{action:'stop',requestId:id},{action:'claim',requestId:id,url:'https://bad'},{action:'claim',requestId:4}];
  for(const request of bad)assert.throws(()=>f.nav.receive(request));assert.equal(f.nav.pendingCount,1);
  reply(f.nav,id,'claim');reply(f.nav,id,'complete',true);await pending;f.nav.close();
});
test('scope guard and host closure are checked at claim and completion',async t=>{
  for(const phase of ['claim','complete'])for(const change of ['stale','closeHost'])await t.test(phase+change,async()=>{
    const f=navigationFixture(),{id,pending}=f.start();if(phase==='complete')reply(f.nav,id,'claim');f[change]();assert.throws(()=>reply(f.nav,id,phase,phase==='complete'?true:undefined));await assert.rejects(pending);assert.equal(f.nav.pendingCount,0);f.nav.close();
  });
});
test('abort cancels only pending navigation and revokes its reply token',async()=>{
  const f=navigationFixture(),{id,pending}=f.start(),reason=new Error('user cancelled');reply(f.nav,id,'claim');f.life.abort(reason);await assert.rejects(pending,error=>error===reason);
  assert.deepEqual(f.events.at(-1),{channel:'nas:navigation-cancelled',payload:{requestId:id}});assert.equal(f.nav.pendingCount,0);assert.throws(()=>reply(f.nav,id,'complete',true),navigation);f.nav.close();
  const before=navigationFixture();before.life.abort(reason);assert.throws(()=>before.start(),error=>error===reason);assert.deepEqual(before.events,[]);before.nav.close();
});
test('timeout cancels an unacknowledged request without accepting a late reply',async()=>{
  const f=navigationFixture({timeoutMs:10}),{id,pending}=f.start();await assert.rejects(pending,navigation);assert.equal(f.nav.pendingCount,0);assert.throws(()=>reply(f.nav,id,'claim'),navigation);assert.equal(f.events.at(-1).channel,'nas:navigation-cancelled');f.nav.close();
});
test('navigation close drains every request and refuses new work',async()=>{
  const f=navigationFixture(),pending=[];for(let i=0;i<8;i++)pending.push(f.start().pending);assert.equal(f.nav.pendingCount,8);assert.throws(()=>f.start(),navigation);
  const settled=Promise.allSettled(pending);f.nav.close();f.nav.close();assert.ok((await settled).every(result=>result.status==='rejected'));assert.equal(f.nav.pendingCount,0);assert.equal(f.events.filter(event=>event.channel==='nas:navigation-cancelled').length,8);assert.throws(()=>f.start(),navigation);
});
test('send failure rejects and drains its navigation request',async()=>{
  const nav=createNasNavigation({send:()=>{throw new Error('renderer absent');}});await assert.rejects(nav.navigate({view:'connection'}),/renderer absent/);assert.equal(nav.pendingCount,0);nav.close();
});
