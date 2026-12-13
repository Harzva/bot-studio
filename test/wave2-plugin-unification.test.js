'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const { BRIDGE_CHANNELS, createPluginRegistry, createPluginBridgeGate, registerGenericPluginBridgeIpc } = require('../src/desktop-plugin-bridge-gate');
const { OFFICIAL_PUBLISHER, OFFICIAL_KEY_ID, buildSignedPack, createUnifiedCasPackSubstrate } = require('../src/unified-cas-pack-substrate');
const { createPluginSlotBus } = require('../src/plugin-slot-bus');
const { createN8nWorkflowsHost } = require('../src/desktop-plugin-generic-host');
const { updateSkillLinks } = require('../src/skill-center');
const { reflectionSkillDigest, reflectionClassDigest } = require('../src/reflection-class-skill');
const { BUILTIN_BUSINESS_ADAPTER_IDS, registerBuiltinBusinessAdapters } = require('../src/plugin-adapters');
const { PRELOAD_JS_MAX_BYTES } = require('../scripts/verify-core-boundary');

const TRUSTED_HOST_SENDER = Object.freeze({
  sender: { id: 101, getURL: () => 'file:///Applications/BotStudio/renderer/index.html' },
  senderFrame: { url: 'file:///Applications/BotStudio/renderer/index.html', routingId: 1, parent: null },
  callerTier: 'L1',
  isMainFrame: true,
});

function createMockIpcMain() {
  const handlers = new Map();
  return {
    handlers,
    handle: (ch, fn) => handlers.set(ch, fn),
    removeHandler: ch => handlers.delete(ch),
    invoke(ch, event, payload) {
      const fn = handlers.get(ch);
      assert.ok(fn, `Missing IPC handler for ${ch}`);
      return fn(event, payload);
    },
  };
}

function genOfficialKeys() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  return {
    privateKey,
    trustKeys: [{ id: OFFICIAL_KEY_ID, publisher: OFFICIAL_PUBLISHER, publicKey: publicKey.export({ type: 'spki', format: 'pem' }), revoked: false }],
  };
}

test('4-gate pluginBridge enforces happy path and fail-closed rejection across Gates 1-4 via IPC', async () => {
  const slotBus = createPluginSlotBus();
  const registry = createPluginRegistry();
  slotBus.registerSlotProvider({
    pluginId: 'demo-plugin',
    slotId: 'right-pane',
    provider: () => ({ id: 'demo-card', title: 'Demo', status: 'ok', summary: 'Ready' }),
  });
  registry.register({
    id: 'demo-plugin', name: 'Demo Plugin', packKind: 'trusted-plugin', version: '1.2.3', enabled: true,
    slots: ['right-pane'], allowedSlots: ['right-pane'],
    rpcMethods: {
      echo: {
        inputSchema: {
          type: 'object', additionalProperties: false, required: ['message'],
          properties: { message: { type: 'string', minLength: 1, maxLength: 64 }, count: { type: 'integer', minimum: 1, maximum: 10 } },
        },
        handler: async (args, ctx) => ({ echoed: args.message, count: args.count ?? 1, slotId: ctx.slotId }),
      },
    },
  });
  registry.register({
    id: 'disabled-plugin', enabled: false,
    rpcMethods: { ping: { inputSchema: { type: 'object', additionalProperties: false, properties: {} }, handler: () => ({ ok: true }) } },
  });

  const gate = createPluginBridgeGate({ registry, slotBus, allowedWebContentsIds: [101] });
  const ipcMain = createMockIpcMain();
  const regIpc = registerGenericPluginBridgeIpc(ipcMain, gate);

  // Happy path across all 3 generic IPC channels
  const listed = await ipcMain.invoke(BRIDGE_CHANNELS.LIST_PLUGINS, TRUSTED_HOST_SENDER);
  assert.deepEqual(listed.map(p => p.id), ['demo-plugin', 'disabled-plugin']);
  const cards = await ipcMain.invoke(BRIDGE_CHANNELS.COLLECT_SLOT_CARDS, TRUSTED_HOST_SENDER, { slotId: 'right-pane', query: {} });
  assert.equal(cards.cards.length, 1);
  assert.match(cards.revision, /^[a-f0-9]{64}$/);
  const echoed = await ipcMain.invoke(BRIDGE_CHANNELS.INVOKE, { ...TRUSTED_HOST_SENDER, slotId: 'right-pane' }, {
    pluginId: 'demo-plugin', method: 'echo', args: { message: 'hello', count: 2 }, meta: { slotId: 'right-pane' },
  });
  assert.deepEqual(echoed, { echoed: 'hello', count: 2, slotId: 'right-pane' });

  // Gate 1: Manifest whitelist (unlisted, prototype chain, disabled, unregistered)
  for (const req of [
    { pluginId: 'demo-plugin', method: 'deleteAll', args: {} },
    { pluginId: 'demo-plugin', method: 'toString', args: {} },
    { pluginId: 'disabled-plugin', method: 'ping', args: {} },
    { pluginId: 'unknown-plugin', method: 'echo', args: {} },
  ]) {
    await assert.rejects(() => ipcMain.invoke(BRIDGE_CHANNELS.INVOKE, TRUSTED_HOST_SENDER, req), { code: 'PLUGIN_RPC_METHOD_DENIED' });
  }

  // Gate 2: Pure JSON, prototype pollution, circular refs, non-JSON types, and schema validation
  const cyclic = { message: 'loop' };
  cyclic.self = cyclic;
  for (const badArgs of [
    { message: 123 },
    { message: 'hi', extra: true },
    JSON.parse('{"message":"hi","__proto__":{"polluted":true}}'),
    { __proto__: { polluted: true }, message: 'hi' },
    { message: 'hi', constructor: { prototype: {} } },
    cyclic,
    { message: () => 'fn' },
    { message: Symbol('s') },
  ]) {
    await assert.rejects(
      () => ipcMain.invoke(BRIDGE_CHANNELS.INVOKE, TRUSTED_HOST_SENDER, { pluginId: 'demo-plugin', method: 'echo', args: badArgs }),
      { code: 'PLUGIN_RPC_SCHEMA_INVALID' }
    );
  }
  assert.equal(({}).polluted, undefined, 'Object.prototype must never be polluted');

  // Gate 3: Source slot & frame identity auth (missing sender, remote web frame, spoofed/disallowed slot)
  await assert.rejects(() => gate.invoke({ pluginId: 'demo-plugin', method: 'echo', args: { message: 'hi' } }, null), { code: 'PLUGIN_RPC_SOURCE_UNAUTHORIZED' });
  await assert.rejects(
    () => ipcMain.invoke(BRIDGE_CHANNELS.INVOKE, { sender: { id: 999 }, senderFrame: { url: 'https://evil.example/app' }, isMainFrame: true }, {
      pluginId: 'demo-plugin', method: 'echo', args: { message: 'hi' },
    }),
    { code: 'PLUGIN_RPC_SOURCE_UNAUTHORIZED' }
  );
  await assert.rejects(
    () => ipcMain.invoke(BRIDGE_CHANNELS.INVOKE, { ...TRUSTED_HOST_SENDER, slotId: 'right-pane' }, {
      pluginId: 'demo-plugin', method: 'echo', args: { message: 'hi' }, meta: { slotId: 'health-center' },
    }),
    { code: 'PLUGIN_RPC_SOURCE_UNAUTHORIZED' }
  );
  await assert.rejects(
    () => ipcMain.invoke(BRIDGE_CHANNELS.INVOKE, { ...TRUSTED_HOST_SENDER, slotId: 'health-center' }, {
      pluginId: 'demo-plugin', method: 'echo', args: { message: 'hi' }, meta: { slotId: 'health-center' },
    }),
    { code: 'PLUGIN_RPC_SOURCE_UNAUTHORIZED' }
  );

  // Gate 4: L3 sandboxed-iframe physical isolation across ALL channels
  for (const l3 of [
    { callerTier: 'L3', isMainFrame: false, frameKind: 'sandboxed-iframe' },
    { sender: { id: 101 }, senderFrame: { url: 'about:srcdoc', origin: 'null', parent: {} }, isSandboxedIframe: true },
    { ...TRUSTED_HOST_SENDER, packKind: 'sandboxed-ui' },
  ]) {
    await assert.rejects(() => ipcMain.invoke(BRIDGE_CHANNELS.INVOKE, l3, { pluginId: 'demo-plugin', method: 'echo', args: { message: 'hi' } }), { code: 'PLUGIN_RPC_L3_FORBIDDEN' });
    await assert.rejects(() => ipcMain.invoke(BRIDGE_CHANNELS.COLLECT_SLOT_CARDS, l3, { slotId: 'right-pane' }), { code: 'PLUGIN_RPC_L3_FORBIDDEN' });
    await assert.rejects(() => ipcMain.invoke(BRIDGE_CHANNELS.LIST_PLUGINS, l3), { code: 'PLUGIN_RPC_L3_FORBIDDEN' });
  }

  regIpc.unregister();
  assert.equal(ipcMain.handlers.size, 0);
});

test('preload.js exposes frozen pluginBridge, marks legacy exports frozen, stays within byte ceiling, and preserves existing APIs', async () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'preload.js'), 'utf8');
  assert.ok(Buffer.byteLength(source, 'utf8') <= PRELOAD_JS_MAX_BYTES, 'preload.js must stay within Wave 1/2 byte ceiling');
  assert.match(source, /FREEZE:.*pluginBridge/);

  const exposed = {};
  const invokes = [];
  const listeners = new Map();
  const electron = {
    contextBridge: { exposeInMainWorld: (name, value) => { exposed[name] = value; } },
    ipcRenderer: {
      invoke: (...args) => { invokes.push(args); return Promise.resolve({ ok: true, args }); },
      on: (ch, fn) => listeners.set(ch, fn),
      removeListener: (ch, fn) => { if (listeners.get(ch) === fn) listeners.delete(ch); },
    },
  };
  vm.runInNewContext(source, { require: id => { assert.equal(id, 'electron'); return electron; }, process: { platform: 'darwin', argv: [] } }, { filename: 'preload.js' });

  assert.ok(exposed.openbotPluginBridge && exposed.grokbot?.pluginBridge);
  assert.strictEqual(exposed.openbotPluginBridge, exposed.grokbot.pluginBridge);
  assert.equal(Object.isFrozen(exposed.openbotPluginBridge), true);

  await exposed.openbotPluginBridge.invoke('n8n-workflows', 'status', {}, { slotId: 'right-pane' });
  await exposed.openbotPluginBridge.collectSlotCards('health-center', { fresh: true });
  await exposed.openbotPluginBridge.listPlugins();
  assert.deepEqual(invokes.map(c => c[0]), ['plugin-bridge:invoke', 'plugin-bridge:collect-slot-cards', 'plugin-bridge:list-plugins']);

  const seenEvents = [];
  const offSlot = exposed.openbotPluginBridge.onSlotUpdate(p => seenEvents.push(['slot', p]));
  const offEvt = exposed.openbotPluginBridge.onEvent(p => seenEvents.push(['evt', p]));
  listeners.get('plugin-bridge:slot-update')({}, { slotId: 'health-center' });
  listeners.get('plugin-bridge:event')({}, { kind: 'ready' });
  assert.equal(seenEvents.length, 2);
  offSlot();
  offEvt();
  assert.equal(listeners.has('plugin-bridge:slot-update'), false);
  assert.equal(listeners.has('plugin-bridge:event'), false);

  for (const key of ['info', 'loadState', 'saveState', 'botExchange', 'n8nWorkflows', 'skillCenter', 'botHealthSnapshot', 'botTaskReflection']) {
    assert.equal(typeof exposed.grokbot[key], 'function', `Existing grokbot.${key} must remain intact`);
  }
  assert.equal(typeof exposed.openbotSkinMaterials?.status, 'function');
});

test('End-to-end unification wires all 4 real business adapters onto UnifiedCasPackSubstrate, PluginSlotBus, and pluginBridge', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wave2-unify-'));
  const { privateKey, trustKeys } = genOfficialKeys();
  const safeStorage = { isEncryptionAvailable: () => true, encryptString: s => Buffer.from(s, 'utf8'), decryptString: b => b.toString('utf8') };
  const n8nHost = createN8nWorkflowsHost({
    directory: path.join(tmp, 'n8n-data'), safeStorage,
    pickReport: async () => null, openExternal: async () => {}, openFolder: async () => {},
    fetchImpl: async url => {
      const body = String(url).includes('/executions')
        ? { data: [{ id: '9', workflowId: 'wf-1', status: 'success', startedAt: '2026-12-06T00:00:00Z' }] }
        : { data: [{ id: 'wf-1', name: 'Daily Digest', active: true, updatedAt: '2026-12-06T00:00:00Z' }] };
      return Response.json(body);
    },
  });

  try {
    const substrate = createUnifiedCasPackSubstrate({ packsRoot: path.join(tmp, 'packs'), stateRoot: path.join(tmp, 'state'), trustKeys });
    const n8nPackDir = path.join(tmp, 'pack-n8n');
    buildSignedPack({ outDir: n8nPackDir, packKind: 'trusted-plugin', packId: 'n8n-workflows', version: '1.1.0', files: { 'worker.cjs': 'module.exports = { ready: true };\n' }, privateKey });
    substrate.installPack({ fromDir: n8nPackDir });

    await n8nHost.action({
      action: 'connect',
      input: { label: 'Local <script>alert(1)</script> n8n', url: 'http://127.0.0.1:5678', apiKey: 'sk-n8n-secret-token-999999' },
    }, { guard: () => {} });

    const linksDir = path.join(tmp, 'skill-links');
    fs.mkdirSync(linksDir, { recursive: true, mode: 0o700 });
    updateSkillLinks(linksDir, 'link', { skillId: 'a'.repeat(32), instanceId: 'inst-1', workflowId: 'wf-1' });

    const healthSnapshot = {
      now: 1733500000000,
      profiles: [{ id: 'prof-1', name: 'OpenAI Bearer eyJhbGciOiJIUzI1NiJ9', hasKey: true, model: 'gpt-5' }],
      bots: [{ id: 'swebot', name: 'SWE <script>alert(1)</script> Bot', providerId: 'prof-1', model: 'gpt-5' }],
      describe: () => ({ providerId: 'prof-1', model: 'gpt-5', identity: { model: 'gpt-5' } }),
      inspect: () => ({ status: 'healthy', overall: 'healthy', score: 98, checkedAt: 1733499990000, identityKey: 'b'.repeat(64) }),
      rows: [{
        id: 'swebot', name: 'SWE <img src=x onerror=alert(1)> Bot', status: 'healthy', harness: 'agent:codex',
        checkedAt: 1733499990000, expiresAt: 1733600000000,
        checks: [{ id: 'wiring', harness: 'agent:codex', detailCode: 'wiring_ok' }],
        layers: { bot: { status: 'healthy', score: 100 }, harness: { status: 'healthy', score: 100 }, model: { status: 'healthy', score: 98 } },
        agentHealth: { status: 'healthy', score: 99, bottleneck: 'none sk-live-secret1234567890' },
      }],
    };

    const baseSkill = { id: 'existing-skill', name: 'Existing', desc: 'Verified baseline skill' };
    const baseVersion1 = {
      botId: 'swebot', version: 1, revision: 1,
      digest: reflectionClassDigest({ botId: 'swebot', version: 1, knowledge: [], skills: [baseSkill] }),
      knowledge: [], skills: [baseSkill],
    };

    const preparedCandidates = [];
    const slotBus = createPluginSlotBus();
    const registry = createPluginRegistry();
    const bundle = registerBuiltinBusinessAdapters({
      substrate, slotBus, registry,
      deps: {
        n8nWorkflows: { host: n8nHost },
        skillCenter: {
          bots: [{ id: 'swebot', name: 'SWEBot' }],
          listBotSkills: async () => ({
            layers: { enabled: [{ slug: 'code-review', name: 'Code Review <svg onload=x>', summary: 'Reviews PRs apiKey=secret999', attached: true }], pool: [], agentNative: [] },
            disabled: [], shadowed: [],
          }),
          linksDirectory: linksDir,
        },
        botHealthViews: healthSnapshot,
        reflectionClassSkill: { getClassBase: () => baseVersion1, onCandidatePrepared: c => preparedCandidates.push(c), sqlite: { fakeRawDbHandle: true } },
      },
    });

    assert.deepEqual([...bundle.adapterIds], [...BUILTIN_BUSINESS_ADAPTER_IDS]);
    const gate = createPluginBridgeGate({ registry, slotBus });

    const right1 = await gate.collectSlotCards({ slotId: 'right-pane' }, TRUSTED_HOST_SENDER);
    const right2 = await gate.collectSlotCards({ slotId: 'right-pane' }, TRUSTED_HOST_SENDER);
    assert.equal(right1.revision, right2.revision);
    assert.deepEqual(right1.cards.map(c => c.pluginId), ['n8n-workflows', 'skill-center']);
    assert.equal(right1.cards.every(c => c.degraded === false), true);
    assert.equal(right1.cards[0].badge, 'cas:1.1.0');
    assert.doesNotMatch(JSON.stringify(right1), /<script>|sk-n8n-secret|secret999/);

    const health1 = await gate.collectSlotCards({ slotId: 'health-center' }, TRUSTED_HOST_SENDER);
    const health2 = await gate.collectSlotCards({ slotId: 'health-center' }, TRUSTED_HOST_SENDER);
    assert.equal(health1.revision, health2.revision);
    assert.deepEqual(health1.cards.map(c => c.pluginId), ['bot-health-views', 'n8n-workflows', 'reflection-class-skill']);
    assert.equal(health1.cards.every(c => c.degraded === false), true);
    assert.doesNotMatch(JSON.stringify(health1), /<script>|<img|sk-live-secret|eyJhbGciOi/);

    const settledReceipt = await slotBus.emitTaskSettled({
      taskId: 'task-wave2-42', botId: 'swebot', botName: 'SWEBot', status: 'completed',
      finishedAt: '2026-12-06T22:00:00.000Z', durationMs: 1450, toolCount: 3,
      summary: 'Verified 4-gate pluginBridge and adapters without leaking apiKey=topsecret123',
      apiKey: 'MUST_NEVER_REACH_PLUGIN',
    });
    assert.equal(settledReceipt.delivered, 1);
    assert.equal(settledReceipt.failed, 0);
    assert.equal(preparedCandidates.length, 1);
    assert.match(preparedCandidates[0].planDigest, /^[a-f0-9]{64}$/);
    assert.equal(preparedCandidates[0].sqliteExposed, false);
    assert.equal(Object.isFrozen(preparedCandidates[0]), true);

    const n8nStatus = await gate.invoke({ pluginId: 'n8n-workflows', method: 'status', args: {} }, TRUSTED_HOST_SENDER);
    assert.equal(n8nStatus.instances.length, 1);
    assert.equal(JSON.stringify(n8nStatus).includes('sk-n8n-secret'), false);

    const skillSummary = await gate.invoke({ pluginId: 'skill-center', method: 'summary', args: {} }, TRUSTED_HOST_SENDER);
    assert.equal(skillSummary.totalSkills, 1);
    assert.equal(skillSummary.linkedWorkflows, 1);

    const healthRpc = await gate.invoke({ pluginId: 'bot-health-views', method: 'summary', args: {} }, TRUSTED_HOST_SENDER);
    assert.match(healthRpc.revision, /^[a-f0-9]{64}$/);
    assert.equal(healthRpc.status, 'ok');
    assert.equal(JSON.stringify(healthRpc).includes('sk-live-secret'), false);

    const reflStatus = await gate.invoke({ pluginId: 'reflection-class-skill', method: 'status', args: {} }, TRUSTED_HOST_SENDER);
    assert.equal(reflStatus.observedCount, 1);
    assert.equal(reflStatus.candidateCount, 1);
    assert.equal(reflStatus.sqliteExposed, false);

    const skillDig = await gate.invoke({ pluginId: 'reflection-class-skill', method: 'skillDigest', args: baseSkill }, TRUSTED_HOST_SENDER);
    assert.equal(skillDig.digest, reflectionSkillDigest(baseSkill));

    bundle.unregister();
    assert.deepEqual(slotBus.listSlotProviders('health-center'), []);
    assert.deepEqual(slotBus.listSlotProviders('right-pane'), []);
    assert.deepEqual(slotBus.listTaskSettledSubscribers(), []);
  } finally {
    await n8nHost.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
