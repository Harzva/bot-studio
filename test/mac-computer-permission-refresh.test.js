'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createMacComputerDriver}=require('../src/mac-computer-driver');
test('fresh OS denial disables only its helper lifetime; close allows a user-authorized fresh permission check',async()=>{
 let granted=false,checks=0,closed=0,inputs=0;
 const driver=createMacComputerDriver({platform:'darwin',createClient:()=>({
  async request(method){if(method==='getCapabilities'){checks++;return{platform:'macos',permissions:{accessibility:granted,screenRecording:granted},sessionLocked:false};}if(method==='listApps')return[];inputs++;throw Error('unexpected input');},
  async close(){closed++;}
 })});
 const context=runId=>({botId:'owned',runId,guard:()=>{}});
 try{
  await assert.rejects(driver.invoke({operation:'list'},context('before-grant')),{code:'MAC_COMPUTER_PERMISSION'});
  assert.deepEqual(driver.status().permissions,{accessibility:false,screenRecording:false});
  // A status read is cache-only; it neither invents permission nor probes.
  granted=true;assert.equal(driver.status().permissions.accessibility,false);assert.equal(checks,1);
  await driver.closeTurn(context('before-grant'));assert.equal(closed,1);
  assert.deepEqual(driver.status().permissions,{accessibility:null,screenRecording:null});assert.equal(driver.status().checkedAt,null);
  const result=await driver.invoke({operation:'list'},context('after-grant'));assert.deepEqual(result.targets,[]);assert.equal(checks,2);assert.equal(inputs,0);
 }finally{await driver.close();}
});
test('unconfirmed native close retains the observed denial and never advertises unknown bootstrap',async()=>{
 const driver=createMacComputerDriver({platform:'darwin',createClient:()=>({async request(){return{platform:'macos',permissions:{accessibility:false,screenRecording:false},sessionLocked:false};},async close(){throw Error('physical close unknown');}})});
 const ctx={botId:'owned',runId:'blocked-close',guard:()=>{}};
 await assert.rejects(driver.invoke({operation:'list'},ctx),{code:'MAC_COMPUTER_PERMISSION'});
 await assert.rejects(driver.closeTurn(ctx),/physical close unknown/);assert.equal(driver.status().permissions.accessibility,false);
});
