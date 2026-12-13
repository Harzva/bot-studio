'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { CliBridge } = require('../src/cli-bridge');
const { Config } = require('../src/config');
const { OwnerNativeBridge } = require('../src/owner-native-bridge');
const { createDesktopPluginHost } = require('../src/desktop-plugin-host');
const { createSuperterminalHost } = require('../src/superterminal-host');
const { createProactiveBroker } = require('../src/desktop-plugin-proactive-broker');
const { fixture } = require('./desktop-plugin-fixture');
const { pack } = require('../scripts/desktop-plugin-release.cjs');
const id = 'proactive-review';
const tool = id + '.automation';
const event = { name:'Receipt', kind:'event', topic:'ci.failed', scope:'acme/repo',prompt:'READ_TRUSTED' };
const signal = { action:'signal', topic:event.topic, scope:event.scope, key:'example-01',detail:{message:'NOT_AN_INSTRUCTION'} };
const owner = { kind: 'owner' };
const bot = { id: 'test-bot', name: 'Automation fixture', executionLocation: 'local',
  agent: { id: 'codex', transport: 'appserver', model: 'fixture' },
  executorBinding: { executorId: 'agent:codex', transport: 'appserver', model: 'fixture' } };
const options = { timeout: 30000 };
function temp(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'proactive-bridge-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}
async function eventually(get, match) {
  const timeout=Date.now()+10000;
  let value;
  do {
    value=await get();
    if (match(value)) return value;
    await delay(50);
  } while(Date.now()<timeout);
  assert.fail('Missing receipt: '+JSON.stringify(value));
}
test('native automated task keeps its durable receipt and requires a current process permit', options, async t => {
  const home = temp(t);
  const tasks = new Map();
  let admits = 0;
  const adapter = new OwnerNativeBridge({
    getBot: () => bot, board: { get: id => tasks.get(id), list: () => [...tasks.values()] },
    dispatch(input, id, native) {
      admits++;
      tasks.set(id, { id, botId: input.botId, instruction: input.instruction,
        requestId: input.requestId, ownerNative: native, cwd: native.workspace.cwd, status: 'queued' });
      return { ok: true };
    },
  });
  const createBridge = () => new CliBridge({ home, getState: () => ({ bots: [bot] }), config: {},
    nativeAdapter: adapter, availabilityForBot: () => 'CLI_ACP_UNSUPPORTED' });
  const bridge = createBridge();
  t.after(() => bridge.close());
  let active = true;
  const automationGuard = () => {
    if (!active) throw Object.assign(new Error('paused'), { code: 'AUTOMATION_RUN_REVOKED' });
  };
  const requestId = randomUUID();
  const task = await bridge.dispatch({ bot: bot.id, text: 'Read the fixture', workspace: home, requestId },
    owner, { automationGuard });
  assert.equal(tasks.get(task.id).ownerNative.automation, true);
  assert.equal(bridge.taskByRequestId(requestId, owner, 'native').id, task.id);
  assert.equal(bridge.assertNativeAutomationDispatch(requestId), automationGuard);
  active = false;
  assert.throws(() => bridge.assertNativeAutomationDispatch(requestId), { code: 'AUTOMATION_RUN_REVOKED' });
  const reopened = createBridge();
  t.after(() => reopened.close());
  assert.throws(() => reopened.assertNativeAutomationDispatch(requestId), { code: 'AUTOMATION_ADMISSION_EXPIRED' });
  assert.equal(reopened.taskByRequestId(requestId, owner, 'native').id, task.id);
  assert.equal(admits, 1);
});

test('signed app command submits through real CLI TaskBoard and DSH to loopback, preserving the request across replay, restart and disable',options,async t=>{
  const f=await fixture(t), calls=[];
  const model=http.createServer(async(req,res)=>{
    let body=''; for await(const part of req)body+=part;
    calls.push(JSON.parse(body));
    res.writeHead(200,{'content-type':'application/json'});
    res.end(JSON.stringify({id:'fixture',object:'chat.completion',model:'fixture-model',
      choices:[{index:0,message:{role:'assistant',content:'RECEIPT_OK'},finish_reason:'stop'}],
      usage:{prompt_tokens:5,completion_tokens:7,total_tokens:12}}));
  });
  await new Promise((resolve,reject)=>model.once('error',reject).listen(0,'127.0.0.1',resolve));
  f.cleanup.push(()=>new Promise(resolve=>model.close(resolve)));
  const bots=['a','b'].map(id=>({id,name:'Fixture '+id,createdAt:1796900000000,model:'fixture-model',providerId:'fixture',harness:'dsh',
    toolsEnabled:true,executionLocation:'local',executorBinding:{schema:1,executorId:'dsh',transport:null,model:'fixture-model'},
    messages:[],memory:{profile:'',journal:[]},files:[],skills:[]}));
  const getBot=botId=>bots.find(b=>b.id===botId);
  const config=new Config(f.root);
  assert(config.upsertProfile({id:'fixture',baseUrl:'http://127.0.0.1:'+model.address().port+'/v1',
    model:'fixture-model',apiKey:'fixture-only-key'}).ok);
  const bridge=new CliBridge({home:f.root,getState:()=>({version:6,primaryBotId:'a',bots}),config,
    availabilityForBot:()=>'',loadExecutor:()=>require('../src/external-executor').ExternalExecutor});
  const status=await bridge.start();
  f.cleanup.push(()=>bridge.close());
  const url='http://127.0.0.1:'+status.port+'/v1/automations';
  const noRoute=await fetch(url,{method:'POST',headers:{authorization:'Bearer '+bridge.token,'content-type':'application/json'},
    body:JSON.stringify(signal),signal:AbortSignal.timeout(2000)});
  assert.equal(noRoute.status,409);assert.equal((await noRoute.json()).code,'INVALID_ROUTE');
  for(const [principal,extra,spaceId] of [[{kind:'grant'},{}],[owner,{delegationToken:'no'}],[owner,{codexThreadId:randomUUID()}],[owner,{},'other']]){
    await assert.rejects(bridge.dispatch({bot:'a',text:'no',requestId:randomUUID(),spaceId},principal,{...extra,automationGuard(){}}),{code:'CLI_SCOPE_DENIED'});
  }
  const out=path.join(f.root,'packages');fs.mkdirSync(out);
  f.keys[0].pluginIds=[id];
  const artifact=pack(path.join(__dirname,'../plugins',id),out,'https://example.org');
  const catalog=f.sign([artifact.release]);
  const scope=botId=>({botId,cwd:f.root});
  let approved=true;
  const approvals=[];
  const start=async()=>{
    const host=await createDesktopPluginHost({home:f.home,
      trust:{keys:f.keys,catalogs:[{publisher:'test-publisher',channel:'stable',url:'https://example.org/catalog.json'}]},
      nativeTerminal:createSuperterminalHost({home:path.join(f.root,'native'),terminalHomeRoot:path.join(f.root,'terminal-homes')}),
      resolveTerminalScope:scope,resolveBot:botId=>!!getBot(botId),
      optionalKnowledgeEntry:{resolveScope:scope,getWorkspace:()=>assert.fail('no implicit workspace'),pickVault(){},openExternal(){},readReflections:()=>[]},
      proactiveEntry:{getBot,getBridge:()=>bridge,getProviderSettings:id=>config.effective(id),
        approve:async details=>{approvals.push(details);return approved;},chooseWorkspace:()=>f.root},
      fetch:async url=>{
        if(url.endsWith('catalog.json'))return new Response(JSON.stringify(catalog));
        assert.equal(url,artifact.release.artifact.url);return new Response(fs.readFileSync(artifact.file));
      }, approve:async()=>true});
    f.cleanup.push(()=>host.close());
    await host.start();return host;
  };
  let host=await start();
  assert(!fs.existsSync(path.join(f.home,'proactive-review-v1')));
  await host.perform(id,'install');await host.perform(id,'enable');
  const call=(input,botId='a',caller='app')=>host.contributions.invoke({pluginId:id,contributionId:tool,
    input:{command:JSON.stringify(input)}},{scope:scope(botId),caller,approve:async()=>true,skipResultGuard:true});
  await assert.rejects(call({action:'list'},'a','model'),/仅限界面/);
  for(const extra of [{botId:'b'},{workspace:f.root}])await assert.rejects(call({action:'create',rule:{...event,...extra}}));
  const created=await call({action:'create',rule:event});
  const ruleId=created.rule.id;
  assert.equal(created.rule.status,'paused');
  assert(!JSON.stringify(created).includes(event.prompt));
  assert.deepEqual((await call({action:'list'},'b')).rules,[]);
  await assert.rejects(call({action:'show',ruleId},'b'));
  const enable={action:'enable',ruleId,...created.approval};
  approved=false;
  await assert.rejects(call(enable),/未批准/);
  assert.equal(approvals.at(-1).rule.prompt,event.prompt);
  assert.equal(calls.length,0);
  approved=true;
  const enabled=await call(enable);
  assert.equal(enabled.rule.status,'active');
  const [first,second]=await Promise.all([call(signal),call(signal)]);
  const original=first.results[0].run;
  assert.equal(original.requestId,second.results[0].run.requestId);
  assert(!JSON.stringify(first).includes('NOT_AN_INSTRUCTION'));
  const receipt=await eventually(()=>call({action:'reconcile',requestId:original.requestId}),x=>x.run.status==='completed');
  const task=bridge.task(receipt.run.receipt.taskId,owner);
  assert.equal(task.result.text,'RECEIPT_OK');
  assert.equal(task.requestId,original.requestId);
  assert.equal(calls.length,1);
  assert.match(JSON.stringify(calls[0]),/READ_TRUSTED/);
  assert.doesNotMatch(JSON.stringify(calls[0]),/NOT_AN_INSTRUCTION|tasks_dispatch|harness_bash|owner_web_read/);
  await host.close();host=await start();
  const show=()=>call({action:'show',ruleId});
  assert.equal((await show()).rule.status,'active');
  assert.equal((await call(signal)).results[0].run.requestId,original.requestId);
  assert.equal(calls.length,1);
  await host.perform(id,'disable');
  await assert.rejects(call(signal));
  await host.perform(id,'enable');
  const restored=await show();
  assert.equal(restored.rule.status,'paused');
  assert.equal(restored.runs[0].receipt.taskId,task.id);
  await assert.rejects(call(enable));
  await call({action:'enable',ruleId,...restored.approval});
  await call({action:'pause',ruleId,expectedRevision:(await show()).rule.revision});
  assert.equal((await call({...signal,key:'after-pause'})).results[0].status,'paused');
  await host.perform(id,'disable');await host.perform(id,'uninstall');
  await assert.rejects(call(signal));
  assert.equal(calls.length,1);
});

function isolatedBroker(t) {
  const home=fs.realpathSync(temp(t)), project=path.join(home,'chosen');
  fs.mkdirSync(project,{mode:0o700});
  const local={id:'alice',createdAt:1796900000000,providerId:'fixture',model:'fixture-model',executionLocation:'local'};
  const context={epoch:1,releaseDigest:'a'.repeat(64),fingerprint:'cfg1',approve:()=>true,receipts:[]};
  const getBot=key=>key===local.id?local:null;
  const service={binding(){return {epoch:context.epoch,releaseDigest:context.releaseDigest,
    record:{release:{manifest:require('../plugins/proactive-review/desktop-plugin.json')}}};}};
  const office=path.join(home,'bot-space');fs.mkdirSync(office,{mode:0o700});
  const scope=botId=>({botId,cwd:office});
  const bridge={requireBot:getBot,ensureExecutor:()=>({current:()=>({
    plan:{apiExecution:{fingerprint:context.fingerprint}},api:{providerId:local.providerId,model:local.model}
  })}),dispatch(input,actor,{automationGuard}){
    assert.deepEqual(actor,owner);automationGuard();
    context.receipts.push({input,automationGuard});
    return {requestId:input.requestId,botId:input.bot,status:'queued',id:'fixture-task'};
  },taskByRequestId(){return null;}};
  const host=createProactiveBroker({home,getService:()=>service,getBot,getBridge:()=>bridge,
    getProviderSettings:()=>({}),getWorkspace:async()=>context.workspace,resolveScope:scope,assertOpen(){},
    chooseWorkspace:()=>project,approve:details=>context.approve(details)});
  t.after(()=>host.close());
  const call=async command=>{
    const input={command:JSON.stringify(command)};
    const answer=await host.broker[tool].invoke(input,{pluginId:id,contributionId:tool,scope:scope(local.id),
      epoch:context.epoch,releaseDigest:context.releaseDigest,assertCurrent(){},claimApprovedInput(value){assert.deepEqual(input,value);}});
    return JSON.parse(answer.json);
  };
  return {host,home,project,call,context,local,office};
}

test('pending confirmations cannot outlive a release, directory change or new executor fingerprint',async t=>{
  const {host,context,project,call}=isolatedBroker(t);
  const {rule,approval}=await call({action:'create',rule:{...event,useWorkspace:true,accessMode:'workspace-write'}});
  assert.equal(rule.hasWorkspace,true);
  assert(!JSON.stringify(rule).includes(project));
  const enable={action:'enable',ruleId:rule.id,...approval};
  context.approve=()=>{context.epoch++;host.sync();return true;};
  await assert.rejects(call(enable),{code:'AUTOMATION_REVOKED'});
  context.approve=()=>true;
  await assert.rejects(call(enable),{code:'AUTOMATION_APPROVAL_REQUIRED'});
  const show=()=>call({action:'show',ruleId:rule.id});
  context.approve=()=>{context.fingerprint='cfg2';return true;};
  await assert.rejects(call({...enable,...(await show()).approval}),{code:'AUTOMATION_BINDING_CHANGED'});
  context.approve=()=>{fs.renameSync(project,project+'-old');fs.mkdirSync(project);return true;};
  await assert.rejects(call({...enable,...(await show()).approval}),{code:'AUTOMATION_BINDING_CHANGED'});
  context.approve=()=>true;
  await call({...enable,...(await show()).approval});
  await call(signal);
  assert.equal(context.receipts.length,1);
  const [{input,automationGuard}]=context.receipts;
  assert.equal(input.workspace,project);
  assert.equal(input.accessMode,'workspace-write');
  automationGuard();
  context.releaseDigest='b'.repeat(64);host.sync();
  assert.throws(()=>automationGuard());
  assert.equal((await show()).rule.status,'paused');
});

test('project scans expose only the selected Bot’s authorized task metadata and recheck the evidence before adoption',async t=>{
  const {context,call}=isolatedBroker(t);
  const alice={type:'BotInstanceRef',id:'instance-a'};
  const other={type:'BotInstanceRef',id:'instance-b'};
  const project={type:'Project',id:'project-a',revision:1};
  const task={type:'WorkTask',id:'wt-a',revision:1,status:'waiting_input',primaryProjectId:project.id,
    ownerBotRef:alice,goal:'NEVER_PASS_GOAL',title:'Update'};
  const rows={Project:[project],BotInstanceRef:[alice,other],WorkTask:[task,{...task,id:'wt-b',title:'OTHER_BOT',ownerBotRef:other}]};
  let linked=true;
  context.workspace={selection(){},botReference:()=>alice,repository:{
    getRevision:()=>2,getEntity:()=>project,listEntities:({type})=>rows[type]||[],
    queryRelations:()=>linked?[{predicate:'bot_owns_project',subjectRef:alice,objectRef:project}]:[]
  }};
  const created=await call({action:'create',rule:{name:'Project',kind:'scan',projectId:project.id}});
  const ruleId=created.rule.id;
  await call({action:'enable',ruleId,...created.approval});
  const inspect=()=>call({action:'show',ruleId});
  const scan=()=>call({action:'scan',ruleId});
  const first=await scan();
  assert.equal(first.suggestions.length,1);
  assert.doesNotMatch(JSON.stringify(first),/NEVER_PASS_GOAL|OTHER_BOT/);
  const suggestionId=first.suggestions[0].id;
  context.approve=()=>{task.revision++;return true;};
  await assert.rejects(call({action:'accept',ruleId,suggestionId,...(await inspect()).approval}),{code:'AUTOMATION_SUGGESTION_STALE'});
  assert.equal(context.receipts.length,0);
  context.approve=()=>true;
  const next=(await scan()).suggestions[0];
  await call({action:'accept',ruleId,suggestionId:next.id,...(await inspect()).approval});
  assert.equal(context.receipts.length,1);
  linked=false;
  assert.equal((await inspect()).suggestions.length,0);
  assert.throws(()=>context.receipts[0].automationGuard());
  await assert.rejects(scan());
});

test('a reused Bot ID or replaced office cannot inherit automation details, schedules or queued permits',async t=>{
  const {call,local,office,context}=isolatedBroker(t);
  const created=await call({action:'create',rule:event});
  const ruleId=created.rule.id;
  await call({action:'enable',ruleId,...created.approval});
  const result=await call(signal);
  const requestId=result.results[0].run.requestId;
  const permit=context.receipts[0].automationGuard;
  permit();
  local.createdAt++;
  const fresh=await call({action:'list'});
  assert.deepEqual(fresh.rules,[]);
  assert.match(fresh.notice,/重新创建/);
  assert(!JSON.stringify(fresh).includes(event.name));
  assert.throws(permit);
  await assert.rejects(call({action:'show',ruleId}));
  await assert.rejects(call({action:'reconcile',requestId}));
  const next=await call({action:'create',rule:event});
  const enable={action:'enable',ruleId:next.rule.id,...next.approval};
  context.approve=()=>{
    fs.renameSync(office,office+'-old');
    fs.mkdirSync(office,{mode:0o700});
    return true;
  };
  await assert.rejects(call(enable));
  assert.deepEqual((await call({action:'list'})).rules,[]);
  delete local.createdAt;
  await assert.rejects(call({action:'create',rule:event}),{code:'AUTOMATION_OWNER_INVALID'});
  assert.equal(context.receipts.length,1);
});

test('legacy automation directory remains intact and unused, with a visible path to create a new rule',async t=>{
  const {home,call,local}=isolatedBroker(t);
  const root=path.join(home,'proactive-review-v1',Buffer.from(local.id).toString('hex'));
  const previous=path.join(root,'proactive-automation','state.sqlite');
  fs.mkdirSync(path.dirname(previous),{recursive:true,mode:0o700});
  fs.writeFileSync(previous,'PRIVATE_PREVIOUS_OWNER',{mode:0o600});
  const view=await call({action:'list'});
  assert.deepEqual(view.rules,[]);
  assert.match(view.notice,/重新创建/);
  assert(!JSON.stringify(view).includes('PRIVATE_PREVIOUS_OWNER'));
  const created=await call({action:'create',rule:event});
  assert.equal(created.rule.status,'paused');
  assert.equal((await call({action:'list'})).rules.length,1);
  assert.equal(fs.readFileSync(previous,'utf8'),'PRIVATE_PREVIOUS_OWNER');
});
