'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {execFile}=require('node:child_process');
const {waitForProfileArchive}=require('../src/unified-workspace-profile');
function hashes(root){const rows=[];function walk(dir){for(const ent of fs.readdirSync(dir,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){const file=path.join(dir,ent.name);if(ent.isSymbolicLink())throw Error('Recovery evidence must not contain symlinks');if(ent.isDirectory())walk(file);else if(ent.isFile())rows.push({path:path.relative(root,file),sha256:crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')});}}walk(root);return rows;}
async function preserveProfileArchive({home,output,pid}){
 const receipt={pid,home,at:new Date().toISOString(),ok:false};const file=path.join(output,'profile-archive-'+pid+'.json');
 try{receipt.status=await waitForProfileArchive({home,timeoutMs:60000});
  const recovery=home+'.unified-recovery';
  if(fs.existsSync(recovery)){receipt.originalRecovery=recovery;receipt.preservedRecovery=path.join(output,'profile-recovery-'+pid);fs.cpSync(recovery,receipt.preservedRecovery,{recursive:true,errorOnExist:true,force:false});receipt.files=hashes(receipt.preservedRecovery);const original=hashes(recovery);if(JSON.stringify(original)!==JSON.stringify(receipt.files))throw Error('Recovery evidence copy hash mismatch');}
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
