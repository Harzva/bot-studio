'use strict';

// Independent regressions for the passive business-health observer. Real
// host, history and ledger; only ledger acknowledgement timing is controlled.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { BotActivityHost } = require('../src/bot-activity-host');
const { BotActivityLedger } = require('../src/bot-activity-ledger');
const { openBotHealthHistory } = require('../src/bot-health-history');
const { createHealthTrafficObserver } = require('../src/bot-health-traffic');
const { identityOf } = require('../src/bot-health-center');

const digest = text => crypto.createHash('sha256').update(text).digest('hex');

function fixture(t, { delayedBegin = false, failFinish = false, failBegin = null } = {}) {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'health-traffic-independent-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let clock = Date.now() - 1000;
  let identity = 'original';
  const ledger = new BotActivityLedger({ dir, now: () => clock });
  const history = openBotHealthHistory(dir, { now: () => clock + 1 });
  const gates = [];
  const lookups = { describe: 0, owner: 0 };
  const identityValue = () => ({ providerId: 'fixture-provider', model: identity,
    baseUrl: 'https://fixture.invalid/v1', apiKey: 'isolated-fixture-key' });
  const observer = createHealthTrafficObserver({ describe: () => { lookups.describe++; return { identity: identityValue() }; },
    captureOwner: () => { lookups.owner++; return { layerIdentityKeys: { harness: digest('harness-' + identity), binding: digest('binding-' + identity) } }; },
    history, now: () => clock });
  let fail = failFinish;
  let beginFailure = failBegin;
  const adapter = {
    begin(meta) {
      if (beginFailure) {
        const mode = beginFailure; beginFailure = null;
        if (mode === 'throw') throw new Error('isolated ledger begin failure');
        return false;
      }
      const result = ledger.begin(meta);
      // The write really happened; defer only its acknowledgement. Repeated
      // begin uses the production ledger's identity/duplicate semantics.
      return delayedBegin ? new Promise(resolve => gates.push(() => resolve(result))) : result;
    },
    finish(id, patch) {
      if (fail) { fail = false; throw new Error('isolated ledger failure before commit'); }
      return ledger.finish(id, patch);
    },
  };
  const host = new BotActivityHost({ ledger: adapter, hostId: 'desktop', now: () => clock, observer });
  const input = { bot: { id: 'independent_bot', executionLocation: 'local' }, source: 'chat',
    runId: 'independent_run', kind: 'invocation', startedAt: clock };
  return { host, ledger, history, input, gates, lookups,
    replaceIdentity() { identity = 'replacement'; },
    advance() { clock += 25; },
    modelKey() { return identityOf(identityValue()); },
    events(layer) { return history.stream(input.bot.id, layer, { source: 'traffic' }); },
  };
}

test('repeated begin never replaces the first captured execution identity', async t => {
  const f = fixture(t);
  const id = await f.host.begin(f.input);
  f.replaceIdentity();
  assert.equal(await f.host.begin(f.input), id, 'real ledger recognizes identical metadata');
  f.advance();
  assert.equal(await f.host.finish(id, f.input, { status: 'done' }), true);
  assert.deepEqual(f.events('harness').map(e => e.modelIdentityKey), [digest('harness-original')]);
});

test('concurrent begin acknowledgements cannot replace the earliest capture', async t => {
  const f = fixture(t, { delayedBegin: true });
  const first = f.host.begin(f.input);
  f.replaceIdentity();
  const duplicate = f.host.begin(f.input);
  assert.equal(f.gates.length, 2);
  f.gates[0]();
  const id = await first;
  f.gates[1]();
  assert.equal(await duplicate, id);
  f.advance();
  assert.equal(await f.host.finish(id, f.input, { status: 'done' }), true);
  assert.deepEqual(f.events('harness').map(e => e.modelIdentityKey), [digest('harness-original')]);
});

test('a late duplicate begin acknowledgement cannot resurrect a consumed capture', async t => {
  const f = fixture(t, { delayedBegin: true });
  const first = f.host.begin(f.input);
  f.replaceIdentity();
  const late = f.host.begin(f.input);
  f.gates[0]();
  const id = await first;
  f.advance();
  assert.equal(await f.host.finish(id, f.input, { status: 'done' }), true);
  f.gates[1]();
  assert.equal(await late, id);
  // Same clock and terminal patch: the real ledger accepts the replay.
  assert.equal(await f.host.finish(id, f.input, { status: 'done' }), true);
  assert.deepEqual(f.events('harness').map(e => e.modelIdentityKey), [digest('harness-original')]);
});

test('begin after a terminal replay never emits a second identity-scoped observation', async t => {
  const f = fixture(t);
  const id = await f.host.begin(f.input);
  f.advance();
  assert.equal(await f.host.finish(id, f.input, { status: 'done' }), true);
  f.replaceIdentity();
  assert.equal(await f.host.begin(f.input), id);
  assert.equal(await f.host.finish(id, f.input, { status: 'done' }), true);
  assert.deepEqual(f.events('harness').map(e => e.modelIdentityKey), [digest('harness-original')]);
  assert.equal(f.ledger.snapshot().records.length, 1);
});

test('changing invocation kind at finish cannot fabricate a successful model sample', async t => {
  const f = fixture(t);
  const id = await f.host.begin(f.input);
  f.input.kind = 'model-request';
  f.advance();
  assert.equal(await f.host.finish(id, f.input, { status: 'done' }), true);
  assert.equal(f.events('harness').length, 1);
  assert.equal(f.events('model').length, 0);
});

test('a captured model-request remains such when its finish input is changed', async t => {
  const f = fixture(t);
  f.input.kind = 'model-request';
  const key = f.modelKey();
  const id = await f.host.begin(f.input);
  f.input.kind = 'invocation';
  f.replaceIdentity();
  f.advance();
  assert.equal(await f.host.finish(id, f.input, { status: 'done' }), true);
  const events = f.events('model');
  assert.equal(events.length, 1);
  assert.equal(events[0].modelIdentityKey, key);
  assert.equal(events[0].status, 'ok');
});

test('generic tool failure remains an execution event with unknown Harness health', async t => {
  const f = fixture(t);
  const failure = Object.assign(new Error('private tool error must not be retained'), { code: 'TOOL_FAILED' });
  let calls = 0;
  await assert.rejects(f.host.run(f.input, async () => { calls++; f.advance(); throw failure; }), e => e === failure);
  assert.equal(calls, 1);
  const events = f.events('harness');
  assert.equal(events.length, 1);
  assert.equal(events[0].status, 'unknown');
  assert.equal(events[0].errorClass, 'execution_failed');
  assert.equal(events[0].latencyMs, null);
  assert.equal(f.events('model').length, 0);
  assert.equal(f.ledger.snapshot().records[0].status, 'failed');
});

test('ledger failure consumes the observation and a later replay cannot manufacture completion', async t => {
  const f = fixture(t, { failFinish: true });
  const id = await f.host.begin(f.input);
  f.advance();
  assert.equal(await f.host.finish(id, f.input, { status: 'done' }), false);
  f.replaceIdentity();
  assert.equal(await f.host.begin(f.input), id);
  assert.equal(await f.host.finish(id, f.input, { status: 'done' }), true);
  assert.equal(f.events('harness').length, 0);
  assert.equal(f.events('model').length, 0);
});

test('unproven remote, organization and thread scopes skip observation before personal-owner lookup', async t => {
  const cases = [
    ['node', f => { f.input.bot.executionLocation = 'node'; }],
    ['remote', f => { f.input.bot.executionLocation = 'remote'; }],
    ['unknown location', f => { f.input.bot.executionLocation = 'unrecognized-host'; }],
    ['organization Bot', f => { f.input.bot.orgSpaceId = 'org_1'; }],
    ['workspace instance', f => { f.input.bot.workspaceInstanceId = 'instance_123'; }],
    ['space scope', f => { f.input.spaceId = 'org_1'; }],
    ['thread scope', f => { f.input.threadId = 'thread_1'; }],
    ['meeting source', f => { f.input.source = 'meeting'; }],
  ];
  const unexpected = [];
  for (const [label, arrange] of cases) {
    const f = fixture(t); arrange(f);
    let executions = 0;
    assert.equal(await f.host.run(f.input, async () => { executions++; f.advance(); return 'business-result'; }), 'business-result');
    assert.equal(executions, 1, label + ' business still runs once');
    assert.equal(f.ledger.snapshot().records.length, 1, label + ' remains in the activity ledger');
    if (f.lookups.describe || f.lookups.owner || f.events('harness').length || f.events('model').length) unexpected.push(label);
  }
  assert.deepEqual(unexpected, [], 'unsupported scope must not look up the personal owner or write health');
});

test('failed initial begin by false or throw never revives its capture on a later accepted replay', async t => {
  for (const mode of ['false', 'throw']) {
    const f = fixture(t, { failBegin: mode });
    assert.equal(await f.host.begin(f.input), null, mode + ' initial admission');
    assert.equal(f.ledger.snapshot().records.length, 0);
    assert.equal(f.events('harness').length, 0);
    f.replaceIdentity();
    const id = await f.host.begin(f.input);
    assert.ok(id, mode + ' later activity ledger admission');
    f.advance();
    assert.equal(await f.host.finish(id, f.input, { status: 'done' }), true);
    assert.equal(f.ledger.snapshot().records[0].status, 'done');
    assert.equal(f.events('harness').length, 0, mode + ' must not revive first capture');
    assert.equal(f.events('model').length, 0);
  }
});
