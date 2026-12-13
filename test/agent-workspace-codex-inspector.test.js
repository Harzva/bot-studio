'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { normalizeModels, inspectCodex } = require('../src/agent-workspace/codex-inspector.cjs');
const { resolveModelCapabilityForAdapter, clearModelCapabilities } = require('../src/model-capabilities');

test('codex model/list keeps context and output metadata without changing id/name behavior', () => {
  const models = normalizeModels({ data: [
    { model: 'gpt-5-codex', displayName: 'GPT-5 Codex', contextWindow: 272000, maxOutputTokens: 128000,
      supportedReasoningEfforts: [{ reasoningEffort: 'high' }, { reasoningEffort: 'high' }], defaultReasoningEffort: 'high' },
    { id: 'fallback-id', displayName: 'Fallback', supportedReasoningEfforts: [{ reasoningEffort: 'medium' }] },
    { model: 'hidden', hidden: true, supportedReasoningEfforts: [] },
    { model: 'missing-window', supportedReasoningEfforts: [] },
  ] });
  assert.equal(models.length, 3);
  assert.equal(models[0].id, 'gpt-5-codex');
  assert.equal(models[0].name, 'GPT-5 Codex');
  assert.equal(models[0].contextWindowTokens, 272000);
  assert.equal(models[0].maxOutputTokens, 128000);
  assert.equal(models[0].capabilitySource, 'codex-catalog');
  assert.equal(models[0].source, 'codex:model/list');
  assert.deepEqual(models[0].reasoningEfforts, ['high']);
  assert.equal(models[0].defaultReasoningEffort, 'high');
  assert.equal(models[1].id, 'fallback-id');
  assert.equal(models[2].contextWindowTokens, null);
  assert.equal(models[2].capabilityUnknownReason, 'missing');
});

test('codex model/list rejects malformed rows rather than inventing defaults', () => {
  for (const response of [null, {}, { data: [{ model: 'm', supportedReasoningEfforts: 'high' }] },
    { data: [{ model: 'm', supportedReasoningEfforts: [{ reasoningEffort: '' }] }] }]) {
    assert.throws(() => normalizeModels(response), /invalid-model-data/);
  }
});

test('codex inspection records catalog capability for native run resolution', async () => {
  clearModelCapabilities();
  const spawn = () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.kill = () => { queueMicrotask(() => child.emit('close', 0)); return true; };
    child.stdin = new Writable({ write(chunk, encoding, callback) {
      const request = JSON.parse(chunk.toString());
      queueMicrotask(() => {
        const reply = result => child.stdout.write(JSON.stringify({ id: request.id, result }) + '\n');
        if (request.method === 'initialize') reply({});
        else if (request.method === 'model/list') reply({ data: [
          { model: 'gpt-5-codex', displayName: 'GPT-5 Codex', contextWindow: 272000, maxOutputTokens: 128000,
            supportedReasoningEfforts: [{ reasoningEffort: 'high' }] },
        ], nextCursor: null });
        else reply({});
      });
      callback();
    } });
    return child;
  };
  const inspected = await inspectCodex({ spawn, scopeKey: 'context_fixture' });
  assert.equal(inspected.modelStatus, 'live');
  const known = resolveModelCapabilityForAdapter({ providerId: 'codex', accountIdentityDigest: 'context_fixture', modelId: 'gpt-5-codex' });
  assert.equal(known.contextWindowTokens, 272000);
  assert.equal(known.maxOutputTokens, 128000);
  assert.equal(known.source, 'codex-catalog');
  const missing = resolveModelCapabilityForAdapter({ providerId: 'codex', accountIdentityDigest: 'context_fixture', modelId: 'not-in-catalog' });
  const otherScope = resolveModelCapabilityForAdapter({ providerId: 'codex', accountIdentityDigest: 'another_context', modelId: 'gpt-5-codex' });
  assert.equal(missing.contextWindowTokens, null);
  assert.equal(missing.source, 'unknown');
  assert.equal(otherScope.contextWindowTokens, null);
  assert.equal(otherScope.source, 'unknown');
  clearModelCapabilities();
});
