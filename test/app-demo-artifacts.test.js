'use strict';
// Filesystem fixtures only: the .mp4 bytes below are NOT playable-media evidence.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { Store } = require('../src/store');
const viewer = require('../src/file-viewer');
const { publishDemoArtifacts, LIMITS } = require('../src/app-demo-artifacts');
const VOLUME = '/Volumes/酷狼';
const UUID = 'E5044FBA-A5A7-3437-8953-7D9124EB9EBC';
const volumeInfo = execFileSync('/usr/sbin/diskutil', ['info', '-plist', VOLUME], { encoding: 'utf8' });
assert.match(volumeInfo, new RegExp('<key>VolumeUUID</key>\\s*<string>' + UUID + '</string>'));
assert.match(volumeInfo, /<key>MountPoint<\/key>\s*<string>\/Volumes\/酷狼<\/string>/);
const parent = path.join(VOLUME, '构建产物/OpenBot/app-demo-artifacts-fixtures');
fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(parent, 'fixture-')); fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(path.join(dir, 'profile'));
  const state = { bots: [{ id: 'alpha', files: [], messages: [] }, { id: 'beta', files: [], messages: [] }] };
  assert.equal(store.save(state).ok, true);
  const sourceRoot = path.join(store.workDir('alpha'), 'app-demos/run_one');
  fs.mkdirSync(path.join(sourceRoot, 'export'), { recursive: true, mode: 0o700 });
  fs.chmodSync(sourceRoot, 0o700);
  const data = { film: Buffer.from('FIXTURE ONLY: not encoded MP4\0\xff', 'utf8'), captions: Buffer.from('1\n00:00:00,000 --> 00:00:01,000\nOwned fixture\n') };
  const artifacts = Object.entries(data).map(([kind, bytes]) => {
    const file = path.join(sourceRoot, 'export', kind === 'film' ? 'film.mp4' : 'captions.srt');
    fs.writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
    return { kind, path: file, sha256: hash(bytes) };
  });
  const cards = [];
  const options = { store, botId: 'alpha', runId: 'run_one', sourceRoot, artifacts,
    guard: async identity => { assert.deepEqual(identity, { botId: 'alpha', runId: 'run_one' }); },
    presentFile: async (botId, name) => { cards.push({ botId, name }); return { ok: true }; } };
  const names = () => fs.existsSync(store.spaceDir('alpha')) ? fs.readdirSync(store.spaceDir('alpha')) : [];
  return { dir, store, state, sourceRoot, data, artifacts, cards, options, names };
}

test('verified bytes publish to the same real Store Space and existing viewer/card contract', async t => {
  const f = fixture(t), result = await publishDemoArtifacts(f.options);
  assert.equal(result.ok, true); assert.equal(result.cards.length, 2);
  assert.deepEqual(result.receipts.map(r => [r.published, r.verified, r.presentation]), [[true, true, 'acknowledged'], [true, true, 'acknowledged']]);
  for (const receipt of result.receipts) {
    const resolved = viewer.resolveSpaceFile(f.store, 'alpha', receipt.name);
    assert.equal(hash(fs.readFileSync(resolved.filePath)), receipt.sha256);
    assert.equal(fs.statSync(resolved.filePath).nlink, 1);
    assert.equal(fs.statSync(resolved.filePath).mode & 0o777, 0o600);
    assert.deepEqual(fs.readFileSync(f.artifacts.find(a => a.kind === receipt.artifact).path), f.data[receipt.artifact]);
  }
  assert.deepEqual(result.cards.map(c => c.kind), ['video', 'text']); // Current host viewer supplies SRT classification.
  assert(!JSON.stringify(result).includes(f.dir));
  assert(!fs.existsSync(f.store.spaceDir('beta')));
  assert.equal(f.store.load().bots[0].files.length, 0); // No new metadata DB or speculative persistence.
});

test('exact source Bot/run binding and persisted Bot existence are mandatory', async t => {
  const f = fixture(t);
  for (const change of [{ botId: 'beta' }, { runId: '../run_one' }, { sourceRoot: f.sourceRoot + '/..' }]) {
    const result = await publishDemoArtifacts({ ...f.options, ...change });
    assert.equal(result.ok, false); assert.equal(result.cards.length, 0);
  }
  f.state.bots = f.state.bots.filter(b => b.id !== 'alpha'); f.store.save(f.state);
  assert.equal((await publishDemoArtifacts(f.options)).code, 'DEMO_ARTIFACT_BOT');
  assert.deepEqual(f.names(), []); assert.equal(f.cards.length, 0);
});

test('pre-cancelled and guard-denied calls publish nothing', async t => {
  const f = fixture(t), controller = new AbortController(); controller.abort();
  assert.equal((await publishDemoArtifacts({ ...f.options, signal: controller.signal })).code, 'ABORTED');
  assert.equal((await publishDemoArtifacts({ ...f.options, guard: async () => false })).code, 'ABORTED');
  assert.deepEqual(f.names(), []); assert.equal(f.cards.length, 0);
});

test('all SHA values are checked before either file is committed', async t => {
  const f = fixture(t);
  const result = await publishDemoArtifacts({ ...f.options, artifacts: [f.artifacts[0], { ...f.artifacts[1], sha256: '0'.repeat(64) }] });
  assert.equal(result.code, 'DEMO_ARTIFACT_CHANGED');
  assert.equal(result.receipts.some(r => r.published), false);
  assert.deepEqual(f.names(), []); assert.equal(f.cards.length, 0);
});

test('source symlinks, hardlinks, outside paths and linked run directories are refused', async t => {
  const f = fixture(t), original = f.artifacts[0].path, retained = path.join(f.dir, 'retained');
  fs.renameSync(original, retained); fs.symlinkSync(retained, original);
  assert.equal((await publishDemoArtifacts(f.options)).ok, false); fs.unlinkSync(original);
  fs.linkSync(retained, original);
  assert.equal((await publishDemoArtifacts(f.options)).ok, false); fs.unlinkSync(original); fs.renameSync(retained, original);
  assert.equal((await publishDemoArtifacts({ ...f.options, artifacts: [{ ...f.artifacts[0], path: path.join(f.dir, 'film.mp4') }, f.artifacts[1]] })).code, 'DEMO_ARTIFACT_PATH');
  const moved = f.sourceRoot + '-retained'; fs.renameSync(f.sourceRoot, moved); fs.symlinkSync(moved, f.sourceRoot);
  assert.equal((await publishDemoArtifacts(f.options)).code, 'DEMO_ARTIFACT_PATH');
  assert.deepEqual(f.names(), []);
});

test('private root, file write permissions, nonempty and existing import size limits are enforced', async t => {
  const f = fixture(t), file = f.artifacts[0].path;
  fs.chmodSync(f.sourceRoot, 0o755);
  assert.equal((await publishDemoArtifacts(f.options)).code, 'DEMO_ARTIFACT_PATH'); fs.chmodSync(f.sourceRoot, 0o700);
  fs.chmodSync(file, 0o622);
  assert.equal((await publishDemoArtifacts(f.options)).code, 'DEMO_ARTIFACT_FILE'); fs.chmodSync(file, 0o600);
  fs.truncateSync(file, 0);
  assert.equal((await publishDemoArtifacts(f.options)).code, 'DEMO_ARTIFACT_LIMIT');
  fs.truncateSync(file, LIMITS.film + 1);
  assert.equal((await publishDemoArtifacts(f.options)).code, 'DEMO_ARTIFACT_LIMIT');
  assert.deepEqual(f.names(), []);
});

test('cancellation after async staging cleans only own intermediates, before any publication', async t => {
  const f = fixture(t), controller = new AbortController();
  const result = await publishDemoArtifacts({ ...f.options, signal: controller.signal, guard: async () => {
    if (f.names().some(name => name.startsWith('.demo-'))) controller.abort();
  } });
  assert.equal(result.code, 'ABORTED'); assert.equal(result.receipts.some(r => r.published), false);
  assert.deepEqual(f.names(), []); assert.equal(f.cards.length, 0);
});

test('an existing writable or linked destination cannot receive a publication', async t => {
  const f = fixture(t), dir = f.store.ensureSpace('alpha');
  fs.chmodSync(dir, 0o777);
  assert.equal((await publishDemoArtifacts(f.options)).code, 'DEMO_ARTIFACT_PATH');
  assert.deepEqual(f.names(), []); fs.chmodSync(dir, 0o700);
  fs.renameSync(dir, dir + '-retained'); fs.symlinkSync(dir + '-retained', dir);
  assert.equal((await publishDemoArtifacts(f.options)).ok, false);
  assert.deepEqual(fs.readdirSync(dir + '-retained'), []);
});

test('source changes across asynchronous boundaries are detected without publishing stale bytes', async t => {
  const f = fixture(t); let changed = false;
  const result = await publishDemoArtifacts({ ...f.options, guard: async () => {
    if (!changed && f.names().some(name => name.startsWith('.demo-'))) {
      changed = true; fs.writeFileSync(f.artifacts[0].path, Buffer.alloc(f.data.film.length, 65));
    }
  } });
  assert.equal(changed, true); assert.equal(result.code, 'DEMO_ARTIFACT_CHANGED'); assert.deepEqual(f.names(), []);
});

test('root replacement and staged-file substitution across guard awaits cannot publish', async t => {
  const f = fixture(t); let replaced = false;
  const result = await publishDemoArtifacts({ ...f.options, guard: async () => {
    if (!replaced && f.names().some(name => name.startsWith('.demo-'))) {
      replaced = true;
      fs.renameSync(f.sourceRoot, f.sourceRoot + '-old'); fs.mkdirSync(f.sourceRoot, { mode: 0o700 });
    }
  } });
  assert.equal(replaced, true); assert.equal(result.code, 'DEMO_ARTIFACT_CHANGED'); assert.deepEqual(f.names(), []);
  const g = fixture(t); let swapped = false;
  const substituted = await publishDemoArtifacts({ ...g.options, guard: async () => {
    const temp = g.names().find(name => name.startsWith('.demo-'));
    if (temp && !swapped) {
      swapped = true; const file = path.join(g.store.spaceDir('alpha'), temp);
      fs.unlinkSync(file); fs.writeFileSync(file, g.data.film, { flag: 'wx', mode: 0o600 });
    }
  } });
  assert.equal(swapped, true); assert.equal(substituted.code, 'DEMO_ARTIFACT_CHANGED');
  assert.equal(substituted.receipts.some(r => r.published), false); assert.deepEqual(g.names(), []);
});

test('existing targets including symlinks are never overwritten, and no automatic retry occurs', async t => {
  const f = fixture(t), first = await publishDemoArtifacts(f.options);
  const prior = first.cards.map(c => fs.readFileSync(path.join(f.store.spaceDir('alpha'), c.name)));
  const second = await publishDemoArtifacts(f.options);
  assert.equal(second.code, 'EEXIST'); assert.equal(second.receipts.some(r => r.published), false);
  first.cards.forEach((c, i) => assert.deepEqual(fs.readFileSync(path.join(f.store.spaceDir('alpha'), c.name)), prior[i]));
  const target = path.join(f.store.spaceDir('alpha'), first.cards[0].name);
  fs.unlinkSync(target); fs.symlinkSync(f.artifacts[0].path, target);
  assert.equal((await publishDemoArtifacts(f.options)).ok, false); assert.equal(fs.lstatSync(target).isSymbolicLink(), true);
  assert.equal(f.names().some(n => n.startsWith('.demo-')), false);
});

test('presentation failure retains an honest published receipt and unknown card outcome', async t => {
  const f = fixture(t); let calls = 0;
  const result = await publishDemoArtifacts({ ...f.options, presentFile: async () => { calls++; throw Error('sent then disconnected'); } });
  assert.equal(result.ok, false); assert.equal(calls, 1);
  assert.equal(result.receipts[0].published, true); assert.equal(result.receipts[0].verified, true);
  assert.equal(result.receipts[0].presentation, 'unknown'); assert.equal(result.receipts[1].published, false);
  assert.equal(result.cards.length, 1); assert.equal(f.names().length, 1);
});

test('stop or Bot removal after first card preserves it and prevents second publication', async t => {
  const f = fixture(t), controller = new AbortController();
  const result = await publishDemoArtifacts({ ...f.options, signal: controller.signal, presentFile: async () => { controller.abort(); return { ok: true }; } });
  assert.equal(result.code, 'ABORTED'); assert.equal(result.receipts[0].presentation, 'acknowledged');
  assert.deepEqual(result.receipts.map(r => r.published), [true, false]); assert.equal(f.names().length, 1);
  const g = fixture(t);
  const removed = await publishDemoArtifacts({ ...g.options, presentFile: async () => { g.state.bots.shift(); g.store.save(g.state); return { ok: true }; } });
  assert.equal(removed.code, 'DEMO_ARTIFACT_BOT'); assert.deepEqual(removed.receipts.map(r => r.published), [true, false]);
});

test('two concurrent calls share atomic no-replace protection without a new queue or database', async t => {
  const f = fixture(t), results = await Promise.all([publishDemoArtifacts(f.options), publishDemoArtifacts(f.options)]);
  assert.equal(results.filter(r => r.ok).length, 1); assert.equal(results.filter(r => r.code === 'EEXIST').length, 1);
  assert.equal(f.names().length, 2); assert.equal(f.cards.length, 2);
});
