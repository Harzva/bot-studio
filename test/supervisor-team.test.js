'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { Supervisor } = require('../src/supervisor');
const { TaskBoard, newTask, composeSupervisionPrompt } = require('../src/tasks');

function fixture(t, { planners = 1, workers = 1 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orchestration-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'supervision.json');
  const rows = new Map();
  const batches = [];
  let authority = 'initial';
  const views = ids => ids.map(id => ({ id, name: id, configuredModel: 'group/smart-split', transport: 'api', harness: 'pi' }));
  const spec = { objective: 'Prepare and review a test report', criteria: ['cites recorded evidence'], maxRounds: 2,
    plannerBotIds: Array.from({ length: planners }, (_, i) => `planner-${i + 1}`),
    workerBotIds: Array.from({ length: workers }, (_, i) => `worker-${i + 1}`) };
  const board = { get: id => rows.get(id), cancel: id => { rows.get(id).status = 'canceled'; } };
  const options = { file, board, authorize: () => authority, workspace: () => dir,
    describeTeam: input => ({ authority, planners: views(input.plannerBotIds), workers: views(input.workerBotIds) }) };
  let service = new Supervisor({ ...options, dispatch });
  let id;
  async function dispatch(req, ctx, owner) {
    const mission = service.assertDispatch(req, ctx, owner);
    assert.equal(JSON.parse(fs.readFileSync(file)).missions.at(-1).team.items.find(item => item.id === ctx.supervisionDispatchId).phase, 'dispatching');
    batches.push([mission.round, mission.team.stage, req.botId, JSON.parse(req.instruction)]);
    const content={id:ctx.supervisionDispatchId,botId:req.botId,title:req.title,instruction:req.instruction,cwd:dir};
    rows.set(ctx.supervisionDispatchId, { ...content,prompt:composeSupervisionPrompt(content),id: ctx.supervisionDispatchId, botId: req.botId, status: 'running',
      supervisionMissionId: ctx.taskId, parentTaskId: ctx.taskId, delegatorBotId: owner, dispatchApprovalId: ctx.approvalId });
  }
  function start() {
    const { digest } = service.previewTeam(spec);
    id = service.startTeam(spec, { digest, approvalId: 'owner-approved-run' }).id;
    return service.flush();
  }
  function finish(makeResult) {
    const current = service.get(id);
    current.team.items.forEach((item, index) => {
      const task = rows.get(item.id);
      assert.equal(task.status, 'running');
      Object.assign(task, { status: 'done', ms: 150, taskReceiptMetrics: { model: 'actual-fixture-model', usage: { totalTokens: 7 } } }, makeResult(item, index));
      service.notify(task);
    });
    return service.flush();
  }
  return { spec, rows, batches, file, start, finish, current: () => service.get(id), view: () => service.teamView(service.get(id)),
    stop: () => service.stopAsUser(id), service: () => service,
    restart: () => { service.close(); service = new Supervisor({ ...options, dispatch }); service.recover(); return service.flush(); },
    setBinding: value => { authority = value; } };
}

const plan = ids => ({ output: JSON.stringify({ assignments: ids.map(botId => ({ botId, instruction: 'Run the assigned report check' })) }) });
const review = { output: JSON.stringify({ action: 'complete', reason: 'Evidence was recorded' }) };

for (const [planners, workers] of [[1, 1], [1, 3], [2, 1], [2, 3]]) {
  test(`${planners}×${workers} stays one mission with actual per-member handoffs and receipts`, async t => {
    const f = fixture(t, { planners, workers });
    await f.start();
    if (planners > 1) {
      assert.equal(f.current().team.stage, 'proposing');
      await f.finish((item, index) => ({ output: 'proposal-' + index }));
      assert.deepEqual(f.batches.at(-1)[3].plannerProposals.map(item => item.proposal), ['proposal-0', 'proposal-1']);
    }
    assert.equal(f.current().team.stage, 'planning');
    await f.finish(() => plan(f.spec.workerBotIds));
    assert.equal(f.current().team.stage, 'executing');
    assert.equal(f.current().team.items.length, workers);
    await f.finish((item) => ({ output: item.botId + ' evidence' }));
    assert.equal(f.current().team.stage, 'reviewing');
    assert.equal(f.current().team.items.length, planners);
    assert.equal(f.batches.at(-1)[3].evidence.length, workers);
    await f.finish(() => review);
    const result = f.view();
    assert.equal(result.status, 'complete');
    assert.equal(result.tasks.length, workers + planners + 1 + (planners > 1 ? planners : 0));
    assert(result.tasks.every(task => task.model === 'actual-fixture-model' && task.usage.totalTokens === 7));
    assert(result.tasks.every(task => task.configuredModel === 'group/smart-split'));
    await f.restart();
    assert.deepEqual(f.view(), result);
  });
}

test('known failure replans only failed work, and review sees retained successful work', async t => {
  const f = fixture(t, { workers: 2 });
  await f.start();
  await f.finish(() => plan(f.spec.workerBotIds));
  await f.finish((_item, index) => index === 0 ? { output: 'kept proof' } : { status: 'failed', error: 'test mismatch' });
  assert.equal(f.current().round, 2);
  assert.equal(f.current().team.stage, 'planning');
  assert.deepEqual(f.batches.at(-1)[3].workerBotIds, ['worker-2']);
  assert.equal(f.batches.at(-1)[3].previousEvidence[0].error, 'test mismatch');
  await f.finish(() => plan(['worker-2']));
  assert.deepEqual(f.current().team.items.map(item => item.botId), ['worker-2']);
  await f.finish(() => ({ output: 'corrected proof' }));
  assert.deepEqual(f.batches.at(-1)[3].evidence.map(value => value.output), ['kept proof', 'corrected proof']);
  await f.finish(() => review);
  assert.equal(f.current().status, 'complete');
  assert.equal(f.batches.filter(([, stage, bot]) => stage === 'executing' && bot === 'worker-1').length, 1);
});

test('a planner cannot add an unauthorized worker or exceed the round budget', async t => {
  const f = fixture(t);
  await f.start();
  await f.finish(() => plan(['unexpected-worker']));
  assert.equal(f.current().status, 'needs_user');
  assert.equal(f.batches.length, 1);
});

test('unknown member outcome stops the stage, retains original task identity and never replays on restart', async t => {
  const f = fixture(t, { workers: 2 });
  await f.start();
  await f.finish(() => plan(f.spec.workerBotIds));
  const [interrupted, sibling] = f.current().team.items;
  const task = f.rows.get(interrupted.id);
  Object.assign(task, { status: 'interrupted', completionStatus: 'unknown' });
  f.service().notify(task);
  await f.service().flush();
  assert.equal(f.current().status, 'needs_user');
  assert.equal(f.rows.get(sibling.id).status, 'canceled');
  await f.restart();
  assert.equal(f.batches.length, 3);
  assert.equal(f.view().tasks.find(row => row.id === interrupted.id).status, 'unknown');
});

test('stop cancels every active member and survives restart', async t => {
  const f = fixture(t, { workers: 3 });
  await f.start();
  await f.finish(() => plan(f.spec.workerBotIds));
  const ids = f.current().team.items.map(item => item.id);
  f.stop();
  assert(ids.every(id => f.rows.get(id).status === 'canceled'));
  await f.restart();
  assert.equal(f.current().status, 'paused');
  assert.equal(f.batches.length, 4);
});

test('changed binding invalidates approval and a missing submitted receipt cannot replay', async t => {
  const f = fixture(t);
  const digest = f.service().previewTeam(f.spec).digest;
  f.setBinding('changed');
  assert.throws(() => f.service().startTeam(f.spec, { approvalId: 'stale', digest }), /绑定或授权已变化/);
  await f.start();
  const [pending] = f.current().team.items;
  f.rows.delete(pending.id);
  await f.restart();
  assert.equal(f.current().status, 'needs_user');
  assert.equal(f.batches.length, 1);
});

test('binding drift stops only the affected run when two runs share a lead', async t => {
  const f = fixture(t);
  await f.start();
  const affected = f.current();
  const service = f.service();
  const spec = { ...f.spec, workerBotIds: ['worker-other'] };
  const unchanged = service.startTeam(spec, { approvalId: 'second-owner-approval', digest: service.previewTeam(spec).digest }).id;
  await service.flush();
  service.authorize = run => run.id === affected.id ? 'changed-worker-binding' : 'initial';
  service.syncAuthority();
  assert.equal(affected.status, 'paused');
  assert.equal(service.get(unchanged).status, 'active');
  assert.equal(f.rows.get(service.get(unchanged).team.items[0].id).status, 'running');
  service.stopAsUser(unchanged);
});

test('a failed TaskBoard save still signals all members and reports unconfirmed stop', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orchestration-stop-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let failSave = false;
  let service;
  const signals = new Map();
  const pending = new Map();
  const board = new TaskBoard({ persist: () => {
    if (failSave) throw Object.assign(new Error('fixture ledger write failure'), { code: 'EIO' });
  }, notify: task => service.notify(task), runner: (task, { signal }) => new Promise((resolve, reject) => {
    signals.set(task.id, signal);
    pending.set(task.id, text => resolve({ text }));
    signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true });
  }) });
  t.after(() => board.close());
  const members = ids => ids.map(id => ({ id, name: id, transport: 'api' }));
  service = new Supervisor({ file: path.join(dir, 'supervision.json'), board, workspace:()=>dir, authorize: () => 'team-binding',
    describeTeam: req => ({ authority: 'team-binding', planners: members(req.plannerBotIds), workers: members(req.workerBotIds) }),
    dispatch: (req, ctx, owner) => {
      service.assertDispatch(req, ctx, owner);
      const task = newTask({ id: ctx.supervisionDispatchId, botId: req.botId, title:req.title, cwd:dir, instruction: req.instruction,
        dispatchSource: 'bot', parentTaskId: ctx.taskId, parentRunId: ctx.runId, delegatorBotId: owner, dispatchApprovalId: ctx.approvalId });
      task.supervisionMissionId = ctx.taskId;
      task.prompt=composeSupervisionPrompt(task);
      board.enqueue(task);
    } });
  const spec = { objective: 'Verify cancellation', criteria: ['both running members see abort'], plannerBotIds: ['planner'],
    workerBotIds: ['worker-1', 'worker-2'] };
  const id = service.startTeam(spec, { approvalId: 'approval-cancel', digest: service.previewTeam(spec).digest }).id;
  await service.flush();
  const leader = service.get(id).team.items[0].id;
  assert(pending.has(leader), service.get(id).reason);
  pending.get(leader)(plan(spec.workerBotIds).output);
  await new Promise(resolve => setImmediate(resolve));
  await service.flush();
  const ids = service.get(id).team.items.map(item => item.id);
  assert.equal(ids.length, 2);
  assert(ids.every(taskId => signals.has(taskId)));
  failSave = true;
  assert.throws(() => service.stopAsUser(id), /停止终态需要核查/);
  assert(ids.every(taskId => signals.get(taskId).aborted));
  assert.equal(service.get(id).status, 'paused');
  assert.deepEqual(service.teamView(service.get(id)).tasks.slice(-2).map(task => task.status), ['unknown', 'unknown']);
});

test('owner consent and every native task are bound to the original directory and exact work order', async t=>{
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'team-native-root-')));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const work=path.join(dir,'work'), prior=work+'-prior';
  fs.mkdirSync(work);
  const swap=()=>{fs.renameSync(work,prior);fs.mkdirSync(work);};
  const restore=()=>{fs.rmdirSync(work);fs.renameSync(prior,work);};
  const rows=new Map(), spec={objective:'Review',criteria:['Check'],plannerBotIds:['p'],workerBotIds:['w']};
  const service=new Supervisor({file:path.join(dir,'supervision.json'),workspace:()=>work,authorize:()=>'approved',
    board:{get:id=>rows.get(id),cancel:()=>({ok:true})},describeTeam:()=>({authority:'approved',
      planners:[{id:'p',transport:'api'}],workers:[{id:'w',transport:'appserver'}]}),
    dispatch:async (req,ctx,owner)=>{
      service.assertDispatch(req,ctx,owner);
      const task={...req,cwd:work,id:ctx.supervisionDispatchId,supervisionMissionId:ctx.taskId,parentTaskId:ctx.taskId,
        delegatorBotId:owner,dispatchApprovalId:ctx.approvalId,status:'running'};
      rows.set(task.id,{...task,prompt:composeSupervisionPrompt(task)});
    }});
  t.after(()=>service.close());
  const grant={approvalId:'test',digest:service.previewTeam(spec).digest};
  swap();assert.throws(()=>service.startTeam(spec,grant));assert.equal(rows.size,0);restore();
  const {id}=service.startTeam(spec,grant);
  await service.flush();
  const task=rows.values().next().value;
  Object.assign(task,{status:'done',output:JSON.stringify({assignments:[{botId:'w',instruction:'Check the assigned work'}]})});
  service.notify(task);await service.flush();
  const worker=rows.get(service.get(id).team.items[0].id);
  assert.equal(worker.botId,'w');
  service.assertTask(worker);
  swap();assert.throws(()=>service.assertTask(worker));restore();
  for (const key of ['instruction','title','prompt']) assert.throws(()=>service.assertTask({...worker,[key]:'altered'}));
  service.assertTask(worker);
  service.stopAsUser(id);
});
