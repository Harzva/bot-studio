'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {fixture} = require('./desktop-plugin-fixture');
const {pack} = require('../scripts/desktop-plugin-release.cjs');
const {fingerprintBundle} = require('../src/desktop-plugin-fingerprint');
const {installLocalDshBundle} = require('../src/local-dsh-bundle');
const {assertCompatible, RENDERER_ASSET_CAPABILITY, DESCRIPTOR_CAPABILITY} = require('../src/desktop-plugin-contract');
const {verifyFiles} = require('../src/desktop-plugin-store');

test('desktop descriptors roundtrip through the real packer, immutable extractor and store verifier', async t => {
  const f = await fixture(t);
  const {release,file} = pack(path.resolve(__dirname,'../plugins/desktop-capture'),f.root,'https://example.org');
  const oldHost = {platform:'darwin',arch:'arm64',osVersion:'25.0.0',node:'24.16.0',capabilities:[RENDERER_ASSET_CAPABILITY]};
  assert.throws(()=>assertCompatible(release.manifest,oldHost),{code:'DESKTOP_PLUGIN_INCOMPATIBLE'});
  assertCompatible(release.manifest,{...oldHost,capabilities:[...oldHost.capabilities,DESCRIPTOR_CAPABILITY]});
  const storeRoot = path.join(f.root,'artifacts');
  fs.mkdirSync(storeRoot,{mode:0o700});
  const receipt = await installLocalDshBundle({storeRoot,sourcePath:file,runtimeModule:{fingerprintBundle},
    expectedPackageName:release.packageName,expectedVersion:release.manifest.version,expectedSourceSha256:release.artifact.sha256});
  assert.equal(receipt.bundleSha256,release.artifact.bundleSha256);
  assert.equal(verifyFiles(receipt.bundlePath,release).sha256,release.artifact.bundleSha256);
  assert.throws(()=>fingerprintBundle(receipt.bundlePath,{version:'0.0.1'}));
  assert.throws(()=>verifyFiles(receipt.bundlePath,{...release,artifact:{...release.artifact,bundleSha256:'0'.repeat(64)}}));
  execFileSync('tar',['-xzf',file,'-C',f.root]);
  const bundle=path.join(f.root,'package');
  const fileName=path.join(bundle,'extension-descriptor.json');
  const original=JSON.parse(fs.readFileSync(fileName));
  for(const patch of [{version:'9.9.9'},{id:'unexpected'},{packageName:'other'},{entry:'./other.js'},
    {hostApiVersion:'1.0.0'},{extensionPoints:[{kind:'tool',id:'other',capabilities:['other.undeclared']}]}]){
    fs.writeFileSync(fileName,JSON.stringify({...original,...patch}));
    assert.throws(()=>fingerprintBundle(bundle));
  }
  fs.writeFileSync(fileName,JSON.stringify(original));
  const forbidden=path.join(bundle,'renderer','Cordis.Patch.yml');
  fs.writeFileSync(forbidden,'[]');
  assert.throws(()=>fingerprintBundle(bundle),{code:'CORDIS_PATCH_FORBIDDEN'});
  fs.unlinkSync(forbidden);
  fs.symlinkSync('desktop-plugin.json',path.join(bundle,'shadow'));
  assert.throws(()=>fingerprintBundle(bundle));
});

test('legacy catalog bundles keep their original reviewed digest', async t => {
  const f=await fixture(t);
  const a=f.archive('1.0.1');
  assert.equal(fingerprintBundle(a.pkg).sha256,a.release.artifact.bundleSha256);
  fs.unlinkSync(path.join(a.pkg,'patch.yml'));
  assert.throws(()=>fingerprintBundle(a.pkg));
});
