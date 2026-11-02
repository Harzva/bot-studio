'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { Worker } = require('node:worker_threads');
const { BotActivityClient } = require('../src/bot-activity-client');
const { BotActivityLedger } = require('../src/bot-activity-ledger');
function setup(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'activity-client-'));
  const dir = path.join(root, 'ledger');
  const client = new BotActivityClient({ dir, ...options });
  t.after(async () => { await client.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, dir, client };
}
function meta(id = 'one') { return { id, hostId: 'local', botId: 'bot1', source: 'task', kind: 'invocation', startedAt: Date.now() - 1000, taskId: 'task' }; }
const patch = () => ({ status: 'done', endedAt: Date.now(), completionStatus: 'confirmed' });
test('lazy startup, missing snapshot/query and close do not create storage', async t => {
  const { client, dir } = setup(t);
  assert.equal(client._worker, null);
  assert.equal((await client.snapshot()).status, 'not-started');
  const view = await client.query({ range: 'today', timeZone: 'UTC' }, { botIds: ['bot1'] });
  assert.equal(view.status, 'not-started');
  assert.equal(fs.existsSync(dir), false);
  assert.deepEqual(await client.close(), { status: 'closed', flushed: true, exitCode: 0, started: true });
  assert.equal(fs.existsSync(dir), false);
});
test('single FIFO writer orders begin, finish, snapshot and projection without awaiting each write', async t => {
  const { client, dir } = setup(t);
  const start = client.begin(meta());
  const end = client.finish('one', patch());
  const read = client.snapshot();
  const query = client.query({ range: 'today', timeZone: 'UTC' }, { botIds: ['bot1'] });
  assert.equal(await start, 'one'); assert.equal(await end, true);
  assert.equal((await read).records[0].status, 'done');
  const view = await query;
  assert.equal(view.summary.completed, 1); assert.equal(Object.hasOwn(view, 'records'), false);
  assert.equal(fs.statSync(path.join(dir, 'bot-activity.json')).mode & 0o777, 0o600);
});
test('close flushes last terminal write, proves exit and reopening preserves it', async t => {
  const { client, dir } = setup(t);
  const begin = client.begin(meta()); const finish = client.finish('one', patch());
  const closing = client.close(); assert.equal(client.close(), closing);
  assert.equal(await begin, 'one'); assert.equal(await finish, true);
  assert.deepEqual(await closing, { status: 'closed', flushed: true, exitCode: 0, started: true });
  const reopened = new BotActivityClient({ dir }); t.after(() => reopened.close());
  assert.equal((await reopened.snapshot()).records[0].status, 'done');
});
test('query/snapshot of existing data leave exact bytes and directory inventory unchanged', async t => {
  const { client, dir } = setup(t);
  await client.begin(meta()); await client.finish('one', patch());
  const inventory = () => fs.readdirSync(dir).map(n => [n, fs.statSync(path.join(dir, n)).isDirectory() ? fs.readdirSync(path.join(dir, n)) : fs.readFileSync(path.join(dir, n), 'utf8'), fs.statSync(path.join(dir, n)).mtimeMs]);
  const before = inventory(); await client.snapshot(); await client.query({}, { botIds: ['bot1'] });
  assert.deepEqual(inventory(), before);
});
test('invalid query has stable error and getters are rejected without evaluation', async t => {
  const { client, dir } = setup(t);
  await assert.rejects(client.query({ range: 'century' }), { code: 'BOT_ACTIVITY_INVALID_REQUEST' });
  let accessed = false;
  await assert.rejects(client.query({ get range() { accessed = true; return 'today'; } }), { code: 'BOT_ACTIVITY_INVALID_REQUEST' });
  assert.equal(accessed, false); assert.equal(fs.existsSync(dir), false);
  assert.equal((await client.snapshot()).status, 'not-started');
});
test('timeout writes fault before rejecting; close drains but never resets unknown outcome', async t => {
  const { client, dir } = setup(t, { timeoutMs: 1 });
  await assert.rejects(client.begin(meta()), { code: 'BOT_ACTIVITY_UNKNOWN', outcome: 'unknown', reason: 'request-timeout' });
  assert.equal((await client.snapshot()).status, 'unavailable');
  await assert.rejects(client.query(), { code: 'BOT_ACTIVITY_UNAVAILABLE' });
  const closed = await client.close(); assert.equal(closed.status, 'unavailable'); assert.equal(closed.exitCode, 0);
  assert.equal(closed.flushed, false); assert.equal(closed.drained, true);
  assert.equal(closed.faultPersistence.status, 'persisted'); assert.equal(client._worker.threadId, -1);
  assert.ok(fs.existsSync(path.join(dir, 'bot-activity.json.fault')));
  const reopened = new BotActivityClient({ dir }); t.after(() => reopened.close());
  const view = await reopened.query({}, { botIds: ['bot1'] });
  assert.equal(view.status, 'degraded'); assert.ok(view.coverage.reasons.some(r => r.startsWith('transport-')));
  const records = new BotActivityLedger({ dir }).snapshot().records;
  assert.equal(records.length, 1); assert.equal(records[0].id, 'one');
});
test('worker termination settles pending operations and does not touch unrelated worker', async t => {
  const { client } = setup(t);
  const other = new Worker('setInterval(() => {}, 1000)', { eval: true });
  t.after(() => other.terminate());
  const pending = client.begin(meta()); const rejected = assert.rejects(pending, { code: 'BOT_ACTIVITY_UNKNOWN' });
  await client._worker.terminate(); await rejected;
  assert.equal((await client.snapshot()).status, 'unavailable');
  assert.equal((await client.close()).flushed, false);
  assert.ok(other.threadId > 0);
});
test('real worker startup error settles reads and close without process hang', async t => {
  const { client } = setup(t);
  // Fault injection reaches the real worker constructor rather than mocking its port.
  client.options.maxRecords = 0;
  assert.equal((await client.snapshot()).status, 'unavailable');
  const readOnlyClose = await client.close();
  assert.equal(readOnlyClose.flushed, false); assert.equal(readOnlyClose.unknownWrite, false);
  await assert.rejects(client.finish('one', patch()), { code: 'BOT_ACTIVITY_UNKNOWN' });
  assert.equal((await client.close()).unknownWrite, true);
});
test('storage failures remain explicit and never fabricate a ready zero', async t => {
  const { client, dir } = setup(t);
  fs.mkdirSync(dir, { mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'bot-activity.json'), '{bad', { mode: 0o600 });
  assert.equal((await client.snapshot()).status, 'unavailable');
  assert.equal(await client.begin(meta()), null);
  assert.equal((await client.snapshot()).status, 'unavailable');
  await assert.rejects(client.query({}, { botIds: ['bot1'] }), { code: 'BOT_ACTIVITY_UNAVAILABLE' });
  const closed = await client.close(); assert.equal(closed.flushed, false); assert.equal(closed.faultPersistence.status, 'persisted');
});
test('20k record write and projection allow main-thread timer heartbeat', async t => {
  const { client, dir } = setup(t);
  const ledger = new BotActivityLedger({ dir });
  const original = meta('seed'); assert.equal(ledger.begin(original), 'seed');
  const file = path.join(dir, 'bot-activity.json'); const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  data.records = Array.from({ length: 19999 }, (_, i) => ({ ...original, id: `seed-${i}` }));
  fs.writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
  const warmed = await client.snapshot(); // Warm the reader; first begin still obtains the writer lease.
  assert.equal(warmed.status, 'ready', JSON.stringify(warmed.coverage));
  assert.equal(warmed.records.length, 19999);
  let ticks = 0; const timer = setInterval(() => ticks++, 5);
  try {
    const before = performance.now();
    const begun = await client.begin(meta('last'));
    if (begun !== 'last') {
      // Evidence only: the public client stays poisoned after an unknown write.
      // Read the worker's own pending fault through a test-only diagnostic
      // message; do not retry begin, change a gate, or treat this as recovery.
      const workerSnapshot = await new Promise(resolve => {
        const sequence = -1, worker = client._worker;
        if (!worker || worker.threadId < 0) return resolve({ status: 'worker-exited' });
        const finish = value => { clearTimeout(timer); worker.off('message', onMessage); resolve(value); };
        const onMessage = message => { if (message?.sequence === sequence) finish(message.error || { status: message.value?.status, recordCount: message.value?.records?.length, coverage: message.value?.coverage }); };
        const timer = setTimeout(() => finish({ status: 'diagnostic-timeout' }), 1000);
        worker.on('message', onMessage);
        try { worker.postMessage({ sequence, operation: 'snapshot', args: [] }); } catch (error) { finish({ status: 'diagnostic-unavailable', message: error.message }); }
      });
      const publicSnapshot = await client.snapshot();
      const diskSnapshot = new BotActivityLedger({ dir }).snapshot();
      t.diagnostic(JSON.stringify({ stage: '20k-begin-declined', node: process.version, dir, beginResult: begun,
        warmStatus: warmed.status, clientFault: client._fault, faultPersistence: client._faultPersistence,
        publicSnapshot: { status: publicSnapshot.status, coverage: publicSnapshot.coverage },
        workerSnapshot, diskSnapshot: { status: diskSnapshot.status, recordCount: diskSnapshot.records.length, coverage: diskSnapshot.coverage } }));
    }
    assert.equal(begun, 'last');
    const writeTicks = ticks; const writeMs = performance.now() - before;
    assert.ok(writeTicks >= 2, `only ${writeTicks} heartbeats during ${writeMs}ms write`);
    ticks = 0;
    const view = await client.query({}, { botIds: ['bot1'] });
    assert.equal(view.summary.invocations, 20000);
    assert.ok(ticks >= 2, `only ${ticks} heartbeats during query`);
    t.diagnostic(JSON.stringify({ records: 20000, writeMs, writeHeartbeats: writeTicks, queryHeartbeats: ticks }));
    assert.equal(await client.finish('last', patch()), true);
  } finally { clearInterval(timer); }
  assert.equal((await client.close()).flushed, true);
  assert.equal(new BotActivityLedger({ dir }).snapshot().records.find(r => r.id === 'last').status, 'done');
});

test('crash before write returns durable unknown; restart stays degraded through subsequent mutations', async t => {
  const { client, dir } = setup(t);
  await client.snapshot();
  await client._worker.terminate();
  await assert.rejects(client.begin(meta('crashed')), e => e.code === 'BOT_ACTIVITY_UNKNOWN' && e.faultPersistence.status === 'persisted');
  const closed = await client.close();
  assert.equal(closed.flushed, false); assert.equal(client._worker.threadId, -1);
  const reopened = new BotActivityClient({ dir }); t.after(() => reopened.close());
  assert.equal((await reopened.query({}, { botIds: ['bot1'] })).status, 'degraded');
  assert.equal(await reopened.begin(meta('after')), 'after');
  assert.equal(await reopened.finish('after', patch()), true);
  assert.equal((await reopened.snapshot()).status, 'degraded');
  assert.equal((await reopened.close()).flushed, true);
  const again = new BotActivityClient({ dir }); t.after(() => again.close());
  assert.equal((await again.query({}, { botIds: ['bot1'] })).status, 'degraded');
});
test('writes refused after close are not dispatched and durably prevent complete coverage', async t => {
  const { client, dir } = setup(t);
  await client.snapshot();
  await client.close();
  await assert.rejects(client.begin(meta('late')), e => e.code === 'BOT_ACTIVITY_UNKNOWN' && e.faultPersistence.status === 'persisted');
  assert.equal((await client.close()).flushed, false);
  const snapshot = new BotActivityLedger({ dir }).snapshot();
  assert.equal(snapshot.status, 'degraded'); assert.equal(snapshot.records.length, 0);
});
test('fault persistence failure is explicit and never follows or replaces symlink', async t => {
  const { client, dir, root } = setup(t);
  fs.mkdirSync(dir, { mode: 0o700 });
  const victim = path.join(root, 'victim'); fs.writeFileSync(victim, 'DO NOT TOUCH', { mode: 0o600 });
  const marker = path.join(dir, 'bot-activity.json.fault'); fs.symlinkSync(victim, marker);
  await client.snapshot(); await client._worker.terminate();
  await assert.rejects(client.begin(meta()), e => e.code === 'BOT_ACTIVITY_UNKNOWN' && e.faultPersistence.status === 'unavailable');
  const closed = await client.close();
  assert.equal(closed.flushed, false); assert.equal(closed.faultPersistence.status, 'unavailable');
  assert.equal(fs.readFileSync(victim, 'utf8'), 'DO NOT TOUCH'); assert.ok(fs.lstatSync(marker).isSymbolicLink());
  const reopened = new BotActivityClient({ dir }); t.after(() => reopened.close());
  assert.equal((await reopened.query({}, { botIds: ['bot1'] })).status, 'unavailable');
});
test('fault helper retains existing valid marker and rejects linked or unsafe directory paths', async t => {
  const { dir, root } = setup(t);
  const { persistActivityFault } = require('../src/bot-activity-fault');
  assert.equal((await persistActivityFault(dir, 'transport-first', Date.now() - 100)).status, 'persisted');
  const marker = path.join(dir, 'bot-activity.json.fault'); const before = fs.readFileSync(marker, 'utf8');
  assert.equal((await persistActivityFault(dir, 'transport-second')).status, 'persisted');
  assert.equal(fs.readFileSync(marker, 'utf8'), before);
  fs.linkSync(marker, path.join(root, 'other-link'));
  assert.equal((await persistActivityFault(dir, 'transport-third')).status, 'unavailable');
  const alias = path.join(root, 'alias'); fs.symlinkSync(dir, alias);
  assert.equal((await persistActivityFault(alias, 'transport-fourth')).status, 'unavailable');
});

test('declined finish persists gap and close never claims complete flush', async t => {
  const { client, dir } = setup(t);
  assert.equal(await client.finish('orphan', patch()), false);
  assert.equal((await client.snapshot()).status, 'unavailable');
  const closed = await client.close();
  assert.equal(closed.flushed, false); assert.equal(closed.exitCode, 0); assert.equal(closed.faultPersistence.status, 'persisted');
  const reopened = new BotActivityClient({ dir }); t.after(() => reopened.close());
  assert.equal((await reopened.query({}, { botIds: ['bot1'] })).status, 'degraded');
});
test('pre-dispatch invalid metadata never evaluates getters and persists uncertainty', async t => {
  const { client, dir } = setup(t); let reads = 0;
  assert.equal(await client.begin({ get id() { reads++; return 'evil'; } }), null);
  assert.equal(reads, 0); assert.equal(client._worker, null);
  assert.equal((await client.snapshot()).status, 'unavailable');
  const closed = await client.close(); assert.equal(closed.flushed, false); assert.equal(closed.started, false);
  assert.equal(closed.faultPersistence.status, 'persisted');
  assert.equal(new BotActivityLedger({ dir }).snapshot().status, 'degraded');
});
test('unwritable storage declines write and reports non-durable uncertainty without fake flush', async t => {
  const { client, dir } = setup(t);
  fs.mkdirSync(dir, { mode: 0o500 });
  t.after(() => { if (fs.existsSync(dir)) fs.chmodSync(dir, 0o700); });
  assert.equal(await client.begin(meta()), null);
  assert.equal((await client.snapshot()).status, 'unavailable');
  const closed = await client.close();
  assert.equal(closed.flushed, false); assert.equal(closed.exitCode, 0); assert.equal(client._worker.threadId, -1);
  assert.equal(closed.faultPersistence.status, 'unavailable'); assert.equal(closed.unknownWrite, true);
  const stoppedWorker = client._worker;
  fs.chmodSync(dir, 0o700);
  const repaired = await client.close();
  assert.equal(repaired.flushed, false); assert.equal(repaired.unknownWrite, true);
  assert.equal(repaired.faultPersistence.status, 'persisted');
  assert.equal(repaired.exitCode, 0); assert.equal(client._worker, stoppedWorker); assert.equal(stoppedWorker.threadId, -1);
  const reopened = new BotActivityClient({ dir }); t.after(() => reopened.close());
  assert.equal((await reopened.query({}, { botIds: ['bot1'] })).status, 'degraded');
});

test('close of lazy client waits concurrent refused write fault persistence', async t => {
  const { client } = setup(t);
  const closing = client.close();
  await assert.rejects(client.begin(meta('late')), { code: 'BOT_ACTIVITY_UNKNOWN' });
  const result = await closing;
  assert.equal(result.flushed, false); assert.equal(result.started, false); assert.equal(result.faultPersistence.status, 'persisted');
});

async function crashHoldingProductionLease(t, dir) {
  const { spawn } = require('node:child_process');
  const script = `
    const { BotActivityLedger } = require('./src/bot-activity-ledger');
    const { acquireActivityWriterLease } = require('./src/bot-activity-lock');
    const { writeJson } = require('./src/persistence');
    (async () => {
      const ledger = new BotActivityLedger({ dir: process.argv[1], persist(file, data) {
        writeJson(file, data);
        process.send({ stage: 'inside-mutation' });
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      } });
      ledger._directory(true);
      ledger.writerLease = await acquireActivityWriterLease(ledger.dir);
      ledger.begin({ id: 'crashed', hostId: 'local', botId: 'bot1', source: 'task', kind: 'invocation', startedAt: Date.now() });
    })().catch(e => { process.send({ error: e.message }); process.exit(1); });
  `;
  const child = spawn(process.execPath, ['-e', script, dir], { cwd: path.resolve(__dirname, '..'), env: process.env, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  let stderr = ''; child.stderr.on('data', text => { stderr += text; });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('child did not reach mutation: ' + stderr)), 10000);
    child.once('message', message => { clearTimeout(timer); message.error ? reject(new Error(message.error)) : resolve(); });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('exit', code => { clearTimeout(timer); reject(new Error('child exited before mutation: ' + code + ' ' + stderr)); });
  });
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  child.kill('SIGKILL');
  assert.equal((await exited).signal, 'SIGKILL');
  return child.pid;
}
test('whole App process death inside mutation safely recovers production owner and persists gap exactly once', async t => {
  const { client, dir } = setup(t);
  const { activityLockPaths } = require('../src/bot-activity-lock');
  const deadPid = await crashHoldingProductionLease(t, dir);
  const lock = activityLockPaths(dir).file;
  assert.equal(JSON.parse(fs.readFileSync(lock)).pid, deadPid);
  assert.equal(fs.existsSync(path.join(dir, 'bot-activity.json.fault')), false); // no surviving transport parent wrote evidence
  assert.equal(new BotActivityLedger({ dir }).snapshot().status, 'ready');
  const attempt = meta('new-attempt');
  assert.equal(await client.begin(attempt), 'new-attempt');
  assert.equal(await client.begin(attempt), 'new-attempt');
  const terminal = patch();
  assert.equal(await client.finish('new-attempt', terminal), true);
  assert.equal(await client.finish('new-attempt', terminal), true);
  const snapshot = await client.snapshot();
  assert.equal(snapshot.status, 'degraded');
  assert.equal(snapshot.records.filter(r => r.id === 'new-attempt').length, 1);
  assert.equal(snapshot.records.find(r => r.id === 'new-attempt').status, 'done');
  assert.ok(snapshot.coverage.reasons.includes('writer-ownership-uncertain'));
  const receipt = await client.close(); assert.equal(receipt.exitCode, 0); assert.equal(receipt.flushed, true);
  assert.equal(fs.existsSync(lock), false);
  const reopened = new BotActivityClient({ dir }); t.after(() => reopened.close());
  assert.equal((await reopened.query({}, { botIds: ['bot1'] })).status, 'degraded');
  assert.equal((await reopened.snapshot()).records.filter(r => r.id === 'new-attempt').length, 1);
});
test('live production lease refuses concurrent worker and direct ledger without deleting its owner', async t => {
  const { client, dir } = setup(t);
  assert.equal(await client.begin(meta('owner')), 'owner');
  const { activityLockPaths } = require('../src/bot-activity-lock');
  const lock = activityLockPaths(dir).file; const bytes = fs.readFileSync(lock, 'utf8');
  const concurrent = new BotActivityClient({ dir }); t.after(() => concurrent.close());
  assert.equal(await concurrent.begin(meta('concurrent')), null);
  assert.equal(new BotActivityLedger({ dir }).begin(meta('direct')), null);
  assert.equal(fs.readFileSync(lock, 'utf8'), bytes);
  assert.equal((await concurrent.close()).flushed, false);
  assert.deepEqual((await client.snapshot()).records.map(r => r.id), ['owner']);
  await client.close();
});
test('dead owner from unknown host is retained even with free kernel gate', async t => {
  const { client, dir } = setup(t);
  const { activityLockPaths } = require('../src/bot-activity-lock');
  await crashHoldingProductionLease(t, dir);
  const lock = activityLockPaths(dir).file;
  const owner = JSON.parse(fs.readFileSync(lock)); owner.hostname = 'different-unknown-host';
  fs.writeFileSync(lock, JSON.stringify(owner), { mode: 0o600 });
  const bytes = fs.readFileSync(lock, 'utf8');
  assert.equal(await client.begin(meta('must-refuse')), null);
  assert.equal(fs.readFileSync(lock, 'utf8'), bytes);
  assert.equal((await client.close()).flushed, false);
});
test('legacy UUID lock and direct-writer unknown lock remain fail-closed', async t => {
  const { client, dir } = setup(t);
  fs.mkdirSync(dir, { mode: 0o700 });
  const { activityLockPaths, ensureActivityLockDirectory } = require('../src/bot-activity-lock');
  const p = ensureActivityLockDirectory(dir);
  fs.writeFileSync(p.legacy, 'old-unverifiable-owner', { mode: 0o600 });
  assert.equal(await client.begin(meta('legacy')), null);
  assert.equal(fs.readFileSync(p.legacy, 'utf8'), 'old-unverifiable-owner');
  assert.equal(new BotActivityLedger({ dir }).begin(meta('direct')), null);
  await client.close();
  fs.unlinkSync(p.legacy); // test-owned fixture, not product recovery
  fs.writeFileSync(p.file, 'direct-unverifiable-owner', { mode: 0o600 });
  const other = new BotActivityClient({ dir }); t.after(() => other.close());
  assert.equal(await other.begin(meta('unknown')), null);
  assert.equal(fs.readFileSync(activityLockPaths(dir).file, 'utf8'), 'direct-unverifiable-owner');
});
test('worker-thread death with live App PID requires restart and never impersonates dead process', async t => {
  const { client, dir } = setup(t);
  assert.equal(await client.begin(meta('owner')), 'owner');
  const { activityLockPaths } = require('../src/bot-activity-lock');
  const lock = activityLockPaths(dir).file; const bytes = fs.readFileSync(lock, 'utf8');
  await client._worker.terminate();
  const retry = new BotActivityClient({ dir }); t.after(() => retry.close());
  assert.equal(await retry.begin(meta('must-not-recover')), null);
  assert.equal(fs.readFileSync(lock, 'utf8'), bytes);
  assert.equal((await retry.close()).flushed, false);
});
test('writer child directory symlink is refused before instance-lock helper can follow it', async t => {
  const { client, root, dir } = setup(t);
  fs.mkdirSync(dir, { mode: 0o700 });
  const victim = path.join(root, 'other-owner'); fs.mkdirSync(victim, { mode: 0o700 });
  const link = path.join(dir, '.bot-activity-writer'); fs.symlinkSync(victim, link);
  assert.equal((await client.snapshot()).status, 'not-started');
  assert.equal(await client.begin(meta()), null);
  assert.ok(fs.lstatSync(link).isSymbolicLink()); assert.deepEqual(fs.readdirSync(victim), []);
  assert.equal((await client.close()).flushed, false);
});
