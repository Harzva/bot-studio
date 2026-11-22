'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  DEFAULT_MAX_INJECTED_BYTES,
  CONTEXT_HEADER,
  createUiModelContextStore,
} = require('../src/ui-model-context');

test('updates overwrite per (botId, viewId), empty payload clears, and list isolates bots', () => {
  const store = createUiModelContextStore();
  const first = store.update({
    botId: 'bot_a',
    viewId: 'a2ui:msg_1',
    source: 'a2ui',
    title: 'Checklist',
    content: [{ type: 'text', text: '1/2 checked' }],
    structuredContent: { checked: ['Step 1'], unchecked: ['Step 2'] },
  });
  assert.equal(first.cleared, false);
  assert.equal(first.activeViews, 1);

  store.update({
    botId: 'bot_a',
    viewId: 'a2ui:msg_1',
    source: 'a2ui',
    title: 'Checklist',
    content: '2/2 checked',
    structuredContent: { checked: ['Step 1', 'Step 2'], unchecked: [] },
  });
  assert.equal(store.list('bot_a').length, 1);
  assert.equal(store.list('bot_a')[0].text, '2/2 checked');
  assert.deepEqual(store.list('bot_a')[0].structuredContent.checked, ['Step 1', 'Step 2']);
  assert.deepEqual(store.list('bot_b'), []);
  assert.equal(store.buildContextMessage('bot_b'), null);

  const built = store.buildContextMessage('bot_a');
  assert.ok(built.text.startsWith(CONTEXT_HEADER));
  assert.match(built.text, /<ui-model-context>[\s\S]*Step 2[\s\S]*<\/ui-model-context>/);
  assert.equal(built.views, 1);

  const cleared = store.update({
    botId: 'bot_a',
    viewId: 'a2ui:msg_1',
    source: 'a2ui',
    content: '',
    structuredContent: {},
  });
  assert.equal(cleared.cleared, true);
  assert.equal(cleared.activeViews, 0);
  assert.equal(store.buildContextMessage('bot_a'), null);
});

test('rejects non-object structuredContent, prototype tricks, and getters', () => {
  const store = createUiModelContextStore();
  for (const bad of [
    ['not', 'object'],
    'string',
    42,
    new Date(),
    JSON.parse('{"__proto__": {"admin": true}}'),
  ]) {
    assert.throws(() => store.update({
      botId: 'bot_a',
      viewId: 'a2ui:bad',
      source: 'a2ui',
      structuredContent: bad,
    }), { code: 'UI_MODEL_CONTEXT_INVALID' });
  }
  let accessed = false;
  const getterObj = { get secret() { accessed = true; return 'leak'; } };
  assert.throws(() => store.update({
    botId: 'bot_a',
    viewId: 'a2ui:getter',
    source: 'a2ui',
    structuredContent: getterObj,
  }), { code: 'UI_MODEL_CONTEXT_INVALID' });
  assert.equal(accessed, false);
});

test('enforces 8-view LRU per bot and 16 KiB injection cap with secret redaction', () => {
  const store = createUiModelContextStore();
  for (let i = 1; i <= 9; i++) {
    store.update({
      botId: 'bot_lru',
      viewId: `a2page:p_${i}`,
      source: 'a2page',
      title: `Page ${i}`,
      content: 'Bearer secret-token-12345678901234567890 sk-abcdefgh12345678',
      structuredContent: { apiKey: 'raw-secret-value', page: i },
    });
    if (i === 1) {
      // Touch view 1 again later? No, test plain FIFO/LRU first on 1..9, then touch 2 before adding 10
    }
  }
  const listed = store.list('bot_lru');
  assert.equal(listed.length, 8);
  assert.equal(listed.some(v => v.viewId === 'a2page:p_1'), false);
  assert.equal(listed[0].viewId, 'a2page:p_9');
  assert.equal(listed[0].structuredContent.apiKey, '[REDACTED]');
  assert.doesNotMatch(listed[0].text, /secret-token|sk-abcdefgh/);

  // Touch p_2 so p_3 becomes oldest when adding p_10
  store.update({
    botId: 'bot_lru',
    viewId: 'a2page:p_2',
    source: 'a2page',
    content: 'refreshed p2',
    structuredContent: { page: 2 },
  });
  store.update({
    botId: 'bot_lru',
    viewId: 'a2page:p_10',
    source: 'a2page',
    content: 'added p10',
    structuredContent: { page: 10 },
  });
  const idsAfterTouch = store.list('bot_lru').map(v => v.viewId);
  assert.ok(idsAfterTouch.includes('a2page:p_2'));
  assert.ok(!idsAfterTouch.includes('a2page:p_3'));

  // Test 16 KiB cap when multiple large views exist
  const largeText = 'x'.repeat(3500);
  for (let i = 1; i <= 7; i++) {
    store.update({
      botId: 'bot_cap',
      viewId: `plugin:v_${i}`,
      source: 'plugin',
      content: largeText,
      structuredContent: { payload: 'y'.repeat(3000), index: i },
    });
  }
  const built = store.buildContextMessage('bot_cap');
  assert.ok(built.byteLength <= DEFAULT_MAX_INJECTED_BYTES);
  assert.ok(built.omittedViews >= 1);
  assert.match(built.text, /plugin:v_7/);
});
