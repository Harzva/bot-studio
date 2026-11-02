'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { MAX_DATA_BYTES } = require('./desktop-plugin-contract');
const error = (message, code='DESKTOP_PLUGIN_DOWNLOAD') => Object.assign(new Error(message),{code});
function urlInScope(value,origins){
  const u=new URL(value);
  if(u.protocol!=='https:'||u.username||u.password||u.hash||!origins.includes(u.origin))throw error('Download destination is outside publisher trust');
  return u;
}
async function readResponse(url,{fetch,origins,maximum,exactBytes,signal}){
  let current=urlInScope(url,origins),response;
  for(let hops=0;hops<=5;hops++){
    signal.throwIfAborted();response=await fetch(current.href,{redirect:'manual',signal});
    if([301,302,303,307,308].includes(response.status)){
      const location=response.headers.get('location');await response.body?.cancel();
      if(!location||hops===5)throw error('Too many download redirects');
      current=urlInScope(new URL(location,current).href,origins);continue;
    }break;
  }
  if(!response.ok||!response.body){await response.body?.cancel();throw error('Plugin download returned HTTP '+response.status);}
  const header=response.headers.get('content-length');
  if(header!==null&&(!/^\d+$/.test(header)||Number(header)>maximum||exactBytes!==undefined&&Number(header)!==exactBytes)){await response.body.cancel();throw error('Download length differs from release');}
  const chunks=[],reader=response.body.getReader();let size=0,done=false;
  try{
    while(true){signal.throwIfAborted();const next=await reader.read();if(next.done){done=true;break;}const b=Buffer.from(next.value);size+=b.length;if(size>maximum)throw error('Plugin download exceeded size limit');chunks.push(b);}
  }finally{if(!done)await reader.cancel().catch(()=>{});reader.releaseLock();}
  signal.throwIfAborted();if(exactBytes!==undefined&&size!==exactBytes)throw error('Plugin download is incomplete');
  return Buffer.concat(chunks);
}
function createDesktopPluginDownloads({fetch=globalThis.fetch,origins,timeoutMs=60000}={}){
  if(typeof fetch!=='function'||!Array.isArray(origins)||!origins.length||origins.some(x=>urlInScope(x,origins).origin!==x)||!Number.isSafeInteger(timeoutMs)||timeoutMs<20||timeoutMs>180000)throw error('Invalid plugin transport configuration');
  const read=async(url,options,signal)=>{
    const deadline=new AbortController(),timer=setTimeout(()=>deadline.abort(error('Plugin transport timed out','DESKTOP_PLUGIN_TIMEOUT')),timeoutMs),combined=signal?AbortSignal.any([signal,deadline.signal]):deadline.signal;
    // Race also bounds a faulty injected transport which ignores AbortSignal.
    let abort;
    try{return await Promise.race([readResponse(url,{fetch,origins,...options,signal:combined}),new Promise((_,reject)=>{abort=()=>reject(combined.reason);if(combined.aborted)abort();else combined.addEventListener('abort',abort,{once:true});})]);}
    finally{clearTimeout(timer);combined.removeEventListener('abort',abort);}
  };
  return Object.freeze({
    async catalog(url,{signal}={}){return JSON.parse((await read(url,{maximum:MAX_DATA_BYTES},signal)).toString('utf8'));},
    async artifact(release,directory,{signal}={}){
      const pin=release.artifact,bytes=await read(pin.url,{maximum:pin.bytes,exactBytes:pin.bytes},signal);
      if(crypto.createHash('sha256').update(bytes).digest('hex')!==pin.sha256)throw error('Plugin archive digest differs','DESKTOP_PLUGIN_INTEGRITY');
      const s=fs.lstatSync(directory);if(!s.isDirectory()||s.isSymbolicLink()||s.mode&0o077||s.uid!==process.getuid()||fs.realpathSync(directory)!==directory)throw error('Download scratch must be a private physical directory');
      const file=path.join(directory,'.plugin-download-'+crypto.randomUUID()+'.tgz');fs.writeFileSync(file,bytes,{flag:'wx',mode:0o600});
      return {file,remove(){try{fs.unlinkSync(file);}catch(e){if(e.code!=='ENOENT')throw e;}}};
    }
  });
}
module.exports={createDesktopPluginDownloads};
