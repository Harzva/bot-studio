'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { BotActivityHost, activityId, captureMetadata } = require('../src/bot-activity-host');
const { BotActivityLedger } = require('../src/bot-activity-ledger');
const { BotCallStats } = require('../src/bot-call-stats');
const { emptyAccounting } = require('../src/usage-accounting');
const input = { bot: { id: 'bot' }, source: 'chat', runId: 'run_1' };
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'activity-host-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let clock = 2000;
  const ledger = new BotActivityLedger({ dir, now: () => clock });
  return { dir, ledger, tick: () => clock++, host: new BotActivityHost({ ledger, hostId: 'desktop', now: () => clock }) };
}

test('successful asynchronous work returns original value with durable metadata and no legacy write', async t => {
  const f = fixture(t), old = new BotCallStats({ dir: f.dir, now: () => 100 });
  old.record('bot', 'chat'); const file = path.join(f.dir, 'bot-call-stats.json'), before = fs.readFileSync(file);
  const result = { text: 'PRIVATE output', usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 } };
  assert.equal(await f.host.run(input, async () => { f.tick(); return result; }), result);
  const snapshot = f.ledger.snapshot(); assert.equal(snapshot.records.length, 1);
  assert.equal(snapshot.records[0].status, 'done'); assert.equal(snapshot.records[0].completionStatus, 'unknown');
  assert.equal(snapshot.records[0].accounting.tokens.total.value, 6);
  assert(!JSON.stringify(snapshot).includes('PRIVATE'));
  assert.deepEqual(fs.readFileSync(file), before);
});

test('failed telemetry never changes, retries or prevents synchronous and asynchronous user work', async () => {
  for (const asynchronous of [false, true]) {
    let starts = 0, executions = 0;
    const host = new BotActivityHost({ hostId: 'desktop', ledger: {
      begin() { starts++; if (asynchronous) return Promise.reject(Error('storage')); throw Error('storage'); },
      finish() { throw Error('must not finish absent start'); }
    } });
    assert.equal(await host.run(input, () => { executions++; return 17; }), 17);
    assert.equal(starts, 1); assert.equal(executions, 1);
    const error = Error('original work failure');
    await assert.rejects(host.run(input, () => { throw error; }), e => e === error);
  }
});

test('finish failure does not replace original execution error or replay work', async () => {
  let executions = 0;
  const host = new BotActivityHost({ hostId: 'desktop', ledger: { begin: meta => meta.id, finish: async () => { throw Error('disk'); } } });
  const error = Error('exact failure');
  await assert.rejects(host.run(input, () => { executions++; throw error; }), e => e === error);
  assert.equal(executions, 1);
});

test('captured scope excludes arbitrary fields and rejects mismatched space attribution', () => {
  const bot = { id: 'bot', orgSpaceId: 'original', workspaceInstanceId: 'instance_0a604dcb-ad05-4cda-aaba-1d9f720c48b8', workspaceInstanceRevision: 2,
    messages: ['PRIVATE'], persona: 'PRIVATE', apiKey: 'PRIVATE' };
  const meta = captureMetadata({ ...input, bot, spaceId: 'original', threadId: 'thread', task: { id: 'task', dispatchSource: 'bot', delegatorBotId: 'lead', instanceId: 'WRONG_EXECUTION_INSTANCE' } }, 'desktop', 1);
  assert.equal(meta.workspaceInstanceId, bot.workspaceInstanceId); assert.equal(meta.delegatorBotId, 'lead');
  assert(!JSON.stringify(meta).includes('PRIVATE')); assert(!JSON.stringify(meta).includes('WRONG'));
  assert.equal(captureMetadata({ ...input, bot, spaceId: 'other' }, 'desktop', 1).workspaceInstanceId, undefined);
  assert.equal(captureMetadata({ ...input, bot: { id: 'bot' }, spaceId: 'original' }, 'desktop', 1).spaceId, undefined);
});

test('game requests are separate from invocations and participant run keys do not collide', async t => {
  const f = fixture(t);
  await f.host.run({ ...input, source: 'game-model', kind: 'model-request' }, () => ({}));
  assert.equal(f.ledger.snapshot().records[0].kind, 'model-request');
  assert.notEqual(activityId('desktop', 'meeting', 'meeting_run:bot1'), activityId('desktop', 'meeting', 'meeting_run:bot2'));
  assert.notEqual(activityId('desktop', 'chat', 'same'), activityId('desktop', 'task', 'same'));
});

test('empty audit accounting cannot hide actual response usage; unknown cost remains missing', async t => {
  const f = fixture(t); f.host.usageForRun = () => ({ accounting: emptyAccounting() });
  await f.host.run(input, () => ({ usage: { input_tokens: 3 } }));
  const a = f.ledger.snapshot().records[0].accounting;
  assert.equal(a.tokens.input.value, 3); assert.equal(a.tokens.output.value, null); assert.equal(a.cost.known, 0);
});

test('cancellation and uncertain result are distinct and no business success is invented', async t => {
  const f = fixture(t), controller = new AbortController();
  await f.host.run({ ...input, signal: controller.signal }, () => { controller.abort(); return {}; });
  assert.equal(f.ledger.snapshot().records[0].status, 'canceled');
  const error = Object.assign(Error('not saved'), { code: 'EXECUTOR_RESULT_SAVE_FAILED' });
  await assert.rejects(f.host.run({ ...input, runId: 'run_2' }, () => { throw error; }), e => e === error);
  assert.equal(f.ledger.snapshot().records[1].status, 'unknown');
});

test('finish reports durable success as boolean and preserves false/unknown outcomes without retry', async t => {
  const f = fixture(t), id = await f.host.begin(input);
  assert.equal(await f.host.finish(id, input, { status: 'done', completionStatus: 'unknown' }), true);
  assert.equal(f.ledger.snapshot().records[0].status, 'done');
  for (const outcome of [false, null, undefined]) {
    let calls = 0;
    const host = new BotActivityHost({ hostId: 'desktop', ledger: { async finish() { calls++; return outcome; } } });
    assert.equal(await host.finish('id', input, { status: 'done' }), false); assert.equal(calls, 1);
  }
});
