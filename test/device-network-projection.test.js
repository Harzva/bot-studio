'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {projectDeviceExecution, projectDeviceDirectory} = require('../src/device-network-projection');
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

test('read-only directory filters scope and marks missing or stale observations without granting readiness',()=>{
  const now = 2_000_000;
  const result = projectDeviceDirectory({
    now,
    maxAgeMs: 1000,
    allowedDeviceIds: ['nas-device', 'old-device'],
    devices: [
      {...devices[1], observedAt: now - 100},
      {id:'old-device', online:true, executor:true, observedAt: now - 2000},
      {id:'hidden-device', online:true, executor:true, observedAt: now - 100},
      {id:'revoked-device', online:true, executor:true, revoked:true, observedAt: now - 100},
    ],
    localDeviceId:'this-mac',
    binding,
    snapshot:{
      observedAt: now - 100,
      nodes:[{...connected, observedAt: now - 100}],
    },
  });
  assert.equal(result.readOnly, true);
  assert.deepEqual(result.hosts, []);
  assert.deepEqual(result.devices.map(device => [device.id, device.directoryState]), [
    ['nas-device','fresh'], ['old-device','stale'],
  ]);
  assert.equal(result.devices[0].execution.state, 'ready');
  assert.deepEqual(result.devices[1].execution, {state:'unknown', readyBotCount:0});
});

test('directory never exposes direct host credentials or account binding details',()=>{
  const result = projectDeviceDirectory({
    devices:[{id:'nas-device', online:true, executor:true, observedAt: 1000, token:'secret'}],
    localDeviceId:'this-mac', binding, now:1000,
    snapshot:{observedAt:1000, nodes:[{...connected, observedAt:1000, token:'secret'}], hosts:[{token:'secret'}]},
  });
  assert.doesNotMatch(JSON.stringify(result), /secret|token|openbot-device\.invalid\/d\//);
  assert.equal(result.devices[0].id, 'nas-device');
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

test('networkDirectory reads the saved scope without network, hub, botbar, probe, or business writes',async t=>{
  const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
  const {createHumanTeamDesktop}=require('../src/human-team-desktop');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'device-directory-'));fs.chmodSync(dir,0o700);
  const calls=[];
  const snapshot={schema:1,observedAt:1_999_900,localDeviceId:'this-mac',scope:{accountId:'acct-a',vaultId:'vault-a',nodeURL:'https://hub-a.invalid',key:'scope-a'},devices:[
    {id:'this-mac',name:'Mac',platform:'darwin',online:true,executor:false,observedAt:1_999_800},
    {id:'remote-hidden',name:'Hidden',platform:'linux',online:true,executor:true,observedAt:1_999_800},
  ],connectedDeviceIds:[]};
  fs.writeFileSync(path.join(dir,'desktop.json'),JSON.stringify({schema:2,localNode:null,bindings:{},networkSnapshots:[snapshot]}),{mode:0o600});
  const app=await createHumanTeamDesktop({dir,client:{close(){calls.push('close');}},getBots:()=>[],model:{available:()=>false,close(){}}});
  t.after(async()=>{await app.close();fs.rmSync(dir,{recursive:true,force:true});});
  const before=fs.readFileSync(path.join(dir,'desktop.json'),'utf8');
  const result=await app.handle('networkDirectory',{accountId:'acct-a',vaultId:'vault-a',nodeURL:'https://hub-a.invalid'});
  assert.equal(result.readOnly,true);assert.equal(result.source,'local-cache');assert.deepEqual(result.devices.map(d=>d.id),['this-mac']);
  assert.equal(result.devices[0].dispatchable,false);assert.equal(result.devices[0].canDelegate,false);
  assert.equal(calls.length,0);assert.equal(fs.readFileSync(path.join(dir,'desktop.json'),'utf8'),before);
  await assert.doesNotReject(app.handle('networkDirectory',{accountId:'acct-b',vaultId:'vault-a',nodeURL:'https://hub-a.invalid'}).then(value=>{assert.equal(value.devices.length,0);assert.equal(value.available,false);}));
});

test('projectDeviceDirectory marks devices without per-device or node observedAt as unverified unknown even when snapshot observedAt is fresh',()=>{
  const result = projectDeviceDirectory({
    devices:[
      {id:'verified-dev', online:true, executor:true, observedAt:1_999_900},
      {id:'unverified-dev', online:true, executor:true},
    ],
    localDeviceId:'this-mac',
    allowedDeviceIds:['verified-dev','unverified-dev'],
    binding,
    now:2_000_000,
    snapshot:{observedAt:1_999_990, nodes:[]},
  });
  assert.deepEqual(result.devices.map(d=>[d.id, d.directoryState, d.evidenceSource, d.dispatchable, d.canDelegate]), [
    ['verified-dev','fresh','device',false,false],
    ['unverified-dev','unknown','unverified',false,false],
  ]);
  assert.equal(result.devices[1].observedAt, undefined);
  assert.deepEqual(result.devices[1].execution, {state:'unknown', readyBotCount:0});
});

test('signOut and networkRevoke clear or purge desktop directory cache and fail closed across sessions',async t=>{
  const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
  const {createHumanTeamDesktop}=require('../src/human-team-desktop');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'device-dir-invalidate-'));fs.chmodSync(dir,0o700);
  const revoked=[];
  let localId='this-mac';
  const client={
    async status(){return {configured:true,identityURL:'https://id.invalid',nodeURL:'https://hub-a.invalid',signedIn:true,user:{id:'user_1',mustChangePassword:false},vaultId:'vault_1'};},
    async principal(){return {issuer:'https://id.invalid',id:'user_1',sessionId:'s1'};},
    async network(action,input){
      if(action==='register'){localId=input.deviceId||'this-mac';return {deviceId:localId};}
      if(action==='list')return {localDeviceId:localId,devices:[
        {id:localId,name:'Mac',online:true,executor:false,observedAt:Date.now()},
        {id:'peer-1',name:'Peer One',online:true,executor:true,observedAt:Date.now()},
      ]};
      if(action==='revoke'){revoked.push(input.targetId);return {ok:true};}
      if(action==='offline')return {ok:true};
      return {ok:true};
    },
    async cancelSSO(){},
    async signOut(){return {ok:true,signedIn:false};},
    close(){},
  };
  const app=await createHumanTeamDesktop({dir,client,getBots:()=>[],model:{available:()=>false,close(){}},getExecutionStatus:()=>({nodes:[]})});
  t.after(async()=>{await app.close();fs.rmSync(dir,{recursive:true,force:true});});
  await app.handle('status',{});
  let directory=await app.handle('networkDirectory',{});
  assert.equal(directory.available,true);
  assert.equal(directory.devices.some(d=>d.id===localId),true);

  await app.handle('networkRevoke',{deviceId:'peer-1'});
  assert.deepEqual(revoked,['peer-1']);
  directory=await app.handle('networkDirectory',{});
  assert.equal(directory.devices.some(d=>d.id==='peer-1'),false);

  await app.handle('signOut',{});
  directory=await app.handle('networkDirectory',{});
  assert.equal(directory.available,false);
  assert.deepEqual(directory.devices,[]);
});
