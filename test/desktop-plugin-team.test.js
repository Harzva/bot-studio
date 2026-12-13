'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {fixture} = require('./desktop-plugin-fixture');
const {createSupervisorHost} = require('../src/supervisor-host');
const {createSupervisionAuthority} = require('../src/supervision-authority');
const {createDesktopPluginHost} = require('../src/desktop-plugin-host');
const {createSuperterminalHost} = require('../src/superterminal-host');
const {createTeamBroker, schemas} = require('../src/desktop-plugin-team-broker');
const {assertCompatible} = require('../src/desktop-plugin-contract');
const {pack} = require('../scripts/desktop-plugin-release.cjs');

const request = {operationId:'test-run-operation-01',spec:{objective:'Check a synthetic receipt',criteria:['Cite the result'],
  plannerBotIds:['a'],workerBotIds:['b'],maxRounds:1}};
async function setup(t) {
  const f = await fixture(t);
  const bots = [{id:'a'},{id:'b'},{id:'remote',executionLocation:'node'},{id:'org',orgSpaceId:'other'},
    {id:'managed',workspaceInstanceId:'foreign'}].map(b=>({...b,name:b.id,model:'fixture-model'}));
  const scope = botId => ({botId,cwd:path.join(f.root,botId)});
  const getState = () => ({bots});
  const authority = createSupervisionAuthority({getState});
  let approve = () => false, generation = 1, approved = 0, current = true;
  const tasks = new Map(), order = [];
  const board = {get:id=>tasks.get(id),cancel:id=>{tasks.get(id).status='canceled';return {ok:true};}};
  const describeExecution = bot => ({binding:{executorId:'api:pi',model:bot.model,transport:'api',generation},
    execution:{apiExecution:{version:1,kind:'api',botId:bot.id,providerId:'test',model:bot.model,harness:'pi',
      engineVersion:'1',adapterVersion:'1',temperature:null,fingerprint:'c'.repeat(64)}}});
  const supervisor = createSupervisorHost({home:f.root,board,store:{ensureWork:id=>scope(id).cwd},getState,assertOpen(){},authority,describeExecution,
    async dispatch(req,ctx,owner) {
      assert(authority.consumeDispatch(ctx.supervisionPermit,req,ctx,owner));
      assert.equal(authority.consumeDispatch(ctx.supervisionPermit,req,ctx,owner),false);
      const task={title:req.title,instruction:req.instruction,cwd:scope(req.botId).cwd,id:ctx.supervisionDispatchId,botId:req.botId,parentTaskId:ctx.taskId,supervisionMissionId:ctx.taskId,
        delegatorBotId:owner,dispatchApprovalId:ctx.approvalId,status:'running',executorKind:'api',transport:'api',
        apiExecution:describeExecution(bots.find(b=>b.id===req.botId)).execution.apiExecution};
      task.prompt=require('../src/tasks').composeSupervisionPrompt(task);
      supervisor.assertTask(task);
      tasks.set(task.id,task);
      order.push(req.botId);
    }});
  f.cleanup.push(()=>supervisor.close());
  const teamEntry = {resolveScope:id=>current?scope(id):{botId:id,cwd:'changed'},getSupervisor:()=>supervisor,
    async approveTeam(...args){approved++;return approve(...args);}};
  return {...f,scope,supervisor,teamEntry,tasks,order,approvals:()=>approved,
    allow:fn=>{approve=fn;},rebind:()=>{generation++;},revoke:()=>{current=false;}};
}

test('test-signed team plugin uses only the owner roster, dispatches once, follows evidence and stops after disable',async t=>{
  const f=await setup(t);
  const id='team-planner';
  f.keys[0].pluginIds=[id];
  const {release,file}=pack(path.resolve(__dirname,'../plugins/'+id),f.root,'https://example.org');
  for (const [key,input] of Object.entries(schemas)) {
    const action=release.manifest.contributions.actions.find(a=>a.method===key);
    assert.deepEqual(action.input,input);
    assert.deepEqual(action.visibility,['app']);
  }
  assert.throws(()=>assertCompatible(release.manifest,{capabilities:[],node:process.versions.node}),/capabilit/i);
  const catalog=f.sign([release]);
  const nativeTerminal=createSuperterminalHost({home:path.join(f.root,'native'),terminalHomeRoot:path.join(f.root,'terminal')});
  const host=await createDesktopPluginHost({home:path.join(f.root,'host'),nativeTerminal,resolveTerminalScope:f.scope,
    resolveBot:id=>['a','b'].includes(id),teamEntry:f.teamEntry,
    trust:{keys:f.keys,catalogs:[{publisher:'test-publisher',channel:'stable',url:'https://example.org/catalog.json'}]},
    fetch:async url=>url.endsWith('catalog.json')?new Response(JSON.stringify(catalog)):new Response(fs.readFileSync(file)),
    approve:async()=>true});
  f.cleanup.push(()=>host.close());
  await host.start();
  const perform=action=>host.perform(id,action);
  const call=(method,input={},botId='a',caller='app')=>host.contributions.invoke({
    pluginId:id,contributionId:id+'.'+method,input},{scope:f.scope(botId),caller,approve:async()=>true,skipResultGuard:true});
  await perform('install');
  await assert.rejects(call('directory'));
  await perform('enable');
  assert.deepEqual((await call('directory')).members.map(x=>x.id),['a','b']);
  await assert.rejects(call('start',request,'a','model'),/仅限界面/);
  await assert.rejects(call('start',request,'b'));
  await assert.rejects(call('start',{...request,spec:{...request.spec,workerBotIds:['org']}}));
  assert.equal(f.approvals(),0);
  await assert.rejects(call('start',request));
  assert.equal(f.tasks.size,0);
  f.allow(preview=>{assert.equal(preview.dispatchLimit,3);return true;});
  const {id:missionId}=await call('start',request);
  await f.supervisor.flush();
  assert.equal((await call('start',request)).id,missionId);
  await assert.rejects(call('start',{...request,spec:{...request.spec,objective:'Another task'}}));
  assert.deepEqual((await call('directory',{},'b')).missions,[]);
  await assert.rejects(call('inspect',{missionId},'b'));
  await assert.rejects(call('stop',{missionId},'b'));
  const finish=async output=>{
    const task=f.tasks.get(f.supervisor.get(missionId).team.items[0].id);
    assert.equal(task.status,'running');
    Object.assign(task,{status:'done',output,taskReceiptMetrics:{model:'reported',usage:{totalTokens:7}}});
    f.supervisor.notify(task);await f.supervisor.flush();
  };
  await finish(JSON.stringify({assignments:[{botId:'b',instruction:'Check the evidence'}]}));
  await finish('private worker output');
  await finish(JSON.stringify({action:'complete',reason:'Confirmed'}));
  const view=await call('inspect',{missionId});
  assert.equal(view.status,'complete');
  assert.deepEqual(f.order,['a','b','a']);
  assert(view.tasks.every(x=>x.model==='reported'&&x.usage.totalTokens===7));
  assert(!JSON.stringify(view).includes('private worker output'));
  const next=await call('start',{...request,operationId:'test-run-operation-02'});
  await f.supervisor.flush();
  assert.equal((await call('stop',{missionId:next.id})).status,'paused');
  const pending=await call('start',{...request,operationId:'test-run-operation-03'});
  await f.supervisor.flush();
  await perform('disable');
  await assert.rejects(call('directory'));
  assert.deepEqual(f.supervisor.activeTeamStops().map(m=>m.id),[pending.id]);
  f.supervisor.stopAsUser(pending.id);
  assert.equal(f.supervisor.activeTeamStops().length,0);
  assert.equal([...f.tasks.values()].filter(task=>task.status==='canceled').length,2);
  await perform('uninstall');
  assert.equal(host.manager.status(id).installed,false);
});

test('mission approval is bound to the exact contribution, scope, executor and one live invocation',async t=>{
  const f=await setup(t);
  const broker=createTeamBroker(f.teamEntry)['team-planner.start'];
  function ctx() {
    let claimed=false;
    return {scope:f.scope('a'),pluginId:'team-planner',contributionId:'team-planner.start',
      signal:new AbortController().signal,assertCurrent(){},claimApprovedInput(x){assert(!claimed);assert.deepEqual(x,request);claimed=true;}};
  }
  await assert.rejects(broker.invoke(request,{...ctx(),contributionId:'team-planner.prepare'}));
  await assert.rejects(broker.invoke(request,{...ctx(),pluginId:'another'}));
  await assert.rejects(broker.invoke({...request,operationId:'different-operation'},ctx()));
  f.allow(()=>{f.rebind();return true;});
  const once=ctx();
  await assert.rejects(broker.invoke(request,once),/绑定/);
  await assert.rejects(broker.invoke(request,once));
  f.allow(()=>{f.revoke();return true;});
  await assert.rejects(broker.invoke(request,ctx()),/范围/);
  assert.equal(f.approvals(),2);
  assert.equal(f.supervisor.teamDirectory().missions.length,0);
  assert.equal(f.tasks.size,0);
});
