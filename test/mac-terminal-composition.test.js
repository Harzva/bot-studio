'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),crypto=require('node:crypto'),{createRequire}=require('node:module');
const BASE=path.resolve(__dirname,'..'),SRC=BASE;
const actualSource=fs.readFileSync(path.join(BASE,'main.js'),'utf8');
const terminalLine="usage: message.usage, messageId, message, kind: 'tool-run', runId: streamId, completion }, 'completed');";
const source=process.env.OPENBOT_TERMINAL_TEST_UNPATCHED?actualSource.replace(terminalLine,terminalLine.replace("'completed'","'blocked'")):actualSource;
const slice=(a,b)=>source.slice(source.indexOf(a),source.indexOf(b,source.indexOf(a)+a.length));

// Run each failure case in its own process so the real runtime fixtures keep
// their own environment and cleanup. No native model or desktop input is used.
if(!process.env.OPENBOT_MAC_TERMINAL_CASE){
 const {spawnSync}=require('node:child_process');
 for(const variant of ['normal','original','cleanup','cancel','owner'])test('Mac terminal composition: '+variant,()=>{
  const env={...process.env,OPENBOT_MAC_TERMINAL_CASE:variant};
  delete env.NODE_TEST_CONTEXT;
  delete env.OPENBOT_TERMINAL_FAILURE;delete env.OPENBOT_TERMINAL_TEST_UNPATCHED;
  if(variant==='original')env.OPENBOT_TERMINAL_TEST_UNPATCHED='1';
  else if(variant!=='normal')env.OPENBOT_TERMINAL_FAILURE=variant;
  const r=spawnSync(process.execPath,['--test',__filename],{env,encoding:'utf8',timeout:20000});
  assert.equal(r.status,0,(r.stdout||'')+'\n'+(r.stderr||'')+(r.error?.message||''));
  assert.match(r.stdout,/# pass 1\b/,'The child must execute the composition case.');
 });
}else{
let fixtureSource=fs.readFileSync(BASE+'/test/main-mac-computer-wiring.test.js','utf8').split("test('main IPC")[0];fixtureSource=fixtureSource.replace("const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');",'const source = candidate;');const fixture=new Function('require','__dirname','candidate',fixtureSource+'\nreturn fixture;')(createRequire(BASE+'/test/main-mac-computer-wiring.test.js'),BASE+'/test',source);
const {ExecutorService}=require(SRC+'/src/executor-service'),{DesktopSteering}=require(SRC+'/src/desktop-steering'),{CodexHomeRuntime}=require(SRC+'/src/codex-home-runtime');
test('actual main outer coordinator + ExecutorService + native runtime can settle Mac review reply and resume same session',async t=>{
 const f=fixture(t),ctx=f.context,dir=path.dirname(f.file),home=path.join(dir,'home');fs.mkdirSync(home);const stat=fs.statSync(home),bin=path.join(dir,'codex');fs.writeFileSync(bin,'#!'+process.execPath+'\nrequire('+JSON.stringify(BASE+'/test/fixtures/codex-app-server.cjs')+');\n',{mode:0o700});const runtime=new CodexHomeRuntime({dir:path.join(dir,'sessions'),resolveHome:async()=>({id:'aaaaaaaaaaaa',path:home,identity:stat.dev+':'+stat.ino,credentialStore:'file'})});t.after(()=>runtime.closeAll());
 const binding={schema:1,executorId:'agent:codex',transport:'appserver',model:'owned',revision:0,generation:0};Object.assign(f.bot,{executorBinding:binding,executorState:{status:'idle'},permissionRevision:0,settingsRevision:0,executionLocation:'local'});fs.writeFileSync(f.file,JSON.stringify(ctx.currentState));ctx.require=name=>require(path.join(SRC,name));
 const steering=new DesktopSteering({dir:path.join(dir,'steering')});t.after(()=>steering.close());ctx.desktopSteering={ready:()=>steering.ready(),snapshot:()=>steering.snapshot(),start:(meta,fn)=>steering.start(JSON.parse(JSON.stringify(meta)),fn)};
 ctx.executorService=new ExecutorService({catalog:{preflight:async()=>({})},getState:()=>ctx.currentState,commitState:next=>{ctx.currentState=next;return ctx.store.save(next);},authorize:()=>true,checkpoint:async()=>({schema:'owned-checkpoint'})});ctx.executorDispatch={withLease:(_lease,fn)=>fn()};
 Object.assign(ctx,{crypto,assertWorkspaceDispatch:()=>{},superbotEnabled:()=>false,botDirectoryContext:{prepend:x=>x},desktopConversationMessages:(_bot,m)=>m,desktopContextOptions:()=>({}),appObservationHistory:()=>[],appRecordingHistory:()=>[],board:null,withBotActivity:(_b,fn)=>fn(),jevAdvice:()=>({observeMessage:()=>{}}),notifyAttention:()=>{}});
 const companions=[];ctx.finishCompanionRun=(_id,controller)=>companions.push(controller.companionResult);
 const native=[];ctx.executionHost.runNativeTask=async options=>{options.beforeExecute();native.push(options);const result=await runtime.run({botId:'owned',homeId:'aaaaaaaaaaaa',bin,cwd:dir,sessionKey:options.sessionKey,prompt:options.prompt,beforeExecute:options.beforeExecute,env:{...process.env,FAKE_LOG:path.join(dir,'requests.jsonl')}});if(process.env.OPENBOT_TERMINAL_FAILURE==='cleanup')throw Object.assign(Error('bounded cleanup failure'),{code:'AGENT_CLEANUP_FAILED'});if(process.env.OPENBOT_TERMINAL_FAILURE==='cancel')ctx.streams.get('run1').abort();if(process.env.OPENBOT_TERMINAL_FAILURE==='owner')ctx.currentState.bots[0].permissionRevision++;return result;};
 vm.runInContext(slice('function stageDesktopTerminal(', 'function desktopChatSource(')+slice('async function acceptDesktopChat(', 'function runLocalQueuedTask('),ctx);
 const event={sender:{isDestroyed:()=>false,send:(channel,payload)=>f.sent.push([channel,payload])}};
 for(let i=1;i<=2;i++){if(i===2){ctx.currentState.bots[0].messages.push({id:'message2',role:'user',text:'resume observation'});ctx.store.save(ctx.currentState);}const sourceMessageId='message'+i,text=i===1?'owned task':'resume observation';const receipt=await ctx.acceptDesktopChat(event,f.request({streamId:'run'+i,sourceMessageId,messages:[{role:'user',content:text}]}));assert.equal(receipt.ok,true);const until=Date.now()+5000;while(steering.snapshot().records.find(r=>r.streamId==='run'+i)?.status==='queued'||steering.snapshot().records.find(r=>r.streamId==='run'+i)?.status==='running'){assert(Date.now()<until);await new Promise(r=>setTimeout(r,10));}const record=steering.snapshot().records.find(r=>r.streamId==='run'+i);if(process.env.OPENBOT_TERMINAL_FAILURE){assert.equal(ctx.executorService.inspect('owned').state.status,'unknown');assert.equal(f.sent.some(([c])=>c==='llm:done'),false);assert.equal(ctx.currentState.bots[0].messages.some(m=>m.id==='msg_tool_run1'),false);assert.equal(native.length,1);return;}if(process.env.OPENBOT_TERMINAL_TEST_UNPATCHED){assert.equal(ctx.executorService.inspect('owned').state.status,'unknown');assert.equal(ctx.executorService.inspect('owned').state.reason,'EXECUTOR_RESULT_UNCONFIRMED');assert.equal(companions.at(-1),'interrupted');assert.equal(native.length,1);return;}assert.equal(record.status,'succeeded',JSON.stringify(record));assert.equal(companions.at(-1),'interrupted');assert.equal(ctx.executorService.inspect('owned').state.status,'idle');const message=JSON.parse(fs.readFileSync(f.file)).bots[0].messages.find(m=>m.id==='msg_tool_run'+i);assert(message);assert.match(message.text,/实际结果仍需核查/);assert.equal(message.kind,'tool-run');assert.equal(f.finishes.at(-1).status,'needs-review');assert.equal(f.journal.filter(x=>x[0]==='finish').at(-1)[1].completion.status,'unconfirmed');assert(f.sent.some(([c,p])=>c==='llm:done'&&p.messageId===message.id));}
 const requests=fs.readFileSync(path.join(dir,'requests.jsonl'),'utf8').trim().split('\n').map(JSON.parse);assert(requests.some(r=>r.method==='thread/resume'));assert.equal(requests.filter(r=>r.method==='thread/start').length,1);assert.equal(native.length,2);assert.equal(native[0].sessionKey,native[1].sessionKey);
});

}
