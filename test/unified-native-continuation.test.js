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
 for(const entry of CATALOG.filter(item => item.reader)) assert.ok(rows.some(row=>row.path===path.join(dir,entry.directory)&&row.runtime===entry.runtime), `missing reader ${entry.runtime}:${entry.directory}`);
});

test('Antigravity native continuation binds ACP resume, reuses snapshot idempotently, guards conflicts, and records not-sent on failure', async t => {
  const { DatabaseSync } = require('node:sqlite');
  const { AntigravityConversationImports, recordPromptNotSent } = require('../src/antigravity-conversation-imports');
  const { AgentRuntime } = require('../src/agent-runtime');
  const { classifyDispatchEvidence } = require('../src/bot-service-contract');
  const { sourceIdentity } = require('../src/antigravity-native-session');

  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owned-agy-native-')));
  const prevHome = process.env.HOME;
  process.env.HOME = dir;
  const cwd = path.join(dir, 'project');
  fs.mkdirSync(cwd, { mode: 0o700 });
  const agySessionId = '2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e';
  const desktopHome = path.join(dir, 'Library', 'Application Support', 'Antigravity Google', 'home', '.gemini', 'antigravity');
  const convDir = path.join(desktopHome, 'conversations');
  fs.mkdirSync(convDir, { recursive: true, mode: 0o700 });
  const srcDbPath = path.join(convDir, agySessionId + '.db');
  const db = new DatabaseSync(srcDbPath);
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE trajectory_meta(cascade_id TEXT);');
  db.prepare('INSERT INTO trajectory_meta VALUES(?)').run(agySessionId);
  db.close();
  const sumDb = new DatabaseSync(path.join(desktopHome, 'conversation_summaries.db'));
  sumDb.exec('PRAGMA journal_mode=WAL; CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY,title TEXT,preview TEXT,step_count INTEGER,last_modified_time TEXT,workspace_uris TEXT,status TEXT,source TEXT,project_id TEXT,agent_name TEXT,last_user_input_time TEXT);');
  sumDb.prepare('INSERT INTO conversation_summaries VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(agySessionId, 'Desktop AGY Session', 'preview', 2, '2026-12-01T00:00:00Z', JSON.stringify(['file://' + cwd]), 'COMPLETED', 'IDE', 'p', 'antigravity', '2026-12-01T00:00:00Z');
  sumDb.close();

  const homeStat = fs.lstatSync(desktopHome, { bigint: true });
  const convStat = fs.lstatSync(convDir, { bigint: true });
  const dbStat = fs.lstatSync(srcDbPath, { bigint: true });
  const sourceId = sourceIdentity(desktopHome);
  let activeSource = {
    adapterId: 'agy',
    sourceId,
    sourceThreadId: sourceId + ':thread:' + agySessionId,
    nativeThreadId: agySessionId,
    homeIdentity: `${homeStat.dev}:${homeStat.ino}`,
    conversationsDirIdentity: `${convStat.dev}:${convStat.ino}`,
    dbIdentity: `${dbStat.dev}:${dbStat.ino}`,
    appDataLeaf: 'antigravity',
    cwd
  };

  const libDir = path.join(dir, 'agy-imports');
  const imports = new AntigravityConversationImports(libDir);
  const acpEvents = [];
  let failLoad = false;
  class MockAgyClient {
    constructor(options) { this.options = options; this.onUpdate = options.onUpdate; }
    async start() { this.started = true; }
    async initialize() { return { agentCapabilities: { loadSession: true } }; }
    async loadSession(sessionId) {
      acpEvents.push(['load', sessionId, this.options.strictLoadSessionIdentity]);
      if (failLoad) throw Object.assign(new Error('load failed'), { code: 'AGY_RESUME_UNAVAILABLE' });
      return sessionId;
    }
    async newSession() { acpEvents.push(['new']); return 'blank-session'; }
    async prompt(sessionId, promptText) {
      acpEvents.push(['prompt', sessionId, promptText]);
      this.onUpdate({ text: 'AGY verified reply' });
      return { stopReason: 'end_turn' };
    }
    snapshot() { return { capabilities: { loadSession: true }, session: { id: agySessionId } }; }
    async close() { this.closed = true; }
    cancel() {}
  }
  const agyRuntime = new AgentRuntime({ dir: path.join(dir, 'runtime'), AcpClient: MockAgyClient });
  const catalog = new ExecutorCatalog();
  const profiles = new ThreadExecutionProfiles({ config: {}, executorCatalog: catalog });
  const bots = [{ id: 'role', name: 'Role', persona: '', model: 'deepseek-flash' }];
  const calls = [];
  let service;

  const host = {
    dir: path.join(dir, 'state'),
    fileOptions: { watch: false },
    getSnapshot: () => ({ bots, spaces: [], instances: [], legacyTasks: [] }),
    getBot: () => bots[0],
    getLegacyMessages: () => [],
    bindThreadExecution: x => profiles.bind(x),
    resolveThreadExecution: x => profiles.resolve(x),
    describeExecution: ({ bot, thread }) => ({
      adapterId: bot.agent?.id || 'dsh',
      transport: thread.executionBinding?.transport || 'api',
      spec: require(root + '/src/agents').getSpec('agy'),
      hostId: 'local',
      configIdentity: 'agy-acp-v1'
    }),
    execute: async input => {
      calls.push(input);
      let dispatched = false;
      const agyCont = input.thread.nativeContinuation;
      let cont;
      try {
        cont = await imports.continuationOptions({
          source: srcDbPath,
          cwd: agyCont.cwd,
          sessionId: agyCont.nativeThreadId,
          originalKey: input.sessionKey,
          guard: input.beforeExecute
        });
      } catch (error) {
        recordPromptNotSent({ onDispatch: input.onDispatch, runId: input.runId, adapterId: 'agy' }, error);
        throw error;
      }
      try {
        return await agyRuntime.run({
          sessionKey: cont.sessionKey,
          spec: { id: 'agy', name: 'Antigravity', bin: process.execPath, acp: { args: ['acp'] } },
          transport: 'acp',
          cwd: cont.cwd,
          prompt: input.messages.map(m => m.content).join('\n'),
          antigravityResume: cont.antigravityResume,
          assertAntigravityAvailable: cont.assertAntigravityAvailable,
          beforeExecute: input.beforeExecute,
          onSession: async receipt => input.onSession({ ...receipt, sessionEvidence: 'antigravity-acp-session-load' }),
          onDispatch: async (...args) => { dispatched = true; return input.onDispatch(...args); }
        });
      } catch (error) {
        if (!dispatched) recordPromptNotSent({ onDispatch: input.onDispatch, runId: input.runId, adapterId: 'agy' }, error);
        throw error;
      }
    }
  };

  async function open() {
    service = new UnifiedWorkspaceService(host);
    await service.files.ready();
    service.state(scope);
    service.agyHistoryExecutionSource = async () => activeSource;
  }
  await open();
  t.after(async () => {
    await agyRuntime.closeAll();
    await service.close();
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const command = (action, operationId, input = {}) => service.command({ ...scope, action, operationId, ...input });
  const project = command('createProject', 'agy-proj', { name: 'AGY Project' }).entity;
  const rootBinding = service.bindRoot({ ...scope, projectId: project.id, operationId: 'agy-root' }, cwd).entity;
  const controller = () => new ProjectConversationService({
    workspace: service,
    authorizeScope: () => true,
    getConversationBot: () => service.botReference('personal', 'role')
  });
  const baseInput = {
    ...scope,
    projectId: project.id,
    operationId: 'agy-select-1',
    sourceId: activeSource.sourceId,
    sourceThreadId: activeSource.sourceThreadId,
    mode: 'resume',
    explicitSelection: true,
    title: 'Desktop AGY Session'
  };

  // Fork is rejected for Antigravity
  await assert.rejects(controller().continueNative({ ...baseInput, mode: 'fork' }), { code: 'PC_NATIVE_MODE_UNSUPPORTED' });

  // First selection creates bound ACP thread without dispatching
  const first = await controller().continueNative(baseInput);
  assert.equal(first.mode, 'native-resume-pending');
  assert.equal(first.nativeResume, false);
  assert.equal(first.entity.rootId, rootBinding.id);
  assert.equal(first.entity.executionBinding.executorId, 'agent:agy');
  assert.equal(first.entity.executionBinding.transport, 'acp');
  assert.equal(first.entity.nativeContinuation.nativeThreadId, agySessionId);
  assert.equal(calls.length, 0);

  // BotService plan enforces require-native-resume for agy
  const prepared = service.prepareStartCommand({ ...scope, action: 'sendThread', operationId: 'plan-check', threadId: first.threadId, text: 'check plan' });
  const execution = service.resolveStartExecution(prepared);
  const plan = service.buildBotServicePlan(prepared, execution, { policy: { maxTurns: 1 } }, 1);
  assert.equal(plan.resumePolicy, 'require-native-resume');

  // Repeat click with new operationId & changed title idempotently reuses same thread
  const repeat = await controller().continueNative({ ...baseInput, operationId: 'agy-select-2', title: 'Updated Title' });
  assert.equal(repeat.threadId, first.threadId);
  assert.equal(repeat.duplicate, true);

  // Same nativeThreadId from a DIFFERENT physical source in same space is blocked
  const cliHome = path.join(dir, '.gemini', 'antigravity-cli');
  const otherSourceId = sourceIdentity(cliHome);
  const savedSource = activeSource;
  activeSource = {
    ...savedSource,
    sourceId: otherSourceId,
    sourceThreadId: otherSourceId + ':thread:' + agySessionId,
    homeIdentity: '999:888',
    appDataLeaf: 'antigravity-cli'
  };
  await assert.rejects(
    controller().continueNative({ ...baseInput, operationId: 'agy-collision', sourceId: otherSourceId, sourceThreadId: otherSourceId + ':thread:' + agySessionId }),
    { code: 'OPERATION_CONFLICT' }
  );
  activeSource = savedSource;

  // Turn 1 loads exact session via isolated snapshot and records NativeSessionLink
  const r1Id = command('sendThread', 'agy-turn-1', { threadId: first.threadId, text: 'First AGY turn' }).runId;
  await service.active.get(r1Id)?.promise;
  const r1 = service.read('personal', 'Run', r1Id);
  assert.equal(r1.status, 'done');
  assert.equal(r1.nativeSessionId, agySessionId);
  const link = service.read('personal', 'NativeSessionLink', r1.nativeSessionLinkId);
  assert.equal(link.sourceNativeThreadId, agySessionId);
  assert.equal(link.continuationMode, 'native-resume');
  assert.equal(link.evidence.kind, 'antigravity-acp-session-load');
  assert.equal(acpEvents[0][0], 'load');
  assert.equal(acpEvents[0][1], agySessionId);
  assert.equal(acpEvents[0][2], 'antigravity');
  assert.equal(fs.readdirSync(path.join(libDir, 'snapshots')).length, 1);

  // Turn 2 after restart reuses the same snapshot and submits ONLY the new turn
  await service.close();
  await open();
  const r2Id = command('sendThread', 'agy-turn-2', { threadId: first.threadId, text: 'Second AGY turn' }).runId;
  await service.active.get(r2Id)?.promise;
  const r2 = service.read('personal', 'Run', r2Id);
  assert.equal(r2.status, 'done');
  assert.equal(r2.nativeSessionId, agySessionId);
  const turn2Submitted = JSON.stringify(calls[1].messages);
  assert.match(turn2Submitted, /Second AGY turn/);
  assert.doesNotMatch(turn2Submitted, /First AGY turn|AGY verified reply/);
  assert.equal(fs.readdirSync(path.join(libDir, 'snapshots')).length, 1);

  // Negative: failed session/load triggers recordPromptNotSent, zero dispatch, zero newSession
  await agyRuntime.reset(calls[0].sessionKey + ':agy:' + agySessionId);
  failLoad = true;
  const r3Id = command('sendThread', 'agy-turn-fail', { threadId: first.threadId, text: 'Must not send' }).runId;
  await service.active.get(r3Id)?.promise;
  const r3 = service.read('personal', 'Run', r3Id);
  assert.equal(r3.status, 'failed');
  assert.equal(r3.error?.code, 'AGY_RESUME_UNAVAILABLE');
  assert.equal(classifyDispatchEvidence(r3.dispatchEvidence).state, 'not-sent');
  assert.equal(acpEvents.some(ev => ev[0] === 'new'), false);
  assert.equal(acpEvents.some(ev => ev[0] === 'prompt' && String(ev[2]).includes('Must not send')), false);

  // Negative: transport/root locatorRevision drift fails pre-check with UW_NATIVE_SOURCE_CHANGED
  const originalDescribe = host.describeExecution;
  host.describeExecution = args => ({ ...originalDescribe(args), transport: 'cli' });
  await service.close();
  await open();
  assert.throws(
    () => command('sendThread', 'agy-turn-cli-drift', { threadId: first.threadId, text: 'Blocked' }),
    { code: 'UW_NATIVE_SOURCE_CHANGED' }
  );
  host.describeExecution = originalDescribe;
});
