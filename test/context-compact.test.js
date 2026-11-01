'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { compactContext } = require('../src/context-compact');

test('compacts old messages and summarizes removed text', () => {
  const messages = [
    { role: 'user', text: 'a'.repeat(100) },
    { role: 'bot', text: 'b'.repeat(100) },
    { role: 'user', text: 'c'.repeat(30) },
    { role: 'bot', text: 'd'.repeat(30) },
  ];

  const result = compactContext(messages, {
    maxChars: 60,
    keepRecent: 2,
    minKeep: 2,
  });

  assert.equal(result.compacted, true);
  assert.equal(result.originalCount, 4);
  assert.equal(result.keptCount, 2);
  assert.deepEqual(result.messages, messages.slice(2));
  assert.equal(result.summary, `${'a'.repeat(80)}\n${'b'.repeat(80)}`);
});

test('does not compact when messages fit the character budget', () => {
  const messages = [
    { role: 'user', text: 'first' },
    { role: 'bot', text: 'second' },
    { role: 'user', text: 'third' },
  ];

  const result = compactContext(messages, {
    maxChars: 100,
    keepRecent: 1,
    minKeep: 1,
  });

  assert.deepEqual(result, {
    messages,
    summary: '',
    compacted: false,
    originalCount: 3,
    keptCount: 3,
  });
});

test('handles an empty message array', () => {
  const result = compactContext([]);

  assert.deepEqual(result, {
    messages: [],
    summary: '',
    compacted: false,
    originalCount: 0,
    keptCount: 0,
  });
});

test('does not mutate messages or options', () => {
  const messages = [
    { role: 'user', text: 'old message' },
    { role: 'bot', text: 'old response' },
    { role: 'user', text: 'latest message' },
  ];
  const options = { maxChars: 5, keepRecent: 1, minKeep: 1 };
  const messagesSnapshot = structuredClone(messages);
  const optionsSnapshot = { ...options };

  compactContext(messages, options);

  assert.deepEqual(messages, messagesSnapshot);
  assert.deepEqual(options, optionsSnapshot);
});
