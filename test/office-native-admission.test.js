'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const office = require('./office-plazas-candidate-helper');
const full = require('./full-integration-candidate-helper');
const source = fs.readFileSync(path.join(__dirname, 'native-ui.e2e.js'), 'utf8');
// Evaluate only admission, ending before home creation, fixtures or the async UI.
const admission = source.slice(0, source.indexOf('const {owned,profile:data'));
assert(admission.length > 0 && !admission.includes('_electron.launch('));
function run(candidate, { rejectWindow = false, rejectCandidate = false, output = office.evidenceRoot + '/admission-test', extraEnv = {}, callerDir = __dirname, taskMode = false } = {}) {
  const calls = [], control = { rejectWindow };
  const mocks = {
    './full-integration-candidate-helper': { candidateApp: full.candidateApp,
      validateFullIntegrationOutput: value => calls.push(['full-output', value]),
      validateFullIntegrationCandidate: (...args) => { calls.push(['full', ...args]); return true; } },
    './office-plazas-candidate-helper': { candidateApp: office.candidateApp, sourceRoot: office.sourceRoot,
      validate: (...args) => {
        calls.push(['office', ...args]);
        assert.equal(args[0], office.candidateApp, 'exact office input');
        assert.equal(args[2], office.sourceRoot);
        assert(args[1].startsWith(office.evidenceRoot + '/'), 'office evidence root');
        if (rejectCandidate) throw Error('candidate rejected');
        return { app: args[0], sourceSha256: 'fixed-source', asarSha256: 'fixed-asar' };
      } },
    './office-install-window': { assertOfficeInstallWindow: root => {
      calls.push(['window', root]); if (control.rejectWindow) throw Error('other GUI owner');
    } },
    './company-candidate-helper': { validateFullIntegrationOutput: value => { calls.push(['office-output', value]); assert(value.startsWith(office.evidenceRoot + '/'), 'office evidence root'); } },
    './superterminal-mainline-acceptance': { enabled: () => taskMode,
      createEvidenceOutput: () => { calls.push(['task-output']); return '/synthetic/superterminal-evidence'; },
      verifyTaskGuiReservation: () => { calls.push(['task-window']); return { owner: 'SUPERTERMINAL' }; },
      validateTaskCandidate: (...args) => { calls.push(['task-candidate', ...args]); return { app: args[0], version: 'task-version' }; } },
    './superterminal-gui-window': { verifyGuiWindow: () => { calls.push(['legacy-window']); return { reserved: false }; } },
    './consolidation-candidate-helper': { validateConsolidatedCandidate: (...args) => {
      calls.push(['consolidated', ...args]); return { app: args[0], version: 'old-version' };
    } },
    '../src/build-fingerprint': { fingerprint: () => ({ sourceSha256: 'fixed-source' }) },
    '../package.json': { version: '0.14.2' },
    'node:fs': { mkdirSync: (...args) => calls.push(['mkdir', ...args]) },
    'playwright-core': { _electron: { launch: () => { throw Error('No test may launch Electron'); } } },
    './org-chart-fixtures': {}, './ui-helpers': {}, './unified-ui-archive-helper': {}
  };
  const context = { __dirname: callerDir, process: { argv: ['node', 'native-ui.e2e.js', candidate], env: { OPENBOT_NATIVE_EVIDENCE: output, ...extraEnv } },
    require: name => Object.hasOwn(mocks, name) ? mocks[name] : require(name) };
  try {
    const launchBody=source.slice(source.indexOf('async function launch(){')+'async function launch(){'.length,source.indexOf('  app=await _electron.launch'));
    const result = vm.runInNewContext(admission + '\nconst guiReservations=[];const sourceSealed=()=>{};function assertNextLaunch(){'+launchBody+'}\n({candidateIdentity,validateNativeCandidate,assertNextLaunch});', context);
    return { calls, result, control };
  } catch (error) { error.calls = calls; throw error; }
}
test('exact office candidate uses reserved-window guard and office verifier, with stable version shape', () => {
  const { calls, result } = run(office.candidateApp);
  assert.equal(calls[0][0], 'window');
  assert.equal(calls.filter(c => c[0] === 'office').length, 1);
  assert(!calls.some(c => ['full', 'full-output', 'consolidated'].includes(c[0])));
  assert.equal(result.candidateIdentity.version, '0.14.2');
  assert.deepEqual(result.validateNativeCandidate(), result.candidateIdentity);
});
test('other GUI owner rejects before evidence mutation or candidate verification', () => {
  assert.throws(() => run(office.candidateApp, { rejectWindow: true }), error =>
    error.message === 'other GUI owner' && error.calls.length === 1 && error.calls[0][0] === 'window');
});
test('failed office byte verification cannot fall through to legacy admission', () => {
  assert.throws(() => run(office.candidateApp, { rejectCandidate: true }), error =>
    error.message === 'candidate rejected' && !error.calls.some(c => c[0] === 'consolidated'));
});
test('office evidence outside this round stays rejected', () => {
  assert.throws(() => run(office.candidateApp, { output: '/private/tmp/elsewhere' }), /office evidence root/);
});
test('normalizing an alias does not bypass the office exact raw-path check', () => {
  assert.throws(() => run(path.dirname(office.candidateApp) + '/other/../OpenBot.app'), /exact office input/);
});
test('legacy full-integration candidate keeps both existing verifiers and output guard', () => {
  const { calls, result } = run(full.candidateApp);
  assert.deepEqual(calls.filter(c => ['full-output', 'full', 'consolidated'].includes(c[0])).map(c => c[0]), ['full-output', 'full', 'consolidated']);
  assert(!calls.some(c => c[0] === 'window' || c[0] === 'office'));
  assert.equal(result.candidateIdentity.version, 'old-version');
});
test('unknown package path stays rejected before any byte verifier', () => {
  assert.throws(() => run(path.join(os.homedir(), 'Applications', 'OpenBot.app')), error =>
    /Only exact/.test(error.message) && !error.calls.some(c => ['office', 'consolidated'].includes(c[0])));
});

test('explicit Office source mode uses only exact source/evidence and Office nonce guard before every launch', () => {
  const { calls, result, control } = run(undefined, { extraEnv: { OPENBOT_OFFICE_FORMAL_ACCEPTANCE: '1' } });
  assert.equal(result.candidateIdentity, null);
  assert(!calls.some(c => ['full-output','task-window','legacy-window'].includes(c[0])));
  const before=calls.filter(c=>c[0]==='window').length;
  result.assertNextLaunch();result.assertNextLaunch();
  assert.equal(calls.filter(c=>c[0]==='window').length,before+2);
  control.rejectWindow=true;assert.throws(()=>result.assertNextLaunch(),/other GUI owner/);
});
test('Office source mode rejects another checkout before evidence writes', () => {
  assert.throws(()=>run(undefined,{callerDir:'/other/checkout/test',extraEnv:{OPENBOT_OFFICE_FORMAL_ACCEPTANCE:'1'}}),error=>/exact checkout/.test(error.message)&&error.calls.length===0);
});
test('Office source mode rejects outside evidence before mkdir', () => {
  assert.throws(()=>run(undefined,{output:'/private/tmp/elsewhere',extraEnv:{OPENBOT_OFFICE_FORMAL_ACCEPTANCE:'1'}}),error=>/office evidence root/.test(error.message)&&!error.calls.some(c=>c[0]==='mkdir'));
});
test('Office mode cannot widen package paths or use the SuperTerminal admission/nonce', () => {
  assert.throws(()=>run(full.candidateApp,{extraEnv:{OPENBOT_OFFICE_FORMAL_ACCEPTANCE:'1'}}),/only source or the exact Office candidate/);
  assert.throws(()=>run(office.candidateApp,{taskMode:true}),error=>/cannot share/.test(error.message)&&error.calls.length===0);
});
test('SuperTerminal task package preserves its exact candidate and GUI checks before each launch', () => {
  const app='/private/tmp/openbot-superterminal-build-synthetic/output/OpenBot.app';
  const {calls,result}=run(app,{taskMode:true,extraEnv:{OPENBOT_SUPERTERMINAL_RELEASE_CANDIDATE_APP:app}});
  assert.equal(result.candidateIdentity.version,'task-version');
  result.assertNextLaunch();assert(calls.some(c=>c[0]==='task-window'));
  assert.equal(calls.filter(c=>c[0]==='task-candidate').length,2);
  assert(!calls.some(c=>['window','office','legacy-window'].includes(c[0])));
  assert.throws(()=>run('/different/OpenBot.app',{taskMode:true,extraEnv:{OPENBOT_SUPERTERMINAL_RELEASE_CANDIDATE_APP:app}}),/exact task-owned candidate/);
});
test('legacy source keeps its generic GUI reservation check before launch', () => {
  const {calls,result}=run(undefined);result.assertNextLaunch();assert(calls.some(c=>c[0]==='legacy-window'));
});

// The company suite has an independent admission header and restart launch.
// Execute only those guards using doubles; no identity service, profile or UI.
const companySource=fs.readFileSync(path.join(__dirname,'company-collection-native.e2e.mjs'),'utf8');
const companyAdmission=companySource.slice(companySource.indexOf("const helper=require('./company-candidate-helper');"),companySource.indexOf('const isolated='));
function runCompany({candidate,output=office.evidenceRoot+'/company-admission',extraEnv={},taskMode=false,callerRoot=office.sourceRoot,rejectWindow=false}={}){
  const calls=[],control={rejectWindow},frozen={sourceSha256:'frozen'};
  const mocks={
    './company-candidate-helper':{candidateApp:office.candidateApp,sourceRoot:office.sourceRoot,
      validateFullIntegrationOutput:value=>{calls.push(['office-output',value]);assert(value.startsWith(office.evidenceRoot+'/'),'office evidence root');},
      validateCompanyCandidate:(app,out,root)=>{calls.push(['office-candidate',app,out,root]);assert.equal(app,office.candidateApp,'exact office candidate');assert.equal(root,office.sourceRoot);return {app,version:'office'};}},
    './office-install-window':{assertOfficeInstallWindow:root=>{calls.push(['office-window',root]);if(control.rejectWindow)throw Error('other GUI owner');return {owner:'OFFICE'};}},
    './superterminal-mainline-acceptance':{enabled:()=>taskMode,
      createEvidenceOutput:()=>{calls.push(['task-output']);return '/synthetic/superterminal-evidence';},
      verifyTaskGuiReservation:()=>{calls.push(['task-window']);return {owner:'SUPERTERMINAL'};},
      validateTaskCandidate:(...args)=>{calls.push(['task-candidate',...args]);return {app:args[0],version:'task'};}}
  };
  const env={OPENBOT_COMPANY_APP:candidate,OPENBOT_COMPANY_EVIDENCE:output,...extraEnv};
  const ctx={root:callerRoot,path,assert,process:{env},fs:{mkdirSync:(...args)=>calls.push(['mkdir',...args]),existsSync:()=>false},require:name=>{assert(Object.hasOwn(mocks,name),'Unexpected admission dependency');return mocks[name];},fingerprint:()=>frozen,frozen};
  try{
    const body=companySource.slice(companySource.indexOf('async function launch(){')+'async function launch(){'.length,companySource.indexOf('app=await _electron.launch'));
    const result=vm.runInNewContext(companyAdmission+'\nconst guiReservations=[];function assertNextLaunch(){'+body+'}\n({candidate,assertNextLaunch});',ctx);
    return {calls,result,control};
  }catch(error){error.calls=calls;throw error;}
}
test('company Office source and packaged admission check the Office window at each restart launch',()=>{
  for(const candidate of [undefined,office.candidateApp]){
    const {calls,result,control}=runCompany({candidate,extraEnv:{OPENBOT_OFFICE_FORMAL_ACCEPTANCE:'1'}});
    result.assertNextLaunch();result.assertNextLaunch();
    assert.equal(calls.filter(c=>c[0]==='office-window').length,3);
    assert(!calls.some(c=>c[0]==='task-window'));
    control.rejectWindow=true;assert.throws(()=>result.assertNextLaunch(),/other GUI owner/);
  }
});
test('company Office source rejects foreign owner, checkout, evidence and arbitrary package before fixtures',()=>{
  assert.throws(()=>runCompany({rejectWindow:true,extraEnv:{OPENBOT_OFFICE_FORMAL_ACCEPTANCE:'1'}}),error=>/other GUI owner/.test(error.message)&&!error.calls.some(c=>c[0]==='mkdir'));
  assert.throws(()=>runCompany({callerRoot:'/other',extraEnv:{OPENBOT_OFFICE_FORMAL_ACCEPTANCE:'1'}}),/exact checkout/);
  assert.throws(()=>runCompany({output:'/private/tmp/elsewhere',extraEnv:{OPENBOT_OFFICE_FORMAL_ACCEPTANCE:'1'}}),error=>/office evidence root/.test(error.message)&&!error.calls.some(c=>c[0]==='mkdir'));
  assert.throws(()=>runCompany({candidate:'/other/OpenBot.app',extraEnv:{OPENBOT_OFFICE_FORMAL_ACCEPTANCE:'1'}}),/only source or the exact Office candidate/);
});
test('company SuperTerminal mode retains its own candidate/GUI chain and rejects combined Office mode',()=>{
  const app='/private/tmp/openbot-superterminal-build-synthetic/output/OpenBot.app';
  const {calls,result}=runCompany({candidate:app,taskMode:true,extraEnv:{OPENBOT_SUPERTERMINAL_RELEASE_CANDIDATE_APP:app}});
  result.assertNextLaunch();assert(calls.some(c=>c[0]==='task-window'));assert.equal(calls.filter(c=>c[0]==='task-candidate').length,2);
  assert(!calls.some(c=>c[0]==='office-window'));
  assert.throws(()=>runCompany({candidate:office.candidateApp,taskMode:true}),/cannot share/);
  assert.throws(()=>runCompany({candidate:'/other/OpenBot.app',taskMode:true,extraEnv:{OPENBOT_SUPERTERMINAL_RELEASE_CANDIDATE_APP:app}}),/exact task-owned candidate/);
});
