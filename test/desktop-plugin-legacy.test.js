'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {fixture}=require('./desktop-plugin-fixture');const {legacyDesktopPlugins}=require('../src/desktop-plugin-legacy');
test('legacy discovery preserves original settings and never treats them as signed admission',async t=>{
  const f=await fixture(t),id='11111111-1111-4111-8111-111111111111';
  const values={
    'desktop-capture-plugin/state.json':{schema:1,bundleId:id,enabled:true},
    ['desktop-capture-plugin/bundles/'+id+'/receipt.json']:{packageName:'@openbot/dsh-desktop-capture',version:'0.2.2'},
    'superterminal/plugins/dsh-superterminal/settings.json':{installed:true,enabled:true,revision:9,settings:{rows:37},botSettings:{one:{rows:42}}}
  };
  const original=[];for(const [name,value]of Object.entries(values)){const file=path.join(f.root,name);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,JSON.stringify(value));original.push([file,fs.readFileSync(file)]);}
  assert.deepEqual(legacyDesktopPlugins(f.root),{'desktop-capture':{version:'0.2.2',enabledIntent:true},superterminal:{version:null,enabledIntent:true}});
  for(const [file,bytes]of original)assert.deepEqual(fs.readFileSync(file),bytes);
  assert.equal(fs.existsSync(path.join(f.root,'desktop-plugins-v1')),false);
  fs.unlinkSync(original[0][0]);fs.symlinkSync(original[2][0],original[0][0]);assert.equal(legacyDesktopPlugins(f.root)['desktop-capture'],undefined);
});
