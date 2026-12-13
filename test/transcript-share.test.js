'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const test = require('node:test');
const { SCHEMA, TRANSCRIPT_SHARE_MAX_BYTES, readTranscriptShareDocument, projectBotTranscript, createTranscriptShareDesktop } = require('../src/transcript-share');

test('transcript includes only final visible messages in the selected range', () => {
  const messages = Array.from({ length: 45 }, (_, i) => ({ role: 'user', text: `Message ${i}` }));
  messages.push(
    { role: 'user', text: 'private page wrapper', pageInstruction: 'Public question', attachments: ['secret.txt'] },
    { role: 'system', text: 'system instruction' },
    { role: 'tool', text: 'tool output' },
    { role: 'bot', error: true, text: 'driver error' },
    { role: 'bot', streaming: true, text: 'unfinished answer' },
    { role: 'bot', stopped: true, text: 'cancelled answer' },
    { role: 'bot', text: '<think>private reasoning</think>Public answer\n```a2ui\n{"private":true}\n```\nMore text' }
  );
  const bot = { name: 'Review Bot', messages, instructions: 'private settings' };
  for (const limit of [10, 20, 40]) {
    const snapshot = projectBotTranscript(bot, { limit });
    assert.equal(snapshot.messages.length, limit);
    assert.equal(snapshot.messages[0].text, `Message ${47 - limit}`);
    assert.deepEqual(snapshot.messages.slice(-2), [
      { role: 'user', text: 'Public question' }, { role: 'bot', text: 'Public answer\n\nMore text' }
    ]);
    assert.deepEqual(Object.keys(snapshot), ['schema', 'botName', 'messages']);
  }
  assert.deepEqual(projectBotTranscript(bot, { messageIndex: 45 }).messages, [{ role: 'user', text: 'Public question' }]);
  assert.throws(() => projectBotTranscript(bot, { messageIndex: 46 }), { code: 'TRANSCRIPT_SHARE_EMPTY' });
  assert.throws(() => projectBotTranscript(bot, { limit: 999 }), { code: 'TRANSCRIPT_SHARE_INVALID' });
});

test('canonical document rejects extra fields and enforces redaction and byte limits', () => {
  const document = { schema: SCHEMA, botName: 'Review Bot', messages: [{ role: 'bot',
    text: 'api_key=synthetic-secret #token=synthetic-test /Users/fixture/review.md\n<b>literal</b>' }] };
  const clean = readTranscriptShareDocument(document);
  assert.equal(clean.messages[0].text, 'api_key = [REDACTED] #token=[已隐藏] [本机路径]\n<b>literal</b>');
  assert.deepEqual(readTranscriptShareDocument(clean), clean);
  assert.throws(() => readTranscriptShareDocument({ ...document, attachments: [] }), { code: 'TRANSCRIPT_SHARE_INVALID' });
  assert.throws(() => readTranscriptShareDocument({ ...document, messages: [{ role: 'admin', text: 'x' }] }), { code: 'TRANSCRIPT_SHARE_INVALID' });
  assert.throws(() => readTranscriptShareDocument({ ...document, messages: [{ role: 'bot', text: '对'.repeat(TRANSCRIPT_SHARE_MAX_BYTES / 2) }] }),
    { code: 'TRANSCRIPT_SHARE_TOO_LARGE' });
});

test('desktop uploads the exact preview, fences stale content, and retries with one link', async () => {
  let clock = 1700000000000;
  const bot = { name: 'Review Bot', messages: [{ role: 'user', text: 'One' }] };
  const uploads = [];
  const handler = createTranscriptShareDesktop({ assertOpen() {}, now: () => clock, readBot(id) {
    assert.equal(id, 'personal');
    return bot;
  }, getClient: () => ({ url: 'https://example.test/account', async transcriptShare(action, input) {
    assert.equal(action, 'create');
    uploads.push(input);
    return { share: { id: input.id, createdAt: clock, expiresAt: clock + 86400000, summary: { botName: bot.name, messageCount: 1 } } };
  } }) });
  const preview = await handler('preview', { botId: 'personal', limit: 10 });
  bot.messages[0].text = 'Two';
  const input = { receiptId: preview.receiptId, days: 1, attemptId: randomUUID() };
  await assert.rejects(handler('create', input), { code: 'TRANSCRIPT_SHARE_PREVIEW_STALE' });
  assert.equal(uploads.length, 0);
  bot.messages[0].text = 'One';
  const published = await handler('create', input);
  assert.deepEqual(await handler('create', input), published);
  assert.deepEqual(uploads, [uploads[0], uploads[0]]);
  assert.deepEqual(uploads[0].transcript, preview.transcript);
  assert.equal(published.link, `https://example.test/account/t/${input.attemptId}#token=${uploads[0].token}`);
  clock += 10 * 60 * 1000;
  await assert.rejects(handler('create', input), { code: 'TRANSCRIPT_SHARE_PREVIEW_STALE' });
  assert.equal(uploads.length, 2);
});
