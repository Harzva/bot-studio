'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {projectDeviceExecution} = require('../src/device-network-projection');
const binding = 'a'.repeat(64);
const devices = [{id:'this-mac',online:true,executor:false},{id:'nas-device',online:true,executor:true}];
const connected = {id:'node-nas',hostId:'nas-host',host:{id:'nas-host'},connected:true,
  url:'https://openbot-device.invalid/d/'+binding+'/nas-device',bots:[{id:'scout',available:true,toolsEnabled:true}]};
const project = (nodes, ds=devices, b=binding) => projectDeviceExecution({devices:ds,localDeviceId:'this-mac',binding:b,snapshot:{nodes,defaultNodeId:'aliyun'}});

test('online is not readiness; only exact account transport and connected executor count',()=>{
  assert.equal(project([]).devices[1].execution.state,'unconnected');
  const result=project([connected]);
  assert.deepEqual(result.devices[1].execution,{state:'ready',readyBotCount:1,hostId:'nas-host'});
  assert.equal(result.devices[0].execution.state,'controller');
  assert.equal(result.hosts.length,0);
  assert.equal(project([connected],devices,'b'.repeat(64)).devices[1].execution.state,'unconnected');
  assert.equal(project([connected],devices,null).devices[1].execution.state,'unconnected');
});
test('offline, revoked, disabled and disconnected cannot inherit stale ready counts',()=>{
  for(const patch of [{online:false},{online:null},{revoked:true},{executor:false}]) {
    const result=project([connected],[devices[0],{...devices[1],...patch}]).devices[1].execution;
    assert.notEqual(result.state,'ready');assert.equal(result.readyBotCount,0);
  }
  assert.equal(project([{...connected,connected:false}]).devices[1].execution.state,'unconnected');
  assert.equal(project([{...connected,bots:[{id:'scout',available:true,toolsEnabled:false}]}]).devices[1].execution.state,'unavailable');
});
test('host mismatch, duplicate mappings and missing descriptors are unknown',()=>{
  for(const nodes of [[{...connected,host:{id:'wrong'}}],[connected,{...connected,id:'duplicate'}],[{...connected,bots:null}]]) {
    assert.deepEqual(project(nodes).devices[1].execution,{state:'unknown',readyBotCount:0});
  }
});
test('saved direct hosts stay separate and credentials never enter the projection',()=>{
  const raw={...connected,id:'aliyun',name:'harzva',url:'https://user:password@host.invalid:4718/?key=secret',token:'private-token'};
  const result=project([connected,raw]);
  assert.deepEqual(result.hosts,[{id:'aliyun',name:'harzva',isDefault:true,connected:true,state:'ready',readyBotCount:1,hostId:'nas-host'}]);
  assert.doesNotMatch(JSON.stringify(result),/password|private-token|key=|a{64}/);
  assert.equal(devices[1].execution,undefined);
});
test('old unavailable snapshot remains compatible without new requests',()=>{
  const result=projectDeviceExecution({devices,localDeviceId:'this-mac',binding});
  assert.equal(result.devices[1].execution.state,'unconnected');assert.deepEqual(result.hosts,[]);
});

test('desktop status integrates current session projection without probing or opening peers',async t=>{
  const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
  const {createDeviceNetworkDesktop}=require('../src/device-network-desktop');
  const {account,digest}=require('../src/device-network-protocol');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'device-projection-'));
  let principal={issuer:'https://identity.invalid',id:'owner',sessionId:'one'};
  const hub='https://hub.invalid';
  const scope=digest([account(principal),hub]),calls=[];
  let online=true;
  const adapter=createDeviceNetworkDesktop({dir,client:{
    principal:async()=>principal,status:async()=>({nodeURL:hub}),
    network:async action=>{calls.push(action);assert.ok(['register','list'].includes(action));return {devices:[{...devices[1],online}]};}
  },getExecutionStatus:()=>({nodes:[{...connected,url:'https://openbot-device.invalid/d/'+scope+'/nas-device'}]})});
  t.after(()=>{adapter.close();fs.rmSync(dir,{recursive:true,force:true});});
  assert.equal((await adapter.status()).devices[0].execution.state,'ready');
  online=false;
  assert.equal((await adapter.status()).devices[0].execution.state,'offline');
  online=true;principal={...principal,id:'different-owner',sessionId:'two'};
  assert.equal((await adapter.status()).devices[0].execution.state,'unconnected');
  assert.deepEqual(calls,['register','list','list','register','list']);
});
