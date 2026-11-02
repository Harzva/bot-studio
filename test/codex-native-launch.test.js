'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),cp=require('node:child_process');
const {loader}=require('./codex-launch-loader.cjs');
const ROOT=path.join(os.tmpdir(),'openbot-codex-launch');fs.mkdirSync(ROOT,{recursive:true});
function fixture(t,{helper=true}={}) {
 const root=fs.mkdtempSync(path.join(ROOT,'case-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const apps=path.join(root,'Applications'),runtime=path.join(apps,'ChatGPT.app/Contents/Resources/codex-cli');
 const wrapper=path.join(runtime,'bin/codex'),binary=path.join(runtime,'CodexCLI.app/Contents/MacOS/codex'),host=path.join(runtime,'bin/codex-code-mode-host');
 const pathDir=path.join(root,'path'),standalone=path.join(pathDir,'codex');fs.mkdirSync(pathDir,{recursive:true});
 const write=(file,text)=>{fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,text,{mode:0o700});};
 const raw=`#!${process.execPath}\nconst fs=require('fs'),cp=require('child_process');if(process.argv.includes('--version')){if(process.env.FIXTURE_DRIFT_HELPER)fs.appendFileSync(process.env.FIXTURE_DRIFT_HELPER,'\\n// version drift\\n');console.log('codex-cli 0.166.0-fixture');process.exit(0);}process.stdin.resume();process.stdin.on('end',()=>{const r=cp.spawnSync('codex-code-mode-host',[],{encoding:'utf8'});console.log(JSON.stringify({type:'thread.started',thread_id:'fixture_thread'}));if(r.error||r.status){console.log(JSON.stringify({type:'turn.failed',error:{message:'fixture missing codex-code-mode-host'}}));process.exit(7);}console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:r.stdout.trim()}}));console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:1,output_tokens:1}}));});`;
 write(binary,raw);write(wrapper,'#!/bin/sh\nexec "$(dirname "$0")/../CodexCLI.app/Contents/MacOS/codex" "$@"\n');
 const addHelper=()=>write(host,`#!${process.execPath}\nconst fs=require('fs');fs.writeFileSync('owned-artifact.txt','fixture tool write');console.log(JSON.stringify({cwd:process.cwd(),codexHome:process.env.CODEX_HOME,marker:process.env.FIXTURE_CREDENTIAL,helper:process.argv[1]}));`);
 if(helper)addHelper();write(standalone,raw);
 const env={PATH:pathDir+':/usr/bin:/bin',HOME:path.join(root,'home'),CODEX_HOME:path.join(root,'account'),FIXTURE_CREDENTIAL:'owned-secret'};
 const opts={home:env.HOME,platform:'darwin',applicationDirs:[apps]};
 return {root,apps,wrapper,binary,host,standalone,pathDir,env,opts,addHelper};
}
function spec(agents){return agents.getSpec('codex');}
test('complete desktop runtime wins over broken PATH binary, preserving account and credentials',t=>{
 const f=fixture(t),r=loader()('codex-runtime-resolver.js');const original={...f.env};const launch=r.resolveCodexCliLaunch({...f.opts,env:f.env});
 assert.equal(launch.path,f.wrapper);assert.equal(launch.runtimeBinary,f.binary);assert.equal(launch.helperPath,f.host);assert.equal(launch.source,'desktop');assert.equal(launch.env.PATH,path.dirname(f.host)+':'+original.PATH);
 assert.equal(launch.env.CODEX_HOME,original.CODEX_HOME);assert.equal(launch.env.FIXTURE_CREDENTIAL,original.FIXTURE_CREDENTIAL);assert.deepEqual(f.env,original);assert.equal(launch.identityPaths.length,3);
});
test('missing bundle helper is not reported as complete and keeps existing PATH fallback',t=>{
 const f=fixture(t,{helper:false}),r=loader()('codex-runtime-resolver.js');const launch=r.resolveCodexCliLaunch({...f.opts,env:f.env});
 assert.equal(launch.path,f.standalone);assert.equal(launch.source,'path');assert.equal(launch.complete,false);assert.deepEqual(launch.env,f.env);
});
test('explicit binary and environment overrides never silently switch to complete desktop',t=>{
 const f=fixture(t),r=loader()('codex-runtime-resolver.js');
 assert.equal(r.resolveCodexCliLaunch({...f.opts,env:f.env,bin:f.standalone}).path,f.standalone);
 assert.equal(r.resolveCodexCliLaunch({...f.opts,env:{...f.env,OPENBOT_CODEX_BIN:f.standalone}}).path,f.standalone);
 assert.equal(r.resolveCodexCliLaunch({...f.opts,env:{...f.env,OPENBOT_CODEX_BIN:path.join(f.root,'missing')}}),null);
 assert.equal(r.resolveCodexCliLaunch({...f.opts,env:f.env,bin:path.join(f.root,'missing')}),null);
});
test('explicit symlink into a complete runtime pairs helper from its actual target without switching installation',t=>{
 const f=fixture(t),r=loader()('codex-runtime-resolver.js');const alias=path.join(f.pathDir,'explicit-codex');fs.symlinkSync(f.wrapper,alias);
 const launch=r.resolveCodexCliLaunch({...f.opts,env:f.env,bin:alias});assert.equal(launch.path,alias);assert.equal(launch.runtimeBinary,f.binary);assert.equal(launch.helperPath,f.host);assert.equal(launch.source,'explicit');
});
test('explicit wrapper without helper still pins its actual underlying CLI and does not switch',t=>{
 const f=fixture(t,{helper:false}),r=loader()('codex-runtime-resolver.js');const launch=r.resolveCodexCliLaunch({...f.opts,env:f.env,bin:f.wrapper});assert.equal(launch.path,f.wrapper);assert.equal(launch.runtimeBinary,f.binary);assert.equal(launch.helperPath,null);assert.equal(launch.complete,false);assert.ok(launch.identityPaths.includes(f.binary));assert.deepEqual(launch.env,f.env);
});
test('relative explicit binary retains the requested working-directory meaning',t=>{
 const f=fixture(t),r=loader()('codex-runtime-resolver.js');const relative=path.relative(f.root,f.standalone);const launch=r.resolveCodexCliLaunch({...f.opts,env:f.env,cwd:f.root,bin:relative});assert.equal(launch.path,f.standalone);assert.equal(launch.source,'explicit');
});
test('missing PATH still equips paired desktop helper and non-mac only uses PATH fallback',t=>{
 const f=fixture(t),r=loader()('codex-runtime-resolver.js');const launch=r.resolveCodexCliLaunch({...f.opts,env:{CODEX_HOME:f.env.CODEX_HOME,FIXTURE_CREDENTIAL:'owned'}});
 assert.equal(launch.env.PATH,path.dirname(f.host)+':/usr/bin:/bin');
 assert.equal(cp.spawnSync(launch.command,['--version'],{env:launch.env,encoding:'utf8'}).status,0);assert.equal(launch.env.CODEX_HOME,f.env.CODEX_HOME);
 const linux=r.resolveCodexCliLaunch({platform:'linux',env:f.env,applicationDirs:{get map(){throw Error('must not inspect desktop');}}});assert.equal(linux.path,f.standalone);
});
test('detection and actual direct CLI use same full runtime and actual helper PATH',async t=>{
 const f=fixture(t),agents=loader()('agents.js');const [found]=await agents.detectAgents({catalog:[spec(agents)],env:f.env,pathEnv:f.env.PATH,codexRuntimeOptions:f.opts});
 assert.equal(found.path,f.wrapper);assert.equal(found.version,'0.166.0-fixture');assert.equal(found.launchIdentity.length,3);
 const calls=[];const result=await agents.runAgent({spec:spec(agents),prompt:'owned fixture only',cwd:f.root,env:f.env,pathEnv:f.env.PATH,codexRuntimeOptions:f.opts,timeoutMs:3000,spawn:(bin,args,options)=>{calls.push({bin,env:options.env});return cp.spawn(bin,args,options);}});
 assert.equal(calls.length,1);assert.equal(calls[0].bin,f.wrapper);assert.equal(calls[0].env.PATH,path.dirname(f.host)+':'+f.env.PATH);assert.equal(JSON.parse(result.text).codexHome,f.env.CODEX_HOME);assert.equal(fs.readFileSync(path.join(f.root,'owned-artifact.txt'),'utf8'),'fixture tool write');
});
test('real catalog preflight records matching wrapper version and all runtime component pins',async t=>{
 const f=fixture(t),agents=loader()('agents.js');const repo=process.env.OPENBOT_SOURCE_REPO || path.resolve(__dirname,'..');const {ExecutorCatalog}=require(path.join(repo,'src/executor-catalog'));
 const runtime={...agents,detectAgents:options=>agents.detectAgents({...options,codexRuntimeOptions:f.opts})};const catalog=new ExecutorCatalog({runtime,env:f.env});const prepared=await catalog.preflight({executorId:'agent:codex',transport:'cli'},{purpose:'switch'});
 assert.equal(prepared.executableIdentity.path,f.wrapper);assert.equal(prepared.launchIdentity.length,3);assert.equal(prepared.provenance.agentVersion,'0.166.0-fixture');
 const result=await agents.runAgent({spec:spec(agents),bin:prepared.executableIdentity.path,expectedLaunchIdentity:prepared.launchIdentity,env:f.env,prompt:'owned catalog fixture',cwd:f.root,timeoutMs:3000});assert.equal(JSON.parse(result.text).helper,f.host);
});
test('detection refuses runtime component drift during version probing',async t=>{
 const f=fixture(t),agents=loader()('agents.js');await assert.rejects(agents.detectAgents({catalog:[spec(agents)],env:{...f.env,FIXTURE_DRIFT_HELPER:f.host},pathEnv:f.env.PATH,codexRuntimeOptions:f.opts}),{code:'EXECUTOR_EXECUTABLE_CHANGED'});
});
test('AgentRuntime passes the same pinned launch/env to CLI after session callbacks',async t=>{
 const f=fixture(t),load=loader(),agents=load('agents.js'),{AgentRuntime}=load('agent-runtime.js');let seen;
 const runtime=new AgentRuntime({runAgent:options=>{seen=options;return agents.runAgent(options);}});t.after(()=>runtime.closeAll());
 const result=await runtime.runOnce({sessionKey:'fixture:codex',spec:spec(agents),prompt:'owned fixture',cwd:f.root,env:f.env,codexRuntimeOptions:f.opts,timeoutMs:3000});
 assert.equal(seen.bin,f.wrapper);assert.equal(seen.expectedLaunchIdentity.length,3);assert.equal(seen.env.PATH,path.dirname(f.host)+':'+f.env.PATH);assert.equal(JSON.parse(result.text).marker,'owned-secret');
});
test('a started known-failed CLI never reselects desktop/falls back after failure',async t=>{
 const f=fixture(t,{helper:false}),agents=loader()('agents.js');const calls=[];
 await assert.rejects(agents.runAgent({spec:spec(agents),bin:f.standalone,prompt:'owned fixture',cwd:f.root,env:f.env,codexRuntimeOptions:f.opts,timeoutMs:3000,spawn:(bin,args,options)=>{calls.push(bin);f.addHelper();return cp.spawn(bin,args,options);}}),/missing codex-code-mode-host/);
 assert.deepEqual(calls,[f.standalone]);assert.equal(fs.existsSync(path.join(f.root,'owned-artifact.txt')),false);
});
test('paired helper drift after Runtime onDispatch is rejected, not switched/replayed',async t=>{
 const f=fixture(t),load=loader(),agents=load('agents.js'),{AgentRuntime}=load('agent-runtime.js');let spawns=0;
 const runtime=new AgentRuntime();t.after(()=>runtime.closeAll());
 await assert.rejects(runtime.runOnce({sessionKey:'fixture:drift',spec:spec(agents),prompt:'owned fixture',cwd:f.root,env:f.env,codexRuntimeOptions:f.opts,timeoutMs:3000,onDispatch:()=>fs.appendFileSync(f.host,'\n// drift\n'),spawn:()=>{spawns++;throw Error('must not spawn');}}),{code:'EXECUTOR_EXECUTABLE_CHANGED'});
 assert.equal(spawns,0);
});
test('App Server retains its existing explicit override, raw desktop order and independent fallback',t=>{
 const f=fixture(t),load=loader(),app=load('codex-app-server-runtime.js');
 assert.equal(app.codexAppServerBinary(f.env,f.opts),f.binary);
 assert.equal(app.codexAppServerBinary({...f.env,OPENBOT_CODEX_APP_SERVER_BIN:f.standalone},f.opts),f.standalone);
 assert.equal(app.codexAppServerBinary({...f.env,OPENBOT_CODEX_APP_SERVER_BIN:'/missing'},f.opts),'');
 assert.equal(app.codexAppServerBinary({PATH:''},{platform:'linux',exists:()=>{throw Error('must not inspect');}}),'');
});
