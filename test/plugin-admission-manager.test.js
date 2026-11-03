'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {createDesktopPluginManager}=require('../src/desktop-plugin-manager');
const {HOST_API_VERSION,assertCompatible}=require('../src/desktop-plugin-contract');
test('manager reports the same actual Host API used to admit Mac Computer, with no automatic install',async()=>{
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'mac-api-'));
 const manager=await createDesktopPluginManager({home,trust:{keys:require('../src/desktop-plugin-trust.json').keys,catalogs:[]}});
 try{
  assert.equal(manager.list().hostApi,HOST_API_VERSION);assert.equal(HOST_API_VERSION,'1.1.0');assert(manager.list().plugins.every(p=>!p.installed&&!p.enabled));
  const manifest=require(path.resolve(require.resolve('../src/desktop-plugin-store'),'../../test/desktop-plugin-fixture')).manifest('0.1.0',{id:'mac-computer',hostApi:'>=1.1.0 <2.0.0'});
  assert.doesNotThrow(()=>assertCompatible(manifest,{osVersion:os.release()}));
  assert.throws(()=>assertCompatible(manifest,{api:'1.0.0',osVersion:os.release()}));
 }finally{await manager.close();fs.rmSync(home,{recursive:true,force:true});}
});
