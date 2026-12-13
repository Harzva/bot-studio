'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  MAX_PERSISTED_RESULT_BYTES,
  MAX_APP_DETAIL_BYTES,
  createAppDetailStore,
  guardPersistedResult,
} = require('../src/result-payload-guard');

test('passes payloads <= maxBytes untouched and stubs oversized payloads with paginated detailHandle', () => {
  assert.equal(MAX_PERSISTED_RESULT_BYTES, 1024 * 1024);
  assert.equal(MAX_APP_DETAIL_BYTES, 10 * 1024 * 1024);
  const store = createAppDetailStore({ maxEntries: 4, maxEntryBytes: 200000 });
  const scope = { botId: 'bot_a', pluginId: 'example' };

  const small = guardPersistedResult({ ok: true, count: 3 }, { maxBytes: 1024, detailStore: store, scope });
  assert.equal(small.oversized, false);
  assert.deepEqual(small.persisted, { ok: true, count: 3 });
  assert.equal(small.detailHandle, null);

  const bigPayload = {
    token: 'secret-token-should-redact',
    items: Array.from({ length: 120 }, (_, i) => ({
      i,
      note: 'Bearer super-secret-bearer-token-1234567890 ' + 'x'.repeat(200),
    })),
  };
  const guarded = guardPersistedResult(bigPayload, {
    maxBytes: 1024,
    previewChars: 240,
    detailStore: store,
    scope,
  });
  assert.equal(guarded.oversized, true);
  assert.equal(guarded.persisted.resultOmitted, true);
  assert.equal(guarded.persisted.oversized, true);
  assert.ok(guarded.persisted.byteLength > 1024);
  assert.ok(guarded.persisted.preview.length <= 240);
  assert.doesNotMatch(guarded.persisted.preview, /super-secret-bearer-token|secret-token-should-redact/);
  assert.ok(guarded.detailHandle);

  // Paginated read with 4096-byte chunks reconstructs valid JSON with secrets redacted
  let assembled = '';
  let offset = 0;
  for (;;) {
    const page = store.read(guarded.detailHandle, { scope, offset, limit: 4096 });
    assembled += page.chunk;
    offset = page.nextOffset;
    if (!page.hasMore) break;
  }
  const parsed = JSON.parse(assembled);
  assert.equal(parsed.token, '[REDACTED]');
  assert.equal(parsed.items.length, 120);
  assert.doesNotMatch(parsed.items[0].note, /super-secret-bearer-token/);

  // Cross-scope read is denied
  assert.throws(() => store.read(guarded.detailHandle, {
    scope: { botId: 'bot_b', pluginId: 'example' },
  }), { code: 'DETAIL_SCOPE_DENIED' });
});

test('refuses storing details larger than maxEntryBytes and respects TTL/LRU eviction', () => {
  let clock = 1000;
  const store = createAppDetailStore({ maxEntries: 2, maxEntryBytes: 512, ttlMs: 500, now: () => clock });
  const scope = { botId: 'bot_a', pluginId: 'p' };

  const tooBig = guardPersistedResult({ text: 'z'.repeat(600) }, {
    maxBytes: 100,
    detailStore: store,
    scope,
  });
  assert.equal(tooBig.oversized, true);
  assert.equal(tooBig.detailHandle, null);
  assert.equal(Object.hasOwn(tooBig.persisted, 'detailHandle'), false);

  const h1 = store.put({ v: 1, s: 'a'.repeat(150) }, { scope }).handle;
  const h2 = store.put({ v: 2, s: 'b'.repeat(150) }, { scope }).handle;
  const h3 = store.put({ v: 3, s: 'c'.repeat(150) }, { scope }).handle;
  assert.equal(store.has(h1), false);
  assert.equal(store.has(h2), true);
  assert.equal(store.has(h3), true);

  clock += 600;
  assert.equal(store.has(h2), false);
  assert.throws(() => store.read(h3, { scope }), { code: 'DETAIL_NOT_FOUND' });
});


test('redacts gh[pousr]_, JWT, Bearer, URL creds, and strips unsafe keys via canonical protocol-sanitizer', () => {
  const { sanitizeJsonValue } = require('../src/result-payload-guard');
  const malicious = Object.defineProperty(
    {
      token: 'secret-token',
      jwt: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.sig12345678',
      gh: 'ghu_' + 'abcdefghijklmnopqrstuvwxyz1234',
      url: 'https://alice:hunter2pw@example.com/path',
    },
    '__proto__',
    { value: { polluted: true }, enumerable: true },
  );
  const clean = sanitizeJsonValue(malicious);
  assert.equal(clean.token, '[REDACTED]');
  assert.equal(clean.jwt, 'Bearer [REDACTED]');
  assert.equal(clean.gh, '[REDACTED]');
  assert.equal(clean.url, 'https://alice:[REDACTED]@example.com/path');
  assert.equal(Object.hasOwn(clean, '__proto__'), false);
});
