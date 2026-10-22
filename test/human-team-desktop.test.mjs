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
async function fixture(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'openbot-human-desktop-')),codes=[],desktops=[],modelCalls=[];
  let identity,url;
  const httpServer=http.createServer(async(req,res)=>{const chunks=[];for await(const chunk of req)chunks.push(chunk);const response=await identity.handler(new Request(url+req.url,{method:req.method,headers:req.headers,...(req.method==='GET'?{}:{body:Buffer.concat(chunks)})}));res.writeHead(response.status,Object.fromEntries(response.headers));res.end(Buffer.from(await response.arrayBuffer()));});
  await new Promise(r=>httpServer.listen(0,'127.0.0.1',r));url='http://127.0.0.1:'+httpServer.address().port;
  identity=await createIdentityService({dir:path.join(dir,'identity'),baseURL:url,secret:'isolated-test-desktop-auth-secret-long32',sendOTP:async code=>codes.push(code)});
  const bots=[{id:'writer',name:'本机编剧',privateMemory:'NEVER-COPY-THIS',messages:[{text:'PRIVATE-HISTORY'}]}];
  async function desktop(name,run){
    const model={available:id=>id==='writer',async run(input){modelCalls.push(input);if(run)return run(input);if(input.privateSuggestion)return JSON.stringify({proposals:[{name:'短剧',projectRefs:[{id:'season1',name:'第一季'}],botRefs:[{id:'writer',name:'本机编剧'}],reason:'制作短剧'}]});return '本机AI答复';},close(){}};
    const app=await createHumanTeamDesktop({dir:path.join(dir,name),encrypt:token=>Buffer.from(token).map(x=>x^85),decrypt:bytes=>Buffer.from(bytes).map(x=>x^85).toString(),getBots:()=>bots,getPrimaryBotId:()=>bots[0].id,getProjects:async()=>[{id:'season1',name:'第一季',path:'/DO-NOT-SHARE/PATH'}],model,pollMs:50});desktops.push(app);return app;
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
  const before=await a.handle('state'),proposal=(await a.handle('recommend',{teamId:team.teamId,goal:'制作自媒体素材和短剧'})).result.proposals[0];
  const call=f.modelCalls.at(-1);assert.equal(call.privateSuggestion,true);assert.equal(JSON.stringify(call.context).includes('PRIVATE-HISTORY'),false);assert.equal(JSON.stringify(call.context).includes('NEVER-COPY-THIS'),false);assert.equal(JSON.stringify(call.context).includes('DO-NOT-SHARE'),false);
  assert.equal((await a.handle('state')).departments.length,0);
  const department=(await a.handle('applyProposal',op({teamId:team.teamId,proposal,memberIds:before.members.map(m=>m.id)}))).result;
  assert.ok(department.roomId);assert.equal((await b.handle('state')).departments[0].name,'短剧');
  await assert.rejects(b.handle('applyProposal',op({teamId:team.teamId,proposal,memberIds:[]})),{code:'HT_PROPOSAL_STALE'});
  for(const action of ['authorization','principal','registerDevice','claimAI','completeAI'])await assert.rejects(a.handle(action,{}),{code:'HT_INVALID_ACTION'});
  await b.handle('bindLocalBot',{botId:'writer'});const bob=(await b.handle('state')).account;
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
  await assert.rejects(app.handle('recommend',{teamId:team.teamId,goal:'策划'}),{code:'HT_PROPOSAL_INVALID'});assert.equal((await app.handle('state')).departments.length,0);
});
