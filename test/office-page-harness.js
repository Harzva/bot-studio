'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const office=require('./office-plazas-candidate-helper');
const isOffice=candidate=>candidate===office.candidateApp;
function admit(candidate,output,root,requested=candidate){
 if(!isOffice(candidate))return false;
 return require('./consolidation-candidate-helper').assertOfficeRegressionLaunch(candidate,output,root,requested);
}
function environment({owned,home,userHome}){
 assert.equal(owned,path.resolve(owned),'Owned fixture root must be normalized');
 const root=fs.realpathSync(owned),stat=fs.lstatSync(owned);
 assert(stat.isDirectory()&&!stat.isSymbolicLink());assert.equal(stat.uid,process.getuid());assert.equal(stat.mode&0o777,0o700);
 const dirs={HOME:userHome,OPENBOT_USERDATA:home,CODEX_HOME:path.join(owned,'codex'),CLAUDE_CONFIG_DIR:path.join(owned,'claude'),KIMI_HOME:path.join(owned,'kimi'),
  XDG_CONFIG_HOME:path.join(owned,'config'),XDG_DATA_HOME:path.join(owned,'share'),XDG_CACHE_HOME:path.join(owned,'cache'),XDG_STATE_HOME:path.join(owned,'state'),TMPDIR:path.join(owned,'tmp')};
 for(const directory of Object.values(dirs)){
  assert(directory.startsWith(owned+path.sep)&&directory===path.resolve(directory),'Office environment must stay in the owned fixture');
  fs.mkdirSync(directory,{recursive:true,mode:0o700});const item=fs.lstatSync(directory);
  assert(item.isDirectory()&&!item.isSymbolicLink());assert.equal(item.uid,process.getuid());
  assert.equal(fs.realpathSync(directory),path.join(root,path.relative(owned,directory)),'Office environment cannot follow fixture symlinks');
 }
 return {...dirs,CODEX_CONFIG:path.join(dirs.CODEX_HOME,'config.toml'),PATH:'/usr/bin:/bin',LANG:'zh_CN.UTF-8',TZ:'Asia/Shanghai'};
}
function assertArchive(archive,pid,home){
 assert.equal(archive.ok,true);assert.equal(archive.pid,pid);assert.equal(archive.home,home);
 assert.equal(archive.status?.status,'complete','Office package requires a completed preserved profile archive');
 assert.equal(archive.status.parent?.pid,pid,'Office archive parent must match the normally exited App');
 assert.equal(archive.copiedVerification?.valid,true,'Office archive copy must verify');
 return archive;
}
async function close(closing,output,home){
 const pid=closing.process().pid;
 const proof=await require('./org-chart-fixtures').gracefulClose(closing,output,{timeoutMs:60000});
 try{
  assert.equal(proof.pid,pid);assert.equal(proof.graceful,true);assert.equal(proof.exitCode,0);assert.equal(proof.signalCode,null);
  proof.profileArchive=assertArchive(await require('./unified-ui-archive-helper').preserveProfileArchive({home,output,pid}),pid,home);
  return proof;
 }catch(error){error.quitProof={...proof,archiveFailure:{pid,message:error.message,code:error.code}};throw error;}
}
function assertArchives(teardown,home){
 assert(teardown.length>0,'Office cleanup requires lifecycle evidence');
 for(const proof of teardown){
  assert.equal(proof.graceful,true);assert.equal(proof.exitCode,0);assert.equal(proof.signalCode,null);
  assertArchive(proof.profileArchive,proof.pid,home);
 }
}
module.exports={isOffice,admit,environment,assertArchive,close,assertArchives};
