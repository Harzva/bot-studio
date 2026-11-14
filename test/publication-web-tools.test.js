'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  WEB_TOOL_NAMES,
  toolDefinitions,
  createPublicationWebTools
} = require('../src/publication-web-tools');

const okJson = value => ({
  status: 200,
  ok: true,
  text: async () => JSON.stringify(value),
  body: null
});

function fixtureFetch(handler) {
  const fetch = async (url, options) => {
    fetch.calls.push({ url, options });
    return handler(url, options, fetch.calls.at(-1));
  };
  fetch.calls = [];
  return fetch;
}
fixtureFetch.calls = [];

function tools(fetch, key = 'test-key') {
  return createPublicationWebTools({ getApiKey: () => key, fetchImpl: fetch });
}

test('exports the fixed publication tool contract', () => {
  assert.deepEqual(WEB_TOOL_NAMES, ['web_search', 'web_read']);
  const invoke = async () => ({ sources: [], results: [] });
  const definitions = toolDefinitions(WEB_TOOL_NAMES, invoke);
  assert.equal(definitions.length, 2);
  for (const definition of definitions) {
    assert.equal(definition.risk, 'safe');
    assert.equal(typeof definition.run, 'function');
    assert.equal(definition.params.additionalProperties, false);
  }
});

test('definitions call the host invoke with context signal', async () => {
  const seen = [];
  const definitions = toolDefinitions(WEB_TOOL_NAMES, async (name, args, context) => {
    seen.push({ name, args, context });
    return { ok: true };
  });
  const controller = new AbortController();
  await definitions[0].run({ query: 'open bot' }, {}, { signal: controller.signal });
  await definitions[1].run({ url: 'https://example.com/page' }, {}, { signal: controller.signal });
  assert.deepEqual(seen.map(item => item.name), ['web_search', 'web_read']);
  assert.ok(seen.every(item => item.context.signal === controller.signal));
});

test('search sends a fixed authenticated request and normalizes results', async () => {
  const fetch = fixtureFetch(() => okJson({
    results: [
      { url: 'https://one.example.com/page', title: 'One', snippet: 'First', summary: 'ignored', content: '' },
      { url: 'https://two.example.com/page', title: 'Two', snippet: 'Second' },
      { url: 'https://one.example.com/page', title: 'Repeated', snippet: 'Duplicate' },
      { url: 'https://private.test/page', title: 'Excluded', snippet: 'Excluded' }
    ]
  }));
  const result = await tools(fetch).invoke('web_search', { query: 'open bot' });
  assert.equal(fetch.calls.length, 1);
  const request = fetch.calls[0];
  assert.equal(request.url, 'https://api.deepseek.com/v1/tools/search');
  assert.equal(request.options.method, 'POST');
  assert.equal(request.options.redirect, 'error');
  assert.equal(request.options.headers.authorization, 'Bearer test-key');
  assert.deepEqual(JSON.parse(request.options.body), { query: 'open bot' });
  assert.deepEqual(result, {
    sources: [
      { url: 'https://one.example.com/page', title: 'One' },
      { url: 'https://two.example.com/page', title: 'Two' }
    ],
    results: [
      { url: 'https://one.example.com/page', title: 'One', snippet: 'First' },
      { url: 'https://two.example.com/page', title: 'Two', snippet: 'Second' },
      { url: 'https://one.example.com/page', title: 'Repeated', snippet: 'Duplicate' }
    ]
  });
});

test('read sends the fixed fetch endpoint and normalizes content', async () => {
  const fetch = fixtureFetch(() => okJson({ title: 'Page', content: 'Markdown body', status: 200 }));
  const result = await tools(fetch).invoke('web_read', { url: 'https://example.com/path?q=1' });
  const request = fetch.calls[0];
  assert.equal(request.url, 'https://api.deepseek.com/v1/tools/fetch');
  assert.deepEqual(JSON.parse(request.options.body), { url: 'https://example.com/path?q=1' });
  assert.deepEqual(result, {
    sources: [{ url: 'https://example.com/path?q=1', title: 'Page' }],
    content: 'Markdown body'
  });
});

test('rejects malformed and non-public arguments before any network request', async () => {
  const fetch = fixtureFetch(() => okJson({ title: 'Page', content: 'Body' }));
  const invoke = tools(fetch).invoke;
  const invalidSearch = [
    null, {}, { query: 'x', extra: 1 }, { query: '' }, { query: '   ' }, { query: 1 }
  ];
  const invalidRead = [
    null, {}, { url: 'x', extra: 1 }, { url: 'ftp://example.com/a' },
    { url: 'http://example.com/a' }, { url: 'https://127.0.0.1/a' },
    { url: 'https://[::1]/a' }, { url: 'https://example.com:8443/a' },
    { url: 'https://user:pass@example.com/a' }, { url: 'https://localhost/a' },
    { url: 'https://intranet.local/a' }, { url: 'https://example.internal/a' },
    { url: 'https://example.com./a' }, { url: 'https://example.test/a' }
  ];
  for (const args of invalidSearch) await assert.rejects(() => invoke('web_search', args), { code: 'PUBLISHED_WEB_INVALID_ARGS' });
  for (const args of invalidRead) await assert.rejects(() => invoke('web_read', args), { code: 'PUBLISHED_WEB_INVALID_ARGS' });
  await invoke('web_read', { url: 'https://example.com:443/a' });
  await assert.rejects(() => invoke('unknown', {}), { code: 'PUBLISHED_WEB_INVALID_ARGS' });
  assert.equal(fetch.calls.length, 1);
});

test('does not expose upstream errors or keys', async () => {
  const leaking = fixtureFetch(() => ({ status: 500, text: async () => 'secret_hint' }));
  await assert.rejects(() => tools(leaking).invoke('web_search', { query: 'x' }), { code: 'PUBLISHED_WEB_UNAVAILABLE' });
  const badJson = fixtureFetch(() => ({ status: 200, text: async () => '<html>' }));
  await assert.rejects(() => tools(badJson).invoke('web_search', { query: 'x' }), { code: 'PUBLISHED_WEB_INVALID_RESPONSE' });
  for (const call of [...leaking.calls, ...badJson.calls]) {
    assert.equal(call.options.headers.authorization, 'Bearer test-key');
  }
});

test('caps normalized output and large response bodies', async () => {
  const many = Array.from({ length: 30 }, (_, index) => ({
    url: 'https://example.com/' + index, title: 'T' + index, snippet: 'S' + index
  }));
  const capped = await tools(fixtureFetch(() => okJson({ results: many })))
    .invoke('web_search', { query: 'x' });
  assert.equal(capped.results.length, 20);
  assert.equal(capped.sources.length, 20);

  const long = await tools(fixtureFetch(() => okJson({ title: 'x'.repeat(400), content: 'y'.repeat(60000) })))
    .invoke('web_read', { url: 'https://example.com/a' });
  assert.equal(long.sources[0].title.length, 200);
  assert.equal(long.content.length, 50000);

  const oversized = fixtureFetch(() => ({ status: 200, body: { getReader: () => ({ read: async () => ({ done: false, value: Buffer.alloc(513 * 1024) }), cancel: async () => {} }) } }));
  await assert.rejects(() => tools(oversized).invoke('web_read', { url: 'https://example.com/a' }), { code: 'PUBLISHED_WEB_RESPONSE_TOO_LARGE' });
});

test('honors caller abort and does not call the network after abort', async () => {
  const controller = new AbortController();
  const fetch = fixtureFetch(() => okJson({ results: [] }));
  controller.abort();
  await assert.rejects(() => tools(fetch).invoke('web_search', { query: 'x' }, { signal: controller.signal }), { code: 'PUBLISHED_WEB_ABORTED' });
  assert.equal(fetch.calls.length, 0);
});

test('passes an abort-linked request signal to fetch', async () => {
  const controller = new AbortController();
  let observed;
  const fetch = async (_url, options) => {
    observed = options.signal;
    controller.abort();
    const error = new Error('This operation was aborted');
    error.name = 'AbortError';
    throw error;
  };
  await assert.rejects(() => tools(fetch).invoke('web_search', { query: 'x' }, { signal: controller.signal }), { code: 'PUBLISHED_WEB_ABORTED' });
  assert.ok(observed && typeof observed.addEventListener === 'function');
});
