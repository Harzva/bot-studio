'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, getEventListeners } = require('node:events');
const { PassThrough } = require('node:stream');
const { createElectronCaptureFetch, fetchDesktopCapture } = require('../src/desktop-capture-download');
function fixture() {
  const requests = [];
  const fetch = createElectronCaptureFetch({request(options) {
    const req = new EventEmitter(); req.options = options; req.aborts = 0; req.followed = 0;
    req.end = () => { req.sent = true; };
    req.abort = () => { req.aborts++; req.emit('abort'); req.emit('error', Error('cancelled')); req.emit('close'); };
    req.followRedirect = () => { req.followed++; };
    requests.push(req); return req;
  }});
  const respond = (request, status = 200, headers = {}) => {
    const response = new PassThrough(); response.statusCode = status; response.headers = headers; request.emit('response', response); return response;
  };
  return {fetch,requests,respond};
}
function assertClean(request, signal) {
  for (const event of ['finish','redirect','response','error','close']) assert.equal(request.listenerCount(event),0,event+' listener released');
  if(signal) assert.equal(getEventListeners(signal,'abort').length,0,'AbortSignal listener released');
}
test('real redirect status and destination return without following or inheriting credentials',async()=>{
  const f=fixture(),controller=new AbortController();
  const pending=f.fetch('https://github.com/openbot/asset',{redirect:'manual',signal:controller.signal,headers:{cookie:'secret',authorization:'Bearer secret'},credentials:'include'});
  const req=f.requests[0];assert.deepEqual(req.options,{url:'https://github.com/openbot/asset',method:'GET',redirect:'manual',credentials:'omit',useSessionCookies:false,cache:'no-store',referrerPolicy:'no-referrer'});
  req.emit('redirect',302,'GET','https://release-assets.githubusercontent.com/real',{'x-origin':['real'],'set-cookie':['do-not-reuse']});
  const result=await pending;assert.equal(result.status,302);assert.equal(result.headers.get('location'),'https://release-assets.githubusercontent.com/real');assert.equal(result.headers.get('x-origin'),'real');assert.equal(result.body,null);assert.equal(req.followed,0);assert.equal(req.aborts,1);assertClean(req,controller.signal);
});
test('terminal response streams actual bytes and status with bounded transport cleanup',async()=>{
  const f=fixture(),controller=new AbortController(),pending=f.fetch('https://github.com/asset',{signal:controller.signal}),req=f.requests[0];
  const incoming=f.respond(req,206,{'content-type':['application/octet-stream'],'content-length':['6']});const result=await pending;
  assert.equal(result.status,206);assert.equal(result.headers.get('content-length'),'6');
  const reading=result.arrayBuffer();incoming.write(Buffer.from('abc'));incoming.end(Buffer.from('def'));assert.equal(Buffer.from(await reading).toString(),'abcdef');req.emit('close');assert.equal(req.aborts,0);assertClean(req,controller.signal);
});
test('abort before request creation and before response headers rejects and releases listeners',async()=>{
  const f=fixture(),before=new AbortController();before.abort();await assert.rejects(f.fetch('https://github.com/a',{signal:before.signal}),{name:'AbortError'});assert.equal(f.requests.length,0);
  const controller=new AbortController(),pending=f.fetch('https://github.com/a',{signal:controller.signal}),req=f.requests[0],rejected=assert.rejects(pending,{name:'AbortError'});
  controller.abort();await rejected;assert.equal(req.aborts,1);assertClean(req,controller.signal);
});
test('abort after headers interrupts streamed response and closes request',async()=>{
  const f=fixture(),controller=new AbortController(),pending=f.fetch('https://github.com/a',{signal:controller.signal}),req=f.requests[0];f.respond(req);const result=await pending;
  const reading=result.arrayBuffer(),rejected=assert.rejects(reading,{name:'AbortError'});controller.abort();await rejected;assert.equal(req.aborts,1);assertClean(req,controller.signal);
});
test('reader cancellation aborts native request and removes abort listener',async()=>{
  const f=fixture(),controller=new AbortController(),pending=f.fetch('https://github.com/a',{signal:controller.signal}),req=f.requests[0];f.respond(req);const result=await pending;
  await result.body.getReader().cancel();assert.equal(req.aborts,1);assertClean(req,controller.signal);
});
test('connection error and early close before headers reject without hanging',async()=>{
  for(const event of ['error','close']){
    const f=fixture(),controller=new AbortController(),pending=f.fetch('https://github.com/a',{signal:controller.signal}),req=f.requests[0],rejected=assert.rejects(pending,/broken|closed before completion/);
    req.emit(event,Error('broken'));await rejected;assertClean(req,controller.signal);
  }
});
test('request or response early close and response errors interrupt body reads',async()=>{
  for(const event of ['request-close','response-close','response-error','response-aborted']){
    const f=fixture(),controller=new AbortController(),pending=f.fetch('https://github.com/a',{signal:controller.signal}),req=f.requests[0],incoming=f.respond(req);const result=await pending;
    const reading=result.arrayBuffer(),rejected=assert.rejects(reading,/closed before completion|broken response|aborted before completion/);
    if(event==='request-close')req.emit('close');
    if(event==='response-close')incoming.destroy();
    if(event==='response-error')incoming.destroy(Error('broken response'));
    if(event==='response-aborted')incoming.emit('aborted');
    await rejected;assertClean(req,controller.signal);
  }
});
test('Node fallback always omits credentials while preserving manager manual redirects and signal',async t=>{
  if(process.versions.electron)return;
  const original=globalThis.fetch;t.after(()=>{globalThis.fetch=original;});const controller=new AbortController();let observed;
  globalThis.fetch=async(input,init)=>{observed={input,init};return new Response('actual body',{status:201});};
  const response=await fetchDesktopCapture('https://github.com/a',{signal:controller.signal,redirect:'manual',credentials:'include'});
  assert.equal(response.status,201);assert.equal(observed.init.credentials,'omit');assert.equal(observed.init.redirect,'manual');assert.equal(observed.init.signal,controller.signal);
});

test('Electron finish then request close before redirect preserves the true 302 for manager validation',async()=>{
  const f=fixture(),controller=new AbortController(),pending=f.fetch('https://github.com/a',{signal:controller.signal}),req=f.requests[0];
  req.emit('finish');req.emit('close');assert.equal(req.aborts,0);
  req.emit('redirect',302,'GET','https://release-assets.githubusercontent.com/pinned',{});
  const result=await pending;assert.equal(result.status,302);assert.equal(result.headers.get('location'),'https://release-assets.githubusercontent.com/pinned');assert.equal(req.followed,0);assert.equal(req.aborts,1);assertClean(req,controller.signal);
});
test('Electron write-side close before response keeps streaming until actual response end',async()=>{
  const f=fixture(),controller=new AbortController(),pending=f.fetch('https://github.com/a',{signal:controller.signal}),req=f.requests[0];
  req.emit('finish');req.emit('close');const incoming=f.respond(req,200,{'content-length':['6']}),result=await pending;
  const reading=result.arrayBuffer();incoming.write(Buffer.from('abc'));incoming.end(Buffer.from('def'));
  assert.equal(Buffer.from(await reading).toString(),'abcdef');assert.equal(req.aborts,0);assertClean(req,controller.signal);
});
test('write-side finish/close does not hide a subsequent truncated response or connection error',async()=>{
  for(const phase of ['headers-error','body-close','body-aborted']){
    const f=fixture(),controller=new AbortController(),pending=f.fetch('https://github.com/a',{signal:controller.signal}),req=f.requests[0];
    req.emit('finish');req.emit('close');
    if(phase==='headers-error'){const rejected=assert.rejects(pending,/header connection failure/);req.emit('error',Error('header connection failure'));await rejected;}
    else {
      const incoming=f.respond(req,200,{'content-length':['6']}),result=await pending;
      const reading=result.arrayBuffer(),rejected=assert.rejects(reading,/closed before completion|aborted before completion/);incoming.write(Buffer.from('abc'));
      if(phase==='body-close')incoming.destroy();else incoming.emit('aborted');await rejected;
    }
    assert.equal(req.aborts,1);assertClean(req,controller.signal);
  }
});
test('AbortSignal still terminates header wait after Electron write-side close',async()=>{
  const f=fixture(),controller=new AbortController(),pending=f.fetch('https://github.com/a',{signal:controller.signal}),req=f.requests[0],rejected=assert.rejects(pending,{name:'AbortError'});
  req.emit('finish');req.emit('close');controller.abort();await rejected;assert.equal(req.aborts,1);assertClean(req,controller.signal);
});
