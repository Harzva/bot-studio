'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { AcpClient, getSpec } = require('../src/agents');

test('OpenCode ACP load accepts omitted/matching IDs and rejects a different returned session before publishing it', async () => {
  const client = new AcpClient({ spec: getSpec('opencode') });
  client.capabilities = { loadSession: true };
  client.acpState.applyInitialize({ protocolVersion: 1, agentCapabilities: client.capabilities });
  const responses = [{}, { sessionId: 'original' }, { sessionId: 'unrelated' }];
  client.request = async (method, params) => {
    assert.equal(method, 'session/load');
    assert.equal(params.sessionId, 'original');
    return responses.shift();
  };
  assert.equal(await client.loadSession('original'), 'original');
  assert.equal(await client.loadSession('original'), 'original');
  await assert.rejects(client.loadSession('original'), { code: 'OPENCODE_SESSION_RUNTIME_UNAVAILABLE' });
  assert.equal(client.sessionId, null);
  assert.equal(client.snapshot().session.id, 'original');
  assert.equal(responses.length, 0);
});

test('Antigravity imported ACP session rejects a changed identity before adopting server state', async () => {
  const client = new AcpClient({ spec: getSpec('agy'), strictLoadSessionIdentity: 'antigravity' });
  client.capabilities = { loadSession: true };
  client.acpState.applyInitialize({ protocolVersion: 1, agentCapabilities: client.capabilities });
  const replies = [{}, { sessionId: 'original' }, { sessionId: 'different' }];
  client.request = async (method, params) => {
    assert.equal(method, 'session/load');
    assert.equal(params.sessionId, 'original');
    return replies.shift();
  };
  assert.equal(await client.loadSession('original'), 'original');
  assert.equal(await client.loadSession('original'), 'original');
  await assert.rejects(client.loadSession('original'), { code: 'AGY_RESUME_UNAVAILABLE' });
  assert.equal(client.sessionId, null);
  assert.equal(client.snapshot().session.id, 'original');
});
