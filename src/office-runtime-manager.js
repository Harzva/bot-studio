'use strict';
const fs=require('node:fs'), fsp=fs.promises, path=require('node:path'), crypto=require('node:crypto'), zlib=require('node:zlib'), {spawn}=require('node:child_process');
const {fetchDesktopCapture}=require('./desktop-capture-download');
const {defaultRelease,NATIVE_EXECUTABLE,validateRelease,verifyEngine,verifyEngineSync,verifyInstalledSync,engineDirectory}=require('./office-runtime-integrity');
const {smokeOfficeEngine}=require('./office-runtime-smoke');
const hash=(algorithm,b)=>crypto.createHash(algorithm).update(b).digest(algorithm==='sha512'?'base64':'hex');
const abortError=()=>Object.assign(new Error('Office runtime operation cancelled'),{name:'AbortError'});
function check(signal){if(signal?.aborted) throw signal.reason || abortError();}
function privateDir(p) { fs.mkdirSync(p,{recursive:true,mode:0o700}); const s=fs.lstatSync(p); if(!s.isDirectory() || s.isSymbolicLink() || s.uid!==process.getuid() || (s.mode&0o077)) throw Error(`Unsafe office runtime directory: ${p}`); }
async function syncTree(p,signal){for(const entry of await fsp.readdir(p,{withFileTypes:true})){check(signal);const q=path.join(p,entry.name);if(entry.isDirectory())await syncTree(q,signal);else {const fd=await fsp.open(q,'r');try{await fd.sync();}finally{await fd.close();}}}const dir=await fsp.open(p,'r');try{await dir.sync();}finally{await dir.close();}}
function fsyncDir(p){const fd=fs.openSync(p,'r');try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}}
function run(cmd,args,signal,timeout=20000){return new Promise((resolve,reject)=>{check(signal); const child=spawn(cmd,args,{stdio:['ignore','pipe','pipe']});let output='',done=false;const timer=setTimeout(()=>child.kill('SIGKILL'),timeout);const abort=()=>child.kill('SIGKILL');signal?.addEventListener('abort',abort,{once:true});for(const stream of [child.stdout,child.stderr])stream.on('data',b=>{if(output.length<16384)output+=b.toString()});child.on('error',e=>{if(!done){done=true;clearTimeout(timer);signal?.removeEventListener('abort',abort);reject(e)}});child.on('close',(code,sig)=>{if(done)return;done=true;clearTimeout(timer);signal?.removeEventListener('abort',abort);if(signal?.aborted)return reject(signal.reason||abortError()); if(sig)return reject(Error(`${cmd} terminated: ${sig}`));resolve({code,output});});});}
function secureRoot(root){
 let current=path.parse(root).root;for(const part of path.relative(current,root).split(path.sep).filter(Boolean)){current=path.join(current,part);try{const st=fs.lstatSync(current);if(!st.isDirectory()||st.isSymbolicLink())throw Error(`Unsafe office runtime ancestor: ${current}`);}catch(e){if(e.code!=='ENOENT')throw e;fs.mkdirSync(current,{mode:0o700});}}privateDir(root);
}
async function extractArchive(fd,dest,r,signal){
 const limit=r.files.reduce((n,f)=>n+f.size,0)+r.files.length*10240+1048576;
 const {Readable}=require('node:stream');const {finished}=require('node:stream/promises');const input=Readable.from((async function*(){let offset=0;for(;;){check(signal);const chunk=Buffer.allocUnsafe(65536);const {bytesRead}=await fd.read(chunk,0,chunk.length,offset);if(!bytesRead)return;offset+=bytesRead;yield chunk.subarray(0,bytesRead);}})());const gunzip=zlib.createGunzip();input.on('error',e=>gunzip.destroy(e));input.pipe(gunzip);
 const abort=()=>{input.destroy();gunzip.destroy(signal.reason||abortError());};signal.addEventListener('abort',abort,{once:true});
 let total=0,buffer=Buffer.alloc(0),ended=false,complete=false;const iterator=gunzip[Symbol.asyncIterator]();
 async function take(n){while(buffer.length<n&&!ended){check(signal);const part=await iterator.next();if(part.done){ended=true;break;}total+=part.value.length;if(total>limit)throw Error('Office archive exceeds unpacked limit');buffer=buffer.length?Buffer.concat([buffer,part.value]):part.value;}if(buffer.length<n)throw Error('Truncated office archive');const result=buffer.subarray(0,n);buffer=buffer.subarray(n);return result;}
 const field=(h,a,n)=>h.subarray(a,a+n).toString('utf8').replace(/\0.*$/s,'');const expected=new Map(r.files.map(f=>[f.path,f]));
 try{while(true){check(signal);const h=await take(512);if(h.every(x=>x===0))break;const saved=parseInt(field(h,148,8).trim(),8);let calculated=0;for(let i=0;i<512;i++)calculated+=(i>=148&&i<156)?32:h[i];if(saved!==calculated)throw Error('Invalid tar header');if(h[156]!==0&&h[156]!==48)throw Error('Unsupported tar entry type');let name=field(h,0,100),prefix=field(h,345,155);if(prefix)name=prefix+'/'+name;if(!name.startsWith('package/'))throw Error('Unexpected archive path');const rel=name.slice(8),entry=expected.get(rel),size=parseInt(field(h,124,12).trim(),8),mode=parseInt(field(h,100,8).trim(),8)&0o777;if(!entry||!Number.isSafeInteger(size)||size!==entry.size||mode!==entry.mode)throw Error(`Unexpected archive entry: ${rel}`);
  const target=path.join(dest,...rel.split('/'));fs.mkdirSync(path.dirname(target),{recursive:true,mode:0o700});const out=await fsp.open(target,'wx',entry.mode),digest=crypto.createHash('sha256');try{let left=size;while(left){check(signal);const chunk=await take(Math.min(left,65536));digest.update(chunk);let offset=0;while(offset<chunk.length){const x=await out.write(chunk,offset,chunk.length-offset);offset+=x.bytesWritten;}left-=chunk.length;}await out.chmod(entry.mode);}finally{await out.close();}if(digest.digest('hex')!==entry.sha256)throw Error(`Archive content mismatch: ${rel}`);expected.delete(rel);const pad=(512-size%512)%512;if(pad)await take(pad);
 }
 if(expected.size)throw Error('Archive missing files');if(buffer.some(x=>x!==0))throw Error('Invalid tar trailer');while(!ended){const part=await iterator.next();if(part.done){ended=true;break;}total+=part.value.length;if(total>limit||part.value.some(x=>x!==0))throw Error('Invalid tar trailer');}complete=true;
 }finally{signal.removeEventListener('abort',abort);if(!complete){input.destroy();gunzip.destroy();}await Promise.allSettled([finished(input),finished(gunzip)]);}
}
function abortable(promise, signal, late) {
  return new Promise((resolve,reject)=>{
    let settled=false;
    const onAbort=()=>{if(!settled){settled=true;reject(signal.reason||abortError());}};
    signal.addEventListener('abort',onAbort,{once:true});
    if(signal.aborted)onAbort();
    Promise.resolve(promise).then(value=>{if(settled){try{late?.(value);}catch(_){}return;}settled=true;signal.removeEventListener('abort',onAbort);resolve(value);},error=>{if(settled)return;settled=true;signal.removeEventListener('abort',onAbort);reject(error);});
  });
}
function dispose(body){try{const p=body?.cancel();p?.catch(()=>{});}catch(_){}}
function freezeDeep(value){if(value&&typeof value==='object'){for(const x of Object.values(value))freezeDeep(x);Object.freeze(value);}return value;}
class OfficeRuntimeManager {
 constructor({root,release=defaultRelease,fetchImpl=fetchDesktopCapture,onChanged=()=>{},smoke=smokeOfficeEngine,timeoutMs=120000}={}){
  if(!root||!path.isAbsolute(root))throw Error('Office runtime root must be absolute');
  if(!Number.isFinite(timeoutMs)||timeoutMs<=0)throw Error('Invalid office download timeout');
  this.root=path.resolve(root);this.release=freezeDeep(validateRelease(JSON.parse(JSON.stringify(release))));this.fetch=fetchImpl;this.onChanged=onChanged;this.smoke=smoke;this.timeoutMs=timeoutMs;this.current=null;this.active=null;this.closed=false;this.progress=null;this.lastError=null;
 }
 _installedStatus(){return verifyInstalledSync(this.root,this.release);}
 status(){const base=this._installedStatus();return {...base,sourceState:base.state,...(this.progress||{}),error:this.lastError,totalBytes:this.release.archiveBytes};}
 resolvePackage(){const dir=engineDirectory(this.root,this.release);if(!this._installedStatus().ok)return null;return path.join(dir,'package.json');}
 _progress(state,bytes=0){this.progress={state,bytes,totalBytes:this.release.archiveBytes};try{this.onChanged({...this.progress,version:this.release.version,error:null});}catch(_){}}
 cancel(){this.current?.abort(abortError());}
 async close(){this.closed=true;this.cancel();if(this.active)await this.active.catch(()=>{});}
 download({signal}={}){return this._install(async(stage,s,controller)=>{
  const timer=setTimeout(()=>controller.abort(Object.assign(new Error('Office download timed out'),{code:'OFFICE_DOWNLOAD_TIMEOUT'})),this.timeoutMs);let reader;
  try{
   this._progress('downloading');let url=this.release.url,res;
   for(let i=0;i<5;i++){
    check(s);const u=new URL(url);if(u.protocol!=='https:'||u.hostname!=='registry.npmjs.org'||u.port||u.username||u.password)throw Error('Untrusted office download URL');
    res=await abortable(this.fetch(url,{signal:s,redirect:'manual'}),s,r=>dispose(r?.body));
    if([301,302,303,307,308].includes(res.status)){const loc=res.headers.get('location');dispose(res.body);if(!loc)throw Error('Missing redirect location');url=new URL(loc,url).href;res=null;continue;}break;
   }
   if(!res||res.status!==200||!res.body){dispose(res?.body);throw Error(`Office download failed: ${res?.status}`);}
   const len=res.headers.get('content-length');if(len!==null&&Number(len)!==this.release.archiveBytes){dispose(res.body);throw Error('Office download size mismatch');}
   reader=res.body.getReader();const file=path.join(stage,'archive.tgz');const fd=fs.openSync(file,'wx',0o600);let count=0;
   try{while(true){const item=await abortable(reader.read(),s);if(item.done)break;const chunk=Buffer.from(item.value);count+=chunk.length;if(count>this.release.archiveBytes)throw Error('Office download too large');let offset=0;while(offset<chunk.length)offset+=fs.writeSync(fd,chunk,offset,chunk.length-offset);this._progress('downloading',count);}fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
   if(count!==this.release.archiveBytes)throw Error('Office download truncated');this._progress('installing',count);return await this._archive(file,stage,s);
  }finally{clearTimeout(timer);if(reader){try{const p=reader.cancel();p?.catch(()=>{});}catch(_){}try{reader.releaseLock();}catch(_){}}}
 },signal);}
 importArchive(file,{signal}={}){return this._install((stage,s)=>this._archive(file,stage,s),signal);}
 async _archive(file,stage,signal){
  check(signal);let fd;try{fd=await fsp.open(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);const before=await fd.stat();if(!before.isFile()||before.size!==this.release.archiveBytes)throw Error('Invalid office archive');const sha256=crypto.createHash('sha256'),sha512=crypto.createHash('sha512'),buffer=Buffer.allocUnsafe(1024*1024);let offset=0;while(offset<before.size){check(signal);const {bytesRead}=await fd.read(buffer,0,Math.min(buffer.length,before.size-offset),offset);if(!bytesRead)throw Error('Office archive truncated');sha256.update(buffer.subarray(0,bytesRead));sha512.update(buffer.subarray(0,bytesRead));offset+=bytesRead;}if(sha256.digest('hex')!==this.release.archiveSha256||sha512.digest('base64')!==this.release.archiveSha512)throw Error('Office archive checksum mismatch');const dest=path.join(stage,'package');privateDir(dest);await extractArchive(fd,dest,this.release,signal);const after=await fd.stat(),atPath=await fsp.lstat(file);if(before.dev!==after.dev||before.ino!==after.ino||before.size!==after.size||before.mtimeMs!==after.mtimeMs||before.ctimeMs!==after.ctimeMs||!atPath.isFile()||after.dev!==atPath.dev||after.ino!==atPath.ino||after.size!==atPath.size||after.mtimeMs!==atPath.mtimeMs||after.ctimeMs!==atPath.ctimeMs)throw Error('Office archive changed during read');return dest;}finally{try{await fd?.close();}catch(e){if(e.code!=='EBADF')throw e;}}
 }
 migratePackage(source,{signal}={}){return this._install(async(stage,s)=>{check(s);if(!verifyEngineSync(source,this.release).ok)throw Error('Migration source failed verification');const dest=path.join(stage,'package');privateDir(dest);for(const f of this.release.files){check(s);const to=path.join(dest,...f.path.split('/'));fs.mkdirSync(path.dirname(to),{recursive:true,mode:0o700});await fsp.copyFile(path.join(source,...f.path.split('/')),to,fs.constants.COPYFILE_EXCL);await fsp.chmod(to,f.mode);}if(!verifyEngineSync(source,this.release).ok)throw Error('Migration source changed');return dest;},signal);}
 _install(prepare,external){
  if(this.closed)return Promise.reject(Error('Office runtime manager closed'));if(this.active)return Promise.reject(Error('Office runtime operation already running'));
  const controller=new AbortController();this.current=controller;this.lastError=null;this._progress('installing');
  const work=this._perform(prepare,external,controller);this.active=work;
  work.then(()=>{if(this.active===work)this.active=null;},()=>{if(this.active===work)this.active=null;});return work;
 }
 async _perform(prepare,external,controller){
  const relay=()=>controller.abort(external.reason||abortError());external?.addEventListener('abort',relay,{once:true});if(external?.aborted)relay();let lock,stage,published=false;
  try{
   check(controller.signal);secureRoot(this.root);if(fs.realpathSync(this.root)!==this.root)throw Error('Office runtime root must not contain symlinks');const versions=path.join(this.root,'versions');privateDir(versions);const lockPath=path.join(this.root,'.install-lock');try{fs.mkdirSync(lockPath,{mode:0o700});lock=lockPath;}catch(e){if(e.code==='EEXIST')throw Error('Office runtime install is locked');throw e;}
   fs.writeFileSync(path.join(lock,'owner.json'),JSON.stringify({pid:process.pid,started:new Date().toISOString()}),{mode:0o600,flag:'wx'});
   const existing=this._installedStatus();if(existing.ok)return existing;
   const versionRoot=path.join(versions,`${this.release.version}-${this.release.archiveSha256.slice(0,16)}`);try{fs.lstatSync(versionRoot);throw Error('Existing office runtime version is invalid; preserved and cannot be replaced while consumers may be active');}catch(e){if(e.code!=='ENOENT')throw e;}
   stage=fs.mkdtempSync(path.join(this.root,'.stage-'));const pkg=await prepare(stage,controller.signal,controller);check(controller.signal);this._progress('installing',this.progress?.bytes||0);
   const verify=await verifyEngine(pkg,this.release,controller.signal);if(!verify.ok)throw Error(`Office runtime verification failed: ${verify.errors.slice(0,3).join('; ')}`);
   if(this.release.name===defaultRelease.name){
    const executables=this.release.files.filter(file=>file.mode===0o755&&
      (file.path===NATIVE_EXECUTABLE||file.path==='bin/libreoffice-kit'));
    if(executables.length!==1)throw Error('Office runtime must pin exactly one native executable.');
    const signed=await run('/usr/bin/codesign',['--verify','--strict',path.join(pkg,executables[0].path)],controller.signal);
    if(signed.code!==0)throw Error(`Office runtime signature verification failed: ${signed.output}`);
   }
   await this.smoke(pkg,{signal:controller.signal,release:this.release});check(controller.signal);
   const holder=path.join(stage,'publish');privateDir(holder);const nm=path.join(holder,'node_modules');privateDir(nm);const scope=path.join(nm,this.release.name.split('/')[0]);privateDir(scope);fs.renameSync(pkg,path.join(scope,this.release.name.split('/')[1]));
   fs.writeFileSync(path.join(holder,'receipt.json'),JSON.stringify({version:this.release.version,archiveSha256:this.release.archiveSha256,inventorySha256:this.release.inventorySha256,installedAt:new Date().toISOString()})+'\n',{mode:0o600,flag:'wx'});await syncTree(holder,controller.signal);check(controller.signal);
   fs.renameSync(holder,versionRoot);published=true;fsyncDir(versions);const result=this._installedStatus();if(!result.ok)throw Error('Published office runtime failed verification');return result;
  }catch(e){this.lastError=published?`Publication outcome requires verification: ${e.message}`:e.message;throw e;}finally{
   try{if(stage)await fsp.rm(stage,{recursive:true,force:true});}finally{try{if(lock)await fsp.rm(lock,{recursive:true,force:true});}finally{external?.removeEventListener('abort',relay);this.current=null;this.progress=null;try{this.onChanged(this.status());}catch(_){}}}
  }
 }
}
module.exports={OfficeRuntimeManager};
