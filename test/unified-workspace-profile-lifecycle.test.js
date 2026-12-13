'use strict';
// Real owned child processes; injected spawn/ready failures and an explicit
// abrupt fixture exit. No installed App, live profile or provider is involved.
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {fork}=require('node:child_process');
const code=path.resolve(__dirname,'..');
const profile=require(path.join(code,'src/unified-workspace-profile'));
const {verifyArchive}=require(path.join(code,'src/unified-workspace-recovery'));
const {atomicWrite}=require(path.join(code,'src/unified-thread-store'));
const failedFixtures=new WeakSet();
function fixtureTest(name,body){test(name,async t=>{try{await body(t);}catch(error){failedFixtures.add(t);throw error;}});}
const childCode=`
const fs=require('node:fs'),path=require('node:path'),{DatabaseSync}=require('node:sqlite');
const code=${JSON.stringify(code)},cp=require('node:child_process');
let home=process.argv[2];const mode=process.argv[3],root=home+'.unified-recovery';let injectedChild,archiveHelper;
const originalSpawn=cp.spawn,originalTimeout=setTimeout;
// A durable failed checkpoint can precede process exit. Keep that interval
// observable without changing the actual archive or any of its deadlines.
if(mode==='bad-source')cp.spawn=(exe,args,options)=>originalSpawn(exe,['--require',path.join(__dirname,'slow-exit.cjs'),...args],options);
if(mode.startsWith('disconnect-'))cp.spawn=(...args)=>{archiveHelper=originalSpawn(...args);return archiveHelper;};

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
 if(mode.startsWith('disconnect-')){archiveHelper.on('exit',(code,signal)=>process.send?.({helperExited:true,code,signal,at:Date.now()}));archiveHelper.disconnect();}
 if(process.send)process.send({ready:true,pid:process.pid,queued,retryEvidence,at:Date.now()});
 if(mode==='hold'||mode.startsWith('disconnect-'))await new Promise(resolve=>process.once('message',resolve));
 process.exit(0);
})().catch(error=>{console.error(error.code,error.message);process.exit(1);});
`;
async function owned(t,mode){
 const base=fs.mkdtempSync(path.join(os.tmpdir(),'openbot-exit-helper-')),home=path.join(base,'profile'),script=path.join(base,'parent.cjs');
 if(mode==='bad-source')fs.writeFileSync(path.join(base,'slow-exit.cjs'),`
  const fs=require('node:fs'),path=require('node:path');
  process.once('beforeExit',()=>{
   const deadline=Date.now()+10000;
   const timer=setInterval(()=>{
    if(!fs.existsSync(path.join(__dirname,'release'))&&Date.now()<deadline)return;
    clearInterval(timer);fs.writeFileSync(path.join(__dirname,'exiting'),'yes');
   },25);
  });
 `,{mode:0o600});
 fs.writeFileSync(script,childCode,{mode:0o600});let stderr='';
 const child=fork(script,[home,mode],{execArgv:[],stdio:['ignore','ignore','pipe','ipc'],env:process.env});child.stderr.on('data',chunk=>stderr+=chunk);
 const messages=[];child.on('message',value=>messages.push(value));
 const exit=new Promise(resolve=>child.once('exit',(code,signal)=>resolve({code,signal})));
 const ready=mode==='crashed-helper'?Promise.resolve():new Promise((resolve,reject)=>{child.once('message',resolve);child.once('exit',code=>{if(code!==0)reject(new Error(stderr));});});
 let readyResult;
 t.diagnostic('Owned lifecycle fixture: '+base);
 t.after(async()=>{
  if(child.exitCode===null&&child.connected)child.send('exit');const exited=await exit;let archiveError;
  try{await profile.waitForProfileArchive({home,timeoutMs:5000});}catch(error){archiveError={code:error.code,message:error.message};}
  if(failedFixtures.has(t)){
   fs.writeFileSync(path.join(base,'failure-evidence.json'),JSON.stringify({home,mode,parentPid:child.pid,readyResult,exited,archiveError,stderr},null,2),{mode:0o600});
   t.diagnostic('Failed lifecycle fixture retained: '+base);
  }else fs.rmSync(base,{recursive:true,force:true});
 });
 readyResult=await ready;
 return{base,home,child,exit,readyResult,messages,pending:()=>JSON.parse(fs.readFileSync(path.join(home+'.unified-recovery',profile.PENDING)))};
}
fixtureTest('durable lease refuses startup while the actual old parent owns the profile, then publishes after normal exit',async t=>{
 const f=await owned(t,'hold');assert.equal(f.pending().status,'waiting_for_exit');
 await assert.rejects(profile.prepareUnifiedProfile({home:f.home,isBoundaryHeld:()=>true}),{code:'UW_PROFILE_ARCHIVE_PENDING'});
 assert.equal(fs.readFileSync(path.join(f.home,'bots.json'),'utf8'),'ORIGINAL_BYTES');
 f.child.send('exit');assert.deepEqual(await f.exit,{code:0,signal:null});
 const completed=await profile.waitForProfileArchive({home:f.home});assert.equal(completed.status,'complete');
 assert((await verifyArchive({archiveDirectory:completed.archiveDirectory})).valid);
 assert.equal(fs.readFileSync(path.join(completed.archiveDirectory,'data/profile/Local Storage/fixture'),'utf8'),'PERSISTENT_BROWSER');
 assert.equal((await profile.prepareUnifiedProfile({home:f.home,isBoundaryHeld:()=>true})).status,'existing');
});
fixtureTest('post-exit archive failure is durable and blocks access; next startup retries safely after the original source is repaired',async t=>{
 const f=await owned(t,'bad-source');assert.deepEqual(await f.exit,{code:0,signal:null});
 await waitUntil(()=>f.pending().status==='failed',5000);
 assert.equal(fs.existsSync(path.join(f.base,'exiting')),false);
 assert.throws(()=>profile.preflightUnifiedProfile({home:f.home}),{code:'UW_PROFILE_ARCHIVE_PENDING'});
 try{await assert.rejects(profile.waitForProfileArchive({home:f.home,timeoutMs:150}),{code:'UW_PROFILE_ARCHIVE_PENDING'});}
 finally{fs.writeFileSync(path.join(f.base,'release'),'yes');}
 await assert.rejects(profile.waitForProfileArchive({home:f.home}),{code:'UW_PROFILE_UNSAFE_SOURCE',message:/退出归档失败/});
 assert.equal(fs.readFileSync(path.join(f.base,'exiting'),'utf8'),'yes');
 assert.equal(f.pending().status,'failed');assert.equal(fs.readFileSync(path.join(f.home,'bots.json'),'utf8'),'ORIGINAL_BYTES');
 await assert.rejects(profile.prepareUnifiedProfile({home:f.home,isBoundaryHeld:()=>true}),{code:'UW_PROFILE_UNSAFE_SOURCE'});
 fs.unlinkSync(path.join(f.home,'unsafe-link'));
 assert.equal((await profile.prepareUnifiedProfile({home:f.home,isBoundaryHeld:()=>true})).status,'existing');
 assert.equal(f.pending().status,'complete');assert((await verifyArchive({archiveDirectory:f.pending().archiveDirectory})).valid);
});
fixtureTest('actual abrupt owned process exit leaves stale helper lock and archiving checkpoint recoverable before any startup writer',async t=>{
 const f=await owned(t,'crashed-helper');assert.deepEqual(await f.exit,{code:73,signal:null});assert.equal(f.pending().status,'archiving');
 await assert.rejects(profile.prepareUnifiedProfile({home:f.home,isBoundaryHeld:()=>false}),{code:'HOST_WRITE_FENCE_REQUIRED'});
 const recovered=await profile.prepareUnifiedProfile({home:f.home,isBoundaryHeld:()=>true});assert.equal(recovered.status,'existing');assert.equal(f.pending().status,'complete');
 const first=f.pending().archiveDirectory;await profile.prepareUnifiedProfile({home:f.home,isBoundaryHeld:()=>true});assert.equal(f.pending().archiveDirectory,first);
});
fixtureTest('a complete checkpoint cannot bypass verification of its marker and published archive',async t=>{
 const f=await owned(t,'normal');await f.exit;const completed=await profile.waitForProfileArchive({home:f.home});
 const file=path.join(completed.archiveDirectory,'data/profile/bots.json');fs.writeFileSync(file,'CORRUPTED_FIXTURE');
 await assert.rejects(profile.prepareUnifiedProfile({home:f.home,isBoundaryHeld:()=>true}),{code:'DIGEST_MISMATCH'});
 assert.equal(fs.readFileSync(path.join(f.home,'bots.json'),'utf8'),'ORIGINAL_BYTES');
});

for(const mode of ['spawn-failure','ready-timeout'])fixtureTest('same parent can retry '+mode+' only after any previous owned helper has stopped',async t=>{
 const f=await owned(t,mode);assert.deepEqual(await f.exit,{code:0,signal:null});
 const completed=await profile.waitForProfileArchive({home:f.home});assert.equal(completed.status,'complete');
 assert.notEqual(completed.nonce,f.readyResult.retryEvidence.oldNonce);
 assert.equal(f.readyResult.retryEvidence.rejected,mode==='spawn-failure'?'EACCES':'UW_ARCHIVE_HELPER_PENDING');
 if(mode==='ready-timeout')assert.equal(f.readyResult.retryEvidence.liveRejected,true);
});

// The injected operation runs after the real descriptor is open and before the
// product reads its metadata. No App, helper process or mocked reader is used.
async function checkpointRead(t,kind){
 const base=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'openbot-pending-read-')));
 const home=base,root=path.join(base,'recovery'),file=path.join(root,profile.PENDING);
 fs.mkdirSync(root,{mode:0o700});
 const value={schema:'openbot.shutdown-archive/1',home,nonce:'1'.repeat(48),parent:{pid:process.pid,started:'fixture',boot:'fixture'},status:'failed',error:{code:'OLD_CHECKPOINT',message:'old'}};
 atomicWrite(file,value);
 const originalOpen=fs.openSync,observations=[],openedDescriptors=new Set();let opens=0;
 const metadata=stat=>({dev:stat.dev,ino:stat.ino,nlink:stat.nlink,mode:stat.mode,uid:stat.uid,size:stat.size});
 t.after(()=>{
  if(failedFixtures.has(t)){
   fs.writeFileSync(path.join(base,'failure-evidence.json'),JSON.stringify({home,root,file,kind,opens,observations},null,2),{mode:0o600});
   t.diagnostic('Failed checkpoint fixture retained: '+base);
  }else fs.rmSync(base,{recursive:true,force:true});
 });
 const invalidate=kind=>{
  if(kind==='symlink'){const target=path.join(root,'link-target.json');fs.renameSync(file,target);fs.symlinkSync(target,file);}
  if(kind==='hardlink')fs.linkSync(file,path.join(root,'extra-link.json'));
  if(kind==='unsafe')fs.chmodSync(file,0o644);
  if(kind==='missing')fs.unlinkSync(file);
 };
 fs.openSync=function(target,flags,...args){
  if(target!==file||typeof flags!=='number')return originalOpen.call(fs,target,flags,...args);
  opens++;
  if(opens>16)throw Object.assign(new Error('Checkpoint retry exceeded fixture safety bound'),{code:'FIXTURE_RETRY_UNBOUNDED'});
  if(opens===2&&kind.endsWith('-on-reopen'))invalidate(kind.slice(0,-10));
  const fd=originalOpen.call(fs,target,flags,...args);openedDescriptors.add(fd);
  if(opens===1||kind==='repeated'){
   const before=metadata(fs.fstatSync(fd));
   if(kind==='missing')fs.unlinkSync(file);
   else{
    atomicWrite(file,{...value,...(kind==='malformed'?{home:path.join(base,'other-profile')}:{}),error:{code:'NEW_CHECKPOINT',message:'replacement'}});
    invalidate(kind);
   }
   observations.push({before,after:metadata(fs.fstatSync(fd)),path:fs.existsSync(file)?metadata(fs.lstatSync(file)):null});
  }
  return fd;
 };
 let error,result;
 try{result=await profile.waitForProfileArchive({home,archiveRoot:root,timeoutMs:1000});}
 catch(caught){error=caught;}
 finally{fs.openSync=originalOpen;}
 for(const fd of openedDescriptors)assert.throws(()=>fs.fstatSync(fd),{code:'EBADF'},'Every checkpoint descriptor must close');
 return{error,result,opens,observations};
}
fixtureTest('checkpoint reader retries one valid atomic replacement and reads the current record',async t=>{
 const result=await checkpointRead(t,'valid');
 assert.equal(result.observations.length,1);assert.equal(result.observations[0].before.nlink,1);assert.equal(result.observations[0].after.nlink,0);
 assert.notEqual(result.observations[0].after.ino,result.observations[0].path.ino);
 assert.equal(result.error?.code,'NEW_CHECKPOINT');assert.equal(result.opens,2);
});
for(const kind of ['symlink','hardlink','unsafe','missing','repeated','malformed','symlink-on-reopen','hardlink-on-reopen','unsafe-on-reopen','missing-on-reopen'])fixtureTest('checkpoint reader rejects '+kind+' replacement instead of consuming the old record',async t=>{
 const result=await checkpointRead(t,kind);
 assert(result.error,'An unsafe or disappearing checkpoint must not become an unused profile');
 assert(['UW_PROFILE_RECOVERY_REQUIRED','ELOOP'].includes(result.error.code),'Unexpected checkpoint failure: '+result.error.code);
 assert.equal(result.result,undefined);assert(result.opens<=3,'Replacement retries must be bounded');
 if(kind==='repeated')assert.equal(result.opens,3,'Persistent valid replacements exhaust the bounded retries');
 if(kind.endsWith('-on-reopen'))assert.equal(result.opens,2,'The replacement must change after the safe-path check');
});

async function waitUntil(fn,timeoutMs){const end=Date.now()+timeoutMs;while(Date.now()<end){if(fn())return;await new Promise(resolve=>setTimeout(resolve,100));}throw Error('Timed out waiting for real helper boundary');}
fixtureTest('disconnected helper preserves the lease beyond the former 15s budget then archives only after actual parent exit',async t=>{
 const f=await owned(t,'disconnect-grace');
 await new Promise(resolve=>setTimeout(resolve,17000));
 assert.equal(f.pending().status,'waiting_for_exit','A live parent inside the accepted 45s OS exit window must keep its lease');
 assert.equal(f.messages.some(m=>m.helperExited),false);
 assert.equal(fs.readFileSync(path.join(f.home,'bots.json'),'utf8'),'ORIGINAL_BYTES');
 assert.equal(fs.readdirSync(f.home+'.unified-recovery').some(n=>n.startsWith('post-upgrade-')),false);
 await assert.rejects(profile.prepareUnifiedProfile({home:f.home,isBoundaryHeld:()=>true}),{code:'UW_PROFILE_ARCHIVE_PENDING'});
 f.child.send('exit');assert.deepEqual(await f.exit,{code:0,signal:null});
 const complete=await profile.waitForProfileArchive({home:f.home,timeoutMs:15000});assert.equal(complete.status,'complete');
 assert((await verifyArchive({archiveDirectory:complete.archiveDirectory})).valid);
});
fixtureTest('disconnected helper expires at the real finite 60s live-parent deadline and next startup recovers once',async t=>{
 const f=await owned(t,'disconnect-expire');
 await new Promise(resolve=>setTimeout(resolve,58000));
 assert.equal(f.pending().status,'waiting_for_exit');assert.equal(f.messages.some(m=>m.helperExited),false);
 await waitUntil(()=>f.messages.some(m=>m.helperExited),12000);
 const exited=f.messages.find(m=>m.helperExited),pending=f.pending();
 assert.equal(exited.code,1);assert.equal(exited.signal,null);assert.equal(pending.status,'failed');
 assert(pending.waitedMs>=60000&&pending.waitedMs<70000);assert(pending.failedAt);assert.equal(pending.parentExitWaitMs,60000);
 assert.equal(fs.readFileSync(path.join(f.home,'bots.json'),'utf8'),'ORIGINAL_BYTES');
 assert.equal(fs.readdirSync(f.home+'.unified-recovery').some(n=>n.startsWith('post-upgrade-')),false);
 await assert.rejects(profile.prepareUnifiedProfile({home:f.home,isBoundaryHeld:()=>true}),{code:'UW_PROFILE_ARCHIVE_PENDING'});
 f.child.send('exit');assert.deepEqual(await f.exit,{code:0,signal:null});
 assert.equal((await profile.prepareUnifiedProfile({home:f.home,isBoundaryHeld:()=>true})).status,'existing');
 const complete=f.pending();assert.equal(complete.status,'complete');assert((await verifyArchive({archiveDirectory:complete.archiveDirectory})).valid);
 await profile.prepareUnifiedProfile({home:f.home,isBoundaryHeld:()=>true});assert.equal(f.pending().archiveDirectory,complete.archiveDirectory);
});
