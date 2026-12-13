'use strict';
// Actual account-sidebar module in a DOM/event port. No browser, account login,
// external image request, credentials, or visual-approval claim.
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const moduleSource=fs.readFileSync(path.join(__dirname,'../renderer/openbot-account-sidebar.js'),'utf8');
const html=fs.readFileSync(path.join(__dirname,'../renderer/index.html'),'utf8');
class Node {
  constructor(tag,doc){this.tagName=tag.toUpperCase();this.doc=doc;this.children=[];this.attrs={};this.dataset={};this.events={};this.style={};this.hidden=false;this.id='';this.className='';this._text='';this._html='';this.scrollHeight=160;this.offsetHeight=160;this.classList={add:name=>{this.className+=' '+name;}};}
  append(...nodes){for(const node of nodes){if(node.parentNode)node.parentNode.children=node.parentNode.children.filter(n=>n!==node);node.parentNode=this;this.children.push(node);}}
  appendChild(node){this.append(node);return node;}
  insertBefore(node,before){if(node.parentNode)node.parentNode.children=node.parentNode.children.filter(n=>n!==node);node.parentNode=this;const at=this.children.indexOf(before);if(at<0)this.children.push(node);else this.children.splice(at,0,node);}
  replaceChildren(...nodes){for(const node of this.children)node.parentNode=null;this.children=[];this._text='';this._html='';this.append(...nodes);}
  set textContent(text){this.replaceChildren();this._text=String(text);}
  get textContent(){return this._text+this.children.map(n=>n.textContent).join('');}
  set innerHTML(text){this.replaceChildren();this._html=String(text);}
  get innerHTML(){return this._html;}
  get firstElementChild(){return this.children[0]||null;}
  setAttribute(key,value){this.attrs[key]=String(value);}
  getAttribute(key){return this.attrs[key]??null;}
  removeAttribute(key){delete this.attrs[key];}
  contains(node){return node===this||this.children.some(child=>child.contains(node));}
  matches(selector){return selector[0]==='#'?this.id===selector.slice(1):selector[0]==='.'?this.className.split(/\s+/).includes(selector.slice(1)):false;}
  closest(selector){for(let node=this;node;node=node.parentNode)if(node.matches(selector))return node;return null;}
  querySelector(selector){const match=selector.replace(/^:scope > /,'');return this.children.find(n=>n.matches(match))||this.children.map(n=>n.querySelector(match)).find(Boolean)||null;}
  addEventListener(name,fn){(this.events[name]||=[]).push(fn);}
  fire(name,extra={}){for(const fn of this.events[name]||[])fn({target:this,...extra});}
  get isConnected(){return this===this.doc.body||!!this.parentNode?.isConnected;}
  getClientRects(){return this.isConnected&&!this.hidden?[{}]:[];}
  getBoundingClientRect(){return{left:12,right:44,top:650,bottom:682,width:32,height:32};}
  focus(){this.doc.activeElement=this;}
}
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const account=(name='Alice',login='alice',extra={})=>({configured:true,connected:true,account:{id:'account-'+login,provider:'github',login,displayName:name,...extra}});
function fixture(initial={configured:false,connected:false}){
  const events={},doc={documentElement:{lang:'en'},hidden:false,createElement(tag){return new Node(tag,doc);},addEventListener(name,fn){(events[name]||=[]).push(fn);},dispatchEvent(event){for(const fn of events[event.type]||[])fn(event);},fire(name,detail){for(const fn of events[name]||[])fn({detail});}};
  doc.body=new Node('body',doc);doc.activeElement=doc.body;
  doc.getElementById=id=>{function find(node){return node.id===id?node:node.children.map(find).find(Boolean);}return find(doc.body)||null;};
  const sidebar=doc.createElement('aside');sidebar.id='sidebar';doc.body.append(sidebar);
  const footer=doc.createElement('div');footer.className='ob-sidebar-account-footer';sidebar.append(footer);
  const target=doc.createElement('div');target.id='ob-sidebar-account';footer.append(target);
  for(const id of ['btn-new-bot','btn-human-team']){const node=doc.createElement('button');node.id=id;footer.append(node);}
  const calls=[],opens=[],root={document:doc,innerWidth:1000,innerHeight:800,addEventListener(){},setInterval(){},OpenBotPlatformAccount:{open:options=>opens.push(options)}};
  vm.runInNewContext(moduleSource,{window:root,Intl,Event});
  const bridge={platformAccountAction(request){calls.push(request);return typeof initial==='function'?initial():Promise.resolve({ok:true,status:initial});}};
  root.OpenBotAccountSidebar.mount({target,bridge});
  const trigger=doc.getElementById('ob-sidebar-account-trigger'),avatar=trigger.children[0];
  return{doc,root,target,trigger,avatar,calls,opens,update:value=>doc.fire('openbot:platform-account-status',value)};
}
test('avatar is the first actual footer action; offline portrait has no permanent account label',async()=>{
  const f=fixture();await tick();
  assert.deepEqual(f.doc.getElementById('sidebar-footer-actions').children.map(n=>n.id),['ob-sidebar-account']);
  assert.equal(f.trigger.children.length,1);assert.equal(f.avatar.dataset.avatarKind,'local');assert.match(f.avatar.innerHTML,/data-local-account-avatar="true"/);
  assert(!f.trigger.querySelector('.ob-account-words'));assert(!f.trigger.querySelector('.ob-account-arrow'));
  assert.match(f.trigger.getAttribute('aria-label'),/Account service not configured/);assert(f.calls.every(c=>c.action==='status'));
});
test('real account names supply Chinese/English/grapheme initials and remain available in the opened menu',async()=>{
  const f=fixture(account(' 林舟 ','lin'));await tick();assert.equal(f.avatar.textContent,'林');assert.equal(f.avatar.dataset.avatarKind,'initial');
  f.trigger.fire('click');assert.match(f.doc.getElementById('ob-sidebar-account-menu').textContent,/林舟/);
  f.update(account('Alice Fixture','alice'));assert.equal(f.avatar.textContent,'A');
  f.update(account('e\u0301mile','emile'));assert.equal(f.avatar.textContent,'E\u0301');
  f.update(account('👩‍👩‍👩‍👩‍👩‍👩','person'));assert.equal(f.avatar.dataset.avatarKind,'local');
  f.update(account('   ','bob'));assert.equal(f.avatar.textContent,'B');
  f.update({configured:true,connected:false});assert.equal(f.avatar.dataset.avatarKind,'local');
});
test('only bounded local raster avatars are accepted; remote, path escape and SVG sources never reach an image',async()=>{
  const f=fixture(account());await tick();
  for(const avatarUrl of ['https://tracking.invalid/avatar.png','http://127.0.0.1/avatar.png','file:///private/avatar.png','assets/../private.png','data:image/svg+xml;base64,AAAA','data:image/png;base64,'+'A'.repeat(1500000)]){
    f.update(account('Alice','alice',{avatarUrl}));assert.equal(f.avatar.dataset.avatarKind,'initial');assert.equal(f.avatar.children.length,0);
  }
  f.update(account('Alice','alice',{avatarUrl:'assets/avatars/local.png'}));assert.equal(f.avatar.dataset.avatarKind,'image');
  const photo=f.avatar.children[0];assert.equal(photo.src,'assets/avatars/local.png');assert.equal(photo.referrerPolicy,'no-referrer');
  photo.fire('error');assert.equal(f.avatar.textContent,'A');assert.equal(f.avatar.dataset.avatarKind,'initial');
});
test('a late image error or stale status cannot replace the newer account avatar',async()=>{
  let resolve;const pending=new Promise(done=>{resolve=done;});const f=fixture(()=>pending);
  f.update(account('Alice','alice',{avatarDataUrl:'data:image/png;base64,AQID'}));const old=f.avatar.children[0];
  f.update(account('张三','zhang'));old.fire('error');assert.equal(f.avatar.textContent,'张');
  resolve({ok:true,status:account('Other','other')});await tick();assert.equal(f.avatar.textContent,'张');
  assert.match(f.trigger.getAttribute('aria-label'),/张三/);assert(!f.trigger.getAttribute('aria-label').includes('Other'));
});
test('top brand and list heading are actually removed; version lives in About and native drag band remains',()=>{
  const start=html.indexOf('<aside id="sidebar"'),sidebar=html.slice(start,html.indexOf('</aside>',start));
  assert(!sidebar.includes('ob-sidebar-brand'));assert(!sidebar.includes('id="app-ver"'));assert(!sidebar.includes('id="bot-list-label"'));assert(!sidebar.includes('side-section-head'));
  assert.match(sidebar,/ob-sidebar-window-space/);assert.match(sidebar,/id="bot-list" role="navigation" aria-label=/);
  const railStart=html.indexOf('<nav id="app-rail"'),rail=html.slice(railStart,html.indexOf('</nav>',railStart));
  assert.match(rail,/id="sidebar-bot-tools"/);assert.match(rail,/id="btn-new-bot" data-sidebar-create="bot"/);assert.match(rail,/id="btn-settings"/);
  assert.match(rail,/id="ob-sidebar-account"/);
  assert(rail.indexOf('id="ob-sidebar-account"') > rail.indexOf('id="btn-settings"'));
  assert(!sidebar.includes('sidebar-bot-tools'));assert(!sidebar.includes('id="btn-new-bot"'));
  assert(!sidebar.includes('ob-sidebar-account'));
  assert(!rail.slice(rail.indexOf('class="ob-sidebar-account-footer"')).includes('id="btn-human-team"'));
  const about=html.slice(html.indexOf('id="app-about"'),html.indexOf('id="set-auto-note"'));assert.match(about,/id="app-ver"/);
  const from=html.indexOf('function applyAppInfo('),to=html.indexOf('function modelCanAdoptProfile(',from),output={textContent:''};
  const context=vm.createContext({$:()=>output,nodeInfo:{},renderNodeRuntimeInfo(){},renderNodeExecutionStatus(){}});vm.runInContext(html.slice(from,to),context);
  context.applyAppInfo({version:'1.2.3'});assert.equal(output.textContent,'v1.2.3');
});
