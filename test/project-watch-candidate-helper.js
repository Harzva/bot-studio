'use strict';
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const {fingerprint}=require('../src/build-fingerprint');
const {checkUiBaseline}=require('../scripts/check-ui-baseline');
const sha=file=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
function validateProjectWatchCandidate(candidate, output, root=path.resolve(__dirname,'..')) {
 const full = require('./full-integration-candidate-helper').validateFullIntegrationCandidate(candidate, output, root);
 if (full) return full;
 const evidence=path.resolve(root,'../../research/supervisor-project-watch-20261022');
 const generations=['native-build','native-build-v2','native-build-v3','native-build-v4','native-build-v5'];
 const generation=generations.find(name=>candidate&&path.resolve(candidate)===path.join(evidence,name,'output/OpenBot-darwin-arm64/OpenBot.app'));
 if(!generation)return false;
 const expected=path.join(evidence,generation,'output/OpenBot-darwin-arm64/OpenBot.app');
 const regular=(file,dir=false)=>{const s=fs.lstatSync(file);assert.equal(s.isSymbolicLink(),false);assert.equal(fs.realpathSync(file),file);assert.equal(s.uid,process.getuid());assert(dir?s.isDirectory():s.isFile());return s;};
 let cursor=path.resolve(root,'../..');regular(cursor,true);
 for(const item of path.relative(cursor,expected).split(path.sep)){cursor=path.join(cursor,item);regular(cursor,true);}
 output=path.resolve(output);assert(output.startsWith(evidence+path.sep),'Project watch output stays in owned evidence');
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
module.exports={validateProjectWatchCandidate};
