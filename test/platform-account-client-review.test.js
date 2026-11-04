'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const crypto=require('node:crypto');
const {createPlatformAccountServer}=require('./fixtures/platform-account-authority.cjs');
const {PlatformAccountClient}=require('../src/platform-account-client');

// Independent local-only regression tests. Real HTTP/SQLite; synthetic provider
// identity and test encryption only. Never opens a real profile or provider page.
async function fixture(t){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'platform-client-review-'));
 let now=1_800_000_000_000, blocked=false, local=[], applied=[]; const requests=[],clients=new Set();
 const key=crypto.randomBytes(32);
 const safeStorage={isEncryptionAvailable:()=>true,getSelectedStorageBackend:()=> 'keychain',
  encryptString(value){const iv=crypto.randomBytes(12), c=crypto.createCipheriv('aes-256-gcm',key,iv);const body=Buffer.concat([c.update(value),c.final()]);return Buffer.concat([iv,c.getAuthTag(),body]);},
  decryptString(value){const d=crypto.createDecipheriv('aes-256-gcm',key,value.subarray(0,12));d.setAuthTag(value.subarray(12,28));return Buffer.concat([d.update(value.subarray(28)),d.final()]).toString();}};
 const provider={beginDevice:async()=>({deviceCode:'test-device-code',userCode:'ABCD-1234',verificationUri:'https://github.com/login/device',expiresIn:900,interval:1}),
  pollDevice:async()=>({status:'authorized',tokenType:'bearer',scopes:['read:user'],accessToken:'synthetic-private-access',expiresIn:null}),
  identify:async()=>({id:'12345',login:'review-user',displayName:'Review'})};
 const server=await createPlatformAccountServer({directory:path.join(dir,'authority'),provider,now:()=>now});
 let client;
 const create=(name='client')=>{const c=new PlatformAccountClient({directory:path.join(dir,name),url:server.url,safeStorage,now:()=>now,
  projectLocal:async()=>structuredClone(local),applyPreference:async p=>{applied.push(structuredClone(p));for(const row of local)if(row.kind==='setting'&&row.id===p.key)row.payload=structuredClone(p);},
  fetchImpl:async(url,options)=>{requests.push(new URL(url).pathname);if(blocked&&url.endsWith('/v1/sync/write'))throw new Error('synthetic offline');return fetch(url,options);}});clients.add(c);return c;};
 client=create();
 const login=async(target=client)=>{const s=await target.start({deviceName:'Review Mac'});now+=2000;return target.poll({flowId:s.flow.id});};
 t.after(async()=>{for(const c of clients)await c.close();await server.close();fs.rmSync(dir,{recursive:true});});
 return {get client(){return client;},login,setLocal:value=>{local=value;},setBlocked:value=>{blocked=value;},
  reopen:async()=>{await client.close();client=create();},other:()=>create('other'),applied,requests};
}
const task=status=>({kind:'task',id:'local-task',payload:{title:'Build',status,createdAt:1,updatedAt:status==='running'?2:3}});

test('a newer local task state survives a pending older upload and restart',async t=>{
 const f=await fixture(t);await f.login();f.setLocal([task('running')]);f.setBlocked(true);
 await assert.rejects(f.client.publishLocal({kinds:['task']}),{code:'PLATFORM_OFFLINE'});
 f.setLocal([task('completed')]);await f.reopen();f.setBlocked(false);
 await f.client.syncNow();await f.client.syncNow();
 assert.equal((await f.client.records({kind:'task'})).records[0].payload.status,'completed');
});

test('the last explicit offline preference survives replay and process restart',async t=>{
 const f=await fixture(t);await f.login();f.setBlocked(true);
 await assert.rejects(f.client.savePreference({key:'theme',value:'dark'}),{code:'PLATFORM_OFFLINE'});
 await assert.rejects(f.client.savePreference({key:'theme',value:'light'}),{code:'PLATFORM_OFFLINE'});
 await f.reopen();f.setBlocked(false);await f.client.syncNow();await f.client.syncNow();
 assert.equal((await f.client.records({kind:'setting'})).records[0].payload.value,'light');
});

test('re-authenticating the same installation can keep publishing its own task state',async t=>{
 const f=await fixture(t);const a=await f.login();f.setLocal([task('running')]);
 await f.client.publishLocal({kinds:['task']});await f.client.logout();const b=await f.login();
 assert.equal(a.account.id,b.account.id);f.setLocal([task('completed')]);await f.client.syncNow();
 const state=await f.client.snapshot();
 assert.equal(state.sync.conflicts.length,0,'same-installation task updates must not be permanently rejected after login');
 assert.equal((await f.client.records({kind:'task'})).records[0].payload.status,'completed');
});

test('choosing chats publishes message text, not only thread headers',async t=>{
 const f=await fixture(t);await f.login();
 const {createPlatformSyncProjection}=require('../src/platform-sync-projection');
 f.client.projectLocal=createPlatformSyncProjection({
  getState:()=>({bots:[{id:'bot-a',name:'Demo',messages:[{id:'message-a',role:'user',text:'中文消息 **Markdown**',ts:100}]}]}),
  getAppearance:()=>({theme:'dark'}),getTasks:()=>[],getUnifiedService:()=>null,
 });
 await f.client.publishLocal({kinds:['chat']});
 assert.equal((await f.client.records({kind:'chat'})).records.length,1);
 const messages=(await f.client.records({kind:'message'})).records;
 assert.equal(messages.length,1,'the chat category must include its messages');
 assert.equal(messages[0].payload.text,'中文消息 **Markdown**');
});

test('a pending conflict rejects preference edits before applying or claiming to save them',async t=>{
 const f=await fixture(t);await f.login();const other=f.other();await f.login(other);
 await other.savePreference({key:'theme',value:'dark'});
 await f.client.savePreference({key:'theme',value:'light'});
 const pending=await f.client.snapshot();assert.equal(pending.sync.conflicts.length,1);
 const count=f.applied.length;
 await assert.rejects(f.client.savePreference({key:'theme',value:'system'}),{code:'PLATFORM_RESOLVE_CONFLICT_FIRST'});
 assert.equal(f.applied.length,count,'the rejected edit must not change actual app preference');
 await f.client.resolveConflict({id:pending.sync.conflicts[0].id,choice:'local'});
 assert.equal((await f.client.records({kind:'setting'})).records[0].payload.value,'light');
});

test('logout aborts projection before any canceled upload can be sent',async t=>{
 const f=await fixture(t);await f.login();let release,entered;
 const started=new Promise(resolve=>{entered=resolve;});
 f.client.projectLocal=async()=>{entered();await new Promise(resolve=>{release=resolve;});return [task('running')];};
 const publish=f.client.publishLocal({kinds:['task']});const rejected=assert.rejects(publish,{code:'PLATFORM_CANCELED'});
 await started;const before=f.requests.filter(p=>p==='/v1/sync/write').length;
 const exit=f.client.logout();release();await rejected;const state=await exit;
 assert.equal(state.connected,false);
 assert.equal(f.requests.filter(p=>p==='/v1/sync/write').length,before);
 await assert.rejects(f.client.records({kind:'task'}),{code:'PLATFORM_SIGN_IN_REQUIRED'});
});

test('opting out pauses an unsent automatic upload across restart until the scope is re-enabled',async t=>{
 const f=await fixture(t);await f.login();f.setLocal([task('running')]);f.setBlocked(true);
 await assert.rejects(f.client.publishLocal({kinds:['task']}),{code:'PLATFORM_OFFLINE'});
 f.setBlocked(false);const before=f.requests.filter(p=>p==='/v1/sync/write').length;
 await f.client.publishLocal({kinds:[]});await f.reopen();await f.client.syncNow();
 assert.equal(f.requests.filter(p=>p==='/v1/sync/write').length,before,'paused upload must not be sent');
 assert.equal((await f.client.records({kind:'task'})).records.length,0);
 await f.client.publishLocal({kinds:['task']});
 assert.equal((await f.client.records({kind:'task'})).records[0].payload.status,'running');
});

test('a no-op manual preference cannot authorize a later automatic upload after opting out',async t=>{
 const f=await fixture(t);await f.login();
 f.setLocal([{kind:'setting',id:'theme',payload:{key:'theme',value:'dark'}}]);
 await f.client.publishLocal({kinds:['setting']});
 await f.client.savePreference({key:'theme',value:'dark'});
 f.setLocal([{kind:'setting',id:'theme',payload:{key:'theme',value:'light'}}]);f.setBlocked(true);
 await assert.rejects(f.client.syncNow(),{code:'PLATFORM_OFFLINE'});f.setBlocked(false);
 const before=f.requests.filter(p=>p==='/v1/sync/write').length;
 await f.client.publishLocal({kinds:[]});
 assert.equal(f.requests.filter(p=>p==='/v1/sync/write').length,before,'a previous no-op explicit save must not bypass the later opt-out');
 assert.equal((await f.client.records({kind:'setting'})).records[0].payload.value,'dark');
});

test('accepting remote conflict applies that value before projection and does not upload a newer unsynced local value',async t=>{
 const f=await fixture(t);await f.login();const other=f.other();await f.login(other);
 await other.savePreference({key:'theme',value:'dark'});
 f.setLocal([{kind:'setting',id:'theme',payload:{key:'theme',value:'light'}}]);
 await f.client.publishLocal({kinds:['setting']});const s=await f.client.snapshot();assert.equal(s.sync.conflicts.length,1);
 f.setLocal([{kind:'setting',id:'theme',payload:{key:'theme',value:'system'}}]);
 const before=f.requests.filter(p=>p==='/v1/sync/write').length;
 await f.client.resolveConflict({id:s.sync.conflicts[0].id,choice:'remote'});await f.client.syncNow();
 assert.equal(f.requests.filter(p=>p==='/v1/sync/write').length,before);
 assert.equal((await f.client.records({kind:'setting'})).records[0].payload.value,'dark');
 assert.deepEqual(f.applied.at(-1),{key:'theme',value:'dark'});
});
