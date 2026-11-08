'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {loader}=require('./codex-launch-loader.cjs');
const repo=process.env.OPENBOT_SOURCE_REPO || path.resolve(__dirname,'..');
function fixture(t,{helper=true}={}) {
 const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'codex-server-env-')));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const runtime=path.join(root,'ChatGPT.app/Contents/Resources/codex-cli'),bin=path.join(runtime,'CodexCLI.app/Contents/MacOS/codex'),wrapper=path.join(runtime,'bin/codex'),host=path.join(runtime,'bin/codex-code-mode-host');
 const home=path.join(root,'account'),cwd=path.join(root,'work');fs.mkdirSync(home);fs.mkdirSync(cwd);const st=fs.statSync(home);const account={id:'aaaaaaaaaaaa',path:home,identity:`${st.dev}:${st.ino}`,credentialStore:'file'};
 const write=(p,text)=>{fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,text,{mode:0o700});};
 const fake=path.join(repo,'test/fixtures/codex-app-server.cjs');
 const raw=`#!${process.execPath}\nconst fs=require('node:fs'),cp=require('node:child_process'),rl=require('node:readline');fs.appendFileSync(process.env.START_LOG,JSON.stringify({bin:process.argv[1],home:process.env.CODEX_HOME,sqlite:process.env.CODEX_SQLITE_HOME,path:process.env.PATH,apiPresent:!!process.env.OPENAI_API_KEY})+'\\n');rl.createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);if(m.method==='turn/start'){const tool=cp.spawnSync('codex-code-mode-host',[],{encoding:'utf8'});if(tool.error||tool.status)process.exit(73);if(process.env.FIXTURE_DRIFT_AFTER_TOOL)fs.appendFileSync(process.env.FIXTURE_DRIFT_AFTER_TOOL,'\\n// changed after turn\\n');}});require(${JSON.stringify(fake)});`;
 write(bin,raw);write(wrapper,'#!/bin/sh\nexec "$(dirname "$0")/../CodexCLI.app/Contents/MacOS/codex" "$@"\n');if(helper)write(host,`#!${process.execPath}\nrequire('fs').appendFileSync('paired-tools.txt','owned helper tool\\n');`);
 const env={PATH:'/usr/bin:/bin',CODEX_HOME:'/ambient-unused',OPENAI_API_KEY:'synthetic-ambient-credential',START_LOG:path.join(root,'starts.jsonl'),FAKE_LOG:path.join(root,'requests.jsonl')};
 const read=name=>fs.existsSync(path.join(root,name))?fs.readFileSync(path.join(root,name),'utf8').trim().split('\n').filter(Boolean).map(JSON.parse):[];
 const options={bin,cwd,codexHome:account,prompt:'owned synthetic turn',env,beforeExecute:()=>true};
 return {root,bin,wrapper,host,home,cwd,account,env,options,read};
}
test('explicit raw AppServer receives paired helper PATH after the existing Home filter',async t=>{
 const f=fixture(t),{runCodexWorkspaceTurn,codexHomeEnvironment}=loader()('codex-workspace-executor.js');const original={...f.env};const result=await runCodexWorkspaceTurn(f.options);assert.equal(result.text,'hello');const starts=f.read('starts.jsonl');assert.equal(starts.length,1);assert.equal(starts[0].bin,f.bin);assert.equal(starts[0].path,path.dirname(f.host)+':'+f.env.PATH);assert.equal(starts[0].home,f.home);assert.equal(starts[0].sqlite,f.home);assert.equal(starts[0].apiPresent,false);assert.deepEqual(f.env,original);assert.equal(codexHomeEnvironment(f.env,f.home).PATH,f.env.PATH);assert.equal(fs.readFileSync(path.join(f.cwd,'paired-tools.txt'),'utf8'),'owned helper tool\n');
});
test('same Bot/Home keeps genuine native thread resume and stable full-runtime environment identity',async t=>{
 const f=fixture(t),{CodexHomeRuntime}=require(path.join(repo,'src/codex-home-runtime'));const runtime=new CodexHomeRuntime({dir:path.join(f.root,'index'),resolveHome:async()=>f.account});t.after(()=>runtime.closeAll());const options={...f.options,botId:'same-owned-bot',homeId:f.account.id,sessionKey:'same-owned-session'};
 const first=await runtime.run(options),second=await runtime.run({...options,prompt:'owned unseen followup'});assert.equal(second.sessionId,first.sessionId);assert.equal(second.environmentIdentity,first.environmentIdentity);const methods=f.read('requests.jsonl').map(x=>x.method);assert.equal(methods.filter(x=>x==='thread/start').length,1);assert.equal(methods.filter(x=>x==='thread/resume').length,1);assert.equal(methods.filter(x=>x==='turn/start').length,2);assert.equal(runtime.status().unknown,0);
});
test('helper and wrapper component changes reject resume before another server/turn',async t=>{
 for(const component of ['host','wrapper']) {
  const f=fixture(t),{runCodexWorkspaceTurn}=loader()('codex-workspace-executor.js');const first=await runCodexWorkspaceTurn(f.options);const count=f.read('starts.jsonl').length;fs.appendFileSync(f[component],'\n// replacement\n');await assert.rejects(runCodexWorkspaceTurn({...f.options,previousLink:{nativeSessionId:first.sessionId,nativeEnvironmentIdentity:first.environmentIdentity}}),{code:'CODEX_SESSION_ENVIRONMENT_CHANGED'});assert.equal(f.read('starts.jsonl').length,count);
 }
});
test('helper drift at onSession is rejected before turn dispatch and never selects another binary',async t=>{
 const f=fixture(t),{runCodexWorkspaceTurn}=loader()('codex-workspace-executor.js');await assert.rejects(runCodexWorkspaceTurn({...f.options,onSession:()=>fs.appendFileSync(f.host,'\n// drift\n')}),{code:'CODEX_SOURCE_CHANGED'});assert.equal(f.read('starts.jsonl').length,1);assert.equal(f.read('requests.jsonl').filter(x=>x.method==='turn/start').length,0);
});
test('post-turn component drift fails the existing result guard rather than fabricating success',async t=>{
 const f=fixture(t),{runCodexWorkspaceTurn}=loader()('codex-workspace-executor.js');await assert.rejects(runCodexWorkspaceTurn({...f.options,env:{...f.env,FIXTURE_DRIFT_AFTER_TOOL:f.host}}),{code:'CODEX_SOURCE_CHANGED'});assert.equal(f.read('starts.jsonl').length,1);assert.equal(f.read('requests.jsonl').filter(x=>x.method==='turn/start').length,1);
});
test('known protocol failure never retries or switches the explicitly selected AppServer',async t=>{
 const f=fixture(t),{runCodexWorkspaceTurn}=loader()('codex-workspace-executor.js');await assert.rejects(runCodexWorkspaceTurn({...f.options,env:{...f.env,FAKE_MODE:'failed'}}),{code:'CODEX_TURN_FAILED'});assert.equal(f.read('starts.jsonl').length,1);assert.equal(f.read('requests.jsonl').filter(x=>x.method==='turn/start').length,1);
});
test('terminal context overflow is classified and never replayed',async t=>{
 const f=fixture(t),{runCodexWorkspaceTurn}=loader()('codex-workspace-executor.js');
 const first=await runCodexWorkspaceTurn(f.options);
 const before=f.read('requests.jsonl').filter(x=>x.method==='turn/start').length;
 await assert.rejects(runCodexWorkspaceTurn({...f.options,env:{...f.env,FAKE_MODE:'context-window'},
   previousLink:{nativeSessionId:first.sessionId,nativeEnvironmentIdentity:first.environmentIdentity}}),error=>{
  assert.equal(error.code,'CODEX_TURN_FAILED');
  assert.equal(error.outcomeUnknown,false);
  assert.equal(error.nativeTurnStatus,'failed');
  assert.equal(error.contextRecovery.reason,'CONTEXT_WINDOW_EXCEEDED');
  assert.equal(error.contextRecovery.rawCode,'contextWindowExceeded');
  assert.equal(error.contextRecovery.terminal,true);
  assert.equal(error.contextRecovery.previousNativeSessionId,first.sessionId);
  assert.equal(error.contextRecovery.detached,false);
  assert.match(error.message,/本轮未重放/);
  return true;
 });
 assert.equal(f.read('requests.jsonl').filter(x=>x.method==='turn/start').length,before+1);
 assert.equal(f.read('starts.jsonl').length,2);
});
