'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createDshHost}=require('../src/dsh-host');
function fixture(t){const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'rc-dsh-host-')));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir;}
test('startup scratch is separate from business profiles, including ancestors and symlink aliases',t=>{
 const dir=fixture(t),root=path.join(dir,'profiles');fs.mkdirSync(root,{mode:0o700});
 const alias=path.join(dir,'alias');fs.symlinkSync(root,alias,'dir');
 for(const scratch of [null,17,'relative',dir,root,path.join(root,'readiness'),path.join(alias,'readiness')])
  assert.throws(()=>createDshHost({rootDir:root,startupWarmupRoot:scratch}),{code:'DSH_HOST_INVALID'});
 assert.equal(createDshHost({rootDir:root}).startupReadiness().status,'disabled');
});
test('business DSH dispatch cancels pending startup admission without touching the isolated scratch or existing lock',async t=>{
 const dir=fixture(t),root=path.join(dir,'profiles'),scratch=path.join(dir,'scratch');fs.mkdirSync(root,{mode:0o700});
 let calls=0;const host=createDshHost({rootDir:root,startupWarmupRoot:scratch,runAgentTools(options,id){calls++;assert.equal(id,'dsh');assert.equal(options.dshRuntimeRoot,root);return {text:'synthetic'};}});
 assert.equal(host.startupReadiness().status,'idle');
 assert.deepEqual(await host.runAgentTools({botId:'fixture'},'dsh'),{text:'synthetic'});
 assert.equal(calls,1);assert.equal((await host.startStartupWarmup()).status,'canceled');assert.equal(fs.existsSync(scratch),false);
 fs.mkdirSync(path.join(root,'fixture'));const lock=path.join(root,'fixture','run.lock');fs.writeFileSync(lock,'original evidence');
 assert.throws(()=>host.assertAvailable('fixture'),{code:'DSH_RUNTIME_LOCKED'});assert.equal(fs.readFileSync(lock,'utf8'),'original evidence');
 assert.equal((await host.closeStartupWarmup()).status,'canceled');assert.equal(fs.existsSync(scratch),false);
});
test('closing idle startup readiness before window admission never launches the fixture',async t=>{
 const dir=fixture(t),root=path.join(dir,'profiles'),scratch=path.join(dir,'scratch');
 const host=createDshHost({rootDir:root,startupWarmupRoot:scratch});
 assert.equal((await host.closeStartupWarmup()).status,'canceled');assert.equal((await host.startStartupWarmup()).status,'canceled');assert.equal(fs.existsSync(scratch),false);
});
