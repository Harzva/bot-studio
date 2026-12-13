'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const agents = require('../src/agents');
const { ExecutorCatalog, executorBindingFromBot } = require('../src/executor-catalog');

function fixture(t, extra = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-executor-catalog-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const specs = [...structuredClone(agents.CATALOG), ...structuredClone(extra)];
  const binary = path.join(dir, 'owned-executable');
  fs.writeFileSync(binary, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  let scan;
  const runtime = { CATALOG: specs, getSpec: id => specs.find(row => row.id === id),
    detectAgents: async opts => {
      if (scan) return scan(opts);
      return opts.catalog.map(spec => ({ id: spec.id, installed: true, path: binary }));
    } };
  const catalog = new ExecutorCatalog({ runtime, env: { PATH: dir, API_KEY: 'PRIVATE' } });
  return { catalog, runtime, dir, binary, specs, scan: fn => { scan = fn; } };
}

test('the unified directory preserves every admitted ID and separate Pi identities without claiming account verification', async t => {
  const x = fixture(t), listing = await x.catalog.list();
  assert.equal(listing.defaultExecutorId, 'dsh');
  assert.equal(listing.executors.length, listing.executors.filter(row => row.kind === 'api').length + x.runtime.CATALOG.length);
  assert.deepEqual(listing.executors.slice(0, 3).map(row => row.id), ['dsh', 'pi', 'legacy']);
  assert.equal(listing.executors.find(row => row.id === 'pi').kind, 'api');
  assert.equal(listing.executors.find(row => row.id === 'pi').name, 'Pi Agent Core');
  assert.equal(listing.executors.find(row => row.id === 'agent:pi').kind, 'native');
  assert.equal(listing.executors.find(row => row.id === 'agent:pi').name, 'Pi CLI');
  const native = listing.executors.filter(row => row.kind === 'native');
  assert.ok(native.every(row => row.available && row.authentication === 'unknown'));
  assert.ok(native.every(row => row.detection.protocol === 'unprobed' && row.detection.liveTask === 'unverified'));
  assert.ok(!JSON.stringify(listing).includes(x.dir));
  assert.ok(!JSON.stringify(listing).includes('PRIVATE'));
  assert.throws(() => listing.executors.push({}), TypeError);
  assert.equal(x.catalog.describe('agent:workbuddy').transport, 'acp');
  assert.notEqual(x.catalog.describe('agent:workbuddy').name, x.catalog.describe('agent:codebuddy').name);
});

test('the fixed dialog resolves only its own executable and skips version subprocesses', async t => {
  const x = fixture(t), seen = [];
  x.scan(options => {
    seen.push({ ids: options.catalog.map(row => row.id), probeVersion: options.probeVersion });
    return options.catalog.map(row => ({ id: row.id, installed: true, path: x.binary }));
  });
  assert.equal((await x.catalog.describeBound({ executorId: 'dsh' })).available, true);
  assert.deepEqual(seen, []);
  assert.equal((await x.catalog.describeBound({ executorId: 'agent:kimi', transport: 'cli' })).available, true);
  assert.deepEqual(seen.shift(), { ids: ['kimi'], probeVersion: false });
  await x.catalog.preflight({ executorId: 'agent:kimi', transport: 'cli' }, { purpose: 'switch' });
  assert.deepEqual(seen.shift(), { ids: ['kimi'], probeVersion: false });
  await x.catalog.preflight({ executorId: 'agent:kimi', transport: 'cli' }, { purpose: 'run' });
  assert.deepEqual(seen.shift(), { ids: ['kimi'], probeVersion: undefined });
});

test('new bindings prefer each declared ACP entry point; existing runtime defaults are untouched', async t => {
  const x = fixture(t);
  for (const id of ['kimi', 'qwen', 'copilot', 'opencode', 'codebuddy', 'cline']) {
    assert.equal(x.catalog.describe('agent:' + id).transport, 'acp');
    const result = await x.catalog.preflight({ executorId: 'agent:' + id }, { purpose: 'switch' });
    assert.equal(result.transport, 'acp');
    assert.equal(result.agent.transport, 'acp');
    assert.equal(result.agent.model, '');
    assert.equal(result.model, id);
    assert.equal(result.harness, '');
  }
  assert.equal(agents.getSpec('kimi').defaultTransport, undefined);
  assert.equal(agents.getSpec('opencode').defaultTransport, undefined);
  assert.equal(agents.getSpec('copilot').defaultTransport, undefined);
  assert.equal((await x.catalog.preflight({ executorId: 'agent:codex' })).transport, 'appserver');
  // Codex is App Server only: new/switched bindings never fall back to `codex exec` CLI.
  assert.deepEqual({ ...x.catalog.describe('agent:codex').transports }, { cli: false, acp: false, appserver: true });
  await assert.rejects(x.catalog.preflight({ executorId: 'agent:codex', transport: 'cli' }, { purpose: 'create' }), { code: 'CODEX_CLI_RETIRED' });
  await assert.rejects(x.catalog.preflight({ executorId: 'agent:codex', transport: 'cli' }, { purpose: 'switch' }), { code: 'CODEX_CLI_RETIRED' });
});

test('explicit supported protocols are honored and unsupported protocols never fall back', async t => {
  const x = fixture(t);
  assert.equal((await x.catalog.preflight({ executorId: 'agent:kimi', transport: 'cli' })).transport, 'cli');
  for (const request of [{ executorId: 'agent:codex', transport: 'acp' },
    { executorId: 'agent:cline', transport: 'cli' }, { executorId: 'agent:kimi', transport: 'appserver' },
    { executorId: 'dsh', model: 'm', transport: 'cli' }]) {
    await assert.rejects(x.catalog.preflight(request), { code: 'AGENT_TRANSPORT_UNSUPPORTED' });
  }
  x.scan(() => { throw Object.assign(new Error('owned discovery failure'), { code: 'OWNED_DISCOVERY_FAILURE' }); });
  await assert.rejects(x.catalog.preflight({ executorId: 'agent:opencode' }), { code: 'OWNED_DISCOVERY_FAILURE' });
});

test('API engines validate models and reuse an optional trusted connection check', async t => {
  const x = fixture(t), seen = [];
  const catalog = new ExecutorCatalog({ runtime: x.runtime, checkApi: (request, context) => { seen.push({ request, context }); return { ok: true, secret: 'must-not-return' }; } });
  for (const executorId of ['dsh', 'pi', 'legacy']) {
    const result = await catalog.preflight({ executorId, model: ' fixture/model ' });
    assert.equal(result.harness, executorId); assert.equal(result.model, 'fixture/model');
    assert.equal(result.agent, null); assert.equal(result.transport, null);
    assert.equal(result.capabilities.tools, 'openbot-policy');
    assert.ok(!JSON.stringify(result).includes('must-not-return'));
    assert.throws(() => { result.harness = 'other'; }, TypeError);
  }
  assert.equal(seen.length, 3); assert.equal(seen[0].context.purpose, 'create');
  await assert.rejects(catalog.preflight({ executorId: 'dsh' }), { code: 'BOT_MODEL_REQUIRED' });
  for (const checkApi of [() => false, () => ({ ok: false })]) {
    await assert.rejects(new ExecutorCatalog({ runtime: x.runtime, checkApi }).preflight({ executorId: 'pi', model: 'm' }), { code: 'BOT_API_UNAVAILABLE' });
  }
});

test('host API projection resolves inherited models without mutating the Bot or exposing provider data', async t => {
  const x = fixture(t), bot = { id: 'inherited', harness: 'legacy', model: '', providerId: 'owned-provider' };
  const before = structuredClone(bot), seen = [];
  const catalog = new ExecutorCatalog({ runtime: x.runtime,
    resolveApiBinding: snapshot => {
      assert.notEqual(snapshot, bot);
      snapshot.model = ' owned/inherited-model ';
      return { executorId: snapshot.harness, model: snapshot.model };
    },
    checkApi: (request, context) => { seen.push({ request, context }); return true; }
  });
  const binding = catalog.bindingForBot(bot);
  assert.deepEqual(binding, { executorId: 'legacy', model: 'owned/inherited-model' });
  assert.throws(() => { binding.model = 'other'; }, TypeError);
  const prepared = await catalog.preflight(binding, { purpose: 'run', bot });
  assert.equal(prepared.harness, 'legacy'); assert.equal(prepared.model, 'owned/inherited-model');
  assert.equal(seen[0].context.purpose, 'run');
  assert.deepEqual(seen[0].request, binding);
  assert.deepEqual(bot, before);
});

test('host API projection does not infer an implicit legacy engine from OPENBOT_AGENT_ENGINE', async t => {
  const previous = process.env.OPENBOT_AGENT_ENGINE;
  t.after(() => { if (previous === undefined) delete process.env.OPENBOT_AGENT_ENGINE; else process.env.OPENBOT_AGENT_ENGINE = previous; });
  process.env.OPENBOT_AGENT_ENGINE = 'pi';
  const x = fixture(t), bot = { id: 'implicit', model: 'owned-model' };
  const catalog = new ExecutorCatalog({ runtime: x.runtime, resolveApiBinding: snapshot => ({
    executorId: require('../src/agent-driver').describeAgentDriver(snapshot.harness || undefined).id,
    model: snapshot.model
  }) });
  assert.throws(() => catalog.bindingForBot(bot), { code: 'EXECUTOR_BINDING_INVALID' });
  await assert.rejects(catalog.preflight({ executorId: 'pi' }, { purpose: 'run', bot }), { code: 'EXECUTOR_BINDING_INVALID' });
  const explicit = { ...bot, harness: 'legacy' };
  assert.equal(catalog.bindingForBot(explicit).executorId, 'legacy');
  assert.equal(bot.harness, undefined);
});

test('host API projection cannot replace a persisted engine, model or transport during run preflight', async t => {
  const x = fixture(t), bot = { id: 'bound', harness: 'pi', model: 'owned-model',
    executorBinding: { schema: 1, executorId: 'pi', transport: null, model: 'owned-model', revision: 2, generation: 1 } };
  const catalog = new ExecutorCatalog({ runtime: x.runtime, resolveApiBinding: snapshot => ({
    executorId: snapshot.harness, model: snapshot.model
  }) });
  assert.equal((await catalog.preflight({ executorId: 'pi' }, { purpose: 'run', bot })).model, 'owned-model');
  for (const changed of [{ ...bot, harness: 'dsh' }, { ...bot, model: 'changed-model' },
    { ...bot, executorBinding: { ...bot.executorBinding, transport: 'cli' } }]) {
    assert.throws(() => catalog.bindingForBot(changed), { code: 'EXECUTOR_BINDING_INVALID' });
    await assert.rejects(catalog.preflight({ executorId: 'pi', model: 'owned-model' }, { purpose: 'run', bot: changed }), { code: 'EXECUTOR_BINDING_INVALID' });
  }
});

test('host API resolver is synchronous, narrowly validated and never used for native Bots', async t => {
  const x = fixture(t), bot = { id: 'api', model: 'owned-model' };
  assert.throws(() => new ExecutorCatalog({ runtime: x.runtime, resolveApiBinding: {} }), { code: 'HOST_REQUIRED' });
  for (const resolved of [null, {}, { executorId: 'agent:pi', model: '' }, { executorId: 'pi' },
    { executorId: 'pi', model: 'm', transport: 'cli' }, { executorId: 'pi', model: 'm', apiKey: 'PRIVATE' },
    { executorId: 'pi', model: 'line\nbreak' }, Promise.resolve({ executorId: 'pi', model: 'm' })]) {
    const catalog = new ExecutorCatalog({ runtime: x.runtime, resolveApiBinding: () => resolved });
    assert.throws(() => catalog.bindingForBot(bot), { code: 'EXECUTOR_BINDING_INVALID' });
  }
  const native = { agent: { id: 'kimi' }, model: 'kimi' };
  const catalog = new ExecutorCatalog({ runtime: x.runtime,
    resolveApiBinding: () => { throw new Error('native execution must not resolve API defaults'); } });
  assert.deepEqual(catalog.bindingForBot(native), executorBindingFromBot(native));
  assert.equal((await catalog.preflight({ executorId: 'agent:kimi' }, { purpose: 'run', bot: native })).transport, 'cli');
});

test('model override uses implemented CLI flags or requires live ACP config confirmation at dispatch', async t => {
  const custom = { id: 'owned-cli', name: 'Owned CLI', bin: 'owned-cli', cli: { args: ['-p'], stdin: true }, acp: null,
    adapter: { capabilities: { models: 'cli-flag', sessions: 'oneshot', mcp: 'none' }, modelFlag: '--model' } };
  const x = fixture(t, [custom]);
  for (const executorId of ['agent:codex', 'agent:claude', 'agent:pi', 'agent:owned-cli']) {
    const result = await x.catalog.preflight({ executorId, model: 'provider/model-v1' });
    assert.equal(result.agent.model, 'provider/model-v1');
    assert.equal(result.capabilities.modelSelectionSupported, true);
  }
  for (const executorId of ['agent:gemini', 'agent:aider']) {
    await assert.rejects(x.catalog.preflight({ executorId, model: 'm' }), { code: 'BOT_EXECUTOR_MODEL_UNSUPPORTED' });
  }
  for (const executorId of ['agent:kimi', 'agent:opencode']) {
    const result = await x.catalog.preflight({ executorId, model: 'provider/model-v1' });
    assert.equal(result.agent.model, 'provider/model-v1');
    assert.equal(result.capabilities.modelSelection, 'acp-config-if-negotiated');
    assert.equal(result.capabilities.modelSelectionSupported, false, 'catalog does not prove this installed agent offers the model');
  }
  await assert.rejects(x.catalog.preflight({ executorId: 'agent:codex', model: '--flag' }), { code: 'EXECUTOR_REQUEST_INVALID' });
  assert.equal(x.catalog.describe('agent:opencode').capabilities.modelDiscovery, 'session-observation');
  assert.equal(x.catalog.describe('agent:opencode').capabilities.modelSelectionSupported, false);
});

test('native capabilities match actual MCP and session dispatch restrictions', async t => {
  const x = fixture(t, [{ id: 'owned-acp', name: 'Owned ACP', bin: 'owned-acp', cli: null, acp: { args: ['acp'] },
    adapter: { capabilities: { models: 'acp', sessions: 'oneshot', mcp: 'none' } } }]);
  assert.equal(x.catalog.describe('agent:codex').capabilities.mcp, 'native-config');
  assert.equal(x.catalog.describe('agent:claude').capabilities.mcp, 'claude-cli');
  assert.equal(x.catalog.describe('agent:opencode').capabilities.resume, 'acp-load-if-negotiated');
  assert.equal(x.catalog.describe('agent:opencode').transportCapabilities.cli.resume, 'none');
  assert.equal(x.catalog.describe('agent:owned-acp').capabilities.resume, 'none');
  assert.equal(x.catalog.describe('agent:owned-acp').capabilities.mcp, 'none');
  assert.equal(x.catalog.describe('agent:owned-acp').capabilities.modelSelectionSupported, false);
});

test('run preflight preserves an old Bot protocol instead of applying new binding preferences', async t => {
  const x = fixture(t), bot = { agent: { id: 'kimi', model: '' }, model: 'kimi', memory: { profile: 'PRIVATE' } };
  assert.equal(executorBindingFromBot(bot).transport, 'cli');
  assert.deepEqual(x.catalog.bindingForBot(bot), executorBindingFromBot(bot));
  const result = await x.catalog.preflight({ executorId: 'agent:kimi' }, { purpose: 'run', bot });
  assert.equal(result.transport, 'cli');
  await assert.rejects(x.catalog.preflight({ executorId: 'agent:kimi', transport: 'acp' }, { purpose: 'run', bot }), { code: 'EXECUTOR_BINDING_CHANGED' });
  await assert.rejects(x.catalog.preflight({ executorId: 'agent:codex' }, { purpose: 'run', bot }), { code: 'EXECUTOR_BINDING_CHANGED' });
  const apiBot = { harness: 'pi', model: 'owned-model', apiKey: 'PRIVATE' };
  assert.deepEqual(executorBindingFromBot(apiBot), { executorId: 'pi', model: 'owned-model' });
  assert.equal((await x.catalog.preflight({ executorId: 'pi' }, { purpose: 'run', bot: apiBot })).model, 'owned-model');
  await assert.rejects(x.catalog.preflight({ executorId: 'pi', model: 'changed' }, { purpose: 'run', bot: apiBot }), { code: 'EXECUTOR_BINDING_CHANGED' });
});

test('Antigravity uses ACP on new bindings and retains older CLI bindings', async t => {
  const { catalog } = fixture(t);
  const executorId = 'agent:agy';
  const descriptor = catalog.describe(executorId);
  assert.equal(descriptor.transport, 'acp');
  assert.deepEqual(descriptor.transports, { cli: true, acp: true });
  assert.equal(descriptor.capabilities.resume, 'acp-load-if-negotiated');
  assert.equal(descriptor.capabilities.protocolVerification, 'unprobed');
  assert.equal(agents.getSpec('agy').defaultTransport, 'acp');
  assert.deepEqual(agents.getSpec('agy').acp.args, ['acp']);
  const prepared = await catalog.preflight({ executorId });
  assert.equal(prepared.agent.transport, 'acp');
  assert.equal(prepared.agent.acpSupported, true);

  const olderBot = { agent: { id: 'agy', model: '' }, model: 'agy' };
  const explicitBot = { ...olderBot, agent: { ...olderBot.agent, transport: 'cli' },
    executorBinding: { schema: 1, executorId, transport: 'cli', model: '', revision: 0, generation: 0 } };
  for (const bot of [olderBot, explicitBot]) {
    assert.equal(executorBindingFromBot(bot).transport, 'cli');
    const current = await catalog.preflight({ executorId }, { purpose: 'run', bot });
    assert.equal(current.transport, 'cli');
    await assert.rejects(catalog.preflight({ executorId, transport: 'acp' }, { purpose: 'run', bot }), { code: 'EXECUTOR_BINDING_CHANGED' });
  }
  const explicitAcpBot = { ...olderBot, agent: { ...olderBot.agent, transport: 'acp' },
    executorBinding: { schema: 1, executorId, transport: 'acp', model: '', revision: 0, generation: 0 } };
  assert.equal(executorBindingFromBot(explicitAcpBot).transport, 'acp');
  assert.equal((await catalog.preflight({ executorId }, { purpose: 'run', bot: explicitAcpBot })).transport, 'acp');
});

test('fresh executable validation rejects stale discovery, wrong IDs and directories', async t => {
  const x = fixture(t);
  for (const found of [{ id: 'kimi', installed: false, path: x.binary },
    { id: 'other', installed: true, path: x.binary }, { id: 'kimi', installed: true, path: 'relative' },
    { id: 'kimi', installed: true, path: x.dir }, { id: 'kimi', installed: true, path: path.join(x.dir, 'gone') }]) {
    x.scan(() => [found]);
    await assert.rejects(x.catalog.preflight({ executorId: 'agent:kimi' }), { code: 'BOT_EXECUTOR_UNAVAILABLE' });
  }
  x.scan(() => [{ id: 'kimi', installed: true, path: x.binary }]);
  fs.chmodSync(x.binary, 0o600);
  await assert.rejects(x.catalog.preflight({ executorId: 'agent:kimi' }), { code: 'BOT_EXECUTOR_UNAVAILABLE' });
});

test('trusted executable identity resolves symlinks without copying credentials or discovery metadata', async t => {
  const x = fixture(t), link = path.join(x.dir, 'owned-link');
  fs.symlinkSync(x.binary, link);
  x.scan(() => [{ id: 'kimi', installed: true, path: link, authentication: 'claimed-auth', token: 'PRIVATE' }]);
  const result = await x.catalog.preflight({ executorId: 'agent:kimi' });
  assert.equal(result.executableIdentity.path, fs.realpathSync(x.binary));
  assert.equal(result.executableIdentity.ino, fs.statSync(x.binary).ino);
  assert.ok(!JSON.stringify(result).includes('PRIVATE'));
  assert.ok(!JSON.stringify(result).includes('claimed-auth'));
  assert.throws(() => { result.executableIdentity.path = '/other'; }, TypeError);
});

test('preflight snapshots inputs and rejects adapter replacement while discovery is pending', async t => {
  const x = fixture(t), request = { executorId: 'agent:kimi', transport: 'cli' };
  x.scan(async () => { request.transport = 'acp'; return [{ id: 'kimi', installed: true, path: x.binary }]; });
  assert.equal((await x.catalog.preflight(request)).transport, 'cli');
  x.scan(() => { x.runtime.getSpec('kimi').acp.args.push('--changed'); return [{ id: 'kimi', installed: true, path: x.binary }]; });
  await assert.rejects(x.catalog.preflight({ executorId: 'agent:kimi' }), { code: 'EXECUTOR_CATALOG_CHANGED' });
});

test('preflight rejects authority-like inputs and accessors without evaluating them', async t => {
  const x = fixture(t);
  for (const key of ['bin', 'path', 'env', 'args', 'command', 'cwd', 'toolsEnabled']) {
    await assert.rejects(x.catalog.preflight({ executorId: 'dsh', model: 'm', [key]: 'forged' }), { code: 'EXECUTOR_REQUEST_INVALID' });
  }
  let called = 0;
  const request = { executorId: 'dsh' };
  Object.defineProperty(request, 'model', { get() { called++; return 'm'; } });
  await assert.rejects(x.catalog.preflight(request), { code: 'EXECUTOR_REQUEST_INVALID' });
  assert.equal(called, 0);
  await assert.rejects(x.catalog.preflight({ executorId: 'dsh', model: 'm' }, { purpose: 'unknown' }), { code: 'EXECUTOR_REQUEST_INVALID' });
});

test('list cannot admit unknown discovery IDs and an empty configured PATH does not discover the real host', async t => {
  const x = fixture(t);
  x.scan(({ pathEnv }) => {
    assert.equal(pathEnv, path.delimiter);
    return [{ id: 'unadmitted-provider', installed: true, path: x.binary }];
  });
  const catalog = new ExecutorCatalog({ runtime: x.runtime, env: {} });
  const rows = (await catalog.list()).executors;
  assert.ok(!rows.some(row => row.id === 'agent:unadmitted-provider'));
  assert.ok(rows.filter(row => row.kind === 'native').every(row => !row.available));
});

test('an in-flight list uses an immutable descriptor and discovery-spec snapshot', async t => {
  const x = fixture(t);
  x.scan(async ({ catalog }) => {
    x.runtime.getSpec('kimi').name = 'Changed after discovery began';
    x.runtime.getSpec('kimi').acp.args.push('--changed');
    assert.equal(catalog.find(row => row.id === 'kimi').name, 'Kimi Code');
    assert.deepEqual(catalog.find(row => row.id === 'kimi').acp.args, ['acp']);
    return catalog.map(spec => ({ id: spec.id, installed: true, path: x.binary }));
  });
  const rows = (await x.catalog.list()).executors;
  const kimi = rows.find(row => row.id === 'agent:kimi');
  assert.equal(kimi.name, 'Kimi Code');
  assert.throws(() => { kimi.capabilities.resume = 'anything'; }, TypeError);
  x.scan(undefined);
  const pi = await x.catalog.preflight({ executorId: 'agent:pi' });
  assert.equal(pi.agent.name, 'Pi CLI');
  assert.equal(x.catalog.describe('agent:kimi').transportCapabilities.cli.modelSelectionSupported, true);
  assert.equal(x.catalog.describe('agent:kimi').transportCapabilities.cli.modelSelection, 'cli-flag');
});

test('describeAll is a frozen declaration-only complete directory with zero detection or filesystem scanning', t => {
  const x = fixture(t); let detects = 0;
  x.runtime.detectAgents = () => { detects++; throw new Error('must not detect/version-probe'); };
  const saved = Object.fromEntries(['readdirSync','realpathSync','statSync','accessSync'].map(key=>[key,fs[key]]));
  try {
    for (const key of Object.keys(saved)) fs[key] = () => { throw new Error('must not scan files: '+key); };
    const rows = x.catalog.describeAll();
    assert.equal(detects,0); assert.equal(rows.filter(row=>row.kind==='native').length,x.specs.length);
    assert.deepEqual(rows.filter(row=>row.kind==='native').map(row=>row.id),x.specs.map(spec=>'agent:'+spec.id));
    assert.equal(rows.find(row=>row.id==='pi').kind,'api'); assert.equal(rows.find(row=>row.id==='agent:pi').kind,'native');
    assert.ok(rows.every(row=>row.available===undefined&&row.detection===undefined));
    assert.throws(()=>rows.push({}),TypeError); assert.throws(()=>{rows[0].name='changed';},TypeError);
  } finally { for (const [key,value] of Object.entries(saved)) fs[key]=value; }
});
test('describeAll reflects later admitted runtime adapters and list retains its explicit detection behavior', async t => {
  const x=fixture(t),before=x.catalog.describeAll();
  x.specs.push({id:'new-approved',name:'Approved Adapter',bin:'must-not-probe',cli:{args:[],stdin:true}});
  const after=x.catalog.describeAll();
  assert.equal(after.length,before.length+1);assert.equal(after.at(-1).id,'agent:new-approved');
  let scans=0;x.scan(async({catalog})=>{scans++;return catalog.map(spec=>({id:spec.id,installed:false}));});
  const listed=await x.catalog.list();assert.equal(scans,1);
  assert.deepEqual(listed.executors.map(row=>row.id),after.map(row=>row.id));
  assert.ok(listed.executors.filter(row=>row.kind==='native').every(row=>row.available===false));
});

test('AG-UI metadata is declared separately, never resolved through API or leaked into binding', async () => {
  let row = { id: '0123456789abcdef', revision: 2, name: 'External', enabled: true, endpoint: 'https://private.invalid/run', token: 'PRIVATE-TOKEN' };
  const catalog = new ExecutorCatalog({ listAguiConnections: () => [row], resolveAguiConnection: () => row,
    resolveApiBinding: () => { throw new Error('API projection must not run'); } });
  const id = 'agui:' + row.id, description = catalog.describe(id);
  assert.equal(description.kind, 'agui'); assert.equal(description.capabilities.cancel, 'unsupported');
  const listing = (await catalog.list()).executors.find(item => item.id === id);
  assert.equal(listing.detection.liveTask, 'unverified');
  assert.ok(!JSON.stringify(listing).includes('PRIVATE')); assert.ok(!JSON.stringify(listing).includes('private.invalid'));
  const prepared = await catalog.preflight({ executorId: id, transport: 'agui' });
  assert.deepEqual(prepared.connection, { id: row.id, revision: 2 }); assert.equal(prepared.model, ''); assert.equal(prepared.agent, null);
  const bot = { harness: id, model: '', agent: null, executorBinding: { schema: 1, executorId: id, model: '', transport: 'agui', connectionId: row.id, connectionRevision: 2, revision: 0, generation: 0 } };
  assert.equal(catalog.bindingForBot(bot).executorId, id);
  await catalog.preflight({ executorId: id, transport: 'agui', model: '' }, { purpose: 'run', bot });
  row = { ...row, revision: 3 };
  await assert.rejects(catalog.preflight({ executorId: id }, { purpose: 'run', bot }), { code: 'AGUI_CONNECTION_CHANGED' });
  assert.equal((await catalog.preflight({ executorId: id }, { purpose: 'switch' })).connection.revision, 3);
  row = { ...row, enabled: false };
  await assert.rejects(catalog.preflight({ executorId: id }), { code: 'AGUI_CONNECTION_UNAVAILABLE' });
  await assert.rejects(catalog.preflight({ executorId: id, model: 'bad' }), { code: 'EXECUTOR_REQUEST_INVALID' });
});

test('native Codex becomes the creation default only with a verified Home and the detected App Server', async t => {
  const x = fixture(t);
  let key = 'default';
  const catalog = new ExecutorCatalog({ runtime: x.runtime, env: { PATH: x.dir },
    codexCreationDefault: () => key });
  const available = await catalog.list();
  assert.equal(available.defaultExecutorId, 'agent:codex');
  key = 'id:abcdef123456';
  const bound = await catalog.list();
  assert.equal(bound.defaultExecutorId, 'agent:codex');
  assert(!JSON.stringify(bound).includes(key));
  for (key of [null, 'unverified', 'path:/synthetic', false]) {
    assert.equal((await catalog.list()).defaultExecutorId, 'dsh');
  }
  key = 'default';
  x.scan(() => []);
  assert.equal((await catalog.list()).defaultExecutorId, 'dsh');
});
