'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { CliBridge } = require('../src/cli-bridge');
const { Config } = require('../src/config');
const { DelegationRegistry, getActiveDelegationContext } = require('../src/delegation-guard');
const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');
const { Store } = require('../src/store');

const scope = { spaceId: 'personal', scopeRevision: 1 };

async function createCliTreeFixture(profile) {
  const config = new Config(profile);
  const bots = [
    ['coord', '协调员'], ['review', '审阅员'], ['report', '报告员'],
    ['scan', '检查员'], ['audit', '核对员']
  ].map(([id, name]) => ({
    id, name, providerId: 'fixture', model: 'fixture-model', toolsEnabled: false, harness: 'dsh',
    executionLocation: 'local', executorBinding: { schema: 1, executorId: 'dsh', transport: null, model: 'fixture-model' },
    messages: [], files: [], skills: [], avatar: 'pal-sprout', color: '#51745c'
  }));
  config.upsertProfile({ id: 'fixture', name: '验收连接', baseUrl: 'http://127.0.0.1:9/v1', model: 'fixture-model', apiKey: 'fixture-only' });
  const state = { version: 6, primaryBotId: 'coord', activeId: 'coord', view: 'chat',
    bots, spaces: [], instances: [], legacyTasks: [], shared: { files: [], skills: [] } };
  new Store(profile).save(state);
  const registry = new DelegationRegistry();
  const requestSecrets = new Map();
  const bridge = new CliBridge({
    home: profile, config, getState: () => state, availabilityForBot: () => '',
    delegationRegistry: registry, maxConcurrent: 16, appVersion: () => 'fixture',
    observeExecution: async (options) => {
      // The real durable worker sets this context before invoking a model.
      // Capture a lease from it just as an attached MCP host would.
      const execution = getActiveDelegationContext();
      assert.equal(execution.parentRunId, options.id);
      requestSecrets.set(options.id, registry.issueToken(execution));
      return { text: '本地验收回执', stop: 'done' };
    }
  });
  const service = new UnifiedWorkspaceService({
    dir: path.join(profile, 'unified-workspace'), getSnapshot: () => state,
    getBot: ({ botId }) => bots.find(bot => bot.id === botId), getLegacyMessages: () => [],
    describeExecution: () => ({ adapterId: 'fixture', providerId: 'fixture', transport: 'cli' }),
    execute: () => { throw new Error('Workspace execution is outside this fixture'); },
    fileOptions: { watch: false, rescanIntervalMs: 60000 },
    codexSubagents: { list: id => bridge.subagentChildren(id), task: (thread, id) => bridge.subagentChild(thread, id),
      lineage: ids => bridge.subagentLineage(ids) }
  });
  async function close() {
    registry.revokeAll();
    await service.close();
    await bridge.close();
  }
  try {
    const snapshot = await bridge.start();
    service.state(scope);
    const makeThread = title => service.command({ ...scope, action: 'createThread', operationId: randomUUID(),
      title, botRef: service.botReference(scope.spaceId, 'coord') }).entity;
    const first = makeThread('三级委派验收');
    const second = makeThread('平级委派验收');
    const ownerKey = fs.readFileSync(path.join(profile, 'cli-bridge', 'token'), 'utf8').trim();
    function lease(thread) {
      return registry.issueToken({ parentThreadId: thread.id, chain: [{ kind: 'session', id: thread.id }], originBotId: 'coord' });
    }
    async function submit(bot, title, owner, requestId = randomUUID()) {
      const res = await fetch('http://127.0.0.1:' + snapshot.port + '/v1/tasks', { method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + ownerKey, 'X-OpenBot-Delegation-Token': owner.token },
        body: JSON.stringify({ bot, text: title, requestId }) });
      const reply = await res.json();
      assert.equal(reply.ok, true, JSON.stringify(reply));
      for (let i = 0; i < 100 && bridge.task(reply.task.id).status !== 'completed'; i++) await delay(10);
      assert.equal(bridge.task(reply.task.id).status, 'completed');
      return reply.task;
    }
    async function direct(thread) {
      const token = lease(thread);
      const one = await submit('review', '审阅初稿', token);
      const two = await submit('review', '审阅终稿', token);
      const three = await submit('report', '整理报告', token);
      return [one, two, three];
    }
    const a = await direct(first), b = await direct(second);
    const nestedOwner = requestSecrets.get(a[1].id);
    const four = await submit('scan', '检查页码', nestedOwner);
    const five = await submit('audit', '复核条目', nestedOwner);
    const retry = await submit('audit', '复核条目', nestedOwner, five.requestId);
    assert.equal(retry.id, five.id);
    return { first, second, a, b, four, five, bridge, service, close, profile,
      legacy: () => submit('scan', '历史审阅记录', registry.issueToken({ parentThreadId: first.id,
        chain: nestedOwner.context.chain })), scope };
  } catch (error) {
    await close();
    throw error;
  }
}

module.exports = { createCliTreeFixture };
