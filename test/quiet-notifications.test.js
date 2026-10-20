'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { QuietNotifications, FILE } = require('../src/quiet-notifications');
const { writeJson } = require('../src/persistence');

async function fixture(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-notify-'));
  try { await fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
const event = (kind = 'completed', scopeId = 'bot_a', eventId = 'task_1') => ({ kind, scopeId, eventId });

test('routine progress stays quiet; foreground terminal claim cannot sound later or after restart', () => fixture(async dir => {
  let sent = 0;
  let service = new QuietNotifications({ dir, send: () => { sent++; } });
  assert.equal((await service.notify(event('progress'))).state, 'quiet');
  assert.equal(fs.existsSync(path.join(dir, FILE)), false);
  assert.equal((await service.notify(event(), { foreground: true })).state, 'suppressed');
  assert.equal((await service.notify(event())).duplicate, true);
  service = new QuietNotifications({ dir, send: () => { sent++; } });
  assert.equal((await service.notify(event())).duplicate, true);
  assert.equal(sent, 0);
}));

test('background task terminal once, repeated blocked and approvals once, distinct Bot/run independent', () => fixture(async dir => {
  const sent = [];
  const service = new QuietNotifications({ dir, send: value => sent.push(value) });
  await service.notify(event()); await service.notify(event('failed'));
  await service.notify(event('blocked', 'bot_a', 'run_1:human')); await service.notify(event('blocked', 'bot_a', 'run_1:human'));
  await service.notify(event('approval', 'bot_a', 'approval_1')); await service.notify(event('approval', 'bot_a', 'approval_1'));
  await service.notify(event('completed', 'bot_b'));
  assert.equal(sent.length, 4);
  assert(service.snapshot().receipts.every(value => value.state === 'submitted'));
}));

test('durable claim precedes sender and concurrent identical events cannot duplicate', () => fixture(async dir => {
  let release, sent = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const service = new QuietNotifications({ dir, send: async () => {
    sent++;
    const saved = JSON.parse(fs.readFileSync(path.join(dir, FILE)));
    assert.equal(Object.values(saved.receipts)[0].state, 'claimed');
    await gate;
  } });
  const first = service.notify(event());
  assert.equal((await service.notify(event())).duplicate, true);
  release(); await first;
  assert.equal(sent, 1);
}));

test('ambiguous sender failure and saved in-flight claim never replay', () => fixture(async dir => {
  let sent = 0;
  const service = new QuietNotifications({ dir, send: () => { sent++; throw new Error('unknown OS outcome'); } });
  assert.equal((await service.notify(event())).state, 'unknown');
  const saved = JSON.parse(fs.readFileSync(path.join(dir, FILE)));
  Object.values(saved.receipts)[0].state = 'claimed'; writeJson(path.join(dir, FILE), saved);
  const restored = new QuietNotifications({ dir, send: () => { sent++; } });
  assert.equal((await restored.notify(event())).duplicate, true);
  assert.equal(restored.snapshot().receipts[0].state, 'unknown');
  assert.equal(sent, 1);
}));

test('failure saving claim prevents sender; failure saving final result disables later notifications', () => fixture(async dir => {
  let sent = 0, writes = 0;
  const before = new QuietNotifications({ dir, send: () => { sent++; }, persist: () => { throw new Error('disk'); } });
  await assert.rejects(before.notify(event()), { code: 'NOTIFICATION_STORAGE_UNAVAILABLE' }); assert.equal(sent, 0);
  const after = new QuietNotifications({ dir, send: () => { sent++; }, persist: (file, value) => {
    if (++writes === 2) throw new Error('disk'); writeJson(file, value);
  } });
  assert.equal((await after.notify(event())).state, 'unknown'); assert.equal(sent, 1);
  await assert.rejects(after.notify(event('approval')), { code: 'NOTIFICATION_STORAGE_UNAVAILABLE' }); assert.equal(sent, 1);
}));

test('corrupt receipts fail closed rather than restore empty dedupe state', () => fixture(async dir => {
  fs.writeFileSync(path.join(dir, FILE), '{broken');
  let sent = 0;
  const service = new QuietNotifications({ dir, send: () => { sent++; } });
  await assert.rejects(service.notify(event()), { code: 'NOTIFICATION_STORAGE_UNAVAILABLE' }); assert.equal(sent, 0);
}));

test('missing primary with retained backup is not a new install and cannot replay an alert', () => fixture(async dir => {
  let sent = 0;
  const first = new QuietNotifications({ dir, send: () => { sent++; } });
  await first.notify(event());
  assert.equal(sent, 1); assert.equal(fs.existsSync(path.join(dir, FILE + '.bak')), true);
  fs.unlinkSync(path.join(dir, FILE));
  const restored = new QuietNotifications({ dir, send: () => { sent++; } });
  await assert.rejects(restored.notify(event()), { code: 'NOTIFICATION_STORAGE_UNAVAILABLE' });
  assert.equal(sent, 1);
  fs.unlinkSync(path.join(dir, FILE + '.bak'));
  fs.symlinkSync(path.join(dir, 'missing-backup-target'), path.join(dir, FILE + '.bak'));
  const dangling = new QuietNotifications({ dir, send: () => { sent++; } });
  await assert.rejects(dangling.notify(event()), { code: 'NOTIFICATION_STORAGE_UNAVAILABLE' });
  assert.equal(sent, 1);
}));

test('bounded history refuses new events without evicting old identities or storing text', () => fixture(async dir => {
  let sent = 0;
  const service = new QuietNotifications({ dir, send: () => { sent++; }, limit: 1 });
  await service.notify({ ...event(), text: 'PRIVATE_CONTENT', token: 'PRIVATE_SECRET' });
  assert.equal(fs.readFileSync(path.join(dir, FILE), 'utf8').includes('PRIVATE_'), false);
  await assert.rejects(service.notify(event('approval')), { code: 'NOTIFICATION_STORAGE_UNAVAILABLE' });
  assert.equal(sent, 1); assert.equal(service.snapshot().receipts.length, 1);
}));
