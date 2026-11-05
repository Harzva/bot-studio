'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { runLeasedHumanTeamJob } = require('../src/human-team-leased-executor');
const protocol = require('../src/human-team-execution-protocol');

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
function bounded(promise, ms = 2000) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(Error('fixture timed out')), ms); })]).finally(() => clearTimeout(timer));
}
function fixture(options = {}) {
  const job = { protocol: 2, teamId: 'team', deviceId: 'device', runId: 'run', claimNonce: 'nonce', epoch: 3, ...options.job };
  const calls = [], events = [], outer = new AbortController();
  const state = { invoked: 0, current: true, signal: null };
  const receipt = extra => ({ ok: true, protocol: 2, runId: job.runId, epoch: job.epoch, leaseMs: 150, ...extra });
  const claim = () => ({ teamId: 'team', deviceId: 'device', runId: 'run', claimNonce: 'nonce', epoch: 3 });
  const request = async (action, payload, { signal }) => {
    calls.push({ action, payload, signal }); events.push(action);
    assert.ok(signal instanceof AbortSignal);
    if (options.request) return options.request(action, payload, { signal }, { receipt, state, events, calls, outer });
    return action === 'authorizeAI' || action === 'renewAI' ? receipt() : { ok: true };
  };
  const run = async ({ signal }) => {
    state.invoked++; state.signal = signal; events.push('run');
    return options.run ? options.run({ signal }, { state, events, calls, outer }) : 'safe reply';
  };
  const start = extra => runLeasedHumanTeamJob({ job, teamId: 'team', deviceId: 'device', request, run, signal: outer.signal,
    assertCurrent: () => { if (!state.current) throw Error('private identity details'); }, ...extra });
  return { job, calls, events, outer, state, receipt, claim, start };
}

test('wire protocol v2 constants remain bounded and production renewal cadence is 1000 ms', () => {
  assert.equal(protocol.version, 2); assert.equal(protocol.maxLeaseMs, 5000); assert.equal(protocol.renewIntervalMs, 1000);
});

test('rejects legacy or incomplete/mismatched claim before any provider or network call', async () => {
  for (const job of [{ protocol: 1 }, { protocol: undefined }, { deviceId: 'other' }, { teamId: 'other' },
    { runId: '' }, { claimNonce: '' }, { epoch: undefined }, { epoch: -1 }, { epoch: Infinity }, { epoch: 0.5 }]) {
    const f = fixture({ job }); const result = await f.start();
    assert.equal(result.ok, false); assert.equal(result.invoked, false); assert.equal(result.cancelled, true);
    assert.equal(f.state.invoked, 0); assert.deepEqual(f.calls, []);
  }
});

test('authorization denial causes zero model calls and acknowledges only local non-start', async () => {
  const f = fixture({ request: action => action === 'authorizeAI' ? { ok: false, code: 'secret-server-details' } : { ok: true } });
  assert.deepEqual(await f.start(), { ok: false, invoked: false, cancelled: true, reason: 'HT_AI_AUTHORIZATION_DENIED' });
  assert.equal(f.state.invoked, 0); assert.deepEqual(f.events, ['authorizeAI', 'ackAIStopped']);
  assert.deepEqual(f.calls[1].payload, { ...f.claim(), reason: 'HT_AI_AUTHORIZATION_DENIED' });
});

test('normal completion invokes once and sends fresh final renewal before publication', async () => {
  const f = fixture();
  assert.deepEqual(await f.start(), { ok: true, invoked: true, cancelled: false });
  assert.equal(f.state.invoked, 1); assert.deepEqual(f.events, ['authorizeAI', 'run', 'renewAI', 'completeAI']);
  for (const call of f.calls) assert.deepEqual(call.payload, { ...f.claim(), ...(call.action === 'completeAI' ? { text: 'safe reply' } : {}) });
  assert.equal(f.state.signal.aborted, false);
  await delay(170);
  assert.deepEqual(f.events, ['authorizeAI', 'run', 'renewAI', 'completeAI']);
  assert.equal(f.state.signal.aborted, false, 'no expiry or renewal timer survives successful completion');
});

test('a live provider failure publishes only fixed failure status and never provider error text', async () => {
  const f = fixture({ run: () => { throw Error('credential private context'); } });
  assert.deepEqual(await f.start(), { ok: false, invoked: true, cancelled: false, reason: 'HT_MODEL_FAILED' });
  assert.deepEqual(f.calls.at(-1).payload, { ...f.claim(), error: true });
  assert.equal(JSON.stringify(f.calls).includes('credential'), false);
  assert.equal(f.calls.some(c => c.action === 'ackAIStopped'), false);
});

test('server-shaped failed completion records model failure without falsely asking for a stop ACK', async () => {
  for (const [modelFailed, status, accepted] of [[true, 'failed', true], [false, 'failed', false], [true, 'cancelled', false]]) {
    const f = fixture({
      request: (action, payload, opts, { receipt }) => action === 'authorizeAI' || action === 'renewAI' ? receipt() : action === 'completeAI' ? { ok: false, status } : { ok: true },
      run: () => { if (modelFailed) throw Error('provider secret'); return 'safe reply'; }
    });
    const result = await f.start();
    assert.equal(result.cancelled, !accepted);
    assert.equal(result.reason, accepted ? 'HT_MODEL_FAILED' : 'HT_AI_COMPLETE_REJECTED');
    assert.equal(f.calls.some(c => c.action === 'ackAIStopped'), !accepted);
  }
});

test('renewal rejection aborts original signal but ACK waits for actual promise settlement', async () => {
  const aborted = deferred(), release = deferred();
  const f = fixture({
    request: (action, payload, opts, { receipt }) => action === 'authorizeAI' ? receipt() : action === 'renewAI' ? { ok: false } : { ok: true },
    run: async ({ signal }, { events }) => { signal.addEventListener('abort', () => { events.push('aborted'); aborted.resolve(); }, { once: true }); await release.promise; events.push('provider-settled'); return 'late'; }
  });
  const pending = f.start(); let settled = false; pending.then(() => { settled = true; });
  await bounded(aborted.promise);
  assert.equal(f.state.signal.aborted, true); await delay(20);
  assert.equal(settled, false); assert.equal(f.calls.some(c => c.action === 'ackAIStopped'), false);
  release.resolve();
  assert.deepEqual(await bounded(pending), { ok: false, invoked: true, cancelled: true, reason: 'HT_AI_LEASE_REVOKED' });
  assert.ok(f.events.indexOf('provider-settled') < f.events.indexOf('ackAIStopped'));
  assert.equal(f.calls.some(c => c.action === 'completeAI'), false);
});

test('a hanging renewal expires the preceding lease; its late success cannot revive or publish', async () => {
  const hanging = deferred(), renewalSent = deferred(), aborted = deferred(), release = deferred();
  let renewSignal;
  const f = fixture({
    request: (action, payload, { signal }, { receipt }) => {
      if (action === 'authorizeAI') return receipt();
      if (action === 'renewAI') { renewSignal = signal; renewalSent.resolve(); return hanging.promise; }
      return { ok: true };
    },
    run: async ({ signal }) => { signal.addEventListener('abort', () => aborted.resolve(), { once: true }); await release.promise; return 'late result'; }
  });
  const pending = f.start();
  await bounded(renewalSent.promise); await bounded(aborted.promise);
  assert.equal(f.state.signal.aborted, true); assert.equal(renewSignal.aborted, true);
  assert.equal(f.calls.some(c => c.action === 'ackAIStopped'), false);
  hanging.resolve(f.receipt()); await delay(10);
  assert.equal(f.state.signal.aborted, true); release.resolve();
  assert.deepEqual(await bounded(pending), { ok: false, invoked: true, cancelled: true, reason: 'HT_AI_LEASE_EXPIRED' });
  assert.equal(f.calls.filter(c => c.action === 'renewAI').length, 1);
  assert.equal(f.calls.some(c => c.action === 'completeAI'), false);
});

test('run ignoring cancellation stays pending without stop ACK until real promise settles', async () => {
  const started = deferred(), release = deferred();
  const f = fixture({ run: async () => { started.resolve(); await release.promise; throw Error('late provider failure'); } });
  let settled = false; const pending = f.start().then(value => { settled = true; return value; });
  await bounded(started.promise); f.outer.abort(); await delay(30);
  assert.equal(f.state.signal.aborted, true); assert.equal(settled, false);
  assert.equal(f.calls.some(c => c.action === 'ackAIStopped' || c.action === 'completeAI'), false);
  release.resolve(); const result = await bounded(pending);
  assert.deepEqual(result, { ok: false, invoked: true, cancelled: true, reason: 'HT_AI_CANCELLED' });
  assert.equal(f.calls.at(-1).action, 'ackAIStopped');
});

test('a changed outer identity while the provider is active aborts before another renewal or publication', async () => {
  const started = deferred(), aborted = deferred(), release = deferred();
  const f = fixture({ run: async ({ signal }) => {
    started.resolve(); signal.addEventListener('abort', () => aborted.resolve(), { once: true });
    await release.promise; return 'discard old identity';
  } });
  const pending = f.start(); await bounded(started.promise); f.state.current = false;
  await bounded(aborted.promise);
  assert.equal(f.calls.some(c => c.action === 'renewAI' || c.action === 'ackAIStopped'), false);
  release.resolve(); assert.equal((await bounded(pending)).reason, 'HT_AI_CONTEXT_CHANGED');
  assert.equal(f.calls.some(c => c.action === 'completeAI'), false);
});

test('successful periodic renewals retain one invocation and final renewal follows the active request', async () => {
  const started = deferred(), periodicSent = deferred(), periodicReply = deferred(), release = deferred();
  let renewCount = 0;
  const f = fixture({
    request: (action, payload, opts, { receipt }) => {
      if (action === 'authorizeAI') return receipt();
      if (action === 'renewAI') {
        renewCount++;
        if (renewCount === 1) { periodicSent.resolve(); return periodicReply.promise; }
        return receipt();
      }
      return { ok: true };
    },
    run: async () => { started.resolve(); await release.promise; return 'once'; }
  });
  const pending = f.start(); await bounded(started.promise); await bounded(periodicSent.promise);
  release.resolve(); await delay(10);
  assert.equal(renewCount, 1); assert.equal(f.calls.some(c => c.action === 'completeAI'), false);
  periodicReply.resolve(f.receipt());
  assert.deepEqual(await bounded(pending), { ok: true, invoked: true, cancelled: false });
  assert.equal(renewCount, 2); assert.equal(f.state.invoked, 1);
  assert.deepEqual(f.events, ['authorizeAI', 'run', 'renewAI', 'renewAI', 'completeAI']);
});

test('a hung completion is aborted by its lease without claiming success or leaking model text in ACK', async () => {
  const completionSent = deferred(), response = deferred(); let completionSignal;
  const f = fixture({ request: (action, payload, { signal }, { receipt }) => {
    if (action === 'authorizeAI' || action === 'renewAI') return receipt();
    if (action === 'completeAI') { completionSignal = signal; completionSent.resolve(); return response.promise; }
    return { ok: true };
  } });
  const pending = f.start(); await bounded(completionSent.promise);
  assert.deepEqual(await bounded(pending), { ok: false, invoked: true, cancelled: true, reason: 'HT_AI_LEASE_EXPIRED' });
  assert.equal(completionSignal.aborted, true);
  assert.deepEqual(f.calls.at(-1).payload, { ...f.claim(), reason: 'HT_AI_LEASE_EXPIRED' });
  response.resolve({ ok: true }); await delay(10);
  assert.equal(f.calls.filter(c => c.action === 'completeAI').length, 1);
});

test('authorization rejects old protocol, wrong run/epoch, infinite or excessive leases', async () => {
  for (const extra of [{ protocol: 1 }, { runId: 'another' }, { epoch: 2 }, { leaseMs: Infinity }, { leaseMs: NaN },
    { leaseMs: 5001 }, { leaseMs: 0 }, { leaseMs: -1 }, { leaseMs: '150' }]) {
    const f = fixture({ request: (action, payload, opts, { receipt }) => action === 'authorizeAI' ? receipt(extra) : { ok: true } });
    assert.deepEqual(await f.start(), { ok: false, invoked: false, cancelled: true, reason: 'HT_AI_LEASE_INVALID' });
    assert.equal(f.state.invoked, 0); assert.equal(f.calls.at(-1).action, 'ackAIStopped');
  }
});

test('renewal epoch mismatch cannot be repaired by reauthorizing the old job', async () => {
  const started = deferred(), release = deferred(), aborted = deferred();
  const f = fixture({
    request: (action, payload, opts, { receipt }) => action === 'authorizeAI' ? receipt() : action === 'renewAI' ? receipt({ epoch: 4 }) : { ok: true },
    run: async ({ signal }) => { started.resolve(); signal.addEventListener('abort', () => aborted.resolve(), { once: true }); await release.promise; return 'old epoch'; }
  });
  const pending = f.start(); await bounded(started.promise); await bounded(aborted.promise); release.resolve();
  assert.equal((await bounded(pending)).reason, 'HT_AI_LEASE_INVALID');
  assert.equal(f.calls.filter(c => c.action === 'authorizeAI').length, 1);
  assert.equal(f.calls.some(c => c.action === 'completeAI'), false);
});

test('outer generation abort during authorize aborts transport and prevents a late authorization from invoking', async () => {
  const sent = deferred(), response = deferred(); let requestSignal;
  const f = fixture({ request: (action, payload, { signal }) => {
    if (action === 'authorizeAI') { requestSignal = signal; sent.resolve(); return response.promise; }
    return { ok: true };
  } });
  const pending = f.start(); await bounded(sent.promise); f.outer.abort();
  const result = await bounded(pending);
  assert.deepEqual(result, { ok: false, invoked: false, cancelled: true, reason: 'HT_AI_CANCELLED' });
  assert.equal(requestSignal.aborted, true); response.resolve(f.receipt()); await delay(10);
  assert.equal(f.state.invoked, 0); assert.equal(f.calls.some(c => c.action === 'completeAI'), false);
});

test('synchronous context fences cover pre-start, authorization response and final completion', async () => {
  for (const where of ['pre-start', 'authorization', 'model', 'final-renew']) {
    const f = fixture({
      request: (action, payload, opts, { receipt, state }) => {
        if (where === 'authorization' && action === 'authorizeAI' || where === 'final-renew' && action === 'renewAI') state.current = false;
        return action === 'authorizeAI' || action === 'renewAI' ? receipt() : { ok: true };
      },
      run: (opts, { state }) => { if (where === 'model') state.current = false; return 'discard'; }
    });
    if (where === 'pre-start') f.state.current = false;
    const result = await f.start(); assert.equal(result.reason, 'HT_AI_CONTEXT_CHANGED');
    assert.equal(f.state.invoked, ['pre-start', 'authorization'].includes(where) ? 0 : 1);
    assert.equal(f.calls.some(c => c.action === 'completeAI'), false);
  }
});

test('async assertion is refused, and claim mutation after authorization cannot invoke', async () => {
  const f = fixture();
  assert.equal((await f.start({ assertCurrent: async () => true })).reason, 'HT_AI_CONTEXT_CHANGED');
  assert.equal(f.state.invoked, 0);
  const g = fixture({ request: (action, payload, opts, { receipt }) => { if (action === 'authorizeAI') g.job.epoch++; return action === 'authorizeAI' ? receipt({ epoch: 3 }) : { ok: true }; } });
  assert.equal((await g.start()).reason, 'HT_AI_CLAIM_CHANGED'); assert.equal(g.state.invoked, 0);
});

test('lease is measured from request dispatch; a delayed response cannot create fresh time', async () => {
  let at = 100;
  const f = fixture({ request: (action, payload, opts, { receipt }) => { if (action === 'authorizeAI') { at = 251; return receipt(); } return { ok: true }; } });
  assert.equal((await f.start({ clock: () => at })).reason, 'HT_AI_LEASE_EXPIRED');
  assert.equal(f.state.invoked, 0);
});

test('previous renewal deadline is checked on response even when no timer has run', async () => {
  let at = 0;
  const f = fixture({ request: (action, payload, opts, { receipt }) => {
    if (action === 'authorizeAI') return receipt();
    if (action === 'renewAI') { at = 151; return receipt(); }
    return { ok: true };
  } });
  const result = await f.start({ clock: () => at });
  assert.equal(result.reason, 'HT_AI_LEASE_EXPIRED'); assert.equal(result.invoked, true);
  assert.equal(f.calls.some(c => c.action === 'completeAI'), false);
});

test('network failures scrub transport errors and do not invoke or publish', async () => {
  for (const where of ['authorizeAI', 'renewAI', 'completeAI']) {
    const f = fixture({ request: (action, payload, opts, { receipt }) => {
      if (action === where) throw Error('private token and provider details');
      return action === 'authorizeAI' || action === 'renewAI' ? receipt() : { ok: true };
    } });
    const result = await f.start(); assert.equal(result.reason, 'HT_AI_CONNECTION_FAILED');
    assert.equal(result.invoked, where !== 'authorizeAI'); assert.equal(f.calls.at(-1).action, 'ackAIStopped');
    assert.equal(JSON.stringify(result).includes('private'), false);
  }
});

test('completion response is rechecked after an outer abort; late provider text never goes in ACK', async () => {
  const f = fixture({ request: (action, payload, opts, { receipt, outer }) => {
    if (action === 'completeAI') outer.abort();
    return action === 'authorizeAI' || action === 'renewAI' ? receipt() : { ok: true };
  } });
  assert.equal((await f.start()).reason, 'HT_AI_CANCELLED');
  assert.deepEqual(f.calls.at(-1).payload, { ...f.claim(), reason: 'HT_AI_CANCELLED' });
  assert.equal(f.calls.find(c => c.action === 'completeAI').signal.aborted, true);
});
