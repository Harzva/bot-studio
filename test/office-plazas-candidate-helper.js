'use strict';
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const candidateApp=require('node:path').join(require('node:os').tmpdir(), 'openbot-public-acceptance', "research/office-formal-20261023/candidate/OpenBot.app");
const sourceRoot=require('node:path').join(require('node:os').tmpdir(), 'openbot-public-acceptance', "work/native-office-formal");
const evidenceRoot='/Volumes/酷狼/Benchmark/OpenBot/runs/office-formal-20261023';
const identityFile=path.dirname(candidateApp)+'/candidate-identity.json';
function physical(file,directory){const s=fs.lstatSync(file);assert(!s.isSymbolicLink()&&fs.realpathSync(file)===file,'physical path required: '+file);assert(directory?s.isDirectory():s.isFile());return s;}
function directories(file){let p='/';for(const part of file.slice(1).split('/')){p=path.join(p,part);physical(p,true);}}
function validate(candidate,output,root){
 assert.equal(candidate,candidateApp,'Only this round’s exact owned candidate is admitted');assert.equal(root,sourceRoot);
 assert.equal(output,path.resolve(output),'evidence must be absolute and normalized');assert(output.startsWith(evidenceRoot+'/'));directories(root);directories(candidate);directories(output);
 const stat=physical(identityFile,false);assert.equal(stat.mode&0o777,0o600);assert.equal(stat.uid,process.getuid());assert.equal(stat.nlink,1);assert(stat.size>0&&stat.size<16384);
 const identity=JSON.parse(fs.readFileSync(identityFile,'utf8'));
 assert.equal(identity.sourceRoot,root);assert.equal(identity.candidateApp,candidateApp);
 const source=require('../src/build-fingerprint').fingerprint(root,'desktop',{rejectSymlinks:true});
 assert.equal(identity.sourceSha256,source.sourceSha256);
 const archive=candidate+'/Contents/Resources/app.asar',executable=candidate+'/Contents/MacOS/OpenBot';physical(archive,false);physical(executable,false);fs.accessSync(executable,fs.constants.X_OK);
 const asarSha256=crypto.createHash('sha256').update(fs.readFileSync(archive)).digest('hex');assert.equal(identity.asarSha256,asarSha256);
 const asar=require('@electron/asar'),build=JSON.parse(asar.extractFile(archive,'build-info.json'));
 const pkg=require('../package.json');assert.equal(build.version,pkg.version);assert.equal(build.product,pkg.productName);assert.equal(build.platform,'darwin');assert.equal(build.arch,'arm64');
 assert.equal(build.sourceSha256,source.sourceSha256);assert.deepEqual(build.files,source.files);
 const ui=require('../scripts/check-ui-baseline').checkUiBaseline(root);assert.deepEqual(build.uiBaseline,ui);
 if(identity.uiProtectedSha256)assert.equal(identity.uiProtectedSha256,ui.protectedSha256);
 require('../scripts/release-check').verifyPackagedApp(asar,archive,build,pkg,require('../package-lock.json'));
 return {app:candidate,executable,archive,sourceSha256:source.sourceSha256,asarSha256,uiBaseline:ui,identityFile};
}
module.exports={validate,candidateApp,sourceRoot,evidenceRoot,identityFile};
