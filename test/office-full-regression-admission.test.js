'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const office=require('./office-plazas-candidate-helper');
const helper=fs.readFileSync(path.join(__dirname,'full-integration-candidate-helper.js'),'utf8');
const companySource=fs.readFileSync(path.join(__dirname,'company-candidate-helper.js'),'utf8');
const outputFunction=companySource.slice(companySource.indexOf('function validateFullIntegrationOutput(output)'),companySource.indexOf('function createIsolatedUiHome('));
assert(outputFunction.startsWith('function validateFullIntegrationOutput(output)'));
const output=office.evidenceRoot+'/package/new-suite';
function fixture({flag='1',rejectWindow=false,reserved=true,alias='',foreign='',dirname=__dirname,companyRoot=office.sourceRoot,companyEvidence=office.evidenceRoot}={}){
 const calls=[];
 const io={lstatSync(file){calls.push(['stat',file]);return {uid:file===foreign?process.getuid()+1:process.getuid(),isDirectory:()=>true,isSymbolicLink:()=>file===alias};},realpathSync:file=>file};
 const companyOutput=vm.runInNewContext(outputFunction+'\nvalidateFullIntegrationOutput;', {assert,fs:io,path,evidenceRoot:companyEvidence,process});
 const identity={app:office.candidateApp,version:'0.14.2',sourceSha256:'new-source',asarSha256:'new-asar'};
 const mocks={
  'node:fs':io,
  './office-plazas-candidate-helper':office,
  './office-install-window':{assertOfficeInstallWindow(root){calls.push(['window',root]);if(rejectWindow)throw Error('other GUI owner');return {reserved};}},
  './company-candidate-helper':{sourceRoot:companyRoot,evidenceRoot:companyEvidence,validateFullIntegrationOutput(out){calls.push(['company-output',out]);return companyOutput(out);}},
  './consolidation-candidate-helper':{validateOfficeRegressionCandidate(candidate,out,root){
   calls.push(['office',candidate,out,root]);assert.equal(candidate,office.candidateApp);assert.equal(root,office.sourceRoot);
   assert.equal(out,output);return identity;
  }}
 };
 const context={module:{exports:{}},__dirname:dirname,process:{env:{OPENBOT_OFFICE_FORMAL_ACCEPTANCE:flag},getuid:process.getuid},require:name=>Object.hasOwn(mocks,name)?mocks[name]:require(name)};
 vm.runInNewContext(helper,context,{filename:'full-integration-candidate-helper.js'});
 return {api:context.module.exports,calls,identity};
}
test('exact Office candidate forwards once to the nonrecursive Office verifier and returns its identity',()=>{
 const {api,calls,identity}=fixture();assert.strictEqual(api.validateFullIntegrationCandidate(office.candidateApp,output,office.sourceRoot),identity);
 assert.deepEqual(calls,[['office',office.candidateApp,output,office.sourceRoot]]);
});
test('Office source/output arguments are forwarded unchanged and mismatches reject',()=>{
 const {api}=fixture();assert.throws(()=>api.validateFullIntegrationCandidate(office.candidateApp,output,'/other/source'));
 assert.throws(()=>api.validateFullIntegrationCandidate(office.candidateApp,'/other/output',office.sourceRoot));
});
test('full helper historical constants remain unchanged',()=>{
 const {api}=fixture();const workspace=require('node:path').join(require('node:os').tmpdir(), 'openbot-public-acceptance', "");
 assert.equal(api.sourceRoot,workspace+'/work/native-full-integration');
 assert.equal(api.candidateApp,workspace+'/research/full-integration-20261023/candidate/OpenBot.app');
 assert.equal(api.evidenceRoot,'/Volumes/酷狼/Benchmark/OpenBot/runs/full-integration-20261023');
});
test('Office aliases, canonical and unknown candidate paths remain false without reads or delegation',()=>{
 const {api,calls}=fixture();for(const candidate of [undefined,'',path.join(os.homedir(), 'Applications', 'OpenBot.app'),'/Applications/OpenBot.app',office.candidateApp+'/',office.candidateApp+'/../OpenBot.app'])assert.equal(api.validateFullIntegrationCandidate(candidate,output,office.sourceRoot),false);
 assert.deepEqual(calls,[]);
});
test('legacy exact candidate still applies its fixed source rule before any Office path',()=>{
 const {api,calls}=fixture();assert.throws(()=>api.validateFullIntegrationCandidate(api.candidateApp,output,office.sourceRoot),/fixed source checkout/);
 assert.deepEqual(calls,[]);
});
test('Office output requires explicit mode, exact executing root, owner and strict physical output verifier',()=>{
 const {api,calls}=fixture();api.validateFullIntegrationOutput(output);
 assert.deepEqual(calls.slice(0,2),[['window',office.sourceRoot],['company-output',output]]);
 assert(calls.some(c=>c[0]==='stat'&&c[1]===output));
});
for(const flag of [undefined,'','0','true'])test('Office output rejects missing/wrong explicit flag '+String(flag),()=>{
 const f=fixture({flag:flag===undefined?null:flag});assert.throws(()=>f.api.validateFullIntegrationOutput(output),/explicit OPENBOT_OFFICE_FORMAL_ACCEPTANCE/);assert.deepEqual(f.calls,[]);
});
test('Office output rejects a different executing checkout',()=>{
 const {api,calls}=fixture({dirname:'/other/source/test'});assert.throws(()=>api.validateFullIntegrationOutput(output),/exact executing checkout/);assert.deepEqual(calls,[]);
});
test('Office output cannot use the foreign GUI window',()=>{
 const {api,calls}=fixture({rejectWindow:true});assert.throws(()=>api.validateFullIntegrationOutput(output),/other GUI owner/);assert.deepEqual(calls,[['window',office.sourceRoot]]);
});
test('explicit Office formal output cannot run without its own reserved window',()=>{
 const {api,calls}=fixture({reserved:false});assert.throws(()=>api.validateFullIntegrationOutput(output),/reserved GUI\/install window/);assert.deepEqual(calls,[['window',office.sourceRoot]]);
});
test('Office output validates every existing physical path and uid via the real company output function',()=>{
 for(const change of [{alias:office.evidenceRoot+'/package'},{foreign:office.evidenceRoot}]){
  const {api}=fixture(change);assert.throws(()=>api.validateFullIntegrationOutput(output),/links|owner/);
 }
});
test('Office output cannot retarget the strict output verifier through changed company constants',()=>{
 for(const change of [{companyRoot:'/other/source'},{companyEvidence:'/other/evidence'}])assert.throws(()=>fixture(change).api.validateFullIntegrationOutput(output));
});
test('Office traversal and unrelated evidence paths remain rejected',()=>{
 for(const value of [office.evidenceRoot+'/../escape',office.evidenceRoot+'/package/../new','/private/tmp/out',office.evidenceRoot+'-other/out'])assert.throws(()=>fixture().api.validateFullIntegrationOutput(value));
});
test('legacy output guard still accepts only its physical evidence tree without Office mode or owner checks',()=>{
 const {api,calls}=fixture({flag:'0'});api.validateFullIntegrationOutput(api.evidenceRoot+'/package/old');
 assert(calls.some(c=>c[0]==='stat'));assert(!calls.some(c=>['window','office','company-output'].includes(c[0])));
});
test('JEV and classifier own validators forward Office candidates before their legacy temporary-App assertions',()=>{
 for(const name of ['jev-ui','classifier-ui']){
  const {api,calls}=fixture();const text=fs.readFileSync(path.join(__dirname,name+'.e2e.js'),'utf8');
  const candidateFunction=text.slice(text.indexOf('function candidate()'),text.indexOf('const candidateBuild = candidate();'));
  const result=vm.runInNewContext(candidateFunction+'\ncandidate();',{appPath:office.candidateApp,selectedApp:office.candidateApp,root:office.sourceRoot,out:output,require:name=>{assert.equal(name,'./full-integration-candidate-helper');return api;}});
  assert.equal(result.app,office.candidateApp);assert.equal(calls.filter(c=>c[0]==='office').length,1);
 }
});
test('all direct-full-helper launches and relaunches retain a fresh candidate verifier',()=>{
 const names=['agent-settings-package','app-accounts','chat-typography','org-workspaces','local-discovery','market-fleet-ui','app-observation','app-recording','game-room-recording','game-space','jev-ui','classifier-ui'];
 for(const name of names){
  const text=fs.readFileSync(path.join(__dirname,name+'.e2e.js'),'utf8');
  const launches=[...text.matchAll(/(?:_electron|electron)\.launch\(/g)];assert(launches.length,name+' launch inventory');
  for(const match of launches){
   const before=text.slice(Math.max(0,match.index-2000),match.index);
   assert(/validateFullIntegrationCandidate\(|assertOfficeRegressionLaunch\(|assert\.deepEqual\(candidate\(\), candidateBuild\)/.test(before),name+' each launch must revalidate Office admission');
  }
 }
});
test('game-room owned intermediate evidence root selects Office only for the exact Office App',()=>{
 const text=fs.readFileSync(path.join(__dirname,'game-room-recording.e2e.js'),'utf8');
 const line=text.split('\n').find(line=>line.startsWith('const root=path.resolve')&&line.includes('base='));assert(line);
 for(const candidate of [office.candidateApp,'/other/App.app',undefined]){
  const value=vm.runInNewContext(line+'\nbase;',{__dirname,path,officeHarness:office,harness:{evidenceRoot:'/legacy/evidence'},process:{env:{OPENBOT_GAME_ROOM_APP:candidate}}});
  assert.equal(value,(candidate===office.candidateApp?office.evidenceRoot:'/legacy/evidence')+'/game-room-capture');
 }
});
