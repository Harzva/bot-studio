#!/usr/bin/env node
'use strict';

// Wave 1 + Wave 2 + Wave 3 CI Core Boundary Anti-Cheat Guard.
// Enforces all architectural invariants agreed in the Bot Studio Core vs Plugin Market blueprint:
// 1. main.js byte-size ratchet ceiling (Wave 2 Part B lock <= 614,400 bytes / 600 KB);
// 2. preload.js export surface ceiling (<= 53,641 bytes) + 4-gate pluginBridge exposure;
// 3. src/desktop-plugin-*-host.js bespoke host count === 0 (unified into desktop-plugin-generic-host.js);
// 4. Renderer-asset trust generalization & McpUiPackResolver prod security invariants;
// 5. Wave 2 CAS substrate, PluginSlotBus, Node ABI preflight, signed-only Git guard, 4-gate pluginBridge & 4 business adapters;
// 6. Wave 3 0 non-empty cordis.patch.yml repo-wide, CORDIS_PATCH_FORBIDDEN hard guard, HOST_API_VERSION === '1.2.0',
//    and L3 <iframe sandbox="allow-scripts"> (strictly forbidding allow-same-origin).
const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const MAIN_JS_MAX_BYTES = 614400; // Strictly <= 600 KB (Wave 2 Part B ratchet)
const PRELOAD_JS_MAX_BYTES = 53641;
const EXPECTED_HOST_API_VERSION = '1.2.0';
const GENERIC_PLUGIN_HOST = 'src/desktop-plugin-generic-host.js';
const LEGACY_BESPOKE_HOSTS = Object.freeze([]); // Driven to 0 in Wave 2 Part B

function isNonEmptyCordisPatchContent(raw) {
  const stripped = String(raw || '')
    .split(/\r?\n/)
    .map(line => line.replace(/#.*$/, '').trim())
    .filter(Boolean)
    .join('\n')
    .trim();
  return stripped !== '' && stripped !== '{}' && stripped !== '[]' && stripped !== '---';
}

function findNonEmptyCordisPatches(repoRoot) {
  const results = [];
  const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'out', '.cache']);

  function walk(dir, relPrefix) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name)) continue;
        walk(abs, rel);
      } else if (ent.isFile() && ent.name.toLowerCase() === 'cordis.patch.yml') {
        const content = fs.readFileSync(abs, 'utf8');
        if (isNonEmptyCordisPatchContent(content)) {
          results.push(rel);
        }
      }
    }
  }

  walk(repoRoot, '');
  return results.sort();
}

function checkCoreBoundary(repoRoot = REPO_ROOT) {
  const failures = [];
  const mainStat = fs.statSync(path.join(repoRoot, 'main.js'));
  const preloadStat = fs.statSync(path.join(repoRoot, 'preload.js'));

  if (mainStat.size > MAIN_JS_MAX_BYTES) {
    failures.push(`main.js grew beyond Wave 2 Part B 600 KB ceiling: ${mainStat.size} > ${MAIN_JS_MAX_BYTES} bytes`);
  }
  if (preloadStat.size > PRELOAD_JS_MAX_BYTES) {
    failures.push(`preload.js grew beyond freeze ceiling: ${preloadStat.size} > ${PRELOAD_JS_MAX_BYTES} bytes`);
  }

  const srcDir = path.join(repoRoot, 'src');
  const genericHostPresent = fs.existsSync(path.join(repoRoot, GENERIC_PLUGIN_HOST));
  if (!genericHostPresent) {
    failures.push(`Missing unified generic plugin host: ${GENERIC_PLUGIN_HOST}`);
  }
  const bespokeHosts = fs.readdirSync(srcDir)
    .filter(name => /^desktop-plugin-.+-host\.js$/.test(name))
    .map(name => `src/${name}`)
    .filter(rel => rel !== GENERIC_PLUGIN_HOST)
    .sort();
  if (bespokeHosts.length > 0) {
    failures.push(`Bespoke desktop-plugin-*-host.js files must be 0 (use ${GENERIC_PLUGIN_HOST}): ${bespokeHosts.join(', ')}`);
  }

  const rendererAssetsCode = fs.readFileSync(path.join(srcDir, 'desktop-plugin-renderer-assets.js'), 'utf8');
  if (/RENDERER_ASSET_IDS\.includes/.test(rendererAssetsCode)) {
    failures.push('src/desktop-plugin-renderer-assets.js still hardcodes RENDERER_ASSET_IDS.includes');
  }

  const resolverCode = fs.readFileSync(path.join(srcDir, 'mcp-ui-pack-resolver.js'), 'utf8');
  const mcpServerCode = fs.readFileSync(path.join(srcDir, 'cli-bridge-mcp.js'), 'utf8');
  for (const [file, code] of [['src/mcp-ui-pack-resolver.js', resolverCode], ['src/cli-bridge-mcp.js', mcpServerCode]]) {
    if (/process\.env\.OPENBOT_MCP_UI_DEV_DIR/.test(code)) {
      failures.push(`${file} must never honor process.env.OPENBOT_MCP_UI_DEV_DIR in production`);
    }
  }
  if (!resolverCode.includes('crypto.verify(') || !resolverCode.includes('cordis.patch.yml') || !resolverCode.includes('FORBIDDEN_EXTENSIONS')) {
    failures.push('src/mcp-ui-pack-resolver.js missing required Ed25519 / cordis.patch / native-binary guards');
  }

  const substratePath = path.join(srcDir, 'unified-cas-pack-substrate.js');
  const slotBusPath = path.join(srcDir, 'plugin-slot-bus.js');
  const bridgeGatePath = path.join(srcDir, 'desktop-plugin-bridge-gate.js');
  const adaptersIndexPath = path.join(srcDir, 'plugin-adapters', 'index.js');
  const pluginHostsDomainPath = path.join(srcDir, 'main-domains', 'plugin-hosts.js');
  const gitAdapterCode = fs.readFileSync(path.join(srcDir, 'agent-plugin-git.cjs'), 'utf8');
  const optionalPacksCode = fs.readFileSync(path.join(srcDir, 'optional-runtime-packs.js'), 'utf8');
  const preloadCode = fs.readFileSync(path.join(repoRoot, 'preload.js'), 'utf8');
  const bridgeGateCode = fs.existsSync(bridgeGatePath) ? fs.readFileSync(bridgeGatePath, 'utf8') : '';
  const pluginHostsDomainCode = fs.existsSync(pluginHostsDomainPath) ? fs.readFileSync(pluginHostsDomainPath, 'utf8') : '';

  const pluginBridgeFourGatesPresent = Boolean(
    bridgeGateCode &&
    bridgeGateCode.includes('PLUGIN_RPC_METHOD_DENIED') &&
    bridgeGateCode.includes('PLUGIN_RPC_SCHEMA_INVALID') &&
    bridgeGateCode.includes('PLUGIN_RPC_SOURCE_UNAUTHORIZED') &&
    bridgeGateCode.includes('PLUGIN_RPC_L3_FORBIDDEN') &&
    preloadCode.includes('openbotPluginBridge') &&
    preloadCode.includes('pluginBridge')
  );
  const builtinBusinessAdaptersPresent = Boolean(
    fs.existsSync(adaptersIndexPath) &&
    fs.existsSync(path.join(srcDir, 'plugin-adapters', 'n8n-workflows-adapter.js')) &&
    fs.existsSync(path.join(srcDir, 'plugin-adapters', 'skill-center-adapter.js')) &&
    fs.existsSync(path.join(srcDir, 'plugin-adapters', 'bot-health-views-adapter.js')) &&
    fs.existsSync(path.join(srcDir, 'plugin-adapters', 'reflection-class-skill-adapter.js'))
  );
  const mainDomainsPluginSeamWired = Boolean(
    pluginHostsDomainCode &&
    pluginHostsDomainCode.includes('desktop-plugin-generic-host') &&
    pluginHostsDomainCode.includes('desktop-plugin-bridge-gate') &&
    pluginHostsDomainCode.includes('plugin-adapters') &&
    !/desktop-plugin-(?:algorithm|botbar|capture|computer|n8n)-host/.test(pluginHostsDomainCode)
  );

  const wave2Checks = {
    unifiedCasSubstratePresent: fs.existsSync(substratePath),
    pluginSlotBusPresent: fs.existsSync(slotBusPath),
    nativeAbiPreflightPresent: optionalPacksCode.includes('checkNativeRuntimeAbiCompatibility'),
    unsignedGitProdGuardPresent: gitAdapterCode.includes('PLUGIN_GIT_UNSIGNED_BLOCKED'),
    genericPluginHostPresent: genericHostPresent,
    bespokePluginHostsEliminated: bespokeHosts.length === 0,
    pluginBridgeFourGatesPresent,
    builtinBusinessAdaptersPresent,
    mainDomainsPluginSeamWired,
  };
  for (const [k, ok] of Object.entries(wave2Checks)) {
    if (!ok) failures.push(`Wave 2 invariant missing: ${k}`);
  }

  // Wave 3 checks: 0 non-empty cordis.patch.yml, CORDIS_PATCH_FORBIDDEN, HOST_API_VERSION 1.2.0, L3 sandboxed-slot-host
  const nonEmptyCordisPatches = findNonEmptyCordisPatches(repoRoot);
  if (nonEmptyCordisPatches.length > 0) {
    failures.push(`Non-empty cordis.patch.yml files forbidden: ${nonEmptyCordisPatches.join(', ')}`);
  }

  const contractPath = path.join(srcDir, 'desktop-plugin-contract.js');
  const contractCode = fs.readFileSync(contractPath, 'utf8');
  const substrateCode = fs.existsSync(substratePath) ? fs.readFileSync(substratePath, 'utf8') : '';
  const contractMod = require(contractPath);
  const hostApiVersion = contractMod.HOST_API_VERSION;
  const hostApiVersion120 = hostApiVersion === EXPECTED_HOST_API_VERSION;
  if (!hostApiVersion120) {
    failures.push(`HOST_API_VERSION must be ${EXPECTED_HOST_API_VERSION}, got ${String(hostApiVersion)}`);
  }

  const cordisPatchForbiddenEnforced = Boolean(
    contractCode.includes('CORDIS_PATCH_FORBIDDEN') &&
    substrateCode.includes('CORDIS_PATCH_FORBIDDEN')
  );

  const slotHostPath = path.join(srcDir, 'sandboxed-slot-host.js');
  const slotBridgePath = path.join(srcDir, 'sandboxed-slot-bridge.js');
  const devCliPath = path.join(repoRoot, 'scripts', 'plugin-dev-cli.js');
  let l3SandboxHardened = false;
  if (fs.existsSync(slotHostPath) && fs.existsSync(slotBridgePath)) {
    const slotHostMod = require(slotHostPath);
    let rejectsSameOrigin = false;
    try {
      slotHostMod.validateSandboxAttribute('allow-scripts allow-same-origin');
    } catch (err) {
      rejectsSameOrigin = err?.code === 'SANDBOX_ATTRIBUTE_FORBIDDEN';
    }
    l3SandboxHardened = Boolean(
      slotHostMod.REQUIRED_IFRAME_SANDBOX === 'allow-scripts' &&
      Array.isArray(slotHostMod.FORBIDDEN_SANDBOX_FLAGS) &&
      slotHostMod.FORBIDDEN_SANDBOX_FLAGS.includes('allow-same-origin') &&
      rejectsSameOrigin &&
      typeof slotHostMod.STRICT_SLOT_CSP === 'string' &&
      slotHostMod.STRICT_SLOT_CSP.includes("default-src 'none'")
    );
  }

  const wave3Checks = {
    zeroNonEmptyCordisPatches: nonEmptyCordisPatches.length === 0,
    cordisPatchForbiddenEnforced,
    hostApiVersion120,
    l3SandboxHardened,
    pluginDevCliPresent: fs.existsSync(devCliPath),
  };
  for (const [k, ok] of Object.entries(wave3Checks)) {
    if (!ok) failures.push(`Wave 3 invariant missing: ${k}`);
  }

  return {
    ok: failures.length === 0,
    mainJsBytes: mainStat.size,
    mainJsCeiling: MAIN_JS_MAX_BYTES,
    preloadJsBytes: preloadStat.size,
    preloadJsCeiling: PRELOAD_JS_MAX_BYTES,
    bespokePluginHosts: bespokeHosts,
    genericPluginHost: GENERIC_PLUGIN_HOST,
    hostApiVersion,
    nonEmptyCordisPatches,
    rendererAssetsHardcodedIdListRemoved: !/RENDERER_ASSET_IDS\.includes/.test(rendererAssetsCode),
    mcpUiEnvBypassBlocked: !/process\.env\.OPENBOT_MCP_UI_DEV_DIR/.test(resolverCode + mcpServerCode),
    wave2Checks,
    wave3Checks,
    failures,
  };
}

if (require.main === module) {
  const report = checkCoreBoundary();
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  if (!report.ok) process.exit(1);
}

module.exports = {
  checkCoreBoundary,
  findNonEmptyCordisPatches,
  MAIN_JS_MAX_BYTES,
  PRELOAD_JS_MAX_BYTES,
  EXPECTED_HOST_API_VERSION,
  GENERIC_PLUGIN_HOST,
  LEGACY_BESPOKE_HOSTS,
};
