'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),Module=require('node:module'),crypto=require('node:crypto'),SRC=path.resolve(__dirname,'..'),BASE=SRC;
function candidate(name){return require(path.join(SRC,name));}
function legacyMacTurn(){const name='src/native-mac-computer-turn.js',m=new Module(SRC+'/'+name,module);m.filename=SRC+'/'+name;m.paths=Module._nodeModulePaths(path.dirname(m.filename));const source=fs.readFileSync(m.filename,'utf8'),line='executorBinding: sessionBinding,';assert(source.includes(line));m._compile(source.replace(line,'executorBinding: bot.executorBinding,'),m.filename);return m.exports;}
const {ExecutorService}=candidate('src/executor-service.js'),{CodexHomeRuntime}=candidate('src/codex-home-runtime.js'),{CodexAppServerClient}=require(SRC+'/src/codex-app-server');
function setup(t){const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'resolve-idle-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));const home=path.join(dir,'home');fs.mkdirSync(home);const st=fs.statSync(home),bin=path.join(dir,'codex');fs.writeFileSync(bin,'#!'+process.execPath+'\nrequire("fs").appendFileSync(process.env.PIDS,process.pid+"\\n");require('+JSON.stringify(BASE+'/test/fixtures/codex-app-server.cjs')+');\n',{mode:0o700});const runtime=new CodexHomeRuntime({dir:path.join(dir,'index'),resolveHome:async()=>({id:'aaaaaaaaaaaa',path:home,identity:st.dev+':'+st.ino,credentialStore:'file'})});t.after(()=>runtime.closeAll());const opts=extra=>({botId:'owned',homeId:'aaaaaaaaaaaa',sessionKey:'mac:owned',bin,cwd:dir,prompt:'Owned task',beforeExecute:()=>true,env:{...process.env,FAKE_LOG:path.join(dir,'requests.jsonl'),PIDS:path.join(dir,'pids')},...extra});const requests=()=>fs.existsSync(path.join(dir,'requests.jsonl'))?fs.readFileSync(path.join(dir,'requests.jsonl'),'utf8').trim().split('\n').map(JSON.parse):[];
 let state={bots:[{id:'owned',agent:{id:'codex',model:'owned',transport:'appserver'},executorBinding:{schema:1,executorId:'agent:codex',transport:'appserver',model:'owned',revision:0,generation:0},executorState:{status:'idle'},toolsEnabled:true,permissionRevision:0,settingsRevision:0,executionLocation:'local'}]};const main=fs.readFileSync(SRC+'/main.js','utf8'),callback=main.match(/closeSessions: (async \(id, \{ operation \} = \{\}\) => \{[\s\S]+?\n    \}),\n    reviewOutcome:/)[1],closeSessions=new Function('agentRuntime','sessionBotId','codexHomeRuntime','superterminalManager','return ('+callback+');')({sessionKeys:()=>[]},()=>'',runtime,null),service=new ExecutorService({catalog:{preflight:async()=>({id:'agent:codex',transport:'appserver',agent:{id:'codex',model:'owned',transport:'appserver'}})},getState:()=>state,commitState:next=>{state=next;return{ok:true};},authorize:()=>true,checkpoint:async()=>({schema:'owned-checkpoint'}),closeSessions});return{dir,runtime,opts,requests,service,state:()=>state};}
test('actual Service/main resolve preserves an attach-only link; later turn and same-executor tuning keep it', async t => {
  const f = setup(t), original = CodexAppServerClient.prototype.runTurn;
  CodexAppServerClient.prototype.runTurn = () => Promise.reject(Object.assign(Error('model permit denied'), { code: 'LIVE_MODEL_PERMIT_DENIED' }));
  try { await assert.rejects(f.service.run({ botId: 'owned', runId: 'empty_run' }, () => f.runtime.run(f.opts()))); }
  finally { CodexAppServerClient.prototype.runTurn = original; }
  assert.equal(f.service.inspect('owned').state.status, 'unknown');
  assert.equal(f.runtime.status().sessions, 1);
  assert.equal(f.runtime.status().unknown, 0);
  assert.equal(f.requests().filter(r => r.method === 'turn/start').length, 0);
  const file = path.join(f.dir, 'index/codex-home-sessions.json'), before = fs.readFileSync(file);
  const entry = Object.values(JSON.parse(before).sessions)[0], count = f.requests().length;
  await f.service.resolveUnknown({ botId: 'owned', runId: 'empty_run', expectedRevision: 0, confirmed: true, note: 'Verified native model dispatch0; no replay' });
  assert.deepEqual(fs.readFileSync(file), before);
  assert.equal(f.requests().length, count);
  assert.equal(f.service.inspect('owned').state.status, 'idle');
  assert.equal(f.service.inspect('owned').state.reason, 'LIVE_MODEL_PERMIT_DENIED');
  await f.service.run({ botId: 'owned', runId: 'next_new_run' }, () => f.runtime.run(f.opts()));
  const beforeTune = fs.readFileSync(file), next = Object.values(JSON.parse(beforeTune).sessions)[0];
  assert.equal(next.nativeSessionId, entry.nativeSessionId);
  assert.equal(next.nativeEnvironmentIdentity, entry.nativeEnvironmentIdentity);
  assert.equal(f.requests().filter(r => r.method === 'thread/start').length, 1);
  assert.equal(f.requests().filter(r => r.method === 'thread/resume').length, 1);
  assert.equal(f.requests().filter(r => r.method === 'turn/start').length, 1);
  await f.service.switch({ botId: 'owned', expectedRevision: 2, executorId: 'agent:codex', requestId: 'switch_tune' });
  assert.equal(f.runtime.status().sessions, 1);
  assert.deepEqual(fs.readFileSync(file), beforeTune);
});

test('Bot outcome review preserves a dispatched native unknown until an explicit native session reset', async t => {
  const f = setup(t);
  await assert.rejects(f.service.run({ botId: 'owned', runId: 'unknown_run' },
    () => f.runtime.run(f.opts({ env: { ...f.opts().env, FAKE_MODE: 'exit' } }))));
  assert.equal(f.runtime.status().unknown, 1);
  const before = fs.readFileSync(f.runtime.file), count = f.requests().length;
  await f.service.resolveUnknown({ botId: 'owned', runId: 'unknown_run', expectedRevision: 0, confirmed: true, note: 'Reviewed Bot outcome; native receipt stays intact' });
  assert.equal(f.runtime.status().sessions, 1);
  assert.equal(f.runtime.status().unknown, 1);
  assert.deepEqual(fs.readFileSync(f.runtime.file), before);
  await assert.rejects(f.runtime.run(f.opts()), { code: 'CODEX_SESSION_OUTCOME_UNKNOWN' });
  assert.equal(f.requests().length, count);
  await f.runtime.resetBot('owned');
  assert.equal(f.runtime.status().sessions, 0);
  await f.runtime.run(f.opts());
  assert.equal(f.runtime.status().sessions, 1);
  await f.runtime.resetBot('owned');
  assert.equal(f.runtime.status().sessions, 0);
});
test('resolve-style reset aborts and drains actual active child before preserving only confirmed idle rows',async t=>{const f=setup(t),running=f.runtime.run(f.opts({env:{...f.opts().env,FAKE_MODE:'hang'}}));const stopped=running.catch(e=>e);const deadline=Date.now()+5000;while(!f.requests().some(r=>r.method==='turn/start')){assert(Date.now()<deadline);await new Promise(r=>setTimeout(r,10));}await f.runtime.resetBot('owned',{preserveIdle:true});await stopped;assert.equal(f.runtime.status().active,0);assert.equal(f.runtime.status().unknown,0);assert(f.requests().some(r=>r.method==='turn/start'));for(const pid of fs.readFileSync(path.join(f.dir,'pids'),'utf8').trim().split('\n').map(Number))assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});});

async function mac(f,runId,change=()=>{},pluginEpoch=1){const {createNativeMacComputerTurn}=candidate('src/native-mac-computer-turn.js'),bot=structuredClone(f.state().bots[0]);change(bot);const scope={botId:'owned',runId,sourceMessageId:'message_'+runId,hostId:'local_owned'},bridge=await createNativeMacComputerTurn({enabled:true,bot,scope,assertOwner:()=>scope,computer:{status:()=>({enabled:true,epoch:pluginEpoch,releaseDigest:'owned_release'}),closeTurn:async()=>{},invoke:async()=>({})},nodePath:process.execPath,approve:async()=>true});try{return await f.runtime.run({...f.opts(),...bridge.executionOptions,model:'owned'});}finally{await bridge.close();assert.throws(bridge.executionOptions.beforeExecute);}}
test('actual full Mac bridge + Service completion increments binding but next fresh authority resumes same thread/env',async t=>{const f=setup(t);await f.service.run({botId:'owned',runId:'mac_first'},()=>mac(f,'mac_first'));const file=path.join(f.dir,'index/codex-home-sessions.json'),first=Object.values(JSON.parse(fs.readFileSync(file)).sessions)[0];assert.equal(f.state().bots[0].executorBinding.revision,1);await f.service.run({botId:'owned',runId:'mac_second'},()=>mac(f,'mac_second'));const second=Object.values(JSON.parse(fs.readFileSync(file)).sessions)[0];assert.equal(f.state().bots[0].executorBinding.revision,2);assert.equal(second.nativeSessionId,first.nativeSessionId);assert.equal(second.nativeEnvironmentIdentity,first.nativeEnvironmentIdentity);assert.equal(f.requests().filter(r=>r.method==='turn/start').length,2);assert.equal(f.requests().filter(r=>r.method==='thread/start').length,1);assert.equal(f.requests().filter(r=>r.method==='thread/resume').length,1);
 for(const [name,mutate,epoch] of [['home',b=>b.executorBinding.codexHomeId='bbbbbbbbbbbb',1],['executor',b=>b.executorBinding.executorId='other',1],['permission',b=>b.permissionRevision++,1],['settings',b=>b.settingsRevision++,1],['workspace',b=>b.workspaceBinding={id:'changed'},1],['plugin',()=>{},2]]){await assert.rejects(mac(f,'reject_'+name,mutate,epoch),e=>e.code==='CODEX_SESSION_ENVIRONMENT_CHANGED');}assert.equal(f.requests().filter(r=>r.method==='turn/start').length,2);
});
test('full Mac attach-only empty thread survives normal Service ACK generation+revision and resumes with fresh authority',async t=>{const f=setup(t),original=CodexAppServerClient.prototype.runTurn;CodexAppServerClient.prototype.runTurn=()=>Promise.reject(Object.assign(Error('permit denied'),{code:'LIVE_MODEL_PERMIT_DENIED'}));try{await assert.rejects(f.service.run({botId:'owned',runId:'mac_empty'},()=>mac(f,'mac_empty')));}finally{CodexAppServerClient.prototype.runTurn=original;}const file=path.join(f.dir,'index/codex-home-sessions.json'),before=fs.readFileSync(file),first=Object.values(JSON.parse(before).sessions)[0];assert.equal(f.requests().filter(r=>r.method==='turn/start').length,0);await f.service.resolveUnknown({botId:'owned',runId:'mac_empty',expectedRevision:0,confirmed:true,note:'Known empty native session; no dispatch/replay'});assert.deepEqual(fs.readFileSync(file),before);assert.equal(f.state().bots[0].executorBinding.generation,1);await f.service.run({botId:'owned',runId:'mac_new'},()=>mac(f,'mac_new'));const next=Object.values(JSON.parse(fs.readFileSync(file)).sessions)[0];assert.equal(next.nativeSessionId,first.nativeSessionId);assert.equal(next.nativeEnvironmentIdentity,first.nativeEnvironmentIdentity);assert.equal(f.requests().filter(r=>r.method==='turn/start').length,1);assert.equal(f.requests().filter(r=>r.method==='thread/resume').length,1);});
test('legacy Mac identity remains incompatible and its saved index is never migrated or overwritten',async t=>{const f=setup(t),{createNativeMacComputerTurn}=legacyMacTurn(),bot=structuredClone(f.state().bots[0]),scope={botId:'owned',runId:'legacy',sourceMessageId:'legacy_source',hostId:'local_owned'},bridge=await createNativeMacComputerTurn({enabled:true,bot,scope,assertOwner:()=>scope,computer:{status:()=>({enabled:true,epoch:1,releaseDigest:'owned_release'}),closeTurn:async()=>{},invoke:async()=>({})},nodePath:process.execPath,approve:async()=>true}),original=CodexAppServerClient.prototype.runTurn;CodexAppServerClient.prototype.runTurn=()=>Promise.reject(Object.assign(Error('legacy no dispatch'),{code:'LIVE_MODEL_PERMIT_DENIED'}));try{await assert.rejects(f.runtime.run({...f.opts(),...bridge.executionOptions,model:'owned'}));}finally{CodexAppServerClient.prototype.runTurn=original;await bridge.close();}const file=path.join(f.dir,'index/codex-home-sessions.json'),before=fs.readFileSync(file);await assert.rejects(mac(f,'new_identity'),e=>e.code==='CODEX_SESSION_ENVIRONMENT_CHANGED');assert.deepEqual(fs.readFileSync(file),before);assert.equal(f.requests().filter(r=>r.method==='turn/start').length,0);});
