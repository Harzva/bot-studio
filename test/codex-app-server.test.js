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
test('abort does not turn interrupt acknowledgement into success',async()=>{const c=client('hang'),ac=new AbortController();try{await c.attach();const run=c.runTurn({text:'bounded',signal:ac.signal});setTimeout(()=>ac.abort(),40);await assert.rejects(run,{code:'ABORTED',outcomeUnknown:true});}finally{await c.close();}});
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
 while(!c.active?.turnId)await new Promise(r=>setTimeout(r,5));await c.close();await assert.rejects(running,{code:'CODEX_CLIENT_CLOSED',outcomeUnknown:true});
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
