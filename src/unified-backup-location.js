'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const SCHEMA = 'openbot.backup-storage/1';
const MOUNT_PATH = '/Volumes/T7';
const VOLUME_UUID = 'B019D3F1-0252-492E-9BEB-5AB258838080';
const RECOVERY_BASE = MOUNT_PATH + '/OpenBot/backups/recovery';
const CONFIG_SUFFIX = '.backup-storage.json';
const fail = message => { throw Object.assign(new Error('备份存储不可用：' + message + '；原资料与待完成归档记录保留，请连接原 T7 后重试。'), { code:'UW_BACKUP_STORAGE_UNAVAILABLE' }); };
function inspectVolume(mountPath) {
  const xml = execFileSync('/usr/sbin/diskutil', ['info','-plist',mountPath], { encoding:'utf8',timeout:5000,maxBuffer:1024*1024 });
  const field = key => xml.match(new RegExp('<key>' + key + '</key>\\s*<string>([^<]*)</string>'))?.[1];
  return { mountPath:field('MountPoint'),volumeUUID:field('VolumeUUID'),filesystem:field('FilesystemType'),device:field('DeviceIdentifier') };
}
// Dependencies are scoped to a resolver instance for disposable tests. Production
// policy has no environment, CLI, or config override for the pinned disk/base.
function createBackupLocationResolver({ filesystem=fs, volumeInspector=inspectVolume, uid=()=>process.getuid() }={}) {
  const configured = new Map();
  function canonicalHome(home) {
    if(typeof home!=='string'||!path.isAbsolute(home)||home.includes('\0'))fail('资料目录必须是绝对路径');
    home=path.resolve(home);const missing=[];let current=home;
    for(;;){
      try{return path.join(filesystem.realpathSync(current),...missing.reverse());}
      catch(error){if(error.code!=='ENOENT')throw error;}
      missing.push(path.basename(current));current=path.dirname(current);
    }
  }
  function readConfig(home) {
    const file=home+CONFIG_SUFFIX;let fd;
    try {
      fd=filesystem.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
      const stat=filesystem.fstatSync(fd);
      if(!stat.isFile()||stat.uid!==uid()||(stat.mode&0o077)||stat.nlink!==1||stat.size>65536)fail('位置配置必须是本人私有的单链接普通文件');
      const buffer=Buffer.alloc(stat.size+1);let bytes=0;
      while(bytes<buffer.length){const count=filesystem.readSync(fd,buffer,bytes,buffer.length-bytes,null);if(!count)break;bytes+=count;}
      if(bytes!==stat.size)fail('位置配置在读取时改变');
      let value;try{value=JSON.parse(buffer.subarray(0,bytes).toString('utf8'));}catch(_){fail('位置配置 JSON 损坏');}
      const current=filesystem.lstatSync(file),after=filesystem.fstatSync(fd);
      if(current.isSymbolicLink()||current.dev!==stat.dev||current.ino!==stat.ino||after.uid!==uid()||(after.mode&0o077)||after.nlink!==1||after.size!==stat.size||after.mtimeMs!==stat.mtimeMs||after.ctimeMs!==stat.ctimeMs)fail('位置配置在读取时改变');
      if(!value||Array.isArray(value)||Object.keys(value).sort().join(',')!=='home,mountPath,root,schema,volumeUUID'||value.schema!==SCHEMA||value.home!==home||value.mountPath!==MOUNT_PATH||value.volumeUUID!==VOLUME_UUID||typeof value.root!=='string'||!path.isAbsolute(value.root)||value.root.includes('\0')||path.resolve(value.root)!==value.root||!value.root.startsWith(RECOVERY_BASE+'/'))fail('位置配置不符合此资料与固定 T7 策略');
      if(value.root===home||value.root.startsWith(home+'/')||home.startsWith(value.root+'/'))fail('备份目录不能与资料目录重叠');
      return value;
    }catch(error){
      if(error.code==='ENOENT'&&fd===undefined)return null;
      if(error.code==='UW_BACKUP_STORAGE_UNAVAILABLE')throw error;
      fail('无法安全读取位置配置（'+error.code+'）');
    }finally{if(fd!==undefined)filesystem.closeSync(fd);}
  }
  function physicalDirectories(root) {
    let current=path.parse(root).root;
    for(const name of root.split(path.sep).filter(Boolean)) {
      current=path.join(current,name);let stat;
      try{stat=filesystem.lstatSync(current);}catch(error){fail('备份路径不可访问（'+error.code+'）：'+current);}
      if(!stat.isDirectory()||stat.isSymbolicLink())fail('备份路径包含链接或非目录：'+current);
      if(current.startsWith(MOUNT_PATH+'/')&&stat.dev!==filesystem.lstatSync(MOUNT_PATH).dev)fail('备份路径跨越了固定 T7 卷');
      if(current===root&&root!==MOUNT_PATH&&(stat.uid!==uid()||(stat.mode&0o077)))fail('备份根目录必须是本人私有目录');
    }
  }
  function volumeIdentity(full) {
    physicalDirectories(MOUNT_PATH);
    const mount=filesystem.lstatSync(MOUNT_PATH),parent=filesystem.lstatSync(path.dirname(MOUNT_PATH));
    if(mount.dev===parent.dev)fail('T7 未真实挂载');
    let info;
    if(full){
      try{info=volumeInspector(MOUNT_PATH);}catch(_){fail('不能核验 T7 卷身份');}
      if(info.mountPath!==MOUNT_PATH||info.volumeUUID!==VOLUME_UUID||String(info.filesystem).toLowerCase()!=='apfs'||!info.device)fail('T7 的挂载位置、APFS 类型或卷 UUID 不符');
    }
    return {dev:mount.dev,ino:mount.ino,...(info?{device:info.device}:{})};
  }
  function resolveBackupLocation(home,archiveRoot) {
    home=canonicalHome(home);const config=readConfig(home),prior=configured.get(home);
    if(!config){
      if(prior)fail('已配置的备份位置记录消失');
      const root=archiveRoot||home+'.unified-recovery';
      if(root===RECOVERY_BASE||typeof root==='string'&&root.startsWith(RECOVERY_BASE+'/'))fail('固定 T7 恢复目录缺少位置配置');
      if(typeof root!=='string'||!path.isAbsolute(root))throw Object.assign(new Error('归档目录必须是绝对路径'),{code:'UW_PROFILE_RECOVERY_REQUIRED'});
      return {home,root,configured:false,identity:null,assertCurrent:()=>true};
    }
    if(archiveRoot!==undefined&&archiveRoot!==config.root)fail('显式归档目录不能绕过已配置的 T7 位置');
    const identity=volumeIdentity(true),signature=JSON.stringify(config);
    if(prior&&(prior.signature!==signature||JSON.stringify(prior.identity)!==JSON.stringify(identity)))fail('备份配置或挂载身份已改变');
    // Only a stopped-profile migration may create this root. Runtime must
    // never recreate a missing external path after a disconnect.
    physicalDirectories(config.root);
    const state=prior||{signature,identity};configured.set(home,state);
    function assertCurrent() {
      if(JSON.stringify(readConfig(home))!==state.signature)fail('备份位置配置已改变');
      const current=volumeIdentity(false);
      if(current.dev!==state.identity.dev||current.ino!==state.identity.ino)fail('T7 已断开或重新挂载');
      physicalDirectories(config.root);return true;
    }
    return {home,root:config.root,configured:true,identity:{...identity},assertCurrent};
  }
  return {resolveBackupLocation};
}
const resolver=createBackupLocationResolver();
module.exports={...resolver,createBackupLocationResolver,SCHEMA,MOUNT_PATH,VOLUME_UUID,RECOVERY_BASE,CONFIG_SUFFIX};
