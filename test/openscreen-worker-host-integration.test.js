'use strict';
const test=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const os=require('node:os');const path=require('node:path');
const {createOpenScreenHost}=require('../src/openscreen-host');
const {createOpenScreenBroker}=require('../src/desktop-plugin-openscreen-broker');
const {launchDesktopPlugin}=require('../src/desktop-plugin-process');
const manifest=require('../plugins/openscreen/desktop-plugin.json');
test('actual plugin worker reaches host only for its authorized Bot recording',async t=>{
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'openscreen-chain-'));fs.chmodSync(base,0o700);
  const recordings=path.join(base,'recordings');fs.mkdirSync(recordings,{mode:0o700});const saved=path.join(base,'saved.mp4');let reads=0;
  const recording={root:recordings,getMetadata(bot,id){if(bot!=='alice'||id!=='a1')throw new Error('unauthorized recording');return {durationSeconds:2};},readVideoForExport(bot,id){this.getMetadata(bot,id);reads++;return {bytes:Buffer.from('fixture')}}};
  const engine={status:async()=>({active:'2.1.2',previous:null}),useEngine:async fn=>fn({app:'/fixture',version:'2.1.2'})};
  const host=createOpenScreenHost({assertStorage:()=>{},validateBinding:()=>{},root:path.join(base,'host'),recording,listBots:()=>[{id:'alice',name:'Alice'}],assertOpen(){},chooseOutput:async()=>saved,
    engineFactory:()=>engine,processorFactory:({root,resolveAuthorizedMedia})=>({run:async({mediaHandle})=>{const input=await resolveAuthorizedMedia(mediaHandle);assert.equal(fs.readFileSync(input,'utf8'),'fixture');const out=path.join(root,'test-output.mp4');fs.writeFileSync(out,'fixture-output');return {outputPath:out,captions:false,captionCount:null};}})});
  const record={release:{manifest},receipt:{bundlePath:path.resolve(__dirname,'../plugins/openscreen')}};
  const worker=launchDesktopPlugin({record,epoch:1,isCurrent:()=>true,broker:createOpenScreenBroker({host:()=>host})});
  t.after(async()=>{await worker.stop();await host.close();fs.rmSync(base,{recursive:true,force:true});});
  const request={mediaHandle:'a1',captions:false,annotation:'示例'};
  await host.prepareOutput({botId:'bob'});
  const bad=await worker.invoke('openscreen.process',request,{scope:{botId:'bob'},capabilities:['openscreen.process']});
  const owner=botId=>({pluginId:'openscreen',scope:{botId}});
  async function finished(id,botId){for(let i=0;i<100;i++){const status=host.jobStatus(id,owner(botId));if(!['running','cancelling'].includes(status.state))return status;await new Promise(r=>setTimeout(r,10));}throw Error('job did not settle');}
  assert.equal((await finished(bad.id,'bob')).state,'failed');assert.equal(reads,0);
  await host.prepareOutput({botId:'alice'});
  const result=await worker.invoke('openscreen.process',request,{scope:{botId:'alice'},capabilities:['openscreen.process']});
  assert.equal((await finished(result.id,'alice')).state,'completed');assert.equal(reads,1);assert.equal(fs.readFileSync(saved,'utf8'),'fixture-output');
});
test('worker stop drains a running host job before returning',async t=>{
 const base=fs.mkdtempSync(path.join(os.tmpdir(),'screen-drain-'));fs.chmodSync(base,0o700);let started;const startedP=new Promise(r=>started=r);let release;const releaseP=new Promise(r=>release=r);let sawAbort=false;
 const recording={getMetadata:()=>({durationSeconds:1}),readVideoForExport:()=>({bytes:Buffer.from('x')})};
 const engine={status:async()=>({active:'2.1.2'}),useEngine:async f=>f({app:'/fixture',version:'2.1.2'})};
 const host=createOpenScreenHost({root:path.join(base,'host'),assertStorage:()=>{},validateBinding:()=>{},recording,listBots:()=>[],assertOpen(){},chooseOutput:async()=>path.join(base,'saved.mp4'),engineFactory:()=>engine,processorFactory:()=>({run:async({signal})=>{signal.addEventListener('abort',()=>{sawAbort=true;});started();await releaseP;signal.throwIfAborted();}})});
 const record={release:{manifest},receipt:{bundlePath:path.resolve(__dirname,'../plugins/openscreen')}};const worker=launchDesktopPlugin({record,epoch:1,isCurrent:()=>true,broker:createOpenScreenBroker({host:()=>host})});t.after(async()=>{release();await worker.stop();await host.close();fs.rmSync(base,{recursive:true,force:true});});
 await host.prepareOutput({botId:'alice'});
 await worker.invoke('openscreen.process',{mediaHandle:'a1',captions:false,annotation:''},{scope:{botId:'alice'},capabilities:['openscreen.process']});await startedP;let done=false;const stopping=worker.stop().then(()=>{done=true;});await new Promise(r=>setTimeout(r,30));assert.equal(sawAbort,true);assert.equal(done,false);release();await stopping;assert.equal(done,true);
});
test('uncertain engine exit keeps worker resource blocked and rejects stop',async t=>{
 const base=fs.mkdtempSync(path.join(os.tmpdir(),'screen-unknown-'));let worker,host;let started;const startedP=new Promise(r=>started=r);
 const recording={getMetadata:()=>({durationSeconds:1}),readVideoForExport:()=>({bytes:Buffer.from('fixture')})};
 host=createOpenScreenHost({root:path.join(base,'host'),assertStorage:()=>{},validateBinding:()=>{},recording,listBots:()=>[],assertOpen(){},chooseOutput:async()=>path.join(base,'output.mp4'),engineFactory:()=>({status:async()=>({active:'2.1.2'}),useEngine:async fn=>fn({app:'/fixture',version:'2.1.2'})}),processorFactory:()=>({run:async({signal})=>{started();await new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(Object.assign(Error('unknown'),{code:'ENGINE_STOP_UNKNOWN'})),{once:true}));}})});
 const record={release:{manifest},receipt:{bundlePath:path.resolve(__dirname,'../plugins/openscreen')}};worker=launchDesktopPlugin({record,epoch:1,isCurrent:()=>true,broker:createOpenScreenBroker({host:()=>host})});
 t.after(async()=>{await worker.stop().catch(()=>{});await host.close().catch(()=>{});fs.rmSync(base,{recursive:true,force:true});});const scope={botId:'alice'};await host.prepareOutput(scope);const job=await worker.invoke('openscreen.process',{mediaHandle:'a1',captions:false,annotation:''},{scope,capabilities:['openscreen.process']});await startedP;
 await assert.rejects(worker.stop(),/cleanup/i);const identity={pluginId:'openscreen',scope};assert.equal(host.jobStatus(job.id,identity).state,'unknown');assert.equal((await host.cancelJob(job.id,identity)).state,'unknown');await assert.rejects(host.drainJob(job.id,identity),{code:'OPENSCREEN_STOP_UNKNOWN'});assert.ok(worker.status().resources>0);assert.ok(fs.readdirSync(path.join(base,'host/jobs')).some(n=>n.startsWith('.source-')));await assert.rejects(host.close(),/cleanup/i);
});
