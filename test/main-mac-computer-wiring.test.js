'use strict';
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), os = require('node:os'), vm = require('node:vm');
const { spawn } = require('node:child_process');
const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
const slice = (a,b) => source.slice(source.indexOf(a), source.indexOf(b,source.indexOf(a)+a.length));
async function mcp(config, args) {
 const child=spawn(config.command,config.args,{env:{...process.env,...Object.fromEntries(config.env.map(e=>[e.name,e.value]))},stdio:['pipe','pipe','pipe']});
 let next=0,buffer='';const waiting=new Map();child.stderr.resume();
 child.stdout.on('data',c=>{buffer+=c;let i;while((i=buffer.indexOf('\n'))>=0){const line=buffer.slice(0,i);buffer=buffer.slice(i+1);if(line){const r=JSON.parse(line);waiting.get(r.id)?.(r);waiting.delete(r.id);}}});
 const rpc=(method,params)=>new Promise((resolve,reject)=>{const id=++next,timer=setTimeout(()=>reject(Error('MCP timeout')),3000);waiting.set(id,r=>{clearTimeout(timer);resolve(r);});child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');});
 try{await rpc('initialize',{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'owned',version:'1'}});return await rpc('tools/call',{name:'mac_computer',arguments:args});}
 finally{child.stdin.end();await new Promise(resolve=>child.once('close',resolve));}
}
function fixture(t, overrides={}) {
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mac-main-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const bot={id:'owned',toolsEnabled:true,agent:{id:'codex',transport:'appserver',model:'owned'},messages:[{id:'message1',role:'user',text:'owned task'}]};
 const state={bots:[bot]},file=path.join(dir,'state.json');fs.writeFileSync(file,JSON.stringify(state));
 const calls=[],journal=[],sent=[],finishes=[],controller=new AbortController();let enabled=true,held;
 const spec={id:'codex',name:'Codex',cli:{}};
 const context={memorySummaryReceipts:new (require('../src/memory-summary').MemorySummaryReceipts)(),console,process,AbortController,Map,Set,Buffer,fs,currentState:state,streams:new Map(),toolRuns:new Map(),screenClaims:new Map(),
  require:name=>name==='./src/dsh-module'?{resolveDshNodeExecutable:()=>process.execPath}:require('../'+name.slice(2)),
  agents:{getSpec:()=>spec,composePrompt:messages=>JSON.stringify(messages)},
  marketKnowledgeContext:{lookup:()=>null},
  botById:id=>context.currentState.bots.find(b=>b.id===id),hasWorkspaceBinding:()=>false,isNodeBot:()=>false,
  executionTarget:r=>({...(r.hostId?{hostId:r.hostId}:{})}),
  executionHost:{describe:()=>({id:'this-mac'}),requireCapability:(_c,target)=>{if(target.hostId&&target.hostId!=='this-mac')throw Object.assign(Error('wrong host'),{code:'EXECUTION_TARGET_MISMATCH'});},
   runNativeTask:async options=>{held=options;calls.push(options);options.beforeExecute();if(overrides.execute)await overrides.execute(options,{context,bot,file,mcp});return {text:'fixture result',model:'owned',usage:{inputTokens:5,outputTokens:3}};}},
  store:{file,ensureSpace:()=>dir,save:next=>{journal.push(['save',next]);if(overrides.save)return overrides.save(next);fs.writeFileSync(file,JSON.stringify(next));return{ok:true};}},contractForMessage:()=>({rules:[]}),
  actionLedger:{open:x=>{journal.push(['open',x]);return{id:'task1'};},reserve:(_id,x)=>{journal.push(['reserve',x]);return{id:'reservation1'};},settle:(_id,_r,x)=>journal.push(['settle',x]),finish:(_id,x)=>finishes.push(x)},
  toolHistory:{begin:x=>journal.push(['begin',x]),record:x=>journal.push(['record',x]),finish:(_id,x)=>journal.push(['finish',x])},
  desktopPluginHost:{computer:{status:()=>({enabled,epoch:1,releaseDigest:'sealed'}),closeTurn:async()=>journal.push(['closed']),invoke:async(args,ctx)=>{ctx.guard();journal.push(['invoke',args]);assert.equal(ctx.sourceMessageId,'message1');assert.equal(ctx.hostId,'this-mac');if(overrides.invoke)return overrides.invoke(args,ctx);return{actionApplied:true,verified:false};}}},
  assertDesktopTurn:c=>{if(c.signal.aborted)throw Object.assign(Error('aborted'),{code:'ABORTED'});},
  desktopTurnCanPublish:c=>!c.signal.aborted,sendWorkbench:()=>{},requestToolPermission:async()=>true,requestAgentPermission:async()=>null,
  trackExecution:p=>p,stageDesktopTerminal:(_e,_c,channel,payload,outcome)=>{journal.push(['terminal',channel,outcome]);sent.push([channel,payload,outcome]);},finishCompanionRun:()=>{},compactModelMessages:x=>x,
  // This routing fixture has no deletion fences; output-guard behavior is covered with real Store memory below.
  guardBotGeneratedOutput:(_botId,text)=>({text:String(text ?? ""),blocked:false,enabled:false}),
  settleHardwareDesktopTurn: async () => {}, hardwareRuntime: null, assertHardwareAdmission: () => {}, publishHardwareDelta: () => {}, validBotId:id=>id==='owned',mergeTaskResults:require('../src/state').mergeTaskResults,
  protectExecutorState:s=>s,protectWorkspaceBindings:s=>s,protectRendererBotSettings:s=>({state:s}),protectRendererPreferences:s=>({state:s}),
  isDeepStrictEqual:require('node:util').isDeepStrictEqual,normalizePrimary:()=>{},normalizeHiddenBotIds:s=>s.hiddenBotIds||[],
  replaceCurrentState:s=>{context.currentState=s;},syncChannels:()=>{},screenManager:{sessions:new Map()},
  runAgentChat:()=>({ordinary:true}),runNativeBrowserChat:()=>({browser:true})};
 vm.createContext(context);
 vm.runInContext(slice('function saveRendererState(', 'function changeScreenControl('),context);
 vm.runInContext(slice('function desktopChatSource(', 'function desktopChildDrainRequired(')+slice('function runNativeMacComputerChat(', 'function queueAguiConnectionInvalidation(')+slice('function launchDesktopChat(', 'async function acceptDesktopChat(')+slice('function changeScreenControl(', 'function requestToolPermission('),context);
 const event={sender:{isDestroyed:()=>false,send:()=>{}}},turn={controller,isCurrent:()=>true,trackDependency:()=>{},drainDependencies:async()=>{}};
 const request=extra=>({streamId:'run1',botId:bot.id,computerUse:'mac',sourceMessageId:'message1',messages:[{role:'user',content:'owned task'}],...extra});
 // Register the production IPC callback with a controlled admission boundary;
 // the actual launch/dispatch/source/native tool lifecycle is executed above.
 let handler;context.handle=(_name,fn)=>handler=fn;context.acceptDesktopChat=(e,r)=>context.launchDesktopChat(e,r,bot,turn);
 vm.runInContext(slice("  handle('llm:chat',", "\n"),context);
 return {context,bot,file,controller,journal,finishes,sent,calls,request,invoke:r=>handler(event,r),settle:()=>controller.execution,disable:()=>enabled=false,get held(){return held;}};
}
test('main IPC mac dispatch injects exact per-turn native MCP and persists unknown action intent without replay',async t=>{
 const f=fixture(t,{execute:async(options,{mcp})=>{
  const reply=await mcp(options.mcpServers[0],{operation:'click',targetId:'a'.repeat(32),snapshotId:'b'.repeat(32),x:1,y:1});
  assert.equal(reply.result.isError,undefined);
 }});
 assert.equal(f.invoke(f.request()).computerUse,'mac');await f.settle();
 assert.equal(f.calls.length,1);assert.equal(f.calls[0].transport,'appserver');assert.equal(f.calls[0].sessionKey,'mac:owned');assert(f.calls[0].macComputerSessionIdentity);
 assert.equal(f.journal.filter(x=>x[0]==='invoke').length,1);
 assert.equal(f.journal.find(x=>x[0]==='settle')[1].state,'unknown');
 assert.equal(f.finishes.at(-1).status,'needs-review');assert.equal(f.sent.at(-1)[0],'llm:done');
 assert.throws(f.held.beforeExecute,{code:'ABORTED'});
});
test('main IPC refuses missing source, wrong host, disabled tools/plugin and remote ownership before native spawn',async t=>{
 for(const mode of ['source','host','tools','plugin','remote','transport']){
  const f=fixture(t);let r=f.request();
  if(mode==='source')r.sourceMessageId='other';if(mode==='host')r.hostId='other';if(mode==='tools')f.bot.toolsEnabled=false;if(mode==='plugin')f.disable();if(mode==='remote')f.bot.executionLocation='node';if(mode==='transport')f.bot.agent.transport='bogus';
  assert.throws(()=>f.invoke(r));assert.equal(f.calls.length,0);assert.equal(f.journal.filter(x=>x[0]==='invoke').length,0);
 }
});
test('persisted source mutation during native run stops before MCP effect',async t=>{
 const f=fixture(t,{execute:async(options,{file,mcp})=>{fs.writeFileSync(file,JSON.stringify({bots:[]}));const reply=await mcp(options.mcpServers[0],{operation:'list'});assert.equal(reply.result.structuredContent.code,'TASK_SOURCE_REQUIRED');throw Object.assign(Error('source changed'),{code:'TASK_SOURCE_REQUIRED'});}});
 f.invoke(f.request());await assert.rejects(f.settle(),{code:'TASK_SOURCE_REQUIRED'});assert.equal(f.journal.filter(x=>x[0]==='invoke').length,0);
});
test('main takeover synchronously aborts Mac authority even if audit fails and never resumes it',async t=>{
 const f=fixture(t,{execute:async(options,{context,mcp})=>{
  context.toolHistory.record=()=>{throw Error('audit disk');};
  assert.equal(context.changeScreenControl('owned','takeover').ok,false);assert.equal(options.signal.aborted,true);
  assert.throws(options.beforeExecute);throw Object.assign(Error('stopped'),{code:'ABORTED'});
 }});
 f.invoke(f.request());await assert.rejects(f.settle(),{code:'ABORTED'});assert.equal(f.journal.filter(x=>x[0]==='invoke').length,0);
});
test('ordinary native and browser routes retain their existing dispatch',t=>{
 const f=fixture(t);assert.equal(f.invoke(f.request({computerUse:'browser'})).browser,true);
 assert.equal(f.invoke(f.request({computerUse:undefined,agent:f.bot.agent})).ordinary,true);assert.equal(f.calls.length,0);
});

test('unknown native failure remains durably unknown and is never retried by main',async t=>{
 const f=fixture(t,{invoke:async()=>{throw Object.assign(Error('uncertain native delivery'),{code:'MAC_COMPUTER_OUTCOME_UNKNOWN',actionApplied:true});},execute:async(options,{mcp})=>{
  const reply=await mcp(options.mcpServers[0],{operation:'type',targetId:'a'.repeat(32),snapshotId:'b'.repeat(32),text:'owned'});
  assert.equal(reply.result.isError,true);assert.equal(reply.result.structuredContent.code,'MAC_COMPUTER_OUTCOME_UNKNOWN');
 }});
 f.invoke(f.request());await f.settle();assert.equal(f.journal.filter(x=>x[0]==='invoke').length,1);
 assert.equal(f.journal.find(x=>x[0]==='settle')[1].state,'unknown');assert.equal(f.finishes.at(-1).status,'needs-review');
});

test('Mac reply commits complete stable metadata before terminal publication and reload',async t=>{
 const f=fixture(t);f.invoke(f.request());await f.settle();
 const message=JSON.parse(fs.readFileSync(f.file)).bots[0].messages.find(m=>m.id==='msg_tool_run1');
 assert(message);assert.equal(message.runId,'run1');assert.equal(message.kind,'tool-run');assert.equal(message.model,'owned');assert.deepEqual(message.usage,{inputTokens:5,outputTokens:3});assert.match(message.text,/fixture result/);
 assert.deepEqual(JSON.parse(JSON.stringify(f.context.currentState.bots[0].messages.at(-1))),message);
 const terminal=f.sent.at(-1);assert.equal(terminal[2],'completed');assert.equal(terminal[1].messageId,message.id);assert.deepEqual(JSON.parse(JSON.stringify(terminal[1].message)),message);
 assert.equal(f.finishes.at(-1).status,'needs-review');assert.equal(terminal[1].completion.status,'unconfirmed');
 assert.equal(f.controller.companionResult,'interrupted');assert(f.journal.findIndex(x=>x[0]==='save')<f.journal.findIndex(x=>x[0]==='terminal'));
});
test('Mac reply write failure leaves live and disk history unchanged and cannot publish done',async t=>{
 const f=fixture(t,{save:()=>({ok:false,message:'owned disk full'})}),before=fs.readFileSync(f.file,'utf8');
 f.invoke(f.request());await assert.rejects(f.settle(),{code:'BOT_REPLY_SAVE_FAILED'});
 assert.equal(fs.readFileSync(f.file,'utf8'),before);assert.equal(f.context.currentState.bots[0].messages.length,1);
 assert.equal(f.sent.some(x=>x[0]==='llm:done'),false);assert.equal(f.journal.some(x=>x[0]==='finish'&&x[1].status==='done'),false);
 assert.equal(f.controller.companionResult,'failed');assert.equal(f.finishes.at(-1).status,'failed');
});
test('real renderer save merge preserves missing and same-ID stale Mac replies without duplication',async t=>{
 const f=fixture(t),stale=JSON.parse(fs.readFileSync(f.file));f.invoke(f.request());await f.settle();
 const canonical=JSON.parse(fs.readFileSync(f.file)).bots[0].messages.at(-1);
 assert.equal(f.context.saveRendererState(stale).ok,true);
 let disk=JSON.parse(fs.readFileSync(f.file));assert.deepEqual(disk.bots[0].messages.at(-1),canonical);
 const conflicting=JSON.parse(JSON.stringify(disk));conflicting.bots[0].messages.at(-1).text='stale truncated reply';conflicting.bots[0].messages.at(-1).model='stale';
 assert.equal(f.context.saveRendererState(conflicting).ok,true);
 disk=JSON.parse(fs.readFileSync(f.file));assert.deepEqual(disk.bots[0].messages.at(-1),canonical);assert.equal(disk.bots[0].messages.filter(m=>m.id===canonical.id).length,1);
});
test('existing renderer Bot deletion still removes its conversation without host resurrection',async t=>{
 const f=fixture(t);f.invoke(f.request());await f.settle();
 assert.equal(f.context.saveRendererState({bots:[]}).ok,true);
 assert.deepEqual(JSON.parse(fs.readFileSync(f.file)).bots,[]);assert.equal(f.context.currentState.bots.length,0);
});
test('existing explicit native-session reset preserves conversation history and resets the Mac session',async t=>{
 const f=fixture(t);f.invoke(f.request());await f.settle();const before=fs.readFileSync(f.file,'utf8'),resets=[];let handler;
 f.context.agentRuntime={sessionKeys:()=>['mac:owned:executor:agent:codex:1','desktop:other'],reset:async key=>resets.push(key)};
 f.context.codexHomeRuntime={resetBot:async id=>resets.push('home:'+id)};
 f.context.sessionBotId=require('../src/agent-workspace-binding').sessionBotId;
 f.context.handle=(name,fn)=>{assert.equal(name,'agents:reset-session');handler=fn;};
 vm.runInContext(slice("  handle('agents:reset-session',",'  /* ---------- 派单'),f.context);
 assert.equal((await handler({},'owned')).ok,true);assert(resets.includes('mac:owned:executor:agent:codex:1'));assert(resets.includes('home:owned'));
 assert.equal(fs.readFileSync(f.file,'utf8'),before);assert.equal(f.context.currentState.bots[0].messages.length,2);
});
