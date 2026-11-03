'use strict';
const assert=require('node:assert/strict');
const {test}=require('node:test');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {createRequire}=require('node:module');
const root=path.resolve(__dirname,'..');
const baseline=process.env.OPENBOT_UI_BASELINE||path.resolve(require.resolve('../src/agent-workspace-binding'),'../..');
const requireBaseline=createRequire(path.join(baseline,'src/computer-capabilities.js'));
function load(file){const s={module:{exports:{}},require:requireBaseline};vm.runInNewContext(fs.readFileSync(file,'utf8'),s);return s.module.exports.describeComputerCapabilities;}
const describe=load(path.join(root,'src/computer-capabilities.js'));
const prior=require('./fixtures/computer-mac-projection-before.json');
const before=input=>prior[input.bot.executionLocation==='node'?'remote':input.bot.agent?'local':'api'];
const plain=value=>JSON.parse(JSON.stringify(value));
const fixture=()=>({bot:{id:'a',toolsEnabled:true,agent:{id:'codex',transport:'cli'}},host:{id:'local',kind:'local',available:true},
 screenDriver:{id:'browser',kind:'browser',hostId:'local',capabilities:['browser-dom','navigate','capture','input']},cliBridgeSupported:true,
 macComputerBridgeSupported:true,macComputer:{supported:true,enabled:true,epoch:1,releaseDigest:'a'.repeat(64),sessionLocked:false,permissions:{accessibility:true,screenRecording:true}}});
function browser(value){return plain({browserDom:value.browserDom,browserVisual:value.browserVisual,nativeBrowserSupported:value.nativeBrowserSupported,permissionMode:value.permissionMode});}
test('local desktop row reflects verified available Mac channel without granting access',()=>{
 const input=fixture(),value=describe(input);
 assert.equal(value.nativeDesktop.code,'MAC_AVAILABLE');assert.equal(value.nativeDesktop.state,'ready');
 assert.deepEqual(plain(value.nativeDesktop),plain(value.macComputer));
 assert.deepEqual(browser(value),browser(before(input)));
 assert.equal(value.remoteDesktop.state,'unsupported');assert.equal(value.remoteDesktop.code,'LOCAL_REMOTE_VIEW_UNAVAILABLE');
 assert.match(value.remoteDesktop.reason,/does not provide remote viewing/);
});
test('unverified permissions and lock state retain unknown desktop explanations',()=>{
 for(const mutate of [f=>f.macComputer.permissions={accessibility:null,screenRecording:null},f=>f.macComputer.sessionLocked=null]){
  const input=fixture();mutate(input);const value=describe(input);
  assert.equal(value.nativeDesktop.state,'unknown');assert.equal(value.nativeMacSupported,true);
  assert.equal(value.nativeDesktop.reason,value.macComputer.reason);
  assert.match(value.nativeDesktop.code,/MAC_(PERMISSION|SESSION)_UNCHECKED/);
  assert.deepEqual(browser(value),browser(before(input)));
 }
});
test('plugin-off and permission-denied rows share the chooser disabled reason',()=>{
 for(const [mutate,code] of [[f=>f.macComputer.enabled=false,'MAC_PLUGIN_DISABLED'],[f=>f.macComputer.permissions.accessibility=false,'MAC_PERMISSION_DENIED']]){
  const input=fixture();mutate(input);const value=describe(input);
  assert.equal(value.nativeDesktop.state,'disabled');assert.equal(value.nativeDesktop.code,code);
  assert.equal(value.nativeMacSupported,false);assert.deepEqual(browser(value),browser(before(input)));
 }
});
test('local API executor does not inherit available Mac support or change browser behavior',()=>{
 const input=fixture();input.bot.agent=null;const value=describe(input);
 assert.equal(value.nativeMacSupported,false);assert.equal(value.nativeDesktop.state,'unsupported');
 assert.equal(value.nativeDesktop.code,'MAC_EXECUTOR_UNSUPPORTED');assert.deepEqual(browser(value),browser(before(input)));
});
test('remote native executor cannot borrow local Mac channel and preserves node reports',()=>{
 const input=fixture();input.bot.executionLocation='node';input.bot.nodeHostId='node';input.host={id:'node',kind:'node',available:true,connected:true};input.remoteBot={id:'a',desktopEnabled:true};
 const value=describe(input),old=before(input);
 assert.equal(value.nativeMacSupported,false);assert.deepEqual(plain(value.nativeDesktop),plain(old.nativeDesktop));
 assert.deepEqual(plain(value.remoteDesktop),plain(old.remoteDesktop));assert.deepEqual(browser(value),browser(old));
 assert.equal(value.browserDom.code,'REMOTE_AGENT_BRIDGE_UNSUPPORTED');
});
test('existing capability renderer displays Mac unknown/ready/off reason through its desktop row',()=>{
 const ui=requireBaseline('../renderer/openbot-computer-capabilities');
 const doc={createElement(tag){return {tagName:tag,ownerDocument:doc,children:[],textContent:'',appendChild(e){this.children.push(e);return e;},get firstChild(){return this.children[0];},removeChild(e){this.children.splice(this.children.indexOf(e),1);},setAttribute(){}};}};
 const flatten=e=>[e,...e.children.flatMap(flatten)];
 for(const mutate of [()=>{},f=>f.macComputer.permissions.accessibility=null,f=>f.macComputer.enabled=false]){
  const input=fixture();mutate(input);const value=describe(input),container=doc.createElement('div');ui.render(container,value);
  const all=flatten(container),title=all.findIndex(e=>e.tagName==='dt'&&e.textContent==='System desktop');
  assert.ok(title>=0);assert.equal(all[title+1].tagName,'dd');assert.ok(all[title+1].textContent.includes(value.macComputer.reason));
  assert.ok(!all[title+1].textContent.includes('not connected to computer control'));
 }
});
