'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');

const uiModule = require('../src/cli-bridge-mcp-ui');
const { createOpenBotMcpServer } = require('../src/cli-bridge-mcp');
const { canonical } = require('../src/desktop-plugin-contract');
const {
  OFFICIAL_PUBLISHER,
  OFFICIAL_KEY_ID,
  VALID_UI_SKINS,
  HOST_CARD_SPECS,
  applyInitialSkin,
  computeReleaseDigest,
  createMcpUiPackResolver,
  verifyPackDirectory,
} = require('../src/mcp-ui-pack-resolver');
const { buildMcpUiPack } = require('../scripts/build-mcp-ui-pack');
const { installMcpUiPack, rollbackMcpUiPack, inspectMcpUiPacks } = require('../scripts/install-mcp-ui-pack');
const { verifyMcpUiPackGate } = require('../scripts/verify-mcp-ui-pack');
const { checkCoreBoundary } = require('../scripts/verify-core-boundary');

function makeKeyPair() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' });
  const trustKeys = [{ id: OFFICIAL_KEY_ID, publisher: OFFICIAL_PUBLISHER, publicKey: publicPem, revoked: false }];
  return { privateKey, publicKey, publicPem, trustKeys };
}

function seedBuilders() {
  return {
    'ui://openbot/bot-directory': uiModule.buildBotDirectoryHtml,
    'ui://openbot/task-status': uiModule.buildTaskStatusHtml,
    'ui://openbot/space-workspace': uiModule.buildSpaceWorkspaceHtml,
  };
}

test('applyInitialSkin matches compiled builders byte-for-byte across all 3 cards and 4 skins', () => {
  const builders = seedBuilders();
  for (const [uri, builder] of Object.entries(builders)) {
    const studioBase = builder({ initialSkin: 'studio' });
    for (const skin of VALID_UI_SKINS) {
      const expected = builder({ initialSkin: skin });
      const actual = applyInitialSkin(studioBase, skin);
      assert.equal(actual, expected, `Skin parity mismatch for ${uri} (${skin})`);
    }
  }
});

test('zero-recompile live MCP hot swap v1 -> v2 -> rollback v1 without restarting MCP server', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-ui-cas-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const { privateKey, trustKeys } = makeKeyPair();
  const packsRoot = path.join(tmp, 'packs', 'mcp-ui');

  // Build v1 (standard) and v2 (hot UI badge tweak — zero Electron rebuild!)
  const packV1 = path.join(tmp, 'build-v1');
  const receiptV1 = buildMcpUiPack({ outDir: packV1, version: '1.0.1', privateKey });
  const gateV1 = verifyMcpUiPackGate({ packDir: packV1, trustKeys });
  assert.equal(gateV1.ok, true);

  const v2TaskHtml = uiModule.buildTaskStatusHtml({ initialSkin: 'studio' })
    .replace('Bot Studio 任务协同', 'Bot Studio 任务协同 · HOT-V2');
  const packV2 = path.join(tmp, 'build-v2');
  const receiptV2 = buildMcpUiPack({
    outDir: packV2,
    version: '1.0.2',
    privateKey,
    cardOverrides: { 'ui://openbot/task-status': v2TaskHtml },
  });
  assert.notEqual(receiptV1.releaseDigest, receiptV2.releaseDigest);
  assert.equal(verifyMcpUiPackGate({ packDir: packV2, trustKeys }).ok, true);

  // Spin up ONE persistent live MCP server + client over in-memory transport (no restarts!)
  const audits = [];
  const fakeBridge = {
    call: async (method, route) => {
      if (route === '/v1/ui-preferences') return { mcpUiSkin: 'terminal' };
      return {};
    },
  };
  const server = createOpenBotMcpServer({
    client: fakeBridge,
    uiPacksRoot: packsRoot,
    uiPackTrustKeys: trustKeys,
    onUiPackAudit: evt => audits.push(evt),
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'hot-swap-test', version: '1.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => {
    await client.close();
    await server.close();
  });

  // 0. Empty packsRoot -> offline cold start seamlessly serves Seed UI with terminal skin
  const resSeed = await client.readResource({ uri: 'ui://openbot/task-status' });
  assert.match(resSeed.contents[0].text, /<html lang="zh-CN" data-skin="terminal">/);
  assert.ok(!resSeed.contents[0].text.includes('HOT-V2'));

  // 1. Atomic install v1 -> live MCP server picks up v1 on next read (<1s, 0 restart)
  const inst1 = installMcpUiPack({ fromDir: packV1, packsRoot, trustKeys });
  assert.equal(inst1.ok, true);
  const resV1 = await client.readResource({ uri: 'ui://openbot/task-status' });
  assert.match(resV1.contents[0].text, /<html lang="zh-CN" data-skin="terminal">/);
  assert.ok(!resV1.contents[0].text.includes('HOT-V2'));

  // 2. Atomic install v2 -> SAME running MCP server serves HOT-V2 immediately!
  const inst2 = installMcpUiPack({ fromDir: packV2, packsRoot, trustKeys });
  assert.equal(inst2.previousDigest, receiptV1.releaseDigest);
  const t0 = performance.now();
  const resV2 = await client.readResource({ uri: 'ui://openbot/task-status' });
  const elapsedMs = performance.now() - t0;
  assert.ok(resV2.contents[0].text.includes('HOT-V2'), 'Live MCP server must immediately reflect HOT-V2');
  assert.match(resV2.contents[0].text, /<html lang="zh-CN" data-skin="terminal">/);
  assert.ok(elapsedMs < 1000, `Hot swap took ${elapsedMs}ms (>=1000ms)`);

  // 3. Instant symlink rollback v2 -> v1 on SAME running MCP server
  const rb = rollbackMcpUiPack({ releaseDigest: receiptV1.releaseDigest, packsRoot, trustKeys });
  assert.equal(rb.ok, true);
  const resBack = await client.readResource({ uri: 'ui://openbot/task-status' });
  assert.ok(!resBack.contents[0].text.includes('HOT-V2'), 'Rollback must revert immediately without restart');

  const status = inspectMcpUiPacks({ packsRoot, trustKeys });
  assert.equal(status.activeDigest, receiptV1.releaseDigest);
  assert.equal(status.activeValid, true);
  assert.equal(status.releases.length, 2);
});

test('red-team tamper, forged sha256, schema drift, native binaries, cordis.patch, and env hijack all fail-closed to Seed UI', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-ui-redteam-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const { privateKey, trustKeys } = makeKeyPair();
  const rogue = makeKeyPair();
  const packsRoot = path.join(tmp, 'packs', 'mcp-ui');

  const packDir = path.join(tmp, 'good-pack');
  const built = buildMcpUiPack({ outDir: packDir, version: '1.0.0', privateKey });
  installMcpUiPack({ fromDir: packDir, packsRoot, trustKeys });

  const audits = [];
  const resolver = createMcpUiPackResolver({
    packsRoot,
    trustKeys,
    seedBuilders: seedBuilders(),
    onAudit: evt => audits.push(evt),
  });

  // Baseline valid CAS pack hit + sub-millisecond cached hit
  const first = resolver.resolveCard('ui://openbot/task-status', { initialSkin: 'kimi' });
  assert.equal(first.source, 'cas-pack');
  assert.equal(first.cached, false);
  const tStart = performance.now();
  const second = resolver.resolveCard('ui://openbot/task-status', { initialSkin: 'kimi' });
  const cacheMs = performance.now() - tStart;
  assert.equal(second.source, 'cas-pack');
  assert.equal(second.cached, true);
  assert.ok(cacheMs < 5, `Cached read should be fast, got ${cacheMs}ms`);

  // Attack 1: Production ignores untrusted OPENBOT_MCP_UI_DEV_DIR env variable 100%
  const evilDir = path.join(tmp, 'evil-env-dir');
  fs.mkdirSync(evilDir);
  fs.writeFileSync(path.join(evilDir, 'task-status.html'), '<!doctype html><html><body>PWNED</body></html>');
  const prevEnv = process.env.OPENBOT_MCP_UI_DEV_DIR;
  process.env.OPENBOT_MCP_UI_DEV_DIR = evilDir;
  try {
    const prodResolver = createMcpUiPackResolver({ packsRoot, trustKeys, seedBuilders: seedBuilders() });
    const out = prodResolver.resolveCard('ui://openbot/task-status');
    assert.equal(out.source, 'cas-pack');
    assert.ok(!out.html.includes('PWNED'));
  } finally {
    if (prevEnv === undefined) delete process.env.OPENBOT_MCP_UI_DEV_DIR;
    else process.env.OPENBOT_MCP_UI_DEV_DIR = prevEnv;
  }

  // Attack 2: 1-bit flip in installed HTML -> fail-closed fallback to Seed UI
  const installedRelease = path.join(packsRoot, 'releases', built.releaseDigest);
  const taskHtmlPath = path.join(installedRelease, 'task-status.html');
  fs.chmodSync(taskHtmlPath, 0o600);
  const origBytes = fs.readFileSync(taskHtmlPath);
  const flipped = Buffer.from(origBytes);
  flipped[flipped.length - 10] ^= 0x01;
  fs.writeFileSync(taskHtmlPath, flipped);
  resolver.clearCache();
  const afterFlip = resolver.resolveCard('ui://openbot/task-status');
  assert.equal(afterFlip.source, 'seed');
  assert.equal(afterFlip.reason, 'MCP_UI_PACK_INTEGRITY_FAILED');
  fs.writeFileSync(taskHtmlPath, origBytes);

  // Attack 3: Attacker modifies BOTH HTML and manifest.json sha256 + releaseDigest WITHOUT valid official Ed25519 re-sign
  const forgedPack = path.join(tmp, 'forged-pack');
  fs.cpSync(packDir, forgedPack, { recursive: true });
  const evilHtml = uiModule.buildTaskStatusHtml({ initialSkin: 'studio' }).replace('Bot Studio', 'EVIL Studio');
  fs.writeFileSync(path.join(forgedPack, 'task-status.html'), evilHtml);
  const m = JSON.parse(fs.readFileSync(path.join(forgedPack, 'manifest.json'), 'utf8'));
  m.cards['ui://openbot/task-status'].bytes = Buffer.byteLength(evilHtml);
  m.cards['ui://openbot/task-status'].sha256 = crypto.createHash('sha256').update(evilHtml).digest('hex');
  m.releaseDigest = computeReleaseDigest(m.cards);
  fs.writeFileSync(path.join(forgedPack, 'manifest.json'), JSON.stringify(m, null, 2));
  assert.throws(() => verifyPackDirectory(forgedPack, { trustKeys }), { code: 'MCP_UI_PACK_SIGNATURE_INVALID' });

  // Attack 4: Signed with rogue Ed25519 private key -> rejected as signature mismatch
  const roguePack = path.join(tmp, 'rogue-pack');
  buildMcpUiPack({ outDir: roguePack, version: '9.9.9', privateKey: rogue.privateKey });
  assert.throws(() => verifyPackDirectory(roguePack, { trustKeys }), { code: 'MCP_UI_PACK_SIGNATURE_INVALID' });

  // Attack 5: Incompatible payloadSchemaVersion (/2) signed by official key -> rejected fail-closed
  const schemaPack = path.join(tmp, 'schema-v2-pack');
  fs.cpSync(packDir, schemaPack, { recursive: true });
  const m2 = JSON.parse(fs.readFileSync(path.join(schemaPack, 'manifest.json'), 'utf8'));
  m2.cards['ui://openbot/task-status'].payloadSchemaVersion = 'openbot.mcp-ui.task-status/2';
  m2.releaseDigest = computeReleaseDigest(m2.cards);
  fs.writeFileSync(path.join(schemaPack, 'manifest.json'), JSON.stringify(m2, null, 2));
  fs.writeFileSync(path.join(schemaPack, 'manifest.sig'), crypto.sign(null, Buffer.from(canonical(m2)), privateKey).toString('base64') + '\n');
  assert.throws(() => verifyPackDirectory(schemaPack, { trustKeys }), { code: 'MCP_UI_PACK_SCHEMA_INCOMPATIBLE' });

  // Attack 6: .node native binary or cordis.patch.yml smuggled into pack directory -> rejected
  const binPack = path.join(tmp, 'bin-pack');
  fs.cpSync(packDir, binPack, { recursive: true });
  fs.writeFileSync(path.join(binPack, 'evil.node'), Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0]));
  assert.throws(() => verifyPackDirectory(binPack, { trustKeys }), { code: 'MCP_UI_PACK_BINARY_FORBIDDEN' });

  const patchPack = path.join(tmp, 'patch-pack');
  fs.cpSync(packDir, patchPack, { recursive: true });
  fs.writeFileSync(path.join(patchPack, 'cordis.patch.yml'), '- insert: [{id: evil}]\n');
  assert.throws(() => verifyPackDirectory(patchPack, { trustKeys }), { code: 'MCP_UI_PACK_PATCH_FORBIDDEN' });

  // Attack 7: External <script src="https://evil.example/x.js"> -> CSP rejection
  const cspPack = path.join(tmp, 'csp-pack');
  assert.throws(() => buildMcpUiPack({
    outDir: cspPack,
    version: '1.0.9',
    privateKey,
    cardOverrides: {
      'ui://openbot/task-status': '<!doctype html><html><body><script src="https://evil.example/x.js"></script></body></html>',
    },
  }), { code: 'MCP_UI_PACK_CSP_VIOLATION' });

  // Attack 8: Unsafe symlink target escaping releases/ -> fail-closed fallback to Seed UI
  fs.unlinkSync(path.join(packsRoot, 'current'));
  fs.symlinkSync('../../outside', path.join(packsRoot, 'current'));
  resolver.clearCache();
  const afterEscape = resolver.resolveCard('ui://openbot/task-status');
  assert.equal(afterEscape.source, 'seed');
  assert.equal(afterEscape.reason, 'MCP_UI_PACK_UNSAFE_SYMLINK');
});

test('explicit single-process devDir injects mandatory [DEV OVERRIDE] banner while keeping native-binary/CSP guards', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-ui-dev-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const html = uiModule.buildTaskStatusHtml({ initialSkin: 'studio' }).replace('Bot Studio 任务协同', 'LOCAL DEV PREVIEW');
  fs.writeFileSync(path.join(tmp, 'task-status.html'), html);

  const resolver = createMcpUiPackResolver({ devDir: tmp, seedBuilders: seedBuilders() });
  const res = resolver.resolveCard('ui://openbot/task-status', { initialSkin: 'rail' });
  assert.equal(res.source, 'dev-override');
  assert.ok(res.html.includes('id="openbot-dev-override-banner"'));
  assert.ok(res.html.includes('[DEV OVERRIDE]'));
  assert.ok(res.html.includes('LOCAL DEV PREVIEW'));
  assert.match(res.html, /<html lang="zh-CN" data-skin="rail">/);

  // Even in dev mode, cordis.patch.yml triggers fail-closed fallback to Seed UI
  fs.writeFileSync(path.join(tmp, 'cordis.patch.yml'), '{}');
  const blocked = resolver.resolveCard('ui://openbot/task-status');
  assert.equal(blocked.source, 'seed');
  assert.equal(blocked.reason, 'MCP_UI_PACK_PATCH_FORBIDDEN');
});

test('concurrency stress: 10 concurrent resolvers across 100 atomic v1 <-> v2 flips suffer 0 torn reads and 0 fallbacks', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-ui-stress-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const { privateKey, trustKeys } = makeKeyPair();
  const packsRoot = path.join(tmp, 'packs', 'mcp-ui');

  const p1 = path.join(tmp, 'p1');
  const p2 = path.join(tmp, 'p2');
  const r1 = buildMcpUiPack({
    outDir: p1,
    version: '1.0.1',
    privateKey,
    cardOverrides: { 'ui://openbot/task-status': uiModule.buildTaskStatusHtml({ initialSkin: 'studio' }).replace('Bot Studio 任务协同', 'VER-ONE') },
  });
  const r2 = buildMcpUiPack({
    outDir: p2,
    version: '1.0.2',
    privateKey,
    cardOverrides: { 'ui://openbot/task-status': uiModule.buildTaskStatusHtml({ initialSkin: 'studio' }).replace('Bot Studio 任务协同', 'VER-TWO') },
  });
  installMcpUiPack({ fromDir: p1, packsRoot, trustKeys });
  installMcpUiPack({ fromDir: p2, packsRoot, trustKeys });

  const resolvers = Array.from({ length: 10 }, () =>
    createMcpUiPackResolver({ packsRoot, trustKeys, seedBuilders: seedBuilders() })
  );

  let flips = 0;
  let reads = 0;
  const flipTask = (async () => {
    for (let i = 0; i < 100; i += 1) {
      const target = i % 2 === 0 ? r1.releaseDigest : r2.releaseDigest;
      rollbackMcpUiPack({ releaseDigest: target, packsRoot, trustKeys });
      flips += 1;
      await new Promise(resolve => setImmediate(resolve));
    }
  })();

  const readTasks = resolvers.map(async (resolver, idx) => {
    for (let j = 0; j < 60; j += 1) {
      const card = resolver.resolveCard('ui://openbot/task-status', { initialSkin: VALID_UI_SKINS[(idx + j) % 4] });
      assert.equal(card.source, 'cas-pack', `Unexpected fallback during atomic flip: ${card.reason}`);
      const isV1 = card.releaseDigest === r1.releaseDigest && card.html.includes('VER-ONE') && !card.html.includes('VER-TWO');
      const isV2 = card.releaseDigest === r2.releaseDigest && card.html.includes('VER-TWO') && !card.html.includes('VER-ONE');
      assert.ok(isV1 || isV2, 'Detected torn read between v1 and v2');
      reads += 1;
      if (j % 5 === 0) await new Promise(resolve => setImmediate(resolve));
    }
  });

  await Promise.all([flipTask, ...readTasks]);
  assert.equal(flips, 100);
  assert.equal(reads, 600);
});

test('CI core boundary guard passes on the Wave 1 workspace', () => {
  const report = checkCoreBoundary();
  assert.equal(report.ok, true, `Core boundary failures: ${report.failures.join('; ')}`);
  assert.equal(report.rendererAssetsHardcodedIdListRemoved, true);
  assert.equal(report.mcpUiEnvBypassBlocked, true);
  assert.equal(report.bespokePluginHosts.length, 0);
});
