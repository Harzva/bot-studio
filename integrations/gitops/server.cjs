'use strict';
const http = require('node:http');
const crypto = require('node:crypto');
const {EventError,repositoriesSet,normalizeGithubEvent,normalizeRelayEvent}=require('./events.cjs');
function fixedEqual(a,b) { return crypto.timingSafeEqual(crypto.createHash('sha256').update(a).digest(),crypto.createHash('sha256').update(b).digest()); }
function limit(value,fallback,min,max) { if(value===undefined)return fallback;if(!Number.isInteger(value)||value<min||value>max)throw new Error('invalid_gitops_limit');return value; }
function createGitOpsServer(options={}) {
  const {secret='',token='',deliver,host='127.0.0.1',port=0}=options;
  if(typeof secret!=='string'||typeof token!=='string'||(!secret&&!token)||/[\r\n]/.test(token)||typeof deliver!=='function')throw new Error('invalid_gitops_configuration');
  if(typeof host!=='string'||!host||!Number.isInteger(port)||port<0||port>65535)throw new Error('invalid_gitops_address');
  const repositories=repositoriesSet(options.repositories);
  const maxBodyBytes=limit(options.maxBodyBytes,256*1024,128,2*1024*1024), bodyTimeoutMs=limit(options.bodyTimeoutMs,5000,20,60000);
  const deliveryTimeoutMs=limit(options.deliveryTimeoutMs,20000,20,120000);
  const maxConcurrency=limit(options.maxConcurrency,2,1,32),maxQueue=limit(options.maxQueue,16,0,256),maxReceipts=limit(options.maxReceipts,1000,1,100000);
  const receipts=new Map(), inflight=new Map(),queue=[];
  let active=0,pendingRequests=0,draining=false,state='idle',listenPromise=null,closePromise=null,lastError=null;
  const counters={accepted:0,duplicates:0,rejected:0,unknown:0,filtered:0};
  const server=http.createServer(handler); server.requestTimeout=bodyTimeoutMs+1000;server.headersTimeout=bodyTimeoutMs+1000;
  server.on('error',error=>{lastError=/^[A-Z0-9_]+$/.test(error.code||'')?error.code:'server_error';});
  function reply(res,status,body) {if(res.writableEnded||res.destroyed)return;res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','Connection':'close'});res.end(JSON.stringify(body));}
  function failure(res,error) {counters.rejected++;reply(res,error.status||503,{ok:false,error:error.code||'delivery_unconfirmed'});}
  function readBody(req) {return new Promise((resolve,reject)=>{
    let chunks=[],size=0,done=false;
    const timer=setTimeout(()=>finish(new EventError('body_timeout',408)),bodyTimeoutMs);timer.unref();
    function finish(error,result){if(done)return;done=true;clearTimeout(timer);req.off('data',data);req.off('end',end);req.off('aborted',aborted);req.off('error',errored);if(error){req.resume();reject(error);}else resolve(result);}
    function data(chunk){size+=chunk.length;if(size>maxBodyBytes)finish(new EventError('body_too_large',413));else chunks.push(chunk);}
    function end(){finish(null,Buffer.concat(chunks));}function aborted(){finish(new EventError('request_aborted',400));}function errored(){finish(new EventError('request_read_failed',400));}
    const length=req.headers['content-length'];if(length!==undefined&&(!/^\d+$/.test(length)||Number(length)>maxBodyBytes)){finish(new EventError('body_too_large',413));return;}
    req.on('data',data);req.on('end',end);req.on('aborted',aborted);req.on('error',errored);
  });}
  function remember(id,value){receipts.set(id,value);while(receipts.size>maxReceipts)receipts.delete(receipts.keys().next().value);}
  function fingerprint(event) {
    return crypto.createHash('sha256').update(JSON.stringify({repository:event.repository,event:event.event,action:event.action,text:event.text})).digest('hex');
  }
  function finishUnknown(task,error='delivery_unconfirmed') {
    if(task.terminal)return;
    task.terminal=true;counters.unknown++;
    task.resolve({status:503,body:{ok:false,error}});
  }
  function pump(){
    while((state==='listening'||(state==='closing'&&draining))&&active<maxConcurrency&&queue.length){
      const task=queue.shift();active++;task.running=true;
      Promise.resolve().then(()=>deliver({...task.event,signal:task.controller.signal})).then(result=>{
        if(task.terminal)return;
        const sdkConfirmed=result&&result.provider!=='feishu-webhook'&&result.ok===true&&['sent','accepted'].includes(result.status)&&typeof result.messageId==='string'&&result.messageId.trim().length>0;
        const webhookConfirmed=result&&result.ok===true&&result.status==='accepted'&&result.provider==='feishu-webhook'&&result.providerAcknowledged===true&&result.receiptId===task.event.requestId;
        if(task.controller.signal.aborted||(!sdkConfirmed&&!webhookConfirmed)){finishUnknown(task);return;}
        task.terminal=true;
        const receipt={ok:true,requestId:task.event.requestId,duplicate:result.duplicate===true,outcome:webhookConfirmed?'provider_accepted':'message_accepted'};
        remember(task.event.requestId,{body:receipt,fingerprint:task.fingerprint});counters.accepted++;
        task.resolve({status:200,body:receipt});
      },()=>finishUnknown(task)).finally(()=>{
        clearTimeout(task.timer);active--;
        if(inflight.get(task.event.requestId)===task)inflight.delete(task.event.requestId);
        task.done();pump();
      });
    }
  }
  function enqueue(event){
    const digest=fingerprint(event),receipt=receipts.get(event.requestId),pending=inflight.get(event.requestId);
    if((receipt&&receipt.fingerprint!==digest)||(pending&&pending.fingerprint!==digest))return Promise.resolve({status:409,body:{ok:false,error:'delivery_payload_conflict'}});
    if(receipt){counters.duplicates++;return Promise.resolve({status:200,body:{...receipt.body,duplicate:true}});}
    if(pending)return Promise.resolve({status:503,body:{ok:false,error:'delivery_in_progress'}});
    if(active>=maxConcurrency&&queue.length>=maxQueue)return Promise.resolve({status:503,body:{ok:false,error:'queue_full'}});
    return new Promise(resolve=>{
      let done;const completion=new Promise(r=>{done=r;});
      const task={event,fingerprint:digest,resolve,controller:new AbortController(),running:false,terminal:false,done,completion};
      task.timer=setTimeout(()=>{
        task.controller.abort();finishUnknown(task,'delivery_timeout');
        if(!task.running){const index=queue.indexOf(task);if(index>=0)queue.splice(index,1);inflight.delete(event.requestId);task.done();}
      },deliveryTimeoutMs);task.timer.unref();
      inflight.set(event.requestId,task);queue.push(task);pump();
    });
  }
  async function handler(req,res){
    if(req.method==='GET'&&req.url==='/health'){reply(res,200,{ok:state==='listening',state,active,queued:queue.length});return;}
    if(pendingRequests>=maxConcurrency+maxQueue+8){failure(res,new EventError('request_capacity_full',503));return;}
    pendingRequests++;let released=false;const release=()=>{if(!released){released=true;pendingRequests--;}};res.once('finish',release);res.once('close',release);
    if(req.url!=='/github'&&req.url!=='/relay'){failure(res,new EventError('not_found',404));return;}
    if(req.method!=='POST'){failure(res,new EventError('method_not_allowed',405));return;}
    if(state!=='listening'){failure(res,new EventError('server_closing',503));return;}
    if(!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type']||'')||!['identity',''].includes(req.headers['content-encoding']||'')){failure(res,new EventError('unsupported_content_type',415));return;}
    if(req.url==='/relay'&&(!token||!fixedEqual(req.headers.authorization||'','Bearer '+token))){failure(res,new EventError(token?'invalid_authentication':'route_not_configured',token?401:503));return;}
    if(req.url==='/github'&&!secret){failure(res,new EventError('route_not_configured',503));return;}
    try{
      const raw=await readBody(req);
      if(req.url==='/github'){
        const signature=req.headers['x-hub-signature-256']||'',valid=/^sha256=[a-f\d]{64}$/i.test(signature);
        const supplied=valid?Buffer.from(signature.slice(7),'hex'):Buffer.alloc(32);
        const expected=crypto.createHmac('sha256',secret).update(raw).digest();
        if(!crypto.timingSafeEqual(supplied,expected)||!valid)throw new EventError('invalid_authentication',401);
      }
      let payload;try{payload=JSON.parse(raw.toString('utf8'));}catch{throw new EventError('invalid_json');}
      if(!payload||typeof payload!=='object'||Array.isArray(payload))throw new EventError('invalid_payload');
      const event=req.url==='/github'?normalizeGithubEvent(payload,{event:req.headers['x-github-event'],deliveryId:req.headers['x-github-delivery'],repositories}):normalizeRelayEvent(payload,{deliveryId:req.headers['x-github-delivery'],repositories});
      if(!event){counters.filtered++;reply(res,200,{ok:true,filtered:true});return;}
      if(state!=='listening')throw new EventError('server_closing',503);
      const result=await enqueue(event);reply(res,result.status,result.body);
    }catch(error){failure(res,error instanceof EventError?error:new EventError('request_processing_failed',503));}
  }
  async function listen(){
    if(state==='listening')return location();if(listenPromise)return listenPromise;if(state==='closing'||inflight.size)throw new Error('gitops_server_busy');
    state='starting';lastError=null;
    listenPromise=new Promise((resolve,reject)=>{
      function error(e){server.off('listening',ready);state='idle';lastError=e.code||'listen_failed';reject(new Error(lastError));}
      function ready(){server.off('error',error);state='listening';resolve(location());}
      server.once('error',error);server.once('listening',ready);server.listen(port,host);
    });
    try{return await listenPromise;}finally{listenPromise=null;}
  }
  function location(){const addr=server.address();return addr&&typeof addr==='object'?{host:addr.address,port:addr.port,url:'http://'+(addr.address.includes(':')?'['+addr.address+']':addr.address)+':'+addr.port}:null;}
  function close({drain=true,timeoutMs=5000}={}){
    if(closePromise)return closePromise;limit(timeoutMs,5000,0,60000);
    closePromise=(async()=>{
      if(listenPromise)await listenPromise.catch(()=>{});state='closing';draining=drain;pump();
      const closed=new Promise(resolve=>{if(!server.listening){resolve();return;}server.close(()=>resolve());server.closeIdleConnections();});
      const tasks=[...inflight.values()];let timer;
      const deadline=new Promise(resolve=>{timer=setTimeout(resolve,drain?timeoutMs:0);});
      await Promise.race([Promise.all(tasks.map(t=>t.completion)),deadline]);clearTimeout(timer);
      draining=false;for(const task of inflight.values()){clearTimeout(task.timer);task.controller.abort();finishUnknown(task,'server_closing');if(!task.running){task.done();inflight.delete(task.event.requestId);}}
      queue.length=0;server.closeAllConnections();await closed;state='closed';
    })().finally(()=>{closePromise=null;});return closePromise;
  }
  return {listen,address:()=>server.address(),close,status:()=>({state,active,pendingRequests,queued:queue.length,receipts:receipts.size,...counters,lastError})};
}
module.exports={createGitOpsServer};
