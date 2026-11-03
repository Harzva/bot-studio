'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const manifest = require('../plugins/openscreen/desktop-plugin.json');
const pkg = require('../plugins/openscreen/package.json');
const { createPlugin } = require('../plugins/openscreen/worker.cjs');
const { validateManifest, validateValue } = require('../src/desktop-plugin-contract');
const { launchDesktopPlugin } = require('../src/desktop-plugin-process');

const request = { mediaHandle:'capture123', captions:true, annotation:'演示' };
const schema = manifest.contributions.tools[0].input;
const outputSchema = {type:'object',properties:{id:{type:'string',minLength:32,maxLength:32},state:{type:'string'}},required:['id','state'],additionalProperties:false};
const job={id:'a'.repeat(32),state:'running'};

test('manifest and npm package declare a bounded broker-only desktop plugin',()=>{
  assert.deepEqual(validateManifest(manifest),manifest);
  assert.equal(pkg.name,'@openbot/dsh-openscreen'); assert.equal(pkg.version,manifest.version);
  assert.equal(pkg.main,'./'+manifest.entry); assert.equal(manifest.nativeHelpers.length,0);
  assert.deepEqual(validateValue(schema,request),request);
  assert.throws(()=>validateValue(schema,{...request,sourcePath:'/etc/passwd'}));
});
test('worker forwards only the allowed request and drops unexpected host data',async()=>{
  const plugin=await createPlugin({apiVersion:'1.0.0'});let seen;
  const response=await plugin.invoke('process',request,{call:async (service,input)=>{seen={service,input};return {...job,outputPath:'/sensitive/location'};}});
  assert.deepEqual(seen,{service:'openscreen.process',input:request});
  assert.deepEqual(response,job);
  await assert.rejects(plugin.invoke('process',request,{call:async()=>({canceled:true})}),/Invalid/);
  await assert.rejects(plugin.invoke('bad',request,{call:async()=>({})}),/Unsupported/);
  await assert.rejects(plugin.invoke('process',{...request,mediaHandle:'/etc/passwd'},{call:async()=>({})}),/Invalid/);
  await assert.rejects(plugin.invoke('process',request,{call:async()=>({message:'/private/path'})}),/Invalid/);
  await plugin.close();
});
test('real worker process invokes only the approved broker with the host-bound Bot scope',async t=>{
  let seen;
  const record={release:{manifest},receipt:{bundlePath:path.resolve(__dirname,'../plugins/openscreen')}};
  const p=launchDesktopPlugin({record,epoch:1,isCurrent:()=>true,broker:{'openscreen.process':{capability:'openscreen.process',input:schema,output:outputSchema,invoke:async(input,ctx)=>{seen={input,botId:ctx.scope.botId,pluginId:ctx.pluginId};return job;}}}});
  t.after(()=>p.stop());
  await assert.rejects(p.invoke('openscreen.process',request,{scope:{botId:'bot1'},capabilities:[]}),{code:'DESKTOP_PLUGIN_DENIED'});
  const value=await p.invoke('openscreen.process',request,{scope:{botId:'bot1'},capabilities:['openscreen.process']});
  assert.deepEqual(value,job);
  assert.deepEqual(seen,{input:request,botId:'bot1',pluginId:'openscreen'});
});
