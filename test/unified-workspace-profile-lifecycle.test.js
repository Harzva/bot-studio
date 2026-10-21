'use strict';
// Real owned child processes; injected spawn/ready failures and an explicit
// abrupt fixture exit. No installed App, live profile or provider is involved.
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {fork}=require('node:child_process');
const code=path.resolve(__dirname,'..');
const profile=require(path.join(code,'src/unified-workspace-profile'));
const {verifyArchive}=require(path.join(code,'src/unified-workspace-recovery'));
const childCode=`
const fs=require('node:fs'),path=require('node:path'),{DatabaseSync}=require('node:sqlite');
const code=${JSON.stringify(code)},cp=require('node:child_process');
let home=process.argv[2];const mode=process.argv[3],root=home+'.unified-recovery';let injectedChild;
const originalSpawn=cp.spawn,originalTimeout=setTimeout;
if(mode==='spawn-failure'||mode==='ready-timeout'){
 let first=true;cp.spawn=(...args)=>{if(!first)return originalSpawn(...args);first=false;
  if(mode==='spawn-failure'){const child=new(require('node:events').EventEmitter)();child.unref=()=>{};process.nextTick(()=>child.emit('error',Object.assign(new Error('fixture spawn EACCES'),{code:'EACCES'})));return child;}
  injectedChild=originalSpawn(process.execPath,['-e',"process.on('disconnect',()=>setTimeout(()=>process.exit(0),300));setInterval(()=>{},1000)"],args[2]);return injectedChild;};
 if(mode==='ready-timeout')global.setTimeout=(fn,ms,...args)=>originalTimeout(fn,ms===10000?50:ms,...args);
}
const profile=require(path.join(code,'src/unified-workspace-profile'));
const {acquireNodeInstanceLock}=require(path.join(code,'src/node-instance-lock')),{sha}=require(path.join(code,'src/unified-provenance'));
(async()=>{
 fs.mkdirSync(home,{mode:448});home=fs.realpathSync(home);fs.writeFileSync(path.join(home,'bots.json'),'ORIGINAL_BYTES',{mode:384});
 await profile.prepareUnifiedProfile({home,isBoundaryHeld:()=>true});fs.mkdirSync(path.join(home,'unified-workspace'));
 const db=new DatabaseSync(path.join(home,'unified-workspace/workspace.db'));db.exec("PRAGMA user_version=1; CREATE TABLE data(id TEXT); INSERT INTO data VALUES('fixed-id')");db.close();
 fs.mkdirSync(path.join(home,'Local Storage'));fs.writeFileSync(path.join(home,'Local Storage','fixture'),'PERSISTENT_BROWSER');
 if(mode==='crashed-helper'){
  const boot=process.platform==='darwin'?require('node:child_process').execFileSync('/usr/sbin/sysctl',['-n','kern.bootsessionuuid'],{encoding:'utf8'}).trim():fs.readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim();
  const lockHome=path.join(root,'.shutdown-fence-'+sha(boot).slice(0,32));await acquireNodeInstanceLock(lockHome);
  const meta=JSON.parse(fs.readFileSync(path.join(lockHome,'.node-instance.lock')));
  fs.writeFileSync(path.join(root,profile.PENDING),JSON.stringify({schema:'openbot.shutdown-archive/1',home,nonce:'1'.repeat(48),parent:{pid:meta.pid,started:meta.started,boot:meta.scope.boot},status:'archiving',worker:{pid:meta.pid},fixture:'explicit abrupt helper-stage exit; no system ENOSPC'}),{mode:384});
  process.exit(73);
 }
 let retryEvidence;
 if(mode==='spawn-failure'||mode==='ready-timeout'){
  let rejected;try{await profile.archiveUnifiedProfileOnClose({home,isBoundaryHeld:()=>true,afterExit:true});}catch(error){rejected=error.code;}
  if(rejected!==(mode==='spawn-failure'?'EACCES':'UW_ARCHIVE_HELPER_PENDING'))throw Error('fixture did not trigger expected failure: '+rejected);
  const first=JSON.parse(fs.readFileSync(path.join(root,profile.PENDING)));if(first.status!=='failed')throw Error('failure was not durable');
  let liveRejected=false;
  if(injectedChild){try{await profile.archiveUnifiedProfileOnClose({home,isBoundaryHeld:()=>true,afterExit:true});}catch(error){liveRejected=error.code==='UW_PROFILE_ARCHIVE_PENDING';}
   if(!liveRejected)throw Error('live old helper was not refused');injectedChild.ref();await new Promise(resolve=>injectedChild.once('exit',resolve));}
  global.setTimeout=originalTimeout;retryEvidence={rejected,oldNonce:first.nonce,liveRejected};
 }
 const queued=await profile.archiveUnifiedProfileOnClose({home,isBoundaryHeld:()=>true,afterExit:true});
 if(mode==='bad-source')fs.symlinkSync(path.join(home,'bots.json'),path.join(home,'unsafe-link'));
 if(process.send)process.send({ready:true,pid:process.pid,queued,retryEvidence});
 if(mode==='hold')await new Promise(resolve=>process.once('message',resolve));
 process.exit(0);
})().catch(error=>{console.error(error.code,error.message);process.exit(1);});
`;
async function owned(t,mode){
 const base=fs.mkdtempSync(path.join(os.tmpdir(),'openbot-exit-helper-')),home=path.join(base,'profile'),script=path.join(base,'parent.cjs');
 fs.writeFileSync(script,childCode,{mode:0o600});let stderr='';
 const child=fork(script,[home,mode],{execArgv:[],stdio:['ignore','ignore','pipe','ipc'],env:process.env});child.stderr.on('data',chunk=>stderr+=chunk);
 const exit=new Promise(resolve=>child.once('exit',(code,signal)=>resolve({code,signal})));
 const ready=mode==='crashed-helper'?Promise.resolve():new Promise((resolve,reject)=>{child.once('message',resolve);child.once('exit',code=>{if(code!==0)reject(new Error(stderr));});});
 const readyResult=await ready;
 t.after(async()=>{if(child.exitCode===null&&child.connected)child.send('exit');await exit;try{await profile.waitForProfileArchive({home,timeoutMs:5000});}catch(_){}fs.rmSync(base,{recursive:true,force:true});});
 return{base,home,child,exit,readyResult,pending:()=>JSON.parse(fs.readFileSync(path.join(home+'.unified-recovery',profile.PENDING)))};
}
test('durable lease refuses startup while the actual old parent owns the profile, then publishes after normal exit',async t=>{
 const f=await owned(t,'hold');assert.equal(f.pending().status,'waiting_for_exit');
 await assert.rejects(profile.prepareUnifiedProfile({home:f.home,isBoundaryHeld:()=>true}),{code:'UW_PROFILE_ARCHIVE_PENDING'});
 assert.equal(fs.readFileSync(path.join(f.home,'bots.json'),'utf8'),'ORIGINAL_BYTES');
 f.child.send('exit');assert.deepEqual(await f.exit,{code:0,signal:null});
 const completed=await profile.waitForProfileArchive({home:f.home});assert.equal(completed.status,'complete');
 assert((await verifyArchive({archiveDirectory:completed.archiveDirectory})).valid);
 assert.equal(fs.readFileSync(path.join(completed.archiveDirectory,'data/profile/Local Storage/fixture'),'utf8'),'PERSISTENT_BROWSER');
 assert.equal((await profile.prepareUnifiedProfile({home:f.home,isBoundaryHeld:()=>true})).status,'existing');
});
test('post-exit archive failure is durable and blocks access; next startup retries safely after the original source is repaired',async t=>{
 const f=await owned(t,'bad-source');assert.deepEqual(await f.exit,{code:0,signal:null});
 await assert.rejects(profile.waitForProfileArchive({home:f.home}),/退出归档失败/);
 assert.equal(f.pending().status,'failed');assert.equal(fs.readFileSync(path.join(f.home,'bots.json'),'utf8'),'ORIGINAL_BYTES');
 await assert.rejects(profile.prepareUnifiedProfile({home:f.home,isBoundaryHeld:()=>true}),{code:'UW_PROFILE_UNSAFE_SOURCE'});
 fs.unlinkSync(path.join(f.home,'unsafe-link'));
 assert.equal((await profile.prepareUnifiedProfile({home:f.home,isBoundaryHeld:()=>true})).status,'existing');
 assert.equal(f.pending().status,'complete');assert((await verifyArchive({archiveDirectory:f.pending().archiveDirectory})).valid);
});
test('actual abrupt owned process exit leaves stale helper lock and archiving checkpoint recoverable before any startup writer',async t=>{
 const f=await owned(t,'crashed-helper');assert.deepEqual(await f.exit,{code:73,signal:null});assert.equal(f.pending().status,'archiving');
 await assert.rejects(profile.prepareUnifiedProfile({home:f.home,isBoundaryHeld:()=>false}),{code:'HOST_WRITE_FENCE_REQUIRED'});
 const recovered=await profile.prepareUnifiedProfile({home:f.home,isBoundaryHeld:()=>true});assert.equal(recovered.status,'existing');assert.equal(f.pending().status,'complete');
 const first=f.pending().archiveDirectory;await profile.prepareUnifiedProfile({home:f.home,isBoundaryHeld:()=>true});assert.equal(f.pending().archiveDirectory,first);
});
test('a complete checkpoint cannot bypass verification of its marker and published archive',async t=>{
 const f=await owned(t,'normal');await f.exit;const completed=await profile.waitForProfileArchive({home:f.home});
 const file=path.join(completed.archiveDirectory,'data/profile/bots.json');fs.writeFileSync(file,'CORRUPTED_FIXTURE');
 await assert.rejects(profile.prepareUnifiedProfile({home:f.home,isBoundaryHeld:()=>true}),{code:'DIGEST_MISMATCH'});
 assert.equal(fs.readFileSync(path.join(f.home,'bots.json'),'utf8'),'ORIGINAL_BYTES');
});

for(const mode of ['spawn-failure','ready-timeout'])test('same parent can retry '+mode+' only after any previous owned helper has stopped',async t=>{
 const f=await owned(t,mode);assert.deepEqual(await f.exit,{code:0,signal:null});
 const completed=await profile.waitForProfileArchive({home:f.home});assert.equal(completed.status,'complete');
 assert.notEqual(completed.nonce,f.readyResult.retryEvidence.oldNonce);
 assert.equal(f.readyResult.retryEvidence.rejected,mode==='spawn-failure'?'EACCES':'UW_ARCHIVE_HELPER_PENDING');
 if(mode==='ready-timeout')assert.equal(f.readyResult.retryEvidence.liveRejected,true);
});
