'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {LocalExecutionHost}=require('../src/execution-hosts');
const {BrowserScreenDriver}=require('../src/screen-driver');
const {managerFixture}=require('./screen-driver.test');
function fixture(t){const dir=fs.mkdtempSync('/tmp/ob-multi-host-');t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir;}
function desktop(available=true){return {hostId:null,available,describe(){return{id:'linux-desktop',kind:'desktop',hostId:this.hostId,available:this.available,nativeDesktop:this.available,capabilities:['capture','input']};},bindHost(id,options){this.hostId=id;this.assert=options.assertAvailable;},};}
function browser(){return new BrowserScreenDriver({manager:managerFixture().manager});}
test('registry preserves default browser and chooses desktop only by exact explicit target',t=>{
 const dir=fixture(t), web=browser(), desk=desktop(); const host=new LocalExecutionHost({dir,screenDriver:web,screenDrivers:[desk],runAgentTask:()=>{}});
 assert.strictEqual(host.screenDriver(),web);assert.strictEqual(host.screenDriver({screenDriverId:'linux-desktop'}),desk);
 const description=host.describe();assert.equal(description.screenDriver.id,'chromium-browser');assert.equal(description.screenDrivers.length,2);assert.equal(description.nativeDesktop,true);
 assert.deepEqual(description.capabilities,['agent-tools','browser-screen','desktop-screen']);assert.equal(web.describe().nativeDesktop,false);
 assert.equal(desk.hostId,web.describe().hostId);assert.throws(()=>host.requireCapability('browser-screen',{screenDriverId:'linux-desktop'}),{code:'HOST_CAPABILITY_UNAVAILABLE'});
 assert.throws(()=>host.screenDriver({screenDriverId:'missing'}),{code:'UNKNOWN_SCREEN_DRIVER'});
});
test('unaccepted or unhealthy desktop is discoverable but cannot acquire capability or run target',t=>{
 const dir=fixture(t),web=browser(),desk=desktop(false);let calls=0;
 const host=new LocalExecutionHost({dir,screenDriver:web,screenDrivers:[desk],runAgentTask:()=>calls++});
 assert.equal(host.describe().screenDrivers.length,2);assert.equal(host.describe().nativeDesktop,false);
 assert.throws(()=>host.screenDriver({screenDriverId:'linux-desktop'}),{code:'HOST_CAPABILITY_UNAVAILABLE'});
 assert.throws(()=>host.runAgentTask({screenDriverId:'linux-desktop'},'pi'),{code:'HOST_CAPABILITY_UNAVAILABLE'});
 assert.strictEqual(host.screenDriver(),web);assert.equal(calls,0);
});
test('desktop alone never becomes implicit default browser',t=>{
 const dir=fixture(t),desk=desktop();const host=new LocalExecutionHost({dir,screenDrivers:[desk]});
 assert.equal(host.describe().screenDriver,null);assert.throws(()=>host.screenDriver(),{code:'HOST_CAPABILITY_UNAVAILABLE'});
 assert.strictEqual(host.screenDriver({screenDriverId:'linux-desktop'}),desk);
});
test('known but conflicting run targets reject before execution',t=>{
 const dir=fixture(t),web=browser(),desk=desktop();let calls=0;
 const host=new LocalExecutionHost({dir,screenDriver:web,screenDrivers:[desk],runAgentTask:()=>calls++});
 assert.throws(()=>host.runAgentTask({screenDriverId:'chromium-browser'},'pi',{screenDriverId:'linux-desktop'}),{code:'BAD_EXECUTION_TARGET'});
 assert.equal(calls,0);
});
test('duplicate driver identity is rejected and live host identity guards all registered backends',t=>{
 const dir=fixture(t),web=browser(),desk=desktop();assert.throws(()=>new LocalExecutionHost({dir,screenDrivers:[desktop(),desktop()]}),{code:'BAD_EXECUTION_HOST_OPTIONS'});
 const host=new LocalExecutionHost({dir,screenDriver:web,screenDrivers:[desk]});fs.unlinkSync(host.file);
 assert.throws(()=>desk.assert(),{code:'HOST_IDENTITY_UNAVAILABLE'});assert.throws(()=>host.screenDriver({screenDriverId:'linux-desktop'}),{code:'HOST_IDENTITY_UNAVAILABLE'});
 assert.equal(host.describe().nativeDesktop,false);
});
