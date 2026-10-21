'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const { SupervisorChecks, normalizeChecks } = require('../src/supervisor-checks');
function fixture(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-host-checks-')));
  const cwd = path.join(home, 'work'); fs.mkdirSync(cwd);
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const engine = new SupervisorChecks({ home, discoverNode: () => process.execPath });
  const mission = (kind, file = 'test.cjs', timeoutMs = 2000) => {
    const checks = normalizeChecks([{ kind, file, ...(kind === 'file-contains' ? { contains: 'OK' } : { timeoutMs }) }]);
    return { id: 'mission_fixture', round: 1, cwd, checks, checkContract: engine.plan(checks, cwd) };
  };
  return { engine, cwd, home, mission, write: body => fs.writeFileSync(path.join(cwd, 'test.cjs'), body) };
}
test('host Node syntax pass/fail records actual exit and private evidence with stable project digest', async t => {
  const f = fixture(t); f.write('const x = 1;');
  const m = f.mission('node-check');
  let [r] = await f.engine.run(m, { stage: 'worker' });
  assert.equal(r.ok, true); assert.equal(r.exitCode, 0); assert.equal(r.inputs.sha256.length, 64);
  const raw = JSON.parse(fs.readFileSync(r.receiptFile));
  assert.equal(raw.workerTaskId, 'mission_fixture_1_worker'); assert.equal(raw.node.path, fs.realpathSync(process.execPath));
  assert.equal(raw.stdoutSha256.length, 64); assert.equal(fs.statSync(r.receiptFile).mode & 0o777, 0o600);
  f.write('const = ;'); [r] = await f.engine.run(m, { stage: 'complete' });
  assert.equal(r.ok, false); assert.notEqual(r.exitCode, 0);
});
test('host Node test uses real registered tests; rejects failure, empty files, all skipped and fake stdout', async t => {
  const f = fixture(t), m = f.mission('node-test');
  for (const [body, expected] of [
    ["require('node:test')('works', () => require('node:assert').equal(2+2,4));", true],
    ["require('node:test')('fails', () => require('node:assert').equal(2+2,5));", false],
    ['', false],
    ["require('node:test').skip('skipped', () => {});", false],
    ["console.log(JSON.stringify({type:'summary',data:{counts:{passed:10,failed:0,cancelled:0}}}));", false]
  ]) {
    f.write(body); const [r] = await f.engine.run(m, { stage: 'worker' }); assert.equal(r.ok, expected, body);
  }
});
test('timeout/cancel terminate the actual Node process group and do not claim completion', async t => {
  const f = fixture(t); f.write("require('node:test')('wait', async()=>new Promise(r=>setTimeout(r,20000)));");
  const [r] = await f.engine.run(f.mission('node-test', 'test.cjs', 100), { stage: 'worker' });
  assert.equal(r.ok, false); assert.equal(r.error, 'CHECK_TIMEOUT'); assert.equal(r.ambiguous, true);
  const controller = new AbortController();
  const promise = f.engine.run(f.mission('node-test'), { stage: 'worker', signal: controller.signal });
  setTimeout(() => controller.abort(), 80);
  await assert.rejects(promise, { code: 'ABORTED' });
});
test('test cannot pass by changing the source inputs while it runs; old receipts lose freshness', async t => {
  const f = fixture(t); fs.writeFileSync(path.join(f.cwd, 'app.cjs'), 'old');
  f.write("require('node:test')('mutates',()=>require('node:fs').writeFileSync('app.cjs','new'));");
  const [r] = await f.engine.run(f.mission('node-test'), { stage: 'worker' });
  assert.equal(r.ok, false); assert.equal(f.engine.fresh(f.mission('node-test'), [r]), false);
});
test('verification environment cannot inherit NODE_OPTIONS, real HOME or provider secrets', async t => {
  const f = fixture(t);
  f.write("require('node:test')('env',()=>{const a=require('node:assert');a.ok(process.env.HOME.includes('supervision-evidence'));a.equal(process.env.NODE_OPTIONS,undefined);a.equal(process.env.SUPERVISOR_SECRET_FIXTURE,undefined);});");
  process.env.SUPERVISOR_SECRET_FIXTURE = 'secret'; t.after(() => delete process.env.SUPERVISOR_SECRET_FIXTURE);
  const [r] = await f.engine.run(f.mission('node-test'), { stage: 'worker' }); assert.equal(r.ok, true);
});
test('scope rejects links, absolute paths, arbitrary argv/env and changed approved runtime', async t => {
  const f = fixture(t); f.write('const x = 1;');
  for (const checks of [[{kind:'node-test',file:'../test.cjs'}],[{kind:'node-test',file:'test.cjs',argv:['--eval']}],[{kind:'shell',file:'test.cjs'}],[{kind:'node-test',file:'test.cjs',timeoutMs:1}]]) assert.throws(() => normalizeChecks(checks));
  const m = f.mission('node-check'); m.checkContract.node.sha256 = 'wrong';
  await assert.rejects(f.engine.run(m, { stage: 'worker' }), /发生变化/);
  fs.symlinkSync('/etc/hosts', path.join(f.cwd, 'outside.cjs'));
  const [r] = await f.engine.run(f.mission('node-check', 'outside.cjs'), { stage: 'worker' }); assert.equal(r.ok, false);
});
test('full host loop fails real tests, repairs, and reruns real checks before completion', async t => {
  const f = fixture(t), { Supervisor } = require('../src/supervisor'), { TaskBoard, newTask } = require('../src/tasks');
  let service; const stages = [], calls = [];
  const actualRun = f.engine.run.bind(f.engine);
  f.engine.run = async (m, ctx) => { stages.push([m.round, ctx.stage]); return actualRun(m, ctx); };
  const board = new TaskBoard({ persist: () => {}, notify: (task, extra) => { if (extra?.final) service.notify(task); }, runner: task => {
    calls.push(task.id);
    if (task.botId === 'worker') {
      f.write("require('node:test')('sum',()=>require('node:assert').equal(2+2," + (task.id.includes('_1_') ? '5' : '4') + '));');
      return { text: 'ready' };
    }
    const report = JSON.parse(task.instruction.slice(task.instruction.lastIndexOf('\n') + 1));
    return { text: JSON.stringify(report.checks.every(c => c.ok) ? { action: 'complete', reason: 'host tests passed' } : { action: 'continue', reason: 'actual tests failed', instruction: 'fix arithmetic' }) };
  } });
  service = new Supervisor({ file: path.join(f.home, 'supervision.json'), board, checksEngine: f.engine, workspace: () => f.cwd, authorize: () => 'same',
    dispatch: (req, ctx, owner) => board.enqueue(newTask({ id: ctx.supervisionDispatchId, botId: req.botId, instruction: req.instruction,
      parentTaskId: ctx.taskId, dispatchSource: 'bot', delegatorBotId: owner })) });
  const req = { workerBotId: 'worker', objective: 'arithmetic', instruction: 'implement', criteria: ['actual tests pass'], maxRounds: 3,
    checks: [{ kind: 'node-test', file: 'test.cjs', timeoutMs: 2000 }] };
  assert.throws(() => service.start(req, 'supervisor', { approvalId: 'no-contract', runId: 'run' }), /预览/);
  const contract = service.preview(req, 'supervisor');
  const m = service.start(req, 'supervisor', { approvalId: 'approved', runId: 'run', supervisionContract: contract });
  for (let n = 0; n < 1000 && service.get(m.id).status === 'active'; n++) await new Promise(r => setTimeout(r, 10));
  assert.equal(service.get(m.id).status, 'complete', service.get(m.id).reason);
  assert.deepEqual(stages, [[1,'worker'],[2,'worker'],[2,'complete']]);
  assert.equal(calls.length, 4); assert.equal(service.get(m.id).checksResult[0].summary.passed, 1);
});
test('tool approval shows host-frozen command and passes the exact contract only through internal context', async () => {
  const { runToolLoop } = require('../src/tools');
  const req = { workerBotId: 'worker', objective: 'verify', instruction: 'implement', criteria: ['test'], checks: [{ kind: 'node-test', file: 'test.cjs' }] };
  const contract = { version: 1, cwd: '/approved/work', node: { path: '/approved/node', version: 'v24.1.0', sha256: 'hash' }, repeat: 'each-round-and-before-completion', checks: [{ argv: ['--test','/approved/work/test.cjs'] }] };
  let step = 0, approval, received;
  await runToolLoop({ messages: [{ role: 'user', content: 'run' }], context: { runId: 'run' },
    callModel: async () => step++ === 0 ? { message: { role: 'assistant', tool_calls: [{ id: 'call', type: 'function', function: { name: 'supervision_start', arguments: JSON.stringify(req) } }] } } : { message: { role: 'assistant', content: 'done' } },
    deps: { supervisionPreview: () => contract, supervisionStart: (args, ctx) => { received = { args, ctx }; return { id: 'mission' }; } },
    approve: async detail => { approval = detail; return { ok: true, approvalId: 'approved' }; } });
  assert.deepEqual(approval.args.hostVerification, contract); assert(approval.desc.includes('/approved/node'));
  assert.deepEqual(received.ctx.supervisionContract, contract); assert.deepEqual(received.args, req); assert.equal(received.ctx.approvalId, 'approved');
});
test('host bounds real output and rejects missing evidence during freshness checks', async t => {
  const f = fixture(t); f.write("require('node:test')('noise',()=>process.stdout.write('x'.repeat(2*1024*1024)));");
  let [r] = await f.engine.run(f.mission('node-test'), { stage: 'worker' });
  assert.equal(r.ok, false); assert.equal(r.error, 'CHECK_OUTPUT_LIMIT');
  f.write('const x = 1;'); const m = f.mission('node-check');
  [r] = await f.engine.run(m, { stage: 'worker' }); assert(f.engine.fresh(m, [r]));
  fs.unlinkSync(r.receiptFile); assert.equal(f.engine.fresh(m, [r]), false);
});
