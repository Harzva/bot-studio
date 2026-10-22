'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {execFile}=require('node:child_process');
const {waitForProfileArchive}=require('../src/unified-workspace-profile');
const {verifyArchive}=require('../src/unified-workspace-recovery');
function hashes(root){const rows=[];function walk(dir){for(const ent of fs.readdirSync(dir,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){const file=path.join(dir,ent.name);if(ent.isSymbolicLink())throw Error('Recovery evidence must not contain symlinks');if(ent.isDirectory())walk(file);else if(ent.isFile())rows.push({path:path.relative(root,file),sha256:crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')});}}walk(root);return rows;}
function restoreCopyModes(source,target){
 const modes=[];
 function walk(from,to,relative=''){
  const original=fs.lstatSync(from),copy=fs.lstatSync(to);
  if(original.isSymbolicLink()||copy.isSymbolicLink())throw Error('Recovery evidence must not contain symlinks');
  if(original.isDirectory()!==copy.isDirectory()||original.isFile()!==copy.isFile()||(!original.isDirectory()&&!original.isFile()))throw Error('Recovery copy object type mismatch');
  const mode=original.mode&0o777;
  fs.chmodSync(to,mode);
  if((fs.lstatSync(to).mode&0o777)!==mode)throw Error('Recovery copy mode mismatch');
  modes.push({path:relative||'.',mode:mode.toString(8)});
  if(original.isDirectory())for(const name of fs.readdirSync(from).sort())walk(path.join(from,name),path.join(to,name),relative?path.join(relative,name):name);
 }
 walk(source,target);return modes;
}
async function preserveProfileArchive({home,output,pid}){
 const receipt={pid,home,at:new Date().toISOString(),ok:false};const file=path.join(output,'profile-archive-'+pid+'.json');
 try{receipt.status=await waitForProfileArchive({home,timeoutMs:60000});
  const recovery=home+'.unified-recovery';
  if(fs.existsSync(recovery)){receipt.originalRecovery=recovery;receipt.preservedRecovery=path.join(output,'profile-recovery-'+pid);fs.cpSync(recovery,receipt.preservedRecovery,{recursive:true,errorOnExist:true,force:false});receipt.copyModes=restoreCopyModes(recovery,receipt.preservedRecovery);receipt.files=hashes(receipt.preservedRecovery);const original=hashes(recovery);if(JSON.stringify(original)!==JSON.stringify(receipt.files))throw Error('Recovery evidence copy hash mismatch');}
  if(receipt.status.status==='complete'){
   if(!receipt.preservedRecovery||typeof receipt.status.archiveDirectory!=='string'||!path.isAbsolute(receipt.status.archiveDirectory))throw Error('Completed archive must have an absolute recovery path');
   const relative=path.relative(fs.realpathSync(recovery),fs.realpathSync(receipt.status.archiveDirectory));
   if(!relative||relative==='..'||relative.startsWith('..'+path.sep)||path.isAbsolute(relative))throw Error('Completed archive escapes the copied recovery root');
   receipt.preservedArchive=path.join(receipt.preservedRecovery,relative);
   receipt.copiedVerification=await verifyArchive({archiveDirectory:receipt.preservedArchive});
   if(receipt.copiedVerification.valid!==true)throw Error('Copied archive verification did not succeed');
  }
  receipt.ok=true;return receipt;
 }catch(error){receipt.error={message:error.message,code:error.code};throw error;}finally{fs.writeFileSync(file,JSON.stringify(receipt,null,2)+'\n');}
}
async function diagnoseOwnedPid({child,output,entry}){
 if(child.exitCode!==null||child.signalCode!==null)return;
 const pid=child.pid;entry.osDiagnostic={pid,at:new Date().toISOString(),commands:[]};
 for(const [cmd,args] of [['/bin/ps',['-p',String(pid),'-o','pid,ppid,state,lstart,etime,command']],['/usr/sbin/lsof',['-nP','-a','-p',String(pid)]],['/usr/bin/sample',[String(pid),'3','1','-file',path.join(output,'sample-'+pid+'.txt')]]]){
  if(child.exitCode!==null||child.signalCode!==null)break;
  await new Promise(resolve=>execFile(cmd,args,{timeout:7000,maxBuffer:1024*1024},(error,stdout,stderr)=>{const filename=path.join(output,path.basename(cmd)+'-'+pid+'.command.txt');fs.writeFileSync(filename,stdout+'\n'+stderr);entry.osDiagnostic.commands.push({cmd,file:filename,error:error?.message||null});resolve();}));
 }
}
module.exports={preserveProfileArchive,diagnoseOwnedPid};
