'use strict';
// Lifecycle integration only: synthetic AX, capture and export. NO real media proof.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const cp = require('node:child_process');
const { Store } = require('../src/store');
const { AppRecording } = require('../src/app-recording');
const { createAppDemoHost } = require('../src/app-demo-host');
const volume = cp.execFileSync('/usr/sbin/diskutil', ['info', '-plist', '/Volumes/酷狼'], { encoding: 'utf8' });
assert.match(volume, /<key>VolumeUUID<\/key>\s*<string>E5044FBA-A5A7-3437-8953-7D9124EB9EBC<\/string>/);
const parent = '/Volumes/酷狼/构建产物/OpenBot/app-demo-host-tests';
fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const gate = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const delay = () => new Promise(r => setImmediate(r));
const locator = { id: '11111111-1111-4111-8111-111111111111:1' };
const draft = (overrides = {}) => JSON.stringify({ maxRecordingSeconds: 30, voice: 'Fixture', rate: 180,
  steps: [{ id: 'open', narration: 'Open the selected panel.', holdMs: 2, action: { type: 'press', locator },
    precondition: { kind: 'ax', locator, property: 'enabled', equals: true },
    expected: { kind: 'ax', locator, property: 'exists', equals: true } }], ...overrides });
async function fixture(t, options = {}) {
  const root = fs.mkdtempSync(parent + '/case-'); fs.chmodSync(root, 0o700);
  const store = new Store(path.join(root, 'profile'));
  assert.equal(store.save({ bots: [{ id: 'a', messages: [] }, { id: 'b', messages: [] }] }).ok, true);
  const events = [], cards = [], changes = [], controls = { revoked: false, pluginChanged: false, closeFails: false, cleanupFails: false };
  const target = { bundleId: options.source === 'application' ? 'fixture.external' : 'fixture.openbot',
    pid: options.source === 'application' ? 777 : process.pid, processBirth: '1234.5', windowId: 88 };
  const resolution = () => ({ windowId: target.windowId, app: { pid: target.pid, bundle: target.bundleId, launchDate: Number(target.processBirth) },
    validate: async () => { events.push('target-resolve-validate'); } });
  const actual = await import('../plugins/desktop-capture/demo/index.mjs');
  class FakeAX {
    async probe({ signal }) { events.push('probe'); await options.probe?.(signal); return { accessibilityTrusted: true }; }
    async enumerate() { return { windows: [{ target }] }; }
    async select(selected) { assert.deepEqual(selected, target); events.push('select'); }
    async activate(selected, { signal }) {
      assert.deepEqual(selected, target); events.push('activate');
      const result = await options.activate?.(signal); signal.throwIfAborted();
      return result || { status: 'activated', identity: target, evidence: { verified: true, fixture: true } };
    }
    async inspect() { return { status: 'inspected', identity: target,
      candidates: options.candidates || [{ ...locator, role: 'AXButton', title: 'Native Open', secure: false, securityKnown: true, semantics: { AXDescription: { read: true, status: 'available', value: 'Native panel button' } }, ...options.candidate }] }; }
    async closeAndWait() { events.push('ax-close'); if (controls.closeFails) throw Error('fixture AX child not closed'); }
  }
  let nativeSession;
  const backend = {
    status: () => ({ supported: true, screenPermission: 'granted', microphonePermission: options.microphonePermission || 'granted' }),
    async start(o) {
      events.push('record-start'); await options.nativeStart?.(o);
      let finish, reject;
      const finished = new Promise((yes, no) => { finish = yes; reject = no; }); finished.catch(() => {});
      const cancel = async () => { events.push('record-cancel'); if (controls.cleanupFails) throw Object.assign(Error('fixture native close unknown'), { code: 'APP_RECORDING_CLOSE_FAILED' }); reject(Object.assign(Error('fixture cancelled'), { code: 'ABORTED' })); };
      o.signal.addEventListener('abort', () => { void cancel().catch(() => {}); }, { once: true });
      nativeSession = { targetName: 'Fixture', finished, cancel, stop: async () => {
        events.push('record-stop');
        if (options.nativeStopFailure) {
          const error = Object.assign(Error('Fixture finalized media failure'), { code: 'APP_RECORDING_TARGET_LOST' });
          reject(error); return finished;
        }
        const videoPath = path.join(o.outputDir, 'recording.mp4'), framePath = path.join(o.outputDir, 'frame.jpg');
        fs.writeFileSync(videoPath, Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(128)]));
        fs.writeFileSync(framePath, Buffer.from([255, 216, 255, 1]));
        finish({ videoPath, frames: [{ path: framePath, atSeconds: 0 }], width: 80, height: 60, durationSeconds: 1,
          audio: { system: true, microphone: true }, systemAudioScope: 'system-wide', audioSampleCounts: { system: 48000, microphone: 48000 }, audioSampleDurationSeconds: { system: 1, microphone: 1 }, audioTrackCount: 1, stopReason: 'manual' });
        return finished;
      } };
      return nativeSession;
    },
    async close() { events.push('backend-close'); if (controls.cleanupFails) throw Object.assign(Error('fixture native close unknown'), { code: 'APP_RECORDING_CLOSE_FAILED' }); await nativeSession?.cancel(); }
  };
  const recording = new AppRecording({ root: path.join(root, 'recordings'), backend,
    getBot: id => store.load()?.bots.find(b => b.id === id) });
  const components = { ...actual, AXClient: FakeAX,
    discoverTools: async () => ({ voices: ['Fixture'] }),
    createAXAdapters: ({ client }) => { assert(client instanceof FakeAX); return {
      target: { validate: async () => ({ status: options.loseTargetAfterAction && events.includes('action') ? 'fail' : 'pass', identity: target, evidence: { fixture: true } }) },
      checks: { evaluate: async () => ({ status: 'pass', evidence: { fixture: true } }) },
      action: { execute: async (action, ctx) => {
        events.push('action'); await options.action?.(ctx.signal);
        return { status: 'performed', evidence: { fixture: true, action } };
      } }
    }; },
    exportNarration: async (input, { signal }) => {
      events.push('export'); assert(input.segments.length === 1); assert.equal(input.binding.host.botId, 'a');
      await options.export?.(signal); signal.throwIfAborted();
      fs.mkdirSync(input.outputDir, { mode: 0o700 });
      const output = path.join(input.outputDir, 'film.mp4'), captions = path.join(input.outputDir, 'captions.srt');
      fs.writeFileSync(output, 'FIXTURE ONLY; NOT PLAYABLE MEDIA', { mode: 0o600 });
      fs.writeFileSync(captions, '1\n00:00:00,000 --> 00:00:00,020\nFixture only\n', { mode: 0o600 });
      return { output, captions, outputSha256: sha(fs.readFileSync(output)) };
    }
  };
  const runtime = { components, helperPath: '/fixture/never-execute', capture: {
    listApplications: async () => [{ targetId: 'a'.repeat(32) }],
    resolveRecordingTarget: async id => { assert.equal(id, 'a'.repeat(32)); events.push('resolve-external'); return resolution(); }
  }, guard() { if (controls.pluginChanged) throw Object.assign(Error('plugin changed'), { code: 'CAPTURE_PLUGIN_CHANGED' }); } };
  const host = createAppDemoHost({ store, recording, stateRoot: path.join(root, 'director-state'),
    getRuntime: async () => runtime,
    ownWindowBinding: { acquire: async () => { events.push('own-acquire'); return { target, audit: { windowId: 88 },
      resolve: async () => resolution(), release() { events.push('own-release'); } }; } },
    presentFile: async (botId, name) => { cards.push({ botId, name }); return { ok: true }; },
    onChanged: value => changes.push(value) });
  const bind = (botId = 'a', turnId = 'turn-a', signal) => host.bindTurn({ botId, turnId, signal,
    guard: async () => { if (controls.revoked) throw Object.assign(Error('revoked'), { code: 'TURN_REVOKED' }); } });
  const turn = bind();
  t.after(async () => { controls.drain?.(); controls.closeFails = false; controls.cleanupFails = false; await host.close(); await recording.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, store, host, recording, turn, bind, controls, events, cards, changes, target, components,
    inspect: () => turn.prepare({ action: 'inspect', source: options.source || 'app', ...(options.source === 'application' ? { targetId: 'a'.repeat(32) } : {}) }),
    async prepared() { await this.inspect(); return turn.prepare({ action: 'plan', draft: draft() }); },
    args: p => ({ planRef: p.planRef, planHash: p.planHash }),
    context: p => ({ demoContract: p.contract, callId: 'call-a', approvalId: 'approval-a' }) };
}

for (const source of ['app', 'application']) test(`complete ${source} lifecycle preserves exact Bot/turn/plan and publishes private cards`, async t => {
  const f = await fixture(t, { source }), p = await f.prepared();
  assert.doesNotThrow(() => f.turn.assertSuccessfulExecution(), 'Preparation alone is not an attempted demonstration');
  assert.deepEqual(f.events.filter(e => ['record-start', 'action', 'export'].includes(e)), []);
  assert(Object.isFrozen(p.contract)); assert(Object.isFrozen(p.contract.plan.steps[0]));
  assert.equal(await f.turn.preview(f.args(p)), p.contract);
  const result = await f.turn.run(f.args(p), f.context(p));
  assert.equal(result.ok, true); assert.equal(result.status, 'completed'); assert.equal(result.cards.length, 2);
  assert.doesNotThrow(() => f.turn.assertSuccessfulExecution());
  assert.deepEqual(f.cards, result.cards.map(({ botId, name }) => ({ botId, name })));
  for (const card of result.cards) { assert.equal(card.botId, 'a'); assert.equal(fs.statSync(path.join(f.store.spaceDir('a'), card.name)).mode & 0o777, 0o600); }
  assert(!fs.existsSync(f.store.spaceDir('b')));
  const run = path.join(f.store.workDir('a'), 'app-demos', result.runId);
  const approval = JSON.parse(fs.readFileSync(path.join(run, 'approval.json'))), state = JSON.parse(fs.readFileSync(path.join(run, 'director.json')));
  assert.deepEqual({ botId: approval.botId, turnId: approval.turnId, planRef: approval.planRef, planHash: approval.planHash },
    { botId: 'a', turnId: 'turn-a', planRef: p.planRef, planHash: p.planHash });
  assert.deepEqual(state.binding.host, { botId: 'a', taskId: 'turn-a' }); assert.deepEqual(state.binding.target, f.target);
  assert.equal(state.binding.planHash, p.contract.directorPlanHash); assert.equal(state.capture.status, 'stopped');
  const persistence = f.components.createFilePersistence({ root: path.join(f.root, 'director-state') });
  assert.deepEqual(persistence.readRecovery(state.binding), state);
  assert(f.events.indexOf('record-start') < f.events.indexOf('action')); assert(f.events.indexOf('record-stop') < f.events.indexOf('export'));
  assert.equal(f.events.filter(e => e === 'activate').length, source === 'application' ? 1 : 0);
  if (source === 'application') {
    assert(f.events.indexOf('activate') < f.events.indexOf('record-start'));
    const activated = JSON.parse(fs.readFileSync(path.join(run, 'activation-result.json')));
    assert.equal(activated.status, 'verified'); assert.deepEqual(activated.result.identity, f.target);
  }
  assert.equal(f.host.busy, false); assert.equal(f.recording.active, null);
  await assert.rejects(f.turn.run(f.args(p), f.context(p)), { code: 'APP_DEMO_INVALID' });
  assert.equal(f.events.filter(e => e === 'action').length, 1);
});

for (const loseTargetAfterAction of [false, true]) test(`failed media after physical close cannot export or publish; target lost=${loseTargetAfterAction}`, async t => {
  const f = await fixture(t, { source: 'application', nativeStopFailure: true, loseTargetAfterAction }), p = await f.prepared();
  await assert.rejects(f.turn.run(f.args(p), f.context(p)), /演示已停止/);
  const run = path.join(f.store.workDir('a'), 'app-demos', p.contract.runId);
  const state = JSON.parse(fs.readFileSync(path.join(run, 'director.json')));
  assert.equal(state.status, 'paused');
  assert.equal(state.reason, loseTargetAfterAction ? 'target_changed' : 'capture_media_incomplete');
  assert.equal(state.capture.status, 'stopped'); assert.equal(state.capture.publishable, false);
  assert.equal(state.capture.stopEvidence.physicalClosure.captureClosed, true);
  assert.equal(state.capture.stopEvidence.mediaError.code, 'APP_RECORDING_TARGET_LOST');
  assert.equal(f.cards.length, 0); assert(!f.events.includes('export')); assert.equal(f.recording.status('a').recent, null);
  assert.equal(f.host.busy, false); assert.equal(f.recording.active, null);
  assert.equal(fs.readdirSync(path.join(f.root, 'director-state', '.locks')).length, 0);
  assert.throws(() => f.turn.assertSuccessfulExecution(), { code: 'APP_DEMO_INCOMPLETE' });
  const next = await f.recording.start('b'); await f.turn.close();
  assert.equal(f.recording.active.recordingId, next.recordingId); await f.recording.cancel('b', next.recordingId);
});

test('unverified external activation records the attempt and starts no recording or action', async t => {
  for (const unknown of [false, true]) {
    const f = await fixture(t, { source: 'application', activate: async () => {
      if (unknown) throw Object.assign(Error('fixture activation outcome unknown'), { code: 'activation_unknown', effect: 'unknown' });
      return { status: 'activated', identity: { pid: 999 }, evidence: { verified: true } };
    } }), p = await f.prepared();
    await assert.rejects(f.turn.run(f.args(p), f.context(p)));
    assert.throws(() => f.turn.assertSuccessfulExecution(), { code: 'APP_DEMO_INCOMPLETE' });
    const run = path.join(f.store.workDir('a'), 'app-demos', p.contract.runId);
    const intent = JSON.parse(fs.readFileSync(path.join(run, 'activation-intent.json')));
    const result = JSON.parse(fs.readFileSync(path.join(run, 'activation-result.json')));
    assert.deepEqual(intent.target, f.target); assert.equal(intent.maxAttempts, 1);
    assert.equal(result.status, unknown ? 'attempted_unverified' : 'failed');
    assert.equal(f.events.filter(e => e === 'activate').length, 1);
    assert(!f.events.includes('record-start')); assert(!f.events.includes('action'));
    assert.equal(f.cards.length, 0); assert.equal(f.host.busy, false);
    await assert.rejects(f.turn.run(f.args(p), f.context(p)), { code: 'APP_DEMO_INVALID' });
  }
});

test('Stop during external activation drains the helper and never starts capture', async t => {
  const entered = gate(), drained = gate();
  const f = await fixture(t, { source: 'application', activate: async signal => { entered.resolve(signal); await drained.promise; } });
  f.controls.drain = drained.resolve;
  const p = await f.prepared(), running = f.turn.run(f.args(p), f.context(p));
  const failed = assert.rejects(running), signal = await entered.promise;
  let stopped = false; const stopping = f.turn.close().then(() => { stopped = true; });
  await delay(); assert(signal.aborted); assert.equal(stopped, false); assert(f.host.busy);
  drained.resolve(); await failed; await stopping;
  assert.throws(() => f.turn.assertSuccessfulExecution(), { code: 'APP_DEMO_INCOMPLETE' });
  assert(!f.events.includes('record-start')); assert(!f.events.includes('action')); assert(f.events.includes('ax-close'));
  assert.equal(f.host.busy, false); assert.equal(f.recording.active, null);
});

test('revocation after activation prevents capture and action', async t => {
  let f; f = await fixture(t, { source: 'application', activate: async () => { f.controls.revoked = true; } });
  const p = await f.prepared();
  await assert.rejects(f.turn.run(f.args(p), f.context(p)), { code: 'TURN_REVOKED' });
  assert.equal(f.events.filter(e => e === 'activate').length, 1);
  assert(!f.events.includes('record-start')); assert(!f.events.includes('action')); assert.equal(f.host.busy, false);
});

test('requires observed locators, safe control and exact immutable persisted contract before approval', async t => {
  const f = await fixture(t); await f.inspect();
  const bad = JSON.parse(draft()); bad.steps[0].action.locator = { id: 'unobserved' };
  await assert.rejects(f.turn.prepare({ action: 'plan', draft: JSON.stringify(bad) }), { code: 'APP_DEMO_INVALID' });
  const p = await f.turn.prepare({ action: 'plan', draft: draft() });
  await assert.rejects(f.turn.preview({ ...f.args(p), planHash: '0'.repeat(64) }), { code: 'APP_DEMO_INVALID' });
  await assert.rejects(f.turn.run(f.args(p), { ...f.context(p), demoContract: structuredClone(p.contract) }), { code: 'APP_DEMO_INVALID' });
  await assert.rejects(f.turn.run(f.args(p), { ...f.context(p), approvalId: '' }), { code: 'APP_DEMO_INVALID' });
  const other = f.bind('b', 'turn-b'); await assert.rejects(other.preview(f.args(p)), { code: 'APP_DEMO_INVALID' });
  const file = path.join(f.store.workDir('a'), 'app-demos', p.contract.runId, 'plan.json');
  fs.writeFileSync(file, JSON.stringify({ ...p.contract, rate: 181 }));
  await assert.rejects(f.turn.run(f.args(p), f.context(p)), { code: 'APP_DEMO_INVALID' });
  assert(!f.events.includes('action')); assert(!f.events.includes('record-start'));
});

test('secure or unknown candidate is refused before recording', async t => {
  for (const candidate of [{ secure: true }, { securityKnown: false }]) {
    const f = await fixture(t, { candidate }); await f.inspect();
    await assert.rejects(f.turn.prepare({ action: 'plan', draft: draft() }), { code: 'APP_DEMO_INVALID' });
    assert(!f.events.includes('record-start'));
  }
});

test('Stop during inspection waits for pending helper and physical child cleanup', async t => {
  const entered = gate(), drained = gate();
  const f = await fixture(t, { probe: async signal => { entered.resolve(signal); await drained.promise; signal.throwIfAborted(); } });
  f.controls.drain = drained.resolve; const preparation = f.inspect(); const signal = await entered.promise;
  let stopped = false; const stop = f.turn.close().then(r => { stopped = true; return r; });
  await delay(); assert.equal(signal.aborted, true); assert.equal(stopped, false); assert.equal(f.host.busy, true);
  drained.resolve(); await assert.rejects(preparation); await stop;
  assert(f.events.includes('ax-close')); assert.equal(f.host.busy, false); assert.equal(f.recording.active, null);
});

for (const phase of ['action', 'export']) test(`Stop during ${phase} drains pending work and cannot publish or cancel a later recorder`, async t => {
  const entered = gate(), drained = gate();
  const f = await fixture(t, { [phase]: async signal => { entered.resolve(signal); await drained.promise; signal.throwIfAborted(); } });
  f.controls.drain = drained.resolve; const p = await f.prepared(), running = f.turn.run(f.args(p), f.context(p));
  const failed = assert.rejects(running); t.after(() => drained.resolve()); const signal = await Promise.race([entered.promise, running.then(() => { throw Error('Run ended before gate'); })]);
  const exactId = f.recording.active?.recordingId || f.changes.find(c => c.recordingId)?.recordingId;
  assert(exactId); assert.equal(f.host.ownsRecording('a', exactId), true); assert.equal(f.host.ownsRecording('b', exactId), false);
  assert.throws(() => f.host.stopRecording('b', exactId), { code: 'APP_DEMO_INVALID' });
  let stopped = false; const exactStop = f.host.stopRecording('a', exactId); assert.equal(f.turn.close(), exactStop); const stopping = exactStop.then(r => { stopped = true; return r; });
  await delay(); assert.equal(signal.aborted, true); assert.equal(stopped, false); assert.equal(f.host.busy, true);
  drained.resolve(); await failed; await stopping;
  assert.equal(f.cards.length, 0); assert.equal(f.host.busy, false); assert.equal(f.recording.active, null);
  if (phase === 'action') assert(!f.events.includes('export'));
  const next = await f.recording.start('b'); await f.turn.close();
  assert.equal(f.recording.active.recordingId, next.recordingId); await f.recording.cancel('b', next.recordingId);
});

for (const authority of ['revoked', 'pluginChanged']) test(`${authority} after export work prevents file publication`, async t => {
  let f; f = await fixture(t, { export: async () => { f.controls[authority] = true; } });
  const p = await f.prepared(); await assert.rejects(f.turn.run(f.args(p), f.context(p)), { code: authority === 'revoked' ? 'TURN_REVOKED' : 'CAPTURE_PLUGIN_CHANGED' });
  assert.equal(f.cards.length, 0); assert(!fs.existsSync(f.store.spaceDir('a'))); assert.equal(f.host.busy, false);
});

test('plugin replacement before run prevents recording and action', async t => {
  const f = await fixture(t), p = await f.prepared(); f.controls.pluginChanged = true;
  await assert.rejects(f.turn.run(f.args(p), f.context(p)), { code: 'CAPTURE_PLUGIN_CHANGED' });
  assert(!f.events.includes('record-start')); assert(!f.events.includes('action')); await f.turn.close();
});

test('unconfirmed AX closure retains global fence until exact cleanup retry', async t => {
  const f = await fixture(t); await f.inspect(); f.controls.closeFails = true;
  await assert.rejects(f.turn.close(), { code: 'AGENT_CLEANUP_FAILED' }); assert.equal(f.host.busy, true);
  const other = f.bind('b', 'turn-b'); await assert.rejects(other.prepare({ action: 'inspect', source: 'app' }), { code: 'APP_DEMO_INVALID' });
  assert.equal(f.changes.at(-1).stage, 'cleanup-unconfirmed');
  f.controls.closeFails = false; await f.turn.close(); assert.equal(f.host.busy, false);
});


test('unconfirmed exact native cleanup fences the host and recorder until retry closes the same ID', async t => {
  const entered = gate(), drained = gate();
  const f = await fixture(t, { action: async signal => { entered.resolve(); await drained.promise; signal.throwIfAborted(); } });
  f.controls.drain = drained.resolve; const p = await f.prepared(), running = f.turn.run(f.args(p), f.context(p));
  const failedRun = assert.rejects(running, { code: 'AGENT_CLEANUP_FAILED' });
  await entered.promise; const id = f.recording.active.recordingId;
  f.controls.cleanupFails = true;
  const stopping = f.turn.close(), failedStop = assert.rejects(stopping, { code: 'AGENT_CLEANUP_FAILED' });
  drained.resolve(); await failedRun; await failedStop;
  assert.equal(f.host.busy, true); assert.equal(f.recording.active.recordingId, id);
  await assert.rejects(f.recording.start('b'), { code: 'APP_RECORDING_BUSY' });
  assert.equal(f.cards.length, 0);
  f.controls.cleanupFails = false; await f.turn.close();
  assert.equal(f.host.busy, false); assert.equal(f.recording.active, null);
});


test('Stop during pending native start drains its exact reservation and frees host after confirmed closure', async t => {
  const entered = gate(), drained = gate();
  const f = await fixture(t, { nativeStart: async options => {
    entered.resolve(options.signal); await drained.promise; options.signal.throwIfAborted();
  } });
  f.controls.drain = drained.resolve;
  const p = await f.prepared(), running = f.turn.run(f.args(p), f.context(p));
  const failedRun = assert.rejects(running); const signal = await entered.promise;
  const id = f.recording.active.recordingId;
  let stopped = false; const stopping = f.turn.close().then(result => { stopped = true; return result; });
  await delay(); assert.equal(signal.aborted, true); assert.equal(stopped, false);
  assert.equal(f.recording.active.recordingId, id); assert.equal(f.host.busy, true);
  drained.resolve(); await failedRun; await stopping;
  assert.equal(f.recording.active, null); assert.equal(f.host.busy, false);
  assert.equal(f.cards.length, 0); assert(!f.events.includes('action'));
  const next = await f.recording.start('b'); await f.turn.close();
  assert.equal(f.recording.active.recordingId, next.recordingId); await f.recording.cancel('b', next.recordingId);
});

test('uncertain native-start failure retains exact reservation and host fence until backend closes', async t => {
  const entered = gate(), drained = gate();
  const f = await fixture(t, { nativeStart: async () => {
    entered.resolve(); await drained.promise;
    throw Object.assign(Error('fixture unacknowledged process still running'), { code: 'APP_RECORDING_CLOSE_FAILED' });
  } });
  f.controls.drain = drained.resolve;
  const p = await f.prepared(), running = f.turn.run(f.args(p), f.context(p));
  const failedRun = assert.rejects(running, { code: 'AGENT_CLEANUP_FAILED' }); await entered.promise;
  const id = f.recording.active.recordingId; f.controls.cleanupFails = true;
  const failedStop = assert.rejects(f.turn.close(), { code: 'AGENT_CLEANUP_FAILED' });
  drained.resolve(); await failedRun; await failedStop;
  assert.equal(f.host.busy, true); assert.equal(f.recording.active.recordingId, id);
  await assert.rejects(f.recording.start('b'), { code: 'APP_RECORDING_BUSY' });
  assert(!f.events.includes('action')); assert.equal(f.cards.length, 0);
  f.controls.cleanupFails = false; await f.turn.close();
  assert.equal(f.host.busy, false); assert.equal(f.recording.active, null);
});


test('known microphone preflight failure starts no native recorder and releases the host fence', async t => {
  const f = await fixture(t, { microphonePermission: 'denied' });
  const p = await f.prepared(); await assert.rejects(f.turn.run(f.args(p), f.context(p)));
  assert(!f.events.includes('record-start')); assert(!f.events.includes('action')); assert.equal(f.cards.length, 0);
  assert.equal(f.host.busy, false); assert.equal(f.recording.active, null);
  await f.turn.close();
});


const nativeCandidate = (id, changes = {}) => ({ id, role: 'AXButton', title: 'Native observed title', secure: false, securityKnown: true,
  semantics: { AXDescription: { read: true, status: 'available', value: 'Native observed description' } }, ...changes });
const nativeId = n => '11111111-1111-4111-8111-111111111111:' + n;

test('approval controls use deduplicated bounded native labels and are covered by contract hash and saved file', async t => {
  const candidate = nativeCandidate(locator.id, { role: 'r'.repeat(65), title: 't'.repeat(129),
    semantics: { AXDescription: { read: true, status: 'available', value: 'd'.repeat(129) } } });
  const f = await fixture(t, { candidates: [candidate, nativeCandidate(nativeId(2), { title: 'UNREFERENCED SECRET' })] });
  await f.inspect(); const model = JSON.parse(draft()); model.steps[0].narration = 'MODEL ALIAS MUST NOT BECOME A CONTROL LABEL';
  const p = await f.turn.prepare({ action: 'plan', draft: JSON.stringify(model) });
  assert.deepEqual(p.contract.controls, [{ id: locator.id, role: 'r'.repeat(64), title: 't'.repeat(128), description: 'd'.repeat(128) }]);
  assert(Object.isFrozen(p.contract.controls[0]));
  const { planHash, ...body } = p.contract; assert.equal(planHash, sha(JSON.stringify(body)));
  const file = path.join(f.store.workDir('a'), 'app-demos', p.contract.runId, 'plan.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), p.contract); assert(fs.statSync(file).size <= 131072);
  assert.equal(await f.turn.preview(f.args(p)), p.contract);
  fs.writeFileSync(file, JSON.stringify({ ...p.contract, controls: [{ ...p.contract.controls[0], title: 'MODEL ALIAS' }] }), { mode: 0o600 });
  await assert.rejects(f.turn.preview(f.args(p)), { code: 'APP_DEMO_INVALID' });
  assert(!f.events.includes('record-start'));
});

test('condition-only controls redact secure and unknown labels and admit descriptions only with native read evidence', async t => {
  const variants = [
    { secure: true, securityKnown: true }, { secure: false, securityKnown: false },
    { semantics: { AXDescription: { read: false, status: 'available', value: 'HIDDEN' } } },
    { semantics: { AXDescription: { read: true, status: 'unavailable', value: 'HIDDEN' } } },
    { semantics: { AXDescription: { read: true, status: 'available', value: 42 } } }
  ];
  const candidates = [nativeCandidate(locator.id), ...variants.map((v, i) => nativeCandidate(nativeId(i + 2), v))];
  const f = await fixture(t, { candidates }); await f.inspect();
  const model = JSON.parse(draft()); model.steps = variants.map((v, i) => ({ ...structuredClone(model.steps[0]), id: 'step-' + i,
    precondition: { kind: 'ax', locator: { id: nativeId(i + 2) }, property: 'exists', equals: true } }));
  const p = await f.turn.prepare({ action: 'plan', draft: JSON.stringify(model) });
  assert.equal(p.contract.controls.length, 6);
  for (const control of p.contract.controls.slice(1)) assert.equal(control.description, '');
  for (const control of p.contract.controls.slice(1, 3)) assert.equal(control.title, '');
  assert.equal(p.contract.controls[3].title, 'Native observed title');
  assert(!JSON.stringify(p.contract.controls).includes('HIDDEN'));
  const blocked = await fixture(t, { candidates }); await blocked.inspect();
  const unsafeAction = JSON.parse(draft()); unsafeAction.steps[0].action.locator = { id: nativeId(2) };
  await assert.rejects(blocked.turn.prepare({ action: 'plan', draft: JSON.stringify(unsafeAction) }), { code: 'APP_DEMO_INVALID' });
});

test('pretty persisted plan size is bounded including native control metadata before file creation', async t => {
  const candidates = Array.from({ length: 90 }, (_, i) => nativeCandidate(nativeId(i + 1), { role: '界'.repeat(64), title: '界'.repeat(128),
    semantics: { AXDescription: { read: true, status: 'available', value: '界'.repeat(128) } } }));
  const f = await fixture(t, { candidates }); await f.inspect();
  const base = JSON.parse(draft()).steps[0];
  const steps = Array.from({ length: 30 }, (_, i) => ({ ...structuredClone(base), id: 'step-' + i, narration: 'n'.repeat(1500),
    action: { type: 'press', locator: { id: nativeId(i * 3 + 1) } },
    precondition: { kind: 'ax', locator: { id: nativeId(i * 3 + 2) }, property: 'exists', equals: true },
    expected: { kind: 'ax', locator: { id: nativeId(i * 3 + 3) }, property: 'exists', equals: true } }));
  const input = draft({ steps }); assert(Buffer.byteLength(input) <= 65536);
  await assert.rejects(f.turn.prepare({ action: 'plan', draft: input }), error => error.code === 'APP_DEMO_INVALID' && /控件说明过大/.test(error.message));
  const runs = path.join(f.store.workDir('a'), 'app-demos');
  for (const id of fs.readdirSync(runs)) assert(!fs.existsSync(path.join(runs, id, 'plan.json')));
  assert(!f.events.includes('record-start')); assert(!f.events.includes('action'));
});
