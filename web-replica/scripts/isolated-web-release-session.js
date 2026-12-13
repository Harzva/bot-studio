'use strict';

// Isolation-only coordinator. Owns the real child handle from spawn to exit;
// never accepts a PID or a caller-supplied stdout line as proof of drain.
const fs=require('node:fs'),path=require('node:path');
const {spawn}=require('node:child_process');
const {setTimeout:wait}=require('node:timers/promises');
const {rollback}=require('./isolated-native-rollback');
function fail(code){throw Object.assign(Error(code),{code});}
function key(p){
 if(fs.realpathSync(p)!==p)fail('STATE_IDENTITY_CHANGED');
 const a=fs.lstatSync(p);
 if(!a.isDirectory()||a.uid!==process.getuid()||(a.mode&0o077))fail('STATE_IDENTITY_CHANGED');
 return a.dev+':'+a.ino;
}
async function start({root,pin}){
 const state=path.join(root,'candidate-state'),previous=path.join(root,'previous-state'),link=path.join(root,'current');
 const roots=[root,previous,state],keys=roots.map(key);
 if(!pin||![pin.root,pin.previous,pin.candidate].every((x,i)=>Array.isArray(x)&&x.join(':')===keys[i]))fail('STATE_IDENTITY_CHANGED');
 function current(){
  if(!roots.every((p,i)=>key(p)===keys[i])||fs.readlinkSync(link)!=='candidate-state')fail('STATE_IDENTITY_CHANGED');
 }
 current();
 const home=fs.mkdtempSync(path.join(root,'.test-home-'));
 const runtime=fs.mkdtempSync(path.join(root,'.test-runtime-'));
 const cli=path.resolve(__dirname,'../bin/botstudio-web.js');
 const c=spawn(process.execPath,[cli,'--host','127.0.0.1','--port','0','--profile','isolated-rollback-proof',
  '--state-dir',state,'--no-open','--release-drain','--test-echo-llm'],
  {cwd:root,env:{HOME:home,PATH:'/usr/bin:/bin',BOTSTUDIO_WEB_RUNTIME_ROOT:runtime},stdio:['ignore','pipe','pipe']});
 const lines=[];
 let buffer='',outcome,err=false;
 c.stderr.resume();
 c.stdout.setEncoding('utf8');
 c.stdout.on('data',s=>{
  buffer+=s;
  for(;;){
   const at=buffer.indexOf('\n');if(at<0)break;
   if(lines.length<100)lines.push(buffer.slice(0,at).replace(/\r$/,''));
   buffer=buffer.slice(at+1);
  }
  if(buffer.length>8192){err=true;buffer='';}
 });
 c.on('error',()=>{err=true;});
 const ended=new Promise(resolve=>c.once('close',(code,signal)=>{outcome={code,signal};resolve(outcome);}));
 async function until(fn,ms){
  const end=Date.now()+ms;
  while(Date.now()<end){
   const x=fn();if(x)return x;
   if(err||outcome)break;
   await wait(15);
  }
  const x=fn();if(x)return x;
  fail('DRAIN_NOT_CONFIRMED');
 }
 let claimed=false,valid;
 function noPriorReceipt(){
  if(!claimed||!valid)fail('DRAIN_NOT_CONFIRMED');
 }
 try{
  const listening=await until(()=>lines.map(s=>s.match(/^\[botstudio-web\] listening on (http:\/\/127\.0\.0\.1:[1-9][0-9]*) mode=ISOLATED_PROFILE profileHash=(\S+) pid=([0-9]+)$/)).find(Boolean),6000);
  if(+listening[3]!==c.pid)fail('LAUNCH_NOT_CONFIRMED');
  current();
  return Object.freeze({
   url:listening[1],
   async drain(){
    current();
    if(claimed||outcome||err)fail('DRAIN_NOT_CONFIRMED');
    claimed=true;
    const from=lines.length;
    if(!c.kill('SIGUSR2'))fail('DRAIN_NOT_CONFIRMED');
    await until(()=>outcome,8000);
    const tail=lines.slice(from);
    const starts=tail.filter(x=>x==='[botstudio-web] release-drain started');
    const completes=tail.filter(x=>x==='[botstudio-web] release-drain complete');
    if(err||outcome.code!==0||outcome.signal!==null||starts.length!==1||completes.length!==1||
       tail.indexOf(starts[0])>tail.indexOf(completes[0])||tail.some(x=>/refused busy|drain failed/.test(x)))fail('DRAIN_NOT_CONFIRMED');
    current();
    valid=Object.freeze({}); // unforgeable against caller input by identity
    return valid;
   },
   rollback(receipt){
    noPriorReceipt();
    if(receipt!==valid)fail('DRAIN_RECEIPT_NOT_FOR_THIS_LAUNCH');
    valid=null; // one attempt; re-authoring requires a new confirmed launch
    current();
    return rollback(root,pin);
   },
   async closeWithoutReceipt(){
    valid=null;
    if(!outcome)c.kill('SIGTERM');
    return ended;
   },
  });
 }catch(e){
  if(!outcome)c.kill('SIGTERM');
  await ended;
  throw e;
 }
}
async function launchIsolatedCandidate(args){
 key(args.root);
 const lock=path.join(args.root,'.release-session-lock');
 try{fs.mkdirSync(lock,{mode:0o700});}
 catch(e){if(e.code==='EEXIST')fail('RELEASE_SESSION_BUSY');throw e;}
 let released=false;
 function release(){if(!released){fs.rmdirSync(lock);released=true;}}
 try{
  const session=await start(args);
  return Object.freeze({...session,async closeWithoutReceipt(){
   const outcome=await session.closeWithoutReceipt();
   release();
   return outcome;
  }});
 }catch(e){release();throw e;}
}
module.exports={launchIsolatedCandidate};
