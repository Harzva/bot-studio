'use strict';
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {test}=require('node:test');
const {drainForRelease,parseArgs}=require('../bin/botstudio-web');

test('release launcher is opt-in and a busy timeout reopens admissions without forcing a stop',async()=>{
 assert.throws(()=>parseArgs(['--release-drain']),/isolated loopback profile/);
 assert.throws(()=>parseArgs(['--release-drain','--profile','fixture','--host','0.0.0.0']),/isolated loopback profile/);
 assert.throws(()=>parseArgs(['--release-drain','--profile','fixture','--seed-from-prod']),/no seeding/);
 let tries=0,reopened=0;
 const app={async closeForRelease(){tries++;return {closed:false};},cancelReleaseDrain(){reopened++;return true;}};
 assert.equal(await drainForRelease(app,{timeoutMs:12,pollMs:2}),'busy');
 assert.ok(tries>=1);assert.equal(reopened,1);
});

test('actual release-opted CLI waits for a synthetic response to persist before exit',{timeout:12000},async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'web-safe-launcher-'));
 const home=path.join(root,'empty-home');await fs.mkdir(home,{mode:0o700});
 const runner=path.resolve(__dirname,'../bin/botstudio-web.js');
 const kids=new Set();
 t.after(async()=>{
  await Promise.all([...kids].filter(c=>c.exitCode===null&&c.signalCode===null).map(async c=>{
   const exited=once(c,'exit');c.kill('SIGKILL');await exited;
  }));
  await fs.rm(root,{recursive:true,force:true});
 });
 async function launch(){
  const child=spawn(process.execPath,[runner,'--profile','safe-launch-fixture','--host','127.0.0.1','--port','0','--no-open','--release-drain','--test-echo-llm'],
   {env:{HOME:home,PATH:'/usr/bin:/bin',BOTSTUDIO_WEB_RUNTIME_ROOT:root},stdio:['ignore','pipe','pipe']});
  kids.add(child);
  child.stderr.resume();
  let stdout='';
  const logs=new Set();
  child.stdout.on('data',data=>{stdout+=data;for(const f of logs)f();});
  const close=once(child,'close');
  async function line(pat){
   if(stdout.match(pat))return stdout.match(pat);
   let listener;
   try{return await Promise.race([new Promise(resolve=>{
    listener=()=>{const m=stdout.match(pat);if(m)resolve(m);};logs.add(listener);
   }),close.then(([code])=>{const m=stdout.match(pat);if(m)return m;throw Error('Web exited before expected output: '+code);})]);}
   finally{logs.delete(listener);}
  }
  const [,url]=await line(/listening on (http:\/\/127\.0\.0\.1:\d+) mode=ISOLATED_PROFILE/);
  const {secret}=JSON.parse(await fs.readFile(path.join(root,'state','safe-launch-fixture','web-secret.json'),'utf8'));
  function api(method,route,body){
   return fetch(url+route,{method,signal:AbortSignal.timeout(4000),headers:{Authorization:'Bearer '+secret,'Content-Type':'application/json'},
    ...(body===undefined?{}:{body:JSON.stringify(body)})});
  }
  return {child,close,line,api};
 }
 const first=await launch();
 const made=await first.api('POST','/api/v1/bots',{name:'Release Fixture'}).then(r=>r.json());
 assert.ok(made.bot?.id,JSON.stringify(made));
 const route='/api/v1/bots/'+made.bot.id;
 const chat=await first.api('POST',route+'/chat',{text:'No vendor call; local echo only'});
 assert.equal(chat.status,202);
 const {messageId}=await chat.json();
 assert.equal(first.child.kill('SIGUSR2'),true);
 await first.line(/release-drain started/);
 const rejected=await first.api('POST','/api/v1/bots',{name:'Drain Refused'});
 assert.equal(rejected.status,503);
 assert.equal((await rejected.json()).code,'WEB_RELEASE_DRAINING');
 assert.deepEqual(await first.close,[0,null]);
 assert.match((await first.line(/release-drain complete/))[0],/complete/);
 const second=await launch();
 const row=await second.api('GET',route).then(r=>r.json());
 assert.ok((row.bot?.messages??row.messages??[]).some(x=>x.id===messageId&&x.role==='assistant'));
 assert.equal(second.child.kill('SIGUSR2'),true);
 assert.deepEqual(await second.close,[0,null]);
 console.log('WEB_SAFE_LAUNCHER_RECEIPT',{refusedNewWrites:true,sameProfile:true,replyPersisted:true,releaseReceipt:true});
});
