'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const source=fs.readFileSync(path.join(require('./device-network-package-loader').runtimeRoot(),'main.js'),'utf8');
function ipc(deps){
  const start=source.indexOf("  handle('human-team:action',"),end=source.indexOf("  for (const operation of ['status', 'install', 'enable', 'disable', 'configure'])",start);
  let invoke;vm.runInNewContext(source.slice(start,end),{...deps,handle:(_name,fn)=>invoke=fn,uiText:zh=>zh});return invoke;
}
test('device connection delegates to existing cloudConnect only after trusted host inspection',async()=>{
  const descriptor={hostId:'local_fixture',bots:[{id:'worker'}]},calls=[];
  const invoke=ipc({getHumanTeamDesktop:async()=>({deviceDescriptor:async id=>{calls.push(id);return descriptor;}}),assertExecutionOpen(){},cloudConnect:async d=>{assert.equal(d,descriptor);calls.push('connected');return {ok:true,nodeId:d.hostId};}});
  assert.equal((await invoke(null,{action:'networkConnect',input:{deviceId:'device-one'}})).ok,true);
  assert.deepEqual(calls,['device-one','connected']);
});
test('closing desktop during device inspection cannot import bots or replace node configuration',async()=>{
  let open=true,connected=false;
  const invoke=ipc({getHumanTeamDesktop:async()=>({deviceDescriptor:async()=>{open=false;return {};}}),assertExecutionOpen(){if(!open)throw Error('closing');},cloudConnect:async()=>{connected=true;}});
  assert.equal((await invoke(null,{action:'networkConnect',input:{deviceId:'device-one'}})).ok,false);assert.equal(connected,false);
});
test('networkDirectory IPC action never triggers refreshBotbarCollaboration or device probing',async()=>{
  let refreshCalls=0;
  const dirCalls=[];
  const invoke=ipc({
    desktopPluginHost:{refreshBotbarCollaboration(){refreshCalls+=1;}},
    getHumanTeamDesktop:async()=>({async handle(action,input){dirCalls.push({action,input});return {available:true,readOnly:true,devices:[],hosts:[],observedAt:123};}}),
    assertExecutionOpen(){},
    cloudConnect:async()=>{throw Error('should not connect');},
  });
  const res=await invoke(null,{action:'networkDirectory',input:{accountId:'acct_01'}});
  assert.equal(res.readOnly,true);
  assert.equal(refreshCalls,0);
  assert.deepEqual(dirCalls,[{action:'networkDirectory',input:{accountId:'acct_01'}}]);
});
