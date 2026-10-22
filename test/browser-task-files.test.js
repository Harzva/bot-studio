'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { Store } = require('../src/store');
const { BrowserTaskFiles, readTaskAttachments, MAX_TRANSFER } = require('../src/browser-task-files');
const { publicTask } = require('../src/tasks');
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-task-files-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir), state = { bots: ['alpha', 'beta'].map(id => ({ id, files: [], messages: [] })) };
  const files = [], uploads = [], downloads = new Map(), actions = [], task = { id: 'task_one' };
  let failSave = false, publishes = 0, guardFailure = false;
  const screens = { status: () => ({ running: true }),
    browserFiles: async () => ({ ok: true, hostId: 'local_owned', files: [...files] }),
    registerBrowserUpload: async (id, source, meta, options) => {
      options.beforeDispatch();
      const bytes = fs.readFileSync(source), artifactId = 'artifact_upload_' + uploads.length;
      uploads.push({ id, bytes, source }); const record = { artifactId, direction: 'upload', status: 'ready', name: meta.name, bytes: bytes.length };
      files.push(record); return { ok: true, ...record };
    },
    readBrowserDownload: async (_id, artifactId) => ({ ok: true, name: 'report.bin', bytes: downloads.get(artifactId) }) };
  const manager = new BrowserTaskFiles({ store, getState: () => state, screens,
    saveState: () => failSave ? { ok: false, code: 'SAVE_FAILED', message: 'owned save failure' } : store.save(state),
    publish: () => { publishes++; } });
  const run = options => manager.forRun({ botId: 'alpha', runId: 'run_one', taskId: task.id, hostId: 'local_owned',
    task, persistTask: () => {}, guard: () => { if (guardFailure) throw Object.assign(new Error('canceled'), { code: 'ABORTED' }); }, ...options });
  const download = (id, bytes = Buffer.from([0, 255, 65, 128])) => {
    files.push({ artifactId: id, direction: 'download', status: 'ready', name: 'report.bin', bytes: bytes.length }); downloads.set(id, bytes);
  };
  return { dir, store, state, files, uploads, downloads, actions, task, manager, run, download,
    setSaveFailure: value => { failSave = value; }, setGuardFailure: value => { guardFailure = value; }, publishes: () => publishes };
}
test('only selected task files become uploads; a later run cannot reuse a prior artifact', async t => {
  const f = fixture(t);
  f.store.writeFile('alpha', 'selected.txt', 'authorised');
  f.store.writeFile('alpha', 'other.txt', 'not authorised');
  f.state.bots[0].files = [{ name: 'selected.txt' }, { name: 'other.txt' }];
  const run = f.run({ attach: ['selected.txt'] });
  const deps = run.wrap({ browserFiles: async () => { throw Error('host bridge must filter files'); },
    browserAct: async (_id, action) => { f.actions.push(action); return { ok: true, actionApplied: true }; } });
  const listed = await deps.browserFiles('alpha');
  assert.equal(listed.files.length, 1); assert.equal(listed.files[0].name, 'selected.txt');
  await deps.browserAct('alpha', { type: 'upload', artifactId: listed.files[0].artifactId });
  assert.equal(f.uploads[0].bytes.toString(), 'authorised');
  await assert.rejects(deps.browserAct('alpha', { type: 'upload', artifactId: 'artifact_other' }), { code: 'BROWSER_ATTACHMENT_DENIED' });
  run.close();
  const next = f.run({ runId: 'run_two', taskId: 'task_two' }).wrap({ browserAct: async () => { throw Error('must not dispatch'); } });
  await assert.rejects(next.browserAct('alpha', { type: 'upload', artifactId: listed.files[0].artifactId }), { code: 'BROWSER_ATTACHMENT_DENIED' });
  assert.equal(f.actions.length, 1);
});
test('new binary downloads persist as deduplicated task files and cards; earlier downloads are excluded', async t => {
  const f = fixture(t); f.download('artifact_old');
  const run = f.run(); await run.sync();
  f.download('artifact_new'); await Promise.all([run.sync(), run.sync()]);
  assert.equal(f.task.browserArtifacts.length, 1);
  const receipt = f.task.browserArtifacts[0];
  assert.equal(receipt.artifactId, 'artifact_new'); assert.equal(receipt.hostId, 'local_owned');
  assert.equal(f.state.bots[0].files.length, 1); assert.equal(f.state.bots[0].messages.length, 1); assert.equal(f.publishes(), 1);
  assert.equal(f.state.bots[0].messages[0].browserDeliveryId, receipt.deliveryId);
  assert.equal(f.state.bots[0].files[0].taskId, undefined);
  const reopenedState = f.store.load();
  const reopened = new BrowserTaskFiles({ store: f.store, getState: () => reopenedState });
  assert.deepEqual(reopened.readArtifact({ botId: 'alpha', artifact: receipt }).bytes, f.downloads.get('artifact_new'));
  assert.throws(() => reopened.readArtifact({ botId: 'beta', artifact: receipt }), { code: 'BROWSER_ARTIFACT_DENIED' });
  assert.equal(publicTask(f.task).artifacts[0].artifactId, receipt.artifactId);
  assert(!JSON.stringify(publicTask(f.task).artifacts).includes(f.dir));
  f.download('artifact_another', Buffer.from([1, 2, 3])); await run.sync();
  assert.equal(new Set(f.state.bots[0].files.map(file => file.name)).size, 2);
});
test('failed state persistence is retryable without duplicate bytes, files or messages', async t => {
  const f = fixture(t), run = f.run(); await run.sync(); f.download('artifact_retry');
  f.setSaveFailure(true);
  await assert.rejects(run.sync(), { code: 'SAVE_FAILED' });
  assert.equal(f.state.bots[0].files.length, 0); assert.equal(f.state.bots[0].messages.length, 0);
  f.setSaveFailure(false); await run.sync();
  assert.equal(f.state.bots[0].files.length, 1); assert.equal(f.state.bots[0].messages.length, 1);
  assert.equal(fs.readdirSync(f.store.spaceDir('alpha')).length, 1);
  const meta = f.task.browserArtifacts[0];
  fs.writeFileSync(path.join(f.store.spaceDir('alpha'), meta.name), 'changed');
  assert.throws(() => f.manager.readArtifact({ botId: 'alpha', artifact: meta }), { code: 'BROWSER_FILE_CHANGED' });
});
test('picker grant is run-specific and local large downloads declare transfer limits', async t => {
  const f = fixture(t), run = f.run(); await run.sync();
  run.grant({ ok: true, artifact: { artifactId: 'artifact_picked', direction: 'upload' } });
  f.files.push({ artifactId: 'artifact_picked', direction: 'upload', status: 'ready' });
  assert.equal((await run.sync()).files[0].artifactId, 'artifact_picked');
  f.download('artifact_large', Buffer.alloc(MAX_TRANSFER + 1));
  await run.sync(); const meta = f.task.browserArtifacts[0];
  assert.equal(meta.transferable, false); assert.equal(meta.transferCode, 'BROWSER_FILE_LIMIT');
  assert.throws(() => f.manager.readArtifact({ botId: 'alpha', artifact: meta }), { code: 'BROWSER_FILE_LIMIT' });
  run.close();
  assert.throws(() => run.grant({ artifactId: 'artifact_late' }), { code: 'BROWSER_ATTACHMENT_DENIED' });
});
test('attachment export checks authorization, symlinks, exact bytes and aggregate size', t => {
  const f = fixture(t), bot = f.state.bots[0];
  f.store.writeFile('alpha', 'small.txt', 'bytes'); bot.files.push({ name: 'small.txt' });
  const result = readTaskAttachments({ store: f.store, state: f.state, botId: 'alpha', attach: ['small.txt'] });
  assert.equal(result[0].sha256, hash(Buffer.from('bytes')));
  assert.throws(() => readTaskAttachments({ store: f.store, state: f.state, botId: 'beta', attach: ['small.txt'] }), { code: 'BROWSER_ATTACHMENT_DENIED' });
  const link = path.join(f.store.spaceDir('alpha'), 'linked.txt'); fs.symlinkSync(path.join(f.store.spaceDir('alpha'), 'small.txt'), link);
  bot.files.push({ name: 'linked.txt' });
  assert.throws(() => readTaskAttachments({ store: f.store, state: f.state, botId: 'alpha', attach: ['linked.txt'] }));
  assert.throws(() => readTaskAttachments({ store: f.store, state: f.state, botId: 'alpha', attach: ['small.txt'], maxBytes: 2 }), { code: 'BROWSER_FILE_LIMIT' });
});
test('canceled run does not dispatch input or publish newly discovered downloads', async t => {
  const f = fixture(t), run = f.run(); await run.sync(); f.download('artifact_canceled');
  f.setGuardFailure(true);
  const deps = run.wrap({ browserAct: async () => { f.actions.push('bad'); } });
  await assert.rejects(deps.browserAct('alpha', { type: 'click' }), { code: 'ABORTED' });
  assert.equal(f.state.bots[0].files.length, 0); assert.equal(f.actions.length, 0);
});
test('first navigation download is collected while restored old profile artifacts stay historical', async t => {
  const f = fixture(t);
  let running = false;
  f.manager.screens.status = () => ({ running });
  f.download('artifact_old');
  f.files[0].createdAt = Date.now() - 10000;
  const run = f.run(), deps = run.wrap({ screenOpen: async () => {
    running = true; f.download('artifact_navigation'); f.files.at(-1).createdAt = Date.now(); return { ok: true };
  } });
  await deps.screenOpen('alpha', 'https://owned.test/report');
  assert.deepEqual(f.task.browserArtifacts.map(file => file.artifactId), ['artifact_navigation']);
});
test('final collection reports a pending download without replaying the network action', async t => {
  const f = fixture(t), run = f.run(); await run.sync();
  f.files.push({ artifactId: 'artifact_pending', direction: 'download', status: 'pending' });
  assert.equal((await run.sync()).files[0].status, 'pending');
  await assert.rejects(run.sync({ waitPendingMs: 1 }), { code: 'BROWSER_DOWNLOAD_PENDING' });
  assert.equal(f.state.bots[0].files.length, 0); assert.equal(f.actions.length, 0);
});
