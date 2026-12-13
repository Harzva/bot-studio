'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),{spawn}=require('node:child_process');
const {CodexAppServerClient}=require('../src/codex-app-server');
const root=__dirname;
function client(mode='normal',extra={}) {return new CodexAppServerClient({cwd:root,timeoutMs:1500,requestTimeoutMs:2000,env:{...process.env,FAKE_MODE:mode},spawn:(_bin,_args,options)=>spawn(process.execPath,[root+'/fixtures/codex-app-server.cjs'],options),...extra});}
test('matching native completion, text dedup, usage and two turns',async()=>{const c=client();try{await c.attach({mode:'resume',threadId:'old-thread'});let deltas='';const r=await c.runTurn({text:'bounded',onDelta:d=>deltas+=d});assert.equal(r.text,'hello');assert.equal(deltas,'hello');assert.equal(r.sessionId,'old-thread');assert.equal(r.turnId,'turn-1');assert.equal(r.usage.inputTokens,5);assert.equal((await c.runTurn({text:'second'})).text,'hello');}finally{await c.close();}});
for(const [mode,expected] of [['before-response','early'],['final-items','final text'],['unsupported','refused'],['decline','decline']])test(mode,async()=>{const c=client(mode);try{await c.attach();assert.equal((await c.runTurn({text:'bounded'})).text,expected);}finally{await c.close();}});
test('approval receives native scope and requires explicit host accept',async()=>{let calls=0;const c=client('approval',{onPermission:async(p)=>{assert.equal(p.threadId,'native-thread');calls++;return {decision:'accept'};}});try{await c.attach();assert.equal((await c.runTurn({text:'bounded'})).text,'accept');assert.equal(calls,1);}finally{await c.close();}});
for(const [mode,code] of [['resume-fail','CODEX_RPC_REJECTED'],['wrong-thread','CODEX_THREAD_IDENTITY_MISMATCH'],['wrong-cwd','CODEX_CWD_MISMATCH'],['bad-policy','CODEX_POLICY_MISMATCH']])test('attach refuses '+mode,async()=>{const c=client(mode);await assert.rejects(c.attach({mode:'resume',threadId:'old-thread'}),{code});assert.equal(c.thread,null);await c.close();});
for(const [mode,code,unknown] of [['failed','CODEX_TURN_FAILED',false],['interrupted','ABORTED',false],['exit','CODEX_PROCESS_EXITED',true],['invalid','CODEX_PROTOCOL_INVALID',true],['hang','CODEX_TURN_TIMEOUT',true]])test('turn '+mode,async()=>{const c=client(mode,{timeoutMs:150});try{await c.attach();await assert.rejects(c.runTurn({text:'bounded'}),e=>e.code===code&&e.outcomeUnknown===unknown);}finally{await c.close();}});
for (const [mode, expected] of [['usage-limit',{code:'usageLimitExceeded'}],['http-limit',{code:'httpConnectionFailed',httpStatusCode:429}],['unknown-error',undefined]]) test('failed turn keeps only safe structured error '+mode,async()=>{
 const c=client(mode);try{await c.attach();await assert.rejects(c.runTurn({text:'bounded'}),error=>{
  assert.equal(error.code,'CODEX_TURN_FAILED');assert.equal(error.outcomeUnknown,false);assert.deepEqual(error.nativeError,expected);
  assert.doesNotMatch(JSON.stringify(error)+error.message,/SYNTHETIC-SECRET/);return true;
 });}finally{await c.close();}
});
test('retry error is not a terminal receipt or a later successful result',async()=>{
 const c=client('retry-success');try{await c.attach();const result=await c.runTurn({text:'bounded'});assert.equal(result.nativeTurnStatus,'completed');assert.equal(result.nativeError,undefined);}finally{await c.close();}
 const d=client('error-without-terminal',{timeoutMs:150});try{await d.attach();await assert.rejects(d.runTurn({text:'bounded'}),{code:'CODEX_TURN_TIMEOUT',outcomeUnknown:true});}finally{await d.close();}
});
for (const mode of ['start','resume','fork']) test('explicit model IDs must match the '+mode+' receipt even without a provider pin', async t=>{
  for (const model of ['provider/model','auto','default']) {
    const {c,requests}=traceFixture(t,'wrong-model');
    try {
      await assert.rejects(c.attach({mode,model,...(mode==='start'?{}:{threadId:'existing-thread'})}),
        {code:'CODEX_MODEL_SOURCE_MISMATCH',outcomeUnknown:false});
      assert.equal(c.thread,null);
      assert.equal(requests().filter(r=>r.method==='thread/'+mode).length,1);
      assert.equal(requests().filter(r=>r.method==='turn/start').length,0);
    } finally {await c.close();}
  }
});
for (const mode of ['missing-model','wrong-provider']) test('a missing model or a different provider blocks dispatch: '+mode, async t=>{
  const {c,requests}=traceFixture(t,mode);
  try {
    const expectedModelProvider=mode==='wrong-provider'?'pinned-provider':undefined;
    await assert.rejects(c.attach({model:'verified-model',expectedModelProvider}),
      {code:'CODEX_MODEL_SOURCE_MISMATCH',outcomeUnknown:false});
    assert.equal(requests().filter(r=>r.method==='turn/start').length,0);
  } finally {await c.close();}
});
for(const mismatch of [{model:'other'},{modelProvider:'other'}]) test('inconsistent thread receipt rejected: '+Object.keys(mismatch)[0], async t=>{
  const {c,requests}=traceFixture(t,'normal');
  const request=c._request.bind(c);
  c._request=async (...args)=>{
    const response=await request(...args);
    if(args[0]==='thread/start') Object.assign(response.thread,mismatch);
    return response;
  };
  try {
    await assert.rejects(c.attach({model:'verified-model',expectedModelProvider:'openai'}),
      {code:'CODEX_MODEL_SOURCE_MISMATCH',outcomeUnknown:false});
    assert.equal(requests().filter(r=>r.method==='turn/start').length,0);
  } finally {await c.close();}
});
for (const provider of ['openai',undefined]) for (const mode of ['early-reroute','reroute','stale-reroute']) test('a pinned model rejects only its own reroute: '+mode+' / '+(provider || 'native'),async t=>{
  const {c,requests}=traceFixture(t,mode);
  try {
    await c.attach({model:'verified-model',expectedModelProvider:provider});
    let text='';
    const turn=c.runTurn({text:'one request',onDelta:value=>{text+=value;}});
    if(mode==='stale-reroute')assert.equal((await turn).text,'hello');
    else {
      await assert.rejects(turn,{code:'CODEX_MODEL_SOURCE_MISMATCH',outcomeUnknown:true});
      assert.equal(text,'');
    }
    assert.equal(requests().filter(r=>r.method==='turn/start').length,1);
  } finally {await c.close();}
});
test('abort stays a failure but records an interrupted terminal as known',async()=>{const c=client('hang'),ac=new AbortController();try{await c.attach();const run=c.runTurn({text:'bounded',signal:ac.signal});setTimeout(()=>ac.abort(),40);await assert.rejects(run,e=>e.code==='ABORTED'&&e.outcomeUnknown===false&&e.nativeTurnStatus==='interrupted');}finally{await c.close();}});
test('abort racing a delayed turn/start response still interrupts after the turn id arrives',async()=>{const c=client('hang',{env:{...process.env,FAKE_MODE:'hang',FAKE_TURN_DELAY_MS:'250'}}),ac=new AbortController();try{await c.attach();const run=c.runTurn({text:'bounded',signal:ac.signal});setTimeout(()=>ac.abort(),5);await assert.rejects(run,e=>e.code==='ABORTED'&&e.outcomeUnknown===false&&e.nativeTurnStatus==='interrupted');}finally{await c.close();}});
test('abort waits for a turn/start response beyond one second',async()=>{const c=client('hang',{env:{...process.env,FAKE_MODE:'hang',FAKE_TURN_DELAY_MS:'1500'},requestTimeoutMs:3000,timeoutMs:5000}),ac=new AbortController();try{await c.attach();const run=c.runTurn({text:'bounded',signal:ac.signal});setTimeout(()=>ac.abort(),5);await assert.rejects(run,e=>e.code==='ABORTED'&&e.outcomeUnknown===false&&e.nativeTurnStatus==='interrupted');}finally{await c.close();}});
test('a slow interrupt ack cannot override the observed terminal or poison the connection',async()=>{const c=client('hang',{env:{...process.env,FAKE_MODE:'hang',FAKE_INTERRUPT_DELAY_MS:'4000'},requestTimeoutMs:1500,timeoutMs:5000}),ac=new AbortController();try{await c.attach();const run=c.runTurn({text:'bounded',signal:ac.signal});setTimeout(()=>ac.abort(),40);await assert.rejects(run,e=>e.code==='ABORTED'&&e.outcomeUnknown===false&&e.nativeTurnStatus==='interrupted');await new Promise(r=>setTimeout(r,1700));assert.equal(c.closed,false);assert.equal(c.terminalError,null);}finally{await c.close();}});
test('a matching interrupt terminal later than one second is still known',async()=>{const c=client('hang',{env:{...process.env,FAKE_MODE:'hang',FAKE_TERMINAL_DELAY_MS:'1200'},requestTimeoutMs:3000,timeoutMs:5000}),ac=new AbortController();try{await c.attach();const run=c.runTurn({text:'bounded',signal:ac.signal});setTimeout(()=>ac.abort(),40);await assert.rejects(run,e=>e.code==='ABORTED'&&e.outcomeUnknown===false&&e.nativeTurnStatus==='interrupted');}finally{await c.close();}});
test('close before a delayed turn/start still interrupts once identity arrives',async()=>{const fs=require('node:fs'),os=require('node:os'),path=require('node:path');const dir=fs.mkdtempSync(path.join(os.tmpdir(),'codex-close-race-'));const log=path.join(dir,'requests.jsonl');const c=client('hang',{env:{...process.env,FAKE_MODE:'hang',FAKE_TURN_DELAY_MS:'250',FAKE_LOG:log},requestTimeoutMs:2000,timeoutMs:5000});try{await c.attach();const run=c.runTurn({text:'bounded'});setTimeout(()=>c.close().catch(()=>{}),5);await assert.rejects(run,e=>e.code==='ABORTED'&&e.outcomeUnknown===false&&e.nativeTurnStatus==='interrupted');await c.close();const methods=fs.readFileSync(log,'utf8').trim().split('\n').map(JSON.parse).map(row=>row.method);assert.equal(methods.filter(method=>method==='turn/interrupt').length,1);assert.ok(methods.indexOf('turn/interrupt')<methods.indexOf('thread/unsubscribe'));}finally{await c.close();fs.rmSync(dir,{recursive:true,force:true});}});
test('abort followed by close before a delayed turn/start keeps the matching interrupted terminal',async()=>{const c=client('hang',{env:{...process.env,FAKE_MODE:'hang',FAKE_TURN_DELAY_MS:'1500'},requestTimeoutMs:3000,timeoutMs:5000}),ac=new AbortController();try{await c.attach();const run=c.runTurn({text:'bounded',signal:ac.signal});setTimeout(()=>ac.abort(),5);setTimeout(()=>c.close().catch(()=>{}),20);await assert.rejects(run,e=>e.code==='ABORTED'&&e.outcomeUnknown===false&&e.nativeTurnStatus==='interrupted');}finally{await c.close();}});
test('close without a turn/start response reports unknown and exits bounded',async()=>{const c=client('hang',{env:{...process.env,FAKE_MODE:'hang',FAKE_TURN_DELAY_MS:'5000'},requestTimeoutMs:3000,timeoutMs:5000});try{await c.attach();const started=Date.now();const run=c.runTurn({text:'bounded'});setTimeout(()=>c.close().catch(()=>{}),5);await assert.rejects(run,e=>e.code==='CODEX_CLIENT_CLOSED'&&e.outcomeUnknown===true);assert.ok(Date.now()-started<4500);}finally{await c.close();}});
test('abort interrupts even when beforeExecute observes the revoked signal',async()=>{const ac=new AbortController();const c=client('hang',{beforeExecute:()=>{if(ac.signal.aborted)throw Object.assign(new Error('ABORTED'),{code:'ABORTED'});}});try{await c.attach();const run=c.runTurn({text:'bounded',signal:ac.signal});setTimeout(()=>ac.abort(),40);await assert.rejects(run,e=>e.code==='ABORTED'&&e.outcomeUnknown===false&&e.nativeTurnStatus==='interrupted');}finally{await c.close();}});
test('a stale terminal before the turn id never settles the current cancel',async()=>{const c=client('stale-before-response',{env:{...process.env,FAKE_MODE:'stale-before-response',FAKE_TURN_DELAY_MS:'250'}}),ac=new AbortController();try{await c.attach();const run=c.runTurn({text:'bounded',signal:ac.signal});setTimeout(()=>ac.abort(),5);await assert.rejects(run,e=>e.code==='ABORTED'&&e.outcomeUnknown===false&&e.nativeTurnStatus==='interrupted');}finally{await c.close();}});
test('the current terminal before the turn id is matched once identity arrives',async()=>{const c=client('before-response',{env:{...process.env,FAKE_MODE:'before-response',FAKE_TURN_DELAY_MS:'250'}}),ac=new AbortController();try{await c.attach();const run=c.runTurn({text:'bounded',signal:ac.signal});setTimeout(()=>ac.abort(),5);await assert.rejects(run,e=>e.code==='ABORTED'&&e.outcomeUnknown===false&&e.nativeTurnStatus==='completed');}finally{await c.close();}});
test('completed receipt uses a fresh thread total and keeps reuse scoped to the last request', async () => {
 const c = client('receipt-metrics');
 try {
   await c.attach();
   const first = await c.runTurn({ text: 'bounded', effort: 'high' });
   assert.deepEqual(first.taskReceiptMetrics, {
     model: 'resolved-model', reasoningEffort: 'high', turnDurationMs: 88_570,
     usage: { inputTokens: 27, cachedInputTokens: 12, outputTokens: 9, totalTokens: 36 },
   });
   assert.equal(first.usage.totalTokens, 6, 'existing request-level accounting is unchanged');
   const second = await c.runTurn({ text: 'second' });
   assert.equal(second.taskReceiptMetrics.usage, undefined, 'reused thread totals contain earlier work');
   assert.equal(second.taskReceiptMetrics.lastUsage.totalTokens, 6);
 } finally { await c.close(); }
});
test('read-only public request cannot bypass dispatch',async()=>{const c=client();try{await c.initialize();assert.deepEqual(await c.request('model/list'),{data:[]});await assert.rejects(c.request('turn/start'),{code:'CODEX_READ_ONLY_METHOD_REQUIRED'});}finally{await c.close();}});
test('fork separates new native identity',async()=>{const c=client();try{const r=await c.attach({mode:'fork',threadId:'old-thread'});assert.equal(r.threadId,'native-thread');assert.equal(r.sourceThreadId,'old-thread');assert.equal(r.resumed,false);}finally{await c.close();}});
test('guard revoked at dispatch prevents model submission',async()=>{const c=client();let denied=false;try{await c.attach();await assert.rejects(c.runTurn({text:'bounded',onDispatch:()=>{denied=true;},beforeExecute:()=>!denied}),{code:'HOST_DENIED'});}finally{await c.close();}});

test('0.149 initialize accepted without claiming resume capability',async()=>{const c=client('old');try{assert.equal((await c.initialize()).version,'0.149.0');}finally{await c.close();}});

for(const [mode,code] of [['unsupported-method','CODEX_METHOD_UNSUPPORTED'],['bad-param','CODEX_PARAMS_UNSUPPORTED']])test(mode+' rejects without fresh fallback',async()=>{const c=client(mode);await assert.rejects(c.attach({mode:'resume',threadId:'old-thread'}),{code});assert.equal(c.thread,null);await c.close();});
test('0.149 resume omits newer parameter and validates returned identity',async()=>{const c=client('old');try{const r=await c.attach({mode:'resume',threadId:'original'});assert.equal(r.threadId,'original');assert.equal(r.sourceThreadId,'original');}finally{await c.close();}});

test('file approval is separately bridged',async()=>{const c=client('file-approval',{onPermission:async p=>{assert.equal(p.method,'item/fileChange/requestApproval');return 'accept';}});try{await c.attach();assert.equal((await c.runTurn({text:'bounded'})).text,'accept');}finally{await c.close();}});
test('persistent approval is refused',async()=>{const c=client('session-accept',{onPermission:async()=> 'acceptForSession'});try{await c.attach();assert.equal((await c.runTurn({text:'bounded'})).text,'decline');}finally{await c.close();}});
test('stale reverse request never reaches host',async()=>{const c=client('stale-approval',{onPermission:async()=>{assert.fail('stale host request');}});try{await c.attach();assert.equal((await c.runTurn({text:'bounded'})).text,'decline');}finally{await c.close();}});
test('timeout revokes a pending host approval',async()=>{let aborted=false;const c=client('pending-approval',{timeoutMs:200,onPermission:(_p,{signal})=>new Promise(resolve=>{signal.addEventListener('abort',()=>{aborted=true;resolve('accept');},{once:true});})});try{await c.attach();await assert.rejects(c.runTurn({text:'bounded'}),{code:'CODEX_TURN_TIMEOUT'});assert.equal(aborted,true);}finally{await c.close();}});
test('close stops owned descendants and is idempotent',async()=>{const c=client('tree');await c.attach();await c.runTurn({text:'bounded'});const pid=c.child.pid;await c.close();await c.close();assert.throws(()=>process.kill(-pid,0),{code:'ESRCH'});});
test('host callback cannot defeat timeout before dispatch',async()=>{const c=client('normal',{timeoutMs:100});try{await c.attach();await assert.rejects(c.runTurn({text:'bounded',onSession:()=>new Promise(()=>{})}),{code:'CODEX_TURN_TIMEOUT',outcomeUnknown:false});}finally{await c.close();}});

const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
function traceFixture(t,mode='normal',extra={}) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'openbot-codex-close-')),log=dir+'/requests.jsonl';
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const c=client(mode,{...extra,env:{...process.env,...extra.env,FAKE_MODE:mode,FAKE_LOG:log}});
  return {c,requests:()=>fs.existsSync(log)?fs.readFileSync(log,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse):[]};
}
for (const [userAgent,mode,disableFallback] of [
  ['BotStudio/0.177.1 (Mac OS)', 'start', true],
  ['Codex Desktop/0.178.0', 'start', true],
  ['Codex Desktop/0.177.1', 'resume', false],
  ['Codex Desktop/0.177.1', 'fork', false],
  ['OpenBot/0.163.0', 'start', false],
  ['OpenBot/0.149.0', 'start', false],
  ['Unknown (compat Codex/0.177.1)', 'start', false]
]) test('provider fallback flag follows supported thread method: '+userAgent+' '+mode, async t=>{
  const {c,requests}=traceFixture(t,'normal',{env:{FAKE_USER_AGENT:userAgent}});
  try {
    await c.attach({mode,model:'verified-model',...(mode==='start'?{}:{threadId:'existing-thread'})});
    const params=requests().find(r=>r.method==='thread/'+mode).params;
    assert.equal(params.model,'verified-model');
    assert.equal(Object.hasOwn(params,'allowProviderModelFallback'),disableFallback);
    if(disableFallback)assert.equal(params.allowProviderModelFallback,false);
    assert.equal(requests().filter(r=>r.method==='turn/start').length,0);
  }finally{await c.close();}
});
for (const mode of ['start', 'resume', 'fork']) test(mode + ' requires an unambiguous workspace network policy before dispatch', async t => {
  for (const networkAccess of [undefined, false, true, 'true', 'false', 0, null]) {
    const { c, requests } = traceFixture(t);
    const request = c._request.bind(c);
    c._request = async (...args) => {
      const response = await request(...args);
      if (args[0] === 'thread/' + mode) {
        // Omission means false in the native workspaceWrite schema.
        if (networkAccess === undefined) delete response.sandbox.networkAccess;
        else response.sandbox.networkAccess = networkAccess;
      }
      return response;
    };
    try {
      const attach = c.attach({ mode, model: 'verified-model', ...(mode === 'start' ? {} : { threadId: 'old-thread' }) });
      if (networkAccess === undefined || networkAccess === false) await attach;
      else await assert.rejects(attach, { code: 'CODEX_POLICY_MISMATCH' });
      assert.equal(requests().filter(r => r.method === 'turn/start').length, 0);
      assert.equal(requests().filter(r => r.method === 'thread/start').length, mode === 'start' ? 1 : 0);
    } finally { await c.close(); }
  }
});
test('a supported start still rejects a changed provider receipt after disabling fallback', async t=>{
  const {c,requests}=traceFixture(t,'wrong-model',{env:{FAKE_USER_AGENT:'BotStudio/0.177.1'}});
  try {
    await assert.rejects(c.attach({model:'verified-model'}),{code:'CODEX_MODEL_SOURCE_MISMATCH',outcomeUnknown:false});
    assert.equal(requests().find(r=>r.method==='thread/start').params.allowProviderModelFallback,false);
    assert.equal(requests().filter(r=>r.method==='turn/start').length,0);
  }finally{await c.close();}
});
for (const mode of ['resume','fork']) test('OpenBot-prefixed 0.163 '+mode+' omits historical turns without claiming capability',async t=>{
 const {c,requests}=traceFixture(t,'normal',{env:{FAKE_USER_AGENT:'OpenBot/0.163.0-alpha.11.2 (Mac OS 26; arm64)'}});
 try{
  await c.attach({mode,threadId:'original'});
  assert.equal(c.initialization.version,'0.163.0');
  assert.equal(requests().find(r=>r.method==='thread/'+mode).params.excludeTurns,true);
  assert(!requests().some(r=>r.method==='turn/start'));
 }finally{await c.close();}
});
for (const [userAgent,version] of [
 ['OpenBot/0.149.0 (Mac OS)','0.149.0'],
 ['Unknown (compat Codex/0.163.0)',null],
 ['OpenBot/0.163.0invalid',null]
]) test('resume remains conservative for '+userAgent,async t=>{
 const {c,requests}=traceFixture(t,'old',{env:{FAKE_USER_AGENT:userAgent}});
 try{
  await c.attach({mode:'resume',threadId:'original'});
  assert.equal(c.initialization.version,version);
  assert.equal(Object.hasOwn(requests().find(r=>r.method==='thread/resume').params,'excludeTurns'),false);
 }finally{await c.close();}
});
test('close detaches only its validated native identity, drains EOF, and never submits a turn',async t=>{
  const {c,requests}=traceFixture(t);await c.attach({mode:'fork',threadId:'original'});
  const evidence=await c.close();assert.deepEqual(evidence.unsubscribe,{status:'unsubscribed'});
  assert.equal(evidence.subscribedThreadId,'native-thread');assert.equal(evidence.processExit,'eof');assert.deepEqual(evidence.signals,[]);
  assert.deepEqual(requests().filter(r=>r.method==='thread/unsubscribe').map(r=>r.params),[{threadId:'native-thread'}]);
  assert(!requests().some(r=>r.method==='turn/start'));await c.close();assert.equal(requests().filter(r=>r.method==='thread/unsubscribe').length,1);
});
for(const [mode,status,code]of[['unsubscribe-not-loaded','notLoaded'],['unsubscribe-not-subscribed','notSubscribed'],['unsubscribe-missing','unconfirmed','CODEX_METHOD_UNSUPPORTED'],['unsubscribe-invalid','unconfirmed','CODEX_UNSUBSCRIBE_INVALID'],['unsubscribe-hang','unconfirmed','CODEX_CLOSE_REQUEST_TIMEOUT']])test('bounded detach receipt '+mode,async t=>{
 const {c,requests}=traceFixture(t,mode);await c.attach();const start=Date.now(),e=await c.close();assert.equal(e.unsubscribe.status,status);if(code)assert.equal(e.unsubscribe.code,code);assert(Date.now()-start<4000);assert.equal(requests().filter(r=>r.method==='thread/unsubscribe').length,1);assert(!requests().some(r=>r.method==='turn/start'));
});
test('read-only initialize and rejected identity do not unsubscribe arbitrary threads',async t=>{
 const a=traceFixture(t);await a.c.initialize();await a.c.close();assert(!a.requests().some(r=>r.method==='thread/unsubscribe'));
 const b=traceFixture(t,'wrong-thread');await assert.rejects(b.c.attach({mode:'resume',threadId:'original'}),{code:'CODEX_THREAD_IDENTITY_MISMATCH'});await b.c.close();assert(!b.requests().some(r=>r.method==='thread/unsubscribe'));
});
test('explicit close interrupts one active turn then detaches without prompt replay',async t=>{
 const {c,requests}=traceFixture(t,'hang');await c.attach();const running=c.runTurn({text:'submitted once'});running.catch(()=>{});
 while(!c.active?.turnId)await new Promise(r=>setTimeout(r,5));await c.close();await assert.rejects(running,e=>e.code==='ABORTED'&&e.outcomeUnknown===false&&e.nativeTurnStatus==='interrupted');
 const methods=requests().map(r=>r.method);assert.equal(methods.filter(m=>m==='turn/start').length,1);assert.equal(methods.filter(m=>m==='turn/interrupt').length,1);assert.equal(methods.filter(m=>m==='thread/unsubscribe').length,1);assert(methods.indexOf('turn/interrupt')<methods.indexOf('thread/unsubscribe'));
});
test('busy mapping retains no subscription and never falls back to fresh',async t=>{
 const {c,requests}=traceFixture(t,'busy');await assert.rejects(c.attach({mode:'resume',threadId:'owned-busy'}),{code:'CODEX_THREAD_BUSY'});await c.close();assert(!requests().some(r=>['thread/start','thread/unsubscribe','turn/start'].includes(r.method)));
});
test('detaching one forwarded connection preserves another subscriber and shared server',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'openbot-codex-shared-')),socket='/private/tmp/openbot-codex-'+process.pid+'-'+Date.now()+'.sock',log=dir+'/requests.jsonl';
 const backend=spawn(process.execPath,[root+'/fixtures/codex-app-server.cjs'],{env:{...process.env,FAKE_SHARED_SOCKET:socket,FAKE_LOG:log},stdio:['ignore','pipe','pipe'],detached:true});
 const a=client('normal',{env:{...process.env,FAKE_PROXY_SOCKET:socket}}),b=client('normal',{env:{...process.env,FAKE_PROXY_SOCKET:socket}});
 try{
  await new Promise((resolve,reject)=>{backend.once('error',reject);backend.stdout.once('data',()=>resolve());});
  await a.attach({mode:'resume',threadId:'shared-thread'});await b.attach({mode:'resume',threadId:'shared-thread'});
  assert.equal((await b.request('thread/read',{threadId:'shared-thread'})).subscriberCount,2);
  await a.close();process.kill(backend.pid,0);assert.equal((await b.request('thread/read',{threadId:'shared-thread'})).subscriberCount,1);
  assert.equal((await b.runTurn({text:'still authorized'})).text,'other subscriber still works');
  await b.close();process.kill(backend.pid,0);
  const methods=fs.readFileSync(log,'utf8').trim().split('\n').map(JSON.parse);assert.equal(methods.filter(r=>r.method==='thread/unsubscribe').length,2);assert.equal(methods.filter(r=>r.method==='turn/start').length,1);
 }finally{await a.close();await b.close();const exit=new Promise(resolve=>backend.once('close',resolve));backend.kill('SIGTERM');await exit;fs.rmSync(dir,{recursive:true,force:true});fs.rmSync(socket,{force:true});}
});

test('proxy transport is the only extra launch form and keeps existing config args',async t=>{
 let launched=null;
 const c=new CodexAppServerClient({cwd:root,credentialStore:'file',transport:{backend:'proxy',socketPath:'/tmp/openbot-verified.sock'},
  env:{...process.env,FAKE_MODE:'normal'},spawn:(_bin,args,options)=>{launched=[...args];return spawn(process.execPath,[root+'/fixtures/codex-app-server.cjs'],options);}});
 try{await c.attach();assert.deepEqual(launched.slice(0,4),['app-server','proxy','--sock','/tmp/openbot-verified.sock']);assert.ok(launched.includes('cli_auth_credentials_store="file"'));assert.deepEqual(c.transport,{backend:'proxy',socketPath:'/tmp/openbot-verified.sock'});}finally{await c.close();}
});

test('transport rejects arbitrary launch shapes and unsafe socket paths',async()=>{
 for(const transport of [null,{backend:'direct',socketPath:'/tmp/x.sock'},{backend:'proxy',socketPath:'relative.sock'},
  {backend:'proxy',socketPath:'/tmp/x\u0000.sock'},{backend:'proxy',socketPath:'/'+'a'.repeat(1100)},{backend:'proxy',socketPath:'/tmp/x.sock',args:['--eval','x']}]){
  assert.throws(()=>new CodexAppServerClient({cwd:root,transport}),{code:'CODEX_INPUT_INVALID'});
 }
});

test('deleteUndispatchedThread is gated by attach, subscription and dispatch state',async t=>{
 const trace=traceFixture(t);await trace.c.attach();
 const deleted=await trace.c.deleteUndispatchedThread();
 assert.equal(deleted.status,'deleted');
 assert.equal(trace.c.thread,null);assert.equal(trace.c.subscribedThreadId,null);
 assert.deepEqual(trace.requests().filter(r=>r.method==='thread/delete').map(r=>r.params),[{threadId:'native-thread'}]);
 await assert.rejects(trace.c.deleteUndispatchedThread(),{code:'CODEX_DELETE_NOT_ALLOWED'});
 await trace.c.close();

 const dispatched=traceFixture(t);await dispatched.c.attach();await dispatched.c.runTurn({text:'bounded'});
 await assert.rejects(dispatched.c.deleteUndispatchedThread(),{code:'CODEX_DELETE_NOT_ALLOWED'});
 assert.equal(dispatched.requests().filter(r=>r.method==='thread/delete').length,0);
 await dispatched.c.close();
});

test('turnStartWriteMs is reported before dispatch without changing order',async t=>{
 const trace=traceFixture(t);const metrics=[];const c=trace.c;
 c.onMetric=(name,value)=>metrics.push([name,value]);
 await c.attach();
 const order=[];
 await c.runTurn({text:'bounded',onSession:()=>order.push('session'),onDispatch:()=>order.push('dispatch')});
 assert.deepEqual(order,['session','dispatch']);
 assert.ok(metrics.some(([name,value])=>name==='turnStartWriteMs'&&Number.isFinite(value)&&value>=0));
 assert.equal(c.everDispatched,true);
 await c.close();
});

test('model grammar accepts provider/model names exactly as JSON RPC params on start and resume',async t=>{
 for (const mode of ['start','resume']) {
  const {c,requests}=traceFixture(t);const model='opencode-go/claude-haiku-5-5';
  try{
   await c.attach(mode==='start'?{mode,model}:{mode,threadId:'original',model});
   const row=requests().find(r=>r.method==='thread/'+mode);
   assert.equal(row.params.model,model);
   assert.equal(requests().some(r=>r.method==='turn/start'),false);
  }finally{await c.close();}
 }
});
for (const model of ['bad model','-leading','a'.repeat(121),'model\u0007x','model\nx','']) test('invalid model '+JSON.stringify(model).slice(0,30)+' rejects before any child or request',async()=>{
 let spawned=0;const c=client('normal',{spawn:()=>{spawned++;throw new Error('must not spawn');}});
 try{await assert.rejects(c.attach({mode:'start',model}),{code:'CODEX_MODEL_INVALID'});assert.equal(spawned,0);assert.equal(c.child,null);}finally{await c.close();}
});
test('native thread id with slash still rejects as attach invalid',async()=>{
 let spawned=0;const c=client('normal',{spawn:()=>{spawned++;throw new Error('must not spawn');}});
 try{await assert.rejects(c.attach({mode:'resume',threadId:'a/b',model:'opencode-go/claude-haiku-5-5'}),{code:'CODEX_ATTACH_INVALID'});assert.equal(spawned,0);}finally{await c.close();}
});
