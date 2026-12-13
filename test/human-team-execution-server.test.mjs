import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import serverModule from '../src/human-team-server.js';
import protocol from '../src/human-team-execution-protocol.js';
const {createHumanTeamServer}=serverModule;
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};

// These are deliberately trusted-verifier fixture identities, not a claim of
// BetterAuth/OAuth integration. Every business action below crosses real HTTP.
async function fixture(t,options={}) {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'openbot-execution-v2-'));
  const alice={issuer:'https://trusted-verifier-fixture.example',id:'alice',email:'alice@example.test',name:'Alice',emailVerified:true,sessionId:'alice-session'};
  const bob={...alice,id:'bob',email:'bob@example.test',name:'Bob',sessionId:'bob-session'};
  const sessions=new Map([['alice',alice],['bob',bob],['bob2',{...bob,sessionId:'bob-second-session'}]]);
  let now=100000,operation=0,closed=false,verifyHook;
  const server=await createHumanTeamServer({dir,companyData:false,verify:async headers=>{const user=headers.get('authorization')?.slice(7);await verifyHook?.(user);return sessions.get(user)||null;},clock:()=>now,...options});
  t.after(async()=>{if(!closed)await server.close();await fs.rm(dir,{recursive:true,force:true});});
  async function request(user,action,value={}) {
    const response=await fetch(server.url+'/api/human-team/'+action,{method:'POST',headers:{authorization:'Bearer '+user,'content-type':'application/json'},body:JSON.stringify(value)});
    return {status:response.status,body:await response.json()};
  }
  async function call(user,action,value={}) {const r=await request(user,action,value);assert.equal(r.status,200,JSON.stringify(r));return r.body;}
  const op=value=>({...value,operationId:'execution-op-'+ ++operation});
  const team=(await call('alice','createTeam',op({name:'Execution fixture'}))).result;
  const invite=(await call('alice','createInvite',op({teamId:team.teamId,departmentIds:[]}))).result;
  await call('bob','acceptInvite',op({code:invite.code}));
  const authority=server.core.teamAuthority(bob,{teamId:team.teamId});
  async function register(deviceId='device-bob-v2',user='bob',executionProtocol=2) {return call(user,'registerDevice',{teamId:team.teamId,deviceId,...(executionProtocol===undefined?{}:{executionProtocol})});}
  async function enable(enabled=true) {return call('bob','setTakeover',op({roomId:team.roomId,enabled}));}
  async function trigger(text='Please reply') {
    const human=(await call('alice','sendMessage',op({roomId:team.roomId,text}))).result;
    return (await call('alice','requestAI',op({roomId:team.roomId,targetMemberId:authority.memberId,triggerMessageId:human.messageId}))).run;
  }
  async function claim(deviceId='device-bob-v2',user='bob') {return (await call(user,'claimAI',{teamId:team.teamId,deviceId})).job;}
  function payload(job) {return {teamId:job.teamId,deviceId:job.deviceId,runId:job.runId,claimNonce:job.claimNonce,epoch:job.epoch};}
  async function run(id) {return (await call('alice','messages',{roomId:team.roomId})).runs.find(r=>r.id===id);}
  return {dir,server,sessions,request,call,op,team,authority,register,enable,trigger,claim,payload,run,setVerifyHook:hook=>{verifyHook=hook;},advance:ms=>{now+=ms;},close:async()=>{await server.close();closed=true;}};
}

test('protocol v2 requires upgraded devices and explicit room consent',async t=>{
  const f=await fixture(t);
  const registration=await f.call('bob','registerDevice',{teamId:f.team.teamId,deviceId:'device-legacy'});
  assert.equal(registration.upgradeRequired,true);
  assert.equal((await f.request('bob','claimAI',{teamId:f.team.teamId,deviceId:'device-legacy'})).body.code,'HT_EXECUTION_UPGRADE_REQUIRED');
  await f.enable();
  await assert.rejects(f.trigger(),/HT_EXECUTOR_UNAVAILABLE/);
  await f.register();await f.enable(false);
  await assert.rejects(f.trigger(),/HT_AI_DISABLED/);
  assert.equal((await f.claim()),null);
  assert.equal((await f.call('alice','messages',{roomId:f.team.roomId})).runs.length,0);
  assert.equal(protocol.version,2);assert.equal(protocol.maxLeaseMs,5000);assert.equal(protocol.renewIntervalMs,1000);assert.equal(protocol.queueTimeoutMs,60000);assert.equal(protocol.maxExecutionMs,120000);
});

test('only one claimed device and original session/epoch/nonce can authorize, renew and complete',async t=>{
  const f=await fixture(t,{executionLeaseMs:999999});
  await f.register();await f.register('device-bob-alt');await f.register('device-bob-second','bob2');await f.enable();
  const run=await f.trigger();
  assert.equal(await f.claim('device-bob-second','bob2'),null);
  const claims=await Promise.all([f.claim(),f.claim('device-bob-alt')]);
  assert.equal(claims.filter(Boolean).length,1);
  const job=claims.find(Boolean),p=f.payload(job);
  assert.equal(job.protocol,2);assert.equal(job.runId,run.id);assert.equal(job.accountId,f.authority.accountId);
  assert.equal(job.memberId,f.authority.memberId);assert.equal(job.botId,f.authority.botId);assert.equal(job.roomId,f.team.roomId);
  assert.equal('sessionId' in job,false);assert.ok(job.instanceId);assert.ok(job.aclRevision);
  assert.equal((await f.request('bob','completeAI',{...p,text:'before authorize'})).body.code,'HT_AI_NOT_AUTHORIZED');
  assert.equal((await f.request('bob','authorizeAI',{...p,grantSource:'direct',permissions:['files']})).status,400,'v2 does not provide a generic or second-source grant API');
  assert.equal((await f.request('bob','registerDevice',{teamId:f.team.teamId,deviceId:job.deviceId,executionProtocol:2,capabilities:['act']})).status,400,'device discovery cannot grant action permissions');
  for(const [user,extra] of [['bob',{epoch:p.epoch+1}],['bob',{claimNonce:'wrong'}],['bob',{deviceId:'device-unknown'}],['bob2',{}],['alice',{}]]) {
    assert.equal((await f.request(user,'authorizeAI',{...p,...extra})).status,403);
  }
  const lease=await f.call('bob','authorizeAI',p);
  assert.deepEqual(lease,{ok:true,protocol:2,runId:run.id,epoch:job.epoch,leaseMs:5000});
  assert.equal((await f.request('bob','authorizeAI',p)).status,403);
  assert.equal((await f.call('bob','renewAI',p)).leaseMs,5000);
  assert.equal((await f.call('bob','completeAI',{...p,text:'Authorized answer'})).ok,true);
  assert.equal((await f.run(run.id)).status,'done');
  assert.equal((await f.request('bob','completeAI',{...p,text:'Replay'})).status,403);
  assert.equal((await f.request('bob','ackAIStopped',p)).status,403);
});

test('queued and pre-start revocation cause no authorization; sharing again cannot revive the original run',async t=>{
  const f=await fixture(t);await f.register();await f.enable();
  const queued=await f.trigger('Queued');await f.enable(false);
  assert.equal(await f.claim(),null);
  assert.equal((await f.run(queued.id)).executionReceipt.state,'not-started');
  await f.enable();const beforeStart=await f.trigger('Claimed but not authorized'),job=await f.claim(),p=f.payload(job);
  await f.enable(false);
  assert.equal((await f.request('bob','authorizeAI',p)).status,403);
  assert.equal((await f.run(beforeStart.id)).executionReceipt.state,'not-started');
  await f.enable();assert.equal((await f.request('bob','authorizeAI',p)).status,403);
  assert.equal((await f.request('bob','renewAI',p)).status,403);
  const next=await f.trigger('New trigger after new consent');assert.notEqual(next.id,beforeStart.id);
  assert.equal((await f.claim()).runId,next.id);
  assert.equal((await f.call('alice','messages',{roomId:f.team.roomId})).messages.filter(m=>m.actorType==='ai_delegate').length,0);
});

test('revocation receipts distinguish stop request, lease expiry and bound executor acknowledgement',async t=>{
  const f=await fixture(t);await f.register();await f.register('device-bob-second','bob2');await f.enable();
  const run=await f.trigger(),job=await f.claim(),p=f.payload(job);await f.call('bob','authorizeAI',p);
  await f.enable(false);
  let receipt=(await f.run(run.id)).executionReceipt;
  assert.equal(receipt.state,'stop-requested-unconfirmed');assert.equal(receipt.providerStopConfirmed,false);
  assert.equal((await f.request('bob','completeAI',{...p,text:'Late result'})).status,403);
  for(const [user,extra] of [['bob',{claimNonce:'wrong'}],['bob',{deviceId:'device-elsewhere'}],['bob',{epoch:p.epoch+1}],['bob2',{}]])assert.equal((await f.request(user,'ackAIStopped',{...p,...extra})).status,403);
  f.advance(5001);receipt=(await f.run(run.id)).executionReceipt;
  assert.equal(receipt.state,'lease-expired-unconfirmed');assert.equal(receipt.providerStopConfirmed,false);
  const ack=await f.call('bob','ackAIStopped',{...p,reason:'model promise settled after abort'});
  assert.equal(ack.executionReceipt.state,'stopped-acknowledged');assert.equal(ack.executionReceipt.providerStopConfirmed,false);
  assert.ok(ack.executionReceipt.acknowledgedAt);
  assert.deepEqual((await f.call('bob','ackAIStopped',p)).executionReceipt,ack.executionReceipt);
  assert.equal((await f.request('bob','completeAI',{...p,text:'Even after ack'})).status,403);
});

test('server lease expiry permanently rejects reauthorization, renewals and late completion',async t=>{
  const f=await fixture(t,{executionLeaseMs:50});await f.register();await f.enable();
  const run=await f.trigger(),job=await f.claim(),p=f.payload(job);assert.equal((await f.call('bob','authorizeAI',p)).leaseMs,50);
  f.advance(40);await f.call('bob','renewAI',p);f.advance(40);
  assert.equal((await f.run(run.id)).status,'running');
  f.advance(11);
  await f.register();
  for(const action of ['authorizeAI','renewAI','completeAI'])assert.equal((await f.request('bob',action,{...p,...(action==='completeAI'?{text:'Late answer'}:{})})).status,403);
  const ended=await f.run(run.id);assert.equal(ended.status,'lease_expired');assert.equal(ended.executionReceipt.state,'lease-expired-unconfirmed');
  assert.equal((await f.call('alice','messages',{roomId:f.team.roomId})).messages.filter(m=>m.actorType==='ai_delegate').length,0);
  await f.enable();assert.equal((await f.request('bob','authorizeAI',p)).status,403);
  f.advance(60001);assert.equal((await f.request('bob','ackAIStopped',p)).status,403,'stop nonce tombstones have bounded retention');
});

test('validated renewals alone keep the original device available for answers longer than sixty seconds',async t=>{
  const f=await fixture(t);await f.register();await f.enable();const run=await f.trigger(),job=await f.claim(),p=f.payload(job);
  await f.call('bob','authorizeAI',p);
  // No registerDevice heartbeat: this spans the original 30 second registration
  // while each renewal remains inside the current five second execution lease.
  for(let i=0;i<20;i++){f.advance(4000);assert.equal((await f.call('bob','renewAI',p)).leaseMs,5000);}
  assert.equal((await f.run(run.id)).status,'running');
  assert.equal((await f.call('bob','completeAI',{...p,text:'Long answer after eighty seconds'})).ok,true);
  assert.equal((await f.run(run.id)).status,'done');
});

test('queue waiting and authorized execution have separate finite budgets',async t=>{
  const f=await fixture(t);await f.register();await f.enable();const run=await f.trigger('Wait before starting');
  f.advance(59000);await f.register();const job=await f.claim(),p=f.payload(job);await f.call('bob','authorizeAI',p);
  for(let i=0;i<20;i++){f.advance(4000);await f.call('bob','renewAI',p);}
  assert.equal((await f.run(run.id)).status,'running','the old queue timeout cannot stop a successfully authorized long answer');
  assert.equal((await f.call('bob','completeAI',{...p,text:'Started late, still within the execution budget'})).ok,true);
  const queued=await f.trigger('Never starts');f.advance(protocol.queueTimeoutMs+1);await f.register();
  assert.equal(await f.claim(),null);const ended=await f.run(queued.id);
  assert.equal(ended.status,'queue_timeout');assert.equal(ended.executionReceipt.state,'not-started');assert.equal(ended.executionReceipt.reason,'queue_timeout');
});

test('renewals cannot extend the absolute execution budget and return only the final remaining lease',async t=>{
  const f=await fixture(t);await f.register();await f.enable();const run=await f.trigger(),job=await f.claim(),p=f.payload(job);await f.call('bob','authorizeAI',p);
  for(let i=0;i<29;i++){f.advance(4000);assert.equal((await f.call('bob','renewAI',p)).leaseMs,Math.min(5000,protocol.maxExecutionMs-(i+1)*4000));}
  f.advance(2000);assert.equal((await f.call('bob','renewAI',p)).leaseMs,2000);
  f.advance(2001);await f.register();
  for(const action of ['authorizeAI','renewAI','completeAI'])assert.equal((await f.request('bob',action,{...p,...(action==='completeAI'?{text:'Over budget'}:{})})).status,403);
  const ended=await f.run(run.id);assert.equal(ended.status,'execution_timeout');assert.equal(ended.executionReceipt.reason,'execution_timeout');assert.equal(ended.executionReceipt.state,'lease-expired-unconfirmed');assert.equal(ended.executionReceipt.providerStopConfirmed,false);
  await f.call('bob','ackAIStopped',p);
});

test('requester logout or session replacement invalidates claim, start, renewal and completion independently',async t=>{
  for(const action of ['claimAI','authorizeAI','renewAI','completeAI']) {
    const f=await fixture(t);await f.register();await f.enable();const run=await f.trigger('Requester session '+action);
    const original=f.sessions.get('alice');let job,p;
    if(action!=='claimAI'){job=await f.claim();p=f.payload(job);}
    if(action==='renewAI'||action==='completeAI')await f.call('bob','authorizeAI',p);
    f.sessions.delete('alice');
    const response=await f.request('bob',action,action==='claimAI'?{teamId:f.team.teamId,deviceId:'device-bob-v2'}:{...p,...(action==='completeAI'?{text:'Caller has signed out'}:{})});
    assert.equal(response.status,403);assert.equal(response.body.code,'HT_AI_REQUESTER_REVOKED');
    f.sessions.set('alice',{...original,sessionId:'new-caller-session-'+action});
    const duplicate=await f.call('alice','requestAI',f.op({roomId:f.team.roomId,targetMemberId:f.authority.memberId,triggerMessageId:run.triggerMessageId}));
    assert.equal(duplicate.duplicate,true);assert.equal(duplicate.run.status,'cancelled');assert.equal(await f.claim(),null);
    if(p){assert.equal((await f.request('bob','renewAI',p)).status,403);await f.call('bob','ackAIStopped',p);}
    const view=await f.call('bob','messages',{roomId:f.team.roomId});
    assert.equal(view.messages.filter(m=>m.actorType==='ai_delegate').length,0);
    for(const publicValue of [run,duplicate.run,...view.runs]){assert.equal('requesterSessionId' in publicValue,false);assert.equal('sessionId' in publicValue,false);}
    const persisted=JSON.parse(await fs.readFile(path.join(f.dir,'teams.json'),'utf8')).runs.find(r=>r.id===run.id);
    assert.equal(persisted.requesterSessionId,original.sessionId);assert.equal(persisted.requesterAccountId,(await f.call('alice','state')).account.id);
  }
});

test('a newly valid session for the same requester cannot replace the original execution session',async t=>{
  const f=await fixture(t);await f.register();await f.enable();const run=await f.trigger(),job=await f.claim(),p=f.payload(job);await f.call('bob','authorizeAI',p);
  f.sessions.set('alice',{...f.sessions.get('alice'),sessionId:'replacement-caller-session'});
  assert.equal((await f.request('bob','renewAI',p)).body.code,'HT_AI_REQUESTER_REVOKED');
  assert.equal((await f.run(run.id)).status,'cancelled');assert.equal((await f.request('bob','completeAI',{...p,text:'Old caller session'})).status,403);
});

test('ACL and member removal stop the old run while its original authenticated executor can still ACK',async t=>{
  const f=await fixture(t);await f.register();await f.enable();
  const run=await f.trigger(),job=await f.claim(),p=f.payload(job);await f.call('bob','authorizeAI',p);
  await f.call('alice','removeMember',f.op({teamId:f.team.teamId,memberId:f.authority.memberId}));
  assert.equal((await f.request('bob','renewAI',p)).status,403);
  assert.equal((await f.request('bob','completeAI',{...p,text:'Removed member'})).status,403);
  f.advance(30001);
  assert.equal((await f.call('bob','ackAIStopped',p)).executionReceipt.state,'stopped-acknowledged','ACK does not require a still-live device registration or membership');
  assert.equal((await f.run(run.id)).executionReceipt.providerStopConfirmed,false);
});

test('revoked identity sessions cannot authorize or ACK; losing authentication leaves an honest unconfirmed receipt',async t=>{
  const f=await fixture(t);await f.register();await f.enable();
  const run=await f.trigger(),job=await f.claim(),p=f.payload(job);await f.call('bob','authorizeAI',p);
  f.sessions.delete('bob');
  assert.equal((await f.request('bob','renewAI',p)).status,401);assert.equal((await f.request('bob','ackAIStopped',p)).status,401);
  f.advance(5001);
  assert.equal((await f.run(run.id)).executionReceipt.state,'lease-expired-unconfirmed');
  assert.equal((await f.run(run.id)).executionReceipt.providerStopConfirmed,false);
});

test('closing a server drains jobs, releases the sole writer and retains an unconfirmed stop receipt',async t=>{
  const f=await fixture(t);await f.register();await f.enable();const run=await f.trigger(),job=await f.claim();await f.call('bob','authorizeAI',f.payload(job));
  await f.close();
  const persisted=JSON.parse(await fs.readFile(path.join(f.dir,'teams.json'),'utf8')).runs.find(r=>r.id===run.id);
  assert.equal(persisted.status,'cancelled');assert.equal(persisted.executionReceipt.state,'stop-requested-unconfirmed');assert.equal(persisted.executionReceipt.providerStopConfirmed,false);
  const reopened=await createHumanTeamServer({dir:f.dir,companyData:false,verify:async()=>f.sessions.get('alice')});await reopened.close();
});

test('authority changing during async authorize or completion checks cannot start or publish the old run',async t=>{
  for(const action of ['authorizeAI','completeAI']) {
    const f=await fixture(t);await f.register();await f.enable();const run=await f.trigger(),job=await f.claim(),p=f.payload(job);
    if(action==='completeAI')await f.call('bob','authorizeAI',p);
    let checks=0;const entered=deferred(),release=deferred();
    f.setVerifyHook(async user=>{if(user==='bob'&&++checks===3){entered.resolve();await release.promise;}});
    const pending=f.request('bob',action,{...p,...(action==='completeAI'?{text:'Race must not publish'}:{})});
    await entered.promise;await f.enable(false);release.resolve();
    assert.equal((await pending).status,403);f.setVerifyHook(null);
    assert.equal((await f.run(run.id)).executionReceipt.state,action==='authorizeAI'?'not-started':'stop-requested-unconfirmed');
    assert.equal((await f.call('alice','messages',{roomId:f.team.roomId})).messages.filter(m=>m.actorType==='ai_delegate').length,0);
  }
});

test('an in-flight renewal that crosses the authoritative deadline cannot revive the expired lease',async t=>{
  const f=await fixture(t);await f.register();await f.enable();const run=await f.trigger(),job=await f.claim(),p=f.payload(job);await f.call('bob','authorizeAI',p);
  let checks=0;const entered=deferred(),release=deferred();
  f.setVerifyHook(async user=>{if(user==='bob'&&++checks===3){entered.resolve();await release.promise;}});
  const pending=f.request('bob','renewAI',p);await entered.promise;f.advance(5001);release.resolve();
  assert.equal((await pending).status,403);f.setVerifyHook(null);
  assert.equal((await f.run(run.id)).executionReceipt.state,'lease-expired-unconfirmed');
  assert.equal((await f.request('bob','authorizeAI',p)).status,403);
});

test('the server timer expires a lease without any subsequent client request',async t=>{
  const f=await fixture(t,{clock:Date.now,executionLeaseMs:35});await f.register();await f.enable();const run=await f.trigger(),job=await f.claim();await f.call('bob','authorizeAI',f.payload(job));
  await new Promise(resolve=>setTimeout(resolve,80));
  const saved=JSON.parse(await fs.readFile(path.join(f.dir,'teams.json'),'utf8')).runs.find(r=>r.id===run.id);
  assert.equal(saved.status,'lease_expired');assert.equal(saved.executionReceipt.state,'lease-expired-unconfirmed');
});

test('removing the invoking human invalidates the old audience and cancels an owner run',async t=>{
  const f=await fixture(t);await f.register();await f.enable();
  const state=await f.call('alice','state'),aliceMember=state.members.find(m=>m.accountId===state.account.id);
  const transfer=(await f.call('alice','transferAdmin',f.op({teamId:f.team.teamId,targetMemberId:f.authority.memberId,expectedRevision:state.teams[0].revision}))).result;
  const pending=await f.call('bob','state');
  await f.call('bob','acceptTransfer',f.op({transferId:transfer.transferId,expectedRevision:pending.teams[0].revision}));
  const run=await f.trigger('Invoked before requester removal'),job=await f.claim(),p=f.payload(job);await f.call('bob','authorizeAI',p);
  await f.call('bob','removeMember',f.op({teamId:f.team.teamId,memberId:aliceMember.id}));
  assert.equal((await f.request('bob','renewAI',p)).status,403);
  assert.equal((await f.request('bob','completeAI',{...p,text:'Old audience'})).status,403);
  const view=await f.call('bob','messages',{roomId:f.team.roomId}),ended=view.runs.find(r=>r.id===run.id);
  assert.equal(ended.status,'cancelled');assert.equal(ended.executionReceipt.state,'stop-requested-unconfirmed');
  assert.equal(view.messages.filter(m=>m.actorType==='ai_delegate').length,0);
  await f.call('bob','ackAIStopped',p);
});

test('joining a room cannot expand an existing Bot grant, while unchanged room consent survives',async t=>{
  const f=await fixture(t);await f.register();
  const state=await f.call('alice','state');
  const department=(await f.call('alice','createDepartment',f.op({teamId:f.team.teamId,name:'Unchanged audience',memberIds:state.members.map(m=>m.id),createGroup:true}))).result;
  await f.enable();await f.call('bob','setTakeover',f.op({roomId:department.roomId,enabled:true}));
  const old=await f.trigger('Old room context'),job=await f.claim(),p=f.payload(job);await f.call('bob','authorizeAI',p);
  const bob=f.sessions.get('bob');f.sessions.set('carol',{...bob,id:'carol',name:'Carol',email:'carol@example.test',sessionId:'carol-session'});
  const invitation=(await f.call('alice','createInvite',f.op({teamId:f.team.teamId,departmentIds:[]}))).result;
  await f.call('carol','acceptInvite',f.op({code:invitation.code}));
  const total=await f.call('bob','messages',{roomId:f.team.roomId}),unchanged=await f.call('bob','messages',{roomId:department.roomId});
  assert.equal(total.mode.enabled,false);assert.ok(total.mode.epoch>job.epoch);assert.equal(unchanged.mode.enabled,true);
  assert.equal((await f.call('carol','messages',{roomId:f.team.roomId})).mode.enabled,false,'joining does not opt in the new member Bot');
  const freshHuman=(await f.call('alice','sendMessage',f.op({roomId:f.team.roomId,text:'Visible to new member'}))).result;
  const request=f.op({roomId:f.team.roomId,targetMemberId:f.authority.memberId,triggerMessageId:freshHuman.messageId});
  for(const user of ['alice','carol'])assert.equal((await f.request(user,'requestAI',request)).body.code,'HT_AI_DISABLED','neither existing nor new members can borrow the old consent');
  assert.equal((await f.request('bob','renewAI',p)).status,403);assert.equal((await f.request('bob','completeAI',{...p,text:'Old answer for new audience'})).status,403);
  assert.equal((await f.run(old.id)).status,'cancelled');await f.call('bob','ackAIStopped',p);
  const departmentHuman=(await f.call('alice','sendMessage',f.op({roomId:department.roomId,text:'Same existing audience'}))).result;
  const departmentRun=(await f.call('alice','requestAI',f.op({roomId:department.roomId,targetMemberId:f.authority.memberId,triggerMessageId:departmentHuman.messageId}))).run;
  const departmentJob=await f.claim();assert.equal(departmentJob.runId,departmentRun.id);await f.call('bob','ackAIStopped',f.payload(departmentJob));
  await f.enable();const fresh=(await f.call('carol','requestAI',request)).run;
  assert.notEqual(fresh.id,old.id);assert.ok(fresh.epoch>old.epoch);
  assert.equal((await f.claim()).runId,fresh.id);
  assert.equal((await f.request('bob','authorizeAI',p)).status,403,'renewed sharing cannot resurrect the old claim');
});
