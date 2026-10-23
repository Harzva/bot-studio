'use strict';
// Minimal DOM contract tests, not a browser or visual acceptance substitute.
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
function harness(){
  class Element{
    constructor(tag='div'){this.tagName=tag;this.children=[];this.textContent='';this.value='';this.hidden=false;this.attributes={};this.listeners={};}
    append(...nodes){this.children.push(...nodes);}
    replaceChildren(...nodes){this.children=nodes;if(this.tagName==='select')this.value=nodes[0]?.value||'';}
    setAttribute(name,value){this.attributes[name]=value;}
    addEventListener(name,fn){this.listeners[name]=fn;}
    querySelectorAll(){return [];}
    focus(){this.focused=true;}
  }
  const html=fs.readFileSync(path.join(__dirname,'../../vendor/zhitro-wave/web/console.html'),'utf8'),source=fs.readFileSync(path.join(__dirname,'../../vendor/zhitro-wave/web/console.js'),'utf8'),elements=new Map();
  for(const match of html.matchAll(/<(\w+)[^>]*\bid="([^"]+)"/g)){assert(!elements.has(match[2]),'duplicate ID '+match[2]);elements.set(match[2],new Element(match[1]));}
  for(const match of source.matchAll(/\$\('([^']+)'\)/g))assert(elements.has(match[1]),'missing DOM target '+match[1]);
  const pending=[],context=vm.createContext({document:{getElementById:id=>{assert(elements.has(id),'missing DOM target '+id);return elements.get(id);},createElement:tag=>new Element(tag),createDocumentFragment:()=>new Element('fragment'),createTextNode:text=>({textContent:text}),querySelectorAll:()=>[]},location:{pathname:'/teams/test_team/console/'},fetch:(url,options)=>new Promise(resolve=>pending.push({url,options,resolve})),setInterval:()=>1,clearInterval:()=>{},window:{addEventListener:()=>{}},structuredClone,crypto:{randomUUID:()=> 'test-id'}});
  vm.runInContext(source,context);return {context,elements,pending,run:code=>vm.runInContext(code,context)};
}
function guide(allowed=true){return {viewerScope:'team',policyVersion:allowed?1:2,generatedAt:'2026-10-22T00:00:00.000Z',canConfigure:true,capabilities:['device.status'],bots:[{id:'status-bot',ownerName:'<img src=x onerror=alert(1)>'}],workspaces:[{id:'scope-a',name:'空间A'}],selected:{botId:'status-bot',ownerRole:'workspace-lead',ownerActive:true,sourceDeviceId:'source',workspaceId:'scope-a',configuredCapabilities:['device.status']},hardware:{rows:[{deviceId:'target',label:'员工 Mac',memberName:'同事',nodeEnabled:true,decisions:[{capability:'device.status',allowed,checks:[{label:'BOT被授权此操作',allowed}]}]}],totalOperations:1,allowedOperations:allowed?1:0},botManagement:{rows:[{label:'授予其他BOT权限',state:'denied',reason:'真人管理员操作'}]}};}
const respond=(pending,body,status=200)=>pending.resolve({ok:status===200,status,json:async()=>body});
test('guide DOM renders untrusted names as text, navigates surfaces and exposes a keyboard-readable decision explanation',()=>{
  const h=harness();h.context.data=guide();h.run('renderPermissionGuide(data)');assert.equal(h.elements.get('permission-bot').children[0].textContent,'status-bot · <img src=x onerror=alert(1)>');assert.equal(h.elements.get('permission-content').hidden,false);
  const row=h.elements.get('permission-matrix').children[0].children[0],button=row.children[1].children[0];assert.equal(button.textContent,'已授权');assert.match(button.attributes['aria-label'],/员工 Mac/);button.listeners.click();assert.equal(h.elements.get('permission-checks').children[0].textContent,'满足：BOT被授权此操作');assert.equal(h.elements.get('permission-reason-heading').focused,true);
  h.run("showPage('permissions')");assert.equal(h.elements.get('display').hidden,true);assert.equal(h.elements.get('permissions').hidden,false);assert.equal(h.elements.get('permissions-tab').attributes['aria-pressed'],'true');
});
test('late permission responses cannot replace a newer restrictive snapshot',async()=>{
  const h=harness();h.context.data=guide();h.context.state={access:{policy:{bots:[{id:'status-bot'}],workspaces:[{id:'scope-a'}]}}};h.run('snapshot=state;renderPermissionGuide(data)');
  const first=h.run('loadPermissionGuide()'),second=h.run('loadPermissionGuide()');assert.equal(h.elements.get('permission-content').hidden,true);
  respond(h.pending[2],guide(false));await second;assert.match(h.elements.get('permission-counts').textContent,/其中 0 项已授权/);respond(h.pending[1],guide(true));await first;assert.match(h.elements.get('permission-counts').textContent,/其中 0 项已授权/);
});
test('guide clears the visible snapshot on load failure and session expiration instead of retaining old allowed cells',async()=>{
  const h=harness();h.context.data=guide();h.context.state={access:{policy:{bots:[{id:'status-bot'}],workspaces:[{id:'scope-a'}]}}};h.run('snapshot=state;renderPermissionGuide(data)');
  const failed=h.run('loadPermissionGuide()');respond(h.pending[1],{code:'ZW_GUIDE_SCOPE_UNAVAILABLE'},403);await failed;assert.equal(h.elements.get('permission-content').hidden,true);assert.match(h.elements.get('permission-status').textContent,/快照未显示/);
  const expired=h.run('loadPermissionGuide()');respond(h.pending[2],{code:'ZW_AUTH_REQUIRED'},401);await expired;assert.equal(h.elements.get('app').hidden,true);assert.equal(h.elements.get('login').hidden,false);assert.equal(h.elements.get('permission-content').hidden,true);assert.equal(h.run('snapshot'),null);
});
