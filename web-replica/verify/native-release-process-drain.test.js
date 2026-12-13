'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {spawn}=require('node:child_process'),{setTimeout:wait}=require('node:timers/promises');
const fixture=path.resolve(__dirname,'../../test/fixtures/native-release-process-preload.cjs');
const {open,scope}=require(fixture);

for(const unknown of [false,true])test(unknown?
 'real Web CLI refuses release after the native task ends with an unresolved receipt':
 'real Web CLI refuses release drain on a held native turn and later closes with one durable reply',
 {timeout:28000},async t=>{
 const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'native-release-child-')));
 const home=path.join(root,'fake-home'),state=path.join(root,'candidate-state'),runtime=path.join(root,'runtime');
 for(const dir of [home,path.join(state,'native-workspace'),runtime,path.join(root,'fixture-project')])fs.mkdirSync(dir,{recursive:true,mode:0o700});
 const c=spawn(process.execPath,['-r',fixture,path.resolve(__dirname,'../bin/botstudio-web.js'),'--host','127.0.0.1',
  '--port','0','--profile','drain-native-fixture','--state-dir',state,'--no-open','--release-drain'],
  {cwd:root,env:{HOME:home,PATH:'/usr/bin:/bin',BOTSTUDIO_WEB_RUNTIME_ROOT:runtime,BOTSTUDIO_WEB_NATIVE_LANE:'1',
   FIXTURE_NATIVE_RELEASE:'1'},stdio:['ignore','pipe','pipe','ipc']});
 const receipts=[];let log='',error='',exit;
 c.stdout.on('data',x=>log+=x);c.stderr.on('data',x=>error+=x);c.on('message',m=>receipts.push(m));
 const ended=new Promise(r=>c.once('close',(code,signal)=>{exit={code,signal};r(exit);}));
 t.after(async()=>{
  // Cleanup of a synthetic child is never permission to publish a release.
  for(let i=0;i<4&&!exit;i++){c.kill('SIGTERM');await Promise.race([ended,wait(1700)]);}
  if(exit)fs.rmSync(root,{recursive:true,force:true});
 });
 async function until(fn){
  const end=Date.now()+7500;
  for(;;){
   const result=fn();if(result)return result;
   const failure=receipts.find(x=>x.event==='error');
   assert.ok(!failure&&!exit&&Date.now()<end,failure?.message||error||log||'Process did not become ready');
   await wait(15);
  }
 }
 const match=await until(()=>log.match(/listening on (http:\/\/127\.0\.0\.1:\d+) mode=ISOLATED_PROFILE profileHash=\S+ pid=(\d+)/));
 assert.equal(+match[2],c.pid);
 const secret=JSON.parse(fs.readFileSync(path.join(state,'web-secret.json'),'utf8')).secret;
 const peek=(thread,operationId)=>fetch(match[1]+'/api/v1/workspace/native-handoff',{method:'POST',
  headers:{Authorization:'Bearer '+secret,'Content-Type':'application/json'},signal:AbortSignal.timeout(2000),
  body:JSON.stringify({action:'preview',spaceId:scope.spaceId,sourceThreadId:thread,operationId})});
 c.send('start');const accepted=await until(()=>receipts.find(x=>x.event==='held'));
 assert.ok(c.kill('SIGUSR2'));await until(()=>log.includes('release-drain started'));
 const blocked=await peek(accepted.thread,'fixture-during-drain');
 assert.equal(blocked.status,503);assert.equal((await blocked.json()).code,'WEB_RELEASE_DRAINING');
 await until(()=>log.includes('release-drain refused busy'));
 assert.ok(!exit&&!log.includes('release-drain complete'));
 const resumed=await peek(accepted.thread,'fixture-after-refusal');
 assert.equal(resumed.status,200);assert.equal((await resumed.json()).preview.target,'claude');
 c.send(unknown?'uncertain':'settle');
 const terminal=await until(()=>receipts.find(x=>x.event==='settled'));
 assert.equal(terminal.calls,1);assert.equal(terminal.waitingForReview,unknown);
 assert.ok(c.kill('SIGUSR2'));
 if(unknown){
  await until(()=>log.split('release-drain refused busy').length===3);
  assert.equal((await peek(accepted.thread,'fixture-after-unknown')).status,200);
  assert.ok(!exit&&!log.includes('release-drain complete'));
  assert.ok(c.kill('SIGTERM')); // private test cleanup only; no release receipt
 }
 assert.deepEqual(await Promise.race([ended,wait(6000,null,{ref:false})]),{code:0,signal:null});
 assert.deepEqual(log.split('\n').filter(l=>l.includes('release-drain ')).map(l=>l.split('release-drain ')[1]),
  ['started','refused busy','started',unknown?'refused busy':'complete']);
 let replays=0;
 const reopened=open(state,()=>{replays++;assert.fail('Unexpected replay');});
 try{
  await reopened.service.files.ready();
  const orig=reopened.service.read(scope.spaceId,'Run',accepted.run);
  if(unknown){
   assert.equal(orig.outcomeUnknown,true);
   const pending=reopened.service.repository.listPendingOperations({spaceId:scope.spaceId}).filter(op=>op.kind==='thread-execution');
   assert.equal(pending.length,1);assert.equal(pending[0].status,'needs_review');
   // A same-id user retry is a lookup, not another dispatch.
   const retry=await reopened.service.command({...scope,action:'sendThread',threadId:accepted.thread,
     operationId:'fixture-send',text:'Synthetic request'});
   assert.equal(retry.runId,accepted.run);
  }else assert.equal(orig.status,'done');
  const persisted=reopened.service.transcripts.read({spaceId:scope.spaceId,threadId:accepted.thread}).messages;
  assert.equal(persisted.filter(x=>x.role==='bot'&&x.text==='Durable fixture answer').length,unknown?0:1,JSON.stringify(persisted));
  assert.equal(reopened.releaseIdle(),!unknown);assert.equal(replays,0);
 }finally{await reopened.close();}
});
