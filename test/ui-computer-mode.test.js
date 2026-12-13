'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const root = path.resolve(__dirname, '..');
const baseline = process.env.OPENBOT_UI_BASELINE || require('node:path').join(require('node:os').tmpdir(), 'openbot-public-acceptance', "openbot-consolidated");
const html = fs.readFileSync(path.join(root, 'renderer/index.html'), 'utf8');
function segment(from, to) {
  const start = html.indexOf(from), end = html.indexOf(to, start);
  assert.ok(start >= 0 && end > start, `Renderer handler section ${from} must exist`);
  return html.slice(start, end);
}
class Element {
  constructor() { this.attrs = {}; this.listeners = {}; this.disabled = false; this.checked = false; this.isConnected = true;
    this.classList = { add() {}, toggle() {} }; this.options = {}; this.onchange = null; }
  setAttribute(k,v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  removeAttribute(k) { delete this.attrs[k]; }
  querySelector(k) { return k.startsWith('[value=') ? (this.options[k] ||= new Element()) : null; }
  addEventListener(k, fn) { (this.listeners[k] ||= []).push(fn); }
  change(value) { if (value !== undefined) this.value = value; for (const fn of this.listeners.change || []) fn.call(this,{ target: this }); if (typeof this.onchange === 'function') this.onchange.call(this,{ target: this }); }
}
function setup(snapshot = { nativeBrowserSupported: true, nativeMacSupported: true, permissionMode: 'tools', nativeMacPermissionMode: 'tools' }) {
  const nodes = {}, pending = {}, calls = [];
  const bot = { id:'a', toolsEnabled:true, messages:[], agent:{id:'codex',transport:'cli'} };
  const s = { b:bot, aguiBot:false, nativeBrowserBotId:null, nativeComputerMode:'browser', nativeComputerSnapshotKey:null, state:{activeId:'a',showProgress:false},
    refreshActiveComputerCapabilities:null, correctionDrafts:{}, boardNotices:{}, document:{activeElement:null},
    activeBot:() => s.b, $:k => nodes[k] ||= new Element(), tr:(_,en)=>en,
    pendingFor:id=>pending[id], setPendingFor:(id,v)=>{pending[id]=v;},
    bridge:{ computerCapabilities: async()=>snapshot, chat:async args=>{calls.push(args);return {ok:true};},llmStop:async()=>({ok:true}) },
    CTX:{assemble:()=>({stats:{},messages:[]})}, modelContextOptions:()=>({}), now:()=>100,
    providerModelForBot:()=> 'test-model', flush:async()=>({ok:true}), syncBrainActivity(){}, toast(){},
    invalidateRuntimeHealth(){}, updateRuntimeHealthUi(){}, save(){}, refreshBoard(){}, renderPendingStatus(){},
    settleConfirmedCanceledStream(id){ pending[id]=null; }, failPending(message){throw Error(message);},
    clearPendingStatus(){}, appendMsg(){}, brainPausedRuns:{},
    window:{OpenBotComputerCapabilities:{render(){}}} };
  vm.createContext(s);
  vm.runInContext(segment('function nativeComputerCapabilityKey(','function updateActiveBusy()'),s);
  s.updateActiveBusy = () => s.syncNativeBrowserChoice();
  vm.runInContext(segment('function startReal(bot, text, hardwareTicketId){','function failPending('),s);
  vm.runInContext(segment('function stopReceiptConfirmed(','function settleConfirmedCanceledStream('),s);
  vm.runInContext(segment('async function stopStreamingFor(','/* ---------- 摘要'),s);
  vm.runInContext(segment("  var capabilityBox = $('#computer-capabilities');", "  $('#cfg-harness').addEventListener"),s);
  return {s,bot,nodes,pending,calls, snapshot, refresh:()=>s.refreshActiveComputerCapabilities()};
}
const tick = () => new Promise(resolve => setImmediate(resolve));

test('composer mode and one-shot button dispatch browser/Mac modes once', async()=> {
  const f=setup(); await f.refresh();
  const mode=f.nodes['#native-computer-mode'], button=f.nodes['#native-browser-toggle'];
  mode.change('mac'); button.onclick(); assert.equal(f.s.nativeBrowserBotId,'a');
  mode.change('browser'); assert.equal(f.s.nativeBrowserBotId,null);
  mode.change('mac'); button.onclick(); assert.equal(button.textContent,'Next message: Mac ✓');
  f.s.startReal(f.bot,'test'); await tick();
  assert.equal(f.calls[0].computerUse,'mac'); assert.equal(f.s.nativeBrowserBotId,null);
  f.pending.a=null; f.s.startReal(f.bot,'plain'); await tick(); assert.equal(f.calls[1].computerUse,undefined);
  f.pending.a=null; mode.change('browser'); button.onclick(); f.s.startReal(f.bot,'browser'); await tick();
  assert.equal(f.calls[2].computerUse,'browser');
});
test('Mac-only appserver capability exposes the composer selector and uses per-turn permission',async()=>{
  const f=setup({nativeBrowserSupported:false,nativeMacSupported:true,permissionMode:'tools',nativeMacPermissionMode:'per-turn'});
  f.bot.toolsEnabled=false; await f.refresh();
  assert.equal(f.nodes['#native-browser-choice'].hidden,false);
  assert.equal(f.nodes['#native-computer-mode'].querySelector('[value="browser"]').disabled,true);
  f.nodes['#native-computer-mode'].change('mac'); assert.equal(f.nodes['#native-browser-toggle'].disabled,false);
  f.nodes['#native-browser-toggle'].onclick(); f.s.startReal(f.bot,'Mac'); await tick(); assert.equal(f.calls[0].computerUse,'mac');
});
test('mode falls back to the first supported option after a capability change',async()=>{
  const f=setup({nativeBrowserSupported:true,nativeMacSupported:false,nativeCuaSupported:false,permissionMode:'tools'});
  f.s.nativeComputerMode='cua'; await f.refresh();
  assert.equal(f.nodes['#native-computer-mode'].querySelector('[value="cua"]').disabled,true);
  assert.equal(f.nodes['#native-computer-mode'].value,'browser');
  assert.equal(f.s.nativeComputerMode,'browser');
});
test('capability refresh/plugin replacement and tool permission changes revoke old choices',async()=>{
  const f=setup(); await f.refresh(); const button=f.nodes['#native-browser-toggle'];
  button.onclick(); f.snapshot.macComputer={epoch:2,releaseDigest:'b'.repeat(64),reason:'Plugin changed'};
  const request=f.refresh(); assert.equal(f.s.nativeBrowserBotId,null); await request;
  button.onclick(); f.snapshot.nativeMacSupported=false; f.snapshot.macComputer={reason:'Plugin disabled'}; await f.refresh();
  f.nodes['#native-computer-mode'].change('mac'); button.onclick(); assert.equal(f.s.nativeBrowserBotId,null);
  assert.match(f.nodes['#native-browser-toggle'].getAttribute('title'),/Plugin disabled/);
  f.nodes['#native-computer-mode'].change('browser'); button.onclick();
  f.nodes['#cfg-tools-enabled'].checked=false; f.nodes['#cfg-tools-enabled'].change(); assert.equal(f.s.nativeBrowserBotId,null); await tick();
});
test('Bot change cannot transfer authorization or resurrect it on return',async()=>{
  const f=setup(); await f.refresh(); f.nodes['#native-browser-toggle'].onclick();
  f.s.b={id:'b',toolsEnabled:true}; f.s.syncNativeBrowserChoice(); assert.equal(f.s.nativeBrowserBotId,null);
  f.s.b=f.bot; f.s.syncNativeBrowserChoice(); assert.equal(f.nodes['#native-computer-mode'].value,'browser');
});
test('stop during deferred persistence prevents dispatch and never preserves the grant',async()=>{
  const f=setup(); await f.refresh(); let resolve;
  f.s.flush=()=>new Promise(done=>{resolve=done;});
  f.nodes['#native-computer-mode'].change('mac'); f.nodes['#native-browser-toggle'].onclick();
  f.s.startReal(f.bot,'cancel'); await f.s.stopStreamingFor('a',false); resolve({ok:true}); await tick();
  assert.equal(f.calls.length,0); assert.equal(f.s.nativeBrowserBotId,null); assert.equal(f.nodes['#native-computer-mode'].value,'mac');
  f.s.flush=async()=>({ok:true}); f.s.startReal(f.bot,'plain'); await tick(); assert.equal(f.calls[0].computerUse,undefined);
});
test('failed capability IPC hides the composer selector and cancels selection',async()=>{
  const f=setup(); await f.refresh(); f.nodes['#native-browser-toggle'].onclick();
  f.s.bridge.computerCapabilities=()=>Promise.reject(Error('unavailable')); await f.refresh();
  assert.equal(f.s.nativeBrowserBotId,null); assert.equal(f.nodes['#native-browser-toggle'].disabled,true);
  assert.equal(f.nodes['#native-browser-choice'].hidden,true);
  assert.equal(f.nodes['#native-computer-mode'].disabled,true);
});
function projection(input) {
  const sandbox={module:{exports:{}},require:createRequire(path.join(baseline,'src/computer-capabilities.js'))};
  vm.runInNewContext(fs.readFileSync(path.join(root,'src/computer-capabilities.js'),'utf8'),sandbox);
  return sandbox.module.exports.describeComputerCapabilities(input);
}
const fixture=()=>({bot:{id:'a',toolsEnabled:true,agent:{id:'codex',transport:'cli'}},host:{id:'local',kind:'local',available:true},
  macComputerBridgeSupported:true,macComputer:{supported:true,enabled:true,epoch:1,sessionLocked:false,releaseDigest:'a'.repeat(64),permissions:{accessibility:true,screenRecording:true}}});
test('Mac capability requires a current local executor, plugin generation and permission',()=>{
  const yes=projection(fixture()); assert.equal(yes.nativeMacSupported,true); assert.equal(yes.macComputer.state,'ready');
  const cases=[f=>f.bot.executionLocation='node',f=>f.host.available=false,f=>f.bot.agent=null,f=>f.macComputerBridgeSupported=false,
    f=>f.macComputer.supported=false,f=>f.macComputer.enabled=false,f=>f.macComputer.epoch=null,f=>f.macComputer.releaseDigest='invalid',
    f=>f.bot.toolsEnabled=false,f=>f.macComputer.permissions.accessibility=false,f=>f.macComputer.permissions.screenRecording=false,f=>f.macComputer.sessionLocked=true];
  for(const mutate of cases){const f=fixture();mutate(f);assert.equal(projection(f).nativeMacSupported,false,String(mutate));}
  const unknown=fixture(); unknown.macComputer.permissions={accessibility:null,screenRecording:null};
  const result=projection(unknown);assert.equal(result.nativeMacSupported,true);assert.equal(result.macComputer.state,'unknown');assert.equal(result.macComputer.code,'MAC_PERMISSION_UNCHECKED');
});

test('plugin generation replacement after arming refuses dispatch until fresh selection',async()=>{
  const f=setup(); await f.refresh(); let failure; f.s.failPending=message=>{failure=message;};
  f.nodes['#native-computer-mode'].change('mac'); f.nodes['#native-browser-toggle'].onclick();
  f.snapshot.macComputer={epoch:2,releaseDigest:'b'.repeat(64)};
  f.s.startReal(f.bot,'stale'); await tick();
  assert.equal(f.calls.length,0); assert.match(failure,/capability or permission changed/); assert.equal(f.s.nativeBrowserBotId,null);
});
test('late pre-dispatch capability response after stop cannot start a Mac turn',async()=>{
  const f=setup(); await f.refresh(); let respond;
  f.nodes['#native-computer-mode'].change('mac'); f.nodes['#native-browser-toggle'].onclick();
  f.s.bridge.computerCapabilities=()=>new Promise(resolve=>{respond=resolve;});
  f.s.startReal(f.bot,'stop'); await tick(); assert.equal(typeof respond,'function');
  await f.s.stopStreamingFor('a',false); respond(f.snapshot); await tick();
  assert.equal(f.calls.length,0); assert.equal(f.s.nativeBrowserBotId,null);
});

test('executor permission revision change after arming invalidates cached consent',async()=>{
  const f=setup(); await f.refresh(); let failure; f.s.failPending=message=>{failure=message;};
  f.nodes['#native-browser-toggle'].onclick(); f.bot.permissionRevision=2;
  f.s.startReal(f.bot,'changed'); await tick();
  assert.equal(f.calls.length,0); assert.match(failure,/capability or permission changed/);
});

test('unknown session lock state remains selectable but never reports ready',()=>{
  for(const sessionLocked of [null,undefined]) {
    const f=fixture(); f.macComputer.sessionLocked=sessionLocked; const value=projection(f);
    assert.equal(value.nativeMacSupported,true); assert.equal(value.macComputer.state,'unknown');
    assert.equal(value.macComputer.code,'MAC_SESSION_UNCHECKED'); assert.match(value.macComputer.reason,/unlocked before input/);
  }
  const f=fixture(); f.macComputer.sessionLocked=true; assert.equal(projection(f).nativeMacSupported,false);
  f.macComputer.sessionLocked=false; assert.equal(projection(f).macComputer.state,'ready');
});
