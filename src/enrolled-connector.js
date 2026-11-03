'use strict';
// Isolated candidate; caller must supply a privileged, previously verified binding.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {spawn}=require('node:child_process');
const {buildSshInvocation}=require('./route-policy');
const {pinnedTlsFetch}=require('./pinned-tls-fetch');
const {NodeClient}=require('./remote');
function fail(code){return Object.assign(new Error(code),{code});}
const identity="import pathlib,hashlib,json,sys;print(json.dumps({'machine':hashlib.sha256(pathlib.Path('/etc/machine-id').read_bytes()).hexdigest()}),flush=True);sys.stdin.buffer.read()";
const quote=s=>"'"+s.replace(/'/g,"'\\''")+"'";
function absolutePath(p){return typeof p==='string'&&path.isAbsolute(p)&&!/[\x00-\x20\x7f%'"\\]/.test(p);}
function classify(s){if(/Host key verification|REMOTE HOST IDENTIFICATION/i.test(s))return 'SSH_HOST_KEY';if(/Permission denied/i.test(s))return 'SSH_AUTH';return 'SSH_FAILED';}
function createEnrolledConnector({spawnImpl=spawn,timeout=15000,killGraceMs=1500,killWaitMs=1500,clientFactory=o=>new NodeClient(o),environment=process.env}={}) {
 return async function connect(record,lanPriority,{remotePort,token,nodeUrl,isCurrent,signal}={}) {
  if(!record||String(record.target||'').includes('@')||!(/^[A-Za-z_][A-Za-z0-9_-]{0,31}$/).test(record.sshUser||'')||!absolutePath(record.identityFile)||!absolutePath(record.knownHostsFile))throw fail('TRUSTED_SSH_CONFIG_REQUIRED');
  if(!Number.isInteger(remotePort)||remotePort<1||remotePort>65535||typeof token!=='string'||!token||typeof isCurrent!=='function')throw fail('IDENTITY_REQUIRED');
  if(signal?.aborted)throw fail('ABORTED');
  let origin;try{const u=new URL(nodeUrl);if(u.protocol!=='https:'||u.username||u.password||u.search||u.hash)throw Error();origin=u.origin;}catch{throw fail('INVALID_NODE_URL');}
  // Do not allow Python/SSH injection or tokens through inherited environment.
  const cleanEnv={PYTHONDONTWRITEBYTECODE:"1"}; for(const k of ['HOME','USER','LOGNAME','SSH_AUTH_SOCK','TMPDIR'])if(typeof environment[k]==='string')cleanEnv[k]=environment[k];
  const inv=buildSshInvocation(record,lanPriority,{env:cleanEnv,proxyDirectory:record.proxyDirectory});
  if(!isCurrent())throw fail('STALE_ROUTE');
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ob-ssh-'))),socketPath=path.join(dir,'s');
  if(Buffer.byteLength(socketPath)>100){fs.rmdirSync(dir);throw fail('SOCKET_PATH_TOO_LONG');}
  // -F /dev/null suppresses both user and system SSH config, including proxy,
  // forwarding, Include, Match exec and SendEnv; only explicitly enrolled auth
  // and our fixed proxy are used. This intentionally doesn't support aliases
  // whose authentication requires other SSH config features.
  const args=['-F','/dev/null',...inv.options,'-T','-o','ExitOnForwardFailure=yes','-o','StreamLocalBindUnlink=no','-o','ForkAfterAuthentication=no',
   '-o','ForwardAgent=no','-o','ForwardX11=no','-o','IdentitiesOnly=yes','-o','UpdateHostKeys=no','-o','GlobalKnownHostsFile=none',
   '-o','UserKnownHostsFile='+record.knownHostsFile,'-i',record.identityFile,'-l',record.sshUser,'-L',socketPath+':127.0.0.1:'+remotePort,inv.target,'python3 -u -c '+quote(identity)];
  let child;try{child=spawnImpl('/usr/bin/ssh',args,{stdio:['pipe','pipe','pipe'],shell:false,env:inv.env});}catch(e){fs.rmdirSync(dir);throw e;}
  const dirIdentity=fs.lstatSync(dir);
  let socketIdentity,stdout='',stderr='',exited=false,closed=false,stopping=false,closing=null;
  child.stdin.on('error',()=>{});child.stdout.on('data',b=>{stdout=(stdout+b).slice(0,4096);});child.stderr.on('data',b=>{stderr=(stderr+b).slice(-4000);});child.on('exit',()=>{exited=true;});child.on('error',()=>{exited=true;});
  const alive=()=>!exited&&!stopping;
  async function close(){if(closed)return;if(closing)return closing;stopping=true;closing=(async()=>{
   const waitForExit=ms=>new Promise(resolve=>{if(exited)return resolve(true);let done=false;const finish=()=>{if(done)return;done=true;clearTimeout(timer);child.removeListener('exit',finish);resolve(exited);};const timer=setTimeout(finish,ms);child.once('exit',finish);if(exited)finish();});
   if(!exited){child.stdin.end();child.kill('SIGTERM');if(!await waitForExit(killGraceMs)){child.kill('SIGKILL');if(!await waitForExit(killWaitMs))throw fail('SSH_CLEANUP_FAILED');}}
   if(!exited)throw fail('SSH_CLEANUP_FAILED');
   const actualDir=fs.lstatSync(dir);
   if(!actualDir.isDirectory()||actualDir.isSymbolicLink()||actualDir.ino!==dirIdentity.ino||actualDir.dev!==dirIdentity.dev)throw fail('SSH_CLEANUP_IDENTITY');
   let actualSocket;try{actualSocket=fs.lstatSync(socketPath);}catch(e){if(e.code!=='ENOENT')throw e;}
   if(actualSocket){if(!socketIdentity||!actualSocket.isSocket()||actualSocket.ino!==socketIdentity.ino||actualSocket.dev!==socketIdentity.dev)throw fail('SSH_CLEANUP_IDENTITY');fs.unlinkSync(socketPath);}
   fs.rmdirSync(dir);closed=true;
  })();try{await closing;}finally{closing=null;}}
  try{
   const deadline=Date.now()+timeout;let machine;
   while(Date.now()<deadline){
    if(signal?.aborted)throw fail('ABORTED');if(exited)throw fail(classify(stderr));
    const end=stdout.indexOf('\n');if(end>=0){try{machine=JSON.parse(stdout.slice(0,end)).machine;}catch{throw fail('SSH_IDENTITY_INVALID');}
     if(machine!==inv.expectedMachine)throw fail('HOST_CHANGED');
     let dirInfo,sockInfo;try{dirInfo=fs.lstatSync(dir);sockInfo=fs.lstatSync(socketPath);}catch(e){if(e.code!=='ENOENT')throw e;}
     if(sockInfo){if(!dirInfo.isDirectory()||dirInfo.isSymbolicLink()||(dirInfo.mode&0o777)!==0o700||dirInfo.uid!==process.getuid()||!sockInfo.isSocket()||sockInfo.uid!==process.getuid())throw fail('SOCKET_UNTRUSTED');socketIdentity=sockInfo;
      if(!alive()||!isCurrent())throw fail('STALE_ROUTE');
      if(!record.tls||!Array.isArray(record.tls.pins))throw fail('TLS_ENROLLMENT_REQUIRED');
      const rawFetch=pinnedTlsFetch(socketPath,origin,{ca:record.tls.ca,serverName:record.tls.serverName,pins:record.tls.pins.map(p=>Buffer.from(p,'hex'))});
      const fetch=(input,init={})=>rawFetch(input,{...init,signal:signal&&init.signal?AbortSignal.any([signal,init.signal]):signal||init.signal});
      const client=clientFactory({url:nodeUrl,token,fetch,timeout:Math.max(1,Math.min(6000,deadline-Date.now()))});
      const info=await client.executionDescribe();
      if(signal?.aborted)throw fail('ABORTED');if(!info?.ok)throw fail('NODE_VERIFY_FAILED');if(info.host?.id!==inv.expectedNodeId)throw fail('HOST_CHANGED');if(!alive()||!isCurrent())throw fail('STALE_ROUTE');
      return {machine,nodeId:info.host.id,privateDir:dir,socketPath,close,isAlive:alive,route:/smart-ssh: connected via (lan|mesh)/.exec(stderr)?.[1]||'verified-ssh'};
     }
    }
    await new Promise(r=>setTimeout(r,20));
   }
   throw fail('SSH_SETUP_TIMEOUT');
  }catch(e){try{await close();}catch(_){e.cleanupFailed=true;Object.defineProperty(e,'retryCleanup',{value:close,enumerable:false});}throw e;}
 };
}
module.exports={createEnrolledConnector};
