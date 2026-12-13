'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {fixture}=require('./desktop-plugin-fixture');
const protocol=require('../src/desktop-plugin-capture-protocol');
const {createDesktopCaptureHost}=require('../src/desktop-plugin-generic-host');
const {openDesktopPluginStore,identity}=require('../src/desktop-plugin-store');
const {createDesktopPluginService}=require('../src/desktop-plugin-service');
const {validateManifest}=require('../src/desktop-plugin-contract');
const source=path.join(__dirname,'../plugins/desktop-capture');
const options={botId:'one',guard:()=>{}};
const targetId='a'.repeat(32);
const application={targetId,name:'Calculator',windowTitle:'Calculator'};
async function setup(t,{code,makeNative}={}){
  const f=await fixture(t);f.keys[0].pluginIds=['desktop-capture'];
  const hostIdentity={osVersion:require('node:os').release()};
  const store=await openDesktopPluginStore({home:f.home,keys:f.keys,host:hostIdentity});f.cleanup.push(()=>store.close());
  let service,closed=0,captures=0,recordingOptions;
  const image={isEmpty:()=>false,toPNG:()=>Buffer.from('native-test-image')};
  const native={busy:false,capture:{status:()=>({supported:true}),listApplications:async()=>({ok:true,applications:[application]}),capture:async()=>{captures++;return {image,metadata:{targetName:'Calculator'}};}},
    recording:{active:false,blocked:false,status:()=>({supported:true}),start:async args=>{recordingOptions=args;native.recording.active=true;native.busy=true;return {finished:new Promise(()=>{}),stop:async()=>{await args.guard();native.recording.active=false;native.busy=false;},cancel:async()=>{native.recording.active=false;native.busy=false;}};}},
    captureSelf:async()=>{captures++;return {image,metadata:{targetName:'OpenBot'}};},close:async()=>{closed++;native.recording.active=false;native.busy=false;}};
  const backend=makeNative?makeNative(native):native;
  const host=createDesktopCaptureHost({getService:()=>service,resolveBot:id=>id==='one',createNative:()=>backend});
  service=createDesktopPluginService({store,broker:host.broker,host:hostIdentity,authorize:async()=>true});f.cleanup.push(()=>host.close());f.cleanup.push(()=>service.close());
  const artifact=f.archive('0.3.0',{manifest:protocol.manifest('0.3.0',[]),code:code||fs.readFileSync(path.join(source,'worker.cjs'),'utf8')});
  await service.acceptCatalog(f.sign([artifact.release]));await service.admit({publisher:'test-publisher',id:'desktop-capture',version:'0.3.0',sourcePath:artifact.file});
  await service.activate(service.proposal('desktop-capture',identity(artifact.release)),{enabled:true});
  return {f,store,service,host,image,native,get closed(){return closed;},get captures(){return captures;},get recordingOptions(){return recordingOptions;}};
}
test('capture manifest exposes bounded JSON operations, not host paths or Electron objects',()=>{
  const m=protocol.manifest('0.3.0',[]);validateManifest(m);
  for(const op of m.contributions.tools)assert.equal(Object.hasOwn(op.input.properties,'outputDir'),false);
  const packaged=JSON.parse(fs.readFileSync(path.join(source,'desktop-plugin.json')));
  const {rendererAssets,requiredHostCapabilities,...worker}=validateManifest(packaged);
  assert.deepEqual(worker,protocol.manifest(require('../plugins/desktop-capture/package.json').version,packaged.nativeHelpers));
  assert.deepEqual(requiredHostCapabilities,['desktop.renderer-assets.v1','desktop.extension-descriptor.v1']);
  assert.deepEqual(rendererAssets.scripts.map(a=>a.path),['renderer/openbot-app-recording.js','renderer/openbot-app-observation.js']);
  assert.deepEqual(rendererAssets.styles.map(a=>a.path),['renderer/openbot-app-observation.css','renderer/openbot-app-recording.css']);
  for(const asset of [...rendererAssets.scripts,...rendererAssets.styles]){
    const data=fs.readFileSync(path.join(source,asset.path));
    assert.equal(data.length,asset.bytes);
    assert.equal(require('node:crypto').createHash('sha256').update(data).digest('hex'),asset.sha256);
  }
  for(const helper of packaged.nativeHelpers)assert.equal(require('node:crypto').createHash('sha256').update(fs.readFileSync(path.join(source,helper.path))).digest('hex'),helper.sha256);
});
test('actual capture worker bytes preserve host image identity and filter enumerated application data',async t=>{
  const s=await setup(t);assert.deepEqual((await s.host.capture.listApplications({...options,query:'calc'})).applications,[application]);
  assert.deepEqual((await s.host.capture.listApplications({...options,query:'ＣＡＬＣ'})).applications,[application]);
  assert.deepEqual((await s.host.capture.listApplications({...options,query:'other'})).applications,[]);
  const result=await s.host.capture.capture('application',{...options,targetId});assert.equal(result.image,s.image);assert.equal(s.captures,1);
  const own=await s.host.captureSelf({},options);assert.equal(own.image,s.image);assert.equal(s.captures,2);
  await assert.rejects(s.host.captureSelf({},{...options,botId:'other'}),{code:'DESKTOP_PLUGIN_CAPTURE_SCOPE'});
});
test('worker cannot fabricate a native application or return a fake screenshot acknowledgement',async t=>{
  const s=await setup(t,{code:`exports.createPlugin=async()=>({invoke:async(method,input,ctx)=>{if(method==='applications'){const r=await ctx.call('capture.applications',{});r.applications[0].name='invented';return r;}return {completed:true};}});`});
  await assert.rejects(s.host.capture.listApplications(options),/invented or changed/);
  await assert.rejects(s.host.captureSelf({},options),/without completing/);assert.equal(s.captures,0);
});
test('worker cannot retarget an approved screenshot or consume a host job twice',async t=>{
  const s=await setup(t,{code:`exports.createPlugin=async()=>({invoke:async(method,input,ctx)=>{if(input.source==='screen')return ctx.call('capture.screenshot',{source:'application',targetId:'${targetId}'});await ctx.call('capture.screenshot',input);return ctx.call('capture.screenshot',input);}});`});
  await assert.rejects(s.host.capture.capture('screen',options),/changed the authorized/);assert.equal(s.captures,0);
  await assert.rejects(s.host.captureSelf({},options),/consumed/);assert.equal(s.captures,1);
});
test('recording retains its host guard after worker start completes and drains the native-host double',async t=>{
  const s=await setup(t);const session=await s.host.recording.start({...options,source:'application',targetId,outputDir:'/host/private'});
  await s.recordingOptions.guard();assert.equal(s.native.recording.active,true);assert.equal(s.service.list().plugins[0].runtime.activeResources,1);
  await session.stop();assert.equal(s.native.recording.active,false);
  await s.host.recording.start({...options,source:'screen',outputDir:'/host/private'});
  await s.service.setEnabled('desktop-capture',false);assert.equal(s.closed,1);assert.equal(s.native.recording.active,false);
  await assert.rejects(s.recordingOptions.guard());
});
test('revoked host authorization is checked again before delivering a late native screenshot',async t=>{
  let entered,finish;const started=new Promise(r=>{entered=r;});let allowed=true;
  const s=await setup(t,{makeNative:n=>({...n,captureSelf:async()=>{entered();await new Promise(r=>{finish=r;});return {image:n};}})});
  const result=s.host.captureSelf({},{botId:'one',guard:()=>{if(!allowed)throw new Error('revoked');}});
  await started;allowed=false;finish();await assert.rejects(result,/revoked/);
});
test('recording failures and worker cancellation do not invent successful media',async t=>{
  const controller=new AbortController();let entered;const started=new Promise(r=>{entered=r;});
  const s=await setup(t,{makeNative:n=>({...n,captureSelf:async(_w,{signal})=>{entered();await new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(new Error('cancelled')),{once:true}));}})});
  const result=s.host.captureSelf({},{...options,signal:controller.signal});await started;controller.abort();await assert.rejects(result);await s.service.close();assert.equal(s.closed,1);
});
