'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {createCredentialDesktopActions,readHarzvaBootstrap}=require('../src/credential-broker-desktop-actions');
const secret='b'.repeat(64);
test('only native chosen private harzva bootstrap can configure; secret never returns',async t=>{
 const dir=fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'obda-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const file=path.join(dir,'bootstrap.json');fs.writeFileSync(file,JSON.stringify({version:1,target:'harzva',adminToken:secret}),{mode:0o600});
 let configured,opened=[];const actions=createCredentialDesktopActions({getHost:()=>({configure:async data=>{configured=data;return {ok:true,configured:true,ready:false};}}),getTunnel:()=>({ensure:async()=>({runtimeAddress:'http://127.0.0.1:23456',adminSocket:'/tmp/synthetic/admin.sock'})}),chooseFile:async()=>file,openExternal:async url=>opened.push(url)});
 const result=await actions({action:'setup'});assert.equal(result.configured,true);assert.equal(configured.adminToken,secret);assert(!JSON.stringify(result).includes(secret));
 await actions({action:'openGitHub'});await actions({action:'manageGitHub'});assert.deepEqual(opened,['https://github.com/login/device','https://github.com/settings/applications']);
 for(const input of [{action:'setup',input:{path:file}},{action:'configure',input:{adminToken:secret}},{action:'openGitHub',input:{url:'http://untrusted.invalid'}},{action:'__proto__'},{action:'status',input:{token:secret}}])assert.equal((await actions(input)).code,'BROKER_INVALID');
 fs.chmodSync(file,0o644);assert.throws(()=>readHarzvaBootstrap(file),{code:'BROKER_INVALID'});fs.chmodSync(file,0o600);
 fs.writeFileSync(file,JSON.stringify({version:1,target:'wave',adminToken:secret}));assert.throws(()=>readHarzvaBootstrap(file),{code:'BROKER_INVALID'});
});
test('owner dispatch uses fixed methods and static errors; canceled setup makes no transport call',async()=>{
 let calls=[];const host={snapshot:async()=>({ok:true,configured:false}),grant:async input=>{calls.push(input);throw new Error(secret);}};
 const actions=createCredentialDesktopActions({getHost:()=>host,getTunnel:()=>{throw Error('must not call');},chooseFile:async()=>null,openExternal:async()=>{}});
 assert.equal((await actions({action:'status'})).configured,false);assert.equal((await actions({action:'setup'})).code,'BROKER_SETUP_CANCELED');
 const result=await actions({action:'grant',input:{botId:'a'}});assert.deepEqual(calls,[{botId:'a'}]);assert.deepEqual(result,{ok:false,code:'BROKER_UNAVAILABLE'});assert(!JSON.stringify(result).includes(secret));
});
