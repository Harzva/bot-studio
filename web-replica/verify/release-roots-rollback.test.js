'use strict';
const assert = require('node:assert/strict');
const {test}=require('node:test');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os');
const {createHash}=require('node:crypto');
const {setTimeout:wait}=require('node:timers/promises');

const dirs=['web-replica/bin','web-replica/server','web-replica/shared','web-replica/public','src','node','renderer','roles','vendor','services','plugins','sdk','package.json','package-lock.json','node_modules/semver'];
const hash=b=>createHash('sha256').update(b).digest('hex');
async function inventory(root){
 const entries=[];
 async function scan(rel){
  const full=path.join(root,rel), info=await fs.lstat(full);
  if (info.isDirectory()) for(const name of (await fs.readdir(full)).sort()) await scan(path.join(rel,name));
  else {assert.ok(info.isFile(),'non-regular package asset: '+rel);entries.push([rel,info.mode&0o777,hash(await fs.readFile(full))]);}
 }
 for(const rel of dirs) await scan(rel);
 return {files:entries.length,digest:hash(JSON.stringify(entries))};
}
test('two separately staged Web source releases can use and roll back the same preview profile without replay',{timeout:60000},async t=>{
 const baseline=process.env.BOTSTUDIO_REHEARSAL_OLD_SOURCE;
 assert.ok(baseline,'set BOTSTUDIO_REHEARSAL_OLD_SOURCE to the exact previous Web SOURCE checkout');
 const source=path.resolve(__dirname,'../..');
 assert.notEqual(await fs.realpath(baseline), await fs.realpath(source));
 const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'botstudio-release-roots-')));
 const children=new Set();
 t.after(async()=>{
  await Promise.all([...children].filter(c=>c.exitCode===null&&c.signalCode===null).map(async c=>{
   const exit=once(c,'exit');
   c.kill('SIGKILL');await exit;
  }));
  await fs.rm(root,{recursive:true,force:true});
 });
 const home=path.join(root,'empty-home'),profileRoot=path.join(root,'runtime'),profile='artifact-fixture',selector=path.join(root,'current');
 await fs.mkdir(home,{mode:0o700});
 const old=path.join(root,'previous'), next=path.join(root,'candidate');
 async function stage(from,to) {
  for(const rel of dirs){
   const dest=path.join(to,rel);
   await fs.mkdir(path.dirname(dest),{recursive:true});
   await fs.cp(path.join(from,rel),dest,{recursive:true,errorOnExist:true,force:false});
  }
  return inventory(to);
 }
 const oldMeta=await stage(baseline,old), nextMeta=await stage(source,next);
 assert.notEqual(oldMeta.digest,nextMeta.digest);
 async function select(to,meta){
  assert.deepEqual(await inventory(to), meta,'leave selector unchanged on file mismatch');
  const temp=selector+'.next';
  await fs.symlink(path.basename(to),temp,'dir');
  await fs.rename(temp,selector);
  assert.equal(await fs.realpath(selector),to);
 }
 function spawnWeb(expected,args=[],extra={}){
  const runner=path.join(expected,'web-replica/bin/botstudio-web.js');
  const child=spawn(process.execPath,[runner,'--profile',profile,'--host','127.0.0.1','--port','0','--no-open',...args],
   {cwd:expected,env:{HOME:home,PATH:'/usr/bin:/bin',BOTSTUDIO_WEB_RUNTIME_ROOT:profileRoot,...extra},stdio:['ignore','pipe','pipe']});
  children.add(child);
  let out='',err='';
  child.stdout.on('data',d=>{out+=d;});
  child.stderr.on('data',d=>{err+=d;});
  const close=once(child,'close').then(([code,signal])=>({code,signal,out,err}));
  async function line(re){
   for(let i=0;i<400;i++){
    const m=out.match(re);if(m)return m;
    if(child.exitCode!==null||child.signalCode!==null)throw Error('Web exited: '+(await close).err);
    await wait(20);
   }
   throw Error('Web startup or drain did not confirm within 8s');
  }
  return {child,close,line,async bound(){
    const [,url,profileHash,pid]=await line(/listening on (http:\/\/127\.0\.0\.1:\d+) mode=ISOLATED_PROFILE profileHash=(\S+) pid=(\d+)/);
    assert.equal(Number(pid),child.pid);
    return {url,profileHash};
  },async stop(release=false){
    assert.equal(child.kill(release?'SIGUSR2':'SIGTERM'),true);
    const result=await close;
    assert.equal(result.code,0,result.err);
    assert.equal(result.signal,null);
    if(release)assert.match(result.out,/release-drain complete/);
  }};
 }
 let secret;
 async function api(instance,rel,{method='GET',body,auth=true}={}){
  const r=await fetch(instance.url+rel,{signal:AbortSignal.timeout(3000),method,
   headers:{...(auth?{Authorization:'Bearer '+secret}:{}),'Content-Type':'application/json'},
   ...(body===undefined?{}:{body:JSON.stringify(body)})});
  return {status:r.status,body:await r.json()};
 }
 async function save(instance,request){
  const r=await api(instance,'/api/v1/tasks/dispatch',{method:'POST',body:request});
  assert.equal(r.status,200,JSON.stringify(r.body));
  assert.equal(r.body.deliveryMode,'preview-only');
  assert.ok(r.body.task?.id);
  return r.body;
 }
 await select(old,oldMeta);
 const first=spawnWeb(await fs.realpath(selector)), firstLive=await first.bound();
 secret=JSON.parse(await fs.readFile(path.join(profileRoot,'state',profile,'web-secret.json'),'utf8')).secret;
 const created=await api(firstLive,'/api/v1/bots',{method:'POST',body:{name:'Release Fixture'}});
 assert.equal(created.status,201,JSON.stringify(created.body));
 assert.ok(created.body.bot?.id);
 const body={bot:created.body.bot.id,workspace:path.join(root,'synthetic-workspace')};
 const original={...body,requestId:'artifact-old',text:'Original preview'};
 const after={...body,requestId:'artifact-next',text:'New preview in candidate'};
 const a=await save(firstLive,original);
 await first.stop();

 await select(next,nextMeta);
 const failed=await spawnWeb(await fs.realpath(selector),['--release-drain'],{BOTSTUDIO_WEB_NATIVE_LANE:'1'}).close;
 assert.equal(failed.code,1);
 assert.doesNotMatch(failed.out,/listening on/);
 assert.match(failed.err,/requires an explicit private owner configuration/);
 await select(old,oldMeta);
 const rescue=spawnWeb(await fs.realpath(selector)), rescueLive=await rescue.bound();
 assert.equal(rescueLive.profileHash,firstLive.profileHash);
 const originalAgain=await save(rescueLive,original);
 assert.equal(originalAgain.duplicate,true);
 assert.equal(originalAgain.task.id,a.task.id);
 await rescue.stop();

 await select(next,nextMeta);
 const candidate=spawnWeb(await fs.realpath(selector),['--release-drain','--test-echo-llm']), newLive=await candidate.bound();
 assert.equal(newLive.profileHash,firstLive.profileHash);
 const b=await save(newLive,after);
 const sent=await api(newLive,'/api/v1/bots/'+body.bot+'/chat',{method:'POST',body:{text:'Synthetic message persisted before rollback'}});
 assert.equal(sent.status,202);
 assert.ok(sent.body.messageId);
 await candidate.stop(true);
 const asset=path.join(old,'web-replica/public/index.html'), bytes=await fs.readFile(asset);
 await fs.appendFile(asset,'\n<!-- synthetic mismatch for rehearsal -->\n');
 await assert.rejects(select(old,oldMeta), /leave selector unchanged/);
 assert.equal(await fs.realpath(selector),next);
 await fs.writeFile(asset,bytes);
 await select(old,oldMeta);
 const restored=spawnWeb(await fs.realpath(selector)), live=await restored.bound();
 assert.equal(live.profileHash,firstLive.profileHash);
 const forbidden=await api(live,'/api/v1/tasks',{auth:false});
 assert.ok([401,403].includes(forbidden.status));
 const list=await api(live,'/api/v1/tasks');
 assert.equal(list.status,200);
 for(const [request,prior] of [[original,a],[after,b]]){
  assert.deepEqual(list.body.tasks.filter(row=>row.id===prior.task.id).map(row=>row.instruction),[request.text]);
  const again=await save(live,request);
  assert.equal(again.duplicate,true);assert.equal(again.task.id,prior.task.id);
 }
 const row=await api(live,'/api/v1/bots/'+body.bot);
 assert.equal((row.body.bot?.messages??row.body.messages??[]).filter(x=>x.id===sent.body.messageId&&x.role==='assistant').length,1);
 await restored.stop();
 assert.deepEqual(await inventory(old),oldMeta);
 assert.deepEqual(await inventory(next),nextMeta);
 console.log('RELEASE_ROOT_RECEIPT',JSON.stringify({oldMeta,nextMeta,isolatedProcesses:5,candidateFailedPreListen:true,
   oldDigestMismatchRejected:true,candidateDrainConfirmed:true,profileUnchanged:true,bothPreviewReceiptsDeduplicated:true,
   acceptedSyntheticReplyPreserved:true,packagedPreviewDependencies:['semver'],fullDependencyClosureTested:false,nativeSchemaDowngradeTested:false,formalRestart:false}));
});
