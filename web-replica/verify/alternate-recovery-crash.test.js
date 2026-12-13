'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {fork}=require('node:child_process'),{once}=require('node:events');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const childPath=path.resolve(__dirname,'../../test/fixtures/alternate-recovery-crash-web.cjs');
const endpoint='/api/v1/fixture/alternate';

for(const moment of ['before','after']){
 test('force-killed isolated Web host reconciles alternate target '+moment+' write without replay',{timeout:15000},async t=>{
  const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'botstudio-alt-crash-')));
  const blank=path.join(root,'blank');await fs.mkdir(blank,{mode:0o700});
  const children=new Set();
  t.after(async()=>{
   await Promise.all([...children].filter(c=>c.exitCode===null&&c.signalCode===null).map(async c=>{
    const exited=once(c,'exit');c.kill('SIGKILL');await exited;
   }));
   await fs.rm(root,{force:true,recursive:true});
  });
  function launch(stage) {
   const child=fork(childPath,[root,stage],{execArgv:[],env:{HOME:blank,TMPDIR:os.tmpdir(),PATH:'/usr/bin:/bin'},
    stdio:['ignore','ignore','ignore','ipc']});
   children.add(child);
   const msgs=[];const ended=once(child,'exit');
   child.on('message',msg=>msgs.push(msg));
   async function wait(event){
    const found=msgs.find(m=>m.event===event);
    if(found)return found;
    let listener;
    try{return await Promise.race([new Promise((resolve,reject)=>{
     listener=msg=>{if(msg.event===event)resolve(msg);if(msg.event==='fixture-error')reject(Error(msg.message));};
     child.on('message',listener);
    }),ended.then(([code,sig])=>{throw Error('Fixture exited before '+event+': '+(code??sig));})]);}
    finally{child.off('message',listener);}
   }
   return {child,ended,wait};
  }
  const first=launch(moment);
  const started=await first.wait('ready');
  const {secret}=JSON.parse(await fs.readFile(path.join(root,'web-state','web-secret.json'),'utf8'));
  const api=(url,route,body,{auth=true,extra={}}={})=>fetch(url+endpoint+route,{method:body===undefined?'GET':'POST',
   signal:AbortSignal.timeout(7000),headers:{...(auth?{Authorization:'Bearer '+secret}:{}),'Content-Type':'application/json',...extra},
   ...(body===undefined?{}:{body:JSON.stringify(body)})});
  assert.equal((await api(started.url,'',undefined,{extra:{'x-openbot-codex-thread-id':'fixture'}})).status,403);
  const denied=await api(started.url,'/confirm',{confirmed:true},{auth:false});
  assert.ok([401,403].includes(denied.status));
  assert.equal((await api(started.url,'/confirm',{confirmed:true},{extra:{'x-openbot-delegation-token':'fixture'}})).status,403);
  assert.equal((await api(started.url,'/confirm',{confirmed:true,runId:'other'})).status,400);
  assert.equal((await api(started.url,'',undefined).then(r=>r.json())).status,'reserved-not-dispatched');
  const inflight=api(started.url,'/confirm',{confirmed:true}).then(()=>false,()=>true);
  const reached=await first.wait('boundary');
  assert.equal(reached.targetCalls,1);
  const secondClick=await api(started.url,'/confirm',{confirmed:true});
  assert.equal(secondClick.status,409);
  assert.equal(first.child.kill('SIGKILL'),true);
  assert.deepEqual(await first.ended,[null,'SIGKILL']);
  assert.equal(await inflight,true);
  const after=launch('reopen');
  const reopened=await after.wait('ready');
  assert.equal(reopened.profileHash,started.profileHash);
  const recovered=await api(reopened.url,'',undefined).then(r=>r.json());
  assert.equal(recovered.status,'outcome-unverified');
  assert.equal(recovered.sourceCalls,0);
  assert.equal(recovered.targetCalls,0);
  assert.equal((await api(reopened.url,'/confirm',{confirmed:true})).status,409);
  for(let i=0;i<2;i++){
   const check=await api(reopened.url,'/reconcile',{check:true}).then(r=>r.json());
   assert.equal(check.status,moment==='after'?'target-verified':'outcome-unverified');
   assert.equal(check.automaticReplay,false);
  }
  assert.equal((await api(reopened.url,'',undefined).then(r=>r.json())).targetCalls,0);
  const effects=await fs.readdir(path.join(root,'independent-target'));
  assert.equal(effects.length,moment==='after'?1:0);
  after.child.kill('SIGTERM');assert.deepEqual(await after.ended,[0,null]);
  console.log('WEB_ALT_CRASH_RECEIPT',JSON.stringify({moment,osProcessKilled:true,reopenedSameProfile:true,
   independentEffects:effects.length,replayed:0,readOnlyReconcile:true,anonymousAndDelegatedDenied:true}));
 });
}

for(const action of ['decline','approve']){
 test('isolated Chrome returns to an old confirmation after '+action+' elsewhere',{timeout:20000},async t=>{
  const {chromium}=require('playwright-core');
  const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'botstudio-alt-crash-')));
  const blank=path.join(root,'blank');await fs.mkdir(blank,{mode:0o700});
  const child=fork(childPath,[root,'browser'],{execArgv:[],env:{HOME:blank,TMPDIR:os.tmpdir(),PATH:'/usr/bin:/bin'},
   stdio:['ignore','ignore','ignore','ipc']});
  const ended=once(child,'exit');let browser;
  t.after(async()=>{
   await browser?.close();
   if(child.exitCode===null&&child.signalCode===null){child.kill('SIGTERM');await ended;}
   await fs.rm(root,{force:true,recursive:true});
  });
  const started=await Promise.race([once(child,'message').then(([msg])=>msg),ended.then(()=>{throw Error('Fixture exited');})]);
  assert.equal(started.event,'ready',JSON.stringify(started));
  const {secret}=JSON.parse(await fs.readFile(path.join(root,'web-state','web-secret.json'),'utf8'));
  const url=started.url+endpoint+'-ui';
  browser=await chromium.launch({headless:true,executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
   ignoreDefaultArgs:['--disable-back-forward-cache'],args:['--no-first-run','--disable-background-networking']});
  const ctx=await browser.newContext({extraHTTPHeaders:{Authorization:'Bearer '+secret}});
  const a=await ctx.newPage(),b=await ctx.newPage();
  for(const page of [a,b]){page.setDefaultTimeout(3500);page.setDefaultNavigationTimeout(3500);
   page.on('pageerror',err=>console.log('FIXTURE_PAGE_ERROR',String(err.message).slice(0,150)));}
  for(const response of await Promise.all([a.goto(url),b.goto(url)]))assert.equal(response.status(),200);

  const want=(page,s)=>page.waitForFunction(state=>document.querySelector('#status')?.textContent===state,s);
  await Promise.all([want(a,'reserved-not-dispatched'),want(b,'reserved-not-dispatched')]);
  await a.locator('#leave').click();
  const expected=action==='decline'?'declined':'target-verified';
  await b.locator('#'+action).click();
  await want(b,expected);
  await a.evaluate(()=>history.back());
  await a.waitForURL(url,{waitUntil:'commit'});await want(a,expected);
  assert.equal(await a.locator('#approve').isDisabled(),true);
  assert.equal(await a.locator('#decline').isDisabled(),true);
  assert.equal((await b.request.get(started.url+endpoint)).ok(),true);
  const old=await b.request.post(started.url+endpoint+'/confirm',{data:{confirmed:true}});
  assert.equal(old.status(),409);
  const backCache=await a.evaluate(()=>document.body.dataset.persisted);
  await a.reload();await want(a,expected);
  const result=await (await a.request.get(started.url+endpoint)).json();
  assert.equal(result.targetCalls,action==='decline'?0:1);
  assert.equal((await fs.readdir(path.join(root,'independent-target'))).length,result.targetCalls);
  console.log('WEB_ALT_BROWSER_RECEIPT',JSON.stringify({action,backCache,
   expected,dispatches:result.targetCalls,staleActionDenied:true}));
 });
}
