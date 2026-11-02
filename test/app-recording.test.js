'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { AppRecording } = require('../src/app-recording');
const { createAppObservationTool } = require('../src/app-observation-tools');

function fixture(t, { permission = 'granted', corrupt = false } = {}) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'openbot-recording-test-'));
  let finish, reject, calls = 0, cancelled = 0, observed;
  const bots = new Map([['a', { id: 'a', messages: [] }], ['b', { id: 'b' }], ['remote', { id: 'remote', executionLocation: 'node' }]]);
  const backend = { status: () => ({ supported: true, screenPermission: 'granted', microphonePermission: permission }),
    start: async options => {
      calls++; observed = options;
      const finished = new Promise((yes, no) => { finish = yes; reject = no; }); finished.catch(() => {});
      const output = () => {
        const videoPath = path.join(options.outputDir, 'recording.mp4');
        fs.writeFileSync(videoPath, corrupt ? 'not-a-video' : Buffer.concat([Buffer.from([0,0,0,24]),Buffer.from('ftypisom'),Buffer.alloc(128)]));
        const frames = [0, 0.5].map((atSeconds, i) => { const file = path.join(options.outputDir, `f${i}.jpg`); fs.writeFileSync(file, Buffer.from([255,216,255,0,i])); return { atSeconds, path: file }; });
        return { videoPath, width: 1200, height: 800, durationSeconds: 1, frames, audio: { system: true, microphone: true }, systemAudioScope: 'system-wide',
          audioSampleCounts: { system: 48000, microphone: 48000 }, audioSampleDurationSeconds: { system: 1, microphone: 1 }, audioTrackCount: 1, stopReason: 'manual' };
      };
      const cancel = async () => { cancelled++; reject(Object.assign(Error('cancelled'), { code: 'ABORTED' })); };
      options.signal.addEventListener('abort', cancel, { once: true });
      return { targetName: 'Safari', finished, stop: async () => { finish(output()); return finished; }, cancel, auto: () => finish(output()) };
    }
  };
  const service = new AppRecording({ root, backend, getBot: id => bots.get(id) });
  t.after(async () => { await service.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { service, bots, root, backend, reject: e => reject(e), finish: value => finish(value), get calls() { return calls; }, get cancelled() { return cancelled; }, get observed() { return observed; } };
}

test('real recording service persists separate bounded media and attaches timestamped image bytes', async t => {
  const { service, root } = fixture(t);
  const started = await service.start('a', { source: 'application', targetId: 'a'.repeat(32) });
  assert.equal(service.status('b').active.recordingId, started.recordingId);
  assert.equal(service.status('b').active.targetName, 'Safari');
  const result = await service.stop('a', started.recordingId);
  assert.equal(result.frameCount, 2); assert.equal(service.status('a').active, null);
  const exact = service.statusExact('a', started.recordingId);
  assert.equal(exact.mediaState, 'complete'); assert.equal(exact.publishable, true); assert.equal(exact.physicalClosure, true);
  const reopened = new AppRecording({ root, backend: { status: () => ({ supported: true }) }, getBot: id => id === 'a' ? { id } : null });
  assert.equal(reopened.statusExact('a', started.recordingId).mediaState, 'complete');
  assert.equal(reopened.statusExact('a', started.recordingId).publishable, true);
  assert.equal(fs.statSync(path.join(root, started.recordingId, 'video.mp4')).mode & 0o777, 0o600);
  const messages = service.attach('a', started.recordingId, [{ role: 'user', content: 'what changed?' }]);
  assert.equal(messages[0].content.filter(x => x.type === 'image_url').length, 2);
  assert.match(messages[0].content.find(x => x.type === 'text' && /音轨/.test(x.text)).text, /没有|仅保存在/);
  assert.equal(service.readFrame('a', started.recordingId, 1).atSeconds, 0.5);
});
test('a different Bot cannot stop or read a recording', async t => {
  const { service } = fixture(t), started = await service.start('a');
  await assert.rejects(service.stop('b', started.recordingId), /不属于/);
  await service.stop('a', started.recordingId);
  assert.throws(() => service.read('b', started.recordingId), /不属于/);
});
test('export reads only finalized owned MP4 bytes and rejects unfinished, foreign, replaced and truncated media', async t => {
  const f = fixture(t), started = await f.service.start('a');
  assert.throws(() => f.service.readVideoForExport('a', started.recordingId));
  const result = await f.service.stop('a', started.recordingId);
  const exported = f.service.readVideoForExport('a', started.recordingId);
  assert.equal(exported.bytes.length, result.bytes); assert.equal(exported.bytes.toString('ascii', 4, 8), 'ftyp');
  assert.match(exported.sha256, /^[a-f0-9]{64}$/);
  assert.throws(() => f.service.readVideoForExport('b', started.recordingId), /不属于/);
  const file = path.join(f.root, started.recordingId, 'video.mp4'), original = file + '.original';
  fs.renameSync(file, original); fs.symlinkSync(original, file);
  assert.throws(() => f.service.readVideoForExport('a', started.recordingId));
  fs.unlinkSync(file); fs.writeFileSync(file, exported.bytes.subarray(0, 12));
  assert.throws(() => f.service.readVideoForExport('a', started.recordingId));
});

test('browser recording tool accepts only bounded audio/duration options and cannot supply a target window', async () => {
  const tool = createAppObservationTool(), calls = [], deps = { appObserve: async args => { calls.push(args); return { ok: true }; } };
  await tool.run({ action: 'start-browser-recording' }, deps);
  await tool.run({ action: 'start-browser-recording', audioMode: 'system', maxDurationSeconds: 180 }, deps);
  for (const value of [{ source: 'screen' }, { targetId: 'a'.repeat(32) }, { windowId: 123 }, { botId: 'other' }, { audioMode: 'silent' }, { maxDurationSeconds: 181 }, { maxDurationSeconds: 0 }, { maxDurationSeconds: 2.5 }]) {
    await assert.rejects(tool.run({ action: 'start-browser-recording', ...value }, deps), { code: 'INVALID_PARAMS' });
  }
  assert.equal(calls.length, 2);
});
test('missing microphone permission prevents process launch and never downgrades to silent video', async t => {
  const f = fixture(t, { permission: 'denied' });
  await assert.rejects(f.service.start('a'), { code: 'APP_RECORDING_PERMISSION_REQUIRED' }); assert.equal(f.calls, 0);
});
test('remote Bots and invalid source capabilities are rejected', async t => {
  const { service } = fixture(t);
  await assert.rejects(service.start('remote'), { code: 'APP_RECORDING_LOCAL_ONLY' });
  await assert.rejects(service.start('a', { source: 'application', targetId: 'window:123' }), { code: 'APP_RECORDING_INVALID' });
  await assert.rejects(service.start('a', { source: 'screen', targetId: 'a'.repeat(32) }), { code: 'APP_RECORDING_INVALID' });
});
test('single global active recording and stop idempotence', async t => {
  const f = fixture(t), started = await f.service.start('a');
  await assert.rejects(f.service.start('b'), { code: 'APP_RECORDING_BUSY' });
  const first = await f.service.stop('a', started.recordingId), second = await f.service.stop('a', started.recordingId);
  assert.deepEqual(second, first); assert.equal(f.calls, 1);
});
test('acknowledged exact cleanup survives revoked turn and cannot affect a later recording', async t => {
  const f = fixture(t), first = await f.service.start('a');
  assert.throws(() => f.service.claimCleanup('b', first.recordingId), /属于/);
  const cleanup = f.service.claimCleanup('a', first.recordingId);
  f.service.assertOpen = () => { throw Error('turn closed'); };
  f.bots.delete('a');
  await assert.rejects(f.service.cancel('a', first.recordingId), /turn closed/);
  await cleanup.cancel(); assert.equal(cleanup.statusExact().state, 'closed'); cleanup.release();
  f.service.assertOpen = () => {};
  const next = await f.service.start('b'), cancelled = f.cancelled;
  await cleanup.cancel(); cleanup.release();
  assert.equal(f.service.active.recordingId, next.recordingId);
  assert.equal(f.cancelled, cancelled);
});
test('cleanup capability cannot be minted from an unstarted reservation', async t => {
  const f = fixture(t);
  f.service.authorizeScope = () => true;
  const reserved = f.service.reserve('a', { scope: { spaceId: 's', hallId: 'h', matchId: 'm', viewBotId: 'b', initiatorBotId: 'a' } });
  assert.throws(() => f.service.claimCleanup('a', reserved.recordingId), /已确认开始/);
  await f.service.cancel('a', reserved.recordingId);
  f.service.release('a', reserved.recordingId);
});
test('uncertain physical close retains exact cleanup and blocks a newer recording', async t => {
  const f = fixture(t), first = await f.service.start('a');
  const cleanup = f.service.claimCleanup('a', first.recordingId);
  f.service.active.cleanupUnconfirmed = true;
  f.backend.active = true; // The native process still exists after the abort.
  f.backend.close = async () => { throw Object.assign(Error('still running'), { code: 'APP_RECORDING_CLOSE_FAILED' }); };
  await assert.rejects(cleanup.cancel(), /still running/);
  assert.notEqual(cleanup.statusExact().state, 'closed');
  assert.throws(() => cleanup.release(), /物理结束/);
  await assert.rejects(f.service.start('b'), { code: 'APP_RECORDING_BUSY' });
  f.backend.close = async () => { f.backend.active = false; };
  await cleanup.cancel(); cleanup.release(); assert.equal(f.service.active, null);
});
test('switching to a remote Bot keeps the global stop target available', async t => {
  const f = fixture(t), started = await f.service.start('a');
  const status = f.service.status('remote');
  assert.equal(status.supported, false);
  assert.equal(status.active.recordingId, started.recordingId);
  assert.equal(status.active.botId, 'a');
  await f.service.stop('a', started.recordingId);
});
test('deleting the owner cannot strand a recording or publish ownerless media', async t => {
  const f = fixture(t), started = await f.service.start('a');
  f.bots.delete('a');
  assert.equal(f.service.status('a').active.recordingId, started.recordingId);
  await assert.rejects(f.service.stop('a', started.recordingId), { code: 'APP_RECORDING_CANCELLED' });
  assert.equal(f.service.active, null);
  assert.equal(fs.existsSync(path.join(f.root, started.recordingId)), false);
  assert(f.cancelled > 0);
});
test('restart recovers a finalized private video but never unfinished media', async t => {
  const f = fixture(t), started = await f.service.start('a');
  await f.service.stop('a', started.recordingId);
  fs.mkdirSync(path.join(f.root, 'f'.repeat(32)));
  fs.writeFileSync(path.join(f.root, 'f'.repeat(32), 'recording.mp4'), 'partial');
  const restarted = new AppRecording({ root: f.root, backend: f.backend, getBot: id => f.bots.get(id) });
  assert.equal(restarted.status('a').recent.recordingId, started.recordingId);
  assert.equal(restarted.status('a').active, null);
  assert.equal(restarted.status('b').recent, null);
  await restarted.close();
});
test('cancel and application shutdown remove unfinished output', async t => {
  const f = fixture(t), start = await f.service.start('a');
  await f.service.cancel('a', start.recordingId);
  assert.equal(fs.existsSync(path.join(f.root, start.recordingId)), false); assert(f.cancelled > 0);
  const next = await f.service.start('b'); await f.service.close();
  assert.equal(fs.existsSync(path.join(f.root, next.recordingId)), false);
});
test('permission/target error is preserved without publishing a recording', async t => {
  const f = fixture(t); await f.service.start('a'); const done = f.service.active.done;
  f.reject(Object.assign(Error('selected Safari closed'), { code: 'TARGET_CLOSED' }));
  await assert.rejects(done, /Safari closed/);
  assert.equal(f.service.status('a').recent, null); assert.match(f.service.status('a').error, /Safari closed/);
});
test('corrupt video cannot become a successful attachment', async t => {
  const f = fixture(t, { corrupt: true }), started = await f.service.start('a');
  await assert.rejects(f.service.stop('a', started.recordingId), /MP4/);
  assert.equal(f.service.status('a').recent, null);
});
test('playback uses private expiring token and bounded range streaming', async t => {
  const f = fixture(t), started = await f.service.start('a'); await f.service.stop('a', started.recordingId);
  const clip = f.service.read('a', started.recordingId);
  assert(!clip.mediaUrl.includes(f.root));
  const response = await f.service.mediaResponse(new Request(clip.mediaUrl, { headers: { range: 'bytes=4-7' } }));
  assert.equal(response.status, 206); assert.equal(await response.text(), 'ftyp');
  assert.equal((await f.service.mediaResponse(new Request(clip.mediaUrl, { headers: { range: 'bytes=99999-' } }))).status, 416);
  assert.equal((await f.service.mediaResponse(new Request(clip.mediaUrl.replace(started.recordingId, 'a'.repeat(32))))).status, 404);
  f.service.now = () => Date.now() + 11 * 60 * 1000;
  assert.equal((await f.service.mediaResponse(new Request(clip.mediaUrl))).status, 404);
});
test('symlink media cannot be read through playback token', async t => {
  const f = fixture(t), started = await f.service.start('a'); await f.service.stop('a', started.recordingId);
  const clip = f.service.read('a', started.recordingId), video = path.join(f.root, started.recordingId, 'video.mp4');
  fs.unlinkSync(video); fs.symlinkSync('/etc/hosts', video);
  assert.equal((await f.service.mediaResponse(new Request(clip.mediaUrl))).status, 404);
});
test('sent recording is no longer offered as unsent', async t => {
  const f = fixture(t), started = await f.service.start('a'); await f.service.stop('a', started.recordingId);
  f.bots.get('a').messages.push({ appRecording: { recordingId: started.recordingId } });
  assert.equal(f.service.status('a').recent, null);
});
test('Bot recording tool validates duration and frame references before dispatch', async () => {
  const tool = createAppObservationTool(), calls = [], deps = { appObserve: async value => { calls.push(value); return value; } };
  await tool.run({ action: 'record', source: 'app', durationSeconds: 3 }, deps);
  await tool.run({ action: 'read-recording', recordingId: 'a'.repeat(32), frameIndex: 1 }, deps);
  for (const input of [{ action: 'record', durationSeconds: 0 }, { action: 'record', durationSeconds: 31 },
    { action: 'record', source: 'application' }, { action: 'read-recording', recordingId: 'a'.repeat(32), frameIndex: 6 },
    { action: 'stop-recording', recordingId: 'a'.repeat(32), frameIndex: 0 }, { action: 'recording-status', source: 'app' }]) {
    await assert.rejects(tool.run(input, deps), { code: 'INVALID_PARAMS' });
  }
  assert.equal(calls.length, 2);
});
test('recording frame budget reaches the model without increasing ordinary screen history', async () => {
  const { runToolLoop } = require('../src/tools');
  for (const [maxImages, expected] of [[undefined, 2], [6, 6], [99, 6]]) {
    const frames = Array.from({length: 6}, (_, i) => ({type: 'image_url', image_url: {url: 'data:image/jpeg;base64,' + Buffer.from('frame'+i).toString('base64')}}));
    await runToolLoop({ messages: [{role:'user', content:frames}], allowedTools: [], maxImages,
      callModel: async ({messages}) => {
        const sent = messages.flatMap(m=>m.content).filter(b=>b.type==='image_url');
        assert.equal(sent.length, expected);
        assert.deepEqual(sent, frames.slice(-expected));
        return {content:'received'};
      }
    });
  }
});
test('recording finalization gets its own timeout without extending ordinary observation calls', async () => {
  const { createToolPolicy } = require('../src/tools');
  for (const [args, succeeds] of [[{action:'record', source:'app', durationSeconds:1}, true], [{action:'recording-status'}, false]]) {
    const policy = createToolPolicy({ allowedTools:['app_observe'], toolTimeoutMs:20, appRecordingTimeoutMs:1000,
      callModel:async()=>({content:'done'}), deps:{appObserve:async()=>{
        await new Promise(resolve=>setTimeout(resolve,100)); return {ok:true};
      }} });
    const [call] = policy.acceptReply({message:{role:'assistant', content:'', tool_calls:[{id:'timeout-check', type:'function', function:{name:'app_observe', arguments:JSON.stringify(args)}}]}});
    const {outcome} = await policy.executeCall(call);
    assert.equal(outcome.ok, succeeds, JSON.stringify(outcome));
    if (!succeeds) assert.equal(outcome.code, 'TIMEOUT');
  }
});
