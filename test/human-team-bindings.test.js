'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createHumanTeamServer}=require('../src/human-team-server');
const {createHumanTeamDesktop}=require('../src/human-team-desktop');
const {atomicWrite}=require('../src/unified-thread-store');
const principal={issuer:'https://fixture.example.test',id:'human',email:'human@example.test',emailVerified:true,sessionId:'session'};
test('desktop close drains the current identity request and sends no subsequent poll requests',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'identity-poll-drain-'));fs.chmodSync(dir,0o700);
 let resolvePrincipal,markEntered;
 const pending=new Promise(r=>{resolvePrincipal=r;}),entered=new Promise(r=>{markEntered=r;}),events=[];
 const client={signIn:async()=>({ok:true}),principal:async()=>{markEntered();const value=await pending;events.push('identity-finished');return value;},request:async()=>{throw Error('closed poll must not continue');},close(){events.push('client-closed');}};
 const app=await createHumanTeamDesktop({dir,client,getBots:()=>[],model:{available:()=>false},pollMs:100000});
 t.after(async()=>{resolvePrincipal(principal);await app.close();fs.rmSync(dir,{recursive:true,force:true});});
 await app.handle('signIn',{});await entered;
 let finished=false;const closing=app.close().then(()=>{finished=true;});
 await new Promise(setImmediate);assert.equal(finished,false);assert.deepEqual(events,[]);
 resolvePrincipal(principal);await closing;
 assert.deepEqual(events,['identity-finished','client-closed']);
});
test('actual HTTP device registration and claiming cannot cross teams for the same human',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'identity-device-'));
 const server=await createHumanTeamServer({dir,verify:async headers=>headers.get('authorization')==='Bearer fixture'?principal:null});
 t.after(async()=>{await server.close();fs.rmSync(dir,{recursive:true,force:true});});
 let sequence=0;
 async function call(action,value={}){const response=await fetch(server.url+'/api/human-team/'+action,{method:'POST',headers:{authorization:'Bearer fixture','content-type':'application/json'},body:JSON.stringify(value)});return {status:response.status,body:await response.json()};}
 async function op(action,value={}){const r=await call(action,{...value,operationId:'operation'+ ++sequence});assert.equal(r.status,200,JSON.stringify(r));return r.body.result;}
 const a=await op('createTeam',{name:'A'}),b=await op('createTeam',{name:'B'}),aa=server.core.teamAuthority(principal,{teamId:a.teamId}),bb=server.core.teamAuthority(principal,{teamId:b.teamId});
 assert.equal(server.core.account(principal).botId,undefined);assert.notEqual(aa.botId,bb.botId);
 assert.throws(()=>server.bindExecutor(principal,{teamId:b.teamId,botId:aa.botId},async()=>''),{code:'HT_EXECUTOR_INVALID'});
 const unbind=server.bindExecutor(principal,{teamId:a.teamId,botId:aa.botId},async()=> 'A');
 assert.equal((await call('messages',{roomId:a.roomId})).body.mode.available,true);
 assert.equal((await call('messages',{roomId:b.roomId})).body.mode.available,false);unbind();
 assert.equal((await call('registerDevice',{deviceId:'device-shared'})).status,400);
 assert.equal((await call('registerDevice',{teamId:a.teamId,deviceId:'device-shared',accountId:aa.accountId})).status,400);
 for(const teamId of [a.teamId,b.teamId])assert.equal((await call('registerDevice',{teamId,deviceId:'device-shared',executionProtocol:2})).status,200);
 const trigger=await op('sendMessage',{roomId:a.roomId,text:'only A'});
 await op('setTakeover',{roomId:a.roomId,enabled:true});
 const run=await call('requestAI',{roomId:a.roomId,targetMemberId:aa.memberId,triggerMessageId:trigger.messageId,operationId:'request'});assert.equal(run.status,200);
 assert.equal((await call('claimAI',{teamId:b.teamId,deviceId:'device-shared'})).body.job,null);
 const job=(await call('claimAI',{teamId:a.teamId,deviceId:'device-shared'})).body.job;
 assert.equal(job.botId,aa.botId);assert.equal(job.memberId,aa.memberId);assert.equal(job.teamId,a.teamId);
 const claim={deviceId:'device-shared',runId:job.runId,claimNonce:job.claimNonce,epoch:job.epoch},completion={...claim,text:'only A answer'};
 assert.equal((await call('completeAI',{...completion,teamId:b.teamId})).status,403);
 assert.equal((await call('authorizeAI',{...claim,teamId:a.teamId})).status,200);
 assert.equal((await call('completeAI',{...completion,teamId:a.teamId})).status,200);
 assert.equal((await call('messages',{roomId:b.roomId})).body.messages.length,0);
 assert.equal((await call('messages',{roomId:a.roomId})).body.messages.at(-1).text,'only A answer');
});
test('legacy desktop bindings stay quarantined; explicit bindings pin membership and team Bot',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'identity-desktop-'));fs.chmodSync(dir,0o700);
 atomicWrite(path.join(dir,'desktop.json'),{schema:1,bindings:{legacy:{botId:'transport',deviceId:'device-old'}},localNode:null});
 const coreServer=await createHumanTeamServer({dir:path.join(dir,'server'),verify:async()=>principal});
 const teamA=coreServer.core.dispatch(principal,'createTeam',{name:'A',operationId:'a'}).result,teamB=coreServer.core.dispatch(principal,'createTeam',{name:'B',operationId:'b'}).result;
 const client={principal:async()=>principal,request:async(action,value)=>coreServer.core.dispatch(principal,action,value),close(){}};
 const app=await createHumanTeamDesktop({dir,client,getBots:()=>[{id:'transport',name:'Selected model'}],getPrimaryBotId:()=>'',model:{available:()=>true},pollMs:100000});
 t.after(async()=>{await app.close();await coreServer.close();fs.rmSync(dir,{recursive:true,force:true});});
 let saved=JSON.parse(fs.readFileSync(path.join(dir,'desktop.json')));assert.equal(saved.schema,2);assert.deepEqual(saved.bindings,{});assert.equal(saved.legacyBindings.legacy.deviceId,'device-old');
 await assert.rejects(app.handle('bindLocalBot',{botId:'transport'}),{code:'HT_INVALID_INPUT'});
 await assert.rejects(app.handle('localBots',{}),{code:'HT_INVALID_INPUT'});
 await assert.rejects(app.handle('localBots',{teamId:'team_missing'}),{code:'HT_FORBIDDEN'});
 await app.handle('bindLocalBot',{teamId:teamA.teamId,botId:'transport'});
 assert.equal((await app.handle('localBots',{teamId:teamA.teamId})).boundBotId,'transport');
 assert.equal((await app.handle('localBots',{teamId:teamB.teamId})).boundBotId,null);
 await app.handle('bindLocalBot',{teamId:teamB.teamId,botId:'transport'});
 saved=JSON.parse(fs.readFileSync(path.join(dir,'desktop.json')));const bindings=Object.values(saved.bindings);
 assert.equal(bindings.length,2);assert.notEqual(bindings[0].teamBotId,bindings[1].teamBotId);assert.notEqual(bindings[0].deviceId,bindings[1].deviceId);
 for(const b of bindings){const a=coreServer.core.teamAuthority(principal,{teamId:b.teamId});assert.equal(b.memberId,a.memberId);assert.equal(b.teamBotId,a.botId);assert.ok(saved.bindings[JSON.stringify([a.accountId,a.teamId])]);}
});
