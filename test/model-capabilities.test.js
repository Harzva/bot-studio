'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  SOURCE_RANK, normalizeCatalogEntry, rememberModelCapabilities, registerBuiltinCapability,
  resolveModelCapability, resolveModelCapabilityForAdapter, endpointDigest, catalogVersion, clearModelCapabilities, _cache,
} = require('../src/model-capabilities');

test.beforeEach(() => clearModelCapabilities());

const entry = (id, raw = {}) => {
  const { observedAt, ...fields } = raw;
  return normalizeCatalogEntry({ id, name: id, ...fields }, observedAt ? { observedAt } : {});
};

test('catalog aliases are normalized to positive safe integers and keep a stable digest', () => {
  const observedAt = '2026-11-08T00:00:00.000Z';
  const snake = entry('snake', { context_window: 131072, max_output_tokens: 8192, observedAt });
  const camel = entry('camel', { contextWindow: 131072, maxCompletionTokens: 8192, observedAt });
  assert.equal(snake.contextWindowTokens, 131072);
  assert.equal(snake.maxOutputTokens, 8192);
  assert.equal(camel.contextWindowTokens, 131072);
  assert.equal(camel.maxOutputTokens, 8192);
  assert.equal(snake.capability.source, 'provider-catalog');
  assert.equal(snake.capability.digest, entry('snake', { contextWindow: 131072, maxOutputTokens: 8192, observedAt }).capability.digest);
  assert.deepEqual(normalizeCatalogEntry(snake, { observedAt }), snake);
});

test('observation time is audit metadata and does not look like capability drift', () => {
  const first = entry('m', { context_window: 131072, max_output_tokens: 8192,
    observedAt: '2026-11-08T00:00:00.000Z' });
  const second = entry('m', { context_window: 131072, max_output_tokens: 8192,
    observedAt: '2026-11-08T01:00:00.000Z' });
  assert.equal(first.capability.digest, second.capability.digest);
  rememberModelCapabilities({ providerId: 'p', endpoint: 'https://one/v1', models: [first] });
  const before = resolveModelCapability({ providerId: 'p', endpoint: 'https://one/v1', modelId: 'm' });
  rememberModelCapabilities({ providerId: 'p', endpoint: 'https://one/v1', models: [second] });
  const after = resolveModelCapability({ providerId: 'p', endpoint: 'https://one/v1', modelId: 'm' });
  assert.equal(after.digest, before.digest);
  assert.equal(after.observedAt, '2026-11-08T01:00:00.000Z');
});

test('invalid and partial fields stay unknown with a field-level reason', () => {
  const invalid = entry('invalid', { context_window: -1, max_output_tokens: 4096 });
  assert.equal(invalid.contextWindowTokens, null);
  assert.equal(invalid.maxOutputTokens, 4096);
  assert.equal(invalid.capability.unknownReason, 'partial');
  assert.equal(invalid.capability.fieldReasons.contextWindowTokens, 'invalid');

  for (const value of [0, 1.5, '4096', Number.MAX_SAFE_INTEGER + 1]) {
    const row = entry('bad', { context_length: value });
    assert.equal(row.contextWindowTokens, null);
    assert.equal(row.capability.fieldReasons.contextWindowTokens, 'invalid');
  }
});

test('missing or unreadable sources never infer a window from the model name', () => {
  const row = entry('claude-3-5-sonnet-200k');
  assert.equal(row.contextWindowTokens, null);
  assert.equal(row.maxOutputTokens, null);
  assert.equal(row.capability.unknownReason, 'missing');
  const resolved = resolveModelCapability({ modelId: 'claude-3-5-sonnet-200k' });
  assert.equal(resolved.source, 'unknown');
  assert.equal(resolved.contextWindowTokens, null);
  assert.equal(resolved.unknownReason, 'source-unavailable');
});

test('source priority keeps the higher source and records the conflict', () => {
  registerBuiltinCapability({ modelId: 'm', contextWindowTokens: 32768, maxOutputTokens: 4096 });
  rememberModelCapabilities({ providerId: 'p', endpoint: 'https://one/v1', models: [entry('m', { context_window: 131072, max_output_tokens: 8192 })] });
  rememberModelCapabilities({ providerId: 'p', endpoint: 'https://one/v1',
    models: [normalizeCatalogEntry({ id: 'm', context_window: 65536 }, { source: 'codex-catalog' })] });
  const resolved = resolveModelCapability({ providerId: 'p', endpoint: 'https://one/v1', modelId: 'm' });
  assert.equal(resolved.contextWindowTokens, 131072);
  assert.equal(resolved.source, 'provider-catalog');
  assert.equal(resolved.conflicts.at(-1).contextWindowTokens, 65536);
  assert.equal(SOURCE_RANK['local-override'] > SOURCE_RANK['provider-catalog'], true);
});

test('cache is isolated by account, endpoint, provider and catalog version', () => {
  const endpoint = 'https://one/v1';
  rememberModelCapabilities({ providerId: 'p', endpoint, accountIdentityDigest: 'account-a',
    models: [entry('m', { context_window: 100000 })] });
  rememberModelCapabilities({ providerId: 'p', endpoint, accountIdentityDigest: 'account-b',
    models: [entry('m', { context_window: 200000 })] });
  assert.equal(resolveModelCapability({ providerId: 'p', endpoint, accountIdentityDigest: 'account-a', modelId: 'm' }).contextWindowTokens, 100000);
  assert.equal(resolveModelCapability({ providerId: 'p', endpoint, accountIdentityDigest: 'account-b', modelId: 'm' }).contextWindowTokens, 200000);
  assert.equal(resolveModelCapability({ providerId: 'p', endpoint: 'https://two/v1', accountIdentityDigest: 'account-a', modelId: 'm' }).source, 'unknown');
  assert.equal(resolveModelCapability({ providerId: 'q', endpoint, accountIdentityDigest: 'account-a', modelId: 'm' }).source, 'unknown');

  const first = [entry('old', { context_window: 1000 })];
  rememberModelCapabilities({ providerId: 'p', endpoint, accountIdentityDigest: 'account-a', models: first, version: catalogVersion(first) });
  const second = [entry('new', { context_window: 2000 })];
  rememberModelCapabilities({ providerId: 'p', endpoint, accountIdentityDigest: 'account-a', models: second, version: catalogVersion(second) });
  assert.equal(resolveModelCapability({ providerId: 'p', endpoint, accountIdentityDigest: 'account-a', modelId: 'old' }).source, 'unknown');
  assert.equal(resolveModelCapability({ providerId: 'p', endpoint, accountIdentityDigest: 'account-a', modelId: 'new' }).contextWindowTokens, 2000);
});

test('native adapter capability lookup requires the exact account scope', () => {
  rememberModelCapabilities({ providerId: 'codex', accountIdentityDigest: 'scope-a',
    models: [entry('m', { context_window: 100000, max_output_tokens: 8000 })] });
  rememberModelCapabilities({ providerId: 'codex', accountIdentityDigest: 'scope-b',
    models: [entry('m', { context_window: 200000, max_output_tokens: 16000 })] });
  assert.equal(resolveModelCapabilityForAdapter({ providerId: 'codex', accountIdentityDigest: 'scope-a', modelId: 'm' }).contextWindowTokens, 100000);
  assert.equal(resolveModelCapabilityForAdapter({ providerId: 'codex', accountIdentityDigest: 'scope-b', modelId: 'm' }).contextWindowTokens, 200000);
  const unknown = resolveModelCapabilityForAdapter({ providerId: 'codex', accountIdentityDigest: 'scope-c', modelId: 'm' });
  assert.equal(unknown.source, 'unknown');
  assert.equal(unknown.contextWindowTokens, null);
  assert.equal(unknown.unknownReason, 'source-unavailable');
  rememberModelCapabilities({ providerId: 'codex', accountIdentityDigest: '',
    models: [entry('m', { context_window: 300000 })] });
  assert.equal(resolveModelCapabilityForAdapter({ providerId: 'codex', accountIdentityDigest: '', modelId: 'm' }).source, 'unknown');
});

test('a corrupted cache entry is discarded instead of becoming budget input', () => {
  rememberModelCapabilities({ providerId: 'p', endpoint: 'https://one/v1', accountIdentityDigest: endpointDigest('key'),
    models: [entry('m', { context_window: 131072 })] });
  const cached = [..._cache.values()].find(row => row.capability?.modelId === 'm');
  assert.ok(cached);
  cached.capability.digest = 'f'.repeat(64);
  const resolved = resolveModelCapability({ providerId: 'p', endpoint: 'https://one/v1',
    accountIdentityDigest: endpointDigest('key'), modelId: 'm' });
  assert.equal(resolved.source, 'unknown');
  assert.equal(resolved.contextWindowTokens, null);
  assert.equal([..._cache.values()].some(row => row.capability?.modelId === 'm'), false);
});

test('an explicit local override wins without mutating the cached source', () => {
  rememberModelCapabilities({ providerId: 'p', endpoint: 'https://one/v1', models: [entry('m', { context_window: 1000, max_output_tokens: 500 })] });
  const resolved = resolveModelCapability({ providerId: 'p', endpoint: 'https://one/v1', modelId: 'm',
    override: { contextWindowTokens: 9000, maxOutputTokens: 900 } });
  assert.equal(resolved.source, 'local-override');
  assert.equal(resolved.contextWindowTokens, 9000);
  assert.deepEqual(resolved.fieldSources, { contextWindowTokens: 'local-override', maxOutputTokens: 'local-override' });
  assert.equal(resolved.conflicts.at(-1).source, 'provider-catalog');
  assert.equal(resolved.conflicts.at(-1).contextWindowTokens, 1000);
  assert.equal(resolveModelCapability({ providerId: 'p', endpoint: 'https://one/v1', modelId: 'm' }).contextWindowTokens, 1000);
});

test('a partial override keeps the catalog value and records per-field sources', () => {
  rememberModelCapabilities({ providerId: 'p', endpoint: 'https://one/v1',
    models: [entry('m', { context_window: 1000, max_output_tokens: 500 })] });
  const resolved = resolveModelCapability({ providerId: 'p', endpoint: 'https://one/v1', modelId: 'm',
    override: { contextWindowTokens: 9000 } });
  assert.equal(resolved.contextWindowTokens, 9000);
  assert.equal(resolved.maxOutputTokens, 500);
  assert.equal(resolved.unknownReason, null);
  assert.deepEqual(resolved.fieldSources, { contextWindowTokens: 'local-override', maxOutputTokens: 'provider-catalog' });
  assert.equal(resolved.conflicts.at(-1).maxOutputTokens, 500);
});
