'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const agents = require('../src/agents');
const { ExecutorCatalog } = require('../src/executor-catalog');
const { ExecutorService } = require('../src/executor-service');
const { BotCreationService } = require('../src/bot-creation-service');
const { projectExecution, leaseExecution } = require('../src/executor-task-trace');
const { newTask } = require('../src/tasks');
function fixture(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(process.env.OPENBOT_CODEX_TEST_ROOT || os.tmpdir(), 'bindings-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const binary = path.join(dir, 'codex'); fs.writeFileSync(binary, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const home = path.join(dir, 'home'); fs.mkdirSync(home); const stat = fs.statSync(home);
  let descriptor = { id: 'abcdef012345', path: home, identity: `${stat.dev}:${stat.ino}`, credentialStore: 'file' };
  const specs = structuredClone(agents.CATALOG);
  const runtime = { CATALOG: specs, getSpec: id => specs.find(s => s.id === id), detectAgents: async ({ catalog }) => catalog.map(s => ({ id: s.id, installed: true, path: binary })) };
  const catalog = new ExecutorCatalog({ runtime, env: { PATH: dir, OPENBOT_CODEX_APP_SERVER_BIN: binary }, resolveCodexHome: async id => id === descriptor.id ? descriptor : null });
  let state = { bots: [{ id: 'bot-existing', harness: 'dsh', model: 'api-model', agent: null, settingsRevision: 0, permissionRevision: 0, messages: [{ text: 'keep' }] }] };
  const host = { catalog, getState: () => state, commitState: next => { state = structuredClone(next); return { ok: true }; }, authorize: () => true,
    checkpoint: async () => ({ schema: 1 }), closeSessions: async () => {}, execute: async () => ({ text: 'done' }) };
  return { dir, binary, catalog, runtime, home: () => descriptor, setHome: value => { descriptor = value; }, host, state: () => state };
}
const selection = extra => ({ executorId: 'agent:codex', transport: 'appserver', codexHomeId: 'abcdef012345', ...extra });
function bindExistingFixture(x) {
  const bot = x.state().bots[0], home = x.home();
  Object.assign(bot, { harness: '', model: 'codex', agent: { id: 'codex', name: 'Codex', transport: 'appserver', model: '', codexHomeId: home.id },
    executorBinding: { schema: 1, executorId: 'agent:codex', transport: 'appserver', model: '',
      codexHomeId: home.id, codexHomeIdentity: home.identity, revision: 0, generation: 0 } });
}

test('appserver binding requires a validated explicit Home and other engines reject the field', async t => {
  const x = fixture(t);
  const prepared = await x.catalog.preflight(selection());
  assert.equal(prepared.transport, 'appserver'); assert.deepEqual(prepared.codexHome, x.home());
  assert.equal(prepared.agent.codexHomeId, x.home().id);
  assert(!JSON.stringify(prepared.agent).includes(x.dir));
  await assert.rejects(x.catalog.preflight({ executorId: 'agent:codex', transport: 'appserver' }), { code: 'CODEX_HOME_REQUIRED' });
  await assert.rejects(x.catalog.preflight(selection({ codexHomeId: '000000000000' })), { code: 'CODEX_HOME_INVALID' });
  await assert.rejects(x.catalog.preflight(selection({ executorId: 'agent:claude' })), { code: 'CODEX_HOME_UNSUPPORTED' });
  await assert.rejects(x.catalog.preflight(selection({ transport: 'cli' })), { code: 'CODEX_CLI_RETIRED' });
  await assert.rejects(x.catalog.preflight({ executorId: 'agent:codex', transport: 'cli' }), { code: 'CODEX_CLI_RETIRED' });
  const legacy = { id: 'bot-old', agent: { id: 'codex', transport: 'appserver', model: '' } };
  await assert.rejects(x.catalog.preflight({ executorId: 'agent:codex', transport: 'appserver' }, { purpose: 'run', bot: legacy }), { code: 'EXECUTOR_BINDING_INVALID' });
});

test('creation snapshots transport and persists only Home id and identity in binding transaction', async t => {
  const x = fixture(t), creation = new BotCreationService({ ...x.host, executorCatalog: x.catalog, runtime: x.runtime });
  const result = await creation.create({ name: 'Codex A', requestId: 'new-home', ...selection() });
  const bot = result.state.bots.find(b => b.id === result.botId);
  assert.equal(bot.agent.transport, 'appserver'); assert.equal(bot.executorBinding.codexHomeId, x.home().id);
  assert.equal(bot.executorBinding.codexHomeIdentity, x.home().identity);
  assert(!JSON.stringify(bot).includes(x.dir));
  assert.equal((await creation.create({ name: 'Codex A', requestId: 'new-home', ...selection() })).reused, true);
});

test('same Codex Home model update retains binding; inode drift and switching to API are rejected', async t => {
  const x = fixture(t); let drains = 0, commits = [];
  bindExistingFixture(x);
  const service = new ExecutorService({ ...x.host, closeSessions: async () => { drains++; }, commitState: next => { commits.push(structuredClone(next)); return x.host.commitState(next); } });
  const switched = await service.switch({ botId: 'bot-existing', expectedRevision: 0, requestId: 'same-codex', ...selection({ model: 'gpt-5-codex' }) });
  assert.equal(switched.binding.codexHomeId, x.home().id); assert.equal(switched.binding.codexHomeIdentity, x.home().identity); assert.equal(drains, 1);
  assert.equal(switched.binding.generation, 0); assert.equal(switched.binding.model, 'gpt-5-codex');
  assert.equal(commits.length, 1); assert.equal(commits[0].bots[0].agent.codexHomeId, x.home().id);
  let executed = 0;
  const run = await service.run({ botId: 'bot-existing', runId: 'codex-task' }, async lease => {
    executed++; assert.equal(lease.prepared.codexHome.path, x.home().path);
    assert.equal(lease.execution.transport, 'appserver'); return { text: 'done' };
  });
  assert.equal(run.executorReceipt.execution.transport, 'appserver');
  fs.renameSync(x.home().path, x.home().path + '-old'); fs.mkdirSync(x.home().path);
  await assert.rejects(service.run({ botId: 'bot-existing', runId: 'stale-directory' }), { code: 'CODEX_HOME_CHANGED' });
  assert.equal(executed, 1);
  await assert.rejects(service.switch({ botId: 'bot-existing', expectedRevision: service.binding('bot-existing').revision, requestId: 'to-api', executorId: 'legacy', model: 'api-model' }), { code: 'EXECUTOR_FIXED_BINDING' });
  assert.equal(service.binding('bot-existing').codexHomeId, x.home().id); assert.equal(drains, 1);
  assert.equal(x.state().bots[0].messages[0].text, 'keep');
});

test('saved binding identity mismatch and Home selection mutation fail before dispatch', async t => {
  const x = fixture(t), service = new ExecutorService(x.host);
  bindExistingFixture(x);
  const bot = x.state().bots[0]; bot.executorBinding.codexHomeIdentity = '0:0';
  await assert.rejects(x.catalog.preflight(selection(), { purpose: 'run', bot }), { code: 'CODEX_HOME_CHANGED' });
  await assert.rejects(x.catalog.preflight(selection({ codexHomeId: '000000000000' }), { purpose: 'run', bot }), { code: 'EXECUTOR_BINDING_CHANGED' });
  for (const changed of [{ ...bot.executorBinding, executorId: 'agent:claude' }, { ...bot.executorBinding, transport: 'cli' }]) {
    bot.executorBinding = changed; assert.throws(() => service.binding('bot-existing'), { code: 'EXECUTOR_BINDING_INVALID' });
  }
});

test('task trace preserves actual appserver transport only for Codex and excludes host Home identity', () => {
  const binding = { executorId: 'agent:codex', transport: 'appserver', generation: 2, codexHomeId: 'abcdef012345', codexHomeIdentity: '1:2' };
  const record = leaseExecution(binding, {}, 'native-task');
  assert.equal(record.transport, 'appserver'); assert.equal(record.codexHomeId, undefined);
  assert.equal(projectExecution({ ...record, executorId: 'agent:claude' }), null);
  const task = newTask({ botId: 'bot-existing', agentId: 'codex', transport: 'appserver', title: 'native' });
  assert.equal(task.transport, 'appserver');
  assert.throws(() => newTask({ agentId: 'claude', transport: 'appserver' }), { code: 'AGENT_TRANSPORT_UNSUPPORTED' });
});
