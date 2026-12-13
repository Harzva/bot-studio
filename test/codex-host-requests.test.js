'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CodexAppServerClient } = require('../src/codex-app-server');
const { CodexThreadSessionPool } = require('../src/codex-session-pool');
const { runCodexWorkspaceTurn } = require('../src/codex-workspace-executor');

function connection(options = {}) {
  const replies = [], statuses = [];
  const c = new CodexAppServerClient({ cwd: __dirname,
    onPermission: () => assert.fail('unsupported interaction reached binary approval UI'),
    ...(options.onUserInput ? { onUserInput: options.onUserInput } : {}),
    onStatus: text => statuses.push(text) });
  c.thread = { threadId: 'owned-thread' };
  c.active = { turnId: 'owned-turn', signal: new AbortController().signal };
  c.write = reply => replies.push(reply);
  const params = { threadId: 'owned-thread', turnId: 'owned-turn', itemId: 'owned-item' };
  return { c, params, replies, statuses };
}

test('additional permission profile receives an empty turn grant, never the offered privileges', async () => {
  const { c, params, replies, statuses } = connection();
  await c.reverseRequest({ id: 'permission-nonce', method: 'item/permissions/requestApproval', params: {
    ...params, cwd: __dirname, startedAtMs: 1,
    permissions: { network: { enabled: true }, fileSystem: { write: ['/SYNTHETIC-PRIVATE'] } }
  } });
  // PermissionsRequestApprovalResponse from the selected installed app-server:
  // required permissions; scope enum turn/session. Empty permissions grants none.
  assert.deepEqual(replies, [{ id: 'permission-nonce', result: { permissions: {}, scope: 'turn' } }]);
  assert.equal(statuses.length, 1);
  assert.doesNotMatch(JSON.stringify(statuses), /SYNTHETIC-PRIVATE/);
});

test('all MCP elicitation modes decline without treating a forged consent marker as authority', async () => {
  for (const mode of ['form', 'openai/form', 'openaiForm', 'url']) {
    const { c, params, replies, statuses } = connection();
    await c.reverseRequest({ id: 'mcp-' + mode, method: 'mcpServer/elicitation/request', params: {
      ...params, serverName: 'untrusted-server', mode, message: 'SYNTHETIC-PRIVATE',
      requestedSchema: {}, url: 'https://example.invalid/private', elicitationId: 'upstream-nonce',
      _meta: { codex_approval_kind: 'mcp_tool_call', persist: ['always'] }
    } });
    // McpServerElicitationRequestResponse has action accept/decline/cancel;
    // rejected requests carry no user content and no persistent grant metadata.
    assert.deepEqual(replies, [{ id: 'mcp-' + mode, result: { action: 'decline' } }]);
    assert.equal(statuses.length, 1);
    assert.doesNotMatch(JSON.stringify(statuses), /SYNTHETIC-PRIVATE|example.invalid/);
  }
});

test('uncorrelated, stale and aborted MCP elicitations cancel without opening any UI', async () => {
  for (const change of [x => { x.params.turnId = null; }, x => { x.params.threadId = 'other-thread'; },
    x => { x.c.active.aborting = true; }, x => { x.c.active.signal = AbortSignal.abort(); }]) {
    const x = connection(); change(x);
    await x.c.reverseRequest({ id: 81, method: 'mcpServer/elicitation/request', params: { ...x.params, serverName: 'server', mode: 'form' } });
    assert.deepEqual(x.replies, [{ id: 81, result: { action: 'cancel' } }]);
    assert.deepEqual(x.statuses, []);
  }
});

test('user-input questions report unsupported instead of inventing empty answers; dynamic tools remain unsupported', async () => {
  const { c, params, replies, statuses } = connection();
  await c.reverseRequest({ id: 'question-nonce', method: 'item/tool/requestUserInput', params: { ...params,
    isBlocking: true, questions: [{ id: 'private-question', header: 'Question', question: 'SYNTHETIC-PRIVATE', options: [] }] } });
  assert.equal(replies[0].id, 'question-nonce');
  assert.equal(replies[0].error.code, -32601);
  assert.match(replies[0].error.message, /cannot collect/);
  assert.equal(Object.hasOwn(replies[0], 'result'), false);
  await c.reverseRequest({ id: 'dynamic-nonce', method: 'item/tool/call', params });
  assert.deepEqual(replies[1], { id: 'dynamic-nonce', error: { code: -32601, message: 'Unsupported host request' } });
  assert.equal(statuses.length, 1);
  assert.doesNotMatch(JSON.stringify({ replies, statuses }), /SYNTHETIC-PRIVATE/);
});

test('closed connection emits no negative response or late status', async () => {
  const { c, params, replies, statuses } = connection();
  c.closed = true;
  await c.reverseRequest({ id: 'late', method: 'item/permissions/requestApproval', params });
  assert.deepEqual(replies, []); assert.deepEqual(statuses, []);
});

test('user-input questions forward to onUserInput when configured and write validated answers', async () => {
  const seen = [];
  const { c, params, replies, statuses } = connection({
    onUserInput: async (reqParams, op) => {
      seen.push({ reqParams, hasSignal: Boolean(op?.signal) });
      return { answers: { env: { answers: ['staging'] }, note: { answers: ['ok'] } } };
    },
  });
  await c.reverseRequest({
    id: 'ui-ok',
    method: 'item/tool/requestUserInput',
    params: { ...params, questions: [{ id: 'env', question: 'Select target' }] },
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].hasSignal, true);
  assert.equal(seen[0].reqParams.method, 'item/tool/requestUserInput');
  assert.deepEqual(replies, [{
    id: 'ui-ok',
    result: { answers: { env: { answers: ['staging'] }, note: { answers: ['ok'] } } },
  }]);
  assert.deepEqual(statuses, []);
});

test('onUserInput cancellation, throw, or malformed response fails closed with -32601 (never empty answers)', async () => {
  const invalidResponses = [
    () => null,
    () => { throw new Error('denied'); },
    () => ({}),
    () => ({ answers: {} }),
    () => ({ answers: { q1: 'not-object' } }),
    () => ({ answers: { q1: { answers: [123] } } }),
    () => ({ answers: JSON.parse('{"__proto__":{"answers":["evil"]}}') }),
  ];
  for (let i = 0; i < invalidResponses.length; i++) {
    const { c, params, replies } = connection({ onUserInput: invalidResponses[i] });
    await c.reverseRequest({
      id: `ui-fail-${i}`,
      method: 'item/tool/requestUserInput',
      params: { ...params, questions: [{ id: 'q1', question: 'Pick one' }] },
    });
    assert.equal(replies.length, 1);
    assert.equal(replies[0].id, `ui-fail-${i}`);
    assert.equal(Object.hasOwn(replies[0], 'result'), false);
    assert.equal(replies[0].error.code, -32601);
    assert.match(replies[0].error.message, /did not collect/);
  }
});

test('stale, aborted, or questionless user-input requests fail closed without calling onUserInput', async () => {
  let called = 0;
  const onUserInput = async () => { called++; return { answers: { q1: { answers: ['x'] } } }; };
  for (const mutate of [
    x => { x.params.turnId = null; },
    x => { x.params.threadId = 'other-thread'; },
    x => { x.c.active.aborting = true; },
    x => { x.c.active.signal = AbortSignal.abort(); },
    x => { x.params.questions = []; },
  ]) {
    const x = connection({ onUserInput });
    x.params.questions = [{ id: 'q1', question: 'Q' }];
    mutate(x);
    await x.c.reverseRequest({ id: 91, method: 'item/tool/requestUserInput', params: x.params });
    assert.equal(x.replies[0].error.code, -32601);
    assert.equal(Object.hasOwn(x.replies[0], 'result'), false);
  }
  assert.equal(called, 0);
});

test('warm Codex pool rebinds and clears onUserInput before releasing lease', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-user-input-pool-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home'), cwd = path.join(root, 'work'), bin = path.join(root, 'codex');
  const modeFile = path.join(root, 'fake-mode.txt');
  fs.mkdirSync(home); fs.mkdirSync(cwd);
  fs.writeFileSync(modeFile, 'normal', 'utf8');
  const fake = path.join(__dirname, 'fixtures/codex-app-server.cjs');
  fs.writeFileSync(bin, `#!${process.execPath}\nrequire(${JSON.stringify(fake)});\n`, { mode: 0o700 });
  const stat = fs.statSync(home);
  const pool = new CodexThreadSessionPool({ closeTimeoutMs: 50 });
  t.after(() => pool.closeAll('test-end'));
  const handler1 = async () => ({ answers: { a: { answers: ['1'] } } });
  const handler2 = async () => ({ answers: { a: { answers: ['2'] } } });
  const warmIdentity = { spaceId: 'personal', threadId: 't1', botRefId: 'bot-1', sessionIdentitySha256: 'a'.repeat(64) };
  const baseEnv = { PATH: '/usr/bin:/bin', FAKE_MODE_FILE: modeFile };
  const codexHome = { id: 'bbbbbbbbbbbb', path: home, identity: `${stat.dev}:${stat.ino}`, credentialStore: 'file' };

  const result1 = await runCodexWorkspaceTurn({
    bin, cwd, prompt: 'warm test 1', codexHome, env: baseEnv, beforeExecute: () => {},
    sessionPool: pool, visible: true, warmIdentity, onUserInput: handler1,
  });
  assert.equal(result1.text, 'hello');
  const pooled = [...pool.sessions.values()];
  assert.equal(pooled.length, 1);
  assert.equal(pooled[0].client.onUserInput, null, 'pooled client must clear onUserInput on success before release');

  fs.writeFileSync(modeFile, 'failed', 'utf8');
  await assert.rejects(runCodexWorkspaceTurn({
    bin, cwd, prompt: 'warm test fail', codexHome, env: baseEnv, beforeExecute: () => {},
    sessionPool: pool, visible: true, warmIdentity,
    previousLink: { nativeSessionId: result1.sessionId, nativeEnvironmentIdentity: result1.environmentIdentity },
    onUserInput: handler2,
  }), { code: 'CODEX_TURN_FAILED' });
  assert.equal(pool.counters.reusedAcquires, 1);
  assert.equal(pooled[0].client.onUserInput, null, 'pooled client must clear onUserInput on failure before release');

  fs.writeFileSync(modeFile, 'normal', 'utf8');
  const result3 = await runCodexWorkspaceTurn({
    bin, cwd, prompt: 'warm test no-handler', codexHome, env: baseEnv, beforeExecute: () => {},
    sessionPool: pool, visible: true, warmIdentity,
    previousLink: { nativeSessionId: result1.sessionId, nativeEnvironmentIdentity: result1.environmentIdentity },
  });
  assert.equal(result3.text, 'hello');
  assert.equal(pool.counters.reusedAcquires, 2);
  assert.equal(pooled[0].client.onUserInput, null);
});

// Native Codex asks for a confirmation before it calls MCP. A settings
// bridge, a live tool item and actual user consent are all independent.
async function nativeLookup(t,options={}) {
  const {createNativeSettingsTools,createCodexToolAuthorizationScope,createCodexClaudeConsent}=
    require('../src/native-settings-tools');
  const {c,params,replies,statuses}=connection();
  const botId=options.primary===false?'other':'brain';
  const prompts=[], controller=new AbortController();
  let guardLive=true,seq=0;
  const sessionScope=createCodexToolAuthorizationScope({id:botId,agent:{id:'codex'}},
    {transport:'appserver',primaryBotId:'brain'});
  const bridge=await createNativeSettingsTools({botId,runId:'direct-synthetic',signal:controller.signal,nodePath:process.execPath,
    sessionScope:options.unbranded?{...sessionScope}:sessionScope,
    guard:()=>{if(!guardLive)throw new Error('No longer current');},
    getDeps:()=>({
      ...(!options.noPeer?{claudePeerInvoke:()=>assert.fail('Consent never executes the tool')}:{}),
      ...(!options.noUi?{approveTool:async req=>{
        prompts.push(req);
        return options.approve?options.approve(req):{ok:true,approvalId:'approval-1'};
      }}:{})
    })});
  t.after(async()=>{controller.abort();await bridge.close();});
  const reset=()=>{
    const turn=new AbortController();
    c.active={...c.active,controller:turn,turnId:'owned-turn-'+(++seq),
      claudeConsent:createCodexClaudeConsent(bridge.sessionIdentity,bridge.mcpServers,turn.signal)};
    params.turnId=c.active.turnId;
  };
  reset();
  function item(args={action:'list'}, tool='claude_bot',extra={}) {
    return {id:'owned-'+(++seq),type:'mcpToolCall',server:'openbot_settings',environmentId:null,
      status:'inProgress',tool,arguments:args,...extra};
  }
  function event(row,method='item/started',override={}) {
    c.notification({method,params:{threadId:params.threadId,turnId:params.turnId,item:row,...override}});
    return row;
  }
  function request(row,other={},more={}) {
    const m={codex_approval_kind:'mcp_tool_call',persist:['session','always'],tool_name:row.tool,
      tool_params:row.arguments,tool_description:'UNTRUSTED_DESCRIPTION',...more};
    return c.reverseRequest({id:'request-'+(++seq),method:'mcpServer/elicitation/request',
      params:{threadId:params.threadId,turnId:params.turnId,serverName:'openbot_settings',environmentId:null,
        mode:'form',message:'UNTRUSTED_PROVIDER_MESSAGE',requestedSchema:{type:'object',properties:{}},_meta:m,...other}});
  }
  const status=()=>item({actionId:'claude.route-status',json:'{"botId":"ink"}'},'settings_manage');
  return {c,prompts,bridge,controller,reset,replies,statuses,item,event,request,status,
    closeScope:()=>{guardLive=false;},answer:()=>replies.at(-1).result};
}

test('only a bound personal Codex catalog is required before the first request, without changing approvals',async t=>{
  const x=await nativeLookup(t);
  const y=await nativeLookup(t,{primary:false});
  const from=(bridge,token=bridge.sessionIdentity)=>new CodexAppServerClient({cwd:__dirname,
    mcpServers:bridge.mcpServers,nativeSettingsSessionIdentity:token}).launchArgs;
  const setting='mcp_servers.openbot_settings.required=true';
  for (const value of [x,y]){
    const args=from(value.bridge);
    assert.equal(args.filter(arg=>arg===setting).length,1);
    assert(args.indexOf(setting)>args.findIndex(a=>a.startsWith('mcp_servers.openbot_settings=')));
    assert.equal(args.filter(a=>/optional_startup|startup_timeout|approval_mode/.test(a)).length,0);
    assert.equal(value.bridge.calls,0);
    assert.equal(value.prompts.length,0);
  }
  const plain=await nativeLookup(t,{unbranded:true});
  assert(!from(plain.bridge).includes(setting));
  assert(!from(x.bridge,null).includes(setting));
  assert(!from(x.bridge,{...x.bridge.sessionIdentity}).includes(setting));
  assert.throws(()=>from(y.bridge,x.bridge.sessionIdentity),e=>e.code==='SETTINGS_SESSION_AUTHORITY_REQUIRED');
  x.closeScope();
  assert.throws(()=>from(x.bridge),/No longer current/);
  y.controller.abort();
  assert.throws(()=>from(y.bridge),e=>e.code==='SETTINGS_SESSION_AUTHORITY_REQUIRED');
});

test('only verified catalog failures at thread attachment report an unsent task and hide raw provider data',async t=>{
  const x=await nativeLookup(t);
  const diagnostic='error creating thread: Failed to initialize session: required MCP servers failed to initialize: openbot_settings: private-provider-diagnostic';
  const scenarios=[
    ['thread/start',true,diagnostic,true],
    ['thread/resume',true,diagnostic,true],
    ['thread/fork',true,diagnostic,true],
    ['turn/start',true,diagnostic,false],
    ['thread/start',false,diagnostic,false],
    ['thread/start',true,diagnostic.replace('openbot_settings:', 'openbot_settings_test:'),false],
    ['thread/start',true,'other: openbot_settings: private-provider-diagnostic',false],
  ];
  for(const [method,bound,message,matches] of scenarios){
    const client=new CodexAppServerClient({cwd:__dirname,mcpServers:x.bridge.mcpServers,
      nativeSettingsSessionIdentity:bound?x.bridge.sessionIdentity:undefined});
    const calls=[];
    client.write=frame=>{
      calls.push(frame.method);
      client.consume(JSON.stringify({id:frame.id,error:{code:-32603,message}})+'\n');
    };
    await assert.rejects(client._request(method),error=>{
      assert.equal(error.code,matches?'CODEX_SETTINGS_UNAVAILABLE':'CODEX_RPC_REJECTED',method);
      assert.equal(error.rpcCode,-32603);
      if(matches){
        assert.equal(error.outcomeUnknown,false);
        assert.match(error.message,/Bot Studio.*设置.*未发送/);
      }
      assert(!JSON.stringify(error).includes('private-provider-diagnostic'));
      assert(!error.message.includes('private-provider-diagnostic'));
      return true;
    });
    assert.deepEqual(calls,[method]);
    assert.equal(client.pending.size,0);
    assert.equal(client.everDispatched,false);
  }
  assert.equal(x.bridge.calls,0);
  assert.equal(x.prompts.length,0);
});

test('a current native query requires a real turn-scoped decision without granting a write or persistent access',async t=>{
  const x=await nativeLookup(t);
  const info=x.event(x.status());
  await x.request(info);
  assert.deepEqual(x.answer(),{action:'accept',content:{}});
  assert.equal(x.prompts.length,1);
  const p=x.prompts[0];
  assert.equal(p.userConfirmationOnly,true);
  assert.deepEqual(p.claudeReview,{kind:'codex-access',scope:'connect',fromId:'brain'});
  assert.doesNotMatch(JSON.stringify(p),/UNTRUSTED|tool_params|mcp_tool_call|persist|selection|actionId/);
  await x.request(info);
  assert.deepEqual(x.answer(),{action:'decline'},'the original item cannot be replayed');
  x.event(info,'item/completed');
  const change=x.event(x.item({actionId:'claude.route-select',json:JSON.stringify({
    botId:'ink',modelId:'native',selection:'1'.repeat(64)})},'settings_manage'));
  await x.request(change);
  assert.deepEqual(x.answer(),{action:'accept',content:{}});
  assert.equal(x.prompts.length,1,'the previously explained scope includes submitting the separate change request');
  assert.equal(x.bridge.calls,0,'no configuration action has actually executed');
  await x.request(x.event(x.item()));
  assert.equal(x.prompts.length,2);
  assert.deepEqual(x.prompts[1].claudeReview,{kind:'codex-access',scope:'delegate',fromId:'brain'});
  x.reset();
  await x.request(x.event(x.item()));
  assert.equal(x.prompts.length,3,'a new turn requires a new decision');
  assert.equal(x.bridge.calls,0);
});

test('no authority from an MCP marker, spoofed text, uncorrelated native item, URL, form or unrelated action',async t=>{
  const x=await nativeLookup(t);
  const row=x.item();
  await x.request(row);
  x.event(row,'item/started',{threadId:'different-thread'});
  await x.request(row);
  x.event(row,'item/started',{turnId:'previous-turn'});
  await x.request(row);
  x.event(row);
  for(const overrides of [{serverName:'other'},{environmentId:'remote'},{mode:'openai/form'},
    {requestedSchema:{type:'object',properties:{field:{type:'string'}}}},{mode:'url'},{url:'https://example.invalid'},
    {requestedSchema:{type:'object',properties:{},required:['id']}}]) await x.request(row,overrides);
  await x.request(row,{},{codex_approval_kind:'other'});
  await x.request(row,{},{tool_params:{action:'ask',recipient:'peer_'+'a'.repeat(24),instruction:'unrelated'}});
  for(const key of ['bot.create','permissions.grant','settings.read','providers.upsert']) {
    const other=x.event(x.item({actionId:key,json:'{}'},'settings_manage'));
    await x.request(other);
  }
  await x.request(x.event(x.item({action:'list',extra:'untrusted'})));
  await x.request(x.event(x.item({actionId:'settings.describe',json:'{"domain":"plugins"}'},'settings_manage')));
  x.event(row,'item/completed');
  await x.request(row);
  assert(x.replies.every(r=>r.result.action==='decline'));
  assert.equal(x.prompts.length,0);
  assert.doesNotMatch(JSON.stringify([x.replies,x.statuses]),/UNTRUSTED|https|private/);
});

test('a copied scope, missing host permission UI or missing personal peer exposes no native consent path',async t=>{
  for(const opts of [{unbranded:true},{noUi:true},{noPeer:true}]) {
    const x=await nativeLookup(t,opts);
    assert.equal(x.c.active.claudeConsent,null);
    await x.request(x.event(x.item()));
    assert.deepEqual(x.answer(),{action:'decline'});
    assert.equal(x.prompts.length,0);
  }
  const x=await nativeLookup(t);
  const {createCodexClaudeConsent}=require('../src/native-settings-tools');
  assert.throws(()=>createCodexClaudeConsent(x.bridge.sessionIdentity,[],x.c.active.signal),
    {code:'SETTINGS_SESSION_AUTHORITY_REQUIRED'});
  const y=await nativeLookup(t);
  assert.throws(()=>createCodexClaudeConsent(x.bridge.sessionIdentity,y.bridge.mcpServers,x.c.active.signal),
    {code:'SETTINGS_SESSION_AUTHORITY_REQUIRED'});
});

test('ordinary Codex Bot can request discovery of peers, never connection management',async t=>{
  const x=await nativeLookup(t,{primary:false});
  await x.request(x.event(x.status()));
  assert.deepEqual(x.answer(),{action:'decline'});
  assert.equal(x.prompts.length,0);
  await x.request(x.event(x.item()));
  assert.deepEqual(x.answer(),{action:'accept',content:{}});
  const task=x.event(x.item({action:'ask',recipient:'peer_'+'1'.repeat(24),instruction:'PRIVATE_UNSENT'}));
  await x.request(task);
  assert.deepEqual(x.answer(),{action:'accept',content:{}});
  assert.equal(x.prompts.length,1);
  assert.equal(x.prompts[0].claudeReview.fromId,'other');
  assert.doesNotMatch(JSON.stringify(x.prompts),/PRIVATE_UNSENT/);
  assert.equal(x.bridge.calls,0);
});

test('a declined or unverifiable lookup does not re-prompt or turn into permission',async t=>{
  for(const approve of [()=>({ok:false,approvalId:'denied'}),()=>({ok:true}),()=>{throw Error('unavailable');}]) {
    const x=await nativeLookup(t,{approve});
    const first=x.event(x.item());
    await x.request(first);
    x.event(first,'item/completed');
    await x.request(x.event(x.item()));
    assert.deepEqual(x.replies.map(r=>r.result),[{action:'decline'},{action:'decline'}]);
    assert.equal(x.prompts.length,1);
    assert.equal(x.bridge.calls,0);
  }
});

test('aborted turn, finished item, replaced session and late answer never accept a Codex request',async t=>{
  for(const move of ['turn','item','guard','stop','bridge','closed']) {
    let open,release;
    const started=new Promise(r=>{open=r;});
    const x=await nativeLookup(t,{approve:async()=>{open();return new Promise(r=>{release=r;});}});
    const row=x.event(x.item());
    const pending=x.request(row);
    await started;
    if(move==='turn')x.reset();
    if(move==='item')x.event(row,'item/completed');
    if(move==='guard')x.closeScope();
    if(move==='stop')x.c.active.controller.abort();
    if(move==='bridge')x.controller.abort();
    if(move==='closed')x.c.closed=true;
    release({ok:true,approvalId:'too-late'});
    await pending;
    if(move==='closed')assert.deepEqual(x.replies,[]);
    else assert.deepEqual(x.answer(),{action:'cancel'},move);
    assert.equal(x.c.hostRequests.size,0);
    assert.equal(x.bridge.calls,0);
  }
});
