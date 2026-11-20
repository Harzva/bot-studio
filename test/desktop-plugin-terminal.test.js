'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {fixture}=require('./desktop-plugin-fixture');
const protocol=require('../src/desktop-plugin-terminal-protocol');
const {createDesktopTerminalBroker}=require('../src/desktop-plugin-terminal-broker');
const {openDesktopPluginStore,identity}=require('../src/desktop-plugin-store');
const {createDesktopPluginService}=require('../src/desktop-plugin-service');
const {validateValue,validateManifest}=require('../src/desktop-plugin-contract');
const {createHash}=require('node:crypto');
const source=path.join(__dirname,'../plugins/superterminal');
test('production terminal manifest and worker protocol match the host v1 contract',()=>{
  const m=JSON.parse(fs.readFileSync(path.join(source,'desktop-plugin.json')));
  const {rendererAssets,requiredHostCapabilities,...worker}=validateManifest(m);
  assert.deepEqual(worker,protocol.manifest(require('../plugins/superterminal/package.json').version));
  assert.deepEqual(requiredHostCapabilities,['desktop.renderer-assets.v1']);
  assert.deepEqual(rendererAssets.scripts.map(a=>a.path),['renderer/xterm.js','renderer/addon-fit.js','renderer/openbot-superterminal.js']);
  assert.deepEqual(rendererAssets.styles.map(a=>a.path),['renderer/xterm.css','renderer/openbot-superterminal.css']);
  for(const asset of [...rendererAssets.scripts,...rendererAssets.styles]){
    const data=fs.readFileSync(path.join(source,asset.path));
    assert.equal(data.length,asset.bytes);
    assert.equal(createHash('sha256').update(data).digest('hex'),asset.sha256);
  }
  assert.deepEqual(Object.keys(require('../plugins/superterminal/protocol.json')),Object.keys(protocol.inputs));
  validateValue(protocol.outputs.claim,{lease:'one',nextSequence:1});assert.throws(()=>validateValue(protocol.outputs.claim,{lease:null,nextSequence:1}));
  validateValue(protocol.outputs.open,{id:'one',launcher:'shell',pid:null,state:'starting',rows:24,cols:100,writer:null,exitCode:null});
});
test('production terminal worker bytes run from an admitted fixture against a native-host double',async t=>{
  const f=await fixture(t);f.keys[0].pluginIds=['superterminal'];
  const store=await openDesktopPluginStore({home:f.home,keys:f.keys});f.cleanup.push(()=>store.close());
  let installed=false,enabled=false,closed=0,cwd='/owned/bot',lastInput;
  const record={id:'cmd1',command:'printf hello',commandTruncated:false,output:'hello',outputTruncated:false,startedAt:1,finishedAt:2,durationMs:1,exitCode:0,status:'succeeded'};
  const native={status:async()=>({installed,enabled}),install:async()=>{installed=true;},enable:async()=>{enabled=true;},disable:async()=>{enabled=false;closed++;},isBusy:()=>false,
    async invoke(scope,op,input,options){options.guard();lastInput=input;assert.equal(scope.botId,'one');assert.equal(op,'commands');return {terminalId:'term1',status:'ready',records:[record,{...record,id:'cmd2',command:'printf bye',output:'bye'}],truncated:false,total:2};}};
  const broker=createDesktopTerminalBroker({native,resolveScope:botId=>({botId,cwd})});
  const service=createDesktopPluginService({store,broker,authorize:async()=>true});f.cleanup.push(()=>service.close());
  const artifact=f.archive('0.2.0',{manifest:protocol.manifest('0.2.0'),code:fs.readFileSync(path.join(source,'worker.cjs'),'utf8'),files:{'protocol.json':fs.readFileSync(path.join(source,'protocol.json'))}});
  await service.acceptCatalog(f.sign([artifact.release]));await service.admit({publisher:'test-publisher',id:'superterminal',version:'0.2.0',sourcePath:artifact.file});
  await service.activate(service.proposal('superterminal',identity(artifact.release)),{enabled:true});
  const context={scope:{botId:'one',cwd},capabilities:['terminal.read']};
  const result=await service.invoke('superterminal','terminal.commands',{terminalId:'term1',query:'hello',status:'succeeded'},context);
  assert.deepEqual(result.records.map(r=>r.id),['cmd1']);assert.deepEqual(lastInput,{terminalId:'term1'});assert.equal(result.total,2);assert.equal(service.list().plugins[0].runtime.activeResources,0);
  const width=await service.invoke('superterminal','terminal.commands',{terminalId:'term1',query:'ＨＥＬＬＯ'},context);assert.deepEqual(width.records.map(r=>r.id),['cmd1']);
  cwd='/different/bot';await assert.rejects(service.invoke('superterminal','terminal.commands',{terminalId:'term1'},context),{code:'DESKTOP_PLUGIN_TERMINAL_SCOPE'});
  await service.close();assert.equal(closed,1);
});
