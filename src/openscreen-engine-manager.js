'use strict';
// Fixed-version, fail-closed OpenScreen engine manager. The updater and the
// OpenBot plugin have separate lifecycles. New upstream releases must first be
// reviewed and added to REVIEWED; `latest` is discovery, never authorization.
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const exec = promisify(execFile);
const RELEASE = Object.freeze({version:'2.1.2',bytes:150701870,sha256:'431e90d87bbd64f13f68929a4d063274087a9b3554876af05ca0e3f94e70151b',url:'https://github.com/getopenscreen/openscreen/releases/download/v2.1.2/Openscreen-Mac-arm64-2.1.2.zip',bundle:'com.etiennelescot.openscreen',team:'M4LK7C6S84'});
const REVIEWED = Object.freeze({'2.1.2': RELEASE});
const fail=(s,code='OPENSCREEN_ENGINE_ERROR')=>Object.assign(new Error(s),{code});
function stopUnknown(error,seen=new Set()){if(!error||typeof error!=='object'||seen.has(error))return false;seen.add(error);return error.code==='ENGINE_STOP_UNKNOWN'||stopUnknown(error.cause,seen)||(Array.isArray(error.errors)&&error.errors.some(e=>stopUnknown(e,seen)));}
const ZIP_CHECK = String.raw`
import sys,zipfile,posixpath,stat,unicodedata
p=sys.argv[1]
with zipfile.ZipFile(p) as z:
 entries=z.infolist(); names=set(); folded=set(); syms=[]; total=0
 if not entries or len(entries)>30000: raise ValueError('invalid entry count')
 for e in entries:
  n=e.filename
  if not n or '\\' in n or n.startswith('/') or '\x00' in n: raise ValueError('invalid name')
  parts=n.rstrip('/').split('/')
  if any(s in ('','.','..') for s in parts) or parts[0] not in ('Openscreen.app','__MACOSX'): raise ValueError('invalid path')
  if parts[0]=='__MACOSX' and (len(parts)>1 and parts[1]!='Openscreen.app' or not e.is_dir() and not parts[-1].startswith('._')): raise ValueError('invalid metadata')
  clean='/'.join(parts)
  canonical=unicodedata.normalize('NFD',clean).casefold()
  if clean in names or canonical in folded: raise ValueError('duplicate name')
  names.add(clean); folded.add(canonical); total+=e.file_size
  if total>1024*1024*1024 or e.file_size>512*1024*1024 or e.flag_bits & 1: raise ValueError('archive limits')
  mode=e.external_attr >> 16; typ=stat.S_IFMT(mode)
  if typ not in (0,stat.S_IFREG,stat.S_IFDIR,stat.S_IFLNK): raise ValueError('special file')
  if typ==stat.S_IFLNK:
   if parts[0]!='Openscreen.app': raise ValueError('metadata symlink')
   if e.file_size>4096: raise ValueError('link too long')
   target=z.read(e).decode('utf8')
   if not target or target.startswith('/') or '\\' in target or '\x00' in target: raise ValueError('invalid link')
   dest=posixpath.normpath(posixpath.join(posixpath.dirname(clean),target))
   if dest!='Openscreen.app' and not dest.startswith('Openscreen.app/'): raise ValueError('escaping link')
   syms.append(clean)
 for name in names:
  for s in syms:
   if name.startswith(s+'/'): raise ValueError('entry below symlink')
`;
async function sha(file){const h=crypto.createHash('sha256');for await(const b of fs.createReadStream(file))h.update(b);return h.digest('hex');}
async function execute(file,args,options={}) { return exec(file,args,{timeout:120000,maxBuffer:2*1024*1024,...options}); }
async function systemProxyArgs(){
 // Use the same bounded system proxy rules for the engine and models.
 const {stdout}=await execute('/usr/sbin/scutil',['--proxy'],{timeout:10000});
 const proxy=require('./openscreen-model-cache').parseSystemProxy(stdout);
 return ['--proxy',proxy.proxy,'--noproxy',proxy.noProxy];
}
function defaultBackend(){
 if(process.platform!=='darwin'||process.arch!=='arm64')throw fail('OpenScreen engine requires macOS arm64');
 return {
 async latest(){const {stdout}=await execute('/usr/bin/curl',['-fsSL',...await systemProxyArgs(),'--proto','=https','--proto-redir','=https','--max-filesize','2097152','--connect-timeout','15','--max-time','30','https://api.github.com/repos/getopenscreen/openscreen/releases/latest']);const j=JSON.parse(stdout);return String(j.tag_name||'').replace(/^v/,'');},
 async download(pin,destination,{signal}={}){await execute('/usr/bin/curl',['--disable','-fsSL',...await systemProxyArgs(),'--proto','=https','--proto-redir','=https','--connect-timeout','15','--max-time','1800','--max-filesize',String(pin.bytes),'-o',destination,pin.url],{timeout:1810000,signal});},
 async inspectZip(archive){await execute('/usr/bin/python3',['-c',ZIP_CHECK,archive],{timeout:60000});},
 async extract(archive,dir){await execute('/usr/bin/ditto',['-x','-k',archive,dir],{timeout:120000});},
 async verify(app,pin){
  const requirement='=anchor apple generic and identifier "com.etiennelescot.openscreen" and certificate leaf[subject.OU] = "M4LK7C6S84" and certificate leaf[field.1.2.840.113635.100.6.1.13] exists';
  await execute('/usr/bin/codesign',['--verify','--deep','--strict','--test-requirement',requirement,app]);
  const {stderr,stdout}=await execute('/usr/bin/codesign',['-dv','--verbose=4',app]);
  const txt=stderr+'\n'+stdout;
  if(!txt.split('\n').includes('Identifier='+pin.bundle)||!txt.split('\n').includes('TeamIdentifier='+pin.team)||!txt.includes('Authority=Developer ID Application:'))throw fail('Unexpected signing identity');
  const plist=path.join(app,'Contents','Info.plist');
  const x=await execute('/usr/libexec/PlistBuddy',['-c','Print :CFBundleIdentifier',plist]);
  const y=await execute('/usr/libexec/PlistBuddy',['-c','Print :CFBundleShortVersionString',plist]);
  if(x.stdout.trim()!==pin.bundle||y.stdout.trim()!==pin.version)throw fail('Bundle identity or version mismatch');
 },
 async smoke(app,profile,tmp){const exe=path.join(app,'Contents','MacOS','Openscreen');const r=await execute(exe,['--user-data-dir='+profile,'help'],{env:{PATH:'/usr/bin:/bin:/usr/sbin:/sbin',TMPDIR:tmp},timeout:30000});const t=r.stdout+'\n'+r.stderr;if(!/captions/i.test(t)||!/export/i.test(t))throw fail('CLI lacks required commands');}
};}
function createOpenScreenEngineManager({root,backend=defaultBackend(),reviewed=REVIEWED,assertStorage=()=>{}}={}){
 // reviewed is trusted, code-owned adapter policy; never use remote catalog data here.
 if(!reviewed||typeof reviewed!=='object'||Array.isArray(reviewed))throw fail('Invalid reviewed release policy');
 const policy=Object.freeze(Object.fromEntries(Object.entries(reviewed).map(([v,p])=>{if(!/^[0-9]+\.[0-9]+\.[0-9]+$/.test(v)||p.version!==v||!Number.isSafeInteger(p.bytes)||p.bytes<1||p.bytes>512*1024*1024||!/^[a-f0-9]{64}$/.test(p.sha256)||!p.url.startsWith('https://github.com/getopenscreen/openscreen/releases/download/')||p.bundle!==RELEASE.bundle||p.team!==RELEASE.team)throw fail('Invalid reviewed release policy');return [v,Object.freeze({...p})];})));
 const checkedVersion=v=>{if(typeof v!=='string'||!Object.hasOwn(policy,v))throw fail('Release is not reviewed for this adapter','OPENSCREEN_UNREVIEWED');return policy[v];};
 if(typeof root!=='string'||!path.isAbsolute(root)||path.normalize(root)!==root)throw fail('A canonical absolute root is required');
 for(const k of ['latest','download','inspectZip','extract','verify','smoke'])if(typeof backend[k]!=='function')throw fail('Incomplete engine backend');
 const versions=path.join(root,'versions'),stateFile=path.join(root,'state.json'),lock=path.join(root,'.operation-lock');
 let busy=false;
 async function ensure(){assertStorage();const parent=path.dirname(root);const ps=await fsp.lstat(parent);if(!ps.isDirectory()||ps.isSymbolicLink()||await fsp.realpath(parent)!==parent)throw fail('Engine parent directory is unavailable');await fsp.mkdir(root,{recursive:false,mode:0o700}).catch(e=>{if(e.code!=='EEXIST')throw e;});const s=await fsp.lstat(root);if(!s.isDirectory()||s.isSymbolicLink()||s.uid!==process.getuid()||(s.mode&0o077)||await fsp.realpath(root)!==root)throw fail('Engine root must be a private physical directory');assertStorage();await fsp.mkdir(versions,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')throw e;});assertStorage();const v=await fsp.lstat(versions);if(!v.isDirectory()||v.isSymbolicLink()||v.uid!==process.getuid()||(v.mode&0o077))throw fail('Invalid versions directory');}
 async function read(){try{const s=await fsp.lstat(stateFile);if(!s.isFile()||s.isSymbolicLink()||s.uid!==process.getuid()||(s.mode&0o077)||s.size>4096)throw fail('Invalid engine state');const p=JSON.parse(await fsp.readFile(stateFile,'utf8'));if(p.schema!==1||Object.keys(p).some(k=>!['schema','active','previous'].includes(k)))throw fail('Invalid engine state');if(p.active!==null)checkedVersion(p.active);if(p.previous!==null)checkedVersion(p.previous);if(p.active&&p.active===p.previous)throw fail('Invalid engine state');return p;}catch(e){if(e.code==='ENOENT')return {schema:1,active:null,previous:null};throw e;}}
 async function commit(state){const tmp=path.join(root,'.state-'+crypto.randomUUID());let handle,renamed=false;try{handle=await fsp.open(tmp,'wx',0o600);await handle.writeFile(JSON.stringify(state));await handle.sync();await handle.close();handle=null;await fsp.rename(tmp,stateFile);renamed=true;const d=await fsp.open(root,'r');try{await d.sync();}finally{await d.close();}}catch(e){if(renamed)throw fail('版本切换结果需要重新检查；请查看当前版本，勿重复操作','OPENSCREEN_COMMIT_UNKNOWN');throw e;}finally{if(handle)await handle.close();await fsp.unlink(tmp).catch(e=>{if(e.code!=='ENOENT')throw e;});}}
 async function locked(fn){if(busy)throw fail('Engine is busy','OPENSCREEN_BUSY');busy=true;let held=false,retain=false;try{await ensure();try{await fsp.mkdir(lock,{mode:0o700});held=true;}catch(e){if(e.code==='EEXIST')throw fail('Engine is in use or requires lock recovery','OPENSCREEN_BUSY');throw e;}return await fn();}catch(e){if(held&&stopUnknown(e))retain=true;throw e;}finally{try{if(held&&!retain)await fsp.rmdir(lock);}finally{busy=false;}}}
 async function lockExists(){try{await fsp.lstat(lock);return true;}catch(e){if(e.code==='ENOENT')return false;throw e;}}
 const appFor=v=>path.join(versions,checkedVersion(v).version,'Openscreen.app');
 async function inspectInstalled(v){const app=appFor(v),parent=path.dirname(app),p=await fsp.lstat(parent),s=await fsp.lstat(app);if(!p.isDirectory()||p.isSymbolicLink()||p.uid!==process.getuid()||(p.mode&0o077)||await fsp.realpath(parent)!==parent||!s.isDirectory()||s.isSymbolicLink()||s.uid!==process.getuid()||await fsp.realpath(app)!==app)throw fail('Engine bundle missing or unsafe');await backend.verify(app,checkedVersion(v));return app;}
 return Object.freeze({
  async status(){await ensure();const state=await read();return {...state,busy:busy||await lockExists()};},
  async checkUpdate(){const latest=await backend.latest();const reviewed=Object.hasOwn(policy,latest);return {latest,reviewed,compatible:reviewed,reason:reviewed?null:'Upstream version has not passed Bot Studio compatibility review'};},
  async install(version,{signal}={}){return locked(async()=>{signal?.throwIfAborted();const pin=checkedVersion(version),before=await read();if(before.active===version){await inspectInstalled(version);signal?.throwIfAborted();return before;}
   if(before.previous===version){
    const stage=await fsp.mkdtemp(path.join(root,'.stage-'));
    try{const profile=path.join(stage,'profile'),tmp=path.join(stage,'tmp');await fsp.mkdir(profile,{mode:0o700});await fsp.mkdir(tmp,{mode:0o700});const app=await inspectInstalled(version);signal?.throwIfAborted();await backend.smoke(app,profile,tmp);signal?.throwIfAborted();await inspectInstalled(version);signal?.throwIfAborted();await commit({schema:1,active:version,previous:before.active});return await read();}
    finally{await fsp.rm(stage,{recursive:true,force:true});}
   }
   const target=path.join(versions,version);const stage=await fsp.mkdtemp(path.join(root,'.stage-'));const archive=path.join(stage,'download.zip'),unpacked=path.join(stage,'unpacked'),profile=path.join(stage,'profile'),tmp=path.join(stage,'tmp');let moved=false;
   try{await fsp.mkdir(unpacked,{mode:0o700});await fsp.mkdir(profile,{mode:0o700});await fsp.mkdir(tmp,{mode:0o700});await backend.download(pin,archive,{signal});signal?.throwIfAborted();const stat=await fsp.lstat(archive);if(!stat.isFile()||stat.isSymbolicLink()||stat.size!==pin.bytes||await sha(archive)!==pin.sha256)throw fail('Archive SHA or size mismatch','OPENSCREEN_INTEGRITY');signal?.throwIfAborted();await backend.inspectZip(archive);signal?.throwIfAborted();await backend.extract(archive,unpacked);signal?.throwIfAborted();const app=path.join(unpacked,'Openscreen.app');await backend.verify(app,pin);signal?.throwIfAborted();await backend.smoke(app,profile,tmp);signal?.throwIfAborted();try{await fsp.lstat(target);throw fail('Version already exists; explicit recovery required');}catch(e){if(e.code!=='ENOENT')throw e;}signal?.throwIfAborted();await fsp.rename(unpacked,target);moved=true;await commit({schema:1,active:version,previous:before.active});return await read();}finally{await fsp.rm(stage,{recursive:true,force:true});if(moved){/* an orphan is deliberately retained if commit fails */}}
  });},
  async rollback(){return locked(async()=>{const before=await read();if(!before.previous)throw fail('No previous version');await inspectInstalled(before.previous);await commit({schema:1,active:before.previous,previous:before.active});return await read();});},
  async useEngine(fn){if(typeof fn!=='function')throw fail('Engine operation callback required');return locked(async()=>{const state=await read();if(!state.active)throw fail('No engine installed');const app=await inspectInstalled(state.active);return fn({app,version:state.active});});}
 });
}
module.exports={createOpenScreenEngineManager,RELEASE,ZIP_CHECK};
