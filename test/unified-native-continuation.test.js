'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const root = path.resolve(__dirname, '..');
const os = require('node:os');
const { UnifiedWorkspaceService, fields } = require(root + '/src/unified-workspace-service');
const { ProjectConversationService } = require(root + '/src/project-conversation-service');
const { ThreadExecutionProfiles } = require(root + '/src/thread-execution-profiles');
const { ExecutorCatalog } = require(root + '/src/executor-catalog');
const { localCodexHomes } = require(root + '/src/codex-homes');
const scope = {spaceId:'personal',scopeRevision:1};
async function fixture(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'owned-native-test-')));
  const cwd=path.join(dir,'project'); fs.mkdirSync(cwd);
  const catalog = new ExecutorCatalog(), profiles = new ThreadExecutionProfiles({config:{},executorCatalog:catalog});
  const bots=[{id:'role',name:'Role',persona:'Role context',model:'deepseek-flash'}];
  let service, calls=[];
  const options={dir:path.join(dir,'state'),fileOptions:{watch:false},getSnapshot:()=>({bots,spaces:[],instances:[],legacyTasks:[]}),
    getBot:()=>bots[0],getLegacyMessages:()=>[],bindThreadExecution:x=>profiles.bind(x),resolveThreadExecution:x=>profiles.resolve(x),
    describeExecution:({bot,thread})=>({adapterId:bot.agent?.id||'dsh',transport:thread.executionBinding?.transport||'api',spec:require(root+'/src/agents').getSpec('codex'),hostId:'local',configIdentity:'unchanged'}),
    execute:async input=>{calls.push(input);input.beforeExecute();await input.onSession({sessionId:'native-branch',sourceThreadId:input.previousNativeLink?'native-branch':'native-source',transport:'appserver',sessionMode:input.previousNativeLink?'resume':'fork',resumed:!!input.previousNativeLink,environmentIdentity:'fixture-env',adapterState:{capabilities:{loadSession:true}}});input.onDispatch();return {text:'verified result',sessionId:'native-branch',transport:'appserver',resumed:!!input.previousNativeLink,sessionMode:input.previousNativeLink?'resume':'fork'};}};
  const source={sourceId:'codex-source-test',sourceThreadId:'source-thread',nativeThreadId:'native-source',home:dir,homeIdentity:'fixture',cwd,model:'native-model'};
  async function open(){service=new UnifiedWorkspaceService(options);await service.files.ready();service.state(scope);service.readCodexHistory=async()=>({ok:true});service.codexHistory={executionSource:async()=>source,close:async()=>{}};}
  await open();
  t.after(async()=>{await service.close();fs.rmSync(dir,{recursive:true,force:true});});
  const command=(action,operationId,input={})=>service.command({...scope,action,operationId,...input});
  const project=command('createProject','project',{name:'Real-binding-shape'}).entity;
  const binding=service.bindRoot({...scope,projectId:project.id,operationId:'root'},cwd).entity;
  const controller=()=>new ProjectConversationService({workspace:service,authorizeScope:()=>true,getConversationBot:()=>service.botReference('personal','role')});
  return {dir,cwd,project,binding,source,profiles,catalog,calls,command,get service(){return service;},controller,
    input:{...scope,projectId:project.id,operationId:'selection',sourceId:source.sourceId,sourceThreadId:source.sourceThreadId,mode:'fork',explicitSelection:true},
    async restart(){await service.close();await open();},async settle(id){await service.active.get(id)?.promise;return service.read('personal','Run',id);}};
}
test('explicit native selection binds original cwd and source without any model submission; repeat is stable',async t=>{
  const f=await fixture(t), first=await f.controller().continueNative(f.input);
  assert.equal(first.mode,'native-fork-pending'); assert.equal(first.nativeResume,false);assert.equal(f.calls.length,0);
  assert.equal(first.entity.rootId,f.binding.id);assert.equal(first.entity.executionBinding.transport,'appserver');
  assert.equal(first.entity.nativeContinuation.nativeThreadId,'native-source');
  await f.restart();const next=await f.controller().continueNative(f.input);assert.equal(next.threadId,first.threadId);assert.equal(next.duplicate,true);
  await assert.rejects(f.controller().continueNative({...f.input,mode:'resume'}),{code:'OPERATION_CONFLICT'});
  assert.throws(()=>f.service.put('personal','tamper',{...fields(next.entity),nativeContinuation:{...next.entity.nativeContinuation,home:'/elsewhere'}},next.entity),{code:'IMMUTABLE'});
});
test('native source rejects missing selection, other space and mismatched project directory',async t=>{
  const f=await fixture(t);
  await assert.rejects(f.controller().continueNative({...f.input,explicitSelection:false}),{code:'PC_SELECTION_REQUIRED'});
  f.source.cwd=path.dirname(f.cwd);await assert.rejects(f.controller().continueNative(f.input),{code:'PC_NATIVE_ROOT_MISMATCH'});
  assert.equal(f.calls.length,0);assert.equal(f.service.state(scope).threads.filter(x=>x.nativeContinuation).length,0);
});
test('new appserver turn submits only new input, retains native binding and uses same native ID after restart',async t=>{
  const f=await fixture(t), selected=await f.controller().continueNative(f.input), threadId=selected.threadId;
  const first=await f.settle(f.command('sendThread','run-one',{threadId,text:'first distinct request'}).runId);
  assert.equal(first.status,'done');assert.equal(first.nativeSessionId,'native-branch');
  assert.equal(f.calls[0].previousNativeLink,null);
  await f.restart();
  const second=await f.settle(f.command('sendThread','run-two',{threadId,text:'follow-up request'}).runId);
  assert.equal(second.status,'done');assert.equal(second.nativeSessionId,first.nativeSessionId);
  assert.equal(f.calls[1].previousNativeLink.nativeEnvironmentIdentity,'fixture-env');
  const submitted=JSON.stringify(f.calls[1].messages);assert.match(submitted,/follow-up request/);assert(!submitted.includes('first distinct request'));assert(!submitted.includes('verified result'));
  assert.equal(second.capabilities.resume.observed.supported,true);
});
test('context handoff to a Bot retains the source project/root and exact selected messages',async t=>{
  const f=await fixture(t);const chat=await f.controller().createChat({...f.input,operationId:'discussion'});
  f.service.transcripts.append({...scope,threadId:chat.threadId,operationId:'history-message',messages:[{id:'chosen',role:'user',text:'Selected prior decision',ts:1}]});
  const continued=f.command('continueThread','handoff',{threadId:chat.threadId,botRef:f.service.botReference('personal','role'),contextRefs:[{type:'Thread',id:chat.threadId,messageIds:['chosen']}]}).entity;
  assert.equal(continued.primaryProjectId,f.project.id);
  const run=await f.settle(f.command('sendThread','handed-run',{threadId:continued.id,text:'Continue work'}).runId);
  assert.equal(run.status,'done');assert.equal(run.cwd,f.cwd);assert.match(JSON.stringify(f.calls[0].messages),/Selected prior decision/);
});
test('managed Codex account discovery is bounded and directory-only',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'owned-homes-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  for(let i=0;i<20;i++){const p=path.join(dir,'.codex-managed-agent/accounts',String(i));fs.mkdirSync(p,{recursive:true});fs.writeFileSync(path.join(p,'state_5.sqlite'),'not opened');}
  const rows=localCodexHomes({},dir);assert.equal(rows.length,16);assert.equal(rows[0].path,path.join(dir,'.codex'));
});

test('stopping during native initialization closes the owned process before shutdown timeout', async t => {
  const { runCodexWorkspaceTurn } = require('../src/codex-workspace-executor');
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owned-codex-attach-stop-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'codex'), ready = path.join(dir, 'ready.json');
  fs.writeFileSync(bin, '#!' + process.execPath + '\n' +
    'const fs=require("node:fs"),ready=' + JSON.stringify(ready) + ';fs.writeFileSync(ready+".tmp", JSON.stringify({pid:process.pid}));fs.renameSync(ready+".tmp",ready);process.stdin.resume();\n', { mode: 0o700 });
  const stat = fs.statSync(dir), controller = new AbortController();
  const started = Date.now();
  const run = runCodexWorkspaceTurn({ bin, cwd: dir, signal: controller.signal,
    continuation: { home: dir, homeIdentity: [stat.dev, stat.ino].join(':'), mode: 'resume', nativeThreadId: 'source' },
    beforeExecute: () => {}, onSession: () => assert.fail('No session is established'),
    onDispatch: () => assert.fail('No native turn may be dispatched'), prompt: 'must not run' });
  run.catch(() => {});
  while (!fs.existsSync(ready) && Date.now() - started < 3000) await new Promise(r => setTimeout(r, 10));
  assert.ok(fs.existsSync(ready), 'owned process reached initialization');
  const pid = JSON.parse(fs.readFileSync(ready)).pid;
  controller.abort();
  await assert.rejects(run, { code: 'CODEX_CLIENT_CLOSED' });
  assert.ok(Date.now() - started < 5000, 'stop stays below Unified shutdown deadline');
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('managed account inventory preserves standard readers within the scanner source budget', t => {
 const { defaultAgentHomes, CATALOG } = require('../src/agent-history-catalog');
 const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'owned-source-budget-')));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 for(let i=0;i<20;i++){const p=path.join(dir,'.codex-managed-agent/accounts',String(i));fs.mkdirSync(p,{recursive:true});fs.writeFileSync(path.join(p,'state_5.sqlite'),'metadata only');}
 const rows=defaultAgentHomes({CODEX_HOME:path.join(dir,'selected'),WORKBUDDY_CONFIG_DIR:path.join(dir,'buddy'),CODEBUDDY_CONFIG_DIR:path.join(dir,'codebuddy')},dir);
 assert.equal(rows.length,32);assert.equal(rows[0].path,path.join(dir,'selected'));
 for(const entry of CATALOG) assert.ok(rows.some(row=>row.path===path.join(dir,entry.directory)&&row.runtime===entry.runtime));
});
