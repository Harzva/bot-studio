'use strict';
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const os=require('node:os');
const {setTimeout:delay}=require('node:timers/promises');
const {HumanTeamClient}=require('./human-team-client');
const {createDeviceNetworkClient}=require('./device-network-client');
const {account,digest}=require('./device-network-protocol');
const fail=code=>Object.assign(new Error(code),{code});
const uidOK=st=>typeof process.getuid!=='function'||st.uid===process.getuid();

// Check before mkdir/open so an existing symlink cannot redirect either operation.
function noSymlinks(file){
  if(!path.isAbsolute(file||''))throw fail('DEVICE_UNSAFE_STORE');
  let current=path.parse(file).root;
  for(const part of path.resolve(file).slice(current.length).split(path.sep).filter(Boolean)){
    current=path.join(current,part);
    try{if(fs.lstatSync(current).isSymbolicLink())throw fail('DEVICE_UNSAFE_STORE');}
    catch(error){if(error.code==='ENOENT')break;throw error;}
  }
}
function privateDirectory(dir,{create=false}={}){
  noSymlinks(dir);
  if(create)fs.mkdirSync(dir,{recursive:true,mode:0o700});
  const st=fs.lstatSync(dir);
  if(!st.isDirectory()||st.isSymbolicLink()||!uidOK(st)||(st.mode&0o7777)!==0o700)throw fail('DEVICE_UNSAFE_STORE');
}
function readPrivateFile(file,maxBytes=8192){
  noSymlinks(file);
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  try{
    const st=fs.fstatSync(fd);
    if(!st.isFile()||st.nlink!==1||!uidOK(st)||(st.mode&0o7777)!==0o600||st.size>maxBytes)throw fail('DEVICE_UNSAFE_STORE');
    return fs.readFileSync(fd);
  }finally{fs.closeSync(fd);}
}
function openEncryptedClient({home,create=false,fetch=globalThis.fetch}){
  privateDirectory(home,{create});
  const dir=path.join(home,'account');privateDirectory(dir,{create});
  const settings=path.join(dir,'settings.json'),keyFile=path.join(home,'session.key');
  // Never silently replace a lost key for an existing encrypted credential.
  let existing;
  try{existing=JSON.parse(readPrivateFile(settings,65536));}catch(error){if(error.code!=='ENOENT')throw error;}
  let key;
  try{key=readPrivateFile(keyFile,32);}catch(error){
    if(error.code!=='ENOENT'||!create||existing?.credential)throw error;
    const fresh=crypto.randomBytes(32);
    let fd;
    try{fd=fs.openSync(keyFile,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o600);fs.writeFileSync(fd,fresh);fs.fsyncSync(fd);}
    catch(cause){if(cause.code!=='EEXIST')throw cause;}
    finally{if(fd!==undefined)fs.closeSync(fd);fresh.fill(0);}
    key=readPrivateFile(keyFile,32);
  }
  if(key.length!==32)throw fail('DEVICE_UNSAFE_STORE');
  const aad=Buffer.from('openbot.device-session/1');
  const encrypt=token=>{
    const nonce=crypto.randomBytes(12),cipher=crypto.createCipheriv('aes-256-gcm',key,nonce);cipher.setAAD(aad);
    const ciphertext=Buffer.concat([cipher.update(token,'utf8'),cipher.final()]);
    return Buffer.concat([Buffer.from([1]),nonce,cipher.getAuthTag(),ciphertext]);
  };
  const decrypt=encrypted=>{
    if(encrypted.length<30||encrypted[0]!==1)throw fail('DEVICE_UNSAFE_STORE');
    const decipher=crypto.createDecipheriv('aes-256-gcm',key,encrypted.subarray(1,13));decipher.setAAD(aad);decipher.setAuthTag(encrypted.subarray(13,29));
    return Buffer.concat([decipher.update(encrypted.subarray(29)),decipher.final()]).toString('utf8');
  };
  let client;
  try{client=new HumanTeamClient({dir,encrypt,decrypt,persistSession:true,fetch});}catch(error){key.fill(0);throw error;}
  const close=client.close.bind(client);client.close=()=>{close();key.fill(0);};
  return client;
}
const authFailure=error=>[401,403].includes(error?.status)||['HT_CLIENT_AUTH_REQUIRED','HT_AUTH_REQUIRED','HT_PASSWORD_CHANGE_REQUIRED'].includes(error?.code);
const retryable=error=>error?.code==='HT_CLIENT_NETWORK'||[408,429].includes(error?.status)||error?.status>=500&&error?.status<=599;
// Only structured, known evidence is diagnostic; never copy remote error text/code.
const errorCategory=error=>authFailure(error)?'authentication':error?.status===408?'timeout':error?.status===429?'rate_limited':
  Number.isInteger(error?.status)&&error.status>=500&&error.status<=599?'server':error?.code==='HT_CLIENT_NETWORK'?'network':'unknown';

async function runDeviceNetworkDaemon({home,client,signal,execute,name=os.hostname(),platform=process.platform,
  sleep=delay,now=Date.now,onEvent=()=>{},createPeer=createDeviceNetworkClient,heartbeatMs=15000,pollMs=1000,backoffMs=1000,maxBackoffMs=60000}){
  privateDirectory(home);
  let peer,attempt=0,connected=false,last=0,owner;
  // Failures since the last successful registration or executor poll/tick;
  // independent of attempt, which retains the existing backoff semantics.
  let consecutiveFailures=0,lastHeartbeatAt=null;
  const diagnostics=()=>({consecutiveFailures,lastHeartbeatAt});
  // register is the existing presence heartbeat. Do not infer it from identity,
  // process liveness, a poll, or offline cleanup. Times are Unix milliseconds.
  const registered=()=>{last=now();lastHeartbeatAt=last;consecutiveFailures=0;};
  try{
    while(!signal?.aborted){
      try{
        if(!connected){
          // status and principal always resolve through the existing identity client.
          const status=await client.status();
          if(!status.signedIn)throw fail('HT_CLIENT_AUTH_REQUIRED');
          const principal=await client.principal(),identity=account(principal);
          if(owner&&owner!==identity)throw fail('HT_CLIENT_SESSION_CHANGED');
          owner=identity;
          if(!peer){
            const devices=path.join(home,'devices');privateDirectory(devices,{create:true});
            const dir=path.join(devices,digest([identity,new URL(status.nodeURL).origin]));privateDirectory(dir,{create:true});
            const executeWithStop=execute?(operation,options={})=>execute(operation,{...options,signal:signal?AbortSignal.any([options.signal,signal].filter(Boolean)):options.signal}):undefined;
            peer=createPeer({dir,request:(action,input,options={})=>client.network(action,input,{...options,signal:action==='offline'?AbortSignal.timeout(3000):signal?AbortSignal.any([options.signal,signal].filter(Boolean)):options.signal}),name,platform,execute:executeWithStop});
          }
          if(signal?.aborted)break;
          await peer.register();registered();connected=true;
          onEvent({type:'connected',deviceId:peer.id,executor:Boolean(execute),...diagnostics()});
        }
        if(now()-last>=heartbeatMs){await peer.register();registered();onEvent({type:'heartbeat',...diagnostics()});}
        // tick claims a new delivery once; a failed delivery/complete is never replayed here.
        const worked=execute?await peer.tick():false;
        if(execute)consecutiveFailures=0;
        attempt=0;
        // Drain sequential deliveries immediately; pollMs is an empty-queue
        // backoff, so queued UI reads do not each add an idle delay.
        if(!worked)await sleep(pollMs,undefined,{signal});
      }catch(error){
        if(signal?.aborted)break;
        consecutiveFailures++;
        if(authFailure(error)||!retryable(error)){
          onEvent({type:'disconnected',...diagnostics(),errorCategory:errorCategory(error)});
          throw error;
        }
        connected=false;
        const wait=Math.min(maxBackoffMs,backoffMs*2**Math.min(attempt++,16));
        onEvent({type:'reconnecting',delayMs:wait,...diagnostics(),errorCategory:errorCategory(error)});
        try{await sleep(wait,undefined,{signal});}catch(cause){if(!signal?.aborted)throw cause;}
      }
    }
  }finally{
    // Offline is best effort and bounded by the request adapter; credentials remain enrolled.
    try{await peer?.offline();}catch{}
    peer?.close();client.close();
  }
}
module.exports={openEncryptedClient,runDeviceNetworkDaemon,readPrivateFile,privateDirectory};
