import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createIdentityService } from '../services/team-identity/index.mjs';
import desktopModule from '../src/human-team-desktop.js';
import clientModule from '../src/human-team-client.js';
import serverModule from '../src/human-team-server.js';

const { createHumanTeamDesktop } = desktopModule;
const { HumanTeamClient } = clientModule;
const { createHumanTeamServer } = serverModule;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
function bounded(promise, label = 'fixture operation', ms = 6000) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(Error(label + ' timed out')), ms); })]).finally(() => clearTimeout(timer));
}
async function eventually(fn, label = 'condition', ms = 6000) {
  const end = performance.now() + ms;
  while (performance.now() < end) { const value = await fn(); if (value) return value; await delay(20); }
  assert.fail(label + ' was not reached');
}
async function waitForGate(gate, signal) {
  if (signal?.aborted) throw new DOMException('Fixture aborted', 'AbortError');
  return new Promise((resolve, reject) => {
    const abort = () => { cleanup(); reject(new DOMException('Fixture aborted', 'AbortError')); };
    const cleanup = () => signal?.removeEventListener('abort', abort);
    signal?.addEventListener('abort', abort, { once: true });
    gate.promise.then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
  });
}

// This is an owned local execution-process fixture, not a model vendor. The
// fixture intentionally observes cancellation without exiting until released.
// Its run promise settles only after child close; receipts prove local process
// termination and must never advertise providerStopConfirmed.
function executorFixture(name, events) {
  const calls = [], plans = [], children = new Set();
  const immediate = (text = name + ' fixture reply') => { const plan = { type: 'immediate', text }; plans.push(plan); return plan; };
  const fail = () => { plans.push({ type: 'failed' }); };
  const ownedChild = () => {
    const plan = { type: 'owned-child', ready: deferred(), aborted: deferred(), exited: deferred(), settled: deferred(), child: null };
    plan.release = () => { if (plan.child?.connected) plan.child.send('exit'); };
    plans.push(plan); return plan;
  };
  async function stopChildren() {
    const active = [...children];
    for (const child of active) { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }
    await Promise.all(active.map(child => child.fixtureClosed));
  }
  const model = {
    available: id => id === 'writer',
    run(input) {
      const plan = plans.shift() || { type: 'immediate', text: name + ' fixture reply' };
      const call = { input, plan, at: performance.now() }; calls.push(call);
      events.push({ kind: 'model-invoke', name, at: call.at, call });
      if (plan.type === 'immediate') return Promise.resolve(plan.text);
      if (plan.type === 'failed') return Promise.reject(Error('private-local-executor-failure-details'));
      const child = spawn(process.execPath, ['-e', `
        const keepAlive = setInterval(() => {}, 1000);
        process.on('message', value => {
          if (value === 'cancel') process.send?.('cancel-observed');
          if (value === 'exit') { clearInterval(keepAlive); process.exit(0); }
        });
        process.send?.('ready');
      `], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
      plan.child = child; children.add(child);
      const closed = deferred(); child.fixtureClosed = closed.promise;
      const abort = () => {
        const event = { kind: 'model-abort', name, at: performance.now(), pid: child.pid };
        events.push(event); plan.aborted.resolve(event);
        if (child.connected) child.send('cancel');
      };
      input.signal.addEventListener('abort', abort, { once: true });
      if (input.signal.aborted) abort();
      child.on('message', value => { if (value === 'ready') plan.ready.resolve(call); });
      child.once('exit', (code, signal) => {
        const event = { kind: 'owned-child-exit', name, at: performance.now(), pid: child.pid, code, signal };
        events.push(event); plan.exited.resolve(event);
      });
      return new Promise((resolve, reject) => {
        child.once('error', error => { plan.ready.reject(error); reject(error); });
        child.once('close', () => {
          input.signal.removeEventListener('abort', abort); children.delete(child);
          const event = { kind: 'owned-child-settled', name, at: performance.now(), pid: child.pid };
          events.push(event); plan.settled.resolve(event); closed.resolve();
          if (input.signal.aborted) reject(Error('owned local execution fixture cancelled'));
          else resolve(name + ' owned process fixture reply');
        });
      });
    },
    close: stopChildren,
  };
  return { model, calls, immediate, fail, ownedChild, stopChildren };
}

// All identities are issued by the real BetterAuth service over loopback HTTP.
// OTP delivery stays in this fixture's memory; no external mail/account is used.
async function fixture(t, { leaseMs = 5000 } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'openbot-group-execution-'));
  const events = [], sentOTP = [], adapterFailures = [], apps = [], executors = [], controls = [];
  let identity, identityURL, operation = 0;
  const httpServer = http.createServer(async (req, res) => {
    try {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const response = await identity.handler(new Request(identityURL + req.url, { method: req.method, headers: req.headers,
        ...(['GET', 'HEAD'].includes(req.method) ? {} : { body: Buffer.concat(chunks) }) }));
      const headers = Object.fromEntries(response.headers);
      if (response.headers.getSetCookie().length) headers['set-cookie'] = response.headers.getSetCookie();
      res.writeHead(response.status, headers); res.end(Buffer.from(await response.arrayBuffer()));
    } catch (error) { adapterFailures.push(error); res.writeHead(500); res.end('identity fixture adapter failure'); }
  });
  await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
  identityURL = 'http://127.0.0.1:' + httpServer.address().port;
  identity = await createIdentityService({ dir: path.join(dir, 'identity'), baseURL: identityURL,
    secret: 'isolated-group-execution-identity-secret-at-least32', sendOTP: async item => sentOTP.push(item) });
  t.after(async () => {
    for (const control of controls) { control.partition = false; control.authorizeBarrier?.release.resolve(); }
    // Kill only the processes spawned by this fixture, before draining desktops.
    for (const executor of executors) await executor.stopChildren();
    for (const app of [...apps].reverse()) await app.close();
    httpServer.closeAllConnections(); await new Promise(resolve => httpServer.close(resolve)); identity.close();
    await fs.rm(dir, { recursive: true, force: true });
    assert.deepEqual(adapterFailures, [], 'identity HTTP adapter did not hide service errors');
  });
  const op = value => ({ ...value, operationId: 'group-e2e-op-' + ++operation });
  async function desktop(name) {
    const executor = executorFixture(name, events); executors.push(executor);
    const control = { partition: false, requests: [], authorizeBarrier: null, renewalBlocked: deferred() }; controls.push(control);
    const fetch = async (url, options) => {
      const pathname = new URL(url).pathname, action = pathname.startsWith('/api/human-team/') ? pathname.split('/').at(-1) : null;
      const entry = action ? { kind: 'http-request', name, action, payload: JSON.parse(options.body), at: performance.now(), signal: options.signal } : null;
      if (entry) { control.requests.push(entry); events.push(entry); }
      if (action === 'authorizeAI' && control.authorizeBarrier) {
        control.authorizeBarrier.entered.resolve(entry);
        await waitForGate(control.authorizeBarrier.release, options.signal);
      }
      if (control.partition && (action || pathname.startsWith('/api/openbot-network/'))) {
        if (action === 'renewAI') control.renewalBlocked.resolve(entry);
        // Simulated transport blackhole. The request remains unresolved until
        // its real composed AbortSignal is aborted by the local lease watchdog.
        await waitForGate(deferred(), options.signal);
      }
      const response = await globalThis.fetch(url, options);
      if (entry) {
        entry.status = response.status; entry.response = await response.clone().json(); entry.returnedAt = performance.now();
        events.push({ kind: 'http-response', name, action, runId: entry.payload.runId, at: entry.returnedAt, response: entry.response });
      }
      return response;
    };
    const client = new HumanTeamClient({ dir: path.join(dir, name, 'client'), persistSession: false, fetch });
    const app = await createHumanTeamDesktop({ dir: path.join(dir, name), client, getBots: () => [{ id: 'writer', name: 'Local writer',
      messages: ['PRIVATE-HISTORY-NEVER-SHARE'], privateMemory: 'PRIVATE-MEMORY-NEVER-SHARE' }], getPrimaryBotId: () => 'writer', model: executor.model,
      collectionOptions: { homes: [] },
      createServer: options => createHumanTeamServer({ ...options, companyData: false, executionLeaseMs: leaseMs }), pollMs: 40 });
    apps.push(app); return { app, client, control, executor, name };
  }
  const alice = await desktop('alice'), bob = await desktop('bob');
  const nodeURL = (await alice.app.handle('startLocalNode', { identityURL })).result.nodeURL;
  async function login(which) {
    const email = which.name + '@example.test';
    await which.app.handle('configure', { identityURL, nodeURL });
    await which.app.handle('sendCode', { email });
    await which.app.handle('signIn', { email, name: which.name, otp: sentOTP.findLast(item => item.email === email).otp });
  }
  await login(alice); await login(bob);
  const team = (await alice.app.handle('createTeam', op({ name: 'Leased execution team' }))).result;
  assert.equal((await bob.app.handle('state')).teams.length, 0, 'identity alone does not grant membership');
  const invite = (await alice.app.handle('createInvite', op({ teamId: team.teamId, departmentIds: [] }))).result;
  await bob.app.handle('acceptInvite', op({ code: invite.code }));
  const aliceState = await alice.app.handle('state'), bobState = await bob.app.handle('state');
  const aliceMember = aliceState.members.find(member => member.accountId === aliceState.account.id);
  const bobMember = bobState.members.find(member => member.accountId === bobState.account.id);
  assert.ok(aliceMember && bobMember); assert.notEqual(aliceMember.id, bobMember.id); assert.notEqual(aliceMember.botId, bobMember.botId);
  async function bind(which) {
    await which.app.handle('bindLocalBot', { teamId: team.teamId, botId: 'writer' });
    const member = which === alice ? aliceMember : bobMember;
    await eventually(async () => (await alice.app.handle('messages', { roomId: team.roomId })).members.find(row => row.id === member.id)?.mode.available,
      which.name + ' v2 device registration');
  }
  async function consent(which, enabled = true) { return which.app.handle('setTakeover', op({ roomId: team.roomId, enabled })); }
  async function revokeBob() { return alice.app.handle('setTakeover', op({ roomId: team.roomId, targetMemberId: bobMember.id, enabled: false })); }
  async function trigger(which, text = 'Room-visible trigger') {
    const member = which === alice ? aliceMember : bobMember;
    // Alice remains human while Bob delegates. A self-delegation test uses Bob
    // as its human sender so sending does not silently take back Alice's grant.
    const sender = which === alice ? bob : alice;
    const message = (await sender.app.handle('sendMessage', op({ roomId: team.roomId, text }))).result;
    const run = (await sender.app.handle('requestAI', op({ roomId: team.roomId, targetMemberId: member.id, triggerMessageId: message.messageId }))).run;
    return { run, message, sender, member };
  }
  async function viewRun(runId) { return (await alice.app.handle('messages', { roomId: team.roomId })).runs.find(run => run.id === runId); }
  async function completionObserved(runId) {
    const run = await viewRun(runId), owner = run.accountId === aliceMember.accountId ? alice : bob;
    const completion = await eventually(() => owner.control.requests.find(entry => entry.action === 'completeAI' && entry.payload.runId === runId && entry.returnedAt), 'real complete response ' + runId);
    // Server commit precedes HTTP body consumption. Wait for the next poll's
    // registration to prove the desktop actually drained this execution slot.
    await eventually(() => owner.control.requests.some(entry => entry.action === 'registerDevice' && entry.at > completion.returnedAt), 'completed desktop poll drained ' + runId);
    return completion;
  }
  async function completed(runId) {
    const run = await eventually(async () => { const value = await viewRun(runId); return value?.status === 'done' ? value : null; }, 'completed run ' + runId);
    const completion = await completionObserved(runId); assert.equal(completion.response.ok, true); return run;
  }
  function claimFor(runId) {
    const job = bob.control.requests.find(entry => entry.action === 'claimAI' && entry.response?.job?.runId === runId)?.response.job;
    assert.ok(job, 'original trusted claim was captured');
    return { teamId: job.teamId, deviceId: job.deviceId, runId: job.runId, claimNonce: job.claimNonce, epoch: job.epoch };
  }
  return { dir, events, alice, bob, team, aliceMember, bobMember, bind, consent, revokeBob, trigger, viewRun, completed, completionObserved, claimFor, op, leaseMs };
}

test('real identity + invite + explicit local binding + room consent admit local and remote desktop jobs only through v2', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  await f.bind(f.bob);
  const human = (await f.alice.app.handle('sendMessage', f.op({ roomId: f.team.roomId, text: 'Consent required' }))).result;
  await assert.rejects(f.alice.app.handle('requestAI', f.op({ roomId: f.team.roomId, targetMemberId: f.bobMember.id, triggerMessageId: human.messageId })), { code: 'HT_AI_DISABLED' });
  await assert.rejects(f.alice.app.handle('setTakeover', f.op({ roomId: f.team.roomId, targetMemberId: f.bobMember.id, enabled: true })), { code: 'HT_FORBIDDEN' });
  assert.equal(f.bob.executor.calls.length, 0);
  for (const action of ['authorization', 'principal', 'registerDevice', 'claimAI', 'authorizeAI', 'renewAI', 'completeAI', 'ackAIStopped', 'launchProvider']) {
    const before = f.bob.control.requests.length;
    await assert.rejects(f.bob.app.handle(action, {}), { code: 'HT_INVALID_ACTION' });
    assert.equal(f.bob.control.requests.length, before, 'renderer action was rejected before HTTP');
  }
  await f.consent(f.bob); f.bob.executor.immediate('remote desktop fixture reply');
  const remote = await f.trigger(f.bob); await f.completed(remote.run.id);
  assert.equal(f.bob.executor.calls.length, 1);
  const claim = f.bob.control.requests.find(entry => entry.action === 'claimAI' && entry.response?.job?.runId === remote.run.id).response.job;
  assert.equal(claim.protocol, 2); assert.equal(claim.accountId, f.bobMember.accountId); assert.equal(claim.memberId, f.bobMember.id); assert.equal(claim.botId, f.bobMember.botId);
  assert.equal(f.bob.control.requests.filter(entry => entry.action === 'authorizeAI' && entry.payload.runId === remote.run.id).length, 1);
  assert.ok(f.bob.control.requests.some(entry => entry.action === 'renewAI' && entry.payload.runId === remote.run.id));
  assert.equal(f.bob.control.requests.some(entry => entry.action === 'ackAIStopped' && entry.payload.runId === remote.run.id), false);
  assert.doesNotMatch(JSON.stringify(f.bob.executor.calls[0].input.context), /PRIVATE-HISTORY|PRIVATE-MEMORY/);
  await f.consent(f.bob, false);
  await f.bind(f.alice); await f.consent(f.alice); f.alice.executor.immediate('node-host desktop fixture reply');
  const local = await f.trigger(f.alice); await f.completed(local.run.id);
  assert.equal(f.alice.executor.calls.length, 1);
  assert.ok(f.alice.control.requests.some(entry => entry.action === 'authorizeAI' && entry.payload.runId === local.run.id), 'node host uses same HTTP v2 authorization');
});

test('revocation behind a pre-authorize transport barrier causes zero model calls and regrant cannot revive the old run', { timeout: 15000 }, async t => {
  const f = await fixture(t); await f.bind(f.bob); await f.consent(f.bob);
  const barrier = { entered: deferred(), release: deferred() }; f.bob.control.authorizeBarrier = barrier;
  const old = await f.trigger(f.bob, 'Pre-start revocation'); await bounded(barrier.entered.promise, 'pre-authorize barrier');
  await f.revokeBob();
  const stopped = await f.viewRun(old.run.id);
  assert.equal(stopped.executionReceipt.state, 'not-started'); assert.equal(stopped.executionReceipt.providerStopConfirmed, false);
  barrier.release.resolve(); f.bob.control.authorizeBarrier = null;
  await eventually(async () => (await f.viewRun(old.run.id))?.executionReceipt?.state === 'stopped-acknowledged', 'non-start ACK');
  assert.equal(f.bob.control.requests.find(entry => entry.action === 'authorizeAI' && entry.payload.runId === old.run.id).status, 403);
  assert.equal(f.bob.executor.calls.length, 0);
  await f.consent(f.bob);
  const duplicate = await f.alice.app.handle('requestAI', f.op({ roomId: f.team.roomId, targetMemberId: f.bobMember.id, triggerMessageId: old.message.messageId }));
  assert.equal(duplicate.duplicate, true); assert.equal(duplicate.run.status, 'cancelled');
  await assert.rejects(f.bob.client.request('authorizeAI', f.claimFor(old.run.id)), { code: 'HT_AI_CLAIM_INVALID' });
  await delay(100); assert.equal(f.bob.executor.calls.length, 0);
  assert.equal(f.bob.control.requests.some(entry => entry.action === 'completeAI' && entry.payload.runId === old.run.id), false);
  f.bob.executor.immediate('fresh consent fixture reply'); const fresh = await f.trigger(f.bob, 'New run after new consent'); await f.completed(fresh.run.id);
  assert.equal(f.bob.executor.calls.length, 1);
});

test('in-flight revocation aborts the owned process fixture but stops ACK only after real child exit and promise settlement', { timeout: 15000 }, async t => {
  const f = await fixture(t); await f.bind(f.bob); await f.consent(f.bob);
  const child = f.bob.executor.ownedChild(), old = await f.trigger(f.bob, 'Owned child cancellation');
  await bounded(child.ready.promise, 'owned child ready'); await f.revokeBob();
  await bounded(child.aborted.promise, 'original model signal abort');
  const pending = await f.viewRun(old.run.id);
  assert.ok(['stop-requested-unconfirmed', 'lease-expired-unconfirmed'].includes(pending.executionReceipt.state));
  assert.equal(pending.executionReceipt.providerStopConfirmed, false); assert.equal(child.child.exitCode, null);
  assert.equal(f.bob.control.requests.some(entry => entry.action === 'ackAIStopped' && entry.payload.runId === old.run.id), false);
  await f.consent(f.bob);
  await assert.rejects(f.bob.client.request('authorizeAI', f.claimFor(old.run.id)), { code: 'HT_AI_CLAIM_INVALID' });
  f.bob.executor.immediate('next owned slot fixture reply'); const fresh = await f.trigger(f.bob, 'Queued until original process settles');
  await delay(120); assert.equal(f.bob.executor.calls.length, 1, 'next model invocation cannot steal the still-live local execution slot');
  assert.equal(f.bob.control.requests.some(entry => entry.action === 'authorizeAI' && entry.payload.runId === fresh.run.id), false);
  assert.equal(f.bob.control.requests.some(entry => entry.action === 'ackAIStopped' && entry.payload.runId === old.run.id), false);
  child.release(); const exit = await bounded(child.exited.promise, 'actual child exit'), settled = await bounded(child.settled.promise, 'actual child settlement');
  assert.equal(exit.code, 0);
  const receipt = await eventually(async () => { const run = await f.viewRun(old.run.id); return run?.executionReceipt?.state === 'stopped-acknowledged' ? run.executionReceipt : null; }, 'settled local stop ACK');
  assert.equal(receipt.providerStopConfirmed, false);
  const ack = f.bob.control.requests.find(entry => entry.action === 'ackAIStopped' && entry.payload.runId === old.run.id);
  assert.ok(ack.at >= exit.at && ack.at >= settled.at, 'stop ACK was dispatched after the owned child exited and run promise settled');
  assert.equal(f.bob.control.requests.some(entry => entry.action === 'completeAI' && entry.payload.runId === old.run.id), false);
  await f.completed(fresh.run.id); assert.equal(f.bob.executor.calls.length, 2);
});

test('renewal transport blackhole expires the prior lease, aborts its fetch and fences every late result and next invocation until child settlement', { timeout: 15000 }, async t => {
  const f = await fixture(t, { leaseMs: 450 }); await f.bind(f.bob); await f.consent(f.bob);
  const child = f.bob.executor.ownedChild(), old = await f.trigger(f.bob, 'Lease partition fixture');
  await bounded(child.ready.promise, 'owned child ready'); f.bob.control.partition = true;
  const blocked = await bounded(f.bob.control.renewalBlocked.promise, 'renewal blackhole');
  const abort = await bounded(child.aborted.promise, 'lease watchdog abort');
  const authorization = f.bob.control.requests.find(entry => entry.action === 'authorizeAI' && entry.payload.runId === old.run.id);
  assert.equal(authorization.response.leaseMs, f.leaseMs);
  assert.ok(abort.at >= authorization.at + f.leaseMs - 25, 'hanging renewal survives until the conservative preceding lease deadline');
  assert.ok(abort.at <= authorization.at + f.leaseMs + 500, 'client lease watchdog bounds a hanging renewal independently of fetch timeout');
  assert.equal(blocked.signal.aborted, true);
  const expired = await eventually(async () => { const run = await f.viewRun(old.run.id); return run?.executionReceipt?.state === 'lease-expired-unconfirmed' ? run : null; }, 'server independently observed expiry');
  assert.equal(expired.executionReceipt.providerStopConfirmed, false);
  assert.equal(f.bob.control.requests.some(entry => entry.action === 'ackAIStopped' && entry.payload.runId === old.run.id), false);
  f.bob.executor.immediate('fresh partition recovery fixture reply'); const fresh = await f.trigger(f.bob, 'Next call awaits settlement and fresh authorization');
  await delay(80); assert.equal(f.bob.executor.calls.length, 1);
  f.bob.control.partition = false; await delay(80); assert.equal(f.bob.executor.calls.length, 1);
  assert.equal(f.bob.control.requests.some(entry => entry.action === 'authorizeAI' && entry.payload.runId === fresh.run.id), false);
  child.release(); await bounded(child.settled.promise, 'partitioned child settlement');
  await eventually(async () => (await f.viewRun(old.run.id))?.executionReceipt?.state === 'stopped-acknowledged', 'post-partition local ACK');
  assert.equal(f.bob.control.requests.some(entry => entry.action === 'completeAI' && entry.payload.runId === old.run.id), false);
  await assert.rejects(f.bob.client.request('renewAI', f.claimFor(old.run.id)), { code: 'HT_AI_CLAIM_INVALID' });
  await f.completed(fresh.run.id); assert.equal(f.bob.executor.calls.length, 2);
});

test('real server-shaped failed completion records provider failure without a false stop acknowledgement', { timeout: 15000 }, async t => {
  const f = await fixture(t); await f.bind(f.bob); await f.consent(f.bob); f.bob.executor.fail();
  const failed = await f.trigger(f.bob, 'Local fixture failure');
  const run = await eventually(async () => { const value = await f.viewRun(failed.run.id); return value?.status === 'failed' ? value : null; }, 'recorded model failure');
  const completion = await f.completionObserved(failed.run.id);
  assert.deepEqual(completion.response, { ok: false, status: 'failed' });
  assert.equal(completion.payload.error, true); assert.equal('text' in completion.payload, false);
  assert.doesNotMatch(JSON.stringify(run), /private-local-executor-failure-details/);
  await delay(100);
  assert.equal(f.bob.executor.calls.length, 1);
  assert.equal(f.bob.control.requests.some(entry => entry.action === 'ackAIStopped' && entry.payload.runId === failed.run.id), false);
});
