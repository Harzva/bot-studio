'use strict';
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const {fingerprint}=require('../src/build-fingerprint');
const {checkUiBaseline}=require('../scripts/check-ui-baseline');
const sha=file=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
function validateOfficeRegressionCandidate(candidate, output, root) {
 const office=require('./office-plazas-candidate-helper');
 if(candidate!==office.candidateApp)return false;
 require('./office-install-window').assertOfficeInstallWindow(root);
 assert.equal(root,office.sourceRoot,'Office regression source must be the exact checkout');
 assert.equal(typeof output,'string','Office regression evidence output required');
 assert.equal(output,path.resolve(output),'Office regression evidence must be absolute and normalized');
 assert(output.startsWith(office.evidenceRoot+path.sep),'Office regression evidence must stay in this round');
 // Some historical suites require their final output to be absent. Verify its
 // existing ancestors without creating it; the launch recheck verifies it once
 // that suite has created it. The shared package parent must already exist.
 let cursor=path.parse(output).root,existing=cursor,missing=false;
 for(const part of output.slice(cursor.length).split(path.sep)){
  cursor=path.join(cursor,part);let stat;
  try{stat=fs.lstatSync(cursor);}catch(error){if(error.code==='ENOENT'){missing=true;continue;}throw error;}
  assert(!missing,'Office evidence appeared below an absent ancestor');
  assert(stat.isDirectory()&&!stat.isSymbolicLink()&&fs.realpathSync(cursor)===cursor,'Office evidence cannot follow links or aliases');
  if(cursor===office.evidenceRoot||cursor.startsWith(office.evidenceRoot+path.sep))assert.equal(stat.uid,process.getuid(),'Office evidence directory owner');
  existing=cursor;
 }
 assert(existing.startsWith(office.evidenceRoot+path.sep),'Create the private Office package evidence parent before admission');
 const identity=office.validate(candidate,existing,root);
 return {app:identity.app,version:require('../package.json').version,sourceSha256:identity.sourceSha256,asarSha256:identity.asarSha256};
}
function assertOfficeRegressionLaunch(candidate, output, root, requested=candidate) {
 const office=require('./office-plazas-candidate-helper');
 if(candidate!==office.candidateApp)return false;
 assert.equal(requested,office.candidateApp,'Office launch requires the exact literal candidate path');
 return validateOfficeRegressionCandidate(candidate,output,root);
}
function validateConsolidatedCandidate(candidate, output, root=path.resolve(__dirname,'..')) {
 const office=validateOfficeRegressionCandidate(candidate,output,root);
 if(office)return office;
 const full = require('./full-integration-candidate-helper').validateFullIntegrationCandidate(candidate, output, root);
 if (full) return full;
 const evidence=path.resolve(root,'../research/consolidation-20261022');
 const generations=['native-build','native-build-final','native-build-ui-polish'];
 const generation=generations.find(name=>candidate&&path.resolve(candidate)===path.join(evidence,name,'output/OpenBot-darwin-arm64/OpenBot.app'));
 if(!generation)return false;
 const expected=path.join(evidence,generation,'output/OpenBot-darwin-arm64/OpenBot.app');
 const regular=(file,dir=false)=>{const s=fs.lstatSync(file);assert.equal(s.isSymbolicLink(),false);assert.equal(fs.realpathSync(file),file);assert.equal(s.uid,process.getuid());assert(dir?s.isDirectory():s.isFile());return s;};
 let cursor=path.dirname(root);regular(cursor,true);
 for(const item of path.relative(cursor,expected).split(path.sep)){cursor=path.join(cursor,item);regular(cursor,true);}
 output=path.resolve(output);assert(output.startsWith(evidence+path.sep),'Consolidated output stays in owned evidence');
 cursor=evidence;for(const item of path.relative(evidence,output).split(path.sep)){cursor=path.join(cursor,item);if(fs.existsSync(cursor))regular(cursor,true);}
 const identityPath=path.join(evidence,generation,'candidate-identity.json'),stat=regular(identityPath);
 assert.equal(stat.nlink,1);assert.equal(stat.mode&0o777,0o600);assert(stat.size<16384);
 const identity=JSON.parse(fs.readFileSync(identityPath,'utf8')),source=fingerprint(root),pkg=require('../package.json');
 assert.equal(identity.sourceRoot,root);assert.equal(identity.candidateApp,expected);assert.equal(identity.version,pkg.version);assert.equal(identity.sourceSha256,source.sourceSha256);
 const archive=path.join(expected,'Contents/Resources/app.asar'),binary=path.join(expected,'Contents/MacOS/OpenBot');regular(archive);regular(binary);fs.accessSync(binary,fs.constants.X_OK);
 assert.match(identity.asarSha256,/^[a-f0-9]{64}$/);assert.equal(sha(archive),identity.asarSha256);
 if(process.env.OPENBOT_EXPECTED_ASAR_SHA256)assert.equal(process.env.OPENBOT_EXPECTED_ASAR_SHA256,identity.asarSha256);
 const asar=require('@electron/asar'),build=JSON.parse(asar.extractFile(archive,'build-info.json').toString());
 assert.equal(build.sourceSha256,source.sourceSha256);assert.deepEqual(build.files,source.files);assert.deepEqual(build.uiBaseline,checkUiBaseline(root));
 assert.equal(identity.uiProtectedSha256,build.uiBaseline.protectedSha256);
 // Reuse the production release verifier, including normalized package/lock,
 // all source bytes, the full physical production closure, and runtime files.
 require('../scripts/release-check').verifyPackagedApp(asar,archive,build,pkg,require('../package-lock.json'));
 return {app:expected,version:pkg.version,sourceSha256:source.sourceSha256,asarSha256:identity.asarSha256};
}
module.exports={validateConsolidatedCandidate,validateOfficeRegressionCandidate,assertOfficeRegressionLaunch};
