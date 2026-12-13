'use strict';
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const {setTimeout:delay}=require('node:timers/promises');
const {atomicWrite}=require('./unified-thread-store');
const {MAX_BYTES,fail,credential,operation}=require('./device-network-protocol');

function openDeviceCredential(dir){
  fs.mkdirSync(dir,{recursive:true,mode:0o700});const s=fs.lstatSync(dir);
  if(!s.isDirectory()||s.isSymbolicLink()||s.mode&0o077||process.getuid&&s.uid!==process.getuid())throw fail('UNSAFE_STORE');
  const file=path.join(dir,'device.json');let value;
  try{const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
    try{const st=fs.fstatSync(fd);if(!st.isFile()||st.nlink!==1||st.mode&0o077||process.getuid&&st.uid!==process.getuid()||st.size>4096)throw fail('UNSAFE_STORE');value=JSON.parse(fs.readFileSync(fd,'utf8'));}finally{fs.closeSync(fd);}
  }catch(e){if(e.code!=='ENOENT')throw e;value={deviceId:crypto.randomUUID(),secret:crypto.randomBytes(32).toString('hex')};atomicWrite(file,value);}
  credential(value);return value;
}
function createDeviceNetworkClient({dir,request,name,platform,execute}){
  const auth=openDeviceCredential(dir);let closed=false,running=false;
  const stop=new AbortController();
  async function call(action,input={},signal){if(closed)throw fail('CLOSED');return request(action,{...input,...auth},{signal:signal?AbortSignal.any([signal,stop.signal]):stop.signal});}
  return {
    id:auth.deviceId,
    register:()=>call('register',{name,platform,executor:typeof execute==='function'}),
    list:()=>call('list'),
    revoke:deviceId=>call('revoke',{targetId:deviceId}),
    offline:()=>call('offline'),
    async tick(){
      if(running||closed||!execute)return false;running=true;
      try{
        const {job}=await call('poll');if(!job)return false;
        let response;
        try{response=await execute(operation(job.operation),{signal:stop.signal});}
        catch{response={status:502,body:{ok:false,code:'NETWORK_EXECUTION_UNCERTAIN',message:'连接中断，执行结果未知；请先核对任务，不要重复提交。'}};}
        if(!closed)await call('complete',{requestId:job.requestId,delivery:job.delivery,response});
        return true;
      }finally{running=false;}
    },
    // A fetch adapter for the existing NodeClient / RemoteExecution stack.
    // Its synthetic URL is never fetched and its placeholder bearer is ignored.
    fetchFor(targetId){return async(url,options={})=>{
      const u=new URL(url);if(u.origin!=='https://openbot-device.invalid')throw fail('INVALID_TARGET');
      const op=operation({method:options.method||'GET',path:u.pathname+u.search,...(options.body===undefined?{}:{body:JSON.parse(options.body)})});
      const requestId=crypto.randomUUID(),signal=options.signal?AbortSignal.any([options.signal,stop.signal]):stop.signal;
      await call('request',{targetId,requestId,operation:op},signal);
      // Never resubmit the operation, even if the first response is lost.
      for(let i=0;i<240;i++){
        const result=await call('result',{requestId},signal);
        if(result.status==='done'&&result.response)return new Response(JSON.stringify(result.response.body),{status:result.response.status,headers:{'content-type':'application/json'}});
        if(!['queued','dispatched'].includes(result.status))throw fail('RESULT_UNCERTAIN',409);
        await delay(250,undefined,{signal});
      }
      throw fail('RESULT_UNCERTAIN',504);
    };},
    close(){closed=true;stop.abort();}
  };
}
function createLocalNodeExecutor({url,token,fetch=globalThis.fetch}){
  if(typeof url!=='string'||!/^http:\/\/(?:127\.0\.0\.1|\[::1\]):\d+\/?$/.test(url)||typeof token!=='string'||!token||token.length>8192||/\s/.test(token))throw fail('INVALID_LOCAL_NODE');
  const base=new URL(url).origin;
  const redact=value=>typeof value==='string'?value.split(token).join('[redacted]').split(encodeURIComponent(token)).join('[redacted]'):Array.isArray(value)?value.map(redact):value&&typeof value==='object'?Object.fromEntries(Object.entries(value).map(([k,v])=>[redact(k),redact(v)])):value;
  return async(value,{signal}={})=>{
    const op=operation(value);
    const res=await fetch(base+op.path,{method:op.method,headers:{authorization:'Bearer '+token,'content-type':'application/json'},...(op.body===undefined?{}:{body:JSON.stringify(op.body)}),redirect:'error',signal:signal?AbortSignal.any([signal,AbortSignal.timeout(55000)]):AbortSignal.timeout(55000)});
    let bytes=0;const parts=[];
    if(Number(res.headers.get('content-length'))>MAX_BYTES){await res.body?.cancel();throw fail('RESPONSE_TOO_LARGE');}
    for await(const chunk of res.body){bytes+=chunk.length;if(bytes>MAX_BYTES)throw fail('RESPONSE_TOO_LARGE');parts.push(chunk);}
    const body=redact(JSON.parse(Buffer.concat(parts).toString('utf8')));
    if(typeof body?.ok!=='boolean')throw fail('INVALID_RESPONSE');
    return {status:res.status,body};
  };
}
module.exports={createDeviceNetworkClient,createLocalNodeExecutor};
