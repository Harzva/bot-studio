'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const agents = require('../src/agents');
const { BotCreationService } = require('../src/bot-creation-service');
const { AgentRuntime } = require('../src/agent-runtime');
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-creation-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bins = {};
  for (const id of ['kimi', 'cline', 'copilot', 'codebuddy']) {
    bins[id] = path.join(root, id);
    fs.writeFileSync(bins[id], '#!' + process.execPath + '\nprocess.argv[2]="acp";require(' + JSON.stringify(path.join(__dirname, 'fake-agent.js')) + ');', { mode: 0o700 });
  }
  let state = { primaryBotId: 'old', activeId: 'old', bots: [{ id: 'old', name: 'Existing', messages: [{ text: 'KEEP' }], memory: { profile: 'PRIVATE' } }] };
  let save = true, installed = true, scanning;
  const runtime = { CATALOG: agents.CATALOG, getSpec: agents.getSpec, detectAgents: async ({ catalog }) => {
    if (scanning) await scanning();
    return catalog.map(spec => ({ id: spec.id, name: spec.name, desc: spec.desc, installed: installed && !!bins[spec.id],
      path: bins[spec.id] || '', transports: { cli: !!spec.cli, acp: !!spec.acp } }));
  } };
  const options = { runtime, getState: () => state, commitState: next => { if (!save) return { ok: false }; state = structuredClone(next); return { ok: true }; } };
  const service = new BotCreationService(options);
  return { root, bins, service, options, state: () => state, set: x => state = x, save: x => save = x,
    installed: x => installed = x, scan: x => scanning = x };
}
test('one flat creation catalog defaults to DSH and distinguishes declared from installed/authenticated', async t => {
  const x = fixture(t), result = await x.service.catalog();
  assert.equal(result.defaultExecutorId, 'dsh');
  assert.deepEqual(result.executors.slice(0, 3).map(x => x.id), ['dsh', 'pi', 'legacy']);
  assert.equal(result.executors.length, agents.CATALOG.length + 3);
  assert.equal(result.executors.find(x => x.id === 'agent:kimi').authentication, 'unknown');
  assert.equal(result.executors.find(x => x.id === 'agent:codex').available, false);
  assert.equal(x.state().bots.length, 1);
});
test('host authorization is rechecked after asynchronous executor preflight before persisting the BOT', async t => {
  const f = fixture(t);
  let allowed = true;
  f.service.executors = { preflight: async () => {
    allowed = false;
    return { id: 'dsh', harness: 'dsh', model: 'auto', agent: null };
  } };
  await assert.rejects(f.service.create({ name: 'Project BOT', executorId: 'auto' }, () => {
    if (!allowed) throw Object.assign(new Error('revoked'), { code: 'DISCOVERY_ABORTED' });
  }), { code: 'DISCOVERY_ABORTED' });
  assert.deepEqual(f.state().bots.map(bot => bot.id), ['old']);
});
test('all API frameworks initialize independently without changing the old primary or private state', async t => {
  const x = fixture(t), original = structuredClone(x.state().bots[0]);
  for (const executorId of ['dsh', 'pi', 'legacy']) {
    const r = await x.service.create({ executorId, name: executorId, model: 'fixture/model' });
    const b = r.state.bots.find(x => x.id === r.botId);
    assert.equal(b.harness, executorId); assert.equal(b.agent, null); assert.equal(b.toolsEnabled, false);
    assert.equal(r.state.primaryBotId, 'old'); assert.deepEqual(r.state.bots.find(x => x.id === 'old'), original);
  }
});
test('native initialization uses exact preset protocol, distinct Bot identities and explicit model preference', async t => {
  const x = fixture(t);
  assert.deepEqual(agents.getSpec('kimi').acp.args, ['acp']);
  assert.deepEqual(agents.getSpec('cline').acp.args, ['--acp']);
  assert.deepEqual(agents.getSpec('copilot').acp.args, ['--acp', '--stdio']);
  assert.equal(agents.getSpec('kimi').defaultTransport, undefined, 'creation preference must not replace old CLI defaults');
  assert.equal(agents.getSpec('copilot').defaultTransport, undefined);
  for (const id of Object.keys(x.bins)) {
    const r = await x.service.create({ executorId: 'agent:' + id, name: id });
    const b = r.state.bots.find(x => x.id === r.botId);
    assert.equal(b.agent.id, id); assert.equal(b.agent.transport, 'acp'); assert.equal(b.agent.model, '');
    assert.equal(b.toolsEnabled, false); assert.equal(b.workspaceBinding, undefined);
  }
  const r = await x.service.create({ executorId: 'agent:kimi', name: 'second Kimi' });
  assert.equal(new Set(r.state.bots.map(x => x.id)).size, 6);
  const selected = await x.service.create({ executorId: 'agent:kimi', name: 'Selected', model: 'provider/model' });
  const bot = selected.state.bots.find(row => row.id === selected.botId);
  assert.equal(bot.agent.model, 'provider/model', 'preference is stored; live protocol must confirm it before any prompt');
  assert.equal(bot.executorBinding.model, 'provider/model');
});
test('fresh detection prevents creating a missing provider and preserves state on rejected or failed writes', async t => {
  const x = fixture(t), initial = structuredClone(x.state()); x.installed(false);
  await assert.rejects(x.service.create({ executorId: 'agent:kimi', name: 'K' }), { code: 'BOT_EXECUTOR_UNAVAILABLE' });
  await assert.rejects(x.service.create({ executorId: 'agent:workbuddy', name: 'W' }), { code: 'BOT_EXECUTOR_UNAVAILABLE' });
  x.save(false);
  await assert.rejects(x.service.create({ executorId: 'dsh', name: 'D', model: 'model' }), { code: 'BOT_CREATION_SAVE_FAILED' });
  assert.deepEqual(x.state(), initial);
});
test('repeated, concurrent and restarted identical creation requests return the saved Bot once', async t => {
  const x = fixture(t), req = { executorId: 'agent:kimi', name: 'K', requestId: 'owned-create' };
  const [a, b] = await Promise.all([x.service.create(req), x.service.create(req)]);
  assert.equal(a.botId, b.botId); assert.equal(b.reused, true); assert.equal(x.state().bots.length, 2);
  assert.equal((await new BotCreationService(x.options).create(req)).botId, a.botId);
  await assert.rejects(x.service.create({ ...req, name: 'changed' }), { code: 'BOT_CREATION_REQUEST_CONFLICT' });
});
test('creation commits only verified marketplace refs to the new Bot personal scope', async t => {
  const x = fixture(t);
  const pack = { id: 'sample', title: 'Host title', version: '1', digest: 'f'.repeat(64) };
  const service = new BotCreationService({ ...x.options, verifyKnowledgePack: ref =>
    ref?.id === pack.id && ref?.version === pack.version && ref?.digest === pack.digest ? { ...pack } : null });
  const input = { executorId: 'dsh', name: 'Knowledge Bot', model: 'fixture/model', requestId: 'creation-with-pack' };
  await assert.rejects(service.create({ ...input, knowledgePacks: [{ ...pack, digest: '0'.repeat(64) }] }),
    { code: 'KNOWLEDGE_PACK_INVALID' });
  await assert.rejects(service.create({ ...input, knowledgePacks: [pack, pack] }), { code: 'KNOWLEDGE_PACK_INVALID' });
  assert.equal(x.state().bots.length, 1);
  const created = await service.create({ ...input, knowledgePacks: [{ ...pack, title: 'Renderer title', body: 'Do not save' }] });
  assert.deepEqual(x.state().bots.find(bot => bot.id === created.botId).knowledgePacksBySpace, { personal: [pack] });
  assert.equal(x.state().bots.find(bot => bot.id === 'old').knowledgePacksBySpace, undefined);
  assert.equal((await service.create({ ...input, knowledgePacks: [pack] })).reused, true);
  await assert.rejects(service.create({ ...input, knowledgePacks: [] }), { code: 'BOT_CREATION_REQUEST_CONFLICT' });
});
test('a registered JSON adapter joins the same creation catalog without a provider-specific creation branch', async t => {
  const x = fixture(t), id = 'owned-creation-custom';
  agents.registerAdapter({ schema: 'openbot.agent-adapter', version: 1, id, name: 'Owned creation ACP', command: id,
    transports: { acp: { args: ['acp'], protocolVersion: 1 } },
    capabilities: { models: 'native-default', sessions: 'acp-load', mcp: 'none' } });
  x.bins[id] = path.join(x.root, id); fs.copyFileSync(x.bins.kimi, x.bins[id]);
  const option = (await x.service.catalog()).executors.find(row => row.id === 'agent:' + id);
  assert.equal(option.available, true); assert.equal(option.authentication, 'unknown');
  const r = await x.service.create({ executorId: option.id, name: 'Custom Bot' });
  assert.equal(r.state.bots.find(bot => bot.id === r.botId).agent.id, id);
  assert.equal(r.state.bots.find(bot => bot.id === r.botId).agent.transport, 'acp');
  assert.equal(r.state.primaryBotId, 'old');
});
test('discovery cannot overwrite owner changes or inject privileged configuration', async t => {
  const x = fixture(t); x.scan(() => { x.set({ ...x.state(), marker: 'fresh' }); });
  const r = await x.service.create({ executorId: 'agent:kimi', name: 'K' }); assert.equal(r.state.marker, 'fresh');
  for (const key of ['botId', 'bin', 'path', 'env', 'toolsEnabled', 'primaryBotId', 'transport']) {
    await assert.rejects(x.service.create({ executorId: 'dsh', name: 'D', model: 'm', [key]: 'forged' }), { code: 'BOT_CREATION_INVALID' });
  }
  const getter = { executorId: 'dsh', name: 'D' }; Object.defineProperty(getter, 'model', { get() { throw Error('must not execute getter'); } });
  await assert.rejects(x.service.create(getter), { code: 'BOT_CREATION_INVALID' });
});
test('initialized Kimi ACP Bot reaches the real persistent runtime with its own session key', async t => {
  const x = fixture(t), r = await x.service.create({ executorId: 'agent:kimi', name: 'K' });
  const runtime = new AgentRuntime({ dir: path.join(x.root, 'sessions') }); t.after(() => runtime.closeAll());
  const opts = { spec: agents.getSpec('kimi'), bin: x.bins.kimi, transport: 'acp', cwd: x.root,
    prompt: 'owned creation acceptance', sessionKey: 'desktop:' + r.botId, timeoutMs: 5000,
    signal: new AbortController().signal, env: { ...process.env, FAKE_AGENT_FAST: '1', FAKE_AGENT_ECHO: '1' } };
  const first = await runtime.run(opts), next = await runtime.run(opts);
  assert.equal(next.sessionId, first.sessionId); assert.equal(next.resumed, true); assert.match(next.text, /owned creation acceptance/);
});

test('Agent artwork defaults follow the trusted executor and explicit avatars remain unchanged', async t => {
  const x = fixture(t), original = structuredClone(x.state().bots[0]);
  for (const [executorId, expected] of [['agent:kimi','agent-kimi'], ['agent:copilot','agent-copilot'], ['agent:codebuddy','agent-codebuddy'], ['agent:cline',null], ['dsh','agent-deepseek'], ['pi','agent-pi'], ['legacy',null]]) {
    const result = await x.service.create({ name:executorId, executorId, ...(!executorId.startsWith('agent:') ? {model:'fixture/model'} : {}) });
    const avatar = result.state.bots.find(bot => bot.id === result.botId).avatar;
    if(expected) assert.equal(avatar, expected);
    else assert.match(avatar,/^pal-/);
    assert(!result.state.bots.some(bot => bot.id!==result.botId && bot.avatar===avatar));
    assert.deepEqual(result.state.bots.find(bot => bot.id === original.id), original);
  }
  const result = await x.service.create({name:'Custom Kimi',executorId:'agent:kimi',avatar:'pal-sprout'});
  assert.equal(result.state.bots.find(bot => bot.id === result.botId).avatar,'pal-sprout');
});

test('AG-UI creation binds metadata without API credentials, model or host tools', async () => {
  const { ExecutorCatalog } = require('../src/executor-catalog');
  const connection = { id: '0123456789abcdef', revision: 4, enabled: true, name: 'External' };
  const catalog = new ExecutorCatalog({ listAguiConnections: () => [connection], resolveAguiConnection: () => connection });
  let state = { bots: [] };
  const service = new BotCreationService({ executorCatalog: catalog, getState: () => state, commitState: next => { state = next; return { ok: true }; } });
  const id = 'agui:' + connection.id;
  await service.create({ name: 'External Bot', executorId: id, transport: 'agui' });
  const bot = state.bots[0];
  assert.equal(bot.harness, id); assert.equal(bot.agent, null); assert.equal(bot.model, ''); assert.equal(bot.providerId, '');
  assert.equal(bot.toolsEnabled, false); assert.equal(bot.containerEnabled, false);
  assert.equal(bot.executorBinding.connectionId, connection.id); assert.equal(bot.executorBinding.connectionRevision, 4);
  await assert.rejects(service.create({ name: 'Bad', executorId: id, model: 'model' }), { code: 'BOT_CREATION_INVALID' });
});

test('Codex creation defaults to appserver transport with default home mode without requiring codexHomeId', async t => {
  const x = fixture(t);
  const codexBin = path.join(x.root, 'codex');
  fs.writeFileSync(codexBin, '#!/bin/sh\necho ok\n', { mode: 0o700 });
  const prevCodexBin = process.env.OPENBOT_CODEX_BIN;
  process.env.OPENBOT_CODEX_BIN = codexBin;
  t.after(() => {
    if (prevCodexBin === undefined) delete process.env.OPENBOT_CODEX_BIN;
    else process.env.OPENBOT_CODEX_BIN = prevCodexBin;
  });
  x.bins.codex = codexBin;
  const catalog = await x.service.catalog();
  const codexEntry = catalog.executors.find(row => row.id === 'agent:codex');
  assert.equal(codexEntry.transport, 'appserver');
  const created = await x.service.create({ executorId: 'agent:codex', name: 'Codex AppServer Bot' });
  const bot = created.state.bots.find(row => row.id === created.botId);
  assert.equal(bot.agent.id, 'codex');
  assert.equal(bot.agent.transport, 'appserver');
  assert.equal(bot.executorBinding.transport, 'appserver');
  assert.equal(bot.executorBinding.codexHomeMode, 'default');
  assert.equal(bot.executorBinding.codexHomeId, undefined);
});

test('Codex creation with bound codexHomeId binds App Server directly to that Home', async t => {
  const { ExecutorCatalog } = require('../src/executor-catalog');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-codex-bound-create-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const codexBin = path.join(root, 'codex');
  fs.writeFileSync(codexBin, '#!/bin/sh\necho ok\n', { mode: 0o700 });
  const homeDir = path.join(root, 'bound-home');
  fs.mkdirSync(homeDir, { recursive: true });
  const stat = fs.statSync(homeDir);
  const homeId = 'a821c2d78413';
  const identity = `${stat.dev}:${stat.ino}`;

  const runtime = {
    CATALOG: agents.CATALOG,
    getSpec: agents.getSpec,
    detectAgents: async ({ catalog }) => catalog.map(spec => ({
      id: spec.id, name: spec.name, desc: spec.desc,
      installed: spec.id === 'codex', path: spec.id === 'codex' ? codexBin : '',
      transports: { cli: !!spec.cli, acp: !!spec.acp }
    }))
  };
  let state = { primaryBotId: 'old', activeId: 'old', bots: [{ id: 'old', name: 'Existing', messages: [] }] };
  const catalog = new ExecutorCatalog({
    runtime,
    env: { ...process.env, OPENBOT_CODEX_APP_SERVER_BIN: codexBin, OPENBOT_CODEX_BIN: codexBin },
    resolveCodexHome: async id => id === homeId ? { id: homeId, path: homeDir, identity, credentialStore: 'file' } : null
  });
  const service = new BotCreationService({
    executorCatalog: catalog,
    getState: () => state,
    commitState: next => { state = structuredClone(next); return { ok: true }; }
  });

  const created = await service.create({
    executorId: 'agent:codex',
    name: 'Bound Codex Bot',
    transport: 'appserver',
    codexHomeId: homeId
  });
  const bot = created.state.bots.find(row => row.id === created.botId);
  assert.equal(bot.agent.id, 'codex');
  assert.equal(bot.agent.transport, 'appserver');
  assert.equal(bot.agent.codexHomeId, homeId);
  assert.equal(bot.executorBinding.executorId, 'agent:codex');
  assert.equal(bot.executorBinding.transport, 'appserver');
  assert.equal(bot.executorBinding.codexHomeId, homeId);
  assert.equal(bot.executorBinding.codexHomeIdentity, identity);
  assert.equal(bot.executorBinding.codexHomeMode, undefined);
});
