'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const c = require('../src/desktop-plugin-contract');
const f = require('./desktop-plugin-fixture');
const release = () => ({ manifest: f.manifest(), packageName: '@openbot/example', artifact: { url: 'https://example.org/plugin.tgz', bytes: 12, sha256: 'a'.repeat(64), bundleSha256: 'b'.repeat(64) } });
test('versioned manifest accepts compatible desktop targets and has data-only contributions', () => {
  assert.equal(c.assertCompatible(f.manifest(), { api: '1.2.3', node: '22.22.3' }).id, 'example');
  for (const host of [{api:'2.0.0'}, {platform:'freebsd'}, {arch:'ia32'}, {node:'20.0.0'}]) assert.throws(()=>c.assertCompatible(f.manifest(),host),{code:'DESKTOP_PLUGIN_INCOMPATIBLE'});
  const m=f.manifest('1.0.0',{minimumOS:{darwin:'15.0.0'}});
  assert.throws(()=>c.assertCompatible(m,{platform:'darwin',osVersion:'14.7.0'}));
  assert.throws(()=>c.assertCompatible(m,{platform:'darwin'}));
  assert.equal(c.assertCompatible(m,{platform:'darwin',osVersion:'15.5.0'}).version,'1.0.0');
});
test('manifest rejects code injection surfaces, extra fields, unsafe paths, addons and undeclared capabilities', () => {
  for(const delta of [{entry:'../evil.js'},{entry:'file:///evil.js'},{html:'<script>evil</script>'},{runtime:{kind:'node-process',node:'*',nativeAddons:true}},{hostApi:'*'}])assert.throws(()=>c.validateManifest(f.manifest('1.0.0',delta)));
  const m=f.manifest();m.contributions.tools[0].capabilities=['undeclared.write'];assert.throws(()=>c.validateManifest(m));
  const duplicate=f.manifest();duplicate.contributions.panels.push({...duplicate.contributions.tools[0]});assert.throws(()=>c.validateManifest(duplicate));
});
test('manifest supports visibility allowlist and rejects invalid visibility declarations', () => {
  const validAppOnly = f.manifest();
  validAppOnly.contributions.tools[0].visibility = ['app'];
  assert.equal(c.validateManifest(validAppOnly).contributions.tools[0].visibility[0], 'app');
  const validBoth = f.manifest();
  validBoth.contributions.tools[0].visibility = ['model', 'app'];
  assert.deepEqual(c.validateManifest(validBoth).contributions.tools[0].visibility, ['model', 'app']);
  for (const bad of [[], ['unknown'], ['app', 'app'], ['model', 'app', 'extra'], 'app']) {
    const mutated = f.manifest();
    mutated.contributions.tools[0].visibility = bad;
    assert.throws(() => c.validateManifest(mutated));
  }
});
test('canonical serialization rejects getters/prototype tricks and canonicalizes field order', () => {
  let read=false;const x={get value(){read=true;return 'bad'}};assert.throws(()=>c.canonical(x));assert.equal(read,false);
  assert.throws(()=>c.canonical(JSON.parse('{"__proto__":{}}')));assert.throws(()=>c.canonical({[Symbol('bad')]:1}));assert.throws(()=>c.canonical([,1]));
  assert.equal(c.canonical({b:1,a:2}),c.canonical({a:2,b:1}));
});
test('contribution schemas validate input without executing expressions', () => {
  const schema={type:'object',properties:{name:{type:'string',maxLength:10},count:{type:'integer',minimum:0,maximum:3}},required:['name'],additionalProperties:false};
  assert.deepEqual(c.validateValue(schema,{name:'Hi',count:2}),{count:2,name:'Hi'});
  for(const value of [{},{name:'a',count:4},{name:'a',count:1.5},{name:'a',admin:true}])assert.throws(()=>c.validateValue(schema,value));
  assert.throws(()=>c.validateValue({...schema,pattern:'(a+)+$'},{name:'a'}));
});
test('publisher signature binds key, channel, capabilities, version, URL and artifact digest', () => {
  const {privateKey,keys}=f.keys(),at=Date.now(),r=release(),e=f.sign(privateKey,[r],{},at);
  assert.equal(c.verifyCatalog(e,{keys,now:at}).releases.length,1);
  for(const change of [x=>x.payload.releases[0].artifact.sha256='c'.repeat(64),x=>x.payload.releases[0].manifest.capabilities.push('admin.write'),x=>x.payload.sequence++]){
    const altered=structuredClone(e);change(altered);assert.throws(()=>c.verifyCatalog(altered,{keys,now:at}),{code:'DESKTOP_PLUGIN_SIGNATURE'});
  }
  assert.throws(()=>c.verifyCatalog(e,{keys:[{...keys[0],revoked:true}],now:at}),{code:'DESKTOP_PLUGIN_UNTRUSTED'});
  assert.throws(()=>c.verifyCatalog(f.sign(privateKey,[r],{channel:'preview'},at),{keys,now:at}),{code:'DESKTOP_PLUGIN_UNTRUSTED'});
});
test('catalog freshness, monotonic sequence and same-sequence equivocation are enforced', () => {
  const {privateKey,keys}=f.keys(),at=Date.now(),r=release(),e=f.sign(privateKey,[r],{sequence:2},at),checkpoint=c.verifyCatalog(e,{keys,now:at}).checkpoint;
  assert.deepEqual(c.verifyCatalog(e,{keys,now:at,checkpoint}).checkpoint,checkpoint);
  assert.throws(()=>c.verifyCatalog(f.sign(privateKey,[r],{sequence:1},at),{keys,now:at,checkpoint}),{code:'DESKTOP_PLUGIN_CATALOG_ROLLBACK'});
  assert.throws(()=>c.verifyCatalog(f.sign(privateKey,[r],{sequence:2,expiresAt:at+5000},at),{keys,now:at,checkpoint}),{code:'DESKTOP_PLUGIN_CATALOG_ROLLBACK'});
  assert.throws(()=>c.verifyCatalog(e,{keys,now:at+3600000}),{code:'DESKTOP_PLUGIN_CATALOG_EXPIRED'});
});
test('publisher scopes, minimum versions and revoked release digests constrain a signed catalog', () => {
  const {privateKey,keys}=f.keys(),r=release(),at=Date.now();
  assert.throws(()=>c.verifyCatalog(f.sign(privateKey,[r],{},at),{keys:[{...keys[0],pluginIds:['another']}],now:at}),{code:'DESKTOP_PLUGIN_UNTRUSTED'});
  assert.throws(()=>c.verifyCatalog(f.sign(privateKey,[r],{minimumVersions:{example:'2.0.0'}},at),{keys,now:at}),{code:'DESKTOP_PLUGIN_REVOKED'});
  assert.throws(()=>c.verifyCatalog(f.sign(privateKey,[r],{revocations:[{id:'example',version:'1.0.0',bundleSha256:r.artifact.bundleSha256}]},at),{keys,now:at}),{code:'DESKTOP_PLUGIN_REVOKED'});
});
