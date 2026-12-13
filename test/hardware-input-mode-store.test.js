'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { HardwareInputModeStore } = require('../src/hardware-input-mode-store');
const { readHardwareConfig } = require('../src/hardware-config');
function fixture(t) { const dir=fs.mkdtempSync(path.join(os.tmpdir(),'usb-display-mode-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return {dir,store:new HardwareInputModeStore(dir)}; }
test('missing mode is distinct from explicit off and private enum state round trips',t=>{
  const {dir,store}=fixture(t);assert.equal(store.read(),null);
  for(const mode of ['usb-display','off','ptt']){store.save(mode);assert.equal(store.read(),mode);assert.deepEqual(JSON.parse(fs.readFileSync(store.file)),{schemaVersion:1,mode});assert.equal(fs.statSync(store.file).mode&0o777,0o600);}
  assert.equal(fs.readdirSync(dir).length,1);assert.throws(()=>store.save('legacy'));assert.throws(()=>store.save({mode:'off',text:'secret'}));
});
test('corrupt, oversized, public or linked mode files never authorize legacy fallback',t=>{
  const {dir,store}=fixture(t);
  for(const text of ['{bad','{}','{"schemaVersion":1,"mode":"usb-display","text":"no"}','{"schemaVersion":1,"mode":"unknown"}','x'.repeat(1025)]){
    fs.writeFileSync(store.file,text,{mode:0o600});assert.throws(()=>store.read(),/HARDWARE_MODE_/);
  }
  fs.chmodSync(store.file,0o644);assert.throws(()=>store.read(),/PRIVATE/);assert.throws(()=>store.save('off'),/PRIVATE/);fs.unlinkSync(store.file);
  const target=path.join(dir,'target');fs.writeFileSync(target,'untouched',{mode:0o600});fs.symlinkSync(target,store.file);assert.throws(()=>store.read(),/PRIVATE/);assert.throws(()=>store.save('off'),/PRIVATE/);assert.equal(fs.readFileSync(target,'utf8'),'untouched');
});
test('display consent reads disabled pairing only through explicit trusted option without changing bytes',t=>{
  const {dir}=fixture(t),file=path.join(dir,'hardware-pairing.json');
  const pairing={schemaVersion:1,enabled:false,host:'127.0.0.1',port:18789,devices:[{id:'usb-'+'a'.repeat(24),deviceMac:'aa:bb:cc:dd:ee:ff',token:'t'.repeat(40)}]};
  fs.writeFileSync(file,JSON.stringify(pairing),{mode:0o600});const before=fs.readFileSync(file);
  assert.equal(readHardwareConfig(dir),null);assert.equal(readHardwareConfig(dir,{displayConsent:'true'}),null);
  assert.equal(readHardwareConfig(dir,{displayConsent:true}).devices.length,1);assert.deepEqual(fs.readFileSync(file),before);
  fs.chmodSync(file,0o644);assert.throws(()=>readHardwareConfig(dir,{displayConsent:true}),/HARDWARE_CONFIG_PRIVATE/);
});

test('a mode file observed by lstat then removed before open cannot fall back to legacy',t=>{
  const {store}=fixture(t);store.save('off');const original=fs.openSync;
  t.mock.method(fs,'openSync',(file,...args)=>{if(file===store.file)throw Object.assign(Error('raced removal'),{code:'ENOENT'});return original(file,...args);});
  assert.throws(()=>store.read(),/HARDWARE_MODE_INVALID/);
});
