'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { BotActivityLedger } = require('../src/bot-activity-ledger');
const { writeJson } = require('../src/persistence');
const BASE = Date.UTC(2026, 9, 30);
function setup(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'activity-ledger-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let now = BASE;
  const ledger = new BotActivityLedger({ dir, now: () => now, ...options });
  return { dir, ledger, advance(n) { now += n; }, reopen() { return new BotActivityLedger({ dir, now: () => now, ...options }); } };
}
function meta(id = 'one', extra = {}) { return { id, hostId: 'local', botId: 'bot1', source: 'task', kind: 'invocation', startedAt: BASE, taskId: 'task', ...extra }; }
test('snapshot is read-only and missing is unknown, not initialized', t => {
  const { dir, ledger } = setup(t); const before = fs.readdirSync(dir);
  assert.equal(ledger.snapshot().status, 'not-started'); assert.deepEqual(fs.readdirSync(dir), before);
});
test('private persistence, reopen, immutable replays, terminal replay and delayed usage', t => {
  const { dir, ledger, advance, reopen } = setup(t);
  assert.equal(ledger.begin(meta()), 'one'); const bytes = fs.readFileSync(ledger.file, 'utf8');
  assert.equal(ledger.begin(meta()), 'one'); assert.equal(fs.readFileSync(ledger.file, 'utf8'), bytes);
  advance(100); const patch = { status: 'done', endedAt: BASE + 100 };
  assert.equal(ledger.finish('one', patch), true);
  assert.equal(ledger.finish('one', patch), true);
  assert.equal(ledger.finish('one', { ...patch, accounting: { total_tokens: 12, prompt: 'NEVER PERSIST', cost: { amount: 1, currency: 'USD', source: 'provider' } } }), true);
  const r = reopen().snapshot().records[0]; assert.equal(r.accounting.tokens.total.value, 12);
  assert.equal(r.completionStatus, 'unknown'); assert.equal(fs.readFileSync(ledger.file, 'utf8').includes('NEVER PERSIST'), false);
  assert.equal(fs.statSync(ledger.file).mode & 0o777, 0o600); assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
});
test('distinct attempts share task without being collapsed; identity conflict degrades and persists', t => {
  const { ledger, reopen } = setup(t);
  ledger.begin(meta()); ledger.begin(meta('two')); assert.equal(ledger.snapshot().records.length, 2);
  assert.equal(ledger.begin(meta('one', { botId: 'other' })), null);
  assert.equal(ledger.snapshot().status, 'degraded');
  ledger.begin(meta('three')); assert.equal(reopen().snapshot().status, 'degraded');
  assert.ok(reopen().snapshot().coverage.reasons.includes('identity-conflict'));
});
test('unknown finish never creates start; future/backward clocks fail closed', t => {
  const { ledger, advance } = setup(t);
  assert.equal(ledger.finish('missing', { status: 'done', endedAt: BASE }), false);
  assert.equal(ledger.begin(meta('future', { startedAt: BASE + 1 })), null);
  ledger.begin(meta()); assert.equal(ledger.finish('one', { status: 'done', endedAt: BASE - 1 }), false);
  advance(-1); assert.equal(ledger.begin(meta('back')), null);
  assert.equal(ledger.snapshot().records.length, 1);
});
test('exclusive locks including stale locks are retained; other writers cannot overwrite', t => {
  const { ledger, dir, reopen } = setup(t); ledger.begin(meta());
  fs.writeFileSync(ledger.lock, 'another-owner', { mode: 0o600 });
  assert.equal(reopen().begin(meta('blocked')), null); assert.equal(fs.readFileSync(ledger.lock, 'utf8'), 'another-owner');
  fs.unlinkSync(ledger.lock);
  let other;
  const nested = new BotActivityLedger({ dir, now: () => BASE, persist(file, data) { other = reopen().begin(meta('nested')); writeJson(file, data); } });
  assert.equal(nested.begin(meta('outer')), 'outer'); assert.equal(other, null);
  assert.equal(reopen().snapshot().records.length, 2);
});
test('count trim watermark survives reopen and rejects replay of retired records', t => {
  const { ledger, advance, reopen } = setup(t, { maxRecords: 2 });
  ledger.begin(meta()); ledger.finish('one', { status: 'done', endedAt: BASE });
  advance(1); ledger.begin(meta('two', { startedAt: BASE + 1 })); ledger.finish('two', { status: 'done', endedAt: BASE + 1 });
  advance(1); ledger.begin(meta('three', { startedAt: BASE + 2 }));
  const s = reopen().snapshot(); assert.equal(s.records.length, 2); assert.equal(s.coverage.truncated, true);
  assert.equal(s.coverage.watermark, BASE + 1); assert.equal(reopen().begin(meta()), null);
  assert.equal(reopen().finish('one', { status: 'done', endedAt: BASE }), false);
});
test('active records retained; hard limit fails visibly without losing existing data', t => {
  const { ledger, reopen } = setup(t, { maxRecords: 1 }); ledger.begin(meta());
  assert.equal(ledger.begin(meta('two')), null); assert.equal(ledger.snapshot().status, 'degraded');
  assert.deepEqual(reopen().snapshot().records.map(r => r.id), ['one']);
});
test('bytes cap trims whole terminal records and retention advances persistent fence', t => {
  const { ledger, advance, reopen } = setup(t, { maxBytes: 1500, retentionDays: 1 });
  for (let i = 0; i < 5; i++) { advance(1); ledger.begin(meta('a' + i, { startedAt: BASE + i })); ledger.finish('a' + i, { status: 'done', endedAt: BASE + i }); }
  assert.ok(fs.statSync(ledger.file).size <= 1500); assert.ok(reopen().snapshot().records.length < 5);
  advance(2 * 86400000); ledger.begin(meta('new', { startedAt: BASE + 2 * 86400000 }));
  assert.ok(reopen().snapshot().coverage.watermark >= BASE + 86400000);
});
test('corrupt JSON never restores backup or clears evidence; private/link paths refused', t => {
  const { ledger, dir } = setup(t); ledger.begin(meta()); const file = ledger.file;
  fs.writeFileSync(file, 'broken'); const before = fs.readFileSync(file, 'utf8');
  assert.equal(ledger.snapshot().status, 'unavailable'); assert.equal(ledger.begin(meta('bad')), null); assert.equal(fs.readFileSync(file, 'utf8'), before);
  fs.unlinkSync(file); const target = path.join(dir, 'target'); fs.writeFileSync(target, '{}', { mode: 0o600 }); fs.symlinkSync(target, file);
  assert.equal(ledger.snapshot().status, 'unavailable'); assert.equal(ledger.begin(meta('link')), null);
  fs.unlinkSync(file); fs.chmodSync(dir, 0o755); assert.equal(ledger.begin(meta('public')), null);
});
test('write failure exposes degraded unknown instead of fabricated zero and persists gap after recovery', t => {
  let failing = true;
  const { ledger, reopen, advance } = setup(t, { persist(file, data) { if (failing) throw new Error('disk full'); writeJson(file, data); } });
  assert.equal(ledger.begin(meta()), null); assert.equal(ledger.snapshot().status, 'degraded');
  failing = false; advance(10); assert.equal(ledger.begin(meta('recovered', { startedAt: BASE + 10 })), 'recovered');
  assert.equal(reopen().snapshot().coverage.gaps.length, 1);
});
test('game-model is never an invocation and partial attribution is rejected', t => {
  const { ledger } = setup(t);
  assert.equal(ledger.begin(meta('game', { source: 'game-model' })), null);
  assert.equal(ledger.begin(meta('attr', { workspaceInstanceId: 'instance_1' })), null);
  assert.equal(ledger.begin(meta('model', { source: 'game-model', kind: 'model-request' })), 'model');
});
test('failed writer marker survives reopen and is folded into bounded coverage after recovery', t => {
  const { ledger, reopen, advance } = setup(t); ledger.begin(meta());
  fs.writeFileSync(ledger.lock, 'active owner', { mode: 0o600 });
  assert.equal(ledger.begin(meta('lost')), null);
  assert.equal(reopen().snapshot().status, 'degraded');
  fs.unlinkSync(ledger.lock); advance(5); reopen().begin(meta('next', { startedAt: BASE + 5 }));
  assert.equal(fs.existsSync(ledger.faultFile), false);
  assert.ok(reopen().snapshot().coverage.reasons.includes('writer-lock-conflict'));
});
test('terminal conflicts do not change existing result; persisted backward clock rejected after reopen', t => {
  const { ledger, advance, reopen, dir } = setup(t); ledger.begin(meta()); advance(10);
  ledger.finish('one', { status: 'done', endedAt: BASE + 10 });
  assert.equal(ledger.finish('one', { status: 'failed', endedAt: BASE + 10 }), false);
  assert.equal(reopen().snapshot().records[0].status, 'done');
  const back = new BotActivityLedger({ dir, now: () => BASE + 9 }); assert.equal(back.begin(meta('oldclock')), null);
});
test('identical end replay remains a disk no-op even after clock advances', t => {
  const { ledger, advance } = setup(t); ledger.begin(meta());
  const patch = { status: 'done', endedAt: BASE }; ledger.finish('one', patch);
  const before = fs.readFileSync(ledger.file, 'utf8'); advance(2000);
  assert.equal(ledger.finish('one', patch), true); assert.equal(fs.readFileSync(ledger.file, 'utf8'), before);
});
test('backup-only ledger fails closed across reads and mutations and preserves backup bytes', t => {
  const { ledger, reopen } = setup(t); ledger.begin(meta()); ledger.begin(meta('two'));
  const backup = fs.readFileSync(ledger.file + '.bak'); fs.unlinkSync(ledger.file);
  assert.equal(reopen().snapshot().status, 'unavailable');
  assert.equal(reopen().begin(meta('new')), null); assert.equal(reopen().finish('one', { status: 'done', endedAt: BASE }), false);
  assert.equal(fs.existsSync(ledger.file), false); assert.deepEqual(fs.readFileSync(ledger.file + '.bak'), backup);
});
test('configuration bounds and absent-directory linked ancestors are rejected without creating through links', t => {
  const { dir } = setup(t);
  for (const config of [{ dir: '' }, { dir: '.' }, { dir, maxRecords: 20001 }, { dir, maxBytes: 16777217 }, { dir, retentionDays: 91 }]) assert.throws(() => new BotActivityLedger(config), TypeError);
  const link = path.join(dir, 'link'); fs.symlinkSync(dir, link);
  const ledger = new BotActivityLedger({ dir: path.join(link, 'new-private') });
  assert.equal(ledger.snapshot().status, 'unavailable'); assert.equal(ledger.begin(meta()), null);
  assert.equal(fs.existsSync(path.join(dir, 'new-private')), false);
});
test('unknown or accessor fields never enter ledger; persisted unknown fields are unavailable', t => {
  const { ledger } = setup(t);
  assert.equal(ledger.begin(meta('bad', { prompt: 'private' })), null);
  const accessor = meta('getter'); Object.defineProperty(accessor, 'extra', { get() { throw Error('must never invoke'); }, enumerable: true });
  assert.equal(ledger.begin(accessor), null);
  ledger.begin(meta()); assert.equal(ledger.finish('one', { status: 'done', endedAt: BASE, transcript: 'private' }), false);
  const data = JSON.parse(fs.readFileSync(ledger.file)); data.coverage.extra = 'unknown'; fs.writeFileSync(ledger.file, JSON.stringify(data));
  assert.equal(ledger.snapshot().status, 'unavailable');
});
test('unforgeable writer lease is bound to one directory and cannot be reused after release', async t => {
  const { dir } = setup(t);
  const { acquireActivityWriterLease } = require('../src/bot-activity-lock');
  const lease = await acquireActivityWriterLease(dir); t.after(() => lease.release());
  const forged = new BotActivityLedger({ dir, now: () => BASE, writerLease: {} });
  assert.equal(forged.begin(meta('forged')), null);
  const genuine = new BotActivityLedger({ dir, now: () => BASE, writerLease: lease });
  assert.equal(genuine.begin(meta('genuine')), 'genuine');
  const other = path.join(dir, 'other'); fs.mkdirSync(other, { mode: 0o700 });
  assert.equal(new BotActivityLedger({ dir: other, now: () => BASE, writerLease: lease }).begin(meta('cross-directory')), null);
  await lease.release();
  assert.equal(genuine.begin(meta('released')), null);
  assert.deepEqual(genuine.snapshot().records.map(r => r.id), ['genuine']);
});
