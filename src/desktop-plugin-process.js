'use strict';

const path = require('node:path');
const crypto = require('node:crypto');
const { fork } = require('node:child_process');
const { fileURLToPath } = require('node:url');
const { resolveDshRuntimeModule } = require('./dsh-module');
const { canonical, digest, plain, fields, validateManifest, validateValue } = require('./desktop-plugin-contract');
const failure = (message, code = 'DESKTOP_PLUGIN_PROCESS') => Object.assign(new Error(message), { code });
const deferred = () => { let resolve, reject; const promise = new Promise((a,b) => { resolve=a;reject=b; }); promise.catch(()=>{}); return { promise, resolve, reject }; };
async function bounded(promise, ms, label) {
  let timer; try { return await Promise.race([promise, new Promise((_, reject) => { timer=setTimeout(()=>reject(failure(label, 'DESKTOP_PLUGIN_TIMEOUT')), ms); })]); } finally { clearTimeout(timer); }
}

/** Host-only construction. Caller must provide a store-verified record and a
 * synchronous epoch/approval fence. Contexts never come from the plugin. Broker
 * methods validate data and register every physical resource with own(). */
function launchDesktopPlugin({ record, epoch, broker = {}, isCurrent, execPath = process.execPath,
  startupMs = 10000, shutdownMs = 2000, onFailure = () => {} } = {}) {
  const manifest = validateManifest(record?.release?.manifest);
  if (!Number.isSafeInteger(epoch) || epoch < 0 || typeof isCurrent !== 'function' || !path.isAbsolute(record?.receipt?.bundlePath || '') || !path.isAbsolute(execPath)) throw failure('Invalid host process configuration');
  for (const ms of [startupMs, shutdownMs]) if (!Number.isSafeInteger(ms) || ms < 20 || ms > 30000) throw failure('Invalid process deadline');
  const commands = new Map(Object.values(manifest.contributions).flat().map(c => [c.id,c]));
  for (const [name, spec] of Object.entries(broker)) {
    if (!spec || typeof spec.invoke !== 'function' || typeof spec.capability !== 'string' || !spec.input || !spec.output || !/^[a-z][a-z0-9.-]*$/.test(name)) throw failure('Invalid host broker registration');
  }
  const session = crypto.randomUUID(), calls = new Map(), work = new Set(), resources = new Set();
  const ready = deferred(), exited = deferred(), ack = deferred();
  let phase='starting', stopPromise, fault, outputBytes=0, groupClosed=false;
  const env = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8', ELECTRON_RUN_AS_NODE: '1' };
  // Explicitly omit parent credentials, NODE_OPTIONS, NODE_PATH and CLI homes.
  // The pinned plain-Node child cannot read Electron's virtual ASAR filesystem.
  const workerPath = fileURLToPath(resolveDshRuntimeModule(path.join(__dirname, 'desktop-plugin-worker.js')));
  const child = fork(workerPath, [], {
    execPath, execArgv: ['--no-addons','--max-old-space-size=192'], env,
    cwd: record.receipt.bundlePath, detached: process.platform !== 'win32',
    serialization: 'json', stdio: ['ignore','pipe','pipe','ipc']
  });
  const live = () => phase === 'ready' && isCurrent();
  function send(type, body={}) {
    const value={v:1,session,epoch,type,...body};canonical(value);
    if (!child.connected) throw failure('Plugin IPC is closed');
    child.send(value, error => { if(error && phase !== 'stopping' && phase !== 'stopped') crash(error); });
  }
  function cancelCalls(error) {
    for(const c of calls.values()){c.abort.abort(error);clearTimeout(c.timer);c.signal?.removeEventListener('abort',c.cancel);c.reject(error);} calls.clear();
  }
  function signal(sig) {
    // Only the process group created by this exact fork is signalled. No search
    // by executable name and no signal to the desktop host or another plugin.
    if(!Number.isSafeInteger(child.pid))return;
    try { process.platform === 'win32' ? child.kill(sig) : process.kill(-child.pid,sig); }
    catch(e){if(e.code!=='ESRCH')throw e;}
  }
  function crash(error) {
    if (fault || phase==='stopping' || phase==='stopped') return;
    fault=error; ready.reject(error);
    try { onFailure({id:manifest.id,epoch,error}); } catch {}
    stop(error).catch(()=>{});
  }
  async function stop(reason = failure('Plugin stopped','DESKTOP_PLUGIN_CANCELLED')) {
    if(stopPromise)return stopPromise;
    phase='stopping'; ready.reject(reason);cancelCalls(reason);
    stopPromise=(async()=>{
      if(child.connected){try{send('close');}catch{}}
      // A close acknowledgement is not a reaped process. On macOS, signalling
      // a group containing only an unreaped zombie returns EPERM (even for our
      // own child). Wait for the child exit event before killing descendants;
      // an unresponsive child still follows the bounded escalation below.
      let reaped=false;
      try{await bounded(exited.promise,shutdownMs,'Plugin shutdown timed out');reaped=true;}catch{}
      // Kill any plugin-spawned descendants even if the plugin itself exited.
      if(!groupClosed){
        if(!reaped){
          signal('SIGTERM');
          try{await bounded(exited.promise,shutdownMs,'Plugin did not exit');}catch{signal('SIGKILL');await bounded(exited.promise,shutdownMs,'Plugin could not be killed');}
        }
        signal('SIGKILL');groupClosed=true;
      }
      const errors=[];
      // Pending broker handlers must observe AbortSignal. A handler that ignores
      // cancellation prevents a clean shutdown receipt; never claim success.
      try{await bounded(Promise.allSettled([...work]),shutdownMs,'Host broker did not drain');}catch(e){errors.push(e);}
      const closing=[...resources].map(r=>r.close());
      const results=await bounded(Promise.allSettled(closing),shutdownMs,'Plugin resources did not close');
      for(const r of results)if(r.status==='rejected')errors.push(r.reason);
      if(errors.length)throw new AggregateError(errors,'Plugin cleanup incomplete');phase='stopped';
      return {closed:true,pid:child.pid};
    })();stopPromise.catch(()=>{stopPromise=null;});return stopPromise;
  }
  async function hostCall(m) {
    fields(m,['v','session','epoch','type','id','call','service','input']);
    const c=calls.get(m.call),spec=broker[m.service];
    if(typeof m.id!=='string'||m.id.length>100)throw failure('Invalid broker request');
    if(c){if(c.requests.has(m.id)||c.requests.size>=256)throw failure('Duplicate or excessive broker requests');c.requests.add(m.id);}
    let ok=true,value;
    try {
      if(!live()||!c||c.abort.signal.aborted||!spec||!manifest.capabilities.includes(spec.capability)||!c.capabilities.includes(spec.capability))throw failure('Broker capability denied','DESKTOP_PLUGIN_DENIED');
      const input=validateValue(spec.input,m.input);
      c.guard();
      const context=Object.freeze({scope:c.scope,signal:c.abort.signal,pluginId:manifest.id,epoch,
        contributionId:c.contribution,releaseDigest:digest(record.release),
        // Independent copy for trusted adapters. The child can neither supply
        // nor mutate the original approved arguments or claim state.
        approvedInput:JSON.parse(c.approvedInput),
        claimApprovedInput(args){
          context.assertCurrent();
          if(c.claimed||canonical(args)!==c.approvedInput)throw failure('Broker request differs from approval or was already claimed','DESKTOP_PLUGIN_DENIED');
          c.claimed=true;
        },
        assertCurrent(){if(!live()||c.abort.signal.aborted||calls.get(m.call)!==c)throw failure('Broker invocation revoked','DESKTOP_PLUGIN_CANCELLED');c.guard();},
        own(close,{busy=()=>true}={}){
          if(typeof close!=='function'||typeof busy!=='function')throw failure('Resource cleanup and busy check are required');
          const r={promise:null,busy,close(){if(!this.promise)this.promise=Promise.resolve().then(close).then(()=>resources.delete(this),error=>{this.promise=null;throw error;});return this.promise;}};
          resources.add(r);if(!live()||c.abort.signal.aborted||calls.get(m.call)!==c)r.close().catch(()=>{});
          return ()=>r.close();
        }});
      value=validateValue(spec.output,await spec.invoke(input,context));context.assertCurrent();
    }catch(e){ok=false;value={code:String(e.code||'DESKTOP_PLUGIN_BROKER').slice(0,100),message:String(e.message).slice(0,500)};}
    if(child.connected&&phase==='ready')send('broker-result',{id:m.id,ok,value});
  }
  function receive(raw) {
    canonical(raw);const m=plain(raw);
    if(m.v!==1||m.session!==session||m.epoch!==epoch)throw failure('Stale plugin IPC');
    if(m.type==='ready'){
      fields(m,['v','session','epoch','type']);if(phase!=='starting')throw failure('Unexpected plugin readiness');phase='ready';ready.resolve();return;
    }
    if(m.type==='closed'){fields(m,['v','session','epoch','type']);ack.resolve();return;}
    if(phase==='stopping'||phase==='stopped')return;
    if(m.type==='fatal')throw failure('Plugin reported a fatal initialization/protocol error');
    if(m.type==='broker'){
      if(work.size>=32)throw failure('Broker concurrency limit reached');
      const task=hostCall(m);work.add(task);task.catch(crash).finally(()=>work.delete(task));return;
    }
    fields(m,['v','session','epoch','type','id','ok','value']);
    if(m.type!=='result'||typeof m.ok!=='boolean')throw failure('Invalid plugin response');
    const c=calls.get(m.id);if(!c)return;
    calls.delete(m.id);clearTimeout(c.timer);c.signal?.removeEventListener('abort',c.cancel);
    if(!live())c.reject(failure('Plugin generation changed','DESKTOP_PLUGIN_CANCELLED'));
    else if(m.ok){try{c.guard();c.resolve(m.value);}catch(e){c.reject(e);}}
    else c.reject(failure(String(m.value?.message||'Plugin failed').slice(0,500),String(m.value?.code||'DESKTOP_PLUGIN_FAILED').slice(0,100)));
  }
  child.on('message',message=>{try{receive(message);}catch(e){crash(e);}});
  child.on('error',crash);
  child.on('exit',(code,sig)=>{exited.resolve({code,signal:sig});if(phase!=='stopping'&&phase!=='stopped')crash(failure('Plugin process exited','DESKTOP_PLUGIN_EXIT'));});
  child.on('close',(code,sig)=>exited.resolve({code,signal:sig}));
  for(const stream of [child.stdout,child.stderr])stream.on('data',data=>{outputBytes+=data.length;if(outputBytes>1024*1024)crash(failure('Plugin output limit exceeded'));});
  try{send('init',{entry:path.join(record.receipt.bundlePath,manifest.entry)});}catch(e){crash(e);}
  const started=bounded(ready.promise,startupMs,'Plugin startup timed out').catch(async e=>{crash(e);try{await stop(e);}catch{}throw e;});started.catch(()=>{});
  return Object.freeze({ pid:child.pid,session,epoch,ready:started,stop,
    status:()=>({phase,pending:calls.size,resources:resources.size,activeResources:[...resources].filter(r=>{try{return r.busy();}catch{return true;}}).length,failed:!!fault}),
    async invoke(contribution,input,{scope,capabilities=[],signal:abortSignal,timeoutMs=30000,guard=()=>{}}={}){
      await started;
      if(!live())throw failure('Plugin is not active','DESKTOP_PLUGIN_DISABLED');
      const command=commands.get(contribution);
      if(typeof guard!=='function')throw failure('Invalid host invocation guard');guard();
      if(!command||!Array.isArray(capabilities)||command.capabilities.some(c=>!capabilities.includes(c)))throw failure('Contribution is not approved','DESKTOP_PLUGIN_DENIED');
      if(!Number.isSafeInteger(timeoutMs)||timeoutMs<20||timeoutMs>300000||calls.size>=8)throw failure('Plugin invocation limit exceeded');
      const args=validateValue(command.input,input), hostScope=plain(scope);canonical(hostScope);
      if(abortSignal?.aborted)throw failure('Invocation cancelled','DESKTOP_PLUGIN_CANCELLED');
      return new Promise((resolve,reject)=>{
        const id=crypto.randomUUID(),abort=new AbortController();
        const cancel=()=>{const e=failure('Invocation cancelled','DESKTOP_PLUGIN_CANCELLED');try{send('cancel',{id});}catch{}stop(e).catch(()=>{});};
        const timer=setTimeout(()=>{const e=failure('Plugin invocation timed out','DESKTOP_PLUGIN_TIMEOUT');crash(e);},timeoutMs);
        calls.set(id,{resolve,reject,abort,timer,scope:hostScope,contribution,approvedInput:canonical(args),claimed:false,capabilities:[...command.capabilities],signal:abortSignal,cancel,requests:new Set(),guard});
        abortSignal?.addEventListener('abort',cancel,{once:true});
        try{send('invoke',{id,method:command.method,input:args});}catch(e){crash(e);}
      });
    }
  });
}
module.exports={launchDesktopPlugin};
