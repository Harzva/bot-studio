'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {fixture,emptyInput}=require('./desktop-plugin-fixture');
const {openDesktopPluginStore,identity}=require('../src/desktop-plugin-store');
const {launchDesktopPlugin}=require('../src/desktop-plugin-process');
async function setup(t,code,options={}) {
  const f=await fixture(t),store=await openDesktopPluginStore({home:f.home,keys:f.keys});f.cleanup.push(()=>store.close());
  const a=f.archive('1.0.0',{code,manifest:options.manifest});store.acceptCatalog(f.sign([a.release]));
  const record=await store.admit({publisher:'test-publisher',id:'example',version:'1.0.0',sourcePath:a.file});
  const failures=[],p=launchDesktopPlugin({record,epoch:1,isCurrent:()=>true,onFailure:e=>failures.push(e),startupMs:2000,shutdownMs:200,...options});
  f.cleanup.push(()=>p.stop());return {...f,store,record,p,failures};
}
const approval={scope:{bot:'owned-bot',task:'owned-task'},capabilities:['example.read']};
test('downloaded feature executes only in its child, without inherited credentials or native addons',async t=>{
  const old=process.env.OPENBOT_TEST_SECRET;process.env.OPENBOT_TEST_SECRET='do-not-forward';t.after(()=>{if(old===undefined)delete process.env.OPENBOT_TEST_SECRET;else process.env.OPENBOT_TEST_SECRET=old;});
  const f=await setup(t,`exports.createPlugin=async()=>({invoke:async()=>({pid:process.pid,secret:process.env.OPENBOT_TEST_SECRET||null,flags:process.execArgv})});`);
  const r=await f.p.invoke('example.read',{},approval);assert.equal(r.pid,f.p.pid);assert.notEqual(r.pid,process.pid);assert.equal(r.secret,null);assert(r.flags.includes('--no-addons'));
  assert.equal((await f.p.stop()).closed,true);assert.throws(()=>process.kill(r.pid,0),{code:'ESRCH'});
});
test('host scopes and typed capabilities cannot be forged by a plugin',async t=>{
  let seen;
  const f=await setup(t,`exports.createPlugin=async()=>({invoke:async(method,input,ctx)=>ctx.call('example.read',{})});`,{broker:{'example.read':{capability:'example.read',input:emptyInput,output:{type:'string'},invoke:async(input,ctx)=>{seen=ctx;return ctx.scope.bot;}}}});
  assert.equal(await f.p.invoke('example.read',{},approval),'owned-bot');assert.equal(seen.pluginId,'example');assert.equal(seen.epoch,1);
  await assert.rejects(f.p.invoke('example.read',{}, {...approval,capabilities:[]}),{code:'DESKTOP_PLUGIN_DENIED'});
  await assert.rejects(f.p.invoke('example.read',{undeclared:'x'},approval),{code:'DESKTOP_PLUGIN_INVALID'});
});
test('undeclared broker service is refused without entering privileged code',async t=>{
  let ran=false;
  const f=await setup(t,`exports.createPlugin=async()=>({invoke:async(method,input,ctx)=>ctx.call('danger.write',{})});`,{broker:{'danger.write':{capability:'danger.write',input:emptyInput,output:{type:'null'},invoke:async()=>{ran=true;return null;}}}});
  await assert.rejects(f.p.invoke('example.read',{},approval),{code:'DESKTOP_PLUGIN_DENIED'});assert.equal(ran,false);
});
test('a read contribution cannot borrow another declared capability from a broad BOT grant',async t=>{
  let ran=false;
  const f=await setup(t,`exports.createPlugin=async()=>({invoke:async(m,i,c)=>c.call('example.write',{})});`,{
    manifest:{capabilities:['example.read','example.write']},broker:{'example.write':{capability:'example.write',input:emptyInput,output:{type:'null'},invoke:async()=>{ran=true;return null;}}}
  });
  await assert.rejects(f.p.invoke('example.read',{}, {...approval,capabilities:['example.read','example.write']}),{code:'DESKTOP_PLUGIN_DENIED'});assert.equal(ran,false);
});
test('a hung worker times out, physically exits and does not replay work',async t=>{
  const f=await setup(t,`exports.createPlugin=async()=>({invoke:async()=>{while(true){}}});`);
  await assert.rejects(f.p.invoke('example.read',{}, {...approval,timeoutMs:80}),{code:'DESKTOP_PLUGIN_TIMEOUT'});
  await f.p.stop();assert.equal(f.failures.length,1);assert.throws(()=>process.kill(f.p.pid,0),{code:'ESRCH'});
  await assert.rejects(f.p.invoke('example.read',{},approval),{code:'DESKTOP_PLUGIN_DISABLED'});
});
test('cancellation closes owned native resources while another plugin stays usable',async t=>{
  let native,startedResolve;const started=new Promise(r=>startedResolve=r);
  const f=await setup(t,`exports.createPlugin=async()=>({invoke:async(method,input,ctx)=>ctx.call('example.read',{})});`,{broker:{'example.read':{capability:'example.read',input:emptyInput,output:{type:'null'},invoke:async(input,ctx)=>{
    native=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});const gone=once(native,'exit');ctx.own(async()=>{native.kill('SIGTERM');await gone;});startedResolve();
    await new Promise(resolve=>ctx.signal.addEventListener('abort',resolve,{once:true}));return null;
  }}}});
  const other=await setup(t,'exports.createPlugin=async()=>({invoke:async()=>"still-usable"});');
  const ac=new AbortController(),result=f.p.invoke('example.read',{}, {...approval,signal:ac.signal});result.catch(()=>{});await started;ac.abort();
  await assert.rejects(result,{code:'DESKTOP_PLUGIN_CANCELLED'});await f.p.stop();assert.throws(()=>process.kill(native.pid,0),{code:'ESRCH'});
  assert.equal(await other.p.invoke('example.read',{},approval),'still-usable');
});
test('a crashed worker fails its call without terminating the host',async t=>{
  const f=await setup(t,'exports.createPlugin=async()=>({invoke:async()=>process.exit(9)});');
  await assert.rejects(f.p.invoke('example.read',{},approval),{code:'DESKTOP_PLUGIN_EXIT'});await f.p.stop();assert.equal(f.failures.length,1);
});
test('graceful close reaps the worker before signalling its process group',async t=>{
  const f=await setup(t,'exports.createPlugin=async()=>({invoke:async()=>null});');
  await f.p.ready;
  const original=process.kill;let prematureTerm=0;
  process.kill=function(pid,sig){
    if(pid===-f.p.pid&&sig==='SIGTERM'){
      prematureTerm++;throw Object.assign(new Error('Darwin zombie group: kill EPERM'),{code:'EPERM'});
    }
    return original.call(process,pid,sig);
  };
  try{assert.equal((await f.p.stop()).closed,true);assert.equal(prematureTerm,0);}
  finally{process.kill=original;}
  assert.throws(()=>process.kill(f.p.pid,0),{code:'ESRCH'});
});
test('startup health failure and startup hang never admit work',async t=>{
  for(const code of ['throw new Error("bad startup");','exports.createPlugin=async()=>new Promise(()=>{});']){
    const f=await setup(t,code,{startupMs:80});await assert.rejects(f.p.ready);await f.p.stop();assert.equal(f.p.status().phase,'stopped');
  }
});
test('generation change fences late results',async t=>{
  let current=true;
  const f=await setup(t,'exports.createPlugin=async()=>({invoke:async()=>new Promise(r=>setTimeout(()=>r("late"),80))});',{isCurrent:()=>current});
  await f.p.ready;const result=f.p.invoke('example.read',{},approval);result.catch(()=>{});setTimeout(()=>current=false,20);
  await assert.rejects(result,{code:'DESKTOP_PLUGIN_CANCELLED'});await f.p.stop();
});
test('failed physical cleanup remains failed and can be retried without signalling a reused process id',async t=>{
  let attempts=0;
  const f=await setup(t,`exports.createPlugin=async()=>({invoke:async(m,i,c)=>c.call('example.read',{})});`,{broker:{'example.read':{capability:'example.read',input:emptyInput,output:{type:'null'},invoke:async(i,c)=>{c.own(()=>{if(++attempts===1)throw new Error('resource not closed');});return null;}}}});
  await f.p.invoke('example.read',{},approval);await assert.rejects(f.p.stop(),/cleanup incomplete/);assert.equal(f.p.status().phase,'stopping');assert.equal(f.p.status().resources,1);
  assert.equal((await f.p.stop()).closed,true);assert.equal(attempts,2);assert.equal(f.p.status().resources,0);
});
test('a missing worker executable reports failure and releases lifecycle handles',async t=>{
  const f=await setup(t,'exports.createPlugin=async()=>({invoke:async()=>null});',{execPath:'/definitely-missing-openbot-node'});
  await assert.rejects(f.p.ready);assert.equal((await f.p.stop()).closed,true);
});
test('a repeated broker request cannot repeat a host side effect',async t=>{
  let effects=0;
  const code=`const send=process.send.bind(process);process.send=(m,cb)=>{send(m,cb);if(m.type==='broker')send(m);};exports.createPlugin=async()=>({invoke:async(m,i,c)=>c.call('example.read',{})});`;
  const f=await setup(t,code,{broker:{'example.read':{capability:'example.read',input:emptyInput,output:{type:'null'},invoke:async()=>{effects++;return null;}}}});
  try{await f.p.invoke('example.read',{},approval);}catch{}
  // The first request may finish before duplicate IPC is consumed; neither
  // outcome permits executing its side effect twice.
  await new Promise(resolve=>setTimeout(resolve,30));await f.p.stop();assert.equal(effects,1);assert.equal(f.failures.length,1);
});
test('host permission changes reject late results even within the same plugin epoch',async t=>{
  let allowed=true;
  const f=await setup(t,'exports.createPlugin=async()=>({invoke:async()=>new Promise(r=>setTimeout(()=>r("late"),80))});');
  await f.p.ready;const p=f.p.invoke('example.read',{}, {...approval,guard(){if(!allowed)throw Object.assign(new Error('permission changed'),{code:'BOT_CHANGED'});}});p.catch(()=>{});setTimeout(()=>allowed=false,20);
  await assert.rejects(p,{code:'BOT_CHANGED'});await f.p.stop();
});
