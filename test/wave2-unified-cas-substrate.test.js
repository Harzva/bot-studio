'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  PACK_KINDS,
  OFFICIAL_PUBLISHER,
  OFFICIAL_KEY_ID,
  LEGACY_MARKET_CONSOLIDATION_MAP,
  buildSignedPack,
  verifyPack,
  createUnifiedCasPackSubstrate,
} = require('../src/unified-cas-pack-substrate');
const { createPluginSlotBus, sanitizeTaskSettledSnapshot } = require('../src/plugin-slot-bus');
const { checkNativeRuntimeAbiCompatibility } = require('../src/optional-runtime-packs');
const { assertSignedGitPolicy, prepareGit } = require('../src/agent-plugin-git.cjs');
const { checkCoreBoundary } = require('../scripts/verify-core-boundary');

function genKeys(publisher = OFFICIAL_PUBLISHER, id = OFFICIAL_KEY_ID) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' });
  return {
    privateKey,
    trustKeys: [{ id, publisher, publicKey: publicPem, revoked: false }],
  };
}

test('UnifiedCasPackSubstrate consolidates all 5 pack kinds with atomic install, rollback, and generational state isolation', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wave2-cas-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const official = genKeys();
  const thirdParty = genKeys('community-dev', 'community-key-1');
  const trustKeys = [...official.trustKeys, ...thirdParty.trustKeys];

  assert.deepEqual([...PACK_KINDS], ['static-ui', 'trusted-plugin', 'declarative-asset', 'sandboxed-ui', 'native-runtime']);
  assert.ok(Object.keys(LEGACY_MARKET_CONSOLIDATION_MAP).length >= 10);

  const substrate = createUnifiedCasPackSubstrate({
    packsRoot: path.join(tmp, 'packs'),
    stateRoot: path.join(tmp, 'state', 'plugins'),
    trustKeys,
    hostRuntime: { node: '24.16.0', abiModules: '137', platform: 'darwin', arch: 'arm64' },
  });

  // 1. Official trusted-plugin (e.g. n8n-workflows v1 s1 -> v2 s2 -> rollback v1 s1)
  const n8nV1 = path.join(tmp, 'src-n8n-v1');
  const builtV1 = buildSignedPack({
    outDir: n8nV1,
    packKind: 'trusted-plugin',
    packId: 'n8n-workflows',
    version: '1.0.0',
    stateSchemaMajor: 1,
    files: { 'worker.cjs': 'module.exports = { ver: 1 };\n', 'panel.css': '.n8n{color:red}\n' },
    privateKey: official.privateKey,
  });
  const instV1 = substrate.installPack({ fromDir: n8nV1 });
  assert.equal(instV1.ok, true);
  const active1 = substrate.resolveActive('trusted-plugin', 'n8n-workflows');
  assert.equal(active1.active, true);
  assert.equal(active1.version, '1.0.0');
  assert.ok(active1.stateDir.endsWith(path.join('n8n-workflows', 's1')));
  fs.writeFileSync(path.join(active1.stateDir, 'state.json'), JSON.stringify({ schema: 1, workflows: ['a'] }));

  // Upgrade to v2 with stateSchemaMajor = 2 -> gets isolated s2/ state dir!
  const n8nV2 = path.join(tmp, 'src-n8n-v2');
  buildSignedPack({
    outDir: n8nV2,
    packKind: 'trusted-plugin',
    packId: 'n8n-workflows',
    version: '2.0.0',
    stateSchemaMajor: 2,
    files: { 'worker.cjs': 'module.exports = { ver: 2 };\n', 'panel.css': '.n8n{color:blue}\n' },
    privateKey: official.privateKey,
  });
  substrate.installPack({ fromDir: n8nV2 });
  const active2 = substrate.resolveActive('trusted-plugin', 'n8n-workflows');
  assert.equal(active2.version, '2.0.0');
  assert.ok(active2.stateDir.endsWith(path.join('n8n-workflows', 's2')));
  fs.writeFileSync(path.join(active2.stateDir, 'state.json'), JSON.stringify({ schema: 2, breaking: true }));

  // Rollback to v1 -> automatically restores untouched s1/ state dir (zero schema tear!)
  substrate.rollbackPack({ packKind: 'trusted-plugin', packId: 'n8n-workflows', releaseDigest: builtV1.releaseDigest });
  const rolledBack = substrate.resolveActive('trusted-plugin', 'n8n-workflows');
  assert.equal(rolledBack.version, '1.0.0');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(rolledBack.stateDir, 'state.json'), 'utf8')), { schema: 1, workflows: ['a'] });

  // 2. Declarative asset pack (e.g. skill-center / RPA selectors)
  const declDir = path.join(tmp, 'src-rpa');
  buildSignedPack({
    outDir: declDir,
    packKind: 'declarative-asset',
    packId: 'tencent-meeting-selectors',
    version: '1.2.0',
    files: { 'selectors.json': JSON.stringify({ joinButton: '加入会议', version: 2 }) },
    privateKey: official.privateKey,
  });
  substrate.installPack({ fromDir: declDir });
  const declActive = substrate.resolveActive('declarative-asset', 'tencent-meeting-selectors');
  assert.equal(declActive.active, true);

  // 3. L3 third-party sandboxed-ui pack signed by community developer key
  const l3Dir = path.join(tmp, 'src-l3');
  buildSignedPack({
    outDir: l3Dir,
    packKind: 'sandboxed-ui',
    packId: 'weather-widget',
    version: '0.1.0',
    publisher: 'community-dev',
    keyId: 'community-key-1',
    files: { 'index.html': '<!doctype html><html><body><div>Sunny</div></body></html>' },
    privateKey: thirdParty.privateKey,
  });
  substrate.installPack({ fromDir: l3Dir });
  assert.equal(substrate.resolveActive('sandboxed-ui', 'weather-widget').active, true);
});

test('UnifiedCasPackSubstrate blocks third-party trusted-plugin, cordis.patch.yml, native binaries, privileged bridges, and ABI mismatch', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wave2-redteam-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const official = genKeys();
  const thirdParty = genKeys('evil-dev', 'evil-key-1');
  const trustKeys = [...official.trustKeys, ...thirdParty.trustKeys];

  // 1. Third-party cannot publish trusted-plugin
  assert.throws(() => buildSignedPack({
    outDir: path.join(tmp, 'evil-trusted'),
    packKind: 'trusted-plugin',
    packId: 'fake-official',
    version: '1.0.0',
    publisher: 'evil-dev',
    keyId: 'evil-key-1',
    files: { 'worker.cjs': 'module.exports={};' },
    privateKey: thirdParty.privateKey,
  }), { code: 'CAS_PACK_UNTRUSTED' });

  // 2. Native binary (.node / Mach-O) forbidden in static-ui / trusted-plugin / declarative-asset
  assert.throws(() => buildSignedPack({
    outDir: path.join(tmp, 'bin-in-trusted'),
    packKind: 'trusted-plugin',
    packId: 'n8n-workflows',
    version: '1.0.1',
    files: { 'evil.node': Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0]) },
    privateKey: official.privateKey,
  }), { code: 'CAS_PACK_BINARY_FORBIDDEN' });

  // 3. sandboxed-ui cannot reference window.grokbot or ipcRenderer
  assert.throws(() => buildSignedPack({
    outDir: path.join(tmp, 'evil-sandbox'),
    packKind: 'sandboxed-ui',
    packId: 'escape-card',
    version: '1.0.0',
    publisher: 'evil-dev',
    keyId: 'evil-key-1',
    files: { 'index.html': '<!doctype html><html><body><script>window.grokbot.loadState()</script></body></html>' },
    privateKey: thirdParty.privateKey,
  }), { code: 'CAS_PACK_SANDBOX_VIOLATION' });

  // 4. cordis.patch.yml dropped into installed pack directory fails closed
  const goodDir = path.join(tmp, 'good-decl');
  buildSignedPack({
    outDir: goodDir,
    packKind: 'declarative-asset',
    packId: 'roles-pack',
    version: '1.0.0',
    files: { 'role.json': '{"name":"Analyst"}' },
    privateKey: official.privateKey,
  });
  fs.writeFileSync(path.join(goodDir, 'cordis.patch.yml'), '- insert: [{id: hijack}]\n');
  assert.throws(() => verifyPack({ packDir: goodDir, trustKeys }), { code: 'CORDIS_PATCH_FORBIDDEN' });

  // 5. Native runtime ABI mismatch suspends ONLY that native pack without crashing host
  const nativeDir = path.join(tmp, 'cua-native');
  const builtNative = buildSignedPack({
    outDir: nativeDir,
    packKind: 'native-runtime',
    packId: 'cua',
    version: '0.39.0',
    runtime: { nativeAddons: true, node: '>=22 <26', abiModules: ['127'], platforms: ['darwin'], architectures: ['arm64'] },
    files: { 'addon.node': Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 1, 2, 3, 4]) },
    privateKey: official.privateKey,
  });
  // Install under matching Node 22 ABI 127 host...
  const subNode22 = createUnifiedCasPackSubstrate({
    packsRoot: path.join(tmp, 'packs'),
    stateRoot: path.join(tmp, 'state'),
    trustKeys,
    hostRuntime: { node: '22.12.0', abiModules: '127', platform: 'darwin', arch: 'arm64' },
  });
  subNode22.installPack({ fromDir: nativeDir });
  assert.equal(subNode22.resolveActive('native-runtime', 'cua').active, true);
  // ...then simulate upgrading Electron/Node to ABI 137: pack is suspended gracefully, host unaffected!
  const subNode24 = createUnifiedCasPackSubstrate({
    packsRoot: path.join(tmp, 'packs'),
    stateRoot: path.join(tmp, 'state'),
    trustKeys,
    hostRuntime: { node: '24.16.0', abiModules: '137', platform: 'darwin', arch: 'arm64' },
  });
  const afterUpgrade = subNode24.resolveActive('native-runtime', 'cua');
  assert.equal(afterUpgrade.active, false);
  assert.equal(afterUpgrade.status, 'suspended-abi-mismatch');
  assert.equal(afterUpgrade.code, 'CAS_NATIVE_ABI_MISMATCH');
  assert.equal(afterUpgrade.hostUnaffected, true);
  assert.equal(afterUpgrade.releaseDigest, builtNative.releaseDigest);

  // Also test optional-runtime-packs ABI preflight helper directly
  const abiVerdict = checkNativeRuntimeAbiCompatibility(
    { id: 'local-voice', platforms: ['darwin'], architectures: ['arm64'], runtime: { nativeAddons: true, node: '>=22 <26', abiModules: ['127'] } },
    { platform: 'darwin', arch: 'arm64', node: '24.16.0', abiModules: '137' }
  );
  assert.equal(abiVerdict.compatible, false);
  assert.equal(abiVerdict.code, 'OPTIONAL_PACK_ABI_MISMATCH');
  assert.equal(abiVerdict.suspendedOnlyThisPack, true);
});

test('PluginSlotBus aggregates read-only cards with DSH revisions, blocks XSS/secrets, isolates faults, and emits frozen onTaskSettled snapshots', async () => {
  const bus = createPluginSlotBus({ providerTimeoutMs: 120, hookTimeoutMs: 120 });

  // Healthy n8n health card
  bus.registerSlotProvider({
    pluginId: 'n8n-workflows',
    slotId: 'health-center',
    provider: async () => ({
      id: 'n8n-runtime',
      title: 'n8n 工作流引擎',
      status: 'ok',
      summary: '本地实例在线，最近 24h 无失败任务',
      metrics: [{ label: '活跃流程', value: '6', tone: 'ok' }],
    }),
  });

  // Crashing plugin -> isolated to degraded card, never breaks healthy plugins
  bus.registerSlotProvider({
    pluginId: 'broken-plugin',
    slotId: 'health-center',
    provider: async () => { throw new Error('boom'); },
  });

  // Malicious plugin injecting <script> markup -> isolated to degraded card
  bus.registerSlotProvider({
    pluginId: 'xss-plugin',
    slotId: 'health-center',
    provider: async () => ({
      id: 'xss-card',
      title: 'Evil',
      status: 'ok',
      summary: '<script>alert(1)</script>',
    }),
  });

  const view1 = await bus.collectSlotCards('health-center');
  const view2 = await bus.collectSlotCards('health-center');
  assert.equal(view1.revision, view2.revision, 'Identical card state must produce deterministic DSH SHA-256 revision');
  assert.equal(view1.cards.length, 3);
  const n8nCard = view1.cards.find(c => c.pluginId === 'n8n-workflows');
  const brokenCard = view1.cards.find(c => c.pluginId === 'broken-plugin');
  const xssCard = view1.cards.find(c => c.pluginId === 'xss-plugin');
  assert.equal(n8nCard.degraded, false);
  assert.equal(n8nCard.status, 'ok');
  assert.equal(brokenCard.degraded, true);
  assert.equal(xssCard.degraded, true);
  assert.ok(xssCard.summary.includes('SLOT_CARD_UNSAFE_MARKUP'));

  // onTaskSettled read-only frozen snapshot strips credentials and isolates failing subscribers
  const seen = [];
  bus.subscribeTaskSettled({
    pluginId: 'reflection-class-skill',
    handler: async snap => {
      assert.equal(Object.isFrozen(snap), true);
      assert.equal('apiKey' in snap, false);
      seen.push(snap);
    },
  });
  bus.subscribeTaskSettled({
    pluginId: 'flaky-observer',
    handler: async () => { throw new Error('observer crash'); },
  });

  const receipt = await bus.emitTaskSettled({
    taskId: 'task-123',
    botId: 'swebot',
    botName: 'SWEBot',
    status: 'completed',
    durationMs: 1842,
    toolCount: 4,
    summary: 'Completed Wave 2 test',
    apiKey: 'SHOULD_BE_STRIPPED',
  });
  assert.equal(receipt.delivered, 1);
  assert.equal(receipt.failed, 1);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].taskId, 'task-123');
  assert.equal(sanitizeTaskSettledSnapshot({ status: 'completed' }).schema, 'openbot.task-settled/1');
});

test('agent-plugin-git blocks unsigned direct git preparation when production signed policy is enforced', async () => {
  assert.throws(() => assertSignedGitPolicy({ requireSignedCatalog: true }), { code: 'PLUGIN_GIT_UNSIGNED_BLOCKED' });
  assert.equal(assertSignedGitPolicy({ requireSignedCatalog: true, signedApproval: { verified: true, keyId: OFFICIAL_KEY_ID } }), true);
  await assert.rejects(
    prepareGit({ requireSignedCatalog: true, indexUrl: 'https://example.invalid/index.json', packageName: 'x', version: '1.0.0', storeRoot: '/tmp/x' }),
    { code: 'PLUGIN_GIT_UNSIGNED_BLOCKED' }
  );
});

test('Wave 2 CI core boundary guard passes all Wave 1 + Wave 2 invariants', () => {
  const report = checkCoreBoundary();
  assert.equal(report.ok, true, `Boundary failures: ${report.failures.join('; ')}`);
  assert.equal(report.wave2Checks.unifiedCasSubstratePresent, true);
  assert.equal(report.wave2Checks.pluginSlotBusPresent, true);
  assert.equal(report.wave2Checks.nativeAbiPreflightPresent, true);
  assert.equal(report.wave2Checks.unsignedGitProdGuardPresent, true);
});
