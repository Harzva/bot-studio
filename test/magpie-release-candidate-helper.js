'use strict';
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const C='/private/tmp/openbot-magpie-upgrade-20261023/candidate/OpenBot.app';
const E='/Volumes/酷狼/Benchmark/OpenBot/magpie-upgrade-20261023';
function validate(candidate,output,root){
 if(!candidate||path.resolve(candidate)!==C)return false;
 assert.equal(root,require('node:path').join(require('node:os').tmpdir(), 'openbot-public-acceptance', "work/native-magpie-release"));
 assert(path.resolve(output).startsWith(E+'/'));
 for(let p=path.resolve(output);p!=='/';p=path.dirname(p)){if(fs.existsSync(p)){const s=fs.lstatSync(p);assert(s.isDirectory()&&!s.isSymbolicLink());}}
 assert.equal(fs.realpathSync(E),E);
 for(let p=C;p!=='/';p=path.dirname(p)){assert(!fs.lstatSync(p).isSymbolicLink());}
 const file=path.dirname(path.dirname(C))+'/candidate-identity.json',stat=fs.lstatSync(file);
 assert(stat.isFile()&&!stat.isSymbolicLink()&&stat.uid===process.getuid()&&(stat.mode&0o777)===0o600&&stat.nlink===1);
 const identity=JSON.parse(fs.readFileSync(file)),source=require('../src/build-fingerprint').fingerprint(root);
 assert.equal(identity.sourceRoot,root);assert.equal(identity.candidateApp,C);assert.equal(identity.sourceSha256,source.sourceSha256);
 const archive=C+'/Contents/Resources/app.asar';assert.equal(crypto.createHash('sha256').update(fs.readFileSync(archive)).digest('hex'),identity.asarSha256);
 const asar=require('@electron/asar'),build=JSON.parse(asar.extractFile(archive,'build-info.json'));
 assert.equal(build.sourceSha256,source.sourceSha256);assert.deepEqual(build.files,source.files);
 assert.deepEqual(build.uiBaseline,require('../scripts/check-ui-baseline').checkUiBaseline(root));
 assert.equal(build.version,require('../package.json').version);
 require('../scripts/release-check').verifyPackagedApp(asar,archive,build,require('../package.json'),require('../package-lock.json'));
 return {app:C,...identity};
}
module.exports={validate};
