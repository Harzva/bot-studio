'use strict';
// Controlled backend manifest fixtures: these bytes prove boundaries, not media decodability.
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto');
const { AppRecording, MAX_VIDEO } = require('../src/app-recording');
const target = { windowId: 42, pid: 1234, bundle: 'test.owned', launchDate: 1792713600 };
function fixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'partial-host-'));
  const f = { root, options: null, cancelCalls: 0, bots: new Map([['a', { id: 'a' }], ['b', { id: 'b' }]]) };
  const backend = { active: false, status: () => ({ supported: true, screenPermission: 'granted', microphonePermission: 'granted' }),
    start: async options => {
      backend.active = true; f.options = options;
      const finished = new Promise((resolve, reject) => { f.reject = error => { backend.active = !!error.processStillRunning; reject(error); }; });
      finished.catch(() => {});
      return { target: Object.freeze({ ...target }), finished, stop: () => finished,
        cancel: async () => { f.cancelCalls++; backend.active = false; f.reject(Object.assign(Error('cancelled'), { code: 'ABORTED' })); } };
    }, close: async () => { backend.active = false; f.reject?.(Object.assign(Error('closed'), { code: 'ABORTED' })); }
  };
  f.service = new AppRecording({ root, backend, getBot: id => f.bots.get(id) }); f.backend = backend;
  f.manifest = () => {
    const files = ['recording.mp4', 'frame-0.jpg'].map((name, index) => {
      const bytes = Buffer.from(index ? [255,216,255,0] : 'fixture movie');
      fs.writeFileSync(path.join(f.options.outputDir, name), bytes);
      return { name, size: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
    });
    return { schemaVersion: 1, stopReason: 'target-lost', mediaState: 'partial', publishable: false, target: { ...target }, files,
      video: { name: 'recording.mp4', width: 320, height: 240, durationSeconds: 0.5 } };
  };
  f.lose = manifest => f.reject(Object.assign(Error('original target closed'), { code: 'APP_RECORDING_TARGET_LOST', partialMedia: manifest }));
  t.after(async () => { f.service.assertOpen = () => {}; await f.service.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return f;
}
async function lose(f, manifest) { const done = f.service.active.done; f.lose(manifest); await assert.rejects(done, { code: 'APP_RECORDING_TARGET_LOST' }); }

test('confirmed target loss seals private exact material before freeing owner and never publishes or mints a token', async t => {
  const f = fixture(t), start = await f.service.start('a'), cleanup = f.service.claimCleanup('a', start.recordingId);
  const manifest = f.manifest(); let sealedAtRemember = false;
  const remember = f.service._remember.bind(f.service);
  f.service._remember = record => { sealedAtRemember = fs.existsSync(path.join(record.directory, 'partial-recording.json')); remember(record); };
  await lose(f, manifest);
  assert.equal(sealedAtRemember, true); assert.equal(f.service.active, null);
  const status = f.service.statusExact('a', start.recordingId);
  assert.equal(status.physicalClosure, true); assert.equal(status.mediaState, 'partial'); assert.equal(status.publishable, false);
  assert.deepEqual(status.partialSummary, { stopReason: 'target-lost', fileCount: 2, bytes: 17 });
  assert.equal(status.mediaError.code, 'APP_RECORDING_TARGET_LOST');
  status.mediaError.code = 'FORGED_STATUS'; status.partialSummary.fileCount = 999;
  assert.equal(f.service.statusExact('a', start.recordingId).partialSummary.fileCount, 2);
  const saved = JSON.parse(fs.readFileSync(path.join(f.root, start.recordingId, 'partial-recording.json')));
  assert.equal(saved.botId, 'a'); assert.equal(saved.recordingId, start.recordingId); assert.deepEqual(saved.partialMedia, manifest);
  assert.equal(fs.statSync(path.join(f.root, start.recordingId, 'partial-recording.json')).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(path.join(f.root, start.recordingId, 'recording.json')), false);
  assert.equal(f.service.status('a').recent, null); assert.deepEqual(f.service.listRecordings('a'), []);
  assert.throws(() => f.service.read('a', start.recordingId)); assert.equal(f.service.tokens.size, 0);
  await assert.rejects(f.service.stop('a', start.recordingId), { code: 'APP_RECORDING_TARGET_LOST' });
  await assert.rejects(f.service.stop('b', start.recordingId), /不属于/);
  assert.throws(() => f.service.statusExact('b', start.recordingId), /不属于/);
  const next = await f.service.start('b'); await cleanup.cancel(); cleanup.release();
  assert.equal(f.service.active.recordingId, next.recordingId); assert.equal(f.cancelCalls, 0);
  assert.equal(fs.existsSync(path.join(f.root, start.recordingId, 'partial-recording.json')), true);
});

test('private partial survives restart as failed exact status only and rejects tampered retained bytes', async t => {
  const f = fixture(t), start = await f.service.start('a'); await lose(f, f.manifest());
  const reopened = new AppRecording({ root: f.root, backend: f.backend, getBot: id => f.bots.get(id) });
  assert.equal(reopened.statusExact('a', start.recordingId).mediaState, 'partial');
  assert.equal(reopened.status('a').recent, null); assert.deepEqual(reopened.listRecordings('a'), []);
  await assert.rejects(reopened.stop('a', start.recordingId), { code: 'APP_RECORDING_TARGET_LOST' });
  assert.throws(() => reopened.statusExact('b', start.recordingId), /不属于/);
  fs.appendFileSync(path.join(f.root, start.recordingId, 'recording.mp4'), 'changed');
  assert.throws(() => reopened.statusExact('a', start.recordingId), /大小/);
  assert.equal(reopened.status('a').recent, null); await reopened.close();
});

for (const [name, mutate] of Object.entries({
  traversal: (m) => { m.files[0].name = '../recording.mp4'; },
  absolute: (m) => { m.files[0].name = '/tmp/recording.mp4'; },
  hash: m => { m.files[0].sha256 = '0'.repeat(64); },
  size: m => { m.files[0].size++; },
  aggregate: m => { m.files[0].size = MAX_VIDEO; m.files[1].size = 1; },
  duplicate: m => { m.files.push(m.files[0]); },
  identity: m => { m.target.pid++; },
  missingFrame: m => { m.files.pop(); },
  unusableVideo: m => { m.mediaState = 'unusable'; },
  noVideoEvidence: m => { delete m.video; },
  publishable: m => { m.publishable = true; },
  duration: m => { m.video.durationSeconds = Infinity; },
  symlink: (m, f) => { const file = path.join(f.options.outputDir, m.files[0].name); fs.unlinkSync(file); fs.symlinkSync('/etc/hosts', file); },
  hardlink: (m, f) => { const file = path.join(f.options.outputDir, m.files[0].name); fs.linkSync(file, path.join(f.root, 'other-link')); },
  undeclaredFile: (m, f) => fs.writeFileSync(path.join(f.options.outputDir, 'other.txt'), 'private'),
  missingIdentity: (m, f) => { f.service.active.target = undefined; }
})) test(`host independently rejects ${name} partial evidence without publishing or retaining`, async t => {
  const f = fixture(t), start = await f.service.start('a'), manifest = f.manifest(); mutate(manifest, f); await lose(f, manifest);
  assert.equal(fs.existsSync(path.join(f.root, start.recordingId)), false);
  const status = f.service.statusExact('a', start.recordingId); assert.equal(status.mediaState, 'unusable'); assert.equal(status.publishable, false);
  assert.equal(status.physicalClosure, true); assert.equal(status.partialSummary, undefined);
  await assert.rejects(f.service.stop('a', start.recordingId), { code: 'APP_RECORDING_TARGET_LOST' });
});

test('known target loss with unusable native evidence is retained truthfully without a playable summary', async t => {
  const f = fixture(t), start = await f.service.start('a'), manifest = f.manifest(); manifest.mediaState = 'unusable'; delete manifest.video;
  await lose(f, manifest); const status = f.service.statusExact('a', start.recordingId);
  assert.equal(status.mediaState, 'unusable'); assert.equal(status.publishable, false); assert.equal(status.partialSummary.fileCount, 2);
  assert.equal(fs.existsSync(path.join(f.root, start.recordingId, 'partial-recording.json')), true);
});

test('manifest write failure remains a known closed media failure and releases no publication authority', async t => {
  const f = fixture(t), start = await f.service.start('a'), manifest = f.manifest();
  const open = fs.openSync, manifestPath = path.join(f.options.outputDir, 'partial-recording.json');
  fs.openSync = (file, ...args) => { if (file === manifestPath) throw Object.assign(Error('storage full'), { code: 'ENOSPC' }); return open(file, ...args); };
  try { await lose(f, manifest); } finally { fs.openSync = open; }
  assert.equal(f.service.active, null);
  const status = f.service.statusExact('a', start.recordingId);
  assert.equal(status.mediaState, 'unusable'); assert.equal(status.mediaError.partialSealError.code, 'ENOSPC');
  assert.equal(status.mediaError.partialSealError.message.includes(f.root), false);
  await assert.rejects(f.service.stop('a', start.recordingId), { code: 'APP_RECORDING_TARGET_LOST' });
  assert.equal(fs.existsSync(path.join(f.root, start.recordingId)), false);
});

test('unknown physical closure fences ownership and never seals partial files', async t => {
  const f = fixture(t), start = await f.service.start('a'), done = f.service.active.done, manifest = f.manifest();
  f.reject(Object.assign(Error('process closure unknown'), { code: 'APP_RECORDING_TARGET_LOST', processStillRunning: true, partialMedia: manifest }));
  await assert.rejects(done); const status = f.service.statusExact('a', start.recordingId);
  assert.equal(status.physicalClosure, false); assert.equal(status.publishable, false); assert.equal(status.partialSummary, undefined);
  assert.throws(() => f.service.release('a', start.recordingId)); await assert.rejects(f.service.start('b'), { code: 'APP_RECORDING_BUSY' });
  assert.equal(fs.existsSync(path.join(f.root, start.recordingId, 'partial-recording.json')), false);
});

test('abort, revoked cleanup authority and deleted owner cannot preserve target-loss payloads', async t => {
  for (const kind of ['abort', 'guard', 'owner']) await t.test(kind, async t => {
    const f = fixture(t), controller = new AbortController(); let allowed = true;
    const start = await f.service.start('a', { signal: controller.signal, cleanupGuard: () => { if (!allowed) throw Error('turn revoked'); } });
    const manifest = f.manifest(); if (kind === 'abort') controller.abort(); else if (kind === 'guard') allowed = false; else f.bots.delete('a');
    await lose(f, manifest); assert.equal(fs.existsSync(path.join(f.root, start.recordingId)), false);
    assert.equal(f.service.statusExact('a', start.recordingId).publishable, false);
  });
});

test('stop rejection cannot clear exact owner until asynchronous cleanup authority and sealing settle', async t => {
  const f = fixture(t); let allow;
  const gate = new Promise(resolve => { allow = resolve; });
  const start = await f.service.start('a', { cleanupGuard: () => gate }), cleanup = f.service.claimCleanup('a', start.recordingId);
  const stop = f.service.stop('a', start.recordingId); stop.catch(() => {});
  f.lose(f.manifest()); await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.service.active.recordingId, start.recordingId);
  assert.equal(cleanup.statusExact().physicalClosure, true);
  assert.notEqual(cleanup.statusExact().state, 'closed'); assert.throws(() => cleanup.release());
  await assert.rejects(f.service.start('b'), { code: 'APP_RECORDING_BUSY' });
  allow(); await assert.rejects(stop, { code: 'APP_RECORDING_TARGET_LOST' });
  assert.equal(f.service.active, null); assert.equal(cleanup.statusExact().mediaState, 'partial'); cleanup.release();
  assert.equal(fs.existsSync(path.join(f.root, start.recordingId, 'partial-recording.json')), true);
});

test('room partial remains exact held until release and scoped revocation forbids retention', async t => {
  for (const revoke of [false, true]) await t.test(revoke ? 'revoked' : 'retained', async t => {
    const f = fixture(t), scope = { spaceId: 's', hallId: 'h', matchId: 'm', viewBotId: 'v', initiatorBotId: 'a' };
    let authorized = true; f.service.authorizeScope = () => authorized;
    const start = f.service.reserve('a', { scope });
    await f.service.startReserved('a', start.recordingId, { targetId: 'a'.repeat(32) });
    const manifest = f.manifest(); if (revoke) authorized = false; await lose(f, manifest);
    assert.equal(f.service.active.recordingId, start.recordingId);
    const status = f.service.statusExact('a', start.recordingId); assert.equal(status.mediaState, revoke ? 'unusable' : 'partial');
    await assert.rejects(f.service.stop('a', start.recordingId), { code: 'APP_RECORDING_TARGET_LOST' });
    f.service.release('a', start.recordingId); assert.equal(f.service.active, null);
    assert.equal(fs.existsSync(path.join(f.root, start.recordingId, 'partial-recording.json')), !revoke);
  });
});

test('ordinary cancel deletes supplied target-loss material and never seals a partial', async t => {
  const f = fixture(t), start = await f.service.start('a'); f.manifest();
  await f.service.cancel('a', start.recordingId);
  assert.equal(fs.existsSync(path.join(f.root, start.recordingId)), false);
  assert.equal(f.service.statusExact('a', start.recordingId).mediaState, 'unusable');
  assert.equal((await f.service.stop('a', start.recordingId)).cancelled, true);
});

test('secondary deletion failure preserves the original terminal media error and physical closure', async t => {
  const f = fixture(t), start = await f.service.start('a'), originalRemove = fs.rmSync;
  fs.rmSync = (file, options) => { if (file === f.options.outputDir) throw Error('disk unavailable'); return originalRemove(file, options); };
  try { await lose(f, undefined); }
  finally { fs.rmSync = originalRemove; }
  assert.equal(f.service.active, null); assert.equal(f.service.statusExact('a', start.recordingId).physicalClosure, true);
  await assert.rejects(f.service.stop('a', start.recordingId), { code: 'APP_RECORDING_TARGET_LOST' });
});


test('named file replacement during verification is rejected despite matching hashed descriptor bytes', async t => {
  const f = fixture(t), start = await f.service.start('a'), manifest = f.manifest();
  const movie = path.join(f.options.outputDir, 'recording.mp4'), inode = fs.statSync(movie).ino, read = fs.readSync;
  let swapped = false;
  fs.readSync = (fd, ...args) => {
    const bytes = read(fd, ...args);
    if (!swapped && fs.fstatSync(fd).ino === inode) { swapped = true; const original = fs.readFileSync(movie); fs.unlinkSync(movie); fs.writeFileSync(movie, original); }
    return bytes;
  };
  try { await lose(f, manifest); } finally { fs.readSync = read; }
  assert.equal(swapped, true); assert.equal(fs.existsSync(path.join(f.root, start.recordingId)), false);
  assert.equal(f.service.statusExact('a', start.recordingId).mediaState, 'unusable');
});
