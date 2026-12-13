'use strict';
const test=require('node:test'),assert=require('node:assert/strict');const {EventEmitter}=require('node:events');
const {DisplayControlRuntime}=require('../src/control-only-runtime');const {TOOL}=require('../src/host-display-publisher');
function fixture(shared=false){
 const calls=[];let reads=0,creates=0,primary='bot-A',textScope=true;const counters={starts:0,closes:0};
 const gateway=Object.assign(new EventEmitter(),{
  status:()=>({running:true,devices:[{id:'usb-test',ready:true,connected:true,sessionId:'s-1',generation:1}]}),getToolSchemas:()=>[{name:TOOL}],
  start:async()=>{counters.starts++;},close:async()=>{counters.closes++;},call:async(id,name,a)=>{calls.push(a);return {accepted:true,display_only:true,recognition_state:'unknown',generation:a.generation,sequence:a.sequence};}
 });
 const runtime=new DisplayControlRuntime({readDisplayConfig:()=>{reads++;return {devices:[{id:'usb-test'}]};},createGateway:()=>{creates++;return gateway;},getSharedGateway:()=>shared?gateway:null,getPrimaryBotId:()=>primary,isExecutionOpen:()=>true,isTextScope:()=>textScope});
 return {runtime,gateway,calls,counters,get reads(){return reads;},get creates(){return creates;},setPrimary:v=>{primary=v;},setTextScope:v=>{textScope=v;}};
}
const request=b=>({bindingId:b.bindingId,botId:'bot-A',text:'输入文字',utteranceId:'cm-1',composerKey:JSON.stringify(['personal','bot-A']),composerGeneration:1,composerRevision:1});
test('default inert; only explicit consent starts exactly the transport factory',async()=>{
 const f=fixture();assert.equal(f.reads,0);await f.runtime.enable();assert.equal(f.creates,0);
 const b=await f.runtime.enable({consent:true});assert.equal(b.enabled,true);assert.equal(f.reads,1);assert.equal(f.creates,1);assert.equal(f.counters.starts,1);
 assert.equal((await f.runtime.publish(request(b),{windowFocused:true})).accepted,true);assert.deepEqual(f.calls.map(a=>a.text_state),['clear','input_received']);
 await f.runtime.disable();assert.equal(f.counters.closes,1);
});
test('shared gateway is reused without starting/closing its owner or creating audio',async()=>{
 const f=fixture(true);const b=await f.runtime.enable({consent:true});await f.runtime.publish(request(b),{windowFocused:true});await f.runtime.disable();
 assert.equal(f.creates,0);assert.equal(f.counters.starts,0);assert.equal(f.counters.closes,0);
});
test('host rejects old binding, wrong focus/view/Bot, and replayed composer revision',async()=>{
 const f=fixture();const b=await f.runtime.enable({consent:true});const r=request(b);
 assert.equal((await f.runtime.publish(r)).accepted,false);f.setTextScope(false);assert.equal((await f.runtime.publish(r,{windowFocused:true})).accepted,false);f.setTextScope(true);
 assert.equal((await f.runtime.publish({...r,bindingId:'old'},{windowFocused:true})).accepted,false);
 assert.equal((await f.runtime.publish(r,{windowFocused:true})).accepted,true);assert.equal((await f.runtime.publish(r,{windowFocused:true})).code,'DISPLAY_INPUT_REPLAYED');
 await f.runtime.disable();assert.equal((await f.runtime.publish(r,{windowFocused:true})).accepted,false);
});
test('explicit primary replacement disables instead of following another Bot',async()=>{
 const f=fixture();await f.runtime.enable({consent:true});f.setPrimary('bot-B');await f.runtime.refresh();assert.equal(f.runtime.snapshot().enabled,false);assert.equal(f.counters.closes,1);
});
test('disable racing transport startup closes only its own transport and never publishes',async()=>{
 const f=fixture();let resolve;f.gateway.start=()=>{f.counters.starts++;return new Promise(r=>{resolve=r;});};
 const enabled=f.runtime.enable({consent:true});for(let i=0;i<8;i++)await Promise.resolve();
 const disabled=f.runtime.disable();resolve();assert.equal((await enabled).enabled,false);await disabled;assert.equal(f.counters.closes,1);assert.equal(f.calls.length,0);
});

test('re-enable on a shared live session retains its sequence and refuses changing Bot without reconnect',async()=>{
 const f=fixture(true);const a=await f.runtime.enable({consent:true});await f.runtime.publish(request(a),{windowFocused:true});await f.runtime.disable();
 const b=await f.runtime.enable({consent:true});assert.notEqual(b.bindingId,a.bindingId);await f.runtime.publish(request(b),{windowFocused:true});
 assert.deepEqual(f.calls.map(x=>x.sequence),[1,2,3,4,5]);await f.runtime.disable();f.setPrimary('bot-B');
 const denied=await f.runtime.enable({consent:true});assert.equal(denied.code,'DISPLAY_REBIND_REQUIRES_RECONNECT');assert.equal(f.counters.closes,0);
});
test('unknown owned transport cleanup remains blocked and is never silently replaced',async()=>{
 const f=fixture();await f.runtime.enable({consent:true});f.gateway.close=async()=>{throw new Error('synthetic close failure');};
 await assert.rejects(f.runtime.disable());const count=f.creates;const denied=await f.runtime.enable({consent:true});assert.equal(denied.enabled,false);assert.equal(f.creates,count);assert.equal(f.runtime.snapshot().enabled,false);
});

test('unknown RPC outcome remains blocked across shared publisher re-enable until physical reconnect',async()=>{
 const f=fixture(true);let generation=1;f.gateway.status=()=>({running:true,devices:[{id:'usb-test',ready:true,connected:true,sessionId:'s-'+generation,generation}]});
 f.gateway.call=async(id,name,a)=>{f.calls.push(a);if(a.text_state==='input_received')throw Error('unknown');return {accepted:true,display_only:true,recognition_state:'unknown',generation:a.generation,sequence:a.sequence};};
 const a=await f.runtime.enable({consent:true});assert.equal((await f.runtime.publish(request(a),{windowFocused:true})).accepted,false);await f.runtime.disable();
 const b=await f.runtime.enable({consent:true});const count=f.calls.length;
 assert.equal((await f.runtime.publish(request(b),{windowFocused:true})).code,'DISPLAY_SESSION_BLOCKED');assert.equal(f.calls.length,count);
 generation=2;f.gateway.call=async(id,name,a)=>{f.calls.push(a);return {accepted:true,display_only:true,recognition_state:'unknown',generation:a.generation,sequence:a.sequence};};
 assert.equal((await f.runtime.publish({...request(b),composerRevision:2},{windowFocused:true})).accepted,true);
 assert.deepEqual(f.calls.slice(count).map(a=>[a.generation,a.sequence]),[[2,1],[2,2]]);await f.runtime.disable();
});
