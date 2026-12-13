'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
function freezeDeep(v){if(v&&typeof v==='object'){for(const x of Object.values(v))freezeDeep(x);Object.freeze(v);}return v;}
const defaultRelease = freezeDeep(require('./office-runtime-release.json'));
const NATIVE_EXECUTABLE = 'bin/dsoffice';
const readFlags=fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK;
const sameFile=(a,b)=>a.dev===b.dev&&a.ino===b.ino&&a.size===b.size&&a.mtimeMs===b.mtimeMs&&a.ctimeMs===b.ctimeMs&&a.mode===b.mode&&a.uid===b.uid&&a.nlink===b.nlink;
const digest = b => crypto.createHash('sha256').update(b).digest('hex');
function digestFile(file,prior){const h=crypto.createHash('sha256'),fd=fs.openSync(file,readFlags),buffer=Buffer.allocUnsafe(Math.min(1024*1024,Math.max(1,prior.size)));try{const opened=fs.fstatSync(fd);if(!opened.isFile()||!sameFile(opened,prior))throw Error('file changed');let offset=0;while(offset<prior.size){const n=fs.readSync(fd,buffer,0,Math.min(buffer.length,prior.size-offset),offset);if(!n)throw Error('file truncated');h.update(buffer.subarray(0,n));offset+=n;}const after=fs.fstatSync(fd),atPath=fs.lstatSync(file);if(!sameFile(opened,after)||!sameFile(after,atPath))throw Error('file changed');return h.digest('hex');}finally{fs.closeSync(fd);}}
function validateRelease(r) {
  if (!r || !/^@[a-z0-9._-]+\/[a-z0-9._-]+$/.test(r.name) || ['.','..'].includes(r.name.split('/')[1]) || ['@.','@..'].includes(r.name.split('/')[0]) || !/^[a-zA-Z0-9._-]+$/.test(r.version) || !/^https:\/\//.test(r.url) || !Number.isSafeInteger(r.archiveBytes) || r.archiveBytes < 1 || !/^[a-f0-9]{64}$/.test(r.archiveSha256) || !/^[A-Za-z0-9+/]{86}==$/.test(r.archiveSha512) || !Array.isArray(r.files) || !r.files.length || digest(JSON.stringify(r.files)) !== r.inventorySha256) throw new Error('Invalid office runtime release');
  const seen = new Set();
  for (const f of r.files) {
    if (!f || typeof f.path !== 'string' || f.path.startsWith('/') || f.path.split('/').some(x => !x || x === '.' || x === '..') || f.path.includes('\\') || !Number.isSafeInteger(f.size) || f.size < 0 || ![0o644,0o755].includes(f.mode) || !/^[a-f0-9]{64}$/.test(f.sha256)) throw new Error('Invalid office runtime inventory');
    const key = f.path.normalize('NFD').toLowerCase(); if (seen.has(key)) throw new Error('Duplicate inventory path'); seen.add(key);
  }
  return r;
}
function engineDirectory(root, r = defaultRelease) { validateRelease(r); return path.join(root, 'versions', `${r.version}-${r.archiveSha256.slice(0,16)}`, 'node_modules', ...r.name.split('/')); }
function verifyEngineSync(root, r = defaultRelease) {
  validateRelease(r); const expected = new Map(r.files.map(f => [f.path, f])); const dirs = new Set(['']);
  for (const f of r.files) { let d = path.posix.dirname(f.path); while (d !== '.') { dirs.add(d); d = path.posix.dirname(d); } }
  const errors = []; let exists = true;
  function walk(dir, rel) {
    let entries; try { const s=fs.lstatSync(dir); if (!s.isDirectory() || s.isSymbolicLink() || s.uid !== process.getuid() || (s.mode & 0o022)) throw Error('unsafe directory'); entries=fs.readdirSync(dir); } catch (e) { if (!rel && e.code === 'ENOENT') exists=false; errors.push(`${rel || '.'}: ${e.message}`); return; }
    for (const name of entries) { const q=rel ? `${rel}/${name}` : name, full=path.join(dir,name); let s; try { s=fs.lstatSync(full); } catch(e) { errors.push(`${q}: ${e.message}`); continue; }
      if (s.isDirectory() && !s.isSymbolicLink()) { if (!dirs.has(q)) errors.push(`extra directory: ${q}`); else walk(full,q); }
      else { const f=expected.get(q); if (!f || !s.isFile() || s.isSymbolicLink() || s.nlink !== 1 || s.uid !== process.getuid() || s.size !== f.size || (s.mode & 0o777) !== f.mode) { errors.push(`invalid file: ${q}`); continue; } try { if(digestFile(full,s)!==f.sha256) errors.push(`hash mismatch: ${q}`); else expected.delete(q); } catch(e) { errors.push(`${q}: ${e.message}`); } }
    }
  }
  walk(root,''); if (exists) for (const k of expected.keys()) errors.push(`missing: ${k}`);
  return {ok:exists && !errors.length, state:!exists?'missing':errors.length?'invalid':'installed', errors};
}
async function verifyEngine(root,r=defaultRelease,signal) {
 validateRelease(r);const expected=new Map(r.files.map(f=>[f.path,f]));const dirs=new Set(['']);for(const f of r.files){let d=path.posix.dirname(f.path);while(d!=='.'){dirs.add(d);d=path.posix.dirname(d);}}const errors=[];let exists=true;
 function check(){if(signal?.aborted)throw signal.reason||Object.assign(new Error('Cancelled'),{name:'AbortError'});}
 async function walk(dir,rel){check();let entries;try{const st=await fs.promises.lstat(dir);if(!st.isDirectory()||st.isSymbolicLink()||st.uid!==process.getuid()||(st.mode&0o022))throw Error('unsafe directory');entries=await fs.promises.readdir(dir);}catch(e){if(!rel&&e.code==='ENOENT')exists=false;errors.push(`${rel||'.'}: ${e.message}`);return;}
  for(const name of entries){check();const q=rel?`${rel}/${name}`:name,full=path.join(dir,name);let st;try{st=await fs.promises.lstat(full);}catch(e){errors.push(`${q}: ${e.message}`);continue;}if(st.isDirectory()&&!st.isSymbolicLink()){if(!dirs.has(q))errors.push(`extra directory: ${q}`);else await walk(full,q);continue;}const f=expected.get(q);if(!f||!st.isFile()||st.isSymbolicLink()||st.nlink!==1||st.uid!==process.getuid()||st.size!==f.size||(st.mode&0o777)!==f.mode){errors.push(`invalid file: ${q}`);continue;}
   let fd;try{fd=await fs.promises.open(full,readFlags);const opened=await fd.stat();if(!opened.isFile()||!sameFile(opened,st))throw Error('file changed');const hash=crypto.createHash('sha256'),buffer=Buffer.allocUnsafe(Math.min(1024*1024,Math.max(1,st.size)));let offset=0;while(offset<st.size){check();const {bytesRead}=await fd.read(buffer,0,Math.min(buffer.length,st.size-offset),offset);if(!bytesRead)throw Error('file truncated');hash.update(buffer.subarray(0,bytesRead));offset+=bytesRead;}const after=await fd.stat();if(!sameFile(after,opened)||!sameFile(after,await fs.promises.lstat(full))||hash.digest('hex')!==f.sha256)throw Error('hash mismatch');expected.delete(q);}catch(e){if(signal?.aborted)throw signal.reason||e;errors.push(`${q}: ${e.message}`);}finally{await fd?.close();}
  }
 }await walk(root,'');if(exists)for(const k of expected.keys())errors.push(`missing: ${k}`);return {ok:exists&&!errors.length,state:!exists?'missing':errors.length?'invalid':'installed',errors};
}
function verifyInstalledSync(root,r=defaultRelease){
 validateRelease(r);const invalid=message=>({ok:false,state:'invalid',errors:[message],version:r.version}),missing=()=>({ok:false,state:'missing',errors:[],version:r.version});
 if(!path.isAbsolute(root))return invalid('Runtime root must be absolute');root=path.resolve(root);const dir=engineDirectory(root,r);
 try{if(fs.realpathSync(root)!==root)return invalid('Unsafe runtime root');}catch(e){if(e.code==='ENOENT')return missing();return invalid(e.message);}
 let current=root;for(const part of path.relative(root,dir).split(path.sep)){try{const st=fs.lstatSync(current);if(!st.isDirectory()||st.isSymbolicLink()||st.uid!==process.getuid()||(st.mode&(current===root?0o077:0o022)))return invalid('Unsafe runtime path');}catch(e){if(e.code==='ENOENT')return missing();return invalid(e.message);}current=path.join(current,part);}
 const result=verifyEngineSync(dir,r);if(!result.ok)return {...result,version:r.version};
 try{const receiptPath=path.join(root,'versions',`${r.version}-${r.archiveSha256.slice(0,16)}`,'receipt.json');const fd=fs.openSync(receiptPath,readFlags);let data;try{const st=fs.fstatSync(fd);if(!st.isFile()||st.uid!==process.getuid()||st.nlink!==1||(st.mode&0o077)||st.size>4096)throw Error('Unsafe receipt');const buffer=Buffer.alloc(st.size);let offset=0;while(offset<buffer.length){const n=fs.readSync(fd,buffer,offset,buffer.length-offset,offset);if(!n)throw Error('Truncated receipt');offset+=n;}if(!sameFile(st,fs.fstatSync(fd))||!sameFile(st,fs.lstatSync(receiptPath)))throw Error('Receipt changed');data=JSON.parse(buffer.toString('utf8'));}finally{fs.closeSync(fd);}if(data.version!==r.version||data.archiveSha256!==r.archiveSha256||data.inventorySha256!==r.inventorySha256)throw Error('Receipt mismatch');}catch(e){return invalid(`Invalid runtime receipt: ${e.message}`);}
 return {...result,version:r.version};
}
module.exports={defaultRelease,NATIVE_EXECUTABLE,validateRelease,verifyEngine,verifyEngineSync,verifyInstalledSync,engineDirectory};
