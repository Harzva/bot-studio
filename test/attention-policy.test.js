'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { QuietNotifications, FILE } = require('../src/quiet-notifications');
const { quietUntil } = require('../src/attention-policy');
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'attention-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let at = Date.UTC(2026, 9, 25, 22), current = true;
  const owner = Object.freeze({}), sent = [];
  const options = { dir, now: () => at, send: value => sent.push(value), sourceCurrent: () => current,
    authorizePolicy: (_request, context) => ({ allowed: context === owner, ownerId: 'local-owner', assertCurrent: () => context === owner }) };
  let service = new QuietNotifications(options);
  const input = { operationId: 'owner-request', scopeId: 'owner-inbox', sourceType: 'alarm', sourceId: 'owner-alarm',
    categories: ['alarm', 'ordinary'], urgentCategories: ['alarm'], expiresAt: at + 3 * 86400000,
    quietHours: { startHour: 21, endHour: 7, timeZone: 'UTC' } };
  return { dir, owner, input, sent, options, get service() { return service; },
    create: (patch = {}, context = owner) => service.createPolicy({ ...input, ...patch }, context),
    restart: () => { service = new QuietNotifications(options); }, at: value => { at = value; }, revokeSource: () => { current = false; } };
}
function event(policy, category, eventId) { return { kind: 'approval', scopeId: policy.scopeId, sourceType: policy.sourceType, sourceId: policy.sourceId, policyId: policy.id, category, eventId, message: category + ' notification' }; }
test('only the owner host can grant exact producer/categories and model urgency cannot bypass quiet', async t => {
  const f = fixture(t); await assert.rejects(f.create({}, {}), { code: 'ATTENTION_SCOPE_DENIED' });
  assert.equal(fs.existsSync(path.join(f.dir, FILE)), false);
  const policy = await f.create(); assert.equal((await f.create()).id, policy.id);
  const ordinary = await f.service.notify({ ...event(policy, 'ordinary', 'ordinary-1'), urgent: true });
  assert.equal(ordinary.state, 'deferred'); assert.equal(ordinary.attempted, false); assert.deepEqual(f.service.inbox(), []);
  const alarm = event(policy, 'alarm', 'occurrence-1'), result = await f.service.notify(alarm);
  assert.equal(result.localDelivery.status, 'delivered'); assert.equal(result.state, 'submitted');
  assert.equal(f.service.inbox()[0].message, 'alarm notification'); assert.equal(f.sent.length, 1); assert.equal(f.sent[0].urgent, true);
  assert.equal((await f.service.notify({ ...alarm, urgent: false })).duplicate, true);
  f.restart(); assert.equal((await f.service.notify(alarm)).duplicate, true); assert.equal(f.service.inbox().length, 1);
  await assert.rejects(f.service.notify({ ...alarm, eventId: 'foreign', sourceId: 'other-alarm' }), { code: 'ATTENTION_SCOPE_DENIED' });
  await assert.rejects(f.service.notify({ ...alarm, eventId: 'category', category: 'unapproved' }), { code: 'ATTENTION_SCOPE_DENIED' });
});
test('ordinary quiet message persists across restart and delivers to the actual inbox once at quiet end', async t => {
  const f = fixture(t), policy = await f.create();
  const queued = await f.service.notify(event(policy, 'ordinary', 'ordinary-1'));
  assert.equal(queued.dueAt, Date.UTC(2026, 9, 26, 7));
  let saved = JSON.parse(fs.readFileSync(path.join(f.dir, FILE), 'utf8'));
  assert.equal(Object.values(saved.inbox)[0].state, 'deferred'); assert.equal(Object.values(saved.inbox)[0].message, 'ordinary notification');
  f.restart(); f.at(Date.UTC(2026, 9, 26, 6, 59)); await f.service.tick(); assert.deepEqual(f.service.inbox(), []);
  f.at(Date.UTC(2026, 9, 26, 7)); await Promise.all([f.service.tick(), f.service.tick()]);
  const inbox = f.service.inbox(); assert.equal(inbox.length, 1); assert.equal(inbox[0].message, 'ordinary notification');
  f.restart(); await f.service.tick(); assert.deepEqual(f.service.inbox(), inbox); assert.equal(f.sent.length, 1);
  saved = JSON.parse(fs.readFileSync(path.join(f.dir, FILE), 'utf8')); assert.equal(Object.values(saved.inbox)[0].state, 'delivered');
});
test('revocation and current-source checks cancel delayed messages without sending', async t => {
  const f = fixture(t), policy = await f.create(); await f.service.notify(event(policy, 'ordinary', 'deferred-1'));
  await assert.rejects(f.service.revokePolicy(policy.id, {}), { code: 'ATTENTION_SCOPE_DENIED' });
  await f.service.revokePolicy(policy.id, f.owner); f.restart(); f.at(Date.UTC(2026, 9, 26, 7)); await f.service.tick();
  assert.equal(f.service.inbox().length, 0); assert.equal(f.service.inbox({ includeDeferred: true })[0].state, 'canceled'); assert.equal(f.sent.length, 0);
  f.at(Date.UTC(2026, 9, 26, 22));
  const second = await f.create({ operationId: 'second' }); await f.service.notify(event(second, 'ordinary', 'second-1'));
  f.revokeSource(); f.at(Date.UTC(2026, 9, 27, 7)); await f.service.tick(); assert.equal(f.service.inbox().length, 0);
});
test('owner-bound alarm occurrence and storage tampering fail closed', async t => {
  const f = fixture(t), policy = await f.create({ eventId: 'owner-occurrence' });
  await assert.rejects(f.service.notify(event(policy, 'alarm', 'invented-occurrence')), { code: 'ATTENTION_SCOPE_DENIED' });
  const file = path.join(f.dir, FILE), saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  saved.policies[policy.id].urgentCategories.push('ordinary'); fs.writeFileSync(file, JSON.stringify(saved)); f.restart();
  await assert.rejects(f.service.notify(event(policy, 'ordinary', 'owner-occurrence')), { code: 'NOTIFICATION_STORAGE_UNAVAILABLE' });
});
test('local inbox delivery is distinct from an unavailable or ambiguous OS notification', async t => {
  const f = fixture(t); f.options.send = undefined; f.restart(); const policy = await f.create();
  const delivered = await f.service.notify(event(policy, 'alarm', 'local-only'));
  assert.equal(delivered.state, 'suppressed'); assert.equal(delivered.attempted, false); assert.equal(delivered.localDelivery.status, 'delivered');
  assert.equal(f.service.inbox().length, 1);
  f.options.send = () => { throw Error('unknown OS receipt'); }; f.restart();
  const unknown = await f.service.notify(event(policy, 'alarm', 'unknown-os'));
  assert.equal(unknown.state, 'unknown'); assert.equal(unknown.localDelivery.status, 'delivered'); f.restart();
  assert.equal((await f.service.notify(event(policy, 'alarm', 'unknown-os'))).duplicate, true); assert.equal(f.service.inbox().length, 2);
});
test('quiet end follows real timezone clock across the DST fall-back hour', () => {
  const start = Date.parse('2026-11-01T05:30:00Z');
  assert.equal(quietUntil({ startHour: 1, endHour: 2, timeZone: 'America/New_York' }, start), Date.parse('2026-11-01T07:00:00Z'));
});

test('a source revoked during the asynchronous authority check cannot commit a message', async t => {
  const f = fixture(t); let release, entered, current = true;
  const gate = new Promise(resolve => { release = resolve; }), started = new Promise(resolve => { entered = resolve; });
  f.options.sourceCurrent = async () => { entered(); await gate; return { allowed: true, assertCurrent: () => current }; };
  f.restart(); const policy = await f.create();
  const pending = f.service.notify(event(policy, 'alarm', 'revocation-race'));
  await started; current = false; release(); await assert.rejects(pending, { code: 'ATTENTION_SCOPE_DENIED' });
  assert.deepEqual(f.service.inbox(), []); assert.equal(f.sent.length, 0);
});
