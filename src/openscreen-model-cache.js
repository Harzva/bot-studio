'use strict';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);
const MODEL_DEFINITIONS = Object.freeze([
  Object.freeze({ name:'ggml-small-q8_0.bin', url:'https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-small-q8_0.bin', size:264464607, sha256:'49c8fb02b65e6049d5fa6c04f81f53b867b5ec9540406812c643f177317f779f' }),
  Object.freeze({ name:'ggml-silero-v6.2.0.bin', url:'https://huggingface.co/ggml-org/whisper-vad/resolve/9ffd54a1e1ee413ddf265af9913beaf518d1639b/ggml-silero-v6.2.0.bin', size:885098, sha256:'2aa269b785eeb53a82983a20501ddf7c1d9c48e33ab63a41391ac6c9f7fb6987' })
]);
const failure = (code, msg) => Object.assign(new Error(msg),{code});
function checkAbort(signal) { if (signal?.aborted) throw failure('CANCELLED','Model preparation cancelled'); }

// Parse only non-secret fields. PAC and proxy authentication need a real
// platform resolver and are refused rather than bypassed or guessed.
function parseSystemProxy(text) {
  if (typeof text !== 'string' || text.length > 65536) throw failure('PROXY_UNAVAILABLE','Cannot read system proxy settings');
  const get = key => { const m = text.match(new RegExp(`^\\s*${key}\\s*:\\s*(.*?)\\s*$`,'m')); return m?.[1]; };
  if (get('ProxyAutoConfigEnable') === '1' || get('ProxyAutoDiscoveryEnable') === '1') throw failure('PROXY_UNSUPPORTED','Automatic proxy configuration is not supported');
  if (/^\s*(?:HTTPS|SOCKS)(?:User|Password|Authenticated)\s*:/m.test(text)) throw failure('PROXY_UNSUPPORTED','Authenticated proxy settings are not supported');
  let type = null, host = null, port = null;
  if (get('HTTPSEnable') === '1') { type='http'; host=get('HTTPSProxy'); port=get('HTTPSPort'); }
  else if (get('SOCKSEnable') === '1') { type='socks5h'; host=get('SOCKSProxy'); port=get('SOCKSPort'); }
  if (type && (!host || !/^[A-Za-z0-9.:-]+$/.test(host) || !/^\d{1,5}$/.test(port || '') || Number(port)<1 || Number(port)>65535)) throw failure('PROXY_UNAVAILABLE','System proxy settings are invalid');
  const exceptions = [];
  const block = text.match(/ExceptionsList\s*:\s*<array>\s*\{([\s\S]*?)\}/)?.[1] || '';
  for (const line of block.split('\n')) {
    const m = line.match(/^\s*\d+\s*:\s*(\S+)\s*$/); if (!m || m[1]==='<local>') continue;
    const item=m[1].replace(/^\*\./,'.');
    if (!/^[A-Za-z0-9.\-:/]+$/.test(item)) throw failure('PROXY_UNSUPPORTED','System proxy exception is unsupported');
    exceptions.push(item);
  }
  if (host?.includes(':')) host=`[${host}]`;
  return { proxy:type ? `${type}://${host}:${port}` : '', noProxy:exceptions.join(',') };
}
async function systemProxy() {
  try { const {stdout}=await execFileAsync('/usr/sbin/scutil',['--proxy'],{timeout:5000,maxBuffer:65536,encoding:'utf8'}); return parseSystemProxy(stdout); }
  catch(e) { if (e.code?.startsWith?.('PROXY_')) throw e; throw failure('PROXY_UNAVAILABLE','Cannot read system proxy settings'); }
}
async function privateDirectory(dir) {
  const s=await fsp.lstat(dir);
  if (!s.isDirectory() || s.isSymbolicLink() || (s.mode & 0o077) || (process.getuid && s.uid!==process.getuid()) || await fsp.realpath(dir)!==dir) throw failure('UNSAFE_PROFILE','Model profile must be private and canonical');
}
async function hashChecked(file, spec, signal) {
  const fd=await fsp.open(file,fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const first=await fd.stat();
    if (!first.isFile() || first.nlink!==1 || first.size!==spec.size) throw failure('MODEL_INVALID','Model size or type is invalid');
    const h=crypto.createHash('sha256'), buffer=Buffer.allocUnsafe(1024*1024); let pos=0;
    while(pos<first.size) { checkAbort(signal); const r=await fd.read(buffer,0,Math.min(buffer.length,first.size-pos),pos); if(!r.bytesRead) throw failure('MODEL_INVALID','Model ended early'); h.update(buffer.subarray(0,r.bytesRead)); pos+=r.bytesRead; }
    const after=await fd.stat();
    if(after.size!==first.size || after.mtimeMs!==first.mtimeMs || after.ctimeMs!==first.ctimeMs || h.digest('hex')!==spec.sha256) throw failure('MODEL_INVALID','Model checksum does not match');
  } finally { await fd.close(); }
}

async function curlDownload({url,fd,size,proxy,signal,onBytes}) {
  checkAbort(signal);
  const args=['--disable','--fail','--silent','--show-error','--location','--max-redirs','5','--proto','=https','--proto-redir','=https','--connect-timeout','20','--max-time','1800','--max-filesize',String(size),'--proxy',proxy.proxy,'--noproxy',proxy.noProxy,url];
  const child=spawn('/usr/bin/curl',args,{stdio:['ignore','pipe','ignore'],shell:false});
  const completion=new Promise(resolve=>{ child.once('error',()=>resolve(null)); child.once('close',code=>resolve(code)); });
  let killTimer;
  const stop=()=>{child.kill('SIGTERM'); if(!killTimer){killTimer=setTimeout(()=>child.kill('SIGKILL'),2000);killTimer.unref();}};
  signal?.addEventListener('abort',stop,{once:true}); if(signal?.aborted) stop();
  let offset=0, lastProgress=0;
  try {
    for await(const chunk of child.stdout) {
      checkAbort(signal); if(offset+chunk.length>size) { stop(); throw failure('MODEL_DOWNLOAD_FAILED','Model exceeds the expected size'); }
      let written=0; while(written<chunk.length){const r=await fd.write(chunk,written,chunk.length-written,offset+written); if(!r.bytesWritten) throw failure('MODEL_DOWNLOAD_FAILED','Cannot write model'); written+=r.bytesWritten;} offset+=chunk.length;
      const now=Date.now(); if(now-lastProgress>=1000 || offset===size){lastProgress=now;try{onBytes?.(offset,size);}catch{}}
    }
    const code=await completion; checkAbort(signal);
    if(code===28) throw failure('MODEL_DOWNLOAD_TIMEOUT','Model download timed out');
    if(code!==0 || offset!==size) throw failure('MODEL_DOWNLOAD_FAILED','Model download did not complete');
  } catch(e) { stop(); await completion; if (e.code==='CANCELLED' || e.code==='MODEL_DOWNLOAD_TIMEOUT') throw e; throw failure('MODEL_DOWNLOAD_FAILED','Model download did not complete'); }
  finally { clearTimeout(killTimer); signal?.removeEventListener('abort',stop); }
}

function buildCache({ profile, resolveSystemProxy=systemProxy, download=curlDownload }, definitions) {
  if(typeof profile!=='string' || !path.isAbsolute(profile) || path.normalize(profile)!==profile || typeof resolveSystemProxy!=='function' || typeof download!=='function') throw failure('INVALID_CONFIG','Invalid model cache configuration');
  return {
  async checkReady({version,signal}={}) {
    if(version!=='2.1.2') throw failure('UNSUPPORTED_VERSION','No verified model manifest for this OpenScreen version');
    checkAbort(signal);
    const base=path.join(profile,'stt-models'), dir=path.join(base,'whisper-ggml');
    try { await privateDirectory(profile); await privateDirectory(base); await privateDirectory(dir); }
    catch(e) { if(e.code==='ENOENT') throw failure('MODEL_NOT_READY','Speech models are not installed'); throw e; }
    try { await fsp.lstat(path.join(dir,'.download-lock')); throw failure('MODEL_NOT_READY','Speech model preparation is in progress or requires recovery'); }
    catch(e) { if(e.code!=='ENOENT') throw e; }
    for(const spec of definitions) {
      try { await hashChecked(path.join(dir,spec.name),spec,signal); }
      catch(e) { if(e.code==='ENOENT') throw failure('MODEL_NOT_READY','Speech models are not installed'); if(e.code==='CANCELLED') throw e; throw failure('MODEL_CORRUPT','Existing model failed verification'); }
    }
    return {version,ready:true,models:definitions.map(s=>s.name)};
  },
  async prepare({version,signal,onProgress}={}) {
    if(version!=='2.1.2') throw failure('UNSUPPORTED_VERSION','No verified model manifest for this OpenScreen version');
    checkAbort(signal); await privateDirectory(profile);
    const base=path.join(profile,'stt-models'); await fsp.mkdir(base,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')throw e;}); await privateDirectory(base);
    const dir=path.join(base,'whisper-ggml'); await fsp.mkdir(dir,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')throw e;}); await privateDirectory(dir);
    const lock=path.join(dir,'.download-lock');
    try { await fsp.mkdir(lock,{mode:0o700}); } catch(e) { if(e.code==='EEXIST') throw failure('MODEL_BUSY','A model download is active or requires recovery'); throw e; }
    let proxy;
    try {
    for(const spec of definitions) {
      checkAbort(signal); const target=path.join(dir,spec.name);
      try { await hashChecked(target,spec,signal); continue; }
      catch(e) { if(e.code!=='ENOENT') { if(e.code==='CANCELLED') throw e; throw failure('MODEL_CORRUPT','Existing model failed verification'); } }
      proxy ??= await resolveSystemProxy(); checkAbort(signal);
      const tmp=path.join(dir,`.${spec.name}.${crypto.randomUUID()}.part`);
      let fd;
      try {
        fd=await fsp.open(tmp,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o600);
        await download({url:spec.url,fd,size:spec.size,proxy,signal,onBytes:(received,total)=>{try{onProgress?.({model:spec.name,status:'downloading',received,total});}catch{}}}); checkAbort(signal); await fd.sync(); await fd.close(); fd=null;
        await hashChecked(tmp,spec,signal);
        try { await fsp.link(tmp,target); } catch(e) { if(e.code!=='EEXIST')throw e; await hashChecked(target,spec,signal); }
        await fsp.unlink(tmp); checkAbort(signal); await hashChecked(target,spec,signal);
        try { onProgress?.({model:spec.name,status:'ready'}); } catch {}
      } catch(e) {
        if(fd) await fd.close().catch(()=>{});
        await fsp.unlink(tmp).catch(()=>{});
        if(e.code==='CANCELLED' || e.code==='MODEL_DOWNLOAD_TIMEOUT' || e.code?.startsWith?.('PROXY_')) throw e;
        throw failure('MODEL_DOWNLOAD_FAILED','Model download or verification failed');
      }
    }
    return { version, ready:true, models:definitions.map(s=>s.name) };
    } finally { await fsp.rmdir(lock); }
  }};
}
function createOpenScreenModelCache(options) { return buildCache(options,MODEL_DEFINITIONS); }
module.exports = { createOpenScreenModelCache, parseSystemProxy, _testOnly: { parseSystemProxy, buildCache } };
