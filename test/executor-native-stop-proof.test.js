'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { ExecutorService } = require('../src/executor-service');
function deferred() { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
const tick = () => new Promise(resolve => setImmediate(resolve));
function fixture(overrides = {}) {
  let state = { activeId: 'a', marker: 'preserve', bots: ['a', 'b'].map(id => ({ id, name: id, model: 'api-model', harness: 'dsh', agent: null,
    permissionRevision: 0, settingsRevision: 0, toolsEnabled: false, executionLocation: 'local', messages: [{ text: 'KEEP-' + id }], memory: { profile: id } })) };
  let commits = 0, authorize = () => true, checkpoint = async bot => ({ schema: 'files/1', botId: bot.id, sha256: 'current', entries: 0 }), busy = false;
  const prepared = request => request.executorId.startsWith('agent:') ? { id: request.executorId, kind: 'native', transport: request.transport || 'cli',
    agent: { id: request.executorId.slice(6), name: 'Native', transport: request.transport || 'cli', model: request.model || '' }, harness: '', model: request.executorId.slice(6) }
    : { id: request.executorId, kind: 'api', transport: null, harness: request.executorId, agent: null, model: request.model || 'api-model' };
  const config = { catalog: { bindingForBot: bot => ({ executorId: bot.agent?.id ? 'agent:' + bot.agent.id : bot.harness || 'dsh',
    model: bot.agent?.model || bot.model, transport: bot.agent?.transport }), preflight: async request => prepared(request) },
    getState: () => state, commitState: next => { state = structuredClone(next); commits++; return { ok: true }; },
    authorize: (...args) => authorize(...args), checkpoint: bot => checkpoint(bot), isBusy: () => busy,
    execute: async () => ({ text: 'done', stop: 'done' }), ...overrides };
  const service = new ExecutorService(config);
  return { service, config, prepared, state: () => state, bot: id => state.bots.find(b => b.id === id),
    set: value => { state = value; }, mutate: fn => fn(state), commits: () => commits,
    allow: value => { authorize = value; }, snapshot: value => { checkpoint = value; }, busy: value => { busy = value; } };
}
const request = (extra = {}) => ({ botId: 'a', executorId: 'dsh', model: 'new-model', expectedRevision: 0, requestId: 'switch-1', ...extra });


const nativeError=()=>Object.assign(new Error('matched interrupted'),{code:'ABORTED',outcomeUnknown:false,nativeTurnStatus:'interrupted',nativeEvidence:{sessionEvidence:'codex-app-server-thread-response',threadId:'owned-thread',sessionId:'owned-thread',turnId:'owned-turn'}});
for(const scenario of ['clean-user','plain-error','wrong-session','identity-changed','dependency-pending','normal-native-failed'])test('independent native stop: '+scenario,{timeout:3000},async()=>{
 const entered=deferred(),finish=deferred();let closeCount=0;
 const x=fixture({dependencyDrainTimeoutMs:25,closeSessions:async()=>{closeCount++;}});
 x.mutate(s=>{const b=s.bots[0];b.agent={id:'codex',transport:'appserver',model:'native-model'};b.model='native-model';b.harness='';});
 const control=new AbortController();let error=nativeError();if(scenario==='plain-error')error=Object.assign(new Error('unproved'),{code:'ABORTED'});if(scenario==='wrong-session')error.nativeEvidence.sessionId='other';if(scenario==='normal-native-failed'){error.code='CODEX_TURN_FAILED';error.nativeTurnStatus='failed';}
 const pending=x.service.run({botId:'a',runId:'owned-'+scenario,signal:control.signal},async({signal,trackDependency})=>{
  if(scenario==='dependency-pending')trackDependency(finish.promise);
  entered.resolve();if(scenario!=='normal-native-failed')await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));throw error;
 });pending.catch(()=>{});await entered.promise;
 if(scenario==='identity-changed')x.mutate(s=>{s.bots[0].permissionRevision++;});
 if(scenario!=='normal-native-failed')control.abort();
 let caught;try{await pending;}catch(e){caught=e;}
 const state=x.service.inspect('a').state;const expectedSafe=['clean-user','normal-native-failed'].includes(scenario);assert.equal(caught.outcomeUnknown,!expectedSafe);if(expectedSafe){assert.equal(caught.nativeTurnStatus,error.nativeTurnStatus);assert.deepEqual(caught.nativeEvidence,error.nativeEvidence);}else{assert.equal(Object.hasOwn(caught,'nativeTurnStatus'),false);assert.equal(Object.hasOwn(caught,'nativeEvidence'),false);}console.log('NATIVE_STOP',JSON.stringify({scenario,status:state.status,terminal:state.nativeTerminal?.state,code:caught?.code,completionStatus:caught?.completionStatus,closeCount}));
 if(scenario==='normal-native-failed'){assert.equal(state.status,'idle');assert.equal(state.nativeTerminal.state,'failed');}
 else if(scenario==='clean-user'){assert.equal(state.status,'idle');assert.equal(state.nativeTerminal.state,'canceled');const next=await x.service.run({botId:'a',runId:'explicit-next'},async()=>({text:'new explicit round'}));assert.equal(next.text,'new explicit round');}
 else assert.equal(state.status,'unknown');
 finish.resolve();await tick();
});

for(const scenario of ['authorization-revoked','cleanup-dependency-error','service-stop'])test('independent extra native stop: '+scenario,{timeout:3000},async()=>{
 const entered=deferred(),dependency=deferred();let closes=0,authChecks=0;
 const x=fixture({dependencyDrainTimeoutMs:30,closeSessions:async()=>{closes++;}});
 x.mutate(s=>{const b=s.bots[0];b.agent={id:'codex',transport:'appserver',model:'native-model'};b.model='native-model';b.harness='';});
 const control=new AbortController();
 const running=x.service.run({botId:'a',runId:'extra-'+scenario,...(scenario==='service-stop'?{}:{signal:control.signal})},async({signal,trackDependency})=>{
  if(scenario==='cleanup-dependency-error')trackDependency(dependency.promise);
  entered.resolve();await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
  if(scenario==='cleanup-dependency-error')dependency.reject(Object.assign(new Error('owned dependency cleanup failed'),{code:'AGENT_CLEANUP_FAILED'}));
  throw nativeError();
 });running.catch(()=>{});await entered.promise;
 if(scenario==='authorization-revoked')x.allow(()=>{authChecks++;return false;});
 let stopping;
 if(scenario==='service-stop')stopping=x.service.stop('a');else control.abort();
 let failure;try{await running;}catch(err){failure=err;}
 const after=stopping?await stopping:x.service.inspect('a');
 assert.equal(failure.outcomeUnknown,scenario!=='service-stop');if(scenario==='service-stop'){assert.equal(failure.nativeTurnStatus,'interrupted');assert.deepEqual(failure.nativeEvidence,nativeError().nativeEvidence);}else{assert.equal(Object.hasOwn(failure,'nativeTurnStatus'),false);assert.equal(Object.hasOwn(failure,'nativeEvidence'),false);}console.log('NATIVE_EXTRA',JSON.stringify({scenario,status:after.state.status,terminal:after.state.nativeTerminal?.state,code:failure?.code,completionStatus:failure?.completionStatus,closes,authChecks}));
 if(scenario==='service-stop'){
  assert.equal(after.state.status,'idle');assert.equal(after.state.nativeTerminal.state,'canceled');assert.equal(after.busy,false);assert.equal(closes,0);
  assert.equal((await x.service.run({botId:'a',runId:'next-after-stop'},async()=>({text:'next permitted'}))).text,'next permitted');
 }else{assert.equal(after.state.status,'unknown');assert.equal(failure.completionStatus,'unknown');if(scenario==='authorization-revoked')assert(authChecks>0);else assert.equal(failure.code,'AGENT_CLEANUP_FAILED');}
});
