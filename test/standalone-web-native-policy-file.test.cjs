'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {openStandaloneWebNativePolicyStore}=require('../src/standalone-web-native-policy-file');
function fixture(t){
 const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'web-native-policy-fixture-')));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const approval={grant:{schema:'botstudio.web-native-grant/1',spaceId:'personal',logicalThreadId:'thread',
   ownerBotId:'bot',projectId:'project',rootId:'binding',locatorRevision:7,filesystemIdentity:'100:200',
   targetChoices:{claude:'claude-cli',codex:'codex-appserver'}},target:'claude'};
 return {dir,approval,query:{spaceId:'personal',logicalThreadId:'thread'}};
}
test('single explicit policy persists across reopen, denies stale writes and revokes without falling back',t=>{
 const {dir,approval,query}=fixture(t);
 const s=openStandaloneWebNativePolicyStore(dir);
 assert.deepEqual(s.read(),{revision:0,approval:null});
 assert.equal(s.write(approval,{expectedRevision:0}),1);
 const resumed=openStandaloneWebNativePolicyStore(dir);
 assert.deepEqual(resumed.lookup(query),approval);
 assert.equal(resumed.lookup({...query,logicalThreadId:'other'}),null);
 assert.throws(()=>resumed.write(null,{expectedRevision:0}),{code:'UW_WEB_NATIVE_POLICY_CHANGED'});
 assert.equal(resumed.write(null,{expectedRevision:1}),2);
 assert.equal(s.lookup(query),null);
});
test('schema rejects extra credential or runtime fields, and shared/symlink policy is never used',t=>{
 const {dir,approval,query}=fixture(t);
 const s=openStandaloneWebNativePolicyStore(dir);
 assert.throws(()=>s.write({...approval,credential:'synthetic'}, {expectedRevision:0}),{code:'UW_WEB_NATIVE_POLICY_UNVERIFIED'});
 s.write(approval,{expectedRevision:0});
 const file=path.join(dir,'native-handoff-owner-policy.json');
 fs.chmodSync(file,0o640);
 assert.equal(s.lookup(query),null);
 fs.renameSync(file,file+'.elsewhere');fs.symlinkSync(file+'.elsewhere',file);
 assert.equal(s.lookup(query),null);
});
