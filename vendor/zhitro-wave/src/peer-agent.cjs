'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {fail,fields,id,clean}=require('./protocol.cjs');
function createShareReader(shares){
  if(!Array.isArray(shares)||shares.length>20)fail('ZW_INVALID_SHARES');
  const roots=new Map();
  function stat(file,directory=false){const s=fs.lstatSync(file);if(s.isSymbolicLink()||s.uid!==process.getuid()||s.mode&0o022||(directory?!s.isDirectory():!s.isFile()||s.nlink!==1))fail('ZW_UNSAFE_SHARE');return s;}
  for(const share of shares){fields(share,['workspaceId','root'],['workspaceId','root']);id(share.workspaceId);if(!path.isAbsolute(share.root)||roots.has(share.workspaceId))fail('ZW_INVALID_SHARES');stat(share.root,true);const root=fs.realpathSync(share.root);roots.set(share.workspaceId,root);}
  const blocked=name=>name.startsWith('.')||/^(auth|credentials?|secrets?|tokens?|id_rsa)([._-]|$)/i.test(name);
  const allowed=name=>!blocked(name)&&/\.(md|txt|json|csv)$/i.test(name);
  function location(workspaceId,relative,directory=false){
    const root=roots.get(workspaceId);if(!root)fail('ZW_SHARE_NOT_FOUND',404);
    if(typeof relative!=='string'||relative.length>400||relative.includes('\\')||relative.includes('\0')||path.isAbsolute(relative))fail('ZW_SHARE_PATH');
    const segments=relative===''?[]:relative.split('/');if(segments.some(segment=>!segment||segment==='.'||segment==='..'||blocked(segment)))fail('ZW_SHARE_PATH');
    let file=root;const chain=[{file,stat:stat(file,true)}];
    for(let i=0;i<segments.length;i++){file=path.join(file,segments[i]);chain.push({file,stat:stat(file,i<segments.length-1||directory)});}
    if(!directory&&(!segments.length||!allowed(path.basename(file))))fail('ZW_SHARE_TYPE');
    return {root,file,chain};
  }
  function unchanged(chain){for(const row of chain){const s=fs.lstatSync(row.file);if(s.isSymbolicLink()||s.ino!==row.stat.ino||s.dev!==row.stat.dev||s.mtimeMs!==row.stat.mtimeMs||s.size!==row.stat.size)fail('ZW_SHARE_CHANGED',409);}}
  return {
    read(job){
      fields(job,['id','capability','workspaceId','args'],['id','capability','workspaceId','args']);id(job.workspaceId);
      if(job.capability==='device.status'){fields(job.args,[]);return {ok:true,platform:process.platform,scope:'enrolled-openbot-node',capabilities:['device.status','files.list','files.read']};}
      fields(job.args,['path']);const relative=job.args.path===undefined?'':job.args.path;
      if(job.capability==='files.list'){
        const {file,chain}=location(job.workspaceId,relative,true),entries=[];let truncated=false;
        for(const entry of fs.readdirSync(file,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){
          if(entries.length===100){truncated=true;break;}if(entry.isSymbolicLink()||blocked(entry.name)||!entry.isDirectory()&&!allowed(entry.name))continue;
          const s=stat(path.join(file,entry.name),entry.isDirectory());entries.push({name:entry.name,type:entry.isDirectory()?'directory':'file',bytes:entry.isDirectory()?null:s.size});
        }unchanged(chain);return {ok:true,entries,truncated};
      }
      if(job.capability!=='files.read')fail('ZW_UNSUPPORTED_CAPABILITY');
      const {root,file,chain}=location(job.workspaceId,relative),before=chain.at(-1).stat;if(before.size>131072)fail('ZW_SHARE_TOO_LARGE',413);
      const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
      try{
        const opened=fs.fstatSync(fd);if(opened.ino!==before.ino||opened.dev!==before.dev)fail('ZW_SHARE_CHANGED',409);
        const buffer=Buffer.alloc(before.size+1);let count=0,n;while(count<buffer.length&&(n=fs.readSync(fd,buffer,count,buffer.length-count,null)))count+=n;
        const after=fs.fstatSync(fd);if(count!==before.size||after.size!==before.size||after.mtimeMs!==before.mtimeMs)fail('ZW_SHARE_CHANGED',409);unchanged(chain);
        if(!fs.realpathSync(file).startsWith(root+path.sep))fail('ZW_SHARE_PATH');
        const raw=new TextDecoder('utf-8',{fatal:true}).decode(buffer.subarray(0,count));const text=clean(raw,131072,true);
        return {ok:true,text,bytes:Buffer.byteLength(text),sha256:crypto.createHash('sha256').update(text).digest('hex'),filtered:true,executionVerified:false};
      }finally{fs.closeSync(fd);}
    }
  };
}
function openPeerAgent({url,teamId,deviceId,secret,shares,fetchImpl=fetch}){
  const origin=new URL(url);if(!['https:','http:'].includes(origin.protocol)||origin.username||origin.password||origin.pathname!=='/'||origin.search||origin.hash||origin.protocol==='http:'&&!['127.0.0.1','localhost','[::1]'].includes(origin.hostname))fail('ZW_PEER_ORIGIN');
  id(teamId);id(deviceId);if(typeof secret!=='string'||!/^[a-f0-9]{64}$/.test(secret))fail('ZW_INVALID_NODE_KEY');
  const reader=createShareReader(shares),controller=new AbortController();let running=false,work=null,lastError=null;
  async function api(action,value){
    const response=await fetchImpl(origin.origin+'/api/node/'+action,{method:'POST',headers:{authorization:'Bearer '+secret,'content-type':'application/json'},body:JSON.stringify({teamId,deviceId,...value}),signal:AbortSignal.any([controller.signal,AbortSignal.timeout(12000)]),redirect:'manual'});
    let size=0,chunks=[];for await(const chunk of response.body){size+=chunk.length;if(size>1048576)fail('ZW_PEER_RESPONSE_LIMIT');chunks.push(chunk);}const result=JSON.parse(Buffer.concat(chunks).toString('utf8'));if(response.status!==200)fail(/^ZW_/.test(result.code||'')?result.code:'ZW_PEER_UNAVAILABLE',response.status);return result;
  }
  async function loop(){while(!controller.signal.aborted){try{const response=await api('poll',{});if(response.job){let result;try{result=reader.read(response.job);}catch(error){result={ok:false,code:/^ZW_/.test(error.code||'')?error.code:'ZW_SHARE_UNAVAILABLE'};}await api('reply',{requestId:response.job.id,result});}lastError=null;}catch(error){if(controller.signal.aborted)break;lastError=error.code||'ZW_PEER_UNAVAILABLE';if(error.code==='ZW_NODE_AUTH_REQUIRED')break;await new Promise(resolve=>{const timer=setTimeout(done,200);function done(){clearTimeout(timer);controller.signal.removeEventListener('abort',done);resolve();}controller.signal.addEventListener('abort',done,{once:true});});}}running=false;}
  return {start(){if(controller.signal.aborted)fail('ZW_CLOSED');if(!running){running=true;work=loop();}return {running};},wait(){return work;},status(){return {running,lastError,shares:shares.map(row=>row.workspaceId)};},async close(){controller.abort();await work;running=false;}};
}
module.exports={createShareReader,openPeerAgent};
