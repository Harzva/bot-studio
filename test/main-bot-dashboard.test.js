'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { buildBotDashboard } = require('../src/bot-dashboard');
const { BotCallStats } = require('../src/bot-call-stats');
const { readExistingDashboardOrganization } = require('../src/bot-dashboard-host');
const { validBotId } = require('../src/persistence');
const lifecycle = fs.readFileSync(path.join(__dirname, '../src/main-domains/window-lifecycle.js'), 'utf8');
const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');

test('actual dashboard IPC reads existing metadata without opening any organization or agent runtime', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-dashboard-ipc-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const state = { primaryBotId: 'brain', bots: [{ id: 'brain', name: 'CEO', messages: [{ text: 'PRIVATE_CHAT' }], persona: 'PRIVATE_PERSONA' }] };
  const before = JSON.stringify(state), initial = fs.readdirSync(dir);
  let handler, reads = 0;
  require('../src/main-domains/ipc-workspace').registerWorkspaceIpc({
    handle(name, fn) { if (name === 'bot-dashboard:snapshot') { assert.equal(handler, undefined); handler = fn; } },
    buildBotDashboard, readExistingDashboardOrganization, currentState: state,
    botCallStats: new BotCallStats({ dir }),
    botActivityLedger: null,
    app: { getPath(name) { assert.equal(name, 'userData'); return dir; } },
    workbenchTasks() { reads++; return []; },
    getOrgWorkspaceService() { throw new Error('Dashboard must not initialize the organization'); },
    agentWorkspace: { snapshot() { throw new Error('Dashboard must not scan or initialize Agent workspace'); } }
  });
  for (let i = 0; i < 3; i++) {
    const result = await handler(null, { botId: 'brain' });
    assert.equal(result.ok, true); assert.equal(result.view, 'ceo');
    assert.equal(result.summary.invocations, null);
    assert.equal(result.organization.status, 'uninitialized');
    assert(!JSON.stringify(result).includes('PRIVATE_'));
  }
  assert.equal(reads, 3);
  assert.equal(JSON.stringify(state), before);
  assert.deepEqual(fs.readdirSync(dir), initial);
});

test('actual observation helper preserves work when storage fails and freezes legacy counts', async () => {
  const start = source.indexOf('function withBotActivity('), end = source.indexOf('\nfunction settleTaskActivity(', start);
  assert(start >= 0 && end > start);
  const { BotActivityHost } = require('../src/bot-activity-host');
  let executions = 0;
  const context = { botActivityHost: new BotActivityHost({ hostId:'desktop', ledger:{begin(){throw Error('disk');}} }),
    botCallStats: { record(){ throw Error('Legacy must stay frozen'); } } };
  vm.runInNewContext(source.slice(start, end) + '\nthis.record = withBotActivity;', context);
  assert.equal(await context.record({bot:{id:'brain'},source:'chat',runId:'run'},()=>{executions++;return 7;}),7);
  assert.equal(executions,1);
  context.botActivityHost=null;
  assert.equal(context.record({},()=>8),8);
  assert(!source.includes('botCallStats.record('));
});

test('archive requires stopped statistics worker and durable uncertainty; disk repair may retry only the marker', async () => {
  const start=source.indexOf('async function closeBotActivityForArchive('), end=source.indexOf('\nconst AGUI_PUSH_TYPES =',start);
  assert(start>=0&&end>start);
  const context={botActivityLedger:null}; vm.runInNewContext(source.slice(start,end)+'\nthis.closeActivity=closeBotActivityForArchive;',context);
  await context.closeActivity();
  for(const result of [
    {started:true,exitCode:0,flushed:true},
    {started:false,flushed:true},
    {started:true,exitCode:1,flushed:false,unknownWrite:false},
    {started:true,exitCode:1,flushed:false,unknownWrite:true,faultPersistence:{status:'persisted'}}
  ]) {context.botActivityLedger={async close(){return result;}};assert.equal(await context.closeActivity(),result);}
  for(const result of [
    {started:true,exitCode:null,flushed:true},
    {started:true,exitCode:0,flushed:false,unknownWrite:true,faultPersistence:{status:'unavailable'}}
  ]) {context.botActivityLedger={async close(){return result;}};await assert.rejects(context.closeActivity(),{code:'BOT_ACTIVITY_CLOSE_UNCONFIRMED'});}
  const closePosition=lifecycle.indexOf('await mainCtx.closeBotActivityForArchive();');
  assert(closePosition >= 0);
  assert(closePosition<lifecycle.indexOf('await mainCtx.archiveUnifiedProfileOnClose(',closePosition));
});

function taskActivityFixture(t, options = {}) {
  const { BotActivityHost } = require('../src/bot-activity-host');
  const { BotActivityLedger } = require('../src/bot-activity-ledger');
  const { buildBotActivity } = require('../src/bot-activity-query');
  const crypto = require('node:crypto');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-activity-main-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = Date.UTC(2026, 9, 30, 12), ledger = new BotActivityLedger({ dir, now: () => now + 1000 });
  let finishes = 0;
  const host = new BotActivityHost({ hostId: 'desktop', now: () => now + 1000, ledger: {
    begin: meta => ledger.begin(meta), async finish(id, patch) { finishes++; return options.finish ? options.finish(id, patch, ledger) : ledger.finish(id, patch); }
  } });
  const entries = new Map(), context = { crypto, botActivityHost: host, taskActivityEntries: entries, botById: id => ({ id }) };
  const start = source.indexOf('async function beginTaskActivity('), end = source.indexOf('\nasync function closeBotActivityForArchive(', start);
  assert(start >= 0 && end > start); vm.runInNewContext(source.slice(start, end), context);
  const task = (patch = {}) => ({ id: 'same-task', botId: 'worker', runId: 'same-task', startedAt: now,
    dispatchSource: 'bot', delegatorBotId: 'lead', status: 'running', ...patch });
  return { context, entries, ledger, task, now, get finishes() { return finishes; },
    async begin(task) { return context.beginTaskActivity(task, { signal: new AbortController().signal }); },
    settle(task) { return context.settleTaskActivity(task); },
    query() { return buildBotActivity(ledger.snapshot(), { range: 'today', timeZone: 'UTC' }, { now: now + 1000, botIds: ['worker'], bots: [{ id: 'worker' }, { id: 'lead' }], selectedBotId: 'worker' }); }
  };
}

test('actual task observer ignores progress and keeps returned execution separate from unknown business/delivery results', async t => {
  const f = taskActivityFixture(t), task = f.task(), controller = new AbortController();
  await f.context.beginTaskActivity(task, { signal: controller.signal });
  await f.settle(task); await f.settle({ ...task, status: 'queued' });
  assert.equal(f.finishes, 0); assert.equal(f.ledger.snapshot().records[0].status, undefined);
  controller.abort(); // A late cancellation cannot overwrite TaskBoard's returned execution.
  const final = { ...task, status: 'done', completionStatus: 'unknown', resultPending: true, resultError: 'delivery failed' };
  await f.settle(final); await f.settle(final);
  assert.equal(f.finishes, 1); assert.equal(f.entries.size, 0);
  const record = f.ledger.snapshot().records[0]; assert.equal(record.status, 'done'); assert.equal(record.completionStatus, 'unknown');
  const result = f.query(); assert.equal(result.summary.completed, 1); assert.equal(result.summary.active, 0);
  assert.equal(result.partners[0].completed, 1); assert.equal(result.partners[0].completionUnknown, 1);
});

test('actual runner attempt helper distinguishes same task/run ID in same millisecond while collaboration deduplicates', async t => {
  const f = taskActivityFixture(t), first = f.task(); const firstEntry = await f.begin(first);
  assert.equal(await f.context.botActivityHost.begin(firstEntry.input), firstEntry.id, 'same captured attempt replay is idempotent');
  assert.equal(f.ledger.snapshot().records.length, 1);
  await f.settle({ ...first, status: 'done', completionStatus: 'unknown' });
  const second = f.task(); const secondEntry = await f.begin(second);
  assert.notEqual(firstEntry.input.runId, secondEntry.input.runId); assert.notEqual(firstEntry.id, secondEntry.id);
  assert.equal(firstEntry.input.usageRunId, secondEntry.input.usageRunId);
  await f.settle({ ...second, status: 'done', completionStatus: 'confirmed' });
  const result = f.query(); assert.equal(result.summary.invocations, 2); assert.equal(result.summary.completed, 2);
  assert.equal(result.partners[0].taskCount, 1); assert.equal(result.partners[0].incoming, 1);
  assert.equal(f.ledger.snapshot().records.length, 2);
  const runnerStart = lifecycle.indexOf('runner: async (task, ctx) => {');
  const abortCheck = lifecycle.indexOf('if (ctx.signal.aborted)', runnerStart);
  assert(runnerStart >= 0 && abortCheck > runnerStart);
  assert(lifecycle.slice(runnerStart, abortCheck).includes('await mainCtx.beginTaskActivity(task, ctx);'));
});

test('late old timestamps cannot finish a new task entry and late acknowledged writes cannot delete its replacement', async t => {
  let resolveFirst;
  const f = taskActivityFixture(t, { finish: (id, patch, ledger) => new Promise(resolve => { resolveFirst = () => resolve(ledger.finish(id, patch)); }) });
  const old = f.task({ startedAt: f.now - 10 }); await f.begin(old);
  const pending = f.settle({ ...old, status: 'done' });
  const current = f.task(); const replacement = await f.begin(current);
  await f.settle({ ...old, status: 'done' }); assert.equal(f.finishes, 1);
  resolveFirst(); await pending;
  assert.equal(f.entries.get(current.id), replacement); assert.equal(replacement.settlement, null);
  assert.equal(f.ledger.snapshot().records.find(r => r.id === replacement.id).status, undefined);
});

test('unknown settlement is retained and repeated final notifications never retry its uncertain write', async t => {
  const f = taskActivityFixture(t, { finish: async () => { throw Error('uncertain worker acknowledgement'); } });
  const task = f.task(), entry = await f.begin(task), final = { ...task, status: 'failed', completionStatus: 'unmet' };
  await Promise.all([f.settle(final), f.settle(final)]); await f.settle(final);
  assert.equal(f.finishes, 1); assert.equal(f.entries.get(task.id), entry); assert.equal(entry.settlement, 'unknown');
});

test('task execution terminal statuses remain authoritative regardless of result delivery flags', async t => {
  const f = taskActivityFixture(t);
  for (const status of ['done', 'failed', 'canceled', 'interrupted', 'unknown']) {
    const task = f.task({ id: 'task_' + status }); await f.begin(task);
    await f.settle({ ...task, status, resultPending: true, resultError: 'delivery error', completionStatus: 'unmet' });
  }
  assert.deepEqual(f.ledger.snapshot().records.map(r => r.status), ['done', 'failed', 'canceled', 'interrupted', 'unknown']);
  assert(f.ledger.snapshot().records.every(r => r.completionStatus === 'unmet'));
  assert.equal(f.entries.size, 0);
});
