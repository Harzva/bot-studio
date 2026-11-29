'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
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
  const modelCalls = [];
  const provider = http.createServer(async (req, res) => {
    try {
      assert.equal(req.url, '/v1/chat/completions');
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { messages } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      modelCalls.push(messages);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: 'fixture-model', choices: [
        { index: 0, message: { role: 'assistant', content: '本地验收回执' }, finish_reason: 'stop' }
      ] }));
    } catch (error) { res.writeHead(500).end(String(error)); }
  });
  await new Promise((resolve, reject) => provider.once('error', reject).listen(0, '127.0.0.1', resolve));
  config.upsertProfile({ id: 'fixture', name: '验收连接', baseUrl: 'http://127.0.0.1:' + provider.address().port + '/v1',
    model: 'fixture-model', apiKey: 'fixture-only' });
  const state = { version: 6, primaryBotId: 'coord', activeId: 'coord', view: 'chat',
    bots, spaces: [], instances: [], legacyTasks: [], shared: { files: [], skills: [] } };
  new Store(profile).save(state);
  const registry = new DelegationRegistry();
  const requestSecrets = new Map();
  const executionErrors = new Map();
  let beforeProvider = async () => {};
  let lastExecution = Promise.resolve();
  const bridge = new CliBridge({
    home: profile, config, getState: () => state, availabilityForBot: () => '',
    delegationRegistry: registry, maxConcurrent: 16, appVersion: () => 'fixture',
    observeExecution: async (options, execute) => {
      // The real durable worker sets this context before invoking a model.
      // Capture a lease from it just as an attached MCP host would.
      const execution = getActiveDelegationContext();
      assert.equal(execution.parentRunId, options.id);
      requestSecrets.set(options.id, registry.issueToken(execution));
      await beforeProvider(options, requestSecrets.get(options.id));
      // Record nested dispatches immediately, then run one real DSH process at a time.
      // The scenario checks task identities and model inputs independent of scheduling.
      const executionResult = lastExecution.then(execute);
      lastExecution = executionResult.catch(error => {
        executionErrors.set(options.id, { code: error.code, message: error.message });
      });
      return executionResult;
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
    const closing = new Promise(resolve => provider.close(resolve));
    provider.closeAllConnections();
    await closing;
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
    async function terminal(task) {
      const deadline = Date.now() + 180_000;
      while (Date.now() < deadline && ['queued', 'running'].includes(bridge.task(task.id).status)) {
        await delay(100);
      }
      assert.equal(bridge.task(task.id).status, 'completed', JSON.stringify({
        task: bridge.task(task.id), executionError: executionErrors.get(task.id), providerCalls: modelCalls.length
      }));
      return task;
    }
    async function submit(bot, title, owner, requestId = randomUUID(), waitForCompletion = true) {
      const res = await fetch('http://127.0.0.1:' + snapshot.port + '/v1/tasks', { method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + ownerKey, 'X-OpenBot-Delegation-Token': owner.token },
        body: JSON.stringify({ bot, text: title, requestId }) });
      const reply = await res.json();
      assert.equal(reply.ok, true, JSON.stringify(reply));
      return waitForCompletion ? terminal(reply.task) : reply.task;
    }
    async function direct(thread) {
      const token = lease(thread);
      const one = await submit('review', '审阅初稿', token);
      const two = await submit('review', '审阅终稿', token);
      const three = await submit('report', '整理报告', token);
      return [one, two, three];
    }
    let four, five;
    beforeProvider = async (options, caller) => {
      if (options.messages.at(-1).text !== '审阅终稿' || getActiveDelegationContext().parentThreadId !== first.id) return;
      four = await submit('scan', '检查页码', caller, randomUUID(), false);
      five = await submit('audit', '复核条目', caller, randomUUID(), false);
    };
    const a = await direct(first), b = await direct(second);
    await Promise.all([terminal(four), terminal(five)]);
    const nestedOwner = requestSecrets.get(a[1].id);
    const retry = await submit('audit', '复核条目', nestedOwner, five.requestId);
    assert.equal(retry.id, five.id);
    return { first, second, a, b, four, five, bridge, service, close, profile, modelCalls,
      legacy: () => submit('scan', '历史审阅记录', registry.issueToken({ parentThreadId: first.id,
        chain: nestedOwner.context.chain })), scope };
  } catch (error) {
    await close();
    throw error;
  }
}

module.exports = { createCliTreeFixture };
