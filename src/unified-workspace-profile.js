'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { openSqliteReader } = require('./unified-sqlite-reader');
const { createWorkspaceArchive, verifyArchive, readArchiveFile } = require('./unified-workspace-recovery');
const { atomicWrite } = require('./unified-thread-store');
const { sha } = require('./unified-provenance');
const { spawn, execFileSync } = require('node:child_process');
const { acquireNodeInstanceLock } = require('./node-instance-lock');
const backupLocation = require('./unified-backup-location');
const owners = require('./profile-owner-integrity');
const MARKER = '.unified-workspace-profile.json';
const PENDING = 'shutdown-pending.json';
// A disconnected IPC channel precedes actual OS death on Electron. Allow the
// accepted 45s exit window plus 15s coordination margin, without admitting any
// archive writer while the same boot/PID/start identity remains alive.
const PARENT_EXIT_WAIT_MS = 60000;
const shutdownLeases = new Map();
let hostBoot;
// Only disposable runtime entries are excluded. Persistent browser partitions,
// cookies, local storage and preferences are user data and remain in the
// consistency proof. A Chromium write during the snapshot aborts publication.
const RUNTIME_ENTRIES = new Set(['Cache','Code Cache','GPUCache','DawnCache','DawnGraphiteCache','DawnWebGPUCache','GrShaderCache','ShaderCache',
  'GPUPersistentCache','GraphiteDawnCache','VideoDecodeStats','Crashpad','Crash Reports','BrowserMetrics','logs',
  'SingletonCookie','SingletonLock','SingletonSocket','DevToolsActivePort','lockfile','.DS_Store','health-probe-writer']);
const VERSIONS = { 'unified-workspace/workspace.db': [1, 2], 'unified-workspace/file-index/file-identities.sqlite': [1],
  'unified-workspace/file-index/file-content-index.sqlite': [2] };
const fail = (code,message) => { throw Object.assign(new Error(message),{code}); };
function reportProgress(onProgress,payload) {
  if (typeof onProgress !== 'function') return;
  try { onProgress(payload); } catch (_) { /* Progress is advisory and never gates recovery. */ }
}
function processIdentity(pid = process.pid) {
  const boot = hostBoot ||= process.platform === 'darwin' ? execFileSync('/usr/sbin/sysctl', ['-n','kern.bootsessionuuid'], { encoding:'utf8',timeout:1500 }).trim()
    : fs.readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim();
  let started;
  try {
    process.kill(pid,0);
    started = process.platform === 'darwin' ? execFileSync('/bin/ps',['-o','lstart=','-p',String(pid)],{encoding:'utf8',timeout:1500,env:{...process.env,LC_ALL:'C',TZ:'UTC'}}).trim()
      : fs.readFileSync('/proc/'+pid+'/stat','utf8').split(') ').at(-1).split(' ')[19];
  } catch (error) { try { process.kill(pid,0); } catch (gone) { if (gone.code==='ESRCH') return {pid,boot,started:null}; } throw error; }
  return {pid,boot,started};
}
function parentAlive(parent) {
  if((hostBoot||processIdentity().boot)!==parent.boot)return false;
  const current=processIdentity(parent.pid);
  return current.boot===parent.boot && current.started!==null && current.started===parent.started;
}
function archiveDirectory(home,archiveRoot) {
  const location=backupLocation.resolveBackupLocation(home,archiveRoot),root=location.root;
  location.assertCurrent();
  if(!location.configured)fs.mkdirSync(root,{recursive:true,mode:0o700});
  location.assertCurrent();const stat=fs.lstatSync(root);
  if(!stat.isDirectory()||stat.isSymbolicLink()||stat.uid!==process.getuid()||(stat.mode&0o077))fail('UW_PROFILE_RECOVERY_REQUIRED','归档目录必须是本人私有目录');
  return fs.realpathSync(root);
}
function pendingArchive(home,root) {
  const file=path.join(root,PENDING);
  const privateFile=stat=>stat.isFile()&&stat.uid===process.getuid()&&!(stat.mode&0o077)&&stat.size<=65536;
  for(let attempt=0;attempt<3;attempt++){
    let fd;
    try {
      fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);const stat=fs.fstatSync(fd);
      // atomicWrite can replace the pathname after open but before fstat. Never
      // read the unlinked inode: reopen a verified replacement, with a bound.
      if(privateFile(stat)&&stat.nlink===0){
        const current=fs.lstatSync(file);
        if(privateFile(current)&&current.nlink===1&&(current.dev!==stat.dev||current.ino!==stat.ino)&&attempt<2)continue;
      }
      if(!privateFile(stat)||stat.nlink!==1)fail('UW_PROFILE_RECOVERY_REQUIRED','退出归档记录不安全');
      const value=JSON.parse(fs.readFileSync(fd,'utf8'));
      if(value.schema!=='openbot.shutdown-archive/1'||value.home!==home||!/^[a-f0-9]{48}$/.test(value.nonce)||
        !Number.isSafeInteger(value.parent?.pid)||value.parent.pid<1||typeof value.parent.started!=='string'||typeof value.parent.boot!=='string'||
        !['waiting_for_exit','archiving','failed','complete'].includes(value.status))fail('UW_PROFILE_RECOVERY_REQUIRED','退出归档记录损坏');
      assertStorageIdentity(home,root,value.backupStorage);return value;
    }catch(error){
      if(error.code==='ENOENT'){
        if(attempt===0&&fd===undefined)return null;
        fail('UW_PROFILE_RECOVERY_REQUIRED','退出归档记录在读取时消失');
      }
      throw error;
    }finally{if(fd!==undefined)fs.closeSync(fd);}
  }
}
function assertStorageIdentity(home,root,expected) {
  const location=backupLocation.resolveBackupLocation(home,root);
  if(expected&&(!location.configured||expected.root!==location.root||expected.mountPath!==location.mountPath||expected.volumeUUID!==location.volumeUUID))fail('UW_BACKUP_STORAGE_UNAVAILABLE','备份磁盘或位置配置已改变；原资料与待完成归档记录保留');
  location.assertCurrent();return location;
}
function writePending(home,root,value){assertStorageIdentity(home,root,value.backupStorage);atomicWrite(path.join(root,PENDING),value);}
function assertPendingNonce(pending,expectedNonce){
  if(!pending||expectedNonce&&pending.nonce!==expectedNonce)fail('UW_PROFILE_RECOVERY_REQUIRED','退出归档租约已改变');
}
function fenceHome(root){return path.join(root,'.shutdown-fence-'+sha(processIdentity().boot).slice(0,32));}
async function confirmedPendingArchive(home,pending,onProgress) {
  const marker=readMarker(home);
  if(!pending.archiveDirectory||marker?.lastPostUpgradeArchive!==pending.archiveDirectory)fail('UW_PROFILE_RECOVERY_REQUIRED','退出归档回执与资料标记不一致');
  await verifyArchive({archiveDirectory:pending.archiveDirectory,onProgress});return pending;
}
async function finishPendingProfileArchive({home,archiveRoot,isBoundaryHeld,expectedNonce,onProgress}={}) {
  home=fs.realpathSync(home);const root=archiveDirectory(home,archiveRoot);
  let pending=pendingArchive(home,root);
  if(!pending)return null;
  if(expectedNonce&&pending.nonce!==expectedNonce)fail('UW_PROFILE_RECOVERY_REQUIRED','退出归档租约已改变');
  expectedNonce=expectedNonce||pending.nonce;
  if(pending.status==='complete')return confirmedPendingArchive(home,pending,onProgress);
  if(parentAlive(pending.parent))fail('UW_PROFILE_ARCHIVE_PENDING','原桌面进程尚未退出，持久浏览器资料尚不能归档');
  if(typeof isBoundaryHeld!=='function'||isBoundaryHeld()!==true)fail('HOST_WRITE_FENCE_REQUIRED','恢复退出归档需要宿主启动栅栏');
  reportProgress(onProgress,{phase:'waiting',title:'完成上次退出的归档',detail:'归档完成后会自动进入 Bot Studio，不会修改聊天、Bot 或文件'});
  const deadline=Date.now()+15000;let lock;
  while(!lock){
    pending=pendingArchive(home,root);assertPendingNonce(pending,expectedNonce);if(pending.status==='complete')return confirmedPendingArchive(home,pending,onProgress);
    try{lock=await acquireNodeInstanceLock(fenceHome(root));}
    catch(error){if(error.code!=='NODE_HOME_LOCKED'||Date.now()>=deadline)throw error;await new Promise(resolve=>setTimeout(resolve,100));}
  }
  let held=true;
  try{
    pending=pendingArchive(home,root);assertPendingNonce(pending,expectedNonce);if(pending.status==='complete')return confirmedPendingArchive(home,pending);
    if(parentAlive(pending.parent)||isBoundaryHeld()!==true)fail('HOST_WRITE_FENCE_REQUIRED','退出归档写入栅栏已失效');
    writePending(home,root,{...pending,status:'archiving',worker:processIdentity(),attemptedAt:new Date().toISOString()});
    let result;
    for(let attempt=0;attempt<2;attempt++){
      try{
        result=await archiveUnifiedProfileOnClose({home,archiveRoot:root,isBoundaryHeld:()=>held&&isBoundaryHeld()===true,onProgress});
        break;
      }catch(err){
        if(err?.code==='SOURCE_CHANGED'&&attempt===0&&isBoundaryHeld()===true&&!parentAlive(pending.parent)){
          await new Promise(resolve=>setTimeout(resolve,500));
          const latest=pendingArchive(home,root);
          assertPendingNonce(latest,expectedNonce);
          continue;
        }
        throw err;
      }
    }
    if(!result.archiveDirectory)fail('UW_PROFILE_RECOVERY_REQUIRED','退出归档未生成资料包');
    const complete={...pending,status:'complete',archiveDirectory:result.archiveDirectory,finishedAt:new Date().toISOString()};writePending(home,root,complete);return complete;
  }catch(error){if(pending?.nonce===expectedNonce&&pendingArchive(home,root)?.nonce===expectedNonce)writePending(home,root,{...pending,status:'failed',failedAt:new Date().toISOString(),error:{code:error.code||'UW_ARCHIVE_FAILED',message:String(error.message).slice(0,1000)}});throw error;}
  finally{held=false;try{await lock.release();}catch(error){assertStorageIdentity(home,root);throw error;}}
}
async function queueProfileArchiveAfterExit({home,archiveRoot,isBoundaryHeld}={}) {
  if(typeof isBoundaryHeld!=='function'||isBoundaryHeld()!==true)fail('HOST_WRITE_FENCE_REQUIRED','退出归档需要停止全部业务写入');
  home=fs.realpathSync(home);const root=archiveDirectory(home,archiveRoot),prior=pendingArchive(home,root);
  if(prior&&prior.status!=='complete'&&!(prior.status==='failed'&&prior.parent.pid===process.pid&&parentAlive(prior.parent)))fail('UW_PROFILE_ARCHIVE_PENDING','已有退出归档待完成，请保留资料并重新启动以恢复');
  if(prior?.status==='failed'&&prior.helper&&parentAlive(prior.helper))fail('UW_PROFILE_ARCHIVE_PENDING','上次退出归档进程尚未停止，请稍后再次退出');
  const storage=assertStorageIdentity(home,root);
  const lock=await acquireNodeInstanceLock(fenceHome(root));
  const pending={schema:'openbot.shutdown-archive/1',home,...(storage.configured?{backupStorage:{root:storage.root,mountPath:storage.mountPath,volumeUUID:storage.volumeUUID},backupStorageMount:storage.identity}:{}),nonce:crypto.randomBytes(24).toString('hex'),parent:processIdentity(),status:'waiting_for_exit',createdAt:new Date().toISOString()};
  let child;
  try{
    const current=pendingArchive(home,root);
    if(current?.nonce!==prior?.nonce)fail('UW_PROFILE_RECOVERY_REQUIRED','退出归档租约已改变');
    writePending(home,root,pending);
    const env={...process.env,ELECTRON_RUN_AS_NODE:'1'};delete env.NODE_OPTIONS;
    child=spawn(process.execPath,[__filename,'--archive-after-exit',home,root,pending.nonce],{detached:true,stdio:['ignore','ignore','ignore','ipc'],env});
    if(child.pid){pending.helperPid=child.pid;pending.helper=processIdentity(child.pid);writePending(home,root,pending);}
    await new Promise((resolve,reject)=>{
      let settled=false;
      const timer=setTimeout(()=>done(Object.assign(new Error('退出归档进程未确认就绪'),{code:'UW_ARCHIVE_HELPER_PENDING'})),10000);
      const done=error=>{if(settled)return;settled=true;clearTimeout(timer);error?reject(error):resolve();};
      child.once('error',done);child.once('exit',(code,signal)=>done(new Error('退出归档进程提前结束：'+code+'/'+signal)));
      child.on('message',message=>{if(!settled&&message?.ready===true&&message.nonce===pending.nonce)done();});
    });
    // This is not an agent child and must survive agent/runtime cleanup. The
    // parent keeps the gate until actual process exit; IPC disconnect then
    // allows the helper to acquire it after Chromium releases its DB locks.
    shutdownLeases.set(home,lock);child.unref();child.channel?.unref();
    return {status:'waiting_for_exit',pendingFile:path.join(root,PENDING),helperPid:child.pid};
  }catch(error){
    if(child?.connected)child.disconnect();child?.unref();child?.channel?.unref();
    if(pendingArchive(home,root)?.nonce===pending.nonce)writePending(home,root,{...pending,status:'failed',error:{code:error.code||'UW_ARCHIVE_HELPER_FAILED',message:String(error.message).slice(0,1000)}});
    try{await lock.release();}catch(releaseError){assertStorageIdentity(home,root);throw releaseError;}throw error;
  }
}
async function waitForProfileArchive({home,archiveRoot,timeoutMs=120000,expectedLease,isBoundaryHeld}={}) {
  if(!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>300000)fail('INVALID_ARGUMENT','归档等待时限无效');
  home=fs.realpathSync(home);const root=archiveDirectory(home,archiveRoot),deadline=Date.now()+timeoutMs;
  let failedLease;
  while(true){
    assertStorageIdentity(home,root);const pending=pendingArchive(home,root);
    // A failure is persisted before the helper exits. Do not report it as
    // terminal while that same writer still owns the profile, or silently
    // follow another attempt if the lease changes during shutdown.
    if(failedLease&&(pending?.status!=='failed'||pending.nonce!==failedLease.nonce||
      pending.helper?.pid!==failedLease.helper.pid||pending.helper?.boot!==failedLease.helper.boot||
      pending.helper?.started!==failedLease.helper.started))fail('UW_PROFILE_RECOVERY_REQUIRED','等待失败归档进程退出期间租约已改变');
    if(expectedLease){
      if(typeof isBoundaryHeld!=='function'||isBoundaryHeld()!==true)fail('HOST_WRITE_FENCE_REQUIRED','启动等待期间资料写入栅栏已失效');
      assertPendingNonce(pending,expectedLease.nonce);
      const sameIdentity=(a,b)=>a&&b&&a.pid===b.pid&&a.boot===b.boot&&a.started===b.started;
      if(!sameIdentity(pending.parent,expectedLease.parent)||!sameIdentity(pending.helper,expectedLease.helper)||
        pending.helperPid!==expectedLease.helperPid)fail('UW_PROFILE_RECOVERY_REQUIRED','等待期间退出归档 owner 已改变');
      if(parentAlive(pending.parent))fail('UW_PROFILE_ARCHIVE_PENDING','原桌面资料写者仍在运行');
    }
    if(pending?.status==='failed'){
      if(!pending.helper||!parentAlive(pending.helper))fail(pending.error?.code||'UW_ARCHIVE_HELPER_FAILED','退出归档失败；资料和恢复记录保留：'+(pending.error?.message||''));
      failedLease=pending;
    }
    if(pending?.status==='complete'&&(!pending.helper||!parentAlive(pending.helper))){
      const result=await confirmedPendingArchive(home,pending);
      if(expectedLease){
        if(isBoundaryHeld()!==true)fail('HOST_WRITE_FENCE_REQUIRED','归档校验期间启动栅栏已失效');
        const current=pendingArchive(home,root);assertPendingNonce(current,expectedLease.nonce);
        if(current.status!=='complete'||current.archiveDirectory!==pending.archiveDirectory||
          current.parent.pid!==expectedLease.parent.pid||current.parent.boot!==expectedLease.parent.boot||current.parent.started!==expectedLease.parent.started||
          current.helper?.pid!==expectedLease.helper.pid||current.helper?.boot!==expectedLease.helper.boot||current.helper?.started!==expectedLease.helper.started||current.helperPid!==expectedLease.helperPid||
          parentAlive(current.parent)||parentAlive(current.helper))fail('UW_PROFILE_RECOVERY_REQUIRED','归档校验期间退出归档 owner 或回执已改变');
      }
      return result;
    }
    if(!pending&&!fs.existsSync(path.join(home,'unified-workspace','workspace.db'))&&readMarker(home)?.schema!==owners.PROFILE_SCHEMA)return {status:'unused'};
    if(Date.now()>=deadline)fail('UW_PROFILE_ARCHIVE_PENDING','退出归档仍未确认完成；请保留原资料和恢复目录');
    await new Promise(resolve=>setTimeout(resolve,100));
  }
}
function readMarker(home) {
  return owners.readProfileMarker(home);
}

function readOwnerReceipt(home, marker, root) {
  const file=marker.ownerReceipt.file;
  if(path.basename(file)!=='.owner-migration-'+marker.migrationId+'.json'||root&&path.dirname(file)!==root)fail('UW_PROFILE_RECOVERY_REQUIRED','迁移回执路径无效');
  const bytes=owners.readBytes(file,1024*1024);
  if(!bytes||owners.digest(bytes)!==marker.ownerReceipt.sha256)fail('UW_PROFILE_RECOVERY_REQUIRED','迁移回执缺失或已改变');
  const receipt=owners.parse(bytes);
  if(receipt.schema!=='openbot.owner-migration/1'||receipt.id!==marker.migrationId||receipt.home!==home||receipt.archiveDirectory!==marker.preUpgradeArchive||
    !receipt.originalMarker||typeof receipt.originalMarker.exists!=='boolean'||
    JSON.stringify(receipt.bindings)!==JSON.stringify(marker.owners)||!receipt.plan||
    Object.keys(receipt.plan).sort().join(',')!==Object.keys(owners.OWNER_FILES).sort().join(','))fail('UW_PROFILE_RECOVERY_REQUIRED','迁移回执与资料不一致');
  const original=receipt.originalMarker;
  if(original.exists){
    if(typeof original.base64!=='string'||!original.sha256||owners.digest(Buffer.from(original.base64,'base64'))!==original.sha256)fail('UW_PROFILE_RECOVERY_REQUIRED','原升级记录字节不可核验');
  }else if(original.base64!==null||original.sha256!==null)fail('UW_PROFILE_RECOVERY_REQUIRED','原升级记录缺失状态无效');
  for(const [owner,fileName] of Object.entries(owners.OWNER_FILES)){
    const entry=receipt.plan[owner];
    if(entry?.file!==fileName||typeof entry.before?.exists!=='boolean'||
      (entry.before.exists?!/^[a-f0-9]{64}$/.test(entry.before.sha256||''):entry.before.sha256!==null)||
      !/^[a-f0-9]{64}$/.test(entry.afterSha256||''))fail('UW_PROFILE_RECOVERY_REQUIRED','Owner 迁移计划损坏');
  }
  return receipt;
}

// Synchronous and read-only: main calls this before the older bots/config
// transaction recovery. A pending /2 migration owns only its own recovery;
// an unexpected meta journal at that point is evidence of another writer.
function preflightUnifiedProfile({home,archiveRoot}={}) {
  if(!path.isAbsolute(home||''))fail('UW_PROFILE_RECOVERY_REQUIRED','资料路径必须是绝对路径');
  if(fs.existsSync(home))home=fs.realpathSync(home);
  const marker=readMarker(home);
  const location=backupLocation.resolveBackupLocation(home,archiveRoot);location.assertCurrent();
  const pending=pendingArchive(home,location.root);
  if(pending&&(pending.helper&&parentAlive(pending.helper)||parentAlive(pending.parent)))fail('UW_PROFILE_ARCHIVE_PENDING','原资料写者或退出归档 helper 尚未终结，禁止前置恢复写入');
  if(marker?.schema!==owners.PROFILE_SCHEMA)return {migrationPending:false,recoveryAllowed:true,marker};
  readOwnerReceipt(home,marker,location.root);
  if(marker.state==='migrating'){
    if(fs.existsSync(path.join(home,'.meta-profile-transaction.json')))fail('UW_PROFILE_RECOVERY_REQUIRED','Owner 迁移期间出现第三方资料事务');
    return {migrationPending:true,recoveryAllowed:false,marker};
  }
  owners.validateProfileOwners(home,marker);
  return {migrationPending:false,recoveryAllowed:true,marker};
}

// The first startup guard remains read-only while the previous desktop's exact
// archive helper finishes. No legacy recovery or owner writer starts in this
// interval, and an unrelated/live parent or changed lease is never adopted.
async function preflightUnifiedProfileWhenReady({home,archiveRoot,isBoundaryHeld,onProgress,timeoutMs=120000,parentExitGraceMs=0}={}) {
  if(typeof isBoundaryHeld!=='function'||isBoundaryHeld()!==true)fail('HOST_WRITE_FENCE_REQUIRED','启动预检需要资料写入栅栏');
  try{return preflightUnifiedProfile({home,archiveRoot});}
  catch(error){
    if(error.code!=='UW_PROFILE_ARCHIVE_PENDING')throw error;
    home=fs.realpathSync(home);
    const location=backupLocation.resolveBackupLocation(home,archiveRoot);location.assertCurrent();
    let pending=pendingArchive(home,location.root);
    if(parentExitGraceMs>0&&pending?.status==='waiting_for_exit'&&pending.parent?.pid&&pending.parent.pid!==process.pid&&parentAlive(pending.parent)){
      const initialNonce=pending.nonce,initialParent={...pending.parent};
      const graceDeadline=Date.now()+Math.min(parentExitGraceMs,60000);
      while(parentAlive(initialParent)){
        if(isBoundaryHeld()!==true)fail('HOST_WRITE_FENCE_REQUIRED','启动预检栅栏已失效');
        location.assertCurrent();
        const cur=pendingArchive(home,location.root);
        if(!cur||cur.nonce!==initialNonce||cur.parent?.pid!==initialParent.pid||cur.parent?.boot!==initialParent.boot||cur.parent?.started!==initialParent.started){
          fail('UW_PROFILE_RECOVERY_REQUIRED','等待旧进程退出期间归档租约已改变');
        }
        if(Date.now()>=graceDeadline)throw error;
        await new Promise(resolve=>setTimeout(resolve,100));
      }
      pending=pendingArchive(home,location.root);
      if(!pending||pending.status==='complete'){
        if(isBoundaryHeld()!==true)fail('HOST_WRITE_FENCE_REQUIRED','启动预检栅栏已失效');
        return preflightUnifiedProfile({home,archiveRoot:location.root});
      }
    }
    const helper=pending?.helper;
    if(!pending||parentAlive(pending.parent)||!helper||!Number.isSafeInteger(helper.pid)||helper.pid<1||helper.pid===process.pid||
      typeof helper.boot!=='string'||!helper.boot||typeof helper.started!=='string'||!helper.started||
      pending.helperPid!==undefined&&pending.helperPid!==helper.pid||(!parentAlive(helper)&&pending.status!=='complete'))throw error;
    const expectedLease={nonce:pending.nonce,parent:{...pending.parent},helper:{...helper},helperPid:pending.helperPid};
    reportProgress(onProgress,{phase:'waiting',title:'完成上次退出的归档',detail:'等待原归档进程完成并校验后进入 Bot Studio'});
    await waitForProfileArchive({home,archiveRoot:location.root,timeoutMs,expectedLease,isBoundaryHeld});
    if(isBoundaryHeld()!==true)fail('HOST_WRITE_FENCE_REQUIRED','启动预检栅栏已失效');
    return preflightUnifiedProfile({home,archiveRoot:location.root});
  }
}

function assertLegacyOwner(home,owner) {
  const file=owners.ownerPath(home,owner),bytes=owners.readBytes(file);
  if(bytes===null&&owners.readBytes(file+'.bak')!==null)fail('UW_OWNER_INTEGRITY_REQUIRED','Owner 主文件缺失，不能把备份解释为空资料');
  const payload=bytes===null?owners.emptyPayload(owner):owners.normalizeLegacyPayload(owner,owners.parse(bytes));
  if(!owners.validPayload(owner,payload))fail('UW_OWNER_INTEGRITY_REQUIRED','Owner 原始资料格式无效，禁止空值回退');
  return {bytes,payload};
}

async function migrateProfileOwners({home,isBoundaryHeld,archiveRoot,onProgress,marker,write=atomicWrite,fault}) {
  const root=archiveDirectory(home,archiveRoot),storage=assertStorageIdentity(home,root);
  const assertHeld=()=>{storage.assertCurrent();if(isBoundaryHeld?.()!==true)fail('HOST_WRITE_FENCE_REQUIRED','Owner 迁移写入栅栏失效');
    if(JSON.stringify(readMarker(home))!==JSON.stringify(marker))fail('UW_PROFILE_RECOVERY_REQUIRED','迁移期间资料版本屏障被其他写者修改');
    if(fs.existsSync(path.join(home,'.meta-profile-transaction.json')))fail('UW_PROFILE_RECOVERY_REQUIRED','迁移前必须完成原资料事务');};
  const checkpoint=async (phase,owner)=>{assertHeld();if(fault)await fault({phase,owner});assertHeld();};
  const commit=(file,value)=>{const outcome=write(file,value);
    if(outcome&&typeof outcome.then==='function'){outcome.catch(()=>{});fail('UW_PROFILE_RECOVERY_REQUIRED','迁移写入必须同步提交');}
    if(outcome===false||outcome?.ok===false)fail('UW_PROFILE_RECOVERY_REQUIRED','迁移写入未确认');};
  assertHeld();
  const pending=pendingArchive(home,root);
  if(pending&&(pending.status!=='complete'||pending.helper&&parentAlive(pending.helper)))fail('UW_PROFILE_ARCHIVE_PENDING','退出归档或旧 helper 尚未完成');
  // The host owns the profile boundary; these existing locks additionally
  // exclude the separately running archive helper and health-store writer.
  const archiveLock=await acquireNodeInstanceLock(fenceHome(root));
  let healthLock;
  try{
    healthLock=await acquireNodeInstanceLock(path.join(home,'health-probe-writer'));
    const lockedPending=pendingArchive(home,root);
    if(lockedPending&&(lockedPending.status!=='complete'||lockedPending.helper&&parentAlive(lockedPending.helper)))fail('UW_PROFILE_ARCHIVE_PENDING','取得迁移锁后仍有未结束的旧归档 owner');
    let receipt;
    if(marker?.schema!==owners.PROFILE_SCHEMA){
      const originalMarker=owners.readBytes(path.join(home,MARKER),65536),source={},bindings={},plan={};
      for(const owner of Object.keys(owners.OWNER_FILES)){
        source[owner]=assertLegacyOwner(home,owner);
        bindings[owner]={file:owners.OWNER_FILES[owner],schema:owners.OWNER_SCHEMA,incarnation:crypto.randomBytes(16).toString('hex')};
        const after=owners.sealOwner(owner,bindings[owner].incarnation,0,source[owner].payload);
        plan[owner]={file:owners.OWNER_FILES[owner],before:{exists:source[owner].bytes!==null,sha256:source[owner].bytes===null?null:owners.digest(source[owner].bytes)},afterSha256:owners.digest(JSON.stringify(after))};
      }
      await checkpoint('before-archive');
      const archive=await archiveAtBoundary({home,phase:'startup',isBoundaryHeld,kind:'backup',archiveRoot:root,onProgress});
      const archiveDirectory=archive.empty?null:archive.archiveDirectory||archive.destination;
      const verification=archiveDirectory?await verifyArchive({archiveDirectory,onProgress}):null;
      await checkpoint('after-archive');
      const currentMarker=owners.readBytes(path.join(home,MARKER),65536);
      if((originalMarker===null)!==(currentMarker===null)||originalMarker&&!originalMarker.equals(currentMarker))fail('UW_PROFILE_RECOVERY_REQUIRED','原升级记录在归档期间改变');
      for(const owner of Object.keys(plan)){
        const current=assertLegacyOwner(home,owner).bytes;
        if((current===null)!==(source[owner].bytes===null)||current&&owners.digest(current)!==plan[owner].before.sha256)fail('UW_PROFILE_RECOVERY_REQUIRED','Owner 原件在归档期间改变');
      }
      const id=crypto.randomUUID();
      receipt={schema:'openbot.owner-migration/1',id,home,createdAt:new Date().toISOString(),
        archiveDirectory,manifestSha256:verification?.manifestSha256||null,
        originalMarker:{exists:originalMarker!==null,sha256:originalMarker===null?null:owners.digest(originalMarker),base64:originalMarker===null?null:originalMarker.toString('base64')},bindings,plan};
      const receiptFile=path.join(root,'.owner-migration-'+id+'.json');
      if(fs.existsSync(receiptFile))fail('UW_PROFILE_RECOVERY_REQUIRED','迁移回执路径已经存在');
      assertHeld();atomicWrite(receiptFile,receipt);
      const receiptBytes=owners.readBytes(receiptFile,1024*1024);
      if(JSON.stringify(owners.parse(receiptBytes))!==JSON.stringify(receipt))fail('UW_PROFILE_RECOVERY_REQUIRED','迁移回执写入不可核验');
      const next={schema:owners.PROFILE_SCHEMA,state:'migrating',migrationId:id,preparedAt:new Date().toISOString(),
        preUpgradeArchive:archiveDirectory,ownerReceipt:{file:receiptFile,sha256:owners.digest(receiptBytes)},owners:bindings,
        originalBusinessEntries:archive.selectedEntries||[],excludedRuntimeEntries:archive.excluded||[],projection:'stable-sidecar-source-references'};
      await checkpoint('before-migrating');
      commit(path.join(home,MARKER),next);
      marker=readMarker(home);
      if(JSON.stringify(marker)!==JSON.stringify(next))fail('UW_PROFILE_RECOVERY_REQUIRED','迁移屏障写入不可核验');
      await checkpoint('after-migrating');
    }else receipt=readOwnerReceipt(home,marker,root);

    // The immutable archive is the only source for an interrupted conversion.
    // Before/after digests describe existence as well as content; a missing
    // formerly present file is never initialized from an empty fallback.
    if(receipt.archiveDirectory){
      const verified=await verifyArchive({archiveDirectory:receipt.archiveDirectory,onProgress});
      if(verified.manifestSha256!==receipt.manifestSha256)fail('UW_PROFILE_RECOVERY_REQUIRED','迁移归档清单已经改变');
    }else if(Object.values(receipt.plan).some(entry=>entry.before.exists))fail('UW_PROFILE_RECOVERY_REQUIRED','原 Owner 文件没有归档');
    const documents={};
    for(const [owner,entry] of Object.entries(receipt.plan)){
      let before=null;
      if(receipt.archiveDirectory){
        try{before=await readArchiveFile({archiveDirectory:receipt.archiveDirectory,relativePath:'data/profile/'+entry.file,authorize:()=>true,maxBytes:128*1024*1024});}
        catch(error){if(error.code!=='NOT_FOUND')throw error;}
      }
      if((before!==null)!==entry.before.exists||before&&owners.digest(before)!==entry.before.sha256)fail('UW_PROFILE_RECOVERY_REQUIRED','归档 Owner 与迁移前态不一致');
      const payload=before===null?owners.emptyPayload(owner):owners.normalizeLegacyPayload(owner,owners.parse(before));
      documents[owner]=owners.sealOwner(owner,marker.owners[owner].incarnation,0,payload);
      if(owners.digest(JSON.stringify(documents[owner]))!==entry.afterSha256)fail('UW_PROFILE_RECOVERY_REQUIRED','Owner 迁移后态不可重建');
    }
    function stateOf(owner){
      const entry=receipt.plan[owner],current=owners.readBytes(owners.ownerPath(home,owner));
      if(current===null&&!entry.before.exists&&owners.readBytes(owners.ownerPath(home,owner)+'.bak')!==null)fail('UW_PROFILE_RECOVERY_REQUIRED','原为空的 Owner 出现了未声明备份');
      if(current&&owners.digest(current)===entry.afterSha256)return 'after';
      if(entry.before.exists?current&&owners.digest(current)===entry.before.sha256:current===null)return 'before';
      fail('UW_PROFILE_RECOVERY_REQUIRED','Owner 既非声明前态也非声明后态：'+owner);
    }
    for(const owner of Object.keys(receipt.plan))stateOf(owner);
    for(const owner of Object.keys(receipt.plan)){
      if(stateOf(owner)==='after')continue;
      await checkpoint('before-owner',owner);
      const file=owners.ownerPath(home,owner);fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
      commit(file,documents[owner]);
      if(stateOf(owner)!=='after')fail('UW_PROFILE_RECOVERY_REQUIRED','Owner 写入没有可确认回执');
      await checkpoint('after-owner',owner);
    }
    await checkpoint('before-ready');
    for(const owner of Object.keys(receipt.plan))if(stateOf(owner)!=='after')fail('UW_PROFILE_RECOVERY_REQUIRED','Owner 尚未全部转换');
    const ready={...marker,state:'ready',ownerMigrationCompletedAt:new Date().toISOString()};
    commit(path.join(home,MARKER),ready);
    if(JSON.stringify(readMarker(home))!==JSON.stringify(ready))fail('UW_PROFILE_RECOVERY_REQUIRED','Owner ready 提交不可核验');
    marker=ready;
    preflightUnifiedProfile({home,archiveRoot:root});
    await checkpoint('after-ready');
    return {status:'owner-stores-ready',marker:ready};
  }finally{
    if(healthLock)await healthLock.release();
    await archiveLock.release();
  }
}
function businessInventory(home, { excludeOrganizationLock = false } = {}) {
  const names=fs.existsSync(home)?fs.readdirSync(home).sort():[];
  const excluded=names.filter(name=>RUNTIME_ENTRIES.has(name));
  const includePaths=names.filter(name=>!RUNTIME_ENTRIES.has(name)&&name!==MARKER&&!(excludeOrganizationLock&&name==='.node-instance.lock'));
  if(excludeOrganizationLock)excluded.push('.node-instance.lock','org-workspaces/.node-instance.lock');
  const sqlite=[],schemas={},revisions={};
  function walk(relative) {
    if(excludeOrganizationLock&&['.node-instance.lock','org-workspaces/.node-instance.lock'].includes(relative))return;
    const target=path.join(home,relative),stat=fs.lstatSync(target);
    if(stat.isSymbolicLink()||!stat.isFile()&&!stat.isDirectory())fail('UW_PROFILE_UNSAFE_SOURCE','业务资料包含不支持的链接或特殊文件：'+relative);
    if(stat.isDirectory()){for(const name of fs.readdirSync(target).sort())walk(relative+'/'+name);return;}
    if(/-(?:wal|shm|journal)$/.test(relative))return;
    const fd=fs.openSync(target,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW),header=Buffer.alloc(16);let isSqlite;
    try{isSqlite=fs.readSync(fd,header,0,16,0)===16&&header.toString('binary')==='SQLite format 3\0';}finally{fs.closeSync(fd);}
    if(isSqlite){
      let reader,version;
      try{reader=openSqliteReader(target);}catch(error){error.message='SQLite preflight '+relative+': '+error.message;throw error;}
      try{version=reader.database.prepare('PRAGMA user_version').get().user_version;}finally{reader.close();}
      if(VERSIONS[relative]&&!VERSIONS[relative].includes(version))fail('UW_PROFILE_SCHEMA_UNSUPPORTED','工作空间数据库版本不可用：'+relative);
      // Other SQLite files are opaque application artifacts, archived with
      // their observed schema, never opened by our workspace model/migrations.
      sqlite.push({relativePath:relative,userVersions:VERSIONS[relative]||[version]});schemas[relative]=version;
    }
    revisions[relative]=[stat.size,stat.mtimeMs,stat.ctimeMs].join(':');
  }
  includePaths.forEach(walk);
  return {includePaths,excluded,sqlite,schemas:{profile:'openbot-unified-compatible/1',...schemas},revisions};
}
async function archiveAtBoundary({home,phase,isBoundaryHeld,kind,archiveRoot,excludeOrganizationLock=false,onProgress}) {
  if(!path.isAbsolute(home)||!['startup','shutdown'].includes(phase)||typeof isBoundaryHeld!=='function'||isBoundaryHeld()!==true)fail('HOST_WRITE_FENCE_REQUIRED','必须由已停止业务写入的桌面宿主持有资料栅栏');
home=fs.realpathSync(home);const location=backupLocation.resolveBackupLocation(home,archiveRoot);location.assertCurrent();
  const inventory=businessInventory(home,{excludeOrganizationLock});
  if(!inventory.includePaths.length)return {empty:true,excluded:inventory.excluded};
  archiveRoot=archiveDirectory(home,archiveRoot);const storage=assertStorageIdentity(home,archiveRoot);
  const epoch=crypto.randomUUID(),destination=path.join(archiveRoot,kind+'-'+Date.now()+'-'+epoch.slice(0,8));
  let held=true;
  try{
    const result=await createWorkspaceArchive({destination,kind,onProgress,sources:[{name:'profile',path:home,includePaths:inventory.includePaths,sqlite:inventory.sqlite,...(excludeOrganizationLock?{excludeOrganizationLock:true}:{})}],
      withWriteFence:async callback=>callback({epoch,assertHeld:()=>{storage.assertCurrent();return held&&isBoundaryHeld()===true;},readState:()=>{
        const current=businessInventory(home,{excludeOrganizationLock});
        return {epoch,schemas:current.schemas,revisions:{...current.revisions,selectedEntries:sha(current.includePaths)}};
      }})});
    return {...result,phase,excluded:inventory.excluded,selectedEntries:inventory.includePaths};
  }catch(error){storage.assertCurrent();throw error;}finally{held=false;}
}
async function prepareUnifiedProfile({home,isBoundaryHeld,archiveRoot,onProgress,upgradeOwnerStores=false,write=atomicWrite,fault}={}) {
  // This guard must also precede pending-helper recovery, which can write.
  preflightUnifiedProfile({home,archiveRoot});
  // Resolve configured storage before creating even a new profile directory.
  reportProgress(onProgress,{phase:'checking',title:'检查资料',detail:'确认备份位置、资料版本与恢复状态'});
  const location=backupLocation.resolveBackupLocation(home,archiveRoot);location.assertCurrent();
  fs.mkdirSync(home,{recursive:true,mode:0o700});home=fs.realpathSync(home);
  const root=location.root;
  let marker=readMarker(home);
  if(marker?.schema!==owners.PROFILE_SCHEMA||marker.state!=='migrating'){
    if(fs.existsSync(path.join(root,PENDING)))await finishPendingProfileArchive({home,archiveRoot:root,isBoundaryHeld,onProgress});
    marker=readMarker(home);
  }
  businessInventory(home); // Refuse future workspace schemas before any writer.
  if(marker?.schema===owners.PROFILE_SCHEMA&&marker.state==='migrating'||upgradeOwnerStores&&marker?.schema!==owners.PROFILE_SCHEMA){
    const result=await migrateProfileOwners({home,isBoundaryHeld,archiveRoot:root,onProgress,marker,write,fault});
    reportProgress(onProgress,{phase:'ready',title:'资料就绪',detail:'原有请求与受理记录已保留并核验'});
    return result;
  }
  if(marker){
    if(marker.schema===owners.PROFILE_SCHEMA)preflightUnifiedProfile({home,archiveRoot:root});
    if(marker.preUpgradeArchive){
      reportProgress(onProgress,{phase:'verifying',title:'校验恢复归档',detail:'确认升级前资料仍然完整'});
      await verifyArchive({archiveDirectory:marker.preUpgradeArchive,onProgress});
    }
    reportProgress(onProgress,{phase:'ready',title:'资料就绪',detail:'正在加载 Bot、会话与聊天记录'});
    return {status:'existing',marker};
  }
  const archive=await archiveAtBoundary({home,phase:'startup',isBoundaryHeld,kind:'backup',archiveRoot,onProgress});
  const next={schema:'openbot.unified-profile/1',preparedAt:new Date().toISOString(),preUpgradeArchive:archive.empty?null:archive.archiveDirectory||archive.destination,
    originalBusinessEntries:archive.selectedEntries||[],excludedRuntimeEntries:archive.excluded,projection:'stable-sidecar-source-references'};
  location.assertCurrent();atomicWrite(path.join(home,MARKER),next);
  reportProgress(onProgress,{phase:'ready',title:'资料就绪',detail:'正在加载 Bot、会话与聊天记录'});
  return {status:'prepared',marker:next,archive};
}
async function archiveUnifiedProfileOnClose({home,isBoundaryHeld,archiveRoot,afterExit=false,onProgress}) {
  if(typeof home==='string'&&path.isAbsolute(home)&&!home.includes('\0')&&fs.existsSync(home))home=fs.realpathSync(home);
  const location=backupLocation.resolveBackupLocation(home,archiveRoot);location.assertCurrent();
  const marker=readMarker(home);
  if(!fs.existsSync(path.join(home,'unified-workspace','workspace.db'))&&marker?.schema!==owners.PROFILE_SCHEMA)return {status:'unused'};
  if(!marker)fail('UW_PROFILE_RECOVERY_REQUIRED','缺少升级前恢复记录');
  if(marker.schema===owners.PROFILE_SCHEMA){readOwnerReceipt(home,marker,location.root);owners.validateProfileOwners(home,marker);}
  if(afterExit)return queueProfileArchiveAfterExit({home,archiveRoot,isBoundaryHeld});
  const result=await archiveAtBoundary({home,phase:'shutdown',isBoundaryHeld,kind:'post-upgrade',archiveRoot,onProgress});
  location.assertCurrent();atomicWrite(path.join(home,MARKER),{...marker,lastPostUpgradeArchive:result.archiveDirectory||result.destination,lastArchivedAt:new Date().toISOString()});
  return result;
}
module.exports={prepareUnifiedProfile,preflightUnifiedProfile,preflightUnifiedProfileWhenReady,archiveUnifiedProfileOnClose,businessInventory,archiveAtBoundary,finishPendingProfileArchive,waitForProfileArchive,RUNTIME_ENTRIES,MARKER,PENDING};

if(require.main===module&&process.argv[2]==='--archive-after-exit'){
  const [home,archiveRoot,nonce]=process.argv.slice(3);let parentWaitStartedAt;
  (async()=>{
    if(!process.send||!path.isAbsolute(home||'')||!path.isAbsolute(archiveRoot||''))fail('HOST_WRITE_FENCE_REQUIRED','退出归档进程必须由桌面宿主创建');
    const pending=pendingArchive(fs.realpathSync(home),archiveDirectory(home,archiveRoot));
    if(!pending||pending.nonce!==nonce||pending.parent.pid!==process.ppid||!parentAlive(pending.parent))fail('HOST_WRITE_FENCE_REQUIRED','退出归档进程身份不匹配');
    // This pin belongs only to the live parent's ready handshake. A later App
    // may recover a complete/dead-parent checkpoint after the same UUID mounts
    // with another device number; its resolver establishes a fresh attempt pin.
    if(pending.backupStorageMount){
      const storage=assertStorageIdentity(home,archiveRoot,pending.backupStorage);
      if(!storage.configured||['dev','ino','device'].some(key=>storage.identity[key]!==pending.backupStorageMount[key]))fail('UW_BACKUP_STORAGE_UNAVAILABLE','退出归档握手期间备份卷挂载身份已改变；原资料与待完成归档记录保留');
    }
    const disconnected=new Promise(resolve=>process.once('disconnect',resolve));
    process.send({ready:true,nonce});await disconnected;
    parentWaitStartedAt=Date.now();const deadline=parentWaitStartedAt+PARENT_EXIT_WAIT_MS;
    while(parentAlive(pending.parent)){if(Date.now()>=deadline)fail('UW_PROFILE_ARCHIVE_PENDING','原桌面进程尚未结束');await new Promise(resolve=>setTimeout(resolve,100));}
    await finishPendingProfileArchive({home,archiveRoot,isBoundaryHeld:()=>true,expectedNonce:nonce});
  })().catch(error=>{
    try{const pending=pendingArchive(home,archiveRoot);if(pending?.nonce===nonce)writePending(home,archiveRoot,{...pending,status:'failed',failedAt:new Date().toISOString(),...(parentWaitStartedAt?{parentExitWaitMs:PARENT_EXIT_WAIT_MS,waitedMs:Date.now()-parentWaitStartedAt}:{}),error:{code:error.code||'UW_ARCHIVE_HELPER_FAILED',message:String(error.message).slice(0,1000)}});}catch(_){}
    process.exitCode=1;
  });
}
