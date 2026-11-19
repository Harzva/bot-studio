'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../renderer/openbot-reply-speech.js'), 'utf8');
const deferred = () => { let resolve, reject; const promise = new Promise((a,b) => {resolve=a;reject=b;}); return {promise,resolve,reject}; };
const tick = async () => { await Promise.resolve(); await Promise.resolve(); };
function harness(overrides={}) {
  const listeners = new Map(), windowListeners = new Map(), calls=[], renders=[];
  const message={id:'reply-1',role:'bot',text:'完成的答复'};
  let ctx={botId:'alpha',botName:'Alpha',view:'chat',botMode:'all',visible:true,messages:[message]};
  let changed, visibility, unsubscriptions=0, destroyed=0;
  const status=(revision,state='idle')=>({available:true,revision,state,ownerId:'alpha'});
  const bridge={platform:'darwin',replySpeechStatus:()=>Promise.resolve({status:status(1)}),
    speakReply:request=>{calls.push(['speak',request]);return Promise.resolve({ok:true,status:status(3,'speaking')});},
    stopReplySpeech:()=>{calls.push(['stop']);return Promise.resolve({ok:true,status:status(4)});},
    onReplySpeechChanged:fn=>{changed=fn;return ()=>{unsubscriptions++;};},
    onWindowVisibility:fn=>{visibility=fn;return ()=>{unsubscriptions++;};},...overrides.bridge};
  const document={hidden:false,addEventListener:(k,fn)=>listeners.set(k,fn),removeEventListener:(k)=>listeners.delete(k)};
  const window={addEventListener:(k,fn)=>windowListeners.set(k,fn),removeEventListener:k=>windowListeners.delete(k),
    OpenBotReplySpeechView:{create:()=>({render:(s,name)=>renders.push({...s,name}),destroy:()=>destroyed++})}};
  vm.runInNewContext(source,{window,document,Promise,Number,JSON,String});
  const controller=window.OpenBotReplySpeech.create({bridge,getContext:()=>ctx,flush:overrides.flush||(()=>Promise.resolve({ok:true})),mount:{}});
  const node={dataset:{chatIndex:'0',chatBotId:'alpha'}};
  return {controller,message,node,calls,renders,document,listeners,windowListeners,api:window.OpenBotReplySpeech,status,
    setContext:next=>{ctx={...ctx,...next};},getContext:()=>ctx,emit:s=>changed(s),hideWindow:()=>visibility(false),
    get unsubscriptions(){return unsubscriptions;},get destroyed(){return destroyed;}};
}
test('initialization and status changes never autoplay',async()=>{
  const h=harness();await tick();h.emit(h.status(2,'idle'));h.controller.syncContext();
  assert.equal(h.calls.length,0);assert.equal(h.api.available(),true);
});
test('only persisted completed bot replies in the current personal chat can be read',async()=>{
  const h=harness();await tick();
  for(const patch of [{role:'user'},{streaming:true},{stopped:true},{error:true},{kind:'task'},{kind:'tool'},{kind:'error'},{text:'  '}]){
    const m={...h.message,...patch};h.setContext({messages:[m]});assert.equal(await h.controller.speak(m,h.node),false);
  }
  h.setContext({messages:[h.message],botMode:'space'});assert.equal(await h.controller.speak(h.message,h.node),false);
  h.setContext({botMode:'all'});assert.equal(await h.controller.speak({...h.message},h.node),false);
  assert.equal(await h.controller.speak(h.message,{dataset:{chatIndex:'0',chatBotId:'beta'}}),false);
  assert.equal(h.calls.length,0);assert.equal(await h.controller.speak(h.message,h.node),true);
  assert.equal(h.calls[0][1].expectedText,h.message.text);
});
test('failed flush does not call speech host',async()=>{
  const h=harness({flush:()=>Promise.resolve({ok:false})});await tick();
  assert.equal(await h.controller.speak(h.message,h.node),false);assert.equal(h.calls.length,0);
  assert.equal(h.renders.at(-1).errorCode,'speech-save-failed');
});
test('context switch during delayed flush cancels pending speech',async()=>{
  const saved=deferred(),h=harness({flush:()=>saved.promise});await tick();
  const reading=h.controller.speak(h.message,h.node);h.setContext({botId:'beta'});h.controller.syncContext();
  saved.resolve({ok:true});assert.equal(await reading,false);assert.deepEqual(h.calls.map(c=>c[0]),['stop']);
});
test('stop before delayed initial status cancels pending start',async()=>{
  const initial=deferred(),saved=deferred();
  const h=harness({flush:()=>saved.promise,bridge:{replySpeechStatus:()=>initial.promise}});
  const reading=h.controller.speak(h.message,h.node);await h.controller.stop();
  initial.resolve({status:h.status(1,'speaking')});saved.resolve({ok:true});await tick();
  assert.equal(await reading,false);assert.equal(h.controller.isActive(),false);
  assert.equal(h.renders.at(-1).revision,4);assert.deepEqual(h.calls.map(c=>c[0]),['stop']);
});
test('old event revisions cannot overwrite newer speaking or stopped state',async()=>{
  const h=harness();await tick();h.emit(h.status(8,'speaking'));h.emit(h.status(7));
  assert.equal(h.controller.isActive(),true);assert.equal(h.renders.at(-1).revision,8);
  h.emit(h.status(9));h.emit(h.status(8,'speaking'));assert.equal(h.controller.isActive(),false);
});
test('navigation and document/window hiding stop speech',async()=>{
  const h=harness();await tick();h.emit(h.status(2,'speaking'));h.setContext({view:'board'});h.controller.syncContext();
  h.document.hidden=true;h.listeners.get('visibilitychange')();h.hideWindow();h.windowListeners.get('beforeunload')();
  await tick();assert.deepEqual(h.calls.map(c=>c[0]),['stop','stop','stop','stop']);
});
test('destroy stops, unsubscribes, removes listeners, and ignores late events',async()=>{
  const h=harness();await tick();h.controller.destroy();const count=h.renders.length;
  h.emit(h.status(99,'speaking'));await tick();
  assert.equal(h.unsubscriptions,2);assert.equal(h.destroyed,1);assert.equal(h.listeners.size,0);
  assert.equal(h.windowListeners.size,0);assert.equal(h.renders.length,count);assert.equal(h.calls.at(-1)[0],'stop');
});
test('unsupported platforms never query status, subscribe or speak',async()=>{
  const h=harness({bridge:{platform:'linux',replySpeechStatus:()=>{throw Error('unexpected status');},onReplySpeechChanged:()=>{throw Error('unexpected subscribe');}}});
  await tick();assert.equal(h.api.available(),false);assert.equal(await h.controller.speak(h.message,h.node),false);assert.equal(h.calls.length,0);
});
test('rejected flush leaves host idle and reports failure',async()=>{
  const h=harness({flush:()=>Promise.reject(Error('disk unavailable'))});await tick();
  assert.equal(await h.controller.speak(h.message,h.node),false);assert.equal(h.calls.length,0);
  assert.equal(h.renders.at(-1).state,'error');
});
test('reply changed while flush is pending is never sent to speech host',async()=>{
  const saved=deferred(),h=harness({flush:()=>saved.promise});await tick();
  const reading=h.controller.speak(h.message,h.node);
  h.setContext({messages:[{...h.message,text:'replacement reply'}]});h.controller.syncContext();saved.resolve({ok:true});
  assert.equal(await reading,false);assert.deepEqual(h.calls.map(c=>c[0]),['stop']);
});
test('replacement flush failure keeps the old speaking reply active with an error',async()=>{
  let flushes=0;
  const h=harness({flush:()=>Promise.resolve({ok:++flushes===1})});await tick();
  assert.equal(await h.controller.speak(h.message,h.node),true);
  const replacement={id:'reply-2',role:'bot',text:'另一条答复'};
  h.setContext({messages:[h.message,replacement]});
  assert.equal(await h.controller.speak(replacement,{dataset:{chatIndex:'1',chatBotId:'alpha'}}),false);
  assert.equal(h.controller.isActive(),true);
  assert.equal(h.renders.at(-1).state,'speaking');
  assert.equal(h.renders.at(-1).errorCode,'speech-save-failed');
  assert.equal(h.calls.filter(call=>call[0]==='speak').length,1);
});
test('host rejection of a replacement preserves the old speaking status and error',async()=>{
  let starts=0;
  const h=harness({bridge:{speakReply:()=>Promise.resolve(++starts===1
    ? {ok:true,status:{available:true,revision:3,state:'speaking',ownerId:'alpha'}}
    : {ok:false,code:'speech-message-changed',status:{available:true,revision:3,state:'speaking',ownerId:'alpha'}})}});
  await tick();assert.equal(await h.controller.speak(h.message,h.node),true);
  const replacement={id:'reply-2',role:'bot',text:'另一条答复'};
  h.setContext({messages:[h.message,replacement]});
  assert.equal(await h.controller.speak(replacement,{dataset:{chatIndex:'1',chatBotId:'alpha'}}),false);
  assert.equal(h.controller.isActive(),true);assert.equal(h.renders.at(-1).state,'speaking');
  assert.equal(h.renders.at(-1).errorCode,'speech-message-changed');
});
test('delayed stop response with an old revision cannot overwrite a newer speech start',async()=>{
  const stopped=deferred();let starts=0;
  const h=harness({bridge:{
    stopReplySpeech:()=>stopped.promise,
    speakReply:()=>Promise.resolve({ok:true,status:{available:true,revision:++starts===1?3:6,state:'speaking',ownerId:'alpha'}})
  }});await tick();assert.equal(await h.controller.speak(h.message,h.node),true);
  const stopping=h.controller.stop();
  const replacement={id:'reply-2',role:'bot',text:'另一条答复'};h.setContext({messages:[h.message,replacement]});
  assert.equal(await h.controller.speak(replacement,{dataset:{chatIndex:'1',chatBotId:'alpha'}}),true);
  stopped.resolve({ok:true,status:h.status(4)});assert.equal(await stopping,true);
  assert.equal(h.controller.isActive(),true);assert.equal(h.renders.at(-1).state,'speaking');
  assert.equal(h.renders.at(-1).revision,6);
});

test('completed tool-run natural language replies are readable only on explicit action',async()=>{
  const h=harness();await tick();
  const reply={id:'tool-run-final',role:'bot',kind:'tool-run',text:'操作已完成，以下是结果。'};
  h.setContext({messages:[reply]});h.controller.syncContext();
  assert.equal(h.api.readable(reply),true);
  assert.equal(h.calls.length,0,'rendering a tool-run result never triggers speech or execution');
  assert.equal(await h.controller.speak(reply,h.node),true);
  assert.deepEqual(h.calls.map(call=>call[0]),['speak']);
  assert.equal(h.calls[0][1].expectedText,reply.text);
  assert.equal(h.calls[0][1].messageId,reply.id);
});

test('late stop failure does not add an error to newer playback', async () => {
  const stopped = deferred();
  const h = harness({ bridge: { stopReplySpeech: () => stopped.promise } });
  await tick();
  h.emit(h.status(2, 'speaking'));
  const stopping = h.controller.stop();
  assert.equal(await h.controller.speak(h.message, h.node), true);
  stopped.reject(new Error('owned stop connection failure'));
  assert.equal(await stopping, false);
  assert.equal(h.renders.at(-1).revision, 3);
  assert.equal(h.renders.at(-1).errorCode, undefined);
});

test('a synchronous stop transport failure has a recoverable receipt', async () => {
  const h = harness({ bridge: { stopReplySpeech() { throw new Error('owned bridge unavailable'); } } });
  await tick();
  h.emit(h.status(2, 'speaking'));
  assert.equal(await h.controller.stop(), false);
  assert.equal(h.renders.at(-1).errorCode, 'speech-stop-failed');
});

test('a healthy host update outlives a rejected initial status read', async () => {
  const loading = deferred();
  const h = harness({ bridge: { replySpeechStatus: () => loading.promise } });
  h.emit(h.status(2));
  loading.reject(new Error('owned transport'));
  await tick();
  assert.equal(h.api.available(), true);
});

test('changing chats while idle does not issue a stop request', async () => {
  const h = harness();
  await tick();
  h.setContext({ botId: 'other' });
  h.controller.syncContext();
  assert.deepEqual(h.calls, []);
});
