'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {openTeamBotMarket,ACTIONS,PERMISSIONS}=require('../src/team-bot-market');
const {openHumanTeamCore}=require('../src/human-team-core');
const alice={issuer:'https://fixture.invalid',id:'alice',name:'Alice',email:'alice@example.test',emailVerified:true,sessionId:'alice-session'};
const bob={...alice,id:'bob',email:'bob@example.test',name:'Bob',sessionId:'bob-session'};
async function fixture(t){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'team-market-')),core=await openHumanTeamCore({dir:path.join(dir,'authority')}),markets=[];let seq=0;
 const call=(p,a,v={})=>core.dispatch(p,a,{...v,operationId:'core_'+ ++seq}).result;
 const a=call(alice,'createTeam',{name:'A'}),b=call(alice,'createTeam',{name:'B'});
 for(const team of [a,b])call(bob,'acceptInvite',{code:call(alice,'createInvite',{teamId:team.teamId,departmentIds:[]}).code});
 const market=await openTeamBotMarket({dir:path.join(dir,'a'),teamId:a.teamId});markets.push(market);
 const other=await openTeamBotMarket({dir:path.join(dir,'b'),teamId:b.teamId});markets.push(other);
 const auth=(p,team=a)=>core.teamAuthority(p,{teamId:team.teamId});
 const op=(m,p,action,values={},team=a)=>m.dispatch(auth(p,team),{action,...values,operationId:'market_'+ ++seq});
 t.after(async()=>{for(const m of markets.reverse())await m.close();await core.close();fs.rmSync(dir,{recursive:true,force:true});});
 return {dir,core,a,b,market,other,auth,op};
}
const safeFields={name:'Writer',persona:'Draft useful text',skills:[{id:'draft',name:'Draft',description:'Write a draft from provided context'}],knowledge:[{id:'guide',title:'Style guide',content:'Use clear language.'}],requiredPermissions:['workspace.read','network.fetch']};

test('one employee owns multiple private Bots; account and identical names do not merge teams',async t=>{
 const f=await fixture(t),one=f.op(f.market,bob,'createBot',{name:'same'}).bot,two=f.op(f.market,bob,'createBot',{name:'same'}).bot;
 assert.equal(one.kind,'worker');assert.notEqual(one.id,two.id);assert.equal(one.ownerMemberId,two.ownerMemberId);assert.deepEqual(one.grantedPermissions,[]);assert.deepEqual(one.runtimeCapabilities,[]);
 const other=f.op(f.other,bob,'createBot',{name:'same'},f.b).bot;assert.notEqual(one.id,other.id);assert.notEqual(one.ownerMemberId,other.ownerMemberId);
 assert.equal(f.market.catalogBots(f.auth(bob)).length,2);
 assert.throws(()=>f.op(f.market,bob,'createBot',{name:'avatar',kind:'avatar'}),{code:'HT_INVALID_INPUT'});
 assert.throws(()=>f.op(f.market,bob,'publishTemplate',{botId:f.auth(bob).botId,expectedRevision:1,fields:safeFields}),{code:'HT_NOT_FOUND'});assert.equal(f.market.catalogBots(f.auth(alice)).length,2);
 assert.throws(()=>f.other.dispatch(f.auth(bob),{action:'getBot',botId:one.id}),{code:'HT_FORBIDDEN'});
 assert.throws(()=>f.other.dispatch(f.auth(bob,f.b),{action:'getBot',botId:one.id}),{code:'HT_NOT_FOUND'});
 assert.throws(()=>f.op(f.market,bob,'createBot',{name:'forged',ownerMemberId:'member_someone'}),{code:'HT_INVALID_INPUT'});
});
test('local owner policy, strict fields, CAS, permissions and idempotent receipts',async t=>{
 const f=await fixture(t),adminBot=f.op(f.market,alice,'createBot',{name:'Admin private'}).bot;
 assert.equal(f.market.catalogBots(f.auth(bob)).length,0);
 assert.throws(()=>f.market.dispatch(f.auth(bob),{action:'getBot',botId:adminBot.id}),{code:'HT_FORBIDDEN'});
 assert.throws(()=>f.op(f.market,bob,'updateBot',{botId:adminBot.id,expectedRevision:1,patch:{name:'stolen'}}),{code:'HT_FORBIDDEN'});
 assert.throws(()=>f.op(f.market,bob,'publishTemplate',{botId:adminBot.id,expectedRevision:1,fields:safeFields}),{code:'HT_FORBIDDEN'});
 const bot=f.op(f.market,bob,'createBot',safeFields).bot,request={action:'updateBot',operationId:'stable',botId:bot.id,expectedRevision:1,patch:{name:'Updated'}};
 const first=f.market.dispatch(f.auth(bob),request);assert.equal(first.bot.revision,2);assert.equal(f.market.dispatch(f.auth(bob),request).duplicate,true);
 assert.throws(()=>f.market.dispatch(f.auth(bob),{...request,patch:{name:'different'}}),{code:'HT_OPERATION_CONFLICT'});
 assert.throws(()=>f.op(f.market,bob,'updateBot',{botId:bot.id,expectedRevision:1,patch:{name:'stale'}}),{code:'HT_STALE_REVISION'});
 for(const patch of [{credentials:'SECRET'},{history:['PRIVATE']},{files:['/private']},{executionBinding:'old'},{ownerMemberId:'x'},{runtimeCapabilities:['shell.execute']},{requiredPermissions:['*']}])assert.throws(()=>f.op(f.market,bob,'updateBot',{botId:bot.id,expectedRevision:2,patch}),{code:'HT_INVALID_INPUT'});
 assert.throws(()=>f.op(f.market,alice,'grantPermissions',{botId:bot.id,expectedRevision:2,grantedPermissions:['workspace.read']}),{code:'HT_FORBIDDEN'});
 assert.equal(f.market.dispatch(f.auth(alice),{action:'getBot',botId:bot.id}).bot.ownerMemberId,f.auth(bob).memberId);
 assert.throws(()=>f.op(f.market,alice,'updateBot',{botId:bot.id,expectedRevision:2,patch:{name:'admin write'}}),{code:'HT_FORBIDDEN'});
 assert.throws(()=>f.op(f.market,alice,'publishTemplate',{botId:bot.id,expectedRevision:2,fields:safeFields}),{code:'HT_FORBIDDEN'});
 assert.throws(()=>f.op(f.market,bob,'grantPermissions',{botId:bot.id,expectedRevision:2,grantedPermissions:['shell.execute']}),{code:'HT_PERMISSION_NOT_REQUIRED'});
 const granted=f.op(f.market,bob,'grantPermissions',{botId:bot.id,expectedRevision:2,grantedPermissions:['workspace.read']}).bot;assert.deepEqual(granted.grantedPermissions,['workspace.read']);assert.deepEqual(granted.runtimeCapabilities,[]);
 const updated=f.op(f.market,bob,'updateBot',{botId:bot.id,expectedRevision:3,patch:{requiredPermissions:[]}}).bot;assert.deepEqual(updated.grantedPermissions,[]);
 assert.ok(ACTIONS.includes('getTemplate'));assert.ok(PERMISSIONS.includes('workspace.read'));
});
test('explicit publication is immutable and team visible; each pinned instance starts with no grants',async t=>{
 const f=await fixture(t),bot=f.op(f.market,bob,'createBot',safeFields).bot;
 const granted=f.op(f.market,bob,'grantPermissions',{botId:bot.id,expectedRevision:1,grantedPermissions:['workspace.read']}).bot;
 const request={action:'publishTemplate',operationId:'publish-once',botId:bot.id,expectedRevision:granted.revision,fields:safeFields};
 const pub=f.market.dispatch(f.auth(bob),request).template;assert.equal(f.market.dispatch(f.auth(bob),request).duplicate,true);
 assert.equal(pub.kind,'worker-template');assert.equal(pub.version,1);assert.equal('grantedPermissions'in pub,false);assert.equal('ownerMemberId'in pub,false);
 for(const extra of ['credentials','history','memory','files','executionBinding'])assert.throws(()=>f.op(f.market,bob,'publishTemplate',{botId:bot.id,expectedRevision:2,fields:{...safeFields,[extra]:'PRIVATE'}}),{code:'HT_INVALID_INPUT'});
 assert.equal(f.market.dispatch(f.auth(alice),{action:'listTemplates'}).templates[0].versions[0].skills[0].description,safeFields.skills[0].description);
 const version=f.market.dispatch(f.auth(alice),{action:'getTemplate',templateId:pub.id,version:1}).template;assert.deepEqual(version.knowledge,safeFields.knowledge);
 const instance=f.op(f.market,alice,'instantiateTemplate',{templateId:pub.id,version:1}).bot;assert.notEqual(instance.id,bot.id);assert.equal(instance.ownerMemberId,f.auth(alice).memberId);assert.deepEqual(instance.grantedPermissions,[]);assert.deepEqual(instance.templateOrigin,{templateId:pub.id,version:1});
 assert.throws(()=>f.op(f.other,alice,'instantiateTemplate',{templateId:pub.id,version:1},f.b),{code:'HT_NOT_FOUND'});
 assert.throws(()=>f.op(f.market,alice,'instantiateTemplate',{templateId:pub.id}),{code:'HT_INVALID_INPUT'});
 f.op(f.market,bob,'publishTemplate',{botId:bot.id,expectedRevision:2,templateId:pub.id,expectedTemplateVersion:1,fields:{...safeFields,persona:'Version two'}});
 assert.equal(f.market.dispatch(f.auth(alice),{action:'getTemplate',templateId:pub.id,version:1}).template.persona,safeFields.persona);
 assert.equal(f.market.dispatch(f.auth(alice),{action:'getTemplate',templateId:pub.id}).template.persona,'Version two');
 assert.throws(()=>f.op(f.market,bob,'publishTemplate',{botId:bot.id,expectedRevision:2,templateId:pub.id,expectedTemplateVersion:1,fields:safeFields}),{code:'HT_STALE_REVISION'});
 const otherBot=f.op(f.other,bob,'createBot',safeFields,f.b).bot,otherPub=f.op(f.other,bob,'publishTemplate',{botId:otherBot.id,expectedRevision:1,fields:safeFields},f.b).template;
 assert.notEqual(pub.sha256,otherPub.sha256);assert.notEqual(pub.id,otherPub.id);
 await f.market.close();const reopened=await openTeamBotMarket({dir:path.join(f.dir,'a'),teamId:f.a.teamId});
 try{assert.equal(reopened.dispatch(f.auth(bob),request).duplicate,true);assert.equal(reopened.dispatch(f.auth(alice),{action:'getTemplate',templateId:pub.id,version:1}).template.sha256,pub.sha256);}finally{await reopened.close();}
});
test('market store locks writers, persists receipts and refuses foreign teams and unsafe files',async t=>{
 const f=await fixture(t),request={action:'createBot',operationId:'persistent',name:'Persisted'};
 const bot=f.market.dispatch(f.auth(bob),request).bot;
 await assert.rejects(openTeamBotMarket({dir:path.join(f.dir,'a'),teamId:f.a.teamId}),{code:'HT_STORE_LOCKED'});
 await f.market.close();
 await assert.rejects(openTeamBotMarket({dir:path.join(f.dir,'a'),teamId:f.b.teamId}),{code:'HT_RECOVERY_REQUIRED'});
 const reopened=await openTeamBotMarket({dir:path.join(f.dir,'a'),teamId:f.a.teamId});t.after(()=>reopened.close());
 assert.equal(reopened.dispatch(f.auth(bob),request).bot.id,bot.id);assert.equal(reopened.dispatch(f.auth(bob),request).duplicate,true);
 await reopened.close();fs.chmodSync(path.join(f.dir,'a','bot-market.json'),0o644);
 await assert.rejects(openTeamBotMarket({dir:path.join(f.dir,'a'),teamId:f.a.teamId}),{code:'HT_UNSAFE_STORE'});
});

test('team mode stores templates only, accepts multiple local sources, and forbids private Bot APIs',async t=>{
 const f=await fixture(t),teamDir=path.join(f.dir,'team-market'),remote=await openTeamBotMarket({dir:teamDir,teamId:f.a.teamId,mode:'team'});
 const device2=await openTeamBotMarket({dir:path.join(f.dir,'device2'),teamId:f.a.teamId});
 try{
  const privateFields={name:'PRIVATE-NAME',persona:'PRIVATE-PERSONA',skills:[],knowledge:[{id:'secret',title:'PRIVATE-TITLE',content:'PRIVATE-CONTENT'}],requiredPermissions:[]};
  const one=f.op(f.market,bob,'createBot',privateFields).bot,two=f.op(device2,bob,'createBot',privateFields).bot;
  for(const action of ['createBot','updateBot','getBot','listBots','instantiateTemplate','grantPermissions'])assert.throws(()=>remote.dispatch(f.auth(bob),{action}),{code:'HT_LOCAL_ONLY'});
  assert.throws(()=>remote.catalogBots(f.auth(bob)),{code:'HT_LOCAL_ONLY'});
  const first=f.op(remote,bob,'publishTemplate',{botId:one.id,expectedRevision:1,fields:safeFields}).template;
  const second=f.op(remote,bob,'publishTemplate',{botId:two.id,expectedRevision:1,fields:safeFields}).template;
  assert.notEqual(first.id,second.id);assert.equal(first.publisherMemberId,f.auth(bob).memberId);assert.equal('sourceBotId'in first,false);assert.equal(first.sourceRevision,1);
  const adminTemplate=f.op(remote,alice,'publishTemplate',{expectedRevision:1,fields:safeFields}).template;
  assert.throws(()=>f.op(remote,bob,'publishTemplate',{expectedRevision:1,templateId:adminTemplate.id,expectedTemplateVersion:1,fields:safeFields}),{code:'HT_FORBIDDEN'});
  const v2=f.op(remote,alice,'publishTemplate',{expectedRevision:9,templateId:first.id,expectedTemplateVersion:1,fields:{...safeFields,name:'Updated'}}).template;
  assert.equal(v2.version,2);assert.equal(v2.publisherMemberId,f.auth(bob).memberId);
  assert.throws(()=>f.op(remote,bob,'publishTemplate',{expectedRevision:1,templateId:first.id,expectedTemplateVersion:1,fields:safeFields}),{code:'HT_STALE_REVISION'});
  assert.equal(remote.dispatch(f.auth(bob),{action:'getTemplate',templateId:first.id,version:1}).template.name,'Writer');
  const snapshot=remote.dispatch(f.auth(bob),{action:'getTemplate',templateId:first.id,version:1}).template;
  const imported=f.market.instantiateSnapshot(f.auth(bob),{template:snapshot,operationId:'trusted-snapshot',name:'My local worker'}).bot;
  assert.equal(imported.ownerMemberId,f.auth(bob).memberId);assert.deepEqual(imported.grantedPermissions,[]);assert.deepEqual(imported.runtimeCapabilities,[]);assert.deepEqual(imported.templateOrigin,{templateId:first.id,version:1,sha256:first.sha256});
  assert.equal(f.market.instantiateSnapshot(f.auth(bob),{template:snapshot,operationId:'trusted-snapshot',name:'My local worker'}).duplicate,true);
  assert.throws(()=>f.market.instantiateSnapshot(f.auth(bob),{template:snapshot,operationId:'trusted-snapshot',name:'Different'}),{code:'HT_OPERATION_CONFLICT'});
  assert.throws(()=>f.market.instantiateSnapshot(f.auth(bob),{template:{...snapshot,persona:'tampered'},operationId:'tampered'}),{code:'HT_INVALID_INPUT'});
  assert.throws(()=>f.other.instantiateSnapshot(f.auth(bob,f.b),{template:snapshot,operationId:'foreign'}),{code:'HT_FORBIDDEN'});
  assert.throws(()=>remote.instantiateSnapshot(f.auth(bob),{template:snapshot,operationId:'remote'}),{code:'HT_LOCAL_ONLY'});
  assert.equal(ACTIONS.includes('instantiateSnapshot'),false);
  const raw=fs.readFileSync(path.join(teamDir,'bot-market.json'),'utf8'),document=JSON.parse(raw);assert.equal(document.mode,'team');assert.deepEqual(document.bots,[]);
  for(const secret of ['PRIVATE-NAME','PRIVATE-PERSONA','PRIVATE-TITLE','PRIVATE-CONTENT',one.id,two.id])assert.equal(raw.includes(secret),false);
 }finally{await remote.close();await device2.close();}
 await assert.rejects(openTeamBotMarket({dir:teamDir,teamId:f.a.teamId,mode:'local'}),{code:'HT_RECOVERY_REQUIRED'});
 await f.market.close();await assert.rejects(openTeamBotMarket({dir:path.join(f.dir,'a'),teamId:f.a.teamId,mode:'team'}),{code:'HT_RECOVERY_REQUIRED'});
 const reopened=await openTeamBotMarket({dir:teamDir,teamId:f.a.teamId,mode:'team'});try{assert.equal(reopened.dispatch(f.auth(bob),{action:'listTemplates'}).templates.length,3);}finally{await reopened.close();}
});
