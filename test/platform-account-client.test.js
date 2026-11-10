'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {randomBytes,createCipheriv,createDecipheriv}=require('node:crypto');
const {PlatformAccountClient,serviceUrl}=require('../src/platform-account-client');
const {createPlatformAccountServer}=require('./fixtures/platform-account-authority.cjs');
const {createPlatformAccountActions}=require('../src/platform-account-actions');
const {createPlatformSyncProjection}=require('../src/platform-sync-projection');
function encryptedFixture(){const key=randomBytes(32);return{isEncryptionAvailable:()=>true,getSelectedStorageBackend:()=> 'keychain',encryptString:s=>{const iv=randomBytes(12),c=createCipheriv('aes-256-gcm',key,iv);const bytes=Buffer.concat([c.update(s,'utf8'),c.final()]);return Buffer.concat([iv,c.getAuthTag(),bytes]);},decryptString:b=>{const c=createDecipheriv('aes-256-gcm',key,b.subarray(0,12));c.setAuthTag(b.subarray(12,28));return Buffer.concat([c.update(b.subarray(28)),c.final()]).toString('utf8');}};}
async function fixture(t){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'platform-client-'));let clock=Date.now(),profile='12345',n=0;const identities=new Map();
 const provider={beginDevice:async()=>{const deviceCode='code-'+ ++n;identities.set(deviceCode,profile);return{deviceCode,userCode:'TEST-1234',verificationUri:'https://github.com/login/device',expiresIn:900,interval:1};},pollDevice:async({deviceCode})=>({status:'authorized',accessToken:deviceCode,scopes:['read:user'],tokenType:'bearer',expiresIn:null}),identify:async({accessToken})=>({id:identities.get(accessToken),login:'fixture'+identities.get(accessToken),name:'Fixture user'})};
 const server=await createPlatformAccountServer({directory:path.join(directory,'authority'),provider,now:()=>clock});const clients=[];
 const make=(name,extra={})=>{const c=new PlatformAccountClient({directory:path.join(directory,name),url:server.url,safeStorage:encryptedFixture(),now:()=>clock,...extra});clients.push(c);return c;};
 const login=async(c,id='12345')=>{profile=id;const s=await c.start({deviceName:'Device test'});clock+=1001;return c.poll({flowId:s.flow.id});};
 t.after(async()=>{await Promise.all(clients.map(c=>c.close()));await server.close();fs.rmSync(directory,{recursive:true});});return{make,login,directory,server,advance:n=>clock+=n};
}
test('two independent profiles sync all selected categories; offline records, CAS, revoke and third account remain isolated',async t=>{
 const f=await fixture(t);let aTheme='dark',bTheme='light';
 const values=[{kind:'setting',id:'theme',payload:{key:'theme',value:aTheme}},{kind:'bot',id:'bot1',payload:{name:'示例 Bot'}},{kind:'chat',id:'chat1',payload:{title:'中文同步记录',createdAt:1}},{kind:'message',id:'msg1',payload:{chatId:'chat1',role:'user',text:'列表\n- 中文\n```js\nconst x = 1;\n```',createdAt:1}},{kind:'task',id:'task1',payload:{title:'编写报告',status:'running',createdAt:1,updatedAt:2}}];
 const a=f.make('a',{projectLocal:async({kinds})=>values.filter(r=>kinds.includes(r.kind)),applyPreference:async p=>{aTheme=p.value;values[0].payload.value=p.value;}});
 const b=f.make('b',{applyPreference:async p=>bTheme=p.value});const c=f.make('c');
 const sa=await f.login(a),sb=await f.login(b),sc=await f.login(c,'98765');assert.equal(sa.account.id,sb.account.id);assert.notEqual(sa.device.id,sb.device.id);assert.notEqual(sa.account.id,sc.account.id);
 assert.equal((await b.records({kind:'chat'})).records.length,0);await a.publishLocal({kinds:['setting','chat','task']});await b.syncNow();
 for(const kind of ['setting','bot','chat','message','task'])assert.equal((await b.records({kind})).records.length,1,kind);
 assert.equal(bTheme,'light','read-only replica must not silently overwrite local preference before opt-in');
 await b.publishLocal({kinds:['setting']});assert.equal(bTheme,'dark');
 assert.equal((await c.records({kind:'message'})).records.length,0);
 // Both clients know revision1. The later writer must show conflict, not stomp.
 await a.savePreference({key:'theme',value:'system'});await b.savePreference({key:'theme',value:'light'});
 let bs=await b.snapshot();assert.equal(bs.sync.conflicts.length,1);assert.equal(bs.sync.conflicts[0].canKeepLocal,true);
 await assert.rejects(b.savePreference({key:'theme',value:'dark'}),{code:'PLATFORM_RESOLVE_CONFLICT_FIRST'});
 await b.resolveConflict({id:bs.sync.conflicts[0].id,choice:'local'});await a.syncNow();assert.equal(aTheme,'light');
 values[4].payload={...values[4].payload,status:'completed',updatedAt:3};await a.syncNow();await b.syncNow();assert.equal((await b.records({kind:'task'})).records[0].payload.status,'completed');
 const text=fs.readFileSync(path.join(f.directory,'a','accounts.enc'),'utf8');assert.ok(!text.includes('中文同步记录'));assert.ok(!text.includes(sa.account.id));
 await a.revokeDevice({deviceId:sb.device.id});await assert.rejects(b.syncNow(),{code:'PLATFORM_SIGN_IN_REQUIRED'});assert.equal((await b.snapshot()).connected,false);await assert.rejects(b.records({kind:'chat'}),{code:'PLATFORM_SIGN_IN_REQUIRED'});
 assert.equal((await a.snapshot()).connected,true);assert.equal((await c.snapshot()).connected,true);
 const exposed=JSON.stringify(await a.snapshot());for(const key of ['token','flowProof','installationProof','deviceCode'])assert.ok(!exposed.includes(key));
});
test('publish category expands to real legacy message bodies; secrets and attachments do not leave projection',async t=>{
 const f=await fixture(t);const bot={id:'localbot',name:'Local Bot',persona:'Helpful',apiKey:'not-exported',messages:[{id:'m1',role:'user',text:'你好',ts:1,attachments:[{path:'/private/file'}]},{id:'m2',role:'bot',text:'您好',ts:2},{id:'m3',role:'bot',text:'partial',ts:3,streaming:true}]};
 const project=createPlatformSyncProjection({getState:()=>({bots:[bot]}),getAppearance:()=>({theme:'dark'}),getTasks:()=>[],getUnifiedService:()=>null});const a=f.make('a',{projectLocal:project}),b=f.make('b');await f.login(a);await f.login(b);await a.publishLocal({kinds:['setting','chat']});await b.syncNow();
 const msgs=(await b.records({kind:'message'})).records;assert.equal(msgs.length,2);assert.deepEqual(msgs.map(m=>m.payload.text),['你好','您好']);assert.equal((await b.records({kind:'bot'})).records.length,1);assert.ok(!JSON.stringify(msgs).includes('/private'));
});
test('actions never forward arbitrary methods, endpoints or authentication proof to renderer',async t=>{
 const f=await fixture(t),a=f.make('a');let opens=0;const dispatch=createPlatformAccountActions({getClient:()=>a,openExternal:async url=>{assert.equal(url,'https://github.com/login/device');opens++;}});
 for(const action of ['constructor','_http','_save','toString'])assert.equal((await dispatch({action})).ok,false);
 assert.equal((await dispatch({action:'start',input:{deviceName:'test',url:'https://other'}})).ok,false);
 const s=await dispatch({action:'start',input:{deviceName:'test'}});assert.equal(s.ok,true);assert.ok(s.status.flow.userCode);assert.ok(!JSON.stringify(s).includes('Proof'));
 assert.equal((await dispatch({action:'openGitHub',input:{flowId:s.status.flow.id}})).ok,true);assert.equal(opens,1);
 await dispatch({action:'cancel',input:{flowId:s.status.flow.id}});assert.equal((await dispatch({action:'openGitHub',input:{flowId:s.status.flow.id}})).ok,false);
});
test('transport endpoints require TLS except explicit loopback and safe storage has no plaintext fallback',async t=>{
 for(const url of ['http://192.168.1.1','http://localhost','https://user:pass@example.com','https://example.com/?token=x','https://example.com/a/../b','https://example.com/a%2fb','https://example.com/a//b','https://example.com/a?x=y'])assert.throws(()=>serviceUrl(url));
 assert.equal(serviceUrl('https://accounts.example.test'),'https://accounts.example.test');
 assert.equal(serviceUrl('https://accounts.example.test/openbot-account'),'https://accounts.example.test/openbot-account');
 const f=await fixture(t),c=f.make('unsafe',{safeStorage:{isEncryptionAvailable:()=>false}});await assert.rejects(c.start(),{code:'PLATFORM_STORAGE_UNAVAILABLE'});
});
test('logout targets the confirmed account and cannot sign out a changed active identity',async t=>{
 const f=await fixture(t);let calls=0;const c=f.make('confirmed',{fetchImpl:(url,options)=>{if(url.endsWith('/v1/session/logout'))calls++;return fetch(url,options);}});const state=await f.login(c);
 const actions=createPlatformAccountActions({getClient:()=>c,openExternal:async()=>{}});
 assert.deepEqual(await actions({action:'logout',input:{}}),{ok:false,code:'PLATFORM_INVALID_INPUT'});
 assert.equal((await actions({action:'logout',input:{accountId:'00000000-0000-0000-0000-000000000000'}})).code,'PLATFORM_ACCOUNT_CHANGED');
 assert.equal(calls,0);assert.equal((await c.snapshot()).account.id,state.account.id);
 assert.equal((await actions({action:'logout',input:{accountId:state.account.id}})).ok,true);assert.equal(calls,1);assert.equal((await c.snapshot()).connected,false);
});
test('idle sync does not repeatedly reapply appearance or trigger a device UI refresh',async t=>{
 const f=await fixture(t),applied=[];const a=f.make('a'),b=f.make('b',{applyPreference:async value=>applied.push(value.value)});await f.login(a);await a.savePreference({key:'theme',value:'dark'});await f.login(b);
 assert.deepEqual(applied,[]);await b.publishLocal({kinds:['setting']});assert.deepEqual(applied,['dark']);await b.syncNow();await b.syncNow();assert.deepEqual(applied,['dark']);
 await a.savePreference({key:'theme',value:'light'});await b.syncNow();assert.deepEqual(applied,['dark','light']);await b.syncNow();assert.deepEqual(applied,['dark','light']);
});
