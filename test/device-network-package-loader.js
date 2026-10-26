'use strict';
const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const {createRequire}=require('node:module');
const root=path.resolve(__dirname,'..');
let admitted;
function runtimeRoot(){
  const app=process.env.OPENBOT_DEVICE_NETWORK_PACKAGE;
  if(!app)return root;
  if(admitted)return admitted;
  assert(process.versions.electron&&process.env.ELECTRON_RUN_AS_NODE==='1','Package checks run only in Electron Node mode, without GUI');
  const match=/^(\/Volumes\/T7\/OpenBot\/build-runs\/build\.[a-z0-9_]+)\/output\/OpenBot-darwin-arm64\/OpenBot\.app$/.exec(app);
  assert(match,'Only the managed candidate path is allowed');assert.equal(fs.realpathSync(app),app);
  const lifecycle=JSON.parse(fs.readFileSync(path.join(match[1],'lifecycle.json')));
  assert.equal(lifecycle.state,'completed');assert.equal(lifecycle.command.at(-1),root);
  const archive=path.join(app,'Contents/Resources/app.asar');
  const identity=JSON.parse(fs.readFileSync(path.join(root,'../evidence/package-identity.json')));
  assert.equal(identity.app,app);assert.equal(identity.sourceRoot,root);assert.equal(identity.releaseCheckPassed,true);
  // Electron's patched fs treats the ASAR itself as a directory. Hash its raw
  // bytes with original-fs, then use patched fs for files inside the archive.
  assert.equal(crypto.createHash('sha256').update(require('original-fs').readFileSync(archive)).digest('hex'),identity.asarSha256);
  const build=JSON.parse(fs.readFileSync(path.join(archive,'build-info.json')));
  assert.equal(build.sourceSha256,require('../src/build-fingerprint').fingerprint(root).sourceSha256);
  assert.equal(build.sourceSha256,identity.sourceSha256);
  admitted=archive;return admitted;
}
function runtimeRequire(){const base=runtimeRoot(),load=createRequire(path.join(base,'package.json'));return name=>{assert(/^\.\.\/(src|node)\/[a-z0-9-]+$/.test(name));return load('./'+name.slice(3));};}
module.exports={runtimeRoot,runtimeRequire};
