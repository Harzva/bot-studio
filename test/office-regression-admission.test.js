'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const office=require('./office-plazas-candidate-helper');
const helperFile=path.join(__dirname,'consolidation-candidate-helper.js');
const source=fs.readFileSync(helperFile,'utf8');
const parent=office.evidenceRoot+'/package',output=parent+'/fresh';
function fixture({presentOutput=false,rejectWindow=false,rejectBytes=false,alias='',wrongUid='',missingParent=false}={}){
 const calls=[];
 const last=presentOutput?output:missingParent?office.evidenceRoot:parent;
 const io={lstatSync(file){
  calls.push(['stat',file]);
  if(file!==last&&!last.startsWith(file==='/'?file:file+'/'))throw Object.assign(Error('absent'),{code:'ENOENT'});
  return {isDirectory:()=>true,isSymbolicLink:()=>file===alias,uid:file===wrongUid?process.getuid()+1:process.getuid()};
 },realpathSync:file=>file};
 const oldIdentity={app:'/old/full/OpenBot.app',version:'old',sourceSha256:'old-source',asarSha256:'old-asar'};
 const officeMock={...office,validate(candidate,evidence,root){
  calls.push(['office',candidate,evidence,root]);if(rejectBytes)throw Error('Office bytes rejected');
  return {app:candidate,sourceSha256:'new-source',asarSha256:'new-asar',extra:'not part of legacy shape'};
 }};
 const mocks={
  'node:fs':io,
  '../src/build-fingerprint':{fingerprint:()=>{throw Error('unexpected legacy source read');}},
  '../scripts/check-ui-baseline':{checkUiBaseline:()=>{throw Error('unexpected legacy UI read');}},
  './office-plazas-candidate-helper':officeMock,
  './office-install-window':{assertOfficeInstallWindow(root){calls.push(['window',root]);if(rejectWindow)throw Error('other GUI owner');}},
  './full-integration-candidate-helper':{validateFullIntegrationCandidate(candidate,...args){calls.push(['full',candidate,...args]);return candidate===oldIdentity.app?oldIdentity:false;}},
  '../package.json':{version:'0.14.2'}
 };
 const context={module:{exports:{}},__dirname,process,require:name=>Object.hasOwn(mocks,name)?mocks[name]:require(name)};
 vm.runInNewContext(source,context,{filename:helperFile});
 return {api:context.module.exports,calls,oldIdentity};
}
test('Office branch validates lock and exact future output ancestors, forwards only the existing Office parent',()=>{
 const {api,calls}=fixture();const result=api.validateConsolidatedCandidate(office.candidateApp,output,office.sourceRoot);
 assert.equal(calls[0][0],'window');
 assert.deepEqual(calls.find(c=>c[0]==='office'),['office',office.candidateApp,parent,office.sourceRoot]);
 assert.equal(JSON.stringify(result),JSON.stringify({app:office.candidateApp,version:'0.14.2',sourceSha256:'new-source',asarSha256:'new-asar'}));
 assert(!calls.some(c=>c[0]==='full'));
});
test('launch and relaunch reverify the physical output, lock and byte verifier every time',()=>{
 const {api,calls}=fixture({presentOutput:true});
 api.assertOfficeRegressionLaunch(office.candidateApp,output,office.sourceRoot,office.candidateApp);
 api.assertOfficeRegressionLaunch(office.candidateApp,output,office.sourceRoot,office.candidateApp);
 assert.equal(calls.filter(c=>c[0]==='window').length,2);
 assert.equal(calls.filter(c=>c[0]==='office'&&c[2]===output).length,2);
});
test('foreign GUI reservation rejects before filesystem/candidate validation',()=>{
 const {api,calls}=fixture({rejectWindow:true});
 assert.throws(()=>api.validateConsolidatedCandidate(office.candidateApp,output,office.sourceRoot),/other GUI owner/);
 assert.deepEqual(calls,[['window',office.sourceRoot]]);
});
test('Office byte rejection cannot fall through to a legacy verifier',()=>{
 const {api,calls}=fixture({rejectBytes:true});
 assert.throws(()=>api.validateConsolidatedCandidate(office.candidateApp,output,office.sourceRoot),/Office bytes rejected/);
 assert(!calls.some(c=>c[0]==='full'));
});
for(const value of [undefined,'relative','/private/tmp/elsewhere',office.evidenceRoot,office.evidenceRoot+'/../outside',parent+'/../fresh']){
 test('reject Office evidence path '+String(value),()=>{
  const {api,calls}=fixture();assert.throws(()=>api.validateConsolidatedCandidate(office.candidateApp,value,office.sourceRoot));
  assert(!calls.some(c=>c[0]==='office'));
 });
}
test('reject different Office source checkout',()=>{
 const {api}=fixture();assert.throws(()=>api.validateConsolidatedCandidate(office.candidateApp,output,'/other/source'),/exact checkout/);
});
test('do not create missing package parent to satisfy admission',()=>{
 const {api}=fixture({missingParent:true});assert.throws(()=>api.validateConsolidatedCandidate(office.candidateApp,output,office.sourceRoot),/private Office package evidence parent/);
});
test('reject symlinked existing evidence ancestor',()=>{
 const {api}=fixture({alias:parent});assert.throws(()=>api.validateConsolidatedCandidate(office.candidateApp,output,office.sourceRoot),/links or aliases/);
});
test('reject evidence ancestor owned by another uid',()=>{
 const {api}=fixture({wrongUid:parent});assert.throws(()=>api.validateConsolidatedCandidate(office.candidateApp,output,office.sourceRoot),/directory owner/);
});
for(const value of [office.candidateApp+'/../OpenBot.app','/Applications/OpenBot.app','']){
 test('Office launch rejects nonliteral requested path '+value,()=>{
  const {api,calls}=fixture();assert.throws(()=>api.assertOfficeRegressionLaunch(office.candidateApp,output,office.sourceRoot,value),/exact literal/);
  assert.equal(calls.length,0);
 });
}
test('legacy full admission retains the exact original return and has no Office lock/filesystem operations',()=>{
 const {api,calls,oldIdentity}=fixture();assert.strictEqual(api.validateConsolidatedCandidate(oldIdentity.app,'/old/evidence','/old/source'),oldIdentity);
 assert.deepEqual(calls,[['full',oldIdentity.app,'/old/evidence','/old/source']]);
 assert.equal(api.assertOfficeRegressionLaunch(oldIdentity.app,'/old/evidence','/old/source'),false);
});
test('unknown candidates remain false and do not consult Office owner or evidence',()=>{
 const {api,calls}=fixture();assert.equal(api.validateConsolidatedCandidate('/unknown/OpenBot.app','/old/evidence','/old/source'),false);
 assert.deepEqual(calls,[['full','/unknown/OpenBot.app','/old/evidence','/old/source']]);
});
test('historical consolidated generation still enters its existing physical verifier',()=>{
 const {api,calls}=fixture();
 const root='/legacy/source',legacy=path.resolve(root,'../research/consolidation-20261022/native-build-final/output/OpenBot-darwin-arm64/OpenBot.app');
 assert.throws(()=>api.validateConsolidatedCandidate(legacy,'/legacy/evidence',root),/absent/);
 assert.equal(calls[0][0],'full');assert(calls.some(c=>c[0]==='stat'));assert(!calls.some(c=>c[0]==='window'||c[0]==='office'));
});
test('all nine consumers recheck before each actual launch without changing UI assertions',()=>{
 for(const name of ['chat-handoffs','bot-creation','bot-service','feishu','magpie','team-mode','unified-workspace-ui','project-collaboration-native','file-viewer']){
  const text=fs.readFileSync(path.join(__dirname,name+'.e2e.js'),'utf8');
  const launch=text.search(/(?:_electron|electron)\.launch\(/),guard=text.lastIndexOf('.assertOfficeRegressionLaunch(',launch);
  assert(launch>0&&guard>0&&launch-guard<2000,name+' must recheck within the actual launch function');
  assert.equal((text.match(/(?:_electron|electron)\.launch\(/g)||[]).length,1,name+' launch inventory changed');
 }
});
