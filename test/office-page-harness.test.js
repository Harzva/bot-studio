'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),vm=require('node:vm');
const office=require('./office-plazas-candidate-helper'),actual=require('./office-page-harness');
const source=fs.readFileSync(path.join(__dirname,'office-page-harness.js'),'utf8');
const home='/owned/data',pid=7531;
const archive=()=>({ok:true,pid,home,status:{status:'complete',parent:{pid}},copiedVerification:{valid:true}});
const proof=()=>({pid,graceful:true,exitCode:0,signalCode:null,processSignalSent:false});
function fixture({rejectAdmission=false,archiveValue=archive(),quitValue=proof()}={}){
 const calls=[],identity={app:office.candidateApp,version:'0.14.2',sourceSha256:'source',asarSha256:'asar'};
 const mocks={
  './office-plazas-candidate-helper':office,
  './consolidation-candidate-helper':{assertOfficeRegressionLaunch(...args){calls.push(['admit',...args]);if(rejectAdmission)throw Error('owner/nonce/bytes rejected');return identity;}},
  './org-chart-fixtures':{async gracefulClose(...args){calls.push(['quit',...args]);return quitValue;}},
  './unified-ui-archive-helper':{async preserveProfileArchive(args){calls.push(['archive',args]);return archiveValue;}}
 };
 const context={module:{exports:{}},process,require:name=>Object.hasOwn(mocks,name)?mocks[name]:require(name)};
 vm.runInNewContext(source,context);return {api:context.module.exports,calls,identity};
}
function owned(t){const dir=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'office-page-test-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return {owned:dir,home:path.join(dir,'data'),userHome:path.join(dir,'user')};}
test('exact Office initial and relaunch admission delegates all literal path/owner/nonce/byte checks',()=>{
 const {api,calls,identity}=fixture();for(let i=0;i<2;i++)assert.strictEqual(api.admit(office.candidateApp,'/evidence',office.sourceRoot,office.candidateApp),identity);
 assert.equal(calls.length,2);assert.deepEqual(calls[0],['admit',office.candidateApp,'/evidence',office.sourceRoot,office.candidateApp]);
});
test('legacy page candidates preserve their old path without new admission operations',()=>{
 const {api,calls}=fixture();for(const candidate of [undefined,'','/legacy/App.app',path.join(os.homedir(), 'Applications', 'OpenBot.app')])assert.equal(api.admit(candidate,'/evidence','/legacy'),false);assert.deepEqual(calls,[]);
});
test('Office admission cannot swallow an owner/nonce/byte rejection',()=>{
 const {api}=fixture({rejectAdmission:true});assert.throws(()=>api.admit(office.candidateApp,'/evidence',office.sourceRoot),/owner\/nonce\/bytes rejected/);
});
test('Office child environment is an allowlist of owned directories and fixed locale/path only',t=>{
 const f=owned(t),env=actual.environment(f);
 const directories=['HOME','OPENBOT_USERDATA','CODEX_HOME','CLAUDE_CONFIG_DIR','KIMI_HOME','XDG_CONFIG_HOME','XDG_DATA_HOME','XDG_CACHE_HOME','XDG_STATE_HOME','TMPDIR'];
 assert.deepEqual(Object.keys(env).sort(),[...directories,'CODEX_CONFIG','PATH','LANG','TZ'].sort());
 for(const key of directories){assert(env[key].startsWith(f.owned+'/'));assert(fs.lstatSync(env[key]).isDirectory());}
 assert.equal(env.HOME,f.userHome);assert.equal(env.OPENBOT_USERDATA,f.home);assert.equal(env.CODEX_CONFIG,path.join(env.CODEX_HOME,'config.toml'));assert.equal(env.PATH,'/usr/bin:/bin');
 assert(!Object.keys(env).some(k=>/PROXY|TOKEN|SECRET|PASSWORD|API_KEY|NODE_OPTIONS/.test(k)));
});
test('Office environment rejects home escape before creating an outside directory',t=>{
 const f=owned(t),outside=f.owned+'-outside';assert.throws(()=>actual.environment({...f,userHome:outside}),/owned fixture/);assert.equal(fs.existsSync(outside),false);
});
test('Office environment rejects a symlinked agent home',t=>{
 const f=owned(t);fs.mkdirSync(f.userHome);fs.symlinkSync(f.userHome,path.join(f.owned,'codex'));
 assert.throws(()=>actual.environment(f));
});
test('Office normal quit is bounded to60seconds and preserves a complete matching copied archive',async()=>{
 const f=fixture(),app={process:()=>({pid})};const result=await f.api.close(app,'/evidence',home);
 assert.equal(f.calls[0][0],'quit');assert.equal(f.calls[0][3].timeoutMs,60000);assert.equal(f.calls[1][0],'archive');
 assert.equal(f.calls[1][1].pid,pid);assert.equal(f.calls[1][1].home,home);assert.equal(result.profileArchive.status.status,'complete');
 f.api.assertArchives([result],home);
});
for(const [label,change] of [
 ['unused archive',a=>a.status.status='unused'],['wrong archive parent',a=>a.status.parent.pid++],['wrong receipt PID',a=>a.pid++],
 ['wrong profile',a=>a.home='/other/data'],['invalid copied archive',a=>a.copiedVerification.valid=false],['unsuccessful receipt',a=>a.ok=false]
])test('Office cleanup rejects '+label,async()=>{
 const value=archive();change(value);const f=fixture({archiveValue:value});
 await assert.rejects(()=>f.api.close({process:()=>({pid})},'/evidence',home),error=>error.quitProof?.archiveFailure?.pid===pid);
 assert.throws(()=>f.api.assertArchives([{...proof(),profileArchive:value}],home));
});
test('Office cleanup rejects empty or incomplete lifecycle evidence',()=>{
 assert.throws(()=>actual.assertArchives([],home));assert.throws(()=>actual.assertArchives([proof()],home));
 assert.throws(()=>actual.assertArchives([{...proof(),graceful:false,profileArchive:archive()}],home));
});
test('each graph/dashboard/meeting actual launch has Office recheck and allowlisted env, cleanup checks preserved archives',()=>{
 for(const name of ['org-chart','bot-dashboard','meetings']){
  const text=fs.readFileSync(path.join(__dirname,name+'.e2e.js'),'utf8'),start=text.indexOf('async function launch(label)'),end=text.indexOf('async function close(',start),launch=text.slice(start,end);
  assert(launch.includes('officePage.admit(selectedApp,output,root,process.env.OPENBOT_E2E_APP)'));
  assert(launch.includes('officePage.environment({owned,home,userHome})'));assert.equal((launch.match(/_electron\.launch\(/g)||[]).length,1);
  assert(text.includes('officePage.close(closing,output,home)'));assert(text.includes('officePage.assertArchives(teardown,home)'));
  assert(text.indexOf('const officeIdentity = officePage.admit(')<text.indexOf('const owned = fs.mkdtempSync('));
 }
});
test('human-team Office package branch precedes legacy base assertions and checks matching identity',()=>{
 const text=fs.readFileSync(path.join(__dirname,'human-team-native.e2e.mjs'),'utf8');
 const verify=text.slice(text.indexOf('function verifyPackage(full=false)'),text.indexOf('verifyPackage(true);'));
 function run(identityFile){const f=fixture(),context={assert,path,root:office.sourceRoot,packagedApp:office.candidateApp,identityFile,packagedIdentity:null,packagedExecutable:null,process:{env:{OPENBOT_HUMAN_TEAM_EVIDENCE:'/evidence'}},require:name=>name==='./office-plazas-candidate-helper'?office:name==='./office-page-harness'?f.api:require(name)};vm.runInNewContext(verify+'\nverifyPackage(true);',context);return {context,calls:f.calls};}
 const result=run(office.identityFile);assert.equal(result.calls[0][0],'admit');assert.equal(result.context.packagedExecutable,path.join(office.candidateApp,'Contents/MacOS/OpenBot'));
 assert.throws(()=>run('/other/identity.json'),/fixed Office identity/);
 assert(text.includes('async function launch(){verifyPackage();'));assert(text.includes('assertArchive(archive,pid,data)'));
});
