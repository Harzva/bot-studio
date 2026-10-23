import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {createIdentityService} from '../services/team-identity/index.mjs';
import desktopModule from '../src/human-team-desktop.js';
import fixtures from './company-collection-fixture.cjs';
const {createHumanTeamDesktop}=desktopModule,{makeCodex,sourceHashes}=fixtures;
let sequence=0;const op=v=>({...v,operationId:'collection_test_'+ ++sequence});
async function fixture(t){
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'openbot-collection-'))),home=makeCodex(dir,6),before=sourceHashes(home),codes=[],desktops=[];
  let identity,url;
  const server=http.createServer(async(req,res)=>{const chunks=[];for await(const chunk of req)chunks.push(chunk);const response=await identity.handler(new Request(url+req.url,{method:req.method,headers:req.headers,...(req.method==='GET'?{}:{body:Buffer.concat(chunks)})}));res.writeHead(response.status,Object.fromEntries(response.headers));res.end(Buffer.from(await response.arrayBuffer()));});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));url='http://127.0.0.1:'+server.address().port;
  identity=await createIdentityService({dir:path.join(dir,'identity'),baseURL:url,secret:'isolated-collection-identity-secret-32-plus',sendOTP:async c=>codes.push(c)});
  async function desktop(name,collectionOptions={}){const app=await createHumanTeamDesktop({dir:path.join(dir,name),persistSession:false,getBots:()=>collectionOptions.bots||[],getPrimaryBotId:()=>null,model:{available:()=>false,close(){}},collectionOptions:{homes:[{runtime:'codex',path:home}],pollMs:100,...collectionOptions}});desktops.push(app);return app;}
  async function login(app,name,nodeURL){await app.handle('configure',{identityURL:url,nodeURL});await app.handle('sendCode',{email:name+'@example.test'});await app.handle('signIn',{email:name+'@example.test',otp:codes.at(-1).otp,name});}
  const a=await desktop('alice'),nodeURL=(await a.handle('startLocalNode',{identityURL:url})).result.nodeURL;await login(a,'alice',nodeURL);
  const teamId=(await a.handle('createTeam',op({name:'智拓巨浪本机试点'}))).result.teamId;
  async function member(name,options){const app=await desktop(name,options);await login(app,name,nodeURL);const code=(await a.handle('createInvite',op({teamId,departmentIds:[]}))).result.code;await app.handle('acceptInvite',op({code}));return app;}
  const call=(app,action,value={})=>app.handle('collection'+action,{teamId,...value}).then(r=>r.result);
  async function selection(app){const sources=await call(app,'Sources'),sourceId=sources.sources[0].id;const projects=await call(app,'Projects',{sourceId}),projectId=projects.projects[0].id;const threads=await call(app,'Threads',{sourceId,projectId});assert.equal(threads.items.length,2);return {sourceId,threadId:threads.items[0].id};}
  async function api(app,action,value={}){const response=await fetch(nodeURL+'/api/assets/'+action,{method:'POST',headers:{authorization:app.client.authorization(),'content-type':'application/json'},body:JSON.stringify({teamId,...value})});return {status:response.status,...await response.json()};}
  t.after(async()=>{for(const app of desktops.reverse())await app.close();await new Promise(r=>server.close(r));identity.close();assert.deepEqual(sourceHashes(home),before,'source files remain byte-identical');fs.rmSync(dir,{recursive:true,force:true});});
  return {dir,home,a,teamId,nodeURL,member,call,selection,api,login,desktop};
}
test('registration, invite, native selected preview and actual server receipts share one team authority',async t=>{
  const f=await fixture(t),b=await f.member('bob'),c=await f.member('carol'),s=await f.selection(b);
  const initial=await f.call(b,'Status');assert.equal(initial.counts.total,0);assert.equal(initial.watching,false);
  const preview=await f.call(b,'Preview',{...s,visibility:'private'});
  assert.equal(preview.record.messages.length,2);assert.equal(preview.record.coverage.visibleTextOnly,true);
  assert.doesNotMatch(JSON.stringify(preview),/PRIVATE_SOURCE_CREDENTIAL|PRIVATE_AUTH_DO_NOT_READ|PRIVATE_REASONING_DO_NOT_EXPORT/);
  assert.match(JSON.stringify(preview),/redacted/);
  assert.equal((await f.api(b,'search',{query:'需求'})).records.length,0);
  await f.call(b,'Stage',{previewId:preview.previewId});assert.equal((await f.call(b,'Status')).counts.pending,1);
  assert.equal((await f.call(b,'Sync')).counts.confirmed,1);
  assert.equal((await f.api(b,'search',{query:'需求'})).records.length,1);
  assert.equal((await f.api(c,'search',{query:'需求'})).records.length,0);
  const p2=await f.call(b,'Preview',{...s,visibility:'team'});await f.call(b,'Stage',{previewId:p2.previewId});await f.call(b,'Sync');
  assert.equal((await f.api(c,'search',{query:'需求'})).records.length,1);
  const again=await f.call(b,'Preview',{...s,visibility:'team'});await f.call(b,'Stage',{previewId:again.previewId});assert.equal((await f.call(b,'Status')).counts.total,2);
  const injected=await fetch(f.nodeURL+'/api/team/createTeam',{method:'POST',headers:{authorization:b.client.authorization(),'content-type':'application/json'},body:JSON.stringify(op({name:'bypass'}))});assert.notEqual(injected.status,200);
  assert.doesNotMatch(JSON.stringify(await f.call(b,'Status')),/Bearer|sessionId|example.test|PRIVATE_/);
});
test('documents, reports, preview freshness, queue restart and explicit watch pause',async t=>{
  const f=await fixture(t),b=await f.member('bob'),s=await f.selection(b),documents=await f.call(b,'Documents',{sourceId:s.sourceId});
  assert.equal(documents.documents.length,2);
  for(const document of documents.documents){const p=await f.call(b,'Preview',{sourceId:s.sourceId,documentId:document.id});assert.doesNotMatch(JSON.stringify(p),/PRIVATE_MEMORY_CREDENTIAL/);await f.call(b,'Stage',{previewId:p.previewId});}
  const report=await f.call(b,'Report',{title:'需求核验',text:'已核对来源，等待负责人验收。',project:'样例项目',kind:'work-report'});await f.call(b,'Stage',{previewId:report.previewId});
  assert.equal((await f.call(b,'Sync')).counts.confirmed,3);
  const p=await f.call(b,'Preview',s);await f.call(b,'Stage',{previewId:p.previewId,watch:true});assert.equal((await f.call(b,'Status')).watching,true);
  await new Promise(r=>setTimeout(r,250));assert.equal((await f.call(b,'Status')).counts.confirmed,4);
  assert.equal((await f.call(b,'Pause')).watching,false);assert.equal((await f.call(b,'Status')).watchCount,0);
  await b.handle('signOut');await assert.rejects(f.call(b,'Sync'));
  await b.close();const restarted=await f.desktop('bob');await f.login(restarted,'bob',f.nodeURL);const restored=await f.call(restarted,'Status');assert.equal(restored.counts.confirmed,4);assert.equal(restored.watching,false);
  await assert.rejects(f.call(restarted,'Stage',{previewId:p.previewId}),{code:'ZW_PREVIEW_STALE'});
  await assert.rejects(f.call(restarted,'Preview',{sourceId:s.sourceId,documentId:'../../auth.json'}),{code:'ZW_DOCUMENT_STALE'});
});
test('uncertain upload recovers idempotently and removed member loses collection authority',async t=>{
  const f=await fixture(t);let drop=true;
  const b=await f.member('bob',{fetchImpl:async(url,options)=>{const response=await fetch(url,options);if(drop&&url.endsWith('/putSource')){drop=false;await response.arrayBuffer();throw Error('receipt lost after commit');}return response;}});
  const s=await f.selection(b),preview=await f.call(b,'Preview',{...s,visibility:'team'});await f.call(b,'Stage',{previewId:preview.previewId});
  const uncertain=await f.call(b,'Sync');assert.equal(uncertain.counts.unknown,1);assert.equal((await f.call(b,'Sync')).counts.confirmed,1);assert.equal((await f.api(b,'search',{query:'需求'})).records.length,1);
  const state=await b.handle('state'),member=state.members.find(m=>m.teamId===f.teamId&&m.accountId===state.account.id);
  await f.a.handle('removeMember',op({teamId:f.teamId,memberId:member.id}));await assert.rejects(f.call(b,'Sync'),{code:'ZW_FORBIDDEN'});
  assert.equal((await f.api(b,'search',{query:'需求'})).status,403);
});
test('native BOT preview is explicit, strips private fields, and refuses changed source confirmation',async t=>{
  const f=await fixture(t),bots=[{id:'brain',name:'主 BOT',persona:'PRIVATE_PERSONA',memory:{profile:'PRIVATE_MEMORY'},messages:[{id:'u1',role:'user',text:'需求说明'},{id:'a1',role:'assistant',text:'初稿'},{role:'tool',text:'PRIVATE_TOOL'}]}],b=await f.member('bob',{bots});
  const sources=await f.call(b,'Sources');assert.equal(sources.sources[0].id,'openbot-native');
  const threads=await f.call(b,'Threads',{sourceId:'openbot-native'}),selected={sourceId:'openbot-native',threadId:threads.items[0].id};
  const p=await f.call(b,'Preview',selected);assert.equal(p.record.messages.length,2);assert.doesNotMatch(JSON.stringify(p),/PRIVATE_/);assert.equal(p.record.coverage.status,'partial');
  bots[0].messages.push({id:'a2',role:'assistant',text:'修订稿'});
  await assert.rejects(f.call(b,'Stage',{previewId:p.previewId}),{code:'ZW_SOURCE_CHANGED'});assert.equal((await f.call(b,'Status')).counts.total,0);
  const fresh=await f.call(b,'Preview',selected);await f.call(b,'Stage',{previewId:fresh.previewId});assert.equal((await f.call(b,'Sync')).counts.confirmed,1);
});
