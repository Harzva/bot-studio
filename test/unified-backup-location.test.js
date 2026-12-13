'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const location=require('../src/unified-backup-location');
const {SCHEMA,MOUNT_PATH,VOLUME_UUID,RECOVERY_BASE,CONFIG_SUFFIX,createBackupLocationResolver}=location;
function fixture(t,volume=location.STORAGE_VOLUMES[0],cleanup=true){
 const {mountPath,volumeUUID,recoveryBase}=volume;
 const base=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'openbot-backup-location-'))),home=path.join(base,'home');
 fs.mkdirSync(home,{mode:0o700});const disk=path.join(base,'Volumes',path.basename(mountPath));fs.mkdirSync(disk,{recursive:true,mode:0o700});
 const config={schema:SCHEMA,home,root:recoveryBase+'/fixture',mountPath,volumeUUID};
 let info={mountPath,volumeUUID,filesystem:'apfs',device:'disk-test'},device=981,ino=2,inspections=0;
 const onFakeDisk=target=>typeof target==='string'&&!target.startsWith(base+'/')&&(target===mountPath||target.startsWith(mountPath+'/'));
 const mapped=target=>onFakeDisk(target)?disk+target.slice(mountPath.length):target==='/Volumes'?path.dirname(disk):target;
 fs.mkdirSync(mapped(config.root),{recursive:true,mode:0o700});
 const filesystem={...fs,openSync:(target,...args)=>fs.openSync(mapped(target),...args),lstatSync:target=>{
  const stat=fs.lstatSync(mapped(target));if(onFakeDisk(target)){Object.defineProperty(stat,'dev',{value:device});if(target===mountPath)Object.defineProperty(stat,'ino',{value:ino});}return stat;
 }};
 const newResolver=()=>createBackupLocationResolver({filesystem,volumeInspector:target=>{assert.equal(target,mountPath);inspections++;return info;}}),resolver=newResolver();
 const write=(value=config)=>fs.writeFileSync(home+CONFIG_SUFFIX,JSON.stringify(value),{mode:0o600});
 if(cleanup)t.after(()=>fs.rmSync(base,{recursive:true,force:true}));
 return{base,home,disk,config,write,resolver,newResolver,mapped,setInfo:value=>info=value,getInfo:()=>info,setDevice:value=>device=value,setIno:value=>ino=value,inspections:()=>inspections};
}
test('absent configuration preserves legacy default and explicit roots without inspecting disk',t=>{
 const f=fixture(t);assert.equal(f.resolver.resolveBackupLocation(f.home).root,f.home+'.unified-recovery');
 assert.equal(f.resolver.resolveBackupLocation(f.home,path.join(f.base,'custom')).root,path.join(f.base,'custom'));
 assert.equal(f.inspections(),0);assert.equal(fs.existsSync(f.home+'.unified-recovery'),false);
});
test('configured location validates pinned T7 without creating directories and rejects explicit root bypass',t=>{
 const f=fixture(t);f.write();const result=f.resolver.resolveBackupLocation(f.home);
 assert.equal(result.root,f.config.root);assert.equal(result.configured,true);assert.deepEqual(result.identity,{dev:981,ino:2,device:'disk-test'});
 assert.equal(result.assertCurrent(),true);assert.deepEqual(fs.readdirSync(f.mapped(f.config.root)),[]);
 assert.throws(()=>f.resolver.resolveBackupLocation(f.home,path.join(f.base,'internal')),{code:'UW_BACKUP_STORAGE_UNAVAILABLE'});
 assert.equal(f.resolver.resolveBackupLocation(f.home,f.config.root).root,f.config.root);
});
for(const [name,change] of [
 ['wrong UUID',info=>({...info,volumeUUID:'WRONG'})],['wrong filesystem',info=>({...info,filesystem:'exfat'})],
 ['wrong mount',info=>({...info,mountPath:'/Volumes/T7 1'})],['missing device',info=>({...info,device:''})]
])test(name+' refuses configured storage without changing its precreated root',t=>{
 const f=fixture(t);f.write();f.setInfo(change(f.getInfo()));assert.throws(()=>f.resolver.resolveBackupLocation(f.home),{code:'UW_BACKUP_STORAGE_UNAVAILABLE'});
 assert.deepEqual(fs.readdirSync(f.mapped(f.config.root)),[]);assert.equal(fs.existsSync(f.home+'.unified-recovery'),false);
});
test('a directory with the mount name on the parent filesystem is refused',t=>{
 const f=fixture(t);f.write();f.setDevice(fs.statSync(path.dirname(f.disk)).dev);
 assert.throws(()=>f.resolver.resolveBackupLocation(f.home),/未真实挂载/);assert.equal(f.inspections(),0);
});
test('a missing mount is refused without recreating its path',t=>{
 const f=fixture(t);f.write();fs.rmSync(f.disk,{recursive:true});assert.throws(()=>f.resolver.resolveBackupLocation(f.home),{code:'UW_BACKUP_STORAGE_UNAVAILABLE'});assert.equal(fs.existsSync(f.disk),false);
});
for(const name of ['root','ancestor','mount'])test('symlink '+name+' cannot redirect configured writes',t=>{
 const f=fixture(t);f.write();const target=path.join(f.base,'redirect');fs.mkdirSync(target,{mode:0o700});
 const link=name==='mount'?f.disk:name==='ancestor'?f.mapped(MOUNT_PATH+'/OpenBot'):f.mapped(f.config.root);
 fs.rmSync(link,{recursive:true});fs.mkdirSync(path.dirname(link),{recursive:true,mode:0o700});
 fs.symlinkSync(target,link);assert.throws(()=>f.resolver.resolveBackupLocation(f.home),{code:'UW_BACKUP_STORAGE_UNAVAILABLE'});assert.deepEqual(fs.readdirSync(target),[]);
});
for(const [name,change] of [
 ['schema',v=>({...v,schema:'other'})],['home',v=>({...v,home:v.home+'-other'})],['mountPath',v=>({...v,mountPath:'/tmp/T7'})],
 ['UUID',v=>({...v,volumeUUID:'other'})],['internal root',v=>({...v,root:'/Users/mac/backups'})],['base root',v=>({...v,root:RECOVERY_BASE})],
 ['traversal',v=>({...v,root:RECOVERY_BASE+'/fixture/../elsewhere'})],['extra fields',v=>({...v,extra:true})]
])test('malformed '+name+' configuration fails before disk lookup or writes',t=>{
 const f=fixture(t);f.write(change(f.config));assert.throws(()=>f.resolver.resolveBackupLocation(f.home),{code:'UW_BACKUP_STORAGE_UNAVAILABLE'});assert.equal(f.inspections(),0);
});
for(const kind of ['json','public','symlink','hardlink','oversized','directory'])test('unsafe '+kind+' sidecar is refused',t=>{
 const f=fixture(t),file=f.home+CONFIG_SUFFIX;f.write();
 if(kind==='json')fs.writeFileSync(file,'{');if(kind==='public')fs.chmodSync(file,0o644);
 if(kind==='symlink'){fs.renameSync(file,file+'.original');fs.symlinkSync(file+'.original',file);}
 if(kind==='hardlink')fs.linkSync(file,file+'.link');if(kind==='oversized')fs.writeFileSync(file,' '.repeat(65537));
 if(kind==='directory'){fs.unlinkSync(file);fs.mkdirSync(file);}
 assert.throws(()=>f.resolver.resolveBackupLocation(f.home),{code:'UW_BACKUP_STORAGE_UNAVAILABLE'});assert.equal(f.inspections(),0);
});
test('configured lease refuses changed or removed config and changed mount identity',t=>{
 const f=fixture(t);f.write();const lease=f.resolver.resolveBackupLocation(f.home);f.setIno(3);
 assert.throws(()=>lease.assertCurrent(),/重新挂载/);assert.throws(()=>f.resolver.resolveBackupLocation(f.home),/挂载身份已改变/);
 f.setIno(2);f.write({...f.config,root:RECOVERY_BASE+'/other'});assert.throws(()=>lease.assertCurrent(),/配置已改变/);
 fs.unlinkSync(f.home+CONFIG_SUFFIX);assert.throws(()=>f.resolver.resolveBackupLocation(f.home),/记录消失/);
});
test('known T7 recovery root without its sidecar cannot let a fresh helper recreate a missing mount',t=>{
 const f=fixture(t);assert.throws(()=>f.resolver.resolveBackupLocation(f.home,f.config.root),/缺少位置配置/);assert.equal(f.inspections(),0);
});
// Boundary integration uses a test-only resolver instance and actual archives on
// the disposable TMPDIR. No test needs the real /Volumes/T7 recovery directory.
test('startup and shutdown default roots use resolver; config stays outside payload and failed validation preserves source',async t=>{
 const f=fixture(t),profile=require('../src/unified-workspace-profile'),{DatabaseSync}=require('node:sqlite');
 const root=path.join(f.base,'external-recovery');fs.mkdirSync(root,{mode:0o700});let available=true,calls=0;
 f.write();t.mock.method(location,'resolveBackupLocation',(home,explicit)=>{
  calls++;assert.equal(home,f.home);if(explicit!==undefined)assert.equal(explicit,root);
  if(!available)throw Object.assign(new Error('fixture disk disconnected; original retained'),{code:'UW_BACKUP_STORAGE_UNAVAILABLE'});
  return{home,root,configured:true,mountPath:MOUNT_PATH,volumeUUID:VOLUME_UUID,identity:{dev:1,ino:2,device:'test'},assertCurrent:()=>{if(!available)throw Object.assign(new Error('fixture disk disconnected'),{code:'UW_BACKUP_STORAGE_UNAVAILABLE'});return true;}};
 });
 fs.writeFileSync(path.join(f.home,'bots.json'),'ORIGINAL');const start=await profile.prepareUnifiedProfile({home:f.home,isBoundaryHeld:()=>true});
 assert.ok(start.marker.preUpgradeArchive.startsWith(root+'/'));assert.equal(fs.existsSync(f.home+'.unified-recovery'),false);
 assert.equal(fs.existsSync(path.join(start.marker.preUpgradeArchive,'data/profile',path.basename(f.home)+CONFIG_SUFFIX)),false);
 fs.mkdirSync(path.join(f.home,'unified-workspace'));const db=new DatabaseSync(path.join(f.home,'unified-workspace/workspace.db'));db.exec('PRAGMA user_version=1');db.close();
 const end=await profile.archiveUnifiedProfileOnClose({home:f.home,isBoundaryHeld:()=>true});assert.ok(end.archiveDirectory.startsWith(root+'/'));assert(calls>=4);
 const before=fs.readFileSync(path.join(f.home,profile.MARKER));available=false;
 await assert.rejects(profile.prepareUnifiedProfile({home:f.home,isBoundaryHeld:()=>true}),{code:'UW_BACKUP_STORAGE_UNAVAILABLE'});
 await assert.rejects(profile.archiveUnifiedProfileOnClose({home:f.home,isBoundaryHeld:()=>true,afterExit:true}),{code:'UW_BACKUP_STORAGE_UNAVAILABLE'});
 assert.deepEqual(fs.readFileSync(path.join(f.home,profile.MARKER)),before);assert.equal(fs.readFileSync(path.join(f.home,'bots.json'),'utf8'),'ORIGINAL');
});
test('startup rejects an unsafe config before creating a missing profile home',async t=>{
 const f=fixture(t),profile=require('../src/unified-workspace-profile');fs.rmdirSync(f.home);f.write({...f.config,root:'/tmp/forbidden'});
 await assert.rejects(profile.prepareUnifiedProfile({home:f.home,isBoundaryHeld:()=>true}),{code:'UW_BACKUP_STORAGE_UNAVAILABLE'});assert.equal(fs.existsSync(f.home),false);
});
test('legacy new profile may still have several missing parent directories',t=>{
 const f=fixture(t),home=path.join(f.base,'new/parent/profile');
 assert.equal(f.resolver.resolveBackupLocation(home).root,home+'.unified-recovery');assert.equal(fs.existsSync(path.dirname(home)),false);
});
test('existing configured root must remain private and on the mounted device',t=>{
 const f=fixture(t);f.write();fs.mkdirSync(f.mapped(f.config.root),{recursive:true,mode:0o700});fs.chmodSync(f.mapped(f.config.root),0o755);
 assert.throws(()=>f.resolver.resolveBackupLocation(f.home),/私有目录/);assert.equal(fs.existsSync(f.home+'.unified-recovery'),false);
});
test('a pending record bound to another configured root is refused before modifying it',async t=>{
 const f=fixture(t),profile=require('../src/unified-workspace-profile'),root=path.join(f.base,'external');fs.mkdirSync(root,{mode:0o700});
 const pending={schema:'openbot.shutdown-archive/1',home:f.home,nonce:'a'.repeat(48),parent:{pid:process.pid,started:'fixture',boot:'fixture'},status:'waiting_for_exit',backupStorage:{root:root+'-other',mountPath:MOUNT_PATH,volumeUUID:VOLUME_UUID}};
 const file=path.join(root,profile.PENDING);fs.writeFileSync(file,JSON.stringify(pending),{mode:0o600});const before=fs.readFileSync(file);
 t.mock.method(location,'resolveBackupLocation',()=>({home:f.home,root,configured:true,mountPath:MOUNT_PATH,volumeUUID:VOLUME_UUID,identity:{dev:20,ino:2,device:'other-disk'},assertCurrent:()=>true}));
 await assert.rejects(profile.waitForProfileArchive({home:f.home,timeoutMs:1}),{code:'UW_BACKUP_STORAGE_UNAVAILABLE'});
 assert.deepEqual(fs.readFileSync(file),before);assert.equal(fs.existsSync(f.home+'.unified-recovery'),false);
});
test('new resolver accepts the original UUID with new mount numbers while an existing attempt refuses it',t=>{
 const f=fixture(t);f.write();const active=f.resolver.resolveBackupLocation(f.home);
 f.setDevice(982);f.setIno(3);f.setInfo({...f.getInfo(),device:'disk-remounted'});
 assert.throws(()=>active.assertCurrent(),/重新挂载/);assert.throws(()=>f.resolver.resolveBackupLocation(f.home),/挂载身份已改变/);
 assert.deepEqual(f.newResolver().resolveBackupLocation(f.home).identity,{dev:982,ino:3,device:'disk-remounted'});
 f.setInfo({...f.getInfo(),volumeUUID:'WRONG'});assert.throws(()=>f.newResolver().resolveBackupLocation(f.home),/UUID 不符/);
});
test('complete checkpoint remains readable by a new attempt on the same UUID after device numbering changes',async t=>{
 const f=fixture(t),profile=require('../src/unified-workspace-profile'),root=path.join(f.base,'external');fs.mkdirSync(root,{mode:0o700});let identity={dev:19,ino:2,device:'old-disk'};
 t.mock.method(location,'resolveBackupLocation',(home,explicit)=>({home,root,configured:true,mountPath:MOUNT_PATH,volumeUUID:VOLUME_UUID,identity:{...identity},assertCurrent:()=>true}));
 fs.writeFileSync(path.join(f.home,'bots.json'),'ORIGINAL');await profile.prepareUnifiedProfile({home:f.home,isBoundaryHeld:()=>true});
 const {DatabaseSync}=require('node:sqlite');fs.mkdirSync(path.join(f.home,'unified-workspace'));const db=new DatabaseSync(path.join(f.home,'unified-workspace/workspace.db'));db.exec('PRAGMA user_version=1');db.close();
 const archive=await profile.archiveUnifiedProfileOnClose({home:f.home,isBoundaryHeld:()=>true});
 const pending={schema:'openbot.shutdown-archive/1',home:f.home,nonce:'a'.repeat(48),parent:{pid:process.pid,started:'old-parent',boot:'old-boot'},status:'complete',archiveDirectory:archive.archiveDirectory,
  backupStorage:{root,mountPath:MOUNT_PATH,volumeUUID:VOLUME_UUID},backupStorageMount:{...identity}};
 fs.writeFileSync(path.join(root,profile.PENDING),JSON.stringify(pending),{mode:0o600});identity={dev:20,ino:3,device:'disk-after-reboot'};
 const completed=await profile.waitForProfileArchive({home:f.home});assert.equal(completed.status,'complete');
 assert.equal((await profile.prepareUnifiedProfile({home:f.home,isBoundaryHeld:()=>true})).status,'existing');
 assert.equal(fs.readFileSync(path.join(f.home,'bots.json'),'utf8'),'ORIGINAL');
});
test('configured missing root and a root removed during an active attempt are never recreated',t=>{
 const f=fixture(t);f.write();const lease=f.resolver.resolveBackupLocation(f.home);fs.rmdirSync(f.mapped(f.config.root));
 assert.throws(()=>lease.assertCurrent(),/备份路径不可访问/);
 assert.throws(()=>f.newResolver().resolveBackupLocation(f.home),/备份路径不可访问/);
 assert.equal(fs.existsSync(f.mapped(f.config.root)),false);assert.equal(fs.existsSync(f.home+'.unified-recovery'),false);
});
test('configured missing root rejects startup and shutdown before profile or archive paths are created',async t=>{
 const f=fixture(t),profile=require('../src/unified-workspace-profile');f.write();fs.rmdirSync(f.mapped(f.config.root));fs.rmdirSync(f.home);
 t.mock.method(location,'resolveBackupLocation',f.resolver.resolveBackupLocation);
 await assert.rejects(profile.prepareUnifiedProfile({home:f.home,isBoundaryHeld:()=>true}),{code:'UW_BACKUP_STORAGE_UNAVAILABLE'});
 await assert.rejects(profile.archiveUnifiedProfileOnClose({home:f.home,isBoundaryHeld:()=>true}),{code:'UW_BACKUP_STORAGE_UNAVAILABLE'});
 await assert.rejects(profile.archiveUnifiedProfileOnClose({home:f.home,isBoundaryHeld:()=>true,afterExit:true}),{code:'UW_BACKUP_STORAGE_UNAVAILABLE'});
 assert.equal(fs.existsSync(f.home),false);assert.equal(fs.existsSync(f.mapped(f.config.root)),false);assert.equal(fs.existsSync(f.home+'.unified-recovery'),false);
});
test('configured archive directory validation never calls mkdir for its recovery root',async t=>{
 const f=fixture(t),profile=require('../src/unified-workspace-profile'),root=path.join(f.base,'external');fs.mkdirSync(root,{mode:0o700});
 t.mock.method(location,'resolveBackupLocation',(home)=>({home,root,configured:true,mountPath:MOUNT_PATH,volumeUUID:VOLUME_UUID,identity:{dev:1,ino:2,device:'test'},assertCurrent:()=>true}));
 const mkdir=fs.mkdirSync,roots=[];t.mock.method(fs,'mkdirSync',(target,...args)=>{if(target===root){roots.push(target);throw new Error('Configured recovery root must never be created at runtime');}return mkdir(target,...args);});
 fs.writeFileSync(path.join(f.home,'bots.json'),'ORIGINAL');const result=await profile.prepareUnifiedProfile({home:f.home,isBoundaryHeld:()=>true});
 assert.ok(result.marker.preUpgradeArchive.startsWith(root+'/'));assert.deepEqual(roots,[]);
});

const sandisk=location.STORAGE_VOLUMES[1];
test('SanDisk uses only the pinned APFS volume and returns its actual configured identity',t=>{
 const f=fixture(t,sandisk);f.write();const lease=f.resolver.resolveBackupLocation(f.home);
 assert.equal(lease.root,f.config.root);assert.equal(lease.mountPath,sandisk.mountPath);assert.equal(lease.volumeUUID,sandisk.volumeUUID);
 assert.equal(lease.assertCurrent(),true);assert.equal(f.inspections(),1);assert.deepEqual(fs.readdirSync(f.mapped(f.config.root)),[]);
 f.setInfo({...f.getInfo(),volumeUUID:VOLUME_UUID});assert.throws(()=>f.newResolver().resolveBackupLocation(f.home),/UUID 不符/);
 assert.equal(fs.existsSync(f.home+'.unified-recovery'),false);
});
for(const [name,change] of [
 ['T7 UUID paired with SanDisk mount',value=>({...value,volumeUUID:VOLUME_UUID})],
 ['T7 root paired with SanDisk identity',value=>({...value,root:RECOVERY_BASE+'/fixture'})],
 ['unapproved volume',value=>({...value,mountPath:'/Volumes/Other',volumeUUID:'OTHER',root:'/Volumes/Other/OpenBot/backups/recovery/fixture'})],
 ['unapproved base on SanDisk',value=>({...value,root:sandisk.mountPath+'/other/fixture'})],
 ['SanDisk recovery base itself',value=>({...value,root:sandisk.recoveryBase})]
])test(name+' is refused before volume lookup or any write',t=>{
 const f=fixture(t,sandisk);f.write(change(f.config));assert.throws(()=>f.resolver.resolveBackupLocation(f.home),{code:'UW_BACKUP_STORAGE_UNAVAILABLE'});
 assert.equal(f.inspections(),0);assert.deepEqual(fs.readdirSync(f.mapped(f.config.root)),[]);
});
test('SanDisk requires its sidecar and never recreates a missing mount or recovery root',t=>{
 const f=fixture(t,sandisk);assert.throws(()=>f.resolver.resolveBackupLocation(f.home,f.config.root),/缺少位置配置/);
 f.write();const lease=f.resolver.resolveBackupLocation(f.home);fs.rmdirSync(f.mapped(f.config.root));
 assert.throws(()=>lease.assertCurrent(),/备份路径不可访问/);assert.throws(()=>f.newResolver().resolveBackupLocation(f.home),/备份路径不可访问/);
 fs.rmSync(f.disk,{recursive:true});assert.throws(()=>f.newResolver().resolveBackupLocation(f.home),/备份路径不可访问/);
 assert.equal(fs.existsSync(f.disk),false);assert.equal(fs.existsSync(f.home+'.unified-recovery'),false);
});
test('SanDisk lease rejects a live T7 switch and remount while a fresh attempt accepts the same authorized UUID',t=>{
 const f=fixture(t,sandisk);f.write();const lease=f.resolver.resolveBackupLocation(f.home);
 f.write({...f.config,root:RECOVERY_BASE+'/fixture',mountPath:MOUNT_PATH,volumeUUID:VOLUME_UUID});assert.throws(()=>lease.assertCurrent(),/配置已改变/);
 f.write();f.setDevice(982);f.setIno(3);f.setInfo({...f.getInfo(),device:'new-device'});
 assert.throws(()=>lease.assertCurrent(),/重新挂载/);assert.throws(()=>f.resolver.resolveBackupLocation(f.home),/挂载身份已改变/);
 assert.deepEqual(f.newResolver().resolveBackupLocation(f.home).identity,{dev:982,ino:3,device:'new-device'});
});
for(const kind of ['root','ancestor','mount'])test('SanDisk '+kind+' symlink cannot redirect archive writes',t=>{
 const f=fixture(t,sandisk);f.write();const target=path.join(f.base,'redirect');fs.mkdirSync(target,{mode:0o700});
 const link=kind==='mount'?f.disk:kind==='ancestor'?f.mapped(sandisk.mountPath+'/OpenBot'):f.mapped(f.config.root);
 fs.rmSync(link,{recursive:true});fs.symlinkSync(target,link);
 assert.throws(()=>f.resolver.resolveBackupLocation(f.home),{code:'UW_BACKUP_STORAGE_UNAVAILABLE'});assert.deepEqual(fs.readdirSync(target),[]);
});

test('owned post-exit helper writes and verifies SanDisk-bound pending records and real archives',async t=>{
 const f=fixture(t,sandisk,false),profile=require('../src/unified-workspace-profile'),{fork}=require('node:child_process');
 const root=path.join(f.base,'external');fs.mkdirSync(root,{mode:0o700});
 const modulePath=path.resolve(__dirname,'../src/unified-backup-location');
 const profilePath=path.resolve(__dirname,'../src/unified-workspace-profile');
 // This test-only preloader binds the disposable physical directory to the
 // SanDisk identity. The policy resolver is exercised above with actual files;
 // no fixture reads or writes a real recovery root on either external disk.
 const preload=path.join(f.base,'fixture-storage.cjs');
 const storage={home:f.home,root,configured:true,mountPath:sandisk.mountPath,volumeUUID:sandisk.volumeUUID,identity:{dev:981,ino:2,device:'fixture-sandisk'}};
 fs.writeFileSync(preload,`const assert=require('node:assert/strict');require(${JSON.stringify(modulePath)}).resolveBackupLocation=(home,explicit)=>{assert.equal(home,${JSON.stringify(f.home)});if(explicit!==undefined)assert.equal(explicit,${JSON.stringify(root)});return {...${JSON.stringify(storage)},assertCurrent:()=>true};};`,{mode:0o600});
 const parent=path.join(f.base,'owned-parent.cjs');
 fs.writeFileSync(parent,`require(${JSON.stringify(preload)});
 const cp=require('node:child_process'),spawn=cp.spawn;
 cp.spawn=(exe,args,options)=>spawn(exe,['--require',${JSON.stringify(preload)},...args],options);
 const fs=require('node:fs'),path=require('node:path'),{DatabaseSync}=require('node:sqlite'),profile=require(${JSON.stringify(profilePath)});
 (async()=>{const home=${JSON.stringify(f.home)};
 fs.writeFileSync(path.join(home,'bots.json'),'ORIGINAL',{mode:0o600});await profile.prepareUnifiedProfile({home,isBoundaryHeld:()=>true});
 fs.mkdirSync(path.join(home,'unified-workspace'));const db=new DatabaseSync(path.join(home,'unified-workspace/workspace.db'));db.exec("PRAGMA user_version=1; CREATE TABLE fixture(id TEXT); INSERT INTO fixture VALUES('saved')");db.close();
 fs.mkdirSync(path.join(home,'Local Storage'));fs.writeFileSync(path.join(home,'Local Storage','fixture'),'PERSISTENT_BROWSER',{mode:0o600});
 const result=await profile.archiveUnifiedProfileOnClose({home,isBoundaryHeld:()=>true,afterExit:true});process.send({ready:true,result});
 await new Promise(resolve=>process.once('message',resolve));process.exit(0);
 })().catch(error=>{console.error(error);process.exit(1);});`,{mode:0o600});
 let stderr='';const child=fork(parent,[],{execArgv:[],stdio:['ignore','ignore','pipe','ipc']});child.stderr.on('data',chunk=>stderr+=chunk);
 const exit=new Promise(resolve=>child.once('exit',(code,signal)=>resolve({code,signal})));
 t.mock.method(location,'resolveBackupLocation',(home,explicit)=>{assert.equal(home,f.home);if(explicit!==undefined)assert.equal(explicit,root);return{...storage,assertCurrent:()=>true};});
 let verified=false;
 t.after(async()=>{if(child.exitCode===null&&child.connected)child.send('exit');await exit;try{await profile.waitForProfileArchive({home:f.home,timeoutMs:5000});}finally{if(verified)fs.rmSync(f.base,{recursive:true,force:true});else t.diagnostic('Failed owned SanDisk fixture retained: '+f.base);}});
 await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error('Owned parent fixture timed out: '+stderr)),15000);child.once('message',value=>{clearTimeout(timer);assert.equal(value.ready,true);resolve();});child.once('exit',code=>{clearTimeout(timer);if(code!==0)reject(new Error(stderr));});});
 const file=path.join(root,profile.PENDING),pending=JSON.parse(fs.readFileSync(file));
 assert.deepEqual(pending.backupStorage,{root,mountPath:sandisk.mountPath,volumeUUID:sandisk.volumeUUID});assert.equal(pending.status,'waiting_for_exit');
 await assert.rejects(profile.prepareUnifiedProfile({home:f.home,isBoundaryHeld:()=>true}),{code:'UW_PROFILE_ARCHIVE_PENDING'});
 fs.writeFileSync(file,JSON.stringify({...pending,backupStorage:{root,mountPath:MOUNT_PATH,volumeUUID:VOLUME_UUID}}),{mode:0o600});const tampered=fs.readFileSync(file);
 await assert.rejects(profile.waitForProfileArchive({home:f.home,timeoutMs:1}),{code:'UW_BACKUP_STORAGE_UNAVAILABLE'});assert.deepEqual(fs.readFileSync(file),tampered);
 fs.writeFileSync(file,JSON.stringify(pending),{mode:0o600});child.send('exit');assert.deepEqual(await exit,{code:0,signal:null});
 const completed=await profile.waitForProfileArchive({home:f.home});assert.equal(completed.status,'complete');
 assert.deepEqual(completed.backupStorage,pending.backupStorage);assert.equal((await require('../src/unified-workspace-recovery').verifyArchive({archiveDirectory:completed.archiveDirectory})).valid,true);
 assert.equal(fs.readFileSync(path.join(completed.archiveDirectory,'data/profile/Local Storage/fixture'),'utf8'),'PERSISTENT_BROWSER');
 assert.equal(fs.readFileSync(path.join(f.home,'bots.json'),'utf8'),'ORIGINAL');assert.equal(fs.existsSync(f.home+'.unified-recovery'),false);
 assert.equal((await profile.prepareUnifiedProfile({home:f.home,isBoundaryHeld:()=>true})).status,'existing');verified=true;
});
