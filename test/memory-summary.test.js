'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { MemorySummaryReceipts } = require('../src/memory-summary');
const { applyPersonalMemory, clearPersonalMemory, readPersonalMemory } = require('../src/personal-memory');
const { assemble } = require('../src/context');
const { personalMemorySource } = require('../src/executor-memory');

const makeBot = () => ({ id: 'bot-a', memory: { profile: 'initial preference', journal: [] },
  messages: [{ role: 'user', text: 'first' }, { role: 'bot', text: 'second' }, { role: 'user', text: 'third' }] });
const state = bot => ({ bots: [bot] });

test('host restores missing renderer revision only for matching source and upTo; receipt consumed after commit', () => {
  const receipts = new MemorySummaryReceipts(), bot = makeBot();
  const capture = receipts.capture(bot, bot.messages.slice(0, 2));
  assert.equal(receipts.issue(capture, 'summary', bot), true);
  const incoming = { ...bot, summary: { text: 'summary', upTo: 2 } };
  const admitted = receipts.reconcile(state(incoming), state(bot));
  assert.equal(admitted.state.bots[0].summary.memoryRevision, 0);
  assert.equal(admitted.receiptIds.length, 1);
  assert.equal(receipts.reconcile(state(incoming), state(bot)).receiptIds.length, 1, 'failed save may retry the same receipt');
  receipts.committed(admitted.receiptIds);
  assert.equal(receipts.reconcile(state(incoming), state(bot)).state.bots[0].summary.text, '');
  assert.equal(receipts.reconcile(admitted.state, admitted.state).state.bots[0].summary.text, 'summary');
});

test('wrong source, upTo, Bot or forged revision cannot authenticate a summary', () => {
  const receipts = new MemorySummaryReceipts(), bot = makeBot();
  receipts.issue(receipts.capture(bot, bot.messages.slice(0, 2)), 'summary', bot);
  for (const incoming of [
    { ...bot, summary: { text: 'summary', upTo: 3, memoryRevision: 0 } },
    { ...bot, messages: [{ role: 'user', text: 'different' }, ...bot.messages.slice(1)], summary: { text: 'summary', upTo: 2 } },
    { ...bot, id: 'bot-b', summary: { text: 'summary', upTo: 2 } },
    { ...bot, summary: { text: 'invented', upTo: 2, memoryRevision: 0 } },
  ]) assert.equal(receipts.reconcile(state(incoming), state(bot)).state.bots[0].summary.text, '');
});

test('memory change during inference or before renderer persistence invalidates the old summary without losing chat', () => {
  const receipts = new MemorySummaryReceipts(), bot = makeBot(), capture = receipts.capture(bot, bot.messages);
  const changed = { ...bot, memory: clearPersonalMemory(bot.memory, bot.id, 'profile') };
  assert.equal(receipts.issue(capture, 'old secret', changed), false);
  const second = receipts.capture(bot, bot.messages); receipts.issue(second, 'old secret', bot);
  changed.summary = { text: 'old secret', upTo: 3, memoryRevision: 1 };
  const out = receipts.reconcile(state(changed), state(bot)).state.bots[0];
  assert.equal(out.summary.text, ''); assert.deepEqual(out.messages, bot.messages);
});

test('summary authority expires and has a bounded pending set', () => {
  let now = 0; const receipts = new MemorySummaryReceipts({ now: () => now, max: 2, ttlMs: 10 }), bot = makeBot();
  for (let i = 0; i < 3; i++) receipts.issue(receipts.capture(bot, bot.messages), String(i), bot);
  assert.equal(receipts.pending.size, 2);
  now = 11;
  const out = receipts.reconcile(state({ ...bot, summary: { text: '2', upTo: 3 } }), state(bot));
  assert.equal(out.state.bots[0].summary.text, ''); assert.equal(receipts.pending.size, 0);
});

test('context suppresses stale derived history and projects native memory instead of edited compatibility fields', () => {
  const bot = makeBot();
  // Simulate a serialized renderer snapshot, not a tampered pending host commit.
  bot.memory = structuredClone(applyPersonalMemory(bot.memory, bot.id, { profile: 'CURRENT_PREFERENCE', expectedRevision: 0 }));
  bot.memory.profile = 'FORGED_PROJECTION';
  bot.messages = Array.from({ length: 20 }, (_, i) => ({ role: i % 2 ? 'bot' : 'user', text: i < 8 ? 'OLD_HISTORY_SECRET' : 'recent ' + i }));
  bot.summary = { text: 'STALE_SUMMARY_SECRET', upTo: 8, memoryRevision: 0 };
  const rendered = assemble(bot).messages.map(m => m.content).join('\n');
  assert.match(rendered, /CURRENT_PREFERENCE/);
  for (const old of ['FORGED_PROJECTION', 'STALE_SUMMARY_SECRET', 'OLD_HISTORY_SECRET']) assert.equal(rendered.includes(old), false);
  const receipts = new MemorySummaryReceipts();
  const reconciled = receipts.reconcile(state(bot), state(bot)).state.bots[0];
  const afterSave = assemble(reconciled).messages.map(m => m.content).join('\n');
  assert.equal(afterSave.includes('OLD_HISTORY_SECRET'), false, 'rejecting stale summary must not enable fallback digest');
  delete reconciled.summary;
  assert.equal(assemble(reconciled).messages.some(m => m.content.includes('OLD_HISTORY_SECRET')), false);
});

test('executor memory uses stable native versions and excludes deleted/invalidated sources', () => {
  const bot = makeBot(), source = personalMemorySource({ getBot: () => bot, botId: bot.id });
  const first = source()[0];
  bot.memory = applyPersonalMemory(bot.memory, bot.id, { operation: 'revise', recordId: first.id, expectedVersion: first.version, expectedRevision: 0, text: 'corrected' });
  const corrected = source()[0];
  assert.equal(corrected.id, first.id); assert.equal(corrected.version, first.version + 1);
  const view = readPersonalMemory(bot.memory, bot.id);
  bot.memory = applyPersonalMemory(bot.memory, bot.id, { operation: 'remove', recordId: corrected.id, expectedVersion: corrected.version, expectedRevision: view.revision });
  assert.deepEqual(source(), []);
});
