'use strict';

const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const os=require('node:os');
const {spawn}=require('node:child_process');
const {canonical}=require('./desktop-plugin-contract');
const failure=(message,code='DESKTOP_PLUGIN_HELPER')=>Object.assign(new Error(message),{code});

// Only host code selects the helper and creates the private input. The caller
// supplies a freshly store-verified, sealed generation, never a worker path.
// This isolates crashes; approved Node code still has same-user OS access.
function verifiedHelper(record,id){
  const root=record?.receipt?.bundlePath;
  const helper=record?.release?.manifest?.nativeHelpers?.find(h=>h.id===id);
  if(!path.isAbsolute(root||'')||!helper)throw failure('Required signed helper is unavailable');
  const file=path.resolve(root,helper.path);
  if(!file.startsWith(root+path.sep)||fs.realpathSync(root)!==root||fs.realpathSync(file)!==file)throw failure('Helper path changed');
  let parent=path.dirname(file);
  while(parent.startsWith(root)){
    const s=fs.lstatSync(parent);
    if(!s.isDirectory()||s.isSymbolicLink()||s.uid!==process.getuid()||(s.mode&0o222))throw failure('Helper generation is not sealed');
    if(parent===root)break;parent=path.dirname(parent);
  }
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
  try{
    const s=fs.fstatSync(fd),at=fs.lstatSync(file);
    if(!s.isFile()||s.nlink!==1||s.uid!==process.getuid()||(s.mode&0o222)||s.dev!==at.dev||s.ino!==at.ino||s.size>32*1024*1024)throw failure('Helper file changed');
    if(crypto.createHash('sha256').update(fs.readFileSync(fd)).digest('hex')!==helper.sha256)throw failure('Helper digest changed');
  }finally{fs.closeSync(fd);}
  return file;
}

function startDesktopNodeHelper({record,id,input,signal,guard,own,execPath=process.execPath,timeoutMs=240000,closeMs=2000}={}){
  if(typeof guard!=='function'||typeof own!=='function'||!path.isAbsolute(execPath)||!Number.isSafeInteger(timeoutMs)||timeoutMs<20||timeoutMs>300000||!Number.isSafeInteger(closeMs)||closeMs<20||closeMs>10000)throw failure('Invalid helper host configuration');
  const request=canonical(input);guard();if(signal?.aborted)throw failure('Helper cancelled','DESKTOP_PLUGIN_CANCELLED');
  const file=verifiedHelper(record,id);
  const child=spawn(execPath,['--no-addons','--max-old-space-size=256',file],{
    cwd:record.receipt.bundlePath,detached:process.platform!=='win32',stdio:['pipe','pipe','pipe'],
    // Known host tool locations, including the existing per-user FFmpeg install.
    // Do not inherit arbitrary PATH entries, credentials or Node loader options.
    env:{PATH:['/usr/bin','/bin','/usr/sbin','/sbin','/opt/homebrew/bin','/usr/local/bin',path.join(os.userInfo().homedir,'.local/bin')].join(path.delimiter),LANG:'en_US.UTF-8',ELECTRON_RUN_AS_NODE:'1'}
  });
  let resolve,reject,closed=false,fault,bytes=0,output=[],timer,escalation,closeTimer;
  const done=new Promise((yes,no)=>{resolve=yes;reject=no;});done.catch(()=>{});
  let resolveExit;const exited=new Promise(yes=>{resolveExit=yes;});
  let closeAttempt;
  function kill(sig){
    if(!Number.isSafeInteger(child.pid)||closed)return;
    try{process.platform==='win32'?child.kill(sig):process.kill(-child.pid,sig);}catch(e){if(e.code!=='ESRCH')throw e;}
  }
  function stop(error=failure('Helper cancelled','DESKTOP_PLUGIN_CANCELLED')){
    if(closed)return exited;fault ||= error;
    if(!closeAttempt){
      try{kill('SIGTERM');}catch(e){fault=e;}
      escalation=setTimeout(()=>{try{kill('SIGKILL');}catch(e){fault=e;}},Math.min(250,closeMs/2));
      closeAttempt=new Promise((yes,no)=>{
        exited.then(yes);
        closeTimer=setTimeout(()=>{const e=failure('Helper physical close unconfirmed','DESKTOP_PLUGIN_CLEANUP');closeAttempt=null;reject(e);no(e);},closeMs);
      });
    }
    return closeAttempt;
  }
  const abort=()=>{stop().catch(()=>{});};
  const release=own(()=>stop(),{busy:()=>!closed});
  signal?.addEventListener('abort',abort,{once:true});
  timer=setTimeout(()=>{stop(failure('Helper timed out','DESKTOP_PLUGIN_TIMEOUT')).catch(()=>{});},timeoutMs);
  child.once('error',e=>{fault ||= e;});
  child.stdin.on('error',e=>{fault ||= e;});
  for(const [stream,isOutput]of[[child.stdout,true],[child.stderr,false]])stream.on('data',data=>{
    bytes+=data.length;
    if(bytes>1024*1024){stop(failure('Helper output exceeded limit')).catch(()=>{});return;}
    if(isOutput)output.push(data);
  });
  child.once('close',(code,sig)=>{
    // A normally exited parent must not leave encoder descendants running.
    try{kill('SIGKILL');}catch(e){fault ||= e;}
    closed=true;clearTimeout(timer);clearTimeout(escalation);clearTimeout(closeTimer);signal?.removeEventListener('abort',abort);resolveExit();
    try{
      if(fault)throw fault;if(code!==0||sig)throw failure('Helper exited unsuccessfully');guard();
      const value=JSON.parse(Buffer.concat(output).toString('utf8'));canonical(value);
      if(!value||value.ok!==true||Object.keys(value).some(k=>!['ok','result'].includes(k)))throw failure('Helper did not complete');
      resolve(value.result);
    }catch(e){reject(e);}
    release().catch(()=>{});
  });
  child.stdin.end(request);if(signal?.aborted)abort();
  return Object.freeze({pid:child.pid,done,close:stop});
}
module.exports={verifiedHelper,startDesktopNodeHelper};
