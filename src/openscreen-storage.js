'use strict';
// Bind runtime storage to the profile's existing external-volume policy. Never
// silently switch disks when the configured volume is unavailable.
const fs=require('node:fs');const path=require('node:path');const crypto=require('node:crypto');const {execFileSync}=require('node:child_process');
const {resolveBackupLocation,STORAGE_VOLUMES}=require('./unified-backup-location');
const failure=message=>Object.assign(new Error(message),{code:'OPENSCREEN_VOLUME'});
function preparePrivateRoots(parent,device,profile){
  if(!path.isAbsolute(parent)||!Number.isSafeInteger(device)||!/^[a-f0-9]{32}$/.test(profile))throw failure('运行目录参数无效');
  const script=`import os,sys,stat
parent,dev,profile=sys.argv[1],int(sys.argv[2]),sys.argv[3]
flags=os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW
p=os.open(parent,flags)
try:
 if os.fstat(p).st_dev!=dev: raise RuntimeError('volume changed')
 for name in ('openscreen-runtime',profile):
  try: os.mkdir(name,0o700,dir_fd=p)
  except FileExistsError: pass
  n=os.open(name,flags,dir_fd=p); s=os.fstat(n)
  if s.st_dev!=dev or s.st_uid!=os.getuid() or s.st_mode&0o077 or not stat.S_ISDIR(s.st_mode): os.close(n); raise RuntimeError('invalid private root')
  os.fsync(p); os.close(p); p=n
finally: os.close(p)`;
  try{execFileSync('/usr/bin/python3',['-c',script,parent,String(device),profile],{timeout:10000,stdio:'ignore'});}catch{throw failure('无法安全准备外置运行目录');}
}
function createOpenScreenStorage({home,resolve=resolveBackupLocation,filesystem=fs,minBytes=10*1024**3}={}) {
  const location=resolve(home);
  if(!location.configured||!STORAGE_VOLUMES.some(v=>v.mountPath===location.mountPath&&v.volumeUUID===location.volumeUUID))throw failure('请先配置已核验的外置存储卷');
  const mount=location.mountPath;
  const parent=path.join(mount,'OpenBot');
  const base=path.join(parent,'openscreen-runtime');
  const profile=crypto.createHash('sha256').update(location.home).digest('hex').slice(0,32);
  const root=path.join(base,profile);
  if(filesystem===fs){const sidecar=location.home+'.openscreen-storage.json';let fd;try{fd=fs.openSync(sidecar,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);const st=fs.fstatSync(fd);if(!st.isFile()||st.uid!==process.getuid()||(st.mode&0o077)||st.nlink!==1||st.size>4096)throw failure('外置位置记录无效');const saved=JSON.parse(fs.readFileSync(fd,'utf8'));if(saved.schema!=='openbot.openscreen-storage/1'||saved.home!==location.home||saved.root!==root||saved.mountPath!==mount||saved.volumeUUID!==location.volumeUUID)throw failure('外置位置已变化，请核查原位置，未自动切换');}catch(e){if(e.code!=='ENOENT'){if(e.code==='OPENSCREEN_VOLUME')throw e;throw failure('无法核验外置位置记录');}}finally{if(fd!==undefined)fs.closeSync(fd);}}
  const mountStat=filesystem.lstatSync(mount);
  function assertCurrent(){
    location.assertCurrent();
    const m=filesystem.lstatSync(mount);if(m.dev!==mountStat.dev||m.ino!==mountStat.ino)throw failure('外置卷已断开或重新挂载');
    const stat=filesystem.statfsSync(mount);if(Number(stat.bavail)*Number(stat.bsize)<minBytes)throw failure('外置卷可用空间不足');
    for(const dir of [parent,base,root]){const s=filesystem.lstatSync(dir);if(!s.isDirectory()||s.isSymbolicLink()||s.dev!==m.dev||filesystem.realpathSync(dir)!==dir)throw failure('外置运行目录身份无效');if(dir!==parent&&(s.uid!==process.getuid()||(s.mode&0o077)))throw failure('外置运行目录必须私有');}
    return true;
  }
  location.assertCurrent();
  const p=filesystem.lstatSync(parent);if(!p.isDirectory()||p.isSymbolicLink()||p.dev!==mountStat.dev||filesystem.realpathSync(parent)!==parent)throw failure('外置运行目录不可用');
  // Directory-relative creation remains anchored to the opened verified volume.
  // No path-based mkdir may fall through onto an unmounted /Volumes directory.
  if(filesystem===fs){
    preparePrivateRoots(parent,mountStat.dev,profile);
  }
  assertCurrent();
  if(filesystem===fs){
    const sidecar=location.home+'.openscreen-storage.json';const record={schema:'openbot.openscreen-storage/1',home:location.home,root,mountPath:mount,volumeUUID:location.volumeUUID};let fd;
    try{try{fd=fs.openSync(sidecar,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o600);fs.writeFileSync(fd,JSON.stringify(record));fs.fsyncSync(fd);fs.closeSync(fd);fd=undefined;const parentFd=fs.openSync(path.dirname(sidecar),'r');try{fs.fsyncSync(parentFd);}finally{fs.closeSync(parentFd);}}catch(e){if(e.code!=='EEXIST')throw e;}
      fd=fs.openSync(sidecar,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);const st=fs.fstatSync(fd);if(!st.isFile()||st.uid!==process.getuid()||(st.mode&0o077)||st.nlink!==1||st.size>4096)throw failure('外置位置记录无效');const saved=JSON.parse(fs.readFileSync(fd,'utf8'));if(JSON.stringify(saved)!==JSON.stringify(record))throw failure('外置位置已变化，请核查原位置，未自动切换');
    }catch(e){if(e.code==='OPENSCREEN_VOLUME')throw e;throw failure('无法核验外置位置记录');}finally{if(fd!==undefined)fs.closeSync(fd);}
  }
  return {root,mountPath:mount,volumeUUID:location.volumeUUID,assertCurrent};
}
module.exports={createOpenScreenStorage,preparePrivateRoots};
