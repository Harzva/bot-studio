'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { QuietNotifications, FILE } = require('../src/quiet-notifications');
const { createAttentionOwnerPort } = require('../src/attention-owner-port');
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-attention-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let at = Date.UTC(2026, 9, 25, 22), notifications, port;
  function restore(ownerId = 'native-owner', scopeId = 'native-owner-inbox') {
    port?.close(); notifications = new QuietNotifications({ dir, now: () => at });
    port = createAttentionOwnerPort({ notifications, ownerId, scopeId, now: () => at }); return port;
  }
  restore(); const quietHours = { startHour: 21, endHour: 7, timeZone: 'UTC' };
  const input = { operationId: 'owner-alarm-request', sourceId: 'native-alarm', occurrenceId: 'native-occurrence', category: 'alarm',
    message: 'Owner-authorized alarm copy', dueAt: at + 5000, expiresAt: at + 3 * 86400000, quietHours, allowUrgent: true };
  return { dir, input, restore, time: value => { at = value; }, get notifications() { return notifications; }, get port() { return port; } };
}
test('opaque native owner port records exact alarm authorization; producer cannot mint, alter, or fire it early', async t => {
  const f = fixture(t);
  await assert.rejects(f.notifications.createPolicy({ operationId: 'forged', scopeId: 'native-owner-inbox', sourceType: 'alarm', sourceId: 'native-alarm', categories: ['alarm'], urgentCategories: ['alarm'], expiresAt: f.input.expiresAt }, {}), { code: 'ATTENTION_SCOPE_DENIED' });
  const policy = await f.port.owner.createOccurrence(f.input);
  assert.equal(policy.authorizationRef.type, 'local-owner-attention'); assert.equal(policy.authorizationRef.ownerId, 'native-owner');
  assert.equal(policy.eventId, f.input.occurrenceId); assert.equal(policy.notBefore, f.input.dueAt);
  assert.equal(policy.sourcePayload.message, f.input.message);
  const before = await f.port.producer.request({ policyId: policy.id, urgent: true, message: 'MODEL_REPLACEMENT' });
  assert.equal(before.state, 'not_due'); assert.deepEqual(f.port.inbox(), []);
  f.time(f.input.dueAt); await f.port.producer.tick(); const inbox = f.port.inbox(); assert.equal(inbox.length, 1);
  assert.equal(inbox[0].message, f.input.message); assert.equal(inbox[0].eventId, f.input.occurrenceId);
  await f.port.producer.request({ policyId: policy.id, urgent: true, message: 'MODEL_REPLACEMENT', occurrenceId: 'new-identity' });
  assert.deepEqual(f.port.inbox(), inbox);
  f.restore(); await f.port.producer.tick(); assert.deepEqual(f.port.inbox(), inbox);
  const saved = JSON.parse(fs.readFileSync(path.join(f.dir, FILE), 'utf8'));
  assert.equal(Object.values(saved.policies)[0].authorizationRef.id, policy.authorizationRef.id);
  assert.equal(Object.values(saved.inbox)[0].message, f.input.message);
});
test('native ordinary reminder remains durable through quiet restart; model urgent label has no authority', async t => {
  const f = fixture(t), reminder = await f.port.owner.createOccurrence({ ...f.input, operationId: 'ordinary-owner-request', sourceId: 'ordinary-source', occurrenceId: 'ordinary-occurrence', category: 'reminder', message: 'Owner routine reminder', allowUrgent: false });
  f.time(f.input.dueAt); const result = await f.port.producer.request({ policyId: reminder.id, urgent: true });
  assert.equal(result.state, 'deferred'); assert.deepEqual(f.port.inbox(), []);
  f.restore(); f.time(Date.UTC(2026, 9, 26, 7)); await f.port.producer.tick(); const inbox = f.port.inbox();
  assert.equal(inbox.length, 1); assert.equal(inbox[0].message, 'Owner routine reminder');
  f.restore(); await f.port.producer.tick(); assert.deepEqual(f.port.inbox(), inbox);
});
test('different owner cannot recover another owner source and revocation fences a queued occurrence', async t => {
  const f = fixture(t), policy = await f.port.owner.createOccurrence(f.input);
  f.restore('foreign-owner', 'foreign-inbox'); await assert.rejects(f.port.producer.request({ policyId: policy.id }), { code: 'ATTENTION_SCOPE_DENIED' }); assert.deepEqual(f.port.inbox(), []);
  f.restore(); await f.port.owner.revoke(policy.id); f.time(f.input.dueAt); await f.port.producer.tick(); assert.deepEqual(f.port.inbox(), []);
  await assert.rejects(f.port.producer.request({ policyId: policy.id }), { code: 'ATTENTION_SCOPE_DENIED' });
});
test('missing or changed durable owner authorization receipt fails closed on reload', async t => {
  const f = fixture(t), policy = await f.port.owner.createOccurrence(f.input), file = path.join(f.dir, FILE);
  const original = JSON.parse(fs.readFileSync(file));
  for (const mutate of [
    value => { delete value.authorizationRef.id; },
    value => { value.authorizationRef.operationId = 'different-owner-operation'; },
    value => { value.authorizationRef.id = 'changed-native-receipt'; },
    value => { delete value.authorizationRef; delete value.authorizationHash; }
  ]) {
    const data = structuredClone(original); mutate(data.policies[policy.id]); fs.writeFileSync(file, JSON.stringify(data)); f.restore();
    assert.throws(() => f.notifications.inbox(), { code: 'NOTIFICATION_STORAGE_UNAVAILABLE' });
    await assert.rejects(f.port.producer.request({ policyId: policy.id }), { code: 'ATTENTION_SCOPE_DENIED' });
  }
});
test('restored native queue waits for its actual source authority before delivering', async t => {
  const f = fixture(t), policy = await f.port.owner.createOccurrence({ ...f.input, category: 'reminder', allowUrgent: false });
  f.time(f.input.dueAt); await f.port.producer.request({ policyId: policy.id }); assert.deepEqual(f.port.inbox(), []); f.port.close();
  const at = Date.UTC(2026, 9, 26, 7), restored = new QuietNotifications({ dir: f.dir, now: () => at });
  const pending = await restored.tick(); assert.equal(pending[0].reason, 'source_unavailable'); assert.equal(pending[0].state, 'deferred');
  assert.deepEqual(restored.inbox(), []); assert.equal(restored.inbox({ includeDeferred: true })[0].state, 'deferred');
  const actualOwner = createAttentionOwnerPort({ notifications: restored, ownerId: 'native-owner', scopeId: 'native-owner-inbox', now: () => at });
  await actualOwner.producer.tick(); const inbox = actualOwner.inbox(); assert.equal(inbox.length, 1); assert.equal(inbox[0].message, f.input.message);
  await actualOwner.producer.tick(); assert.deepEqual(actualOwner.inbox(), inbox);
});
