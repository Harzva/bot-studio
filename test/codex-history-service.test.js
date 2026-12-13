'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CodexHistoryService, defaultHomes } = require('../src/codex-history-service');
const scope = { spaceId: 'personal', scopeRevision: 3 };
async function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-codex-history-host-'));
  const workerFile = path.join(dir, 'owned-worker.cjs');
  fs.writeFileSync(workerFile, `const {parentPort,workerData}=require('node:worker_threads');
parentPort.on('message',message=>{
  if(message.input.query==='stall') return;
  setTimeout(()=>parentPort.postMessage({id:message.id,result:{sources:workerData.homes, method:message.method}}),20);
});`);
  const service = new CodexHistoryService({ homes: [{ path: path.join(dir, 'history'), label: 'Owned fixture' }], authorize: () => {}, workerFile, ...options });
  t.after(async () => { await service.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, service };
}
test('history host refuses cross-space, execution and path injection before worker startup', async t => {
  let authorized = 0;
  const { service } = await fixture(t, { authorize: () => { authorized++; } });
  for (const patch of [{ spaceId: 'team' }, { action: 'resume' }, { sourcePath: '/private' }, { query: 'a'.repeat(257) }, { limit: 101 }, { scopeRevision: -1 }, { cursor: 'x'.repeat(8193) }]) {
    await assert.rejects(service.read({ ...scope, action: 'sources', ...patch }), error => error.code.startsWith('CODEX_HISTORY_'));
  }
  assert.equal(service.worker, null); assert.equal(authorized, 0);
});
test('project session lookup is host-only and accepts only exact canonical-path arguments', async t => {
  const { service } = await fixture(t);
  const cwd = '/exact/worktree';
  await assert.rejects(service.read({ ...scope, action: 'projectSessions', cwd }), { code: 'CODEX_HISTORY_INVALID_REQUEST' });
  await assert.rejects(service.read({ ...scope, action: 'sources', cwd }), { code: 'CODEX_HISTORY_INVALID_REQUEST' });
  for (const request of [{ cwd: '../worktree' }, { cwd: '/exact/../worktree' }, { cwd, sourceId: 'foreign-source' }]) {
    await assert.rejects(service.projectSessions({ ...scope, ...request }), { code: 'CODEX_HISTORY_INVALID_REQUEST' });
  }
  await assert.rejects(service.projectSessions({ ...scope, spaceId: 'team', cwd }), { code: 'CODEX_HISTORY_SCOPE_DENIED' });
  assert.equal(service.worker, null);
});
test('history host keeps source authority outside renderer and preserves scope envelope', async t => {
  let authorized = 0;
  const { service, dir } = await fixture(t, { authorize: () => { authorized++; } });
  const result = await service.read({ ...scope, action: 'sources' });
  assert.equal(result.spaceId, 'personal'); assert.equal(result.scopeRevision, 3);
  assert.equal(result.sources[0].path, path.join(dir, 'history')); assert.equal(result.method, 'discoverSources');
  assert.equal(authorized, 2);
  const snapshotRoot = service.worker.historySnapshotRoot;
  assert.equal(fs.statSync(snapshotRoot).isDirectory(), true);
  await service.close(); assert.equal(fs.existsSync(snapshotRoot), false);
});
test('history host checks authority again after late data returns', async t => {
  let allowed = true, started;
  const entered = new Promise(resolve => { started = resolve; });
  const { service } = await fixture(t, { authorize: () => {
    if (!allowed) throw Object.assign(new Error('Revoked'), { code: 'SCOPE_REVOKED' });
    started();
  } });
  const promise = service.read({ ...scope, action: 'sources' });
  await entered; allowed = false;
  await assert.rejects(promise, { code: 'SCOPE_REVOKED' });
});
test('host-only project session lookup rechecks authority after reading', async t => {
  let allowed = true, started;
  const entered = new Promise(resolve => { started = resolve; });
  const { service } = await fixture(t, { authorize: input => {
    assert.equal(input.action, 'projectSessions');
    assert.equal(input.cwd, '/exact/worktree');
    if (!allowed) throw Object.assign(new Error('Revoked'), { code: 'SCOPE_REVOKED' });
    started();
  } });
  const promise = service.projectSessions({ ...scope, cwd: '/exact/worktree' });
  await entered;
  allowed = false;
  await assert.rejects(promise, { code: 'SCOPE_REVOKED' });
});
test('history timeout stops only its owned worker and allows bounded retry', async t => {
  const { service } = await fixture(t, { timeoutMs: 300 });
  await assert.rejects(service.read({ ...scope, action: 'threads', sourceId: 'owned-source', query: 'stall' }), { code: 'CODEX_HISTORY_TIMEOUT' });
  assert.equal(service.worker, null); assert.equal(service.pending.size, 0);
  const result = await service.read({ ...scope, action: 'sources' });
  assert.equal(result.ok, true);
});
test('history close rejects in-flight work, drains workers and cannot restart', async t => {
  const { service } = await fixture(t);
  const pending = service.read({ ...scope, action: 'sources' });
  const rejected = assert.rejects(pending, { code: 'CODEX_HISTORY_CLOSED' });
  await new Promise(resolve => setImmediate(resolve));
  await service.close(); await rejected;
  assert.equal(service.worker, null); assert.equal(service.stopping.size, 0);
  await assert.rejects(service.read({ ...scope, action: 'sources' }), { code: 'CODEX_HISTORY_CLOSED' });
});
test('history discovery includes only the host current and default homes', () => {
  assert.deepEqual(defaultHomes({}, '/owned').map(home => home.path), ['/owned/.codex']);
  assert.deepEqual(defaultHomes({ CODEX_HOME: '/account/current' }, '/owned').map(home => home.path), ['/account/current', '/owned/.codex']);
  assert.deepEqual(defaultHomes({ CODEX_HOME: '../invalid' }, '/owned').map(home => home.path), ['/owned/.codex']);
  assert.deepEqual(defaultHomes({ OPENBOT_CODEX_HISTORY_SOURCES: '[]' }, '/owned'), []);
  assert.deepEqual(defaultHomes({ OPENBOT_CODEX_HISTORY_SOURCES: '["/owned/a","/owned/b"]' }, '/owned').map(home => home.path), ['/owned/a', '/owned/b']);
  for (const value of ['{}', '["relative"]', 'invalid']) assert.throws(() => defaultHomes({ OPENBOT_CODEX_HISTORY_SOURCES: value }, '/owned'), { code: 'CODEX_HISTORY_INVALID_SOURCES' });
});

test('resolveNativeThread is host-only, validates UUID before worker startup, and rechecks authorize', async t => {
  const uuid = '11111111-1111-4111-8111-111111111111';
  let authorized = 0;
  let allowed = true;
  const { service } = await fixture(t, { authorize: () => {
    authorized++;
    if (!allowed) throw Object.assign(new Error('Revoked'), { code: 'SCOPE_REVOKED' });
  } });
  await assert.rejects(service.read({ ...scope, action: 'resolveNativeThread', nativeThreadId: uuid }), { code: 'CODEX_HISTORY_INVALID_REQUEST' });
  assert.equal(await service.resolveNativeThread('bad-id'), null);
  assert.equal(authorized, 0);
  assert.equal(service.worker, null);
  const resolved = await service.resolveNativeThread(uuid);
  assert.equal(authorized, 2);
  assert.equal(resolved, undefined);
  let started;
  const entered = new Promise(resolve => { started = resolve; });
  const revoking = await fixture(t, { authorize: () => {
    if (!allowed) throw Object.assign(new Error('Revoked'), { code: 'SCOPE_REVOKED' });
    started();
  } });
  const pending = revoking.service.resolveNativeThread(uuid);
  await entered;
  allowed = false;
  await assert.rejects(pending, { code: 'SCOPE_REVOKED' });
});

test('codex-history-host-worker rejects resolveNativeThread on agent-history adapter', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-agent-history-resolve-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const service = new CodexHistoryService({
    homes: [{ path: dir, label: 'Kimi', runtime: 'kimi' }],
    authorize: () => {},
  });
  t.after(() => service.close());
  await assert.rejects(
    service.resolveNativeThread('11111111-1111-4111-8111-111111111111'),
    { code: 'CODEX_HISTORY_INVALID_REQUEST' },
  );
});

test('one stalled preview does not delay ordinary history or another source', async t => {
  const { service } = await fixture(t, { timeoutMs: 650 });
  const stalled = service.read({ ...scope, action: 'sessionPreview', sourceId: 'slow', query: 'stall' });
  const timeout = assert.rejects(stalled, { code: 'CODEX_HISTORY_TIMEOUT' });
  const [fast, sources] = await Promise.all([
    service.read({ ...scope, action: 'sessionPreview', sourceId: 'fast' }),
    service.read({ ...scope, action: 'previewSources' })
  ]);
  assert.equal(fast.method, 'listSessionPreview');
  assert.equal(sources.method, 'previewSources');
  assert.equal(service.previewReaders.size, 1, 'the fast source completed while the slow source is still pending');
  await timeout;
  assert.equal(service.previewReaders.size, 0);
  assert.equal((await service.read({ ...scope, action: 'sources' })).method, 'discoverSources');
});

test('preview delivery rechecks authority after its isolated reader closes', async t => {
  let allowed = true;
  const { service } = await fixture(t, { authorize: () => {
    if (!allowed) throw Object.assign(new Error('Revoked'), { code: 'SCOPE_REVOKED' });
  } });
  const pending = service.read({ ...scope, action: 'sessionPreview', sourceId: 'owned' });
  const rejected = assert.rejects(pending, { code: 'SCOPE_REVOKED' });
  await new Promise(resolve => setImmediate(resolve));
  const [reader] = service.previewReaders;
  const close = reader.close.bind(reader);
  let release, announce;
  const closing = new Promise(resolve => { announce = resolve; });
  const hold = new Promise(resolve => { release = resolve; });
  reader.close = async () => { await close(); announce(); await hold; };
  await closing;
  allowed = false;
  release();
  await rejected;
  assert.equal(service.previewReaders.size, 0);
});

test('another preview batch waits for a slot and a service close drains queued requests', async t => {
  const { service } = await fixture(t);
  const preview = id => service.read({ ...scope, action: 'sessionPreview', sourceId: id });
  const results = await Promise.all(Array.from({ length: 8 }, (_, i) => preview('source-' + i)));
  assert.equal(results.length, 8, 'none of the overlapping previews are lost to an immediate busy response');
  assert.equal(service.previewSlots, 0);

  const stalled = Array.from({ length: 5 }, (_, i) => service.read({
    ...scope, action: 'sessionPreview', sourceId: 'stalled-' + i, query: 'stall'
  }));
  const rejected = Promise.all(stalled.map(pending => assert.rejects(pending, { code: 'CODEX_HISTORY_CLOSED' })));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(service.previewReaders.size, 4);
  assert.equal(service.previewWaiters.length, 1);
  await service.close();
  await rejected;
  assert.equal(service.previewSlots, 0);
});
