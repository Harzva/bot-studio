'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { prepareProactiveWatchSession } = require('../scripts/proactive-watch-session');
async function fixture(t, options = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-inbox-')); let assessments = 0;
  const startAt = Date.UTC(2026, 9, 25, 22);
  const session = await prepareProactiveWatchSession({ home, startAt, objective: 'Review the engineering project when it stops progressing.',
    criteria: ['Report a concrete owner decision'], getApi: () => ({ apiKey: 'local-fixture-only', model: 'local-assessment-fixture' }),
    chatOnce: async input => { assessments++; assert(input.messages[0].content.includes('Return JSON only')); return { text: JSON.stringify({ action: 'needs_user', message: 'Owner must choose the next engineering step.', urgent: true }) }; },
    ...options });
  t.after(async () => { await session.close(); fs.rmSync(home, { recursive: true, force: true }); });
  return { session, home, startAt, count: () => assessments };
}
test('native authorized assessment -> watch -> durable inbox persists actual message and one receipt across restart', async t => {
  const f = await fixture(t); assert.equal(f.count(), 0, 'preparation never invokes a model');
  await f.session.tickAt(f.startAt); await f.session.tickAt(f.startAt + 1000); await f.session.tickAt(f.startAt + 2000);
  assert.equal(f.count(), 1); const inbox = f.session.inbox(); assert.equal(inbox.length, 1);
  assert.equal(inbox[0].message, 'Owner must choose the next engineering step.'); assert.equal(inbox[0].state, 'delivered');
  const watch = f.session.state().watch; assert.equal(watch.noticeReceipt.localDelivery.messageId, inbox[0].messageId);
  const disk = JSON.parse(fs.readFileSync(path.join(f.home, 'attention', 'notification-receipts.json'), 'utf8'));
  assert.equal(Object.values(disk.inbox)[0].messageId, inbox[0].messageId);
  f.session.restartAttention(); await f.session.tickAt(f.startAt + 3000); assert.deepEqual(f.session.inbox(), inbox); assert.equal(f.count(), 1);
});
test('real watch ticks expose the host-counted idle threshold to assessment without forcing a notification', async t => {
  const requests = [];
  const f = await fixture(t, { intervalMs: 700, stalledAfterMs: 1400, chatOnce: async input => {
    requests.push(input); return { text: JSON.stringify({ action: 'wait' }) };
  } });
  await f.session.tickAt(f.startAt); await f.session.tickAt(f.startAt + 700); assert.equal(requests.length, 0);
  await f.session.tickAt(f.startAt + 1400); assert.equal(requests.length, 1);
  const { watchObservation: fact } = JSON.parse(requests[0].messages[1].content);
  assert.deepEqual(fact, { idleTimeBasis: 'eligible_observed_intervals_only', mode: 'observe', eligibleIdleMs: 1400,
    stalledAfterMs: 1400, intervalMs: 700, lastObservedAt: f.startAt + 1400, lastMeaningfulProgressAt: f.startAt,
    stalled: true, trigger: 'eligible_idle_threshold' });
  assert.equal(requests[0].tools, undefined); assert.equal(f.session.inbox().length, 0);
  assert.equal(f.session.state().watch.mode, 'observe'); assert.deepEqual(f.session.state().watch.actions, {});
});
test('a wall-clock jump contributes no idle time to the native assessment context', async t => {
  const observations = [], intervalMs = 500, threshold = 2000;
  const f = await fixture(t, { intervalMs, stalledAfterMs: threshold, chatOnce: async input => {
    observations.push(JSON.parse(input.messages[1].content).watchObservation); return { text: JSON.stringify({ action: 'wait' }) };
  } });
  await f.session.tickAt(f.startAt); await f.session.tickAt(f.startAt + intervalMs);
  const jumpedAt = f.startAt + 86400000;
  await f.session.tickAt(jumpedAt); assert.equal(f.session.state().watch.eligibleIdleMs, intervalMs); assert.equal(observations.length, 0);
  await f.session.tickAt(jumpedAt + intervalMs); await f.session.tickAt(jumpedAt + 2 * intervalMs); assert.equal(observations.length, 0);
  await f.session.tickAt(jumpedAt + 3 * intervalMs); assert.equal(observations.length, 1);
  assert.equal(observations[0].eligibleIdleMs, threshold); assert.equal(observations[0].stalledAfterMs, threshold);
  assert.equal(observations[0].lastObservedAt, jumpedAt + 3 * intervalMs);
  assert.equal(observations[0].idleTimeBasis, 'eligible_observed_intervals_only'); assert.equal(observations[0].stalled, true);
});
test('model urgent flag cannot bypass owner quiet hours, while owner category authorization may interrupt once', async t => {
  const quietHours = { startHour: 21, endHour: 7, timeZone: 'UTC' };
  const normal = await fixture(t, { quietHours });
  for (const delta of [0, 1000, 2000]) await normal.session.tickAt(normal.startAt + delta);
  assert.equal(normal.count(), 1); assert.equal(normal.session.inbox().length, 0); assert(normal.session.state().watch.pendingNotice);
  normal.session.restartAttention(); await normal.session.tickAt(normal.startAt + 9 * 3600000);
  assert.equal(normal.session.inbox().length, 1); assert.equal(normal.count(), 1);
  const authorized = await fixture(t, { quietHours, attention: { urgentCategories: ['approval'] } });
  for (const delta of [0, 1000, 2000]) await authorized.session.tickAt(authorized.startAt + delta);
  assert.equal(authorized.session.inbox().length, 1); assert.equal(authorized.count(), 1);
  authorized.session.restartAttention(); await authorized.session.tickAt(authorized.startAt + 3000);
  assert.equal(authorized.session.inbox().length, 1); assert.equal(authorized.count(), 1);
});
test('stopping the actual watch cancels a pending quiet notice and authority loss cannot deliver it', async t => {
  const f = await fixture(t, { quietHours: { startHour: 21, endHour: 7, timeZone: 'UTC' } });
  for (const delta of [0, 1000, 2000]) await f.session.tickAt(f.startAt + delta);
  assert(f.session.state().watch.pendingNotice); await f.session.stop();
  f.session.restartAttention(); await f.session.tickAt(f.startAt + 9 * 3600000); assert.equal(f.session.inbox().length, 0);
});

test('restart repairs a real DB notice claim made before the inbox transaction without reassessing', async t => {
  const { writeJson } = require('../src/persistence'); let failFirstReceipt = true;
  const f = await fixture(t, { notificationPersist(file, data) {
    if (failFirstReceipt && Object.keys(data.receipts).length) { failFirstReceipt = false; throw Error('crash before native inbox commit'); }
    writeJson(file, data);
  } });
  await f.session.tickAt(f.startAt); await f.session.tickAt(f.startAt + 1000);
  await assert.rejects(f.session.tickAt(f.startAt + 2000), { code: 'NOTIFICATION_STORAGE_UNAVAILABLE' });
  const claimed = f.session.state().watch; assert.equal(claimed.noticeReceipt.status, 'claimed'); assert.equal(claimed.pendingNotice, null);
  assert.equal(claimed.noticeEvent.message, 'Owner must choose the next engineering step.');
  const file = path.join(f.home, 'attention', 'notification-receipts.json');
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(file)).receipts).length, 0);
  f.session.restartAttention(); await f.session.tickAt(f.startAt + 3000);
  const inbox = f.session.inbox(); assert.equal(inbox.length, 1); assert.equal(inbox[0].message, claimed.noticeEvent.message);
  assert.equal(f.session.state().watch.noticeReceipt.localDelivery.messageId, inbox[0].messageId); assert.equal(f.count(), 1);
  f.session.restartAttention(); await f.session.tickAt(f.startAt + 4000); assert.deepEqual(f.session.inbox(), inbox); assert.equal(f.count(), 1);
});
test('a real inbox commit with unknown OS outcome repairs the missing DB receipt without sending again', async t => {
  let osAttempts = 0;
  const f = await fixture(t, { sendNotification() { osAttempts++; throw Error('OS acknowledgement unknown'); } });
  const repository = f.session.workspace.repository, apply = repository.apply.bind(repository); let dropAck = true;
  f.session.service.repository = { ...repository, apply(input) {
    if (dropAck && input.commands.some(command => command.entity?.noticeReceipt?.state === 'unknown')) { dropAck = false; throw Error('crash before watch acknowledgement'); }
    return apply(input);
  } };
  await f.session.tickAt(f.startAt); await f.session.tickAt(f.startAt + 1000); await f.session.tickAt(f.startAt + 2000);
  assert.equal(f.session.state().watch.noticeReceipt.status, 'claimed'); const inbox = f.session.inbox(); assert.equal(inbox.length, 1);
  assert.equal(f.session.attentionSnapshot().receipts[0].state, 'unknown'); assert.equal(osAttempts, 1);
  f.session.restartAttention(); await f.session.tickAt(f.startAt + 3000);
  assert.deepEqual(f.session.inbox(), inbox); assert.equal(osAttempts, 1); assert.equal(f.count(), 1);
  assert.equal(f.session.state().watch.noticeReceipt.state, 'unknown');
  assert.equal(f.session.state().watch.noticeReceipt.localDelivery.messageId, inbox[0].messageId);
});
