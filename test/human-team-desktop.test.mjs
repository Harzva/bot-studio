import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {createIdentityService} from '../services/team-identity/index.mjs';
import desktopModule from '../src/human-team-desktop.js';
const {createHumanTeamDesktop}=desktopModule;
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function eventually(fn){for(let i=0;i<100;i++){const result=await fn();if(result)return result;await delay(20);}assert.fail('condition not reached');}
let operations=0;
const op=value=>({...value,operationId:'desktop_'+ ++operations});
test('BotBar reads real team collaboration and binds task writes to the displayed account',async t=>{
  const f=await fixture(t),a=await f.desktop('bar-alice');
  const node=(await a.handle('startLocalNode',{identityURL:f.url})).result.nodeURL;
  await f.login(a,'bar-alice',node);const b=await f.desktop('bar-bob');await f.login(b,'bar-bob',node);
  const team=(await a.handle('createTeam',op({name:'BotBar team'}))).result;
  const invite=(await a.handle('createInvite',op({teamId:team.teamId}))).result;
  await b.handle('acceptInvite',op({code:invite.code}));
  const inbox=await a.collaborationSnapshot(),bob=(await b.collaborationSnapshot()).account;
  const target=inbox.members.find(m=>m.accountId===bob.id);
  assert.equal(inbox.taskProtocol,1);assert.equal(inbox.connection,'connected');
  const input=op({roomId:team.roomId,targetMemberId:target.id,title:'Cross-account assignment'});
  await assert.rejects(a.collaborate('assignTask',input,bob.id),{code:'HT_CANCELLED'});
  assert.equal((await b.collaborationSnapshot()).tasks.length,0);
  await a.collaborate('assignTask',input,inbox.account.id);
  const assigned=(await b.collaborationSnapshot()).tasks[0];assert.equal(assigned.assigneeAccountId,bob.id);
  assert.equal(assigned.createdBy,inbox.account.id);assert.equal(f.modelCalls.length,0);
  await b.handle('signOut');assert.equal((await b.collaborationSnapshot()).connection,'signed-out');
});
async function fixture(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'openbot-human-desktop-')),codes=[],desktops=[],modelCalls=[];
  let identity,url;
  const httpServer=http.createServer(async(req,res)=>{const chunks=[];for await(const chunk of req)chunks.push(chunk);const response=await identity.handler(new Request(url+req.url,{method:req.method,headers:req.headers,...(req.method==='GET'?{}:{body:Buffer.concat(chunks)})}));res.writeHead(response.status,Object.fromEntries(response.headers));res.end(Buffer.from(await response.arrayBuffer()));});
  await new Promise(r=>httpServer.listen(0,'127.0.0.1',r));url='http://127.0.0.1:'+httpServer.address().port;
  identity=await createIdentityService({dir:path.join(dir,'identity'),baseURL:url,secret:'isolated-test-desktop-auth-secret-long32',sendOTP:async code=>codes.push(code)});
  const bots=[{id:'writer',name:'本机编剧',privateMemory:'NEVER-COPY-THIS',messages:[{text:'PRIVATE-HISTORY'}]}];
  async function desktop(name,run){
    const model={available:id=>id==='writer',async run(input){modelCalls.push(input);if(run)return run(input);if(input.privateSuggestion)return JSON.stringify({proposals:[{name:'短剧',projectRefs:[],botRefs:JSON.parse(input.context.at(-1).content).bots.slice(0,1),reason:'制作短剧'}]});return '本机AI答复';},close(){}};
    const app=await createHumanTeamDesktop({dir:path.join(dir,name),encrypt:token=>Buffer.from(token).map(x=>x^85),decrypt:bytes=>Buffer.from(bytes).map(x=>x^85).toString(),getBots:()=>bots,getPrimaryBotId:()=>bots[0].id,getProjects:async()=>[{id:'season1',name:'第一季',path:'/DO-NOT-SHARE/PATH'}],model,pollMs:50,collectionOptions:{homes:[]}});desktops.push(app);return app;
  }
  async function login(app,name,nodeURL){await app.handle('configure',{identityURL:url,nodeURL});await app.handle('sendCode',{email:name+'@example.test'});return app.handle('signIn',{email:name+'@example.test',name,otp:codes.at(-1).otp});}
  t.after(async()=>{for(const app of [...desktops].reverse())await app.close();await new Promise(r=>httpServer.close(r));identity.close();fs.rmSync(dir,{recursive:true,force:true});});
  return {dir,url,codes,desktop,login,modelCalls};
}
test('desktop host creates real private node, three identities, approved proposals and remote local worker',async t=>{
  const f=await fixture(t),a=await f.desktop('alice'),node=(await a.handle('startLocalNode',{identityURL:f.url})).result.nodeURL;
  assert.match(node,/^http:\/\/127\.0\.0\.1:\d+$/);await f.login(a,'alice',node);
  const b=await f.desktop('bob'),c=await f.desktop('carol');await f.login(b,'bob',node);await f.login(c,'carol',node);
  const team=(await a.handle('createTeam',op({name:'工作室'}))).result;
  for(const app of [b,c]){const code=(await a.handle('createInvite',op({teamId:team.teamId,departmentIds:[]}))).result.code;await app.handle('acceptInvite',op({code}));}
  await a.handle('bindLocalBot',{teamId:team.teamId,botId:'writer'});
  const privateBot=(await a.handle('teamLocalBot',{teamId:team.teamId,action:'createBot',input:{name:'Local vertical',operationId:'local-create'}})).bot;
  await a.handle('teamLocalBot',{teamId:team.teamId,action:'publishTemplate',input:{botId:privateBot.id,expectedRevision:1,fields:{name:'Team writer',persona:'Write supplied material',skills:[],knowledge:[],requiredPermissions:[]},operationId:'local-publish'}});
  const catalog=await a.handle('catalog',{teamId:team.teamId});assert.equal(catalog.bots.length,1);assert.equal(catalog.bots[0].name,'Team writer');assert.deepEqual(catalog.projects,[]);
  const used=(await a.handle('teamLocalBot',{teamId:team.teamId,action:'instantiateTemplate',input:{templateId:catalog.bots[0].id,version:1,operationId:'use-template'}})).bot;
  const localRun=await a.handle('teamLocalBot',{teamId:team.teamId,action:'runBot',input:{botId:used.id,text:'Draft locally'}});
  assert.equal(localRun.text,'本机AI答复');assert.deepEqual(localRun.runtimeCapabilities,[]);
  const localCall=f.modelCalls.at(-1);assert.equal(localCall.teamBotId,used.id);assert.equal(localCall.teamId,team.teamId);assert.match(localCall.context[0].content,/Write supplied material/);assert.doesNotMatch(JSON.stringify(localCall),/PRIVATE-HISTORY|NEVER-COPY-THIS/);
  const before=await a.handle('state'),proposal=(await a.handle('recommend',{teamId:team.teamId,goal:'制作自媒体素材和短剧'})).result.proposals[0];
  const call=f.modelCalls.at(-1);assert.equal(call.privateSuggestion,true);assert.equal(JSON.stringify(call.context).includes('PRIVATE-HISTORY'),false);assert.equal(JSON.stringify(call.context).includes('NEVER-COPY-THIS'),false);assert.equal(JSON.stringify(call.context).includes('DO-NOT-SHARE'),false);
  assert.equal((await a.handle('state')).departments.length,0);
  const department=(await a.handle('applyProposal',op({teamId:team.teamId,proposal,memberIds:before.members.map(m=>m.id)}))).result;
  assert.ok(department.roomId);assert.equal((await b.handle('state')).departments[0].name,'短剧');
  await assert.rejects(b.handle('applyProposal',op({teamId:team.teamId,proposal,memberIds:[]})),{code:'HT_PROPOSAL_STALE'});
  for(const action of ['authorization','principal','registerDevice','claimAI','authorizeAI','renewAI','ackAIStopped','completeAI'])await assert.rejects(a.handle(action,{}),{code:'HT_INVALID_ACTION'});
  await b.handle('bindLocalBot',{teamId:team.teamId,botId:'writer'});const bob=(await b.handle('state')).account;
  await eventually(async()=>{const room=await a.handle('messages',{roomId:team.roomId});return room.members.find(m=>m.accountId===bob.id)?.mode.available;});
  await b.handle('setTakeover',op({roomId:team.roomId,enabled:true}));
  const trigger=(await a.handle('sendMessage',op({roomId:team.roomId,text:'请生成剧本建议'}))).result;
  const bm=(await a.handle('state')).members.find(m=>m.accountId===bob.id);
  await a.handle('requestAI',op({roomId:team.roomId,targetMemberId:bm.id,triggerMessageId:trigger.messageId}));
  const reply=await eventually(async()=>{const view=await a.handle('messages',{roomId:team.roomId});return view.messages.find(m=>m.actorType==='ai_delegate');});
  assert.equal(reply.text,'本机AI答复');assert.equal(reply.accountId,bob.id);
  const context=f.modelCalls.filter(x=>!x.privateSuggestion).at(-1).context;assert.equal(JSON.stringify(context).includes('PRIVATE-HISTORY'),false);
  await b.handle('sendMessage',op({roomId:team.roomId,text:'我自己补充',takeBack:true}));assert.equal((await b.handle('messages',{roomId:team.roomId})).mode.enabled,false);
  const identity=await a.client.principal(),publicState=JSON.stringify(await a.handle('status'));assert.equal(publicState.includes(identity.sessionId),false);assert.equal(publicState.includes(a.client.authorization().slice(7)),false);
});
test('invalid model references remain a private failed suggestion and cannot create departments',async t=>{
  const f=await fixture(t),app=await f.desktop('drafts',async()=>JSON.stringify({proposals:[{name:'错误',projectRefs:[{id:'other-project',name:'私密'}],botRefs:[],reason:'x'}]}));
  const node=(await app.handle('startLocalNode',{identityURL:f.url})).result.nodeURL;await f.login(app,'drafts',node);const team=(await app.handle('createTeam',op({name:'Drafts'}))).result;
  await app.handle('bindLocalBot',{teamId:team.teamId,botId:'writer'});
  await assert.rejects(app.handle('recommend',{teamId:team.teamId,goal:'策划'}),{code:'HT_PROPOSAL_INVALID'});assert.equal((await app.handle('state')).departments.length,0);
});

test('desktop quarantines account bindings and binds explicitly to each active membership',async t=>{
 const f=await fixture(t),app=await f.desktop('scope'),node=(await app.handle('startLocalNode',{identityURL:f.url})).result.nodeURL;
 await f.login(app,'scope',node);
 const a=(await app.handle('createTeam',op({name:'A'}))).result,b=(await app.handle('createTeam',op({name:'B'}))).result;
 await assert.rejects(app.handle('bindLocalBot',{botId:'writer'}),{code:'HT_INVALID_INPUT'});
 await assert.rejects(app.handle('localBots',{}),{code:'HT_INVALID_INPUT'});
 await assert.rejects(app.handle('localBots',{teamId:'team_missing'}),{code:'HT_FORBIDDEN'});
 await app.handle('bindLocalBot',{teamId:a.teamId,botId:'writer'});
 assert.equal((await app.handle('localBots',{teamId:a.teamId})).boundBotId,'writer');
 assert.equal((await app.handle('localBots',{teamId:b.teamId})).boundBotId,null);
 await app.handle('bindLocalBot',{teamId:b.teamId,botId:'writer'});
 const settings=JSON.parse(fs.readFileSync(path.join(f.dir,'scope','desktop.json'))),bindings=Object.values(settings.bindings);
 assert.equal(settings.schema,2);assert.equal(bindings.length,2);assert.notEqual(bindings[0].teamBotId,bindings[1].teamBotId);assert.notEqual(bindings[0].deviceId,bindings[1].deviceId);
});

test('legacy account binding never becomes a team binding on desktop restart',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'openbot-legacy-binding-'));fs.chmodSync(dir,0o700);
 fs.writeFileSync(path.join(dir,'desktop.json'),JSON.stringify({schema:1,localNode:null,bindings:{account_old:{botId:'writer',deviceId:'device-legacy'}}}),{mode:0o600});
 const app=await createHumanTeamDesktop({dir,getBots:()=>[],getPrimaryBotId:()=>'',model:{available:()=>true},client:{close(){}}});
 t.after(async()=>{await app.close();fs.rmSync(dir,{recursive:true,force:true});});
 const saved=JSON.parse(fs.readFileSync(path.join(dir,'desktop.json')));assert.equal(saved.schema,2);assert.deepEqual(saved.bindings,{});assert.equal(saved.legacyBindings.account_old.deviceId,'device-legacy');
});

test('signout fences execution before an offline notice can hang and does not resume polling',async t=>{
  const f=await fixture(t);let active,finish;
  const owner=await f.desktop('logout-owner',input=>{active=input;return new Promise(r=>{finish=r;});});
  const node=(await owner.handle('startLocalNode',{identityURL:f.url})).result.nodeURL;
  await f.login(owner,'logout-owner',node);const peer=await f.desktop('logout-peer');await f.login(peer,'logout-peer',node);
  const team=(await owner.handle('createTeam',op({name:'Signout scope'}))).result;
  const invite=(await owner.handle('createInvite',op({teamId:team.teamId}))).result;
  await peer.handle('acceptInvite',op({code:invite.code}));
  await owner.handle('bindLocalBot',{teamId:team.teamId,botId:'writer'});
  const state=await owner.handle('state'),member=state.members.find(m=>m.accountId===state.account.id);
  await eventually(async()=>{const r=await peer.handle('messages',{roomId:team.roomId});return r.members.find(m=>m.id===member.id)?.mode.available;});
  await owner.handle('setTakeover',op({roomId:team.roomId,enabled:true}));
  const msg=(await peer.handle('sendMessage',op({roomId:team.roomId,text:'Start the owned pending executor'}))).result;
  await peer.handle('requestAI',op({roomId:team.roomId,targetMemberId:member.id,triggerMessageId:msg.messageId}));
  await eventually(()=>active);
  await owner.handle('networkDevices');
  const network=owner.client.network.bind(owner.client);let offlineStarted=false,releaseOffline;
  const offline=new Promise(r=>{releaseOffline=r;});
  owner.client.network=(action,...args)=>{if(action==='offline'){offlineStarted=true;return offline;}return network(action,...args);};
  t.after(()=>{releaseOffline({ok:true});finish?.('late owned reply');});
  const exiting=owner.handle('signOut');
  assert.equal(active.signal.aborted,true,'local abort is synchronous before awaiting network or identity');
  await eventually(()=>offlineStarted);
  const result=await Promise.race([exiting,delay(1000).then(()=>{throw Error('signout waited for the offline notice');})]);
  assert.equal(result.signedIn,false);
  await assert.rejects(owner.handle('requestAI',{}),{code:'HT_SIGNOUT_PENDING'});
  const calls=f.modelCalls.length;await delay(120);assert.equal(f.modelCalls.length,calls);
  releaseOffline({ok:true});finish('late owned reply');
  const messages=await peer.handle('messages',{roomId:team.roomId});assert.equal(messages.messages.some(m=>m.text==='late owned reply'),false);
});
