'use strict';
const test=require('node:test');const assert=require('node:assert/strict');
const {create}=require('../renderer/openbot-composer-display');
class Target { constructor(){this.listeners=new Map();} addEventListener(type,fn){if(!this.listeners.has(type))this.listeners.set(type,new Set());this.listeners.get(type).add(fn);} removeEventListener(type,fn){this.listeners.get(type)?.delete(fn);} fire(type){for(const fn of this.listeners.get(type)||[])fn({type});} }
class Clock { constructor(){this.now=0;this.id=0;this.jobs=new Map();} set=(fn,ms)=>{const id=++this.id;this.jobs.set(id,{fn,at:this.now+ms});return id;}; clear=id=>this.jobs.delete(id); tick(ms){this.now+=ms;for(const [id,job] of [...this.jobs])if(job.at<=this.now){this.jobs.delete(id);job.fn();}} }
function fixture(){
 const input=new Target(),doc=new Target(),win=new Target(),clock=new Clock(),sent=[],clears=[];
 let focused=true;
 Object.assign(doc,{activeElement:input,hidden:false,defaultView:win,hasFocus:()=>focused});
 Object.assign(input,{ownerDocument:doc,isConnected:true,value:''});
 const ctx={primaryBotId:'bot-A',botId:'bot-A',composerKey:'personal:bot-A',generation:1,revision:0,primaryRevision:1,visible:true,ready:true};
 const bridge=create({input,primaryBotId:'bot-A',getContext:()=>ctx,publish:value=>{sent.push(value);return Promise.resolve({accepted:true});},clear:reason=>{clears.push(reason);return Promise.resolve({accepted:true});},setTimer:clock.set,cancelTimer:clock.clear});
 return {input,doc,win,clock,ctx,bridge,sent,clears,setFocus:v=>{focused=v;},type:value=>{input.value=value;ctx.revision++;input.fire('input');}};
}
test('default inert, enable waits for new input and never edits DOM or sends chat',()=>{
 const f=fixture();f.type('old');f.clock.tick(1000);assert.equal(f.sent.length,0);
 f.bridge.setEnabled(true);f.clock.tick(1000);assert.equal(f.sent.length,0);
 f.type('已提交文字');f.clock.tick(250);assert.equal(f.sent.length,1);assert.equal(f.sent[0].text,'已提交文字');assert.equal(f.sent[0].botId,'bot-A');assert.equal(f.input.value,'已提交文字');
 assert.ok(!('recognition_state' in f.sent[0])); // Host owns the fixed unknown protocol field.
});
test('IME final input after compositionend wins; intermediate text is not published',()=>{
 const f=fixture();f.bridge.setEnabled(true);f.input.fire('compositionstart');f.ctx.ready=false;f.type('中间');f.clock.tick(1000);assert.equal(f.sent.length,0);
 f.input.fire('compositionend');f.ctx.ready=true;f.type('最终文字');f.clock.tick(249);assert.equal(f.sent.length,0);f.clock.tick(1);assert.equal(f.sent[0].text,'最终文字');
});
test('IME deferred settle without a final input event is observed after the delay',()=>{
 const f=fixture();f.bridge.setEnabled(true);f.input.fire('compositionstart');f.ctx.ready=false;f.input.value='完整';f.input.fire('compositionend');f.ctx.revision++;f.ctx.ready=true;
 f.clock.tick(250);assert.equal(f.sent[0].text,'完整');
});
test('blur between commit and delay clears and never publishes the other app input',()=>{
 const f=fixture();f.bridge.setEnabled(true);f.type('private');f.doc.activeElement={};f.input.fire('blur');f.clock.tick(1000);
 assert.equal(f.sent.length,0);assert.ok(f.clears.includes('composer-blur'));
});
test('document hidden or native window focus lost is fail-closed',()=>{
 for(const mode of ['hidden','focus']){
  const f=fixture();f.bridge.setEnabled(true);f.type('private');
  if(mode==='hidden'){f.doc.hidden=true;f.doc.fire('visibilitychange');}else{f.setFocus(false);f.win.fire('blur');}
  f.clock.tick(1000);assert.equal(f.sent.length,0);assert.ok(f.clears.length);
 }
});
test('primary, selected Bot, composer generation or key changes fence pending text',()=>{
 for(const field of ['primaryBotId','botId','generation','composerKey','primaryRevision']){
  const f=fixture();f.bridge.setEnabled(true);f.type('old');f.ctx[field]=typeof f.ctx[field]==='number'?f.ctx[field]+1:'other';f.bridge.scopeChanged();f.clock.tick(1000);
  assert.equal(f.sent.length,0);assert.ok(f.clears.length);
 }
});
test('navigation away and back requires scopeChanged hooks; old delayed callback is discarded',()=>{
 const f=fixture();f.bridge.setEnabled(true);f.type('old');f.ctx.botId='bot-B';f.bridge.scopeChanged();f.ctx.botId='bot-A';f.bridge.scopeChanged();f.clock.tick(1000);assert.equal(f.sent.length,0);
 f.type('new');f.clock.tick(250);assert.equal(f.sent[0].text,'new');
});
test('not ready, disconnected element and non-own focus never mirror',()=>{
 for(const mode of ['ready','connected','focus']){
  const f=fixture();f.bridge.setEnabled(true);f.type('x');if(mode==='ready')f.ctx.ready=false;else if(mode==='connected')f.input.isConnected=false;else f.doc.activeElement={};
  f.clock.tick(250);assert.equal(f.sent.length,0);
 }
});
test('latest committed event is deduplicated and empty text is forwarded only as a clear intent',()=>{
 const f=fixture();f.bridge.setEnabled(true);f.type('a');f.type('latest');f.clock.tick(250);assert.equal(f.sent.length,1);
 f.input.fire('input');f.clock.tick(250);assert.equal(f.sent.length,1);
 f.type('');f.clock.tick(250);assert.equal(f.sent.at(-1).text,'');
});
test('disabled/closed cancels delayed input, closes listeners and never mutates textarea',()=>{
 const f=fixture();f.bridge.setEnabled(true);f.type('kept');f.bridge.setEnabled(false);f.clock.tick(300);assert.equal(f.sent.length,0);
 f.bridge.setEnabled(true);f.type('also-kept');f.bridge.close();f.clock.tick(300);f.input.fire('input');f.clock.tick(300);assert.equal(f.sent.length,0);assert.equal(f.input.value,'also-kept');assert.equal(f.clock.jobs.size,0);assert.equal(f.input.listeners.get('input').size,0);
});

test('actual composer inspect exposes owner metadata only and preserves the IME settling barrier',()=>{
 const Drafts=require('../renderer/openbot-composer-drafts');const f=fixture();f.bridge.close();
 const input=f.input,key=JSON.stringify(['personal','bot-A']);const drafts=Drafts.create(input,{defer:fn=>f.clock.set(fn,0)});drafts.bind(key,true);
 assert.deepEqual(Object.keys(drafts.inspect(key)).sort(),['generation','key','ready','revision']);assert.equal(drafts.inspect(key).ready,true);
 input.fire('compositionstart');input.value='中间';input.fire('input');assert.equal(drafts.inspect(key).ready,false);
 input.fire('compositionend');assert.equal(drafts.inspect(key).ready,false);f.clock.tick(0);assert.equal(drafts.inspect(key).ready,true);assert.equal(input.value,'中间');
 drafts.bind(JSON.stringify(['personal','bot-B']),true);assert.equal(drafts.inspect(key),null);
});
test('bridge plus actual composer wait for final input and never take a draft lease',()=>{
 const Drafts=require('../renderer/openbot-composer-drafts');const f=fixture();f.bridge.close();
 const key=JSON.stringify(['personal','bot-A']),drafts=Drafts.create(f.input,{defer:fn=>f.clock.set(fn,0)});drafts.bind(key,true);
 const bridge=create({input:f.input,primaryBotId:'bot-A',getContext:()=>({...f.ctx,...drafts.inspect(key),composerKey:key}),publish:value=>{f.sent.push(value);return {accepted:true};},clear:()=>{},setTimer:f.clock.set,cancelTimer:f.clock.clear});
 bridge.setEnabled(true);f.input.fire('compositionstart');f.input.value='完整文字';f.input.fire('input');f.input.fire('compositionend');f.clock.tick(250);
 assert.equal(f.sent.length,1);assert.equal(f.sent[0].text,'完整文字');assert.equal(f.input.value,'完整文字');assert.equal(drafts.ready(key),true);
});
