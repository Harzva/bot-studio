'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const main = fs.readFileSync(require.resolve('../src/main-domains/window-lifecycle'), 'utf8');
function handlers() {
  const handleMap = new Map(), calls = []; let focused = true, open = true;
  const modes = { snapshot: () => ({ enabled: true, mode: 'usb-display' }), setDisplayEnabled: v => {calls.push(['enable',v]);return {enabled:v,bindingId:'opaque'};},
    publish: (value,opts) => {calls.push(['publish',value,opts]);return {accepted:opts.windowFocused};},clear: value=>{calls.push(['clear',value]);return {accepted:true};},
    usePttMode:()=>{calls.push(['ptt-mode']);return {ok:true};},startPtt:()=>{calls.push(['ptt-start']);return {ok:true};} };
  require('../src/main-domains/ipc-bots-tasks').registerBotsTasksIpc({
    handle:(k,fn)=>handleMap.set(k,fn),
    ctx:{hardwareInputModes:modes,win:{isFocused:()=>focused},assertExecutionOpen:()=>{if(!open)throw Error('closed');}}
  });
  return {map:handleMap,calls,setFocused:v=>{focused=v;},setOpen:v=>{open=v;}};
}
test('real narrow main IPC handlers forward only display intent and focused state; explicit PTT choice never presses',()=>{
  const f=handlers(),value={bindingId:'opaque',botId:'bot-A',text:'test'};
  assert.equal(f.map.get('hardware:voice-display-status')().bindingId,undefined);
  assert.throws(()=>f.map.get('hardware:voice-display-enabled')(null,{enabled:true}),/ARGUMENT_INVALID/);
  assert.equal(f.map.get('hardware:voice-display-enabled')(null,true).bindingId,'opaque');
  f.setFocused(false);assert.equal(f.map.get('hardware:voice-display-input')(null,value).accepted,false);assert.equal(f.calls.at(-1)[1],value);
  f.map.get('hardware:voice-display-clear')(null,{bindingId:'opaque'});f.map.get('hardware:voice-use-ptt')();assert.deepEqual(f.calls.at(-1),['ptt-mode']);
  f.map.get('hardware:ptt-start')();assert.deepEqual(f.calls.at(-1),['ptt-start']);
  f.setOpen(false);assert.throws(()=>f.map.get('hardware:voice-display-enabled')(null,true),/closed/);assert.throws(()=>f.map.get('hardware:voice-display-input')(null,value),/closed/);
});
test('real preload exposes only six bounded IPC wrappers, not gateway or binding state',()=>{
  let bridge;const calls=[],listeners=new Map();
  const ipcRenderer={invoke:(...args)=>{calls.push(args);return Promise.resolve({});},on:(name,cb)=>listeners.set(name,cb),removeListener:(name)=>listeners.delete(name)};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../preload.js'),'utf8'),{require:id=>{assert.equal(id,'electron');return {contextBridge:{exposeInMainWorld:(name,value)=>{assert.ok(['openbotSkinMaterials','openbotPluginBridge','grokbot'].includes(name));if(name==='grokbot')bridge=value;}},ipcRenderer};},process:{platform:'darwin',argv:[]},console});
  bridge.hardwareVoiceDisplayStatus();bridge.hardwareVoiceDisplaySetEnabled(true);const payload={bindingId:'opaque'};bridge.hardwareVoiceDisplayPublish(payload);bridge.hardwareVoiceDisplayClear(payload);bridge.hardwareVoiceUsePttMode();
  assert.deepEqual(calls.map(a=>a[0]),['hardware:voice-display-status','hardware:voice-display-enabled','hardware:voice-display-input','hardware:voice-display-clear','hardware:voice-use-ptt']);assert.equal(calls[2][1],payload);
  const unsubscribe=bridge.onHardwareVoiceDisplayChanged(()=>{});assert.ok(listeners.has('hardware:voice-display-changed'));unsubscribe();assert.ok(!listeners.has('hardware:voice-display-changed'));assert.equal(bridge.hardwareGateway,undefined);
});
test('main lifecycle keeps USB startup before runtime construction and revokes on reload, primary change and shutdown',()=>{
  // Structural integration guard complements executed mode/IPC tests; no App load.
  const creation=main.slice(main.indexOf('  const createHardwarePttRuntime = () => {'),main.indexOf('  await mainCtx.initializeDesktopPlugins();',main.indexOf('  const createHardwarePttRuntime = () => {')));
  assert.equal((creation.match(/new \(require\('\.\.\/hardware-runtime'\)/g)||[]).length,1);
  assert.ok(creation.includes('hardwareInputModes.start()'));assert.ok(!creation.includes('hardwareRuntime.start()'));
  assert.ok(main.includes("win.webContents.on('destroyed', invalidateHardwareRenderer)"));assert.ok(main.includes("hardwareInputModes.invalidate('DISPLAY_PRIMARY_CHANGED', { persist: true })"));
  const profile=fs.readFileSync(require.resolve('../src/main-domains/profile-vault-ops'),'utf8');
  for(const source of [main,profile]) assert.equal((source.match(/\(\) => mainCtx\.hardwareInputModes\?\.close\(\)/g)||[]).length,1);
});

test('real window hooks preserve only first-load USB restoration and revoke every later navigation or loss',()=>{
  const {EventEmitter}=require('node:events');const win=new EventEmitter();win.webContents=new EventEmitter();let revoked=0,legacyInvalidated=0;
  const begin=main.indexOf('  const invalidateHardwareRenderer = () =>'),end=main.indexOf("  for (const event of ['hide', 'minimize', 'close'])",begin);
  assert.ok(begin>=0&&end>begin);
  vm.runInNewContext(main.slice(begin,end),{mainCtx:{win,browserWorkbench:null,hardwareRuntime:{invalidateRenderer:()=>legacyInvalidated++,refresh(){}},hardwareInputModes:{snapshot:()=>({mode:'usb-display'}),invalidate:()=>{revoked++;return Promise.resolve();}}}});
  win.webContents.emit('did-start-loading');assert.equal(revoked,0);assert.equal(legacyInvalidated,1);
  // Even navigation before did-finish-load has no initial-load exemption.
  win.webContents.emit('did-start-loading');assert.equal(revoked,1);
  win.webContents.emit('render-process-gone');win.webContents.emit('destroyed');win.emit('close');assert.equal(revoked,4);
});

test('actual primary replacement persists off, so a restart cannot silently bind the replacement Bot',async()=>{
  const {HardwareInputModes}=require('../src/hardware-input-mode');let enabled=true,saved='usb-display';
  const display={snapshot:()=>({enabled}),disable:async()=>{enabled=false;},clear:async()=>({})};
  const modes=new HardwareInputModes({display,store:{save:mode=>{saved=mode;}},getPtt:()=>null,createPtt:()=>assert.fail('no ASR'),isOpen:()=>true});modes.mode='usb-display';modes.preferredMode='usb-display';
  const context={currentState:{primaryBotId:'bot-A',bots:[{id:'bot-A'}]},hardwareInputModes:modes,codexHomeRuntime:null,superterminalManager:null,
    syncReplySpeechContext(){},cancelInvalidToolRuns(){},cancelDeletedBotTasks(){},resetDeletedAgentSessions(){},botServiceManager:null,feishuManager:null,supervisor:null};
  const main=fs.readFileSync(require.resolve('../main.js'),'utf8');
  Object.assign(context,{jarvisDeliveryReview:null,weixinClawbotManager:null});
  const begin=main.indexOf('function replaceCurrentState(next)'),end=main.indexOf('function saveRendererState(',begin);
  assert.ok(begin>=0&&end>begin);
  vm.runInNewContext(main.slice(begin,end)+'\nreplaceCurrentState({primaryBotId:"bot-B",bots:[{id:"bot-B"}]});',context);
  await modes.serial;assert.equal(saved,'off');assert.equal(modes.snapshot().enabled,false);assert.equal(modes.snapshot().preferredMode,'off');
});
