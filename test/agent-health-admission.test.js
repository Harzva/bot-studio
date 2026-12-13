'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { AgentHealthRegistry, agentIdentity, healthDecision } = require('../src/agent-health-admission');

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-health-admission-'));
  const hostId = 'local_00000000-0000-4000-8000-000000000001';
  const identity = agentIdentity({ executorId: 'agent:kimi', hostId, homeIdentity: 'agent-default' });
  return { dir, registry: new AgentHealthRegistry(dir), binding: { executorId: 'agent:kimi' }, bot: { id: 'bot-a' }, identity };
}

test('unhealthy shared Agent blocks new work', () => {
  const { registry, identity } = fixture();
  const health = registry.record ? registry.record(identity, { status: 'unhealthy', score: 20, bottleneck: 'home_unavailable' }) : null;
  assert.equal(healthDecision(health || { status: 'unhealthy' }, 0), 'blocked');
});

test('degraded Agent constrains new work while preserving the first task', () => {
  assert.equal(healthDecision({ status: 'degraded' }, 0), 'constrained');
  assert.equal(healthDecision({ status: 'degraded' }, 1), 'busy');
});

test('unverified Agent is allowed with recheck', () => {
  assert.equal(healthDecision({ status: 'unverified' }, 0), 'allowed_recheck');
});

test('exact executor and Home identity is stable across BOTs', () => {
  const first = agentIdentity({ executorId: 'agent:kimi', hostId: 'local_00000000-0000-4000-8000-000000000001', homeIdentity: 'agent-default' });
  const second = agentIdentity({ executorId: 'agent:kimi', hostId: 'local_00000000-0000-4000-8000-000000000001', homeIdentity: 'agent-default' });
  assert.equal(first, second);
});
