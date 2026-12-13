'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createLocalDiscoveryDomain } = require('../src/main-domains/local-discovery');
const { createWorkspaceServiceDomain } = require('../src/main-domains/workspace-service');
const { createProfileVaultOpsDomain } = require('../src/main-domains/profile-vault-ops');
const { registerWorkspaceIpc } = require('../src/main-domains/ipc-workspace');
const { before, after } = require('node:test');
const previousEnvironment = { homes: process.env.OPENBOT_DISCOVERY_AGENT_HOMES_JSON, sources: process.env.OPENBOT_AGENT_HISTORY_SOURCES };
before(() => {
  process.env.OPENBOT_DISCOVERY_AGENT_HOMES_JSON = '[]';
  process.env.OPENBOT_AGENT_HISTORY_SOURCES = '[]';
});
after(() => {
  for (const [key, value] of [['OPENBOT_DISCOVERY_AGENT_HOMES_JSON', previousEnvironment.homes], ['OPENBOT_AGENT_HISTORY_SOURCES', previousEnvironment.sources]]) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});
const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
function extract(start, end) {
  const first=source.indexOf(start),last=source.indexOf(end,first);
  assert.ok(first>=0&&last>first, `Missing main function boundary: ${start}`);
  return source.slice(first,last);
}
function fixture({profiles=[], defaults={}, bots=[], byProvider={}, hiddenBotIds=[]}={}) {
  const observed={saves:[],runs:[],applications:[],selections:[],opens:0};
  const workspace={getBot:({botId})=>context.currentState.bots.find(bot=>bot.id===botId),selection(spaceId){observed.selections.push(spaceId);return {bots:context.currentState.bots};},botReference:(spaceId,id)=>({type:'BotInstanceRef',id:`${spaceId}:${id}`})};
  const context={path,crypto:require('node:crypto'),AbortSignal,process:{env:{OPENBOT_DISCOVERY_AGENT_HOMES_JSON:'[]'}},require:require('node:module').createRequire(path.join(__dirname,'../main.js')),
    fs:{lstatSync(){throw Object.assign(new Error('No implicit home read'),{code:'ENOENT'});}},
    app:{getPath:()=>'/owned/meta-discovery'},currentState:{bots:structuredClone(bots),hiddenBotIds},localDiscoveryHost:null,projectConversationService:null,
    config:{view:()=>({profiles}),effective:id=>({...defaults,...(byProvider[id]||{}),profileId:id||defaults.profileId||''})},
    botApiSettings:(bot,api)=>({model:bot.model||api.model,apiKey:bot.testApiKey===null?'':bot.testApiKey||api.apiKey,baseUrl:api.baseUrl}),
    assertExecutionOpen:()=>{observed.opens++;},getUnifiedWorkspaceService:async()=>workspace,getOrgWorkspaceService:async()=>({}),
    getVaultAgentConnections:()=>({managed:()=>false}),
    isNodeBot:id=>context.currentState.bots.find(bot=>bot.id===id)?.node===true,hasWorkspaceBinding:bot=>Boolean(bot.workspaceBinding),
    agentDriver:require('../src/agent-driver'),trackExecution:value=>value,
    createOrgWorkspaceExecutor:options=>{observed.executor=options;return {runText:async input=>{observed.runs.push(input);await input.beforeModel();return {text:'strict model reply'};}};},
    DiscoveryApplication:class{constructor(options){observed.application=options;}apply(input){observed.applications.push(input);return Promise.resolve({ok:true});}},
    LocalDiscoveryHost:class{constructor(options){Object.assign(this,options);}bindDiscoveredRoot(input){observed.bound=input;return {ok:true};}},
    ProjectConversationService:class{constructor(options){Object.assign(this,options);}},
    getVaultAgentConnections:()=>({managed:()=>false,snapshot:()=>({revision:0,homes:[],connections:[]})}),
    botById:id=>context.currentState.bots.find(bot=>bot.id===id),
    sendWorkbench:(channel,payload)=>{observed.events||=[];observed.events.push({channel,payload});},
    botCreation:{create:async input=>{observed.creation=input;return {ok:true,botId:'created'};}},
    store:{save:next=>{observed.saves.push(structuredClone(next));return {ok:true};}},replaceCurrentState:next=>{context.currentState=next;}
  };
  context.unifiedWorkspaceServicePromise = Promise.resolve(workspace);
  context.getProjectConversationService = createWorkspaceServiceDomain(context).getProjectConversationService;
  Object.assign(context, createLocalDiscoveryDomain(context));
  vm.createContext(context);
  return {context,observed,workspace};
}
const configured=()=>({profiles:[{id:'flash-provider',hasKey:true,model:'deepseek-flash'}],byProvider:{'flash-provider':{apiKey:'PRIVATE_CONFIG_KEY',model:'deepseek-flash',baseUrl:'https://configured.example/api'}}});

test('provider selects an explicitly configured Flash connection and skips missing-key or other-model profiles',()=>{
  const f=fixture({profiles:[{id:'no-key',hasKey:false,model:'deepseek-flash'},{id:'other',hasKey:true,model:'other-model'},{id:'flash',hasKey:true,model:'deepseek-flash'}]});assert.equal(f.context.discoveryProvider(),'flash');
});
test('provider can reuse real existing Flash bot configuration or the configured default; no unrelated fallback',()=>{
  const bot=fixture({bots:[{id:'cli',agent:{id:'codex'},providerId:'cli',model:'deepseek-flash'},{id:'api',providerId:'actual',model:'deepseek-flash'}],byProvider:{cli:{apiKey:'CLI_KEY'},actual:{apiKey:'ACTUAL_KEY'}}});assert.equal(bot.context.discoveryProvider(),'actual');
  const defaults=fixture({defaults:{apiKey:'DEFAULT_KEY',model:'deepseek-flash',profileId:'default-flash'}});assert.equal(defaults.context.discoveryProvider(),'default-flash');
  const pinned=fixture({defaults:{apiKey:'DEFAULT_KEY',model:'other'},bots:[{id:'pinned',model:'deepseek-flash'}]});assert.equal(pinned.context.discoveryProvider(),'');
  for(const input of [{defaults:{apiKey:'KEY',model:'other-model'}},{defaults:{model:'deepseek-flash'}},{bots:[{id:'cli',agent:{id:'codex'},model:'deepseek-flash'}],defaults:{apiKey:'KEY',model:'other'}}])assert.throws(()=>fixture(input).context.discoveryProvider(),error=>error.code==='DISCOVERY_MODEL_REQUIRED');
});
test('discovery wiring constructs only a local text-only DSH Flash actor with the actual provider configuration',async()=>{
  const f=fixture(configured());const host=await f.context.getLocalDiscoveryHost();assert.equal(await f.context.getLocalDiscoveryHost(),host);
  const executor=f.observed.executor;assert.equal(executor.rootDir,'/owned/meta-discovery/local-discovery/analysis-runtime');assert.equal(executor.getBot('unexpected'),null);
  const actor=executor.getBot('meta_profile_generator');assert.equal(actor.providerId,'flash-provider');assert.equal(actor.model,'deepseek-flash');assert.equal(actor.harness,'dsh');assert.equal(actor.executionLocation,'local');assert.equal(actor.toolsEnabled,false);
  assert.equal(executor.getEffectiveConfig(actor.providerId).apiKey,'PRIVATE_CONFIG_KEY');assert.equal(executor.apiSettings(actor,executor.getEffectiveConfig(actor.providerId)).model,'deepseek-flash');
  const controller=new AbortController();const messages=[{role:'user',content:'safe metadata'}];const result=await host.analyze({messages,signal:controller.signal,scope:{spaceId:'personal',scopeRevision:1}});assert.equal(result,'strict model reply');assert.equal(f.observed.runs.length,1);
  const run=f.observed.runs[0];assert.equal(run.bot.id,actor.id);assert.equal(run.scope.botId,actor.id);assert.equal(run.scope.orgSpaceId,null);assert.equal(run.scope.mode,'private');assert.match(run.scope.conversationId,/^meta-profile-/);assert.equal(run.messages,messages);controller.abort();assert.equal(run.signal.aborted,true);
  assert.deepEqual(Array.from(host.agentHomes),[]);assert.ok(f.observed.selections.includes('personal'));
});

test('managed Vault history discovery reads only the connected Codex source when explicitly requested', async () => {
  const f = fixture();
  const scope = { spaceId: 'personal', scopeRevision: 1 };
  const connected = { id: 'grant', sourceId: 'connected', path: '/owned/codex', available: true };
  const home = { path: connected.path, identity: '1:2' };
  let revision = 1;
  let revokeOnProjects = false;
  const requests = [];
  f.context.getVaultAgentConnections = () => ({
    managed: () => true,
    snapshot: () => ({ revision, homes: [home], connections: [connected] }),
    currentGrant: (sourceId, homePath, identity) => {
      assert.deepEqual([sourceId, homePath, identity], [connected.sourceId, home.path, home.identity]);
      return connected;
    },
  });
  f.workspace.agentHistoryService = spaceId => {
    assert.equal(spaceId, 'personal');
    return { projectDirectories: async request => {
      requests.push(request);
      assert.equal(request.scopeRevision, scope.scopeRevision);
      assert.deepEqual(Array.from(request.sourceIds), [connected.sourceId]);
      if (revokeOnProjects) revision++;
      return { directories: [
        { sourceId: connected.sourceId, canonicalPath: '/owned/project' },
        { sourceId: connected.sourceId, canonicalPath: '/owned/project/worktree' },
        { sourceId: connected.sourceId, canonicalPath: '/owned/cli' },
        { sourceId: 'unconnected', canonicalPath: '/private/other' },
      ] };
    } };
  };
  const host = await f.context.getLocalDiscoveryHost();
  assert.equal((await host.agentHistoryReader({ scope })).length, 0);
  assert.equal(requests.length, 0);
  const discovered = await host.agentHistoryReader({ scope, explicitHistory: true });
  assert.deepEqual(Array.from(discovered.directories, row => row.canonicalPath), ['/owned/project', '/owned/project/worktree', '/owned/cli']);
  assert.equal(discovered.truncated, false);
  assert.equal(requests.length, 1);
  revokeOnProjects = true;
  requests.length = 0;
  assert.equal((await host.agentHistoryReader({ scope, explicitHistory: true })).directories.length, 0);
  assert.equal(requests.length, 1);
});
test('model absence fails before DSH dispatch rather than selecting another provider or model',async()=>{
  const f=fixture({defaults:{apiKey:'OTHER_KEY',model:'other-model'}});const host=await f.context.getLocalDiscoveryHost();await assert.rejects(host.analyze({messages:[],signal:new AbortController().signal,scope:{spaceId:'personal',scopeRevision:1}}),error=>error.code==='DISCOVERY_MODEL_REQUIRED');assert.equal(f.observed.runs.length,0);
});
test('initializer binds only its own new bot and preserves every existing bot field',async()=>{
  const existing={id:'old',name:'Owner bot',providerId:'owner-provider',model:'owner-model',privateConfig:{key:'PRIVATE_OLD_KEY'}};
  const fresh={id:'created',name:'New',providerId:'',model:'deepseek-flash',creationRequest:{id:'request_1'},toolsEnabled:false};
  const f=fixture({...configured(),bots:[existing,fresh]});await f.context.getLocalDiscoveryHost();await f.context.localDiscoveryHost.apply({});const callback=f.observed.application.createBot;
  const input={requestId:'request_1',name:'New',executorId:'dsh',model:'deepseek-flash'};await callback(input);assert.equal(f.context.botById('created').providerId,'flash-provider');assert.deepEqual(f.context.botById('old'),existing);assert.equal(f.context.botById('created').toolsEnabled,false);assert.equal(f.observed.saves.length,1);assert.equal(f.observed.creation,input);
  await callback(input);assert.equal(f.observed.saves.length,1,'already-bound retry must not rewrite the bot');
});
test('initializer rejects unrelated bot identity and owner-modified provider without overwriting either',async()=>{
  for(const created of [{id:'created',providerId:'',creationRequest:{id:'unrelated'}},{id:'created',providerId:'owner-changed-provider',creationRequest:{id:'request_1'}}]) {
    const f=fixture({...configured(),bots:[created]});const host=await f.context.getLocalDiscoveryHost();await host.apply({});await assert.rejects(f.observed.application.createBot({requestId:'request_1'}),error=>created.providerId?error.code==='DISCOVERY_BOT_CHANGED':/身份冲突/.test(error.message));assert.equal(f.observed.saves.length,0);assert.deepEqual(f.context.botById('created'),created);
  }
});
test('personal import creates a saved roster BOT without model credentials and reuses the project identity', async () => {
  const old = { id: 'old', name: 'Same name BOT', messages: [{ text: 'keep' }] };
  const f = fixture({ bots: [old] });
  const host = await f.context.getLocalDiscoveryHost();
  let currentChecks = 0, creations = 0;
  f.context.botCreation.create = async (input, guard) => {
    creations++;
    guard();
    assert.match(input.requestId, /^project_bot_[a-f0-9]{64}$/);
    assert.equal(input.executorId, 'auto');
    f.context.currentState.bots.push({ id: 'new', name: input.name, creationRequest: { id: input.requestId } });
    return { ok: true, botId: 'new' };
  };
  const values = { projectId: 'project-id', name: 'Same name', guard: () => { currentChecks++; } };
  assert.equal((await host.createProjectBot(values)).botId, 'new');
  const retry = await host.createProjectBot({ ...values, name: 'Renamed project' });
  assert.equal(retry.botId, 'new');
  assert.equal(retry.reused, true);
  assert.equal(creations, 1);
  assert.ok(currentChecks >= 4);
  assert.deepEqual(f.context.botById('old'), old);
  assert.equal(f.observed.events[0].channel, 'state:changed');
  assert.ok(f.observed.events[0].payload.bots.some(bot => bot.id === 'new'));
});
test('recommended project profile is persisted and reused only with an honest settings receipt', async () => {
  const f = fixture();
  const { BotCreationService } = require('../src/bot-creation-service');
  const creation = new BotCreationService({
    getState: () => f.context.currentState,
    commitState: next => { f.context.currentState = next; return { ok: true }; },
    executorCatalog: { preflight: async ({ executorId, model }) => ({ id: executorId, model, agent: null, harness: 'dsh', transport: null }) },
  });
  f.context.botCreation.create = (input, guard) => creation.create(structuredClone(input), guard);
  const host = await f.context.getLocalDiscoveryHost();
  const profile = { name: 'Example BOT', executorId: 'auto', persona: 'Use the selected project worktree.', role: 'software' };
  const input = { projectId: 'recommended', name: 'Example', guard: () => {}, recommendedProfile: profile };
  const created = await host.createProjectBot(input);
  const saved = f.context.botById(created.botId);
  assert.equal(created.reused, false);
  assert.equal(created.botProfileApplied, true);
  assert.equal(saved.name, profile.name);
  assert.equal(saved.persona, profile.persona);
  assert.equal(saved.model, 'auto');
  assert.equal(saved.toolsEnabled, false);
  assert.equal(saved.supervisionEnabled, false);
  const retry = await host.createProjectBot(input);
  assert.equal(retry.botId, created.botId);
  assert.equal(retry.botProfileApplied, true);
  assert.equal(retry.reused, true);
  saved.persona = 'Owner updated the settings.';
  assert.equal((await host.createProjectBot(input)).botProfileApplied, false);
  assert.equal(f.context.botById(created.botId).persona, saved.persona);

  const legacyInput = { projectId: 'legacy', name: 'Example', guard: input.guard };
  const legacy = await host.createProjectBot(legacyInput);
  const original = structuredClone(f.context.botById(legacy.botId));
  const retained = await host.createProjectBot({ ...legacyInput, recommendedProfile: profile });
  assert.equal(retained.botId, legacy.botId);
  assert.equal(retained.reused, true);
  assert.equal(retained.botProfileApplied, false);
  assert.deepEqual(f.context.botById(legacy.botId), original);
  assert.equal(f.context.currentState.bots.length, 2);
});
test('starter-role identity survives project changes without overwriting the BOT profile', async () => {
  const f = fixture();
  f.context.getOrgWorkspaceService = async () => { throw new Error('Organization must stay unopened'); };
  const host = await f.context.getLocalDiscoveryHost();
  const creation = new (require('../src/bot-creation-service').BotCreationService)({
    getState: () => f.context.currentState,
    commitState: next => { f.context.currentState = next; return { ok: true }; },
  });
  f.context.botCreation.create = (input, guard) => creation.create(structuredClone(input), guard);
  const { getStarterProfile } = require('../src/discovery-starter-profiles');
  const first = { projectId: 'p1', name: 'One', guard() {}, starterProfileId: 'engineering',
    recommendedProfile: getStarterProfile('engineering') };
  const result = await host.createProjectBot(first);
  assert.equal(f.context.currentState.primaryBotId, result.botId);
  assert.match(f.context.botById(result.botId).creationRequest.id, /^starter_bot_[a-f0-9]{64}$/);
  assert.equal((await host.createProjectBot({ ...first, projectId: 'p2', name: 'Two' })).botId, result.botId);
  assert.equal(f.context.currentState.bots.length, 1);
});

test('profile import idle check is false while local discovery has a live job',()=>{
  const context={cliBridgeHost:()=>({isBusy:()=>false}),executionClosing:false,desktopPluginHost:null,multiCodexHomeManager:null,marketFleetService:null,appRecording:null,capturePluginManager:null,gameRoomRecordingHost:null,browserRecordingHost:null,optionalRuntimePackManager:null,gameSpaceService:null,gameMarket:null,localDiscoveryHost:{job:Promise.resolve()},projectWatchDesktop:null,projectCollaborationHost:null,magpieManager:null,superterminalManager:null,supervisor:null,botServiceManager:null,feishuManager:null,weixinClawbotManager:null,streams:new Map(),toolRuns:new Map(),screenClaims:new Map(),healthChecks:new Map(),executions:new Set(),desktopSteering:null,hub:{chains:new Map(),turns:new Map(),pendingBindings:new Map()},cloudOnboarding:null,board:{list:()=>[]}};
  context.profileIdle = createProfileVaultOpsDomain(context).profileIdle;
  assert.equal(context.profileIdle(),false);context.localDiscoveryHost.job=null;assert.equal(context.profileIdle(),true);context.projectWatchDesktop={isBusy:()=>true};assert.equal(context.profileIdle(),false);context.projectWatchDesktop={isBusy:()=>false};assert.equal(context.profileIdle(),true);
});
test('project chat includes sidebar-hidden DSH Flash bots and rejects unsupported execution alternatives',async()=>{
  const rejected=[{id:'cli',agent:{id:'codex'},model:'deepseek-flash'},{id:'bound',workspaceBinding:{cwd:'/private'},model:'deepseek-flash'},{id:'node',node:true,executionLocation:'node',model:'deepseek-flash'},{id:'remote',executionLocation:'remote',model:'deepseek-flash'},{id:'other-model',model:'other-model'},{id:'other-harness',model:'deepseek-flash',harness:'pi'},{id:'missing-key',model:'deepseek-flash',testApiKey:null}];
  const eligible={id:'hidden',model:'deepseek-flash',harness:'dsh',executionLocation:'local'};
  const f=fixture({...configured(),defaults:{apiKey:'DEFAULT_KEY'},bots:[...rejected,eligible],hiddenBotIds:['hidden']});const service=await f.context.getProjectConversationService();const ref=service.getConversationBot({spaceId:'business',scopeRevision:2});assert.equal(ref.id,'business:hidden');assert.equal(ref.type,'BotInstanceRef');assert.equal(await f.context.getProjectConversationService(),service);
  f.context.currentState.bots=rejected;assert.throws(()=>service.getConversationBot({spaceId:'business',scopeRevision:2}),error=>error.code==='PC_MODEL_REQUIRED');
});
test('renderer snapshots cannot add, remove or replace a host-owned project BOT creation identity', () => {
  const receipt = { id: 'project_bot_' + 'a'.repeat(64), digest: 'b'.repeat(64) };
  const f = fixture({ bots: [{ id: 'old', name: 'Old' }, { id: 'created', name: 'Created', creationRequest: receipt }] });
  const same = value => value;
  Object.assign(f.context, { validBotId: () => true, protectExecutorState: same, mergeTaskResults: same, protectWorkspaceBindings: same,
    protectRendererBotSettings: value => ({ state: value }), protectRendererPreferences: value => ({ state: value }),
    memorySummaryReceipts: { reconcile: state => ({ state, receiptIds: [] }), committed() {} },
    normalizePrimary() {}, normalizeHiddenBotIds: () => [], isDeepStrictEqual: require('node:util').isDeepStrictEqual,
    syncChannels() {}, screenManager: { sessions: new Map() } });
  vm.runInContext(extract('function saveRendererState(', 'function changeScreenControl('), f.context);
  const request = structuredClone(f.context.currentState);
  request.bots[0].creationRequest = receipt;
  delete request.bots[1].creationRequest;
  assert.equal(f.context.saveRendererState(request).ok, true);
  assert.equal(f.context.botById('old').creationRequest, undefined);
  assert.deepEqual(f.context.botById('created').creationRequest, receipt);
  const forged = structuredClone(f.context.currentState);
  forged.bots[1].creationRequest = { ...receipt, id: 'another-request' };
  assert.equal(f.context.saveRendererState(forged).ok, true);
  assert.deepEqual(f.context.botById('created').creationRequest, receipt);
});

function ipcFixture(host, dialog, dependencies = {}) {
  const handlers = new Map();
  const ctx = { assertExecutionOpen() {}, getLocalDiscoveryHost: async () => host, dialog, win: {},
    uiText: zh => zh, discoveryProvider: () => 'configured-flash', ...dependencies };
  registerWorkspaceIpc({ ctx, handle: (channel, callback) => handlers.set(channel, callback) });
  const handler = handlers.get('local-discovery:action');
  return (action,input)=>handler({},action,input);
}
test('discovery IPC accepts paths only from the native directory picker',async()=>{
  const received=[];let picks=0;const host={guard(){},chooseRoots:async(scope,paths)=>{received.push({scope,paths});return {ok:true};},state:()=>({ok:true})};
  const invoke=ipcFixture(host,{showOpenDialog:async()=>{picks++;return {canceled:false,filePaths:['/native/selected']};}});const scope={spaceId:'personal',scopeRevision:1};
  const reply=await invoke('chooseRoots',{scope,paths:['/renderer/injected'],roots:['/renderer/injected']});assert.equal(reply.ok,true);assert.deepEqual(received[0].paths,['/native/selected']);assert.equal(picks,1);
  const invalid=await invoke('chooseRoots',{scope:{spaceId:'personal',scopeRevision:-1},paths:['/renderer/injected']});assert.equal(invalid.code,'UW_INVALID_SCOPE');assert.equal(picks,1);
});
test('checked discovery import uses the current workspace and host scan without starting a model', async () => {
  const current = {};
  const scope = { spaceId: 'personal', scopeRevision: 3 };
  const selection = { scanId: 'scan_owned', operationId: 'confirmed', projects: [] };
  const host = {
    guard: value => assert.deepEqual(value, scope),
    previewProjects(value, workspace) {
      assert.equal(value, scope);
      assert.equal(workspace, current);
      return { ok: true, scanId: 'scan_owned' };
    },
    importProjects(value, workspace, requested, assertOpen) {
      assert.equal(value, scope);
      assert.equal(workspace, current);
      assert.equal(requested, selection);
      assertOpen();
      return { ok: true, operationId: requested.operationId };
    },
  };
  const invoke = ipcFixture(host, {}, {
    getUnifiedWorkspaceService: async () => current,
    discoveryProvider: () => assert.fail('direct import must not resolve a model'),
  });
  assert.equal((await invoke('previewProjects', { scope, roots: ['/injected'] })).scanId, 'scan_owned');
  assert.equal((await invoke('importProjects', { scope, selection, roots: ['/injected'] })).operationId, 'confirmed');
});
test('native export replaces final symlink atomically with a private file and leaves its prior target intact',async t=>{
  const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'openbot-main-export-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));const target=path.join(dir,'prior.json'),selected=path.join(dir,'chosen.json');fs.writeFileSync(target,'untouched owner document',{mode:0o644});fs.symlinkSync(target,selected);
  const host={guard(){},export:()=>({ok:true,json:JSON.stringify({schemaVersion:'openbot.meta-profile-export/1',inventory:{id:'scan_owned'}})})};
  const invoke=ipcFixture(host,{showSaveDialog:async()=>({canceled:false,filePath:selected})});const reply=await invoke('export',{scope:{spaceId:'personal',scopeRevision:1},filePath:'/renderer/injected'});assert.equal(reply.ok,true);assert.equal(reply.path,selected);assert.equal(fs.lstatSync(selected).isSymbolicLink(),false);assert.equal(fs.statSync(selected).mode&0o777,0o600);assert.equal(fs.readFileSync(target,'utf8'),'untouched owner document');assert.equal(JSON.parse(fs.readFileSync(selected,'utf8')).inventory.id,'scan_owned');
});
test('Meta Profile import ignores renderer paths and requires the native root review before the host receives metadata',async t=>{
  const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'openbot-main-import-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'profile.json');fs.writeFileSync(file,JSON.stringify({schemaVersion:'openbot.meta-profile-export/1',roots:[dir],inventory:{projects:[]},proposal:{schemaVersion:'openbot.discovery-recommendations/1',workspaces:[],bots:[],skills:[],continuity:[]}}));
  const received=[];let response=1,reviews=0;
  const host={guard(){},state:()=>({ok:true,status:'idle'}),importProfile:async(scope,value)=>{received.push({scope,value});return {ok:true,status:'scanning'};}};
  const invoke=ipcFixture(host,{showOpenDialog:async()=>({canceled:false,filePaths:[file]}),showMessageBox:async(_win,input)=>{reviews++;assert.equal(input.detail,dir);return {response};}});
  const scope={spaceId:'personal',scopeRevision:1};const cancelled=await invoke('import',{scope,path:'/injected'});assert.equal(cancelled.canceled,true,JSON.stringify(cancelled));assert.equal(received.length,0);
  response=0;assert.equal((await invoke('import',{scope,path:'/injected'})).status,'scanning');assert.equal(reviews,2);assert.deepEqual(received[0].value.roots,[dir]);assert.equal(received[0].value.profileId,undefined);
  host.importProfile=async()=>{throw Object.assign(Error('changed scope'),{code:'DISCOVERY_SCOPE'});};assert.equal((await invoke('import',{scope})).code,'DISCOVERY_SCOPE');
});
test('project chat eligibility follows actual workspace instance model when class and instance differ',async t=>{
  const {openOrgWorkspaceService}=require('../src/org-workspace-service');const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'openbot-chat-instance-review-'));let org;t.after(async()=>{await org?.close();fs.rmSync(dir,{recursive:true,force:true});});
  const bots=[{id:'instancebot',name:'Class Flash',model:'deepseek-flash',providerId:'flash-provider',harness:'dsh',agent:null,executionLocation:'local'}];org=await openOrgWorkspaceService({home:dir,getBots:()=>bots,getPrimaryBotId:()=>bots[0].id,runText:async()=>({text:'unused'})});const space=org.createSpace({name:'Instance scope',leaderBotId:'instancebot',memberBotIds:['instancebot']}).spaces.at(-1);const original=org.instance({spaceId:space.id,botId:'instancebot'});org.saveInstance({spaceId:space.id,botId:'instancebot',expectedRevision:original.revision,patch:{model:'other-model'}});
  assert.equal(bots[0].model,'deepseek-flash');assert.equal(org.unifiedContext({spaceId:space.id,botId:'instancebot'}).model,'other-model');const f=fixture({...configured(),bots});f.context.getOrgWorkspaceService=async()=>org;f.workspace.getBot=({spaceId,botId})=>spaceId==='personal'?bots.find(bot=>bot.id===botId):org.unifiedContext({spaceId,botId});const service=await f.context.getProjectConversationService();assert.throws(()=>service.getConversationBot({spaceId:space.id,scopeRevision:1}),error=>error.code==='PC_MODEL_REQUIRED');
});
