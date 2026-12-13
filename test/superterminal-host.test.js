'use strict';
const {test}=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const os=require('node:os');const path=require('node:path');
const {createSuperterminalHost}=require('../src/superterminal-host');
async function fixture(t){const home=fs.mkdtempSync(path.join(os.tmpdir(),'openbot-terminal-'));const host=createSuperterminalHost({home});t.after(async()=>{await host.close();fs.rmSync(home,{recursive:true,force:true})});return {host,home,scope:{botId:'bot-a',cwd:home}};}
async function ready(host){await host.install();await host.enable()}
async function waitFor(host,scope,id,pattern){for(let i=0;i<50;i++){const r=await host.invoke(scope,'read',{terminalId:id,offset:0});if(pattern.test(r.data))return r;await new Promise(r=>setTimeout(r,40))}throw new Error('PTY output timeout')}
test('off by default, install/enable distinct, settings durable and revision fenced',async t=>{const {host,home,scope}=await fixture(t);assert.equal((await host.status()).installed,false);await assert.rejects(host.invoke(scope,'list',{}),{code:'DISABLED'});await assert.rejects(host.enable(),{code:'NOT_INSTALLED'});const a=await host.install();assert.equal(a.enabled,false);const b=await host.configure({expectedRevision:a.revision,rows:31,cols:111,defaultLauncher:'shell'});await assert.rejects(host.configure({expectedRevision:a.revision,rows:30}),{code:'REVISION_CONFLICT'});await assert.rejects(host.configure({expectedRevision:b.revision,rows:1}),{code:'INVALID_SETTINGS'});const other=createSuperterminalHost({home});assert.deepEqual((await other.status()).settings,b.settings);await other.close();await ready(host);const term=await host.invoke(scope,'open',{requestId:'settings'});assert.equal(term.rows,31);assert.equal(term.cols,111);await host.disable();assert.equal((await host.status()).activeTerminals,0);});
test('real PTY command, lease/sequence, resize, ownership, exit and cleanup',async t=>{const {host,scope}=await fixture(t);await ready(host);const e=await host.invoke(scope,'open',{requestId:'real'});assert.ok(e.pid>0);assert.equal((await host.invoke(scope,'open',{requestId:'real'})).id,e.id);await assert.rejects(host.invoke({...scope,botId:'bot-b'},'read',{terminalId:e.id,offset:0}));const lease=await host.invoke(scope,'claim',{terminalId:e.id,viewerId:'ui'});await assert.rejects(host.invoke(scope,'write',{terminalId:e.id,lease:'invalid',sequence:0,data:'bad'}));await host.invoke(scope,'resize',{terminalId:e.id,lease:lease.lease,rows:32,cols:120});await host.invoke(scope,'write',{terminalId:e.id,lease:lease.lease,sequence:0,data:'printf "REAL_%s\\n" "PTY_PASS"; stty size\r'});await assert.rejects(host.invoke(scope,'write',{terminalId:e.id,lease:lease.lease,sequence:0,data:'echo duplicate\r'}));const output=await waitFor(host,scope,e.id,/REAL_PTY_PASS\r?\n[\s\S]*32 120/);assert.match(output.data,/32 120/);await host.invoke(scope,'close',{terminalId:e.id,lease:lease.lease});assert.equal(host.isBusy(),false);assert.throws(()=>process.kill(e.pid,0));});
test('abort/guard rejected, invalid workspace allocation cleaned, bot dispose',async t=>{const {host,scope}=await fixture(t);await ready(host);const controller=new AbortController();controller.abort();await assert.rejects(host.invoke(scope,'open',{requestId:'abort'},{signal:controller.signal}));let checks=0;await assert.rejects(host.invoke(scope,'open',{requestId:'guard'},{guard(){if(++checks>=3)throw new Error('scope revoked')}}));assert.equal((await host.status()).activeTerminals,0);await assert.rejects(host.invoke({...scope,botId:'missing',cwd:path.join(scope.cwd,'absent')},'open',{requestId:'missing'}));assert.equal((await host.status()).activeTerminals,0);const e=await host.invoke(scope,'open',{requestId:'dispose'});await host.disposeBot(scope.botId);assert.equal((await host.status()).activeTerminals,0);assert.throws(()=>process.kill(e.pid,0));await host.disable();await assert.rejects(host.invoke(scope,'list',{}),{code:'DISABLED'});});
test('disable drains concurrent allocations and prevents late side effects',async t=>{const {host,scope}=await fixture(t);await ready(host);const pending=host.invoke(scope,'open',{requestId:'pending'});await host.disable();await assert.rejects(pending);assert.equal(host.isBusy(),false);assert.equal((await host.status()).activeTerminals,0);});
test('unknown operations/settings, remote cwd and arbitrary launcher rejected',async t=>{const {host,scope}=await fixture(t);await ready(host);await assert.rejects(host.invoke(scope,'open',{requestId:'x',launcher:'/bin/sh'}),{code:'INVALID_LAUNCHER'});await assert.rejects(host.invoke(scope,'open',{requestId:'x',cwd:'/'}));await assert.rejects(host.invoke(scope,'open',{requestId:'x',remote:{targetId:'server',cwd:'/'}}),{code:'INVALID_LAUNCHER'});await assert.rejects(host.invoke(scope,'suggest',{}),{code:'INVALID_OPERATION'});});
test('isolated HOME and cleared inherited secret environment',async t=>{const {host,scope}=await fixture(t);const key='OPENBOT_SUPERTERMINAL_TEST_SECRET';const previous=process.env[key];process.env[key]='must-not-enter-pty';t.after(()=>{if(previous===undefined)delete process.env[key];else process.env[key]=previous});await ready(host);const e=await host.invoke(scope,'open',{requestId:'env'});const l=await host.invoke(scope,'claim',{terminalId:e.id,viewerId:'env'});await host.invoke(scope,'write',{terminalId:e.id,lease:l.lease,sequence:0,data:'printf "ENV_%s:%s\\n" "$HOME" "${OPENBOT_SUPERTERMINAL_TEST_SECRET-unset}"\r'});const output=await waitFor(host,scope,e.id,/ENV_.*bot-homes\/[^\r\n]+:unset\r?\n/);assert.ok(!output.data.includes('must-not-enter-pty'));});
test('close after natural shell exit reports actual exit code',async t=>{const {host,scope}=await fixture(t);await ready(host);const e=await host.invoke(scope,'open',{requestId:'exit'});const l=await host.invoke(scope,'claim',{terminalId:e.id,viewerId:'exit'});await host.invoke(scope,'write',{terminalId:e.id,lease:l.lease,sequence:0,data:'exit 7\r'});let r;for(let i=0;i<80;i++){r=await host.invoke(scope,'read',{terminalId:e.id,offset:0});if(r.state==='exited')break;await new Promise(r=>setTimeout(r,40))}assert.equal(r.state,'exited');assert.equal(r.exitCode,7);await host.invoke(scope,'close',{terminalId:e.id,lease:l.lease});assert.equal(host.isBusy(),false);});

test('restart retains installation/settings but requires explicit enable',async t=>{const {host,home}=await fixture(t);await ready(host);const restarted=createSuperterminalHost({home});try{const state=await restarted.status();assert.equal(state.installed,true);assert.equal(state.enabled,false);assert.equal(state.activeTerminals,0);assert.equal(restarted.isBusy(),false)}finally{await restarted.close()}});
test('scope revoked after real PTY allocation is drained before rejection',async t=>{const {host,scope}=await fixture(t);await ready(host);let checks=0;await assert.rejects(host.invoke(scope,'open',{requestId:'late-guard'},{guard(){if(++checks===5)throw new Error('scope revoked after allocation')}}),/scope revoked/);assert.equal(checks,5);assert.equal((await host.status()).activeTerminals,0);assert.equal(host.isBusy(),false)});
test('settings symlink tampering blocks writes but disable still drains real PTY',async t=>{const {host,home,scope}=await fixture(t);await ready(host);const e=await host.invoke(scope,'open',{requestId:'tamper'});const file=path.join(home,'plugins/dsh-superterminal/settings.json');const original=fs.readFileSync(file,'utf8');const outside=path.join(home,'outside.json');fs.writeFileSync(outside,original);fs.unlinkSync(file);fs.symlinkSync(outside,file);await assert.rejects(host.disable());assert.equal((await host.status()).enabled,false);assert.equal((await host.status()).activeTerminals,0);assert.throws(()=>process.kill(e.pid,0));assert.equal(fs.readFileSync(outside,'utf8'),original);const reopened=createSuperterminalHost({home});try{assert.ok((await reopened.status()).error);await assert.rejects(reopened.install())}finally{await reopened.close()}});
test('symlink plugin directory and oversized settings fail closed',async t=>{const {host,home}=await fixture(t);const elsewhere=fs.mkdtempSync(path.join(os.tmpdir(),'terminal-storage-'));t.after(()=>fs.rmSync(elsewhere,{recursive:true,force:true}));fs.mkdirSync(path.join(home,'plugins'));fs.symlinkSync(elsewhere,path.join(home,'plugins/dsh-superterminal'));await assert.rejects(host.install(),{code:'UNSAFE_STORAGE'});assert.deepEqual(fs.readdirSync(elsewhere),[]);fs.unlinkSync(path.join(home,'plugins/dsh-superterminal'));fs.mkdirSync(path.join(home,'plugins/dsh-superterminal'));fs.writeFileSync(path.join(home,'plugins/dsh-superterminal/settings.json'),' '.repeat(16385));const reopened=createSuperterminalHost({home});try{assert.ok((await reopened.status()).error);await assert.rejects(reopened.install())}finally{await reopened.close()}});
test('concurrent enable/disable is fenced and repeated close shares cleanup',async t=>{const {host,scope}=await fixture(t);await host.install();const enabling=host.enable();const outcome=enabling.then(()=>({ok:true}),e=>({error:e}));await host.disable();assert.equal((await outcome).error.code,'CANCELLED');assert.equal((await host.status()).enabled,false);await host.enable();const e=await host.invoke(scope,'open',{requestId:'concurrent-close'});await Promise.all([host.disable(),host.close(),host.close()]);assert.equal((await host.status()).activeTerminals,0);assert.equal(host.isBusy(),false);assert.throws(()=>process.kill(e.pid,0));});
test('external disk settings change rejects stale revision writes',async t=>{const {host,home}=await fixture(t);const a=await host.install();const file=path.join(home,'plugins/dsh-superterminal/settings.json');const saved=JSON.parse(fs.readFileSync(file,'utf8'));saved.revision++;fs.writeFileSync(file,JSON.stringify(saved));await assert.rejects(host.configure({expectedRevision:a.revision,rows:40}),{code:'REVISION_CONFLICT'});});
test('cold enable cancellation cannot persist enabled after real runtime initialization',async t=>{
  const {host,home}=await fixture(t);
  const installed=await host.install();
  const controller=new AbortController();
  const enabling=host.enable({signal:controller.signal});
  controller.abort();
  await assert.rejects(enabling,{name:'AbortError'});
  const status=await host.status();
  assert.equal(status.enabled,false);
  assert.equal(status.revision,installed.revision);
  assert.equal(status.activeTerminals,0);
  const saved=JSON.parse(fs.readFileSync(path.join(home,'plugins/dsh-superterminal/settings.json'),'utf8'));
  assert.equal(saved.enabled,false);
  assert.equal(saved.revision,installed.revision);
  await host.enable();
  assert.equal((await host.status()).enabled,true);
});
test('cold enable authority revoked during real initialization cannot persist enabled',async t=>{
  const {host,home}=await fixture(t);
  const installed=await host.install();
  let allowed=true,checks=0;
  const enabling=host.enable({guard(){checks++;if(!allowed)throw new Error('terminal authority revoked')}});
  allowed=false;
  await assert.rejects(enabling,/terminal authority revoked/);
  assert.equal(checks,2);
  const status=await host.status();
  assert.equal(status.enabled,false);
  assert.equal(status.revision,installed.revision);
  const saved=JSON.parse(fs.readFileSync(path.join(home,'plugins/dsh-superterminal/settings.json'),'utf8'));
  assert.equal(saved.enabled,false);
  assert.equal(saved.revision,installed.revision);
});
test('actual dependency forwards cancellation during real cold enable, then accepts fresh authority',async t=>{
  const {createSuperterminalDependency}=require('../src/superterminal-tools');
  const {host,home,scope}=await fixture(t);await host.install();
  const controller=new AbortController();let checks=0;
  const invoke=createSuperterminalDependency({host:()=>host,scope:()=>scope,isPrimary:()=>true,approve:async()=>true,
    guard(){if(++checks===4)queueMicrotask(()=>controller.abort());}});
  await assert.rejects(invoke({operation:'enable'},{signal:controller.signal}),{name:'AbortError'});
  assert.equal((await host.status()).enabled,false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(home,'plugins/dsh-superterminal/settings.json'),'utf8')).enabled,false);
  assert.equal((await invoke({operation:'enable'})).enabled,true);
});
test('actual dependency forwards primary authority revocation across real cold initialization',async t=>{
  const {createSuperterminalDependency}=require('../src/superterminal-tools');
  const {host,scope}=await fixture(t);await host.install();let primary=true,checks=0;
  const invoke=createSuperterminalDependency({host:()=>host,scope:()=>scope,isPrimary:()=>primary,approve:async()=>true,
    guard(){if(++checks===4)queueMicrotask(()=>{primary=false});}});
  await assert.rejects(invoke({operation:'enable'}),{code:'TERMINAL_FORBIDDEN'});
  assert.equal((await host.status()).enabled,false);
  primary=true;
  assert.equal((await invoke({operation:'enable'})).enabled,true);
});
test('Codex starts with an existing private home and rejects a replaced home symlink',async t=>{
  const {host,home,scope}=await fixture(t);
  const bin=path.join(home,'bin');fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin,'codex'),'#!/bin/sh\n[ -d "$CODEX_HOME" ] && [ "$CODEX_HOME" = "$CODEX_SQLITE_HOME" ] && [ "$CODEX_HOME" = "$HOME/.codex" ] || exit 41\nprintf "CODEX_HOME_%s\\n" READY\n',{mode:0o700});
  const prior=process.env.PATH;process.env.PATH=bin+path.delimiter+(prior||'/usr/bin:/bin');
  t.after(()=>{if(prior===undefined)delete process.env.PATH;else process.env.PATH=prior});
  await ready(host);
  const entry=await host.invoke(scope,'open',{requestId:'codex-home',launcher:'codex'});
  await waitFor(host,scope,entry.id,/CODEX_HOME_READY\r?\n/);
  const homes=path.join(home,'plugins/dsh-superterminal/bot-homes');
  const codexHome=path.join(homes,fs.readdirSync(homes)[0],'.codex');
  assert.equal(fs.statSync(codexHome).mode&0o777,0o700);
  fs.rmdirSync(codexHome);fs.symlinkSync(home,codexHome);
  await assert.rejects(host.invoke(scope,'open',{requestId:'codex-symlink',launcher:'codex'}),{code:'UNSAFE_STORAGE'});
});
async function externalFixture(t){
 const base=fs.realpathSync(fs.mkdtempSync('/tmp/obst-')),home=path.join(base,'profile'),root=path.join(base,'t');fs.mkdirSync(home,{mode:0o700});
 const hosts=[];const make=()=>{const host=createSuperterminalHost({home,terminalHomeRoot:root});hosts.push(host);return host};
 t.after(async()=>{for(const h of hosts)await h.close();fs.rmSync(base,{recursive:true,force:true})});
 return {base,home,root,host:make(),make,scope:{botId:'external-bot',cwd:home},botHome:path.join(root,require('node:crypto').createHash('sha256').update('external-bot').digest('hex'))};
}
test('external host-only terminal HOME remains unchanged across disable, close and restart',async t=>{
 const f=await externalFixture(t);await ready(f.host);const e=await f.host.invoke(f.scope,'open',{requestId:'external'});
 const l=await f.host.invoke(f.scope,'claim',{terminalId:e.id,viewerId:'test'});
 await f.host.invoke(f.scope,'write',{terminalId:e.id,lease:l.lease,sequence:0,data:'printf "EXTERNAL_%s\\n" "$HOME"\r'});
 const out=await waitFor(f.host,f.scope,e.id,/EXTERNAL_\/private\/tmp\/obst-/);assert.ok(out.data.includes(f.botHome));
 const marker=path.join(f.botHome,'CLI-owned');fs.writeFileSync(marker,'PERSISTENT_CLI_STATE',{mode:0o600});const stat=fs.statSync(marker);
 await f.host.disable();await f.host.close();assert.equal(fs.readFileSync(marker,'utf8'),'PERSISTENT_CLI_STATE');
 const restarted=f.make();assert.equal((await restarted.status()).enabled,false);await restarted.enable();await restarted.invoke(f.scope,'open',{requestId:'restart'});await restarted.close();
 assert.equal(fs.readFileSync(marker,'utf8'),'PERSISTENT_CLI_STATE');assert.equal(fs.statSync(marker).mtimeMs,stat.mtimeMs);
 for(const dir of [f.root,f.botHome]){assert.equal(fs.statSync(dir).mode&0o777,0o700);assert.equal(fs.statSync(dir).uid,process.getuid())}
 assert.ok(fs.existsSync(path.join(f.home,'plugins/dsh-superterminal/settings.json')));assert.ok(!fs.existsSync(path.join(f.home,'plugins/dsh-superterminal/bot-homes')));
});
test('external root, ancestor and BOT symlink substitutions reject without touching target',async t=>{
 const f=await externalFixture(t),target=path.join(f.base,'target');fs.mkdirSync(target,{mode:0o700});fs.writeFileSync(path.join(target,'keep'),'UNCHANGED');await ready(f.host);
 fs.symlinkSync(target,f.root);await assert.rejects(f.host.invoke(f.scope,'open',{requestId:'root-link'}),{code:'UNSAFE_STORAGE'});fs.unlinkSync(f.root);
 fs.mkdirSync(f.root,{mode:0o700});fs.symlinkSync(target,f.botHome);await assert.rejects(f.host.invoke(f.scope,'open',{requestId:'bot-link'}),{code:'UNSAFE_STORAGE'});fs.unlinkSync(f.botHome);
 const alias=path.join(f.base,'alias');fs.symlinkSync(target,alias);const h=createSuperterminalHost({home:f.home,terminalHomeRoot:path.join(alias,'nested')});try{await h.enable();await assert.rejects(h.invoke(f.scope,'open',{requestId:'ancestor-link'}),{code:'UNSAFE_STORAGE'})}finally{await h.close()}
 assert.deepEqual(fs.readdirSync(target),['keep']);assert.equal(fs.readFileSync(path.join(target,'keep'),'utf8'),'UNCHANGED');
});
test('external root and BOT directories must remain private ordinary directories',async t=>{
 const f=await externalFixture(t);await ready(f.host);fs.mkdirSync(f.root,{mode:0o755});fs.chmodSync(f.root,0o755);await assert.rejects(f.host.invoke(f.scope,'open',{requestId:'public-root'}),{code:'UNSAFE_STORAGE'});fs.chmodSync(f.root,0o700);fs.mkdirSync(f.botHome,{mode:0o755});fs.chmodSync(f.botHome,0o755);await assert.rejects(f.host.invoke(f.scope,'open',{requestId:'public-bot'}),{code:'UNSAFE_STORAGE'});
});
test('external CLI symlink/socket survive shutdown while strict profile archive succeeds',async t=>{
 const f=await externalFixture(t);const {prepareUnifiedProfile,archiveUnifiedProfileOnClose,businessInventory}=require('../src/unified-workspace-profile');const {verifyArchive}=require('../src/unified-workspace-recovery');const {DatabaseSync}=require('node:sqlite');
 fs.writeFileSync(path.join(f.home,'bots.json'),'{}');await prepareUnifiedProfile({home:f.home,isBoundaryHeld:()=>true});fs.mkdirSync(path.join(f.home,'unified-workspace'));const db=new DatabaseSync(path.join(f.home,'unified-workspace/workspace.db'));db.exec('PRAGMA user_version=1;CREATE TABLE fixture(value TEXT);INSERT INTO fixture VALUES(\'preserved\')');db.close();
 await ready(f.host);await f.host.invoke(f.scope,'open',{requestId:'archive'});const bin=path.join(f.botHome,'.codex/tmp/arg0/owned');fs.mkdirSync(bin,{recursive:true,mode:0o700});fs.symlinkSync('/bin/sh',path.join(bin,'apply_patch'));
 const socket=path.join(f.botHome,'s'),server=require('node:net').createServer();await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(socket,resolve)});
 try{await f.host.disable();await f.host.close();assert.equal(fs.readlinkSync(path.join(bin,'apply_patch')),'/bin/sh');assert.ok(fs.lstatSync(socket).isSocket());const archive=await archiveUnifiedProfileOnClose({home:f.home,isBoundaryHeld:()=>true});assert.equal((await verifyArchive({archiveDirectory:archive.archiveDirectory})).valid,true);assert.equal(fs.readlinkSync(path.join(bin,'apply_patch')),'/bin/sh');assert.ok(fs.lstatSync(socket).isSocket());
 fs.symlinkSync('/bin/sh',path.join(f.home,'forbidden-business-link'));assert.throws(()=>businessInventory(f.home));
 }finally{await new Promise(resolve=>server.close(resolve))}
});
test('external BOT boundary substitution during shell preparation is rejected before spawn',async t=>{
 const f=await externalFixture(t),target=path.join(f.base,'untouched');fs.mkdirSync(target,{mode:0o700});fs.writeFileSync(path.join(target,'keep'),'UNCHANGED');await ready(f.host);let checks=0;
 await assert.rejects(f.host.invoke(f.scope,'open',{requestId:'late-home-link'},{guard(){if(++checks===4){fs.renameSync(f.botHome,f.botHome+'.original');fs.symlinkSync(target,f.botHome)}}}),{code:'UNSAFE_STORAGE'});
 assert.equal(checks,4);assert.equal((await f.host.status()).activeTerminals,0);assert.deepEqual(fs.readdirSync(target),['keep']);assert.equal(fs.readFileSync(path.join(target,'keep'),'utf8'),'UNCHANGED');
});
