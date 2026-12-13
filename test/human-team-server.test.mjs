import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { createIdentityService } from '../services/team-identity/index.mjs';
import serverModule from '../src/human-team-server.js';
const { createHumanTeamServer } = serverModule;
const deferred = () => { let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve}; };
let operation = 0;
async function fixture(t, options={}) {
  const dir = await mkdtemp(join(tmpdir(),'openbot-human-http-'));
  const codes = [], identityRequests = [];
  let identity, identityURL;
  const authServer = createServer(async (req,res) => {
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    identityRequests.push({url:req.url,body:Buffer.concat(chunks).toString(),headers:req.headers});
    const response=await identity.handler(new Request(identityURL+req.url,{method:req.method,headers:req.headers,...(req.method==='GET'?{}:{body:Buffer.concat(chunks)})}));
    res.writeHead(response.status,Object.fromEntries(response.headers));res.end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise(r=>authServer.listen(0,'127.0.0.1',r));
  identityURL=`http://127.0.0.1:${authServer.address().port}`;
  identity=await createIdentityService({dir:join(dir,'identity'),baseURL:identityURL,secret:'test-only-private-identity-secret-at-least-32',sendOTP:async c=>{codes.push(c);}});
  const users={};
  async function authRequest(path,body,token) {return fetch(identityURL+'/api/auth'+path,{method:body?'POST':'GET',headers:{...(body?{'content-type':'application/json',origin:identityURL}:{}),...(token?{authorization:`Bearer ${token}`}:{})},...(body?{body:JSON.stringify(body)}:{})});}
  for (const name of ['alice','bob','carol']) {
    const email=name+'@example.com';
    assert.equal((await authRequest('/email-otp/send-verification-otp',{email,type:'sign-in'})).status,200);
    const response=await authRequest('/sign-in/email-otp',{email,otp:codes.at(-1).otp,name});
    assert.equal(response.status,200);const token=response.headers.get('set-auth-token');
    const principal=await identity.verify(new Headers({authorization:`Bearer ${token}`}));
    users[name]={token,principal};
  }
  const server=await createHumanTeamServer({dir:join(dir,'business'),identityURL,...options});
  t.after(async()=>{await server.close();await new Promise(r=>authServer.close(r));identity.close();await rm(dir,{recursive:true,force:true});});
  async function request(user,action,value={},extra={}) {
    const response=await fetch(server.url+'/api/human-team/'+action,{method:'POST',headers:{'content-type':'application/json',...(users[user]?{authorization:`Bearer ${users[user].token}`}:{authorization:'Bearer bogus'}),...extra},body:JSON.stringify(value)});
    return {status:response.status,body:await response.json()};
  }
  async function call(user,action,value={}) {const r=await request(user,action,value);assert.equal(r.status,200,JSON.stringify(r));return r.body;}
  function op(value={}) {return {...value,operationId:'op_'+(++operation)};}
  async function setup() {
    const team=(await call('alice','createTeam',op({name:'Studio'}))).result;
    const aliceState=await call('alice','state');
    const alice=aliceState.members[0];
    const dept=(await call('alice','createDepartment',op({teamId:team.teamId,name:'Writing',createGroup:true}))).result;
    for(const name of ['bob','carol']) {
      const invite=(await call('alice','createInvite',op({teamId:team.teamId,departmentIds:name==='bob'?[dept.departmentId]:[]}))).result;
      await call(name,'acceptInvite',op({code:invite.code}));
    }
    const state=await call('alice','state'),carol=state.members.find(m=>m.name==='carol');
    const other=(await call('alice','createDepartment',op({teamId:team.teamId,name:'Production',memberIds:[alice.id,carol.id],createGroup:true}))).result;
    return {team,dept,other,alice};
  }
  return {dir,server,users,codes,request,call,op,setup,authRequest,identityRequests};
}

test('real email identities: scopes, fresh revoked sessions, fixed JSON routes and CSRF', async t=>{
  const f=await fixture(t), {team,dept,other}=await f.setup();
  const bob=await f.call('bob','state'),carol=await f.call('carol','state');
  assert.ok(bob.rooms.some(r=>r.id===dept.roomId));assert.equal(bob.rooms.some(r=>r.id===other.roomId),false);
  assert.ok(carol.rooms.some(r=>r.id===other.roomId));assert.equal(carol.rooms.some(r=>r.id===dept.roomId),false);
  assert.equal((await f.request('carol','messages',{roomId:dept.roomId})).status,403);
  assert.equal((await f.request('bob','sendMessage',f.op({roomId:other.roomId,text:'forged'}))).status,403);
  assert.equal((await f.request('bob','createTeam',f.op({name:'CSRF'}),{origin:'https://attacker.example'})).status,403);
  assert.equal((await f.request('missing','state')).status,401);
  assert.equal((await f.request('bob','executeCode',{code:'return 1'})).status,404);
  assert.equal((await f.request('bob','state',{}, {'content-type':'text/plain'})).status,415);
  assert.equal((await f.request('bob','sendMessage',{text:'x'.repeat(65537)})).status,413);
  const marker='private-business-body-marker';
  await f.call('bob','sendMessage',f.op({roomId:team.roomId,text:marker}));
  assert.equal(f.identityRequests.some(r=>r.body.includes(marker)),false);
  const sessionChecks=f.identityRequests.filter(r=>r.url==='/api/auth/get-session');
  assert.ok(sessionChecks.length>0);assert.ok(sessionChecks.every(r=>r.body===''&&!r.headers.cookie));
  await f.authRequest('/sign-out',{},f.users.bob.token);
  assert.equal((await f.request('bob','state')).status,401);
  assert.equal((await f.request('carol','state')).status,200);
});

async function waitRun(f,roomId,id) {
  for(let i=0;i<100;i++) {const value=await f.call('bob','messages',{roomId});const run=value.runs.find(r=>r.id===id);if(run&&run.status!=='running')return value;await new Promise(r=>setTimeout(r,10));}
  assert.fail('run did not settle');
}
test('target grant, host binding, successful AI and late answer blocked after takeback/logout',async t=>{
  const f=await fixture(t),{team,alice}=await f.setup();
  let active;
  const runner=async({run,context,signal})=>{active={run,context,signal,gate:deferred()};return active.gate.promise;};
  const person=f.server.core.teamAuthority(f.users.alice.principal,{teamId:team.teamId});
  f.server.bindExecutor(f.users.alice.principal,{teamId:team.teamId,botId:person.botId},runner);
  assert.throws(()=>f.server.bindExecutor(f.users.bob.principal,{teamId:team.teamId,botId:person.botId},runner),/HT_EXECUTOR_INVALID/);
  await f.call('alice','setTakeover',f.op({roomId:team.roomId,enabled:true}));
  async function trigger(text) {
    const human=await f.call('bob','sendMessage',f.op({roomId:team.roomId,text}));
    const request={roomId:team.roomId,targetMemberId:alice.id,triggerMessageId:human.result.messageId,operationId:'trigger_'+(++operation)};
    const result=await f.call('bob','requestAI',request);
    for(let i=0;i<100&&!active;i++)await new Promise(r=>setTimeout(r,5));
    assert.ok(active);return {result,request};
  }
  let first=await trigger('hello delegated Alice');
  assert.equal('sessionId' in first.result.run,false);assert.equal('audience' in first.result.run,false);
  assert.equal(active.run.accountId,person.accountId);assert.ok(active.context.some(m=>m.content.includes('hello delegated Alice')));
  const duplicate=await f.call('bob','requestAI',first.request);assert.equal(duplicate.duplicate,true);
  active.gate.resolve('Alice delegated answer');
  let result=await waitRun(f,team.roomId,first.result.run.id);
  assert.ok(result.messages.some(m=>m.actorType==='ai_delegate'&&m.text==='Alice delegated answer'));
  active=null;
  const late=await trigger('answer after takeover');const lateActive=active;
  await f.call('alice','sendMessage',f.op({roomId:team.roomId,text:'I am back',takeBack:true}));
  assert.equal(lateActive.signal.aborted,true);lateActive.gate.resolve('must never publish after takeback');
  result=await waitRun(f,team.roomId,late.result.run.id);assert.equal(result.messages.some(m=>m.text.includes('must never publish')),false);
  await f.call('alice','setTakeover',f.op({roomId:team.roomId,enabled:true}));active=null;
  const loggedOut=await trigger('answer after logout');
  await f.authRequest('/sign-out',{},f.users.alice.token);active.gate.resolve('must never publish after logout');
  result=await waitRun(f,team.roomId,loggedOut.result.run.id);assert.equal(result.messages.some(m=>m.text.includes('must never publish')),false);
  assert.equal((await f.request('alice','state')).status,401);
});

test('remote members without bound executor stay unavailable',async t=>{
  const f=await fixture(t),{team,alice}=await f.setup();
  await f.call('alice','setTakeover',f.op({roomId:team.roomId,enabled:true}));
  const human=await f.call('bob','sendMessage',f.op({roomId:team.roomId,text:'please answer'}));
  const response=await f.request('bob','requestAI',{roomId:team.roomId,targetMemberId:alice.id,triggerMessageId:human.result.messageId,operationId:'unavailable'});
  assert.equal(response.body.error,'HT_EXECUTOR_UNAVAILABLE');
  assert.equal((await f.call('bob','messages',{roomId:team.roomId})).members.find(m=>m.id===alice.id).mode.available,false);
});

test('remote devices: own grant session, one claim, cross-account denial and stale completion',async t=>{
  const f=await fixture(t),{team,alice}=await f.setup();
  await f.authRequest('/email-otp/send-verification-otp',{email:'alice@example.com',type:'sign-in'});
  const secondLogin=await f.authRequest('/sign-in/email-otp',{email:'alice@example.com',otp:f.codes.at(-1).otp});
  assert.equal(secondLogin.status,200);f.users.alice2={token:secondLogin.headers.get('set-auth-token')};
  for(const [user,deviceId] of [['alice','device-alice1'],['alice','device-alice-alt'],['alice2','device-alice2'],['bob','device-bob']])await f.call(user,'registerDevice',{teamId:team.teamId,deviceId,executionProtocol:2});
  await f.call('alice','setTakeover',f.op({roomId:team.roomId,enabled:true}));
  async function trigger(text){const m=await f.call('bob','sendMessage',f.op({roomId:team.roomId,text}));return f.call('bob','requestAI',{roomId:team.roomId,targetMemberId:alice.id,triggerMessageId:m.result.messageId,operationId:'remote_'+(++operation)});}
  await trigger('remote first');
  assert.equal((await f.call('bob','claimAI',{teamId:team.teamId,deviceId:'device-bob'})).job,null);
  assert.equal((await f.call('alice2','claimAI',{teamId:team.teamId,deviceId:'device-alice2'})).job,null);
  const claims=await Promise.all(['device-alice1','device-alice-alt'].map(deviceId=>f.call('alice','claimAI',{teamId:team.teamId,deviceId}).then(result=>({deviceId,...result}))));
  assert.equal(claims.filter(x=>x.job).length,1);
  const winner=claims.find(x=>x.job);assert.ok(winner.job.instanceId);assert.equal(JSON.stringify(winner).includes(f.users.alice.token),false);
  assert.equal((await f.request('bob','completeAI',{teamId:team.teamId,deviceId:'device-bob',...winner.job,text:'forged'})).status,400, 'unsupported context fields rejected');
  const claim={teamId:team.teamId,deviceId:winner.deviceId,runId:winner.job.runId,claimNonce:winner.job.claimNonce,epoch:winner.job.epoch},payload={...claim,text:'real remote answer'};
  assert.equal((await f.request('bob','completeAI',{...payload,deviceId:'device-bob'})).status,403);
  assert.equal((await f.request('alice2','completeAI',{...payload,deviceId:'device-alice2'})).status,403);
  await f.call('alice','authorizeAI',claim);
  assert.equal((await f.call('alice','completeAI',payload)).ok,true);
  assert.equal((await f.request('alice','completeAI',payload)).status,403);
  await trigger('remote late takeback');const late=(await f.call('alice','claimAI',{teamId:team.teamId,deviceId:'device-alice1'})).job;
  await f.call('alice','sendMessage',f.op({roomId:team.roomId,text:'back now',takeBack:true}));
  assert.equal((await f.request('alice','completeAI',{teamId:team.teamId,deviceId:'device-alice1',runId:late.runId,claimNonce:late.claimNonce,epoch:late.epoch,text:'late forbidden answer'})).status,403);
  await f.call('alice','setTakeover',f.op({roomId:team.roomId,enabled:true}));await trigger('remote late logout');const revoked=(await f.call('alice','claimAI',{teamId:team.teamId,deviceId:'device-alice1'})).job;
  await f.authRequest('/sign-out',{},f.users.alice.token);
  assert.equal((await f.request('alice','completeAI',{teamId:team.teamId,deviceId:'device-alice1',runId:revoked.runId,claimNonce:revoked.claimNonce,epoch:revoked.epoch,text:'logged-out forbidden answer'})).status,401);
  const messages=(await f.call('bob','messages',{roomId:team.roomId})).messages;
  assert.equal(messages.filter(m=>m.actorType==='ai_delegate').length,1);
  assert.equal(messages.some(m=>m.text.includes('forbidden answer')),false);
});

test('same human devices and executor binding require the selected team and membership Bot',async t=>{
 const f=await fixture(t),one=(await f.call('alice','createTeam',f.op({name:'A'}))).result,two=(await f.call('alice','createTeam',f.op({name:'B'}))).result;
 const a=f.server.core.teamAuthority(f.users.alice.principal,{teamId:one.teamId}),b=f.server.core.teamAuthority(f.users.alice.principal,{teamId:two.teamId});
 assert.notEqual(a.botId,b.botId);
 assert.throws(()=>f.server.bindExecutor(f.users.alice.principal,{teamId:two.teamId,botId:a.botId},async()=>''),{code:'HT_EXECUTOR_INVALID'});
 assert.equal((await f.request('alice','registerDevice',{deviceId:'device-same'})).status,400);
 assert.equal((await f.request('bob','registerDevice',{teamId:one.teamId,deviceId:'device-same'})).status,403);
 await f.call('alice','registerDevice',{teamId:one.teamId,deviceId:'device-same',executionProtocol:2});
 await f.call('alice','registerDevice',{teamId:two.teamId,deviceId:'device-same',executionProtocol:2});
 await f.call('alice','setTakeover',f.op({roomId:one.roomId,enabled:true}));
 const trigger=(await f.call('alice','sendMessage',f.op({roomId:one.roomId,text:'team A',takeBack:true}))).result;
 await f.call('alice','setTakeover',f.op({roomId:one.roomId,enabled:true}));
 await f.call('alice','requestAI',f.op({roomId:one.roomId,targetMemberId:a.memberId,triggerMessageId:trigger.messageId}));
 assert.equal((await f.call('alice','claimAI',{teamId:two.teamId,deviceId:'device-same'})).job,null);
 const job=(await f.call('alice','claimAI',{teamId:one.teamId,deviceId:'device-same'})).job;
 assert.equal(job.botId,a.botId);assert.equal(job.teamId,one.teamId);
 const claim={deviceId:'device-same',runId:job.runId,claimNonce:job.claimNonce,epoch:job.epoch},completion={...claim,text:'answer'};
 assert.equal((await f.request('alice','completeAI',{...completion,teamId:two.teamId})).status,403);
 await f.call('alice','authorizeAI',{...claim,teamId:one.teamId});
 assert.equal((await f.call('alice','completeAI',{...completion,teamId:one.teamId})).ok,true);
});

test('real BetterAuth requester logout stops another owner executor and relogin never revives the old run',async t=>{
  const f=await fixture(t),{team,alice}=await f.setup();
  await f.call('alice','registerDevice',{teamId:team.teamId,deviceId:'device-owner-v2',executionProtocol:2});
  await f.call('alice','setTakeover',f.op({roomId:team.roomId,enabled:true}));
  const trigger=(await f.call('bob','sendMessage',f.op({roomId:team.roomId,text:'Run while my caller session is valid'}))).result;
  const input=f.op({roomId:team.roomId,targetMemberId:alice.id,triggerMessageId:trigger.messageId}),begun=await f.call('bob','requestAI',input);
  const job=(await f.call('alice','claimAI',{teamId:team.teamId,deviceId:'device-owner-v2'})).job;
  const claim={teamId:team.teamId,deviceId:job.deviceId,runId:job.runId,claimNonce:job.claimNonce,epoch:job.epoch};
  await f.call('alice','authorizeAI',claim);
  assert.equal((await f.authRequest('/sign-out',{},f.users.bob.token)).status,200);
  const renewal=await f.request('alice','renewAI',claim);assert.equal(renewal.status,403);assert.equal(renewal.body.code,'HT_AI_REQUESTER_REVOKED');
  assert.equal((await f.request('alice','completeAI',{...claim,text:'Never publish after caller logout'})).status,403);
  await f.call('alice','ackAIStopped',claim);
  await f.authRequest('/email-otp/send-verification-otp',{email:'bob@example.com',type:'sign-in'});
  const login=await f.authRequest('/sign-in/email-otp',{email:'bob@example.com',otp:f.codes.at(-1).otp});assert.equal(login.status,200);
  f.users.bob2={token:login.headers.get('set-auth-token')};
  const duplicate=await f.call('bob2','requestAI',input);assert.equal(duplicate.duplicate,true);assert.equal(duplicate.run.status,'cancelled');
  assert.equal((await f.call('alice','claimAI',{teamId:team.teamId,deviceId:'device-owner-v2'})).job,null);
  assert.equal((await f.request('alice','renewAI',claim)).status,403);
  const view=await f.call('bob2','messages',{roomId:team.roomId});
  for(const run of [begun.run,duplicate.run,...view.runs]){assert.equal('sessionId' in run,false);assert.equal('requesterSessionId' in run,false);}
  assert.equal(JSON.stringify(view).includes(f.users.alice.principal.sessionId),false);assert.equal(JSON.stringify(view).includes(f.users.bob.principal.sessionId),false);
  assert.equal(view.messages.filter(m=>m.actorType==='ai_delegate').length,0);
  const store=await readFile(join(f.dir,'business','teams.json'),'utf8');
  for(const user of Object.values(f.users))assert.equal(store.includes(user.token),false,'bearer credentials never enter the persisted run');
  const freshTrigger=(await f.call('bob2','sendMessage',f.op({roomId:team.roomId,text:'A new request from the new session'}))).result;
  const fresh=(await f.call('bob2','requestAI',f.op({roomId:team.roomId,targetMemberId:alice.id,triggerMessageId:freshTrigger.messageId}))).run;assert.notEqual(fresh.id,begun.run.id);
  const next=(await f.call('alice','claimAI',{teamId:team.teamId,deviceId:'device-owner-v2'})).job;
  const nextClaim={teamId:team.teamId,deviceId:next.deviceId,runId:next.runId,claimNonce:next.claimNonce,epoch:next.epoch};
  await f.call('alice','authorizeAI',nextClaim);assert.equal((await f.call('alice','completeAI',{...nextClaim,text:'New session, new authorized run'})).ok,true);
});
