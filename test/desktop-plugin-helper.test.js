'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {fixture}=require('./desktop-plugin-fixture');
const {openDesktopPluginStore,identity}=require('../src/desktop-plugin-store');
const {verifiedHelper,startDesktopNodeHelper}=require('../src/desktop-plugin-helper');
async function setup(t,code){
  const f=await fixture(t),store=await openDesktopPluginStore({home:f.home,keys:f.keys});f.cleanup.push(()=>store.close());
  const helper={id:'narration',path:'helper.mjs',sha256:crypto.createHash('sha256').update(code).digest('hex')};
  const archive=f.archive('1.0.0',{manifest:{nativeHelpers:[helper]},files:{'helper.mjs':code}});
  store.acceptCatalog(f.sign([archive.release]));await store.admit({publisher:'test-publisher',id:'example',version:'1.0.0',sourcePath:archive.file});
  const record=store.verify(identity(archive.release));
  const own=close=>{f.cleanup.push(close);return close;};return {f,record,own};
}
test('signed helper executes in a real isolated process with a scrubbed environment',async t=>{
  const s=await setup(t,`let s='';for await(const c of process.stdin)s+=c;const x=JSON.parse(s);process.stdout.write(JSON.stringify({ok:true,result:{value:x.value,pid:process.pid,hasCredential:!!process.env.OPENBOT_TEST_PRIVATE_TOKEN,args:process.execArgv}}));`);
  const old=process.env.OPENBOT_TEST_PRIVATE_TOKEN;process.env.OPENBOT_TEST_PRIVATE_TOKEN='not-forwarded';t.after(()=>{if(old===undefined)delete process.env.OPENBOT_TEST_PRIVATE_TOKEN;else process.env.OPENBOT_TEST_PRIVATE_TOKEN=old;});
  const h=startDesktopNodeHelper({...s,id:'narration',input:{value:'中文'},guard:()=>{}}),result=await h.done;
  assert.equal(result.value,'中文');assert.equal(result.hasCredential,false);assert.notEqual(result.pid,process.pid);assert.ok(result.args.includes('--no-addons'));await h.close();assert.throws(()=>process.kill(h.pid,0),{code:'ESRCH'});
});
test('helper tampering and writable generation are rejected before launch',async t=>{
  const s=await setup(t,`process.stdout.write(JSON.stringify({ok:true,result:{}}));`),file=verifiedHelper(s.record,'narration');
  fs.chmodSync(file,0o600);assert.throws(()=>verifiedHelper(s.record,'narration'),/file changed/);
  fs.writeFileSync(file,'tampered');fs.chmodSync(file,0o500);assert.throws(()=>verifiedHelper(s.record,'narration'),/digest changed/);
});
test('cancelling a helper closes its physical process group including its encoder child',async t=>{
  const s=await setup(t,`import fs from 'node:fs';import {spawn} from 'node:child_process';let s='';for await(const c of process.stdin)s+=c;const x=JSON.parse(s),c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});fs.writeFileSync(x.pidFile,String(c.pid));setInterval(()=>{},1000);`);
  const pidFile=path.join(s.f.root,'encoder-pid'),controller=new AbortController();
  const h=startDesktopNodeHelper({...s,id:'narration',input:{pidFile},signal:controller.signal,guard:()=>{}});
  for(let i=0;i<100&&!fs.existsSync(pidFile);i++)await new Promise(r=>setTimeout(r,20));assert.ok(fs.existsSync(pidFile));const pid=Number(fs.readFileSync(pidFile));
  controller.abort();await assert.rejects(h.done,{code:'DESKTOP_PLUGIN_CANCELLED'});await h.close();
  for(let i=0;i<50;i++){try{process.kill(pid,0);await new Promise(r=>setTimeout(r,20));}catch(e){assert.equal(e.code,'ESRCH');break;}}
  assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});assert.throws(()=>process.kill(h.pid,0),{code:'ESRCH'});
});
test('helper timeout does not become a completion result',async t=>{
  const s=await setup(t,`setInterval(()=>{},1000);`),h=startDesktopNodeHelper({...s,id:'narration',input:{},guard:()=>{},timeoutMs:80});
  await assert.rejects(h.done,{code:'DESKTOP_PLUGIN_TIMEOUT'});await h.close();
});
test('late helper results are fenced by the current host generation',async t=>{
  const s=await setup(t,`setTimeout(()=>process.stdout.write(JSON.stringify({ok:true,result:{done:true}})),100);`);let allowed=true;
  const h=startDesktopNodeHelper({...s,id:'narration',input:{},guard:()=>{if(!allowed)throw new Error('generation revoked');}});allowed=false;
  await assert.rejects(h.done,/generation revoked/);await h.close();
});
