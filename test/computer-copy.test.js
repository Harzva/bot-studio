'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {describeComputerCapabilities}=require('../src/computer-capabilities');
const ui=require('../renderer/openbot-computer-capabilities');
function fixture(){return{bot:{id:'owned',toolsEnabled:true,agent:{id:'codex',transport:'cli'}},host:{id:'local',kind:'local',available:true},macComputerBridgeSupported:true,macComputer:{supported:true,enabled:true,epoch:1,releaseDigest:'a'.repeat(64),sessionLocked:false,permissions:{accessibility:true,screenRecording:true}}};}
function text(snapshot,zh){const doc={createElement(){return{ownerDocument:doc,children:[],textContent:'',appendChild(e){this.children.push(e);},get firstChild(){return this.children[0];},removeChild(e){this.children.splice(this.children.indexOf(e),1);},setAttribute(){}};}};const root=doc.createElement();ui.render(root,snapshot,{tr:(a,b)=>zh?a:b});const flatten=e=>[e,...e.children.flatMap(flatten)];return flatten(root).map(x=>x.textContent).join('\n');}
test('local remote-view row states its channel limit without denying separate Mac window tools',()=>{
 for(const granted of [true,null]){const f=fixture();f.macComputer.permissions.accessibility=granted;const d=describeComputerCapabilities(f);
 assert.equal(d.remoteDesktop.state,'unsupported');assert.equal(d.remoteDesktop.code,'LOCAL_REMOTE_VIEW_UNAVAILABLE');assert.match(d.remoteDesktop.reasonZh,/不提供远程观看与接管.*Mac 窗口本轮工具独立/);assert.doesNotMatch(d.remoteDesktop.reasonZh,/尚未接入/);assert.equal(d.nativeDesktop.code,d.macComputer.code);}
});
test('existing capability footer describes the selected control mode for both permission modes and languages',()=>{
 for(const mode of ['tools','per-turn'])for(const zh of [true,false]){const d={...describeComputerCapabilities(fixture()),permissionMode:mode,requestRequired:true};const result=text(d,zh);
 assert.match(result,zh?/选择本轮操作方式/:/Choose the control mode/);assert.doesNotMatch(result,/本轮选择浏览器|选择使用浏览器|Choose browser use/);}
});
