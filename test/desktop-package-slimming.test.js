'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const {
  SLIMMING_RECEIPT,
  SLIMMING_SCHEMA,
  REQUIRED_CORE_PACKAGES,
  isOmittedPackage,
  isRequiredCorePackage,
  packageHasTsRuntimeEntrypoint,
  trimSlimmedPayload,
  validateSlimmingReceipt,
  verifySlimmedDistribution,
  pruneDesktopPayload,
} = require('../src/desktop-package-policy');
const { productionFingerprint } = require('../scripts/build-manifest');
const { verifyPackagedApp } = require('../scripts/release-check');
const { DSH_VERSION, DSH_RUNTIME_VERSION } = require('../src/dsh-core-compat');

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function put(root, rel, content = '// fixture\n', mode) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  if (mode !== undefined) fs.chmodSync(file, mode);
  return file;
}

function makeLockPkg(name, version = '1.0.0', { optional = false, dev = false } = {}) {
  return {
    version,
    integrity: 'sha512-' + Buffer.from(name + '@' + version).toString('base64'),
    ...(optional ? { optional: true } : {}),
    ...(dev ? { dev: true } : {}),
  };
}

function buildSlimmingFixture(root) {
  const packages = { '': { name: 'openbot', version: '1.0.33' } };
  const addPkg = (lockKey, pkgJson, files, lockOpts = {}) => {
    const version = pkgJson.version || '1.0.0';
    packages[lockKey] = makeLockPkg(pkgJson.name, version, lockOpts);
    put(root, lockKey + '/package.json', JSON.stringify({ version, ...pkgJson }, null, 2));
    for (const [rel, body] of Object.entries(files)) {
      put(root, lockKey + '/' + rel, body);
    }
  };

  // 1. Compiled package with maps, dts, unreferenced ts/tsx, docs, tests, license
  addPkg('node_modules/compiled-pkg', {
    name: 'compiled-pkg',
    version: '2.0.0',
    main: './dist/index.js',
    types: './dist/index.d.ts',
    exports: { '.': { types: './dist/index.d.ts', default: './dist/index.js' } },
  }, {
    'dist/index.js': 'module.exports = { ok: true };\n',
    'dist/index.js.map': '{"version":3,"mappings":"AAAA"}',
    'dist/index.d.ts': 'export declare const ok: boolean;\n',
    'dist/extra.d.mts': 'export declare const x: number;\n',
    'dist/extra.d.cts': 'export declare const y: string;\n',
    'src/index.ts': 'export const ok: boolean = true;\n',
    'src/widget.tsx': 'export const Widget = () => null;\n',
    'README.md': '# Compiled\n',
    'README.zh.md': '# 说明\n',
    'CHANGELOG.md': '## 2.0.0\n',
    'LICENSE': 'MIT\n',
    'docs/guide.md': '# Guide\n',
    'test/unit.test.js': 'throw new Error("test only");\n',
  });

  // 2. Package whose main/exports points to .ts (MUST preserve .ts/.tsx!)
  addPkg('node_modules/ts-runtime-pkg', {
    name: 'ts-runtime-pkg',
    version: '1.2.0',
    main: './src/index.ts',
    exports: { '.': { import: './src/index.ts', types: './dist/index.d.ts' } },
  }, {
    'src/index.ts': 'export const runtime = 1;\n',
    'src/helper.tsx': 'export const Helper = () => null;\n',
    'dist/index.d.ts': 'export declare const runtime: number;\n',
    'dist/index.js.map': '{"version":3}',
    'README.md': '# TS runtime\n',
  });

  // 3. Package whose bin points to .ts (MUST preserve .ts!)
  addPkg('node_modules/ts-bin-pkg', {
    name: 'ts-bin-pkg',
    version: '1.0.0',
    bin: { mycli: './bin/cli.ts' },
  }, {
    'bin/cli.ts': '#!/usr/bin/env node\nconsole.log("ok");\n',
    'README.md': '# CLI\n',
  });

  // 4. yaml-like package with dist/doc/ runtime JS (MUST preserve dist/doc!)
  addPkg('node_modules/yaml-fixture', {
    name: 'yaml-fixture',
    version: '2.5.0',
    main: './dist/index.js',
  }, {
    'dist/index.js': 'module.exports = require("./doc/Document.js");\n',
    'dist/doc/Document.js': 'exports.Document = class {};\n',
    'browser/dist/doc/Document.js': 'export class Document {}\n',
    'docs/api.md': '# API\n',
  });

  // 5. Nested zod-like package with @zod/source non-runtime condition
  addPkg('node_modules/compiled-pkg/node_modules/zod-fixture', {
    name: 'zod-fixture',
    version: '4.0.0',
    main: './index.cjs',
    exports: {
      '.': {
        '@zod/source': './src/index.ts',
        types: './index.d.cts',
        import: './index.js',
        require: './index.cjs',
      },
    },
  }, {
    'index.js': 'export const z = {};\n',
    'index.cjs': 'exports.z = {};\n',
    'index.d.cts': 'export declare const z: {};\n',
    'src/index.ts': 'export const z = {};\n',
    'src/v4/tests/smoke.test.ts': 'test();\n',
  });

  // 6. Optional runtime pack packages (omitted from desktop bundle for on-demand Market install)
  addPkg('node_modules/@trycua/cua-driver', {
    name: '@trycua/cua-driver',
    version: '0.38.0',
    main: 'dist/index.js',
  }, {
    'dist/index.js': 'export const cua = true;\n',
    'dist/index.d.ts': 'export declare const cua: boolean;\n',
    'README.md': '# CUA\n',
  });
  addPkg('node_modules/@trycua/cua-driver-darwin-arm64', {
    name: '@trycua/cua-driver-darwin-arm64',
    version: '0.38.0',
  }, { 'libcua_driver_sdk.dylib': 'stub-dylib' }, { optional: true });
  addPkg('node_modules/@ubjs/core', { name: '@ubjs/core', version: '0.31.0-3' }, { 'dist/index.js': 'module.exports = {};\n' });
  addPkg('node_modules/@ubjs/node', { name: '@ubjs/node', version: '0.31.0-3' }, { 'dist/index.js': 'module.exports = {};\n' });
  addPkg('node_modules/sherpa-onnx-node', { name: 'sherpa-onnx-node', version: '1.13.8' }, { 'index.js': 'module.exports = {};\n' });
  addPkg('node_modules/sherpa-onnx-darwin-arm64', { name: 'sherpa-onnx-darwin-arm64', version: '1.13.8' }, { 'sherpa-onnx.node': 'stub-node' }, { optional: true });
  addPkg('node_modules/opusscript', { name: 'opusscript', version: '0.1.1' }, { 'index.js': 'module.exports = {};\n' });
  addPkg('node_modules/@larksuiteoapi/node-sdk', { name: '@larksuiteoapi/node-sdk', version: '1.76.0' }, { 'lib/index.js': 'module.exports = {};\n' });
  addPkg('node_modules/playwright-core', { name: 'playwright-core', version: '1.62.1' }, { 'index.js': 'module.exports = {};\n' });

  // 7. Omitted packages (including nested node_modules inside an omitted package!)
  addPkg('node_modules/@deepseek-ai/dsh-experimental-forge-bundle', {
    name: '@deepseek-ai/dsh-experimental-forge-bundle',
    version: DSH_VERSION,
  }, { 'lib/index.js': 'export default {};\n', 'docs/forge.md': '# Forge\n' });
  addPkg('node_modules/@deepseek-ai/dsh-experimental-forge-bundle/node_modules/nested-unused', {
    name: 'nested-unused',
    version: '1.0.0',
  }, { 'index.js': 'module.exports = 1;\n' });
  addPkg('node_modules/@deepseek-ai/dsh-client-ui-chat', {
    name: '@deepseek-ai/dsh-client-ui-chat',
    version: DSH_VERSION,
  }, { 'lib/client.js': 'export {};\n' });
  addPkg('node_modules/@deepseek-ai/dsh-web-frontend', {
    name: '@deepseek-ai/dsh-web-frontend',
    version: DSH_VERSION,
  }, { 'dist/index.html': '<html></html>\n' });
  addPkg('node_modules/@deepseek-ai/dsh-otel', {
    name: '@deepseek-ai/dsh-otel',
    version: DSH_VERSION,
  }, { 'lib/index.js': 'export {};\n' });
  addPkg('node_modules/@opentelemetry/api', {
    name: '@opentelemetry/api',
    version: '1.9.1',
  }, { 'build/index.js': 'exports.trace = {};\n' });
  addPkg('node_modules/@deepseek-ai/dsh-attachment-local', {
    name: '@deepseek-ai/dsh-attachment-local',
    version: DSH_VERSION,
  }, { 'lib/index.js': 'export {};\n' });
  addPkg('node_modules/sharp', {
    name: 'sharp',
    version: '0.35.5',
  }, { 'lib/index.js': 'module.exports = {};\n' });
  addPkg('node_modules/@img/sharp-darwin-arm64', {
    name: '@img/sharp-darwin-arm64',
    version: '0.35.5',
  }, { 'lib/sharp.node': 'binary-stub' }, { optional: true });

  // 8. Required runtime cores (ALL must be strictly preserved!)
  for (const core of REQUIRED_CORE_PACKAGES) {
    const files = {};
    if (core === '@openbot/bot-agent-runtime') {
      files['src/index.js'] = 'export const RUNTIME_VERSION = "0.6.0";\n';
      files['src/sdk-profile.js'] = 'export {};\n';
      files['src/runner.js'] = 'export async function runDshProfile() {}\n';
      files['plugins/host-bridge.js'] = 'export const bridge = true;\n';
      files['docs/DSH-LICENSE'] = 'MIT License\n';
      files['docs/guide.md'] = '# Strippable guide\n';
    } else if (core === '@deepseek-ai/dsh') {
      files['lib/bin.js'] = 'console.log("dsh");\n';
      files['lib/profile-boot.js'] = 'export function runProfile() {}\n';
      files['lib/bin.js.map'] = '{"version":3}';
      files['docs/cli.md'] = '# CLI\n';
    } else if (core === '@deepseek-ai/dsh-sdk-client') {
      files['lib/index.js'] = 'export class DeepSeekHarness {}\n';
      files['lib/types/index.d.ts'] = 'export declare class DeepSeekHarness {}\n';
    } else if (core === '@deepseek-ai/dsh-sdk-minimal') {
      files['cordis.patch.yml'] = '[]\n';
      files['lib/index.js'] = 'export {};\n';
    } else {
      files['lib/index.js'] = 'export {};\n';
    }
    addPkg('node_modules/' + core, { name: core, version: core === '@openbot/bot-agent-runtime' ? DSH_RUNTIME_VERSION : DSH_VERSION }, files);
  }
  addPkg('node_modules/@deepseek-ai/dsh-subagent', { name: '@deepseek-ai/dsh-subagent', version: DSH_VERSION }, { 'lib/index.js': 'export {};\n' });
  addPkg('node_modules/@deepseek-ai/dsh-agent-team', { name: '@deepseek-ai/dsh-agent-team', version: DSH_VERSION }, { 'lib/index.js': 'export {};\n' });
  addPkg('node_modules/@earendil-works/pi-agent-core', { name: '@earendil-works/pi-agent-core', version: '1.3.0' }, { 'dist/index.js': 'export {};\n' });
  addPkg('node_modules/@earendil-works/pi-ai', { name: '@earendil-works/pi-ai', version: '1.3.0' }, { 'dist/index.js': 'export {};\n' });

  const lock = { lockfileVersion: 3, packages };
  put(root, 'package-lock.json', JSON.stringify(lock, null, 2));
  return lock;
}

test('packageHasTsRuntimeEntrypoint and omitted/core safeguards classify packages accurately', () => {
  assert.equal(isOmittedPackage('@deepseek-ai/dsh-experimental-forge-bundle'), true);
  assert.equal(isOmittedPackage('@deepseek-ai/dsh-client-ui-subagent'), true);
  assert.equal(isOmittedPackage('@deepseek-ai/dsh-web-frontend'), true);
  assert.equal(isOmittedPackage('@deepseek-ai/dsh-otel'), true);
  assert.equal(isOmittedPackage('@opentelemetry/sdk-logs'), true);
  assert.equal(isOmittedPackage('@deepseek-ai/dsh-attachment-local'), true);
  assert.equal(isOmittedPackage('sharp'), true);
  assert.equal(isOmittedPackage('@img/sharp-darwin-arm64'), true);
  assert.equal(isOmittedPackage('@trycua/cua-driver'), true);
  assert.equal(isOmittedPackage('@trycua/cua-driver-darwin-arm64'), true);
  assert.equal(isOmittedPackage('@ubjs/core'), true);
  assert.equal(isOmittedPackage('@ubjs/node'), true);
  assert.equal(isOmittedPackage('sherpa-onnx-node'), true);
  assert.equal(isOmittedPackage('sherpa-onnx-darwin-arm64'), true);
  assert.equal(isOmittedPackage('opusscript'), true);
  assert.equal(isOmittedPackage('@larksuiteoapi/node-sdk'), true);
  assert.equal(isOmittedPackage('playwright-core'), true);
  assert.equal(isOmittedPackage('@deepseek-ai/dsh-subagent'), false);
  assert.equal(isOmittedPackage('@deepseek-ai/dsh-agent-team'), false);
  assert.equal(isOmittedPackage('node-bin-darwin-arm64'), false);
  assert.equal(isOmittedPackage('node-pty'), false);
  assert.equal(isOmittedPackage('@deepseek-ai/libreoffice-kit'), false);

  for (const core of REQUIRED_CORE_PACKAGES) {
    assert.equal(isRequiredCorePackage(core), true, core);
    assert.equal(isOmittedPackage(core), false, core);
  }
  assert.equal(isRequiredCorePackage('@deepseek-ai/dsh-subagent-fork-in-process'), true);
  assert.equal(isRequiredCorePackage('@deepseek-ai/dsh-agent-team'), true);

  assert.equal(packageHasTsRuntimeEntrypoint({ main: 'src/index.ts' }), true);
  assert.equal(packageHasTsRuntimeEntrypoint({ bin: { foo: './cli.ts' } }), true);
  assert.equal(packageHasTsRuntimeEntrypoint({ exports: { '.': { import: './src/entry.mts', types: './dist/entry.d.ts' } } }), true);
  assert.equal(packageHasTsRuntimeEntrypoint({
    main: './index.cjs',
    exports: { '.': { '@zod/source': './src/index.ts', types: './index.d.cts', import: './index.js', require: './index.cjs' } },
  }), false);
});

test('trimSlimmedPayload supports deterministic dryRun and strips unused artifacts without touching TS entrypoints, dist/doc, or core runtimes', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-src.slim-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const lock = buildSlimmingFixture(root);

  const dryReceipt = trimSlimmedPayload(root, { dryRun: true });
  assert.equal(dryReceipt.schema, SLIMMING_SCHEMA);
  assert.equal(dryReceipt.dryRun, true);
  assert(fs.existsSync(path.join(root, 'node_modules/compiled-pkg/dist/index.js.map')));
  assert(fs.existsSync(path.join(root, 'node_modules/sharp/lib/index.js')));
  assert(!fs.existsSync(path.join(root, SLIMMING_RECEIPT)));

  const { slimming: receipt } = pruneDesktopPayload(root);
  assert.equal(receipt.dryRun, false);
  assert.equal(receipt.strippedArtifacts.manifestSha256, dryReceipt.strippedArtifacts.manifestSha256);
  assert.equal(receipt.retainedSummary.savedBytes, dryReceipt.retainedSummary.savedBytes);
  assert.equal(receipt.retainedSummary.savedFiles, dryReceipt.retainedSummary.savedFiles);

  // Removed artifacts
  for (const gone of [
    'node_modules/compiled-pkg/dist/index.js.map',
    'node_modules/compiled-pkg/dist/index.d.ts',
    'node_modules/compiled-pkg/dist/extra.d.mts',
    'node_modules/compiled-pkg/dist/extra.d.cts',
    'node_modules/compiled-pkg/src/index.ts',
    'node_modules/compiled-pkg/src/widget.tsx',
    'node_modules/compiled-pkg/README.md',
    'node_modules/compiled-pkg/README.zh.md',
    'node_modules/compiled-pkg/CHANGELOG.md',
    'node_modules/compiled-pkg/docs/guide.md',
    'node_modules/compiled-pkg/test/unit.test.js',
    'node_modules/compiled-pkg/node_modules/zod-fixture/src/index.ts',
    'node_modules/compiled-pkg/node_modules/zod-fixture/index.d.cts',
    'node_modules/@deepseek-ai/dsh-experimental-forge-bundle',
    'node_modules/@deepseek-ai/dsh-client-ui-chat',
    'node_modules/@deepseek-ai/dsh-web-frontend',
    'node_modules/@deepseek-ai/dsh-otel',
    'node_modules/@opentelemetry/api',
    'node_modules/@deepseek-ai/dsh-attachment-local',
    'node_modules/sharp',
    'node_modules/@img/sharp-darwin-arm64',
    'node_modules/@deepseek-ai/dsh/lib/bin.js.map',
    'node_modules/@deepseek-ai/dsh/docs/cli.md',
    'node_modules/@openbot/bot-agent-runtime/docs/guide.md',
    'node_modules/@trycua/cua-driver',
    'node_modules/@trycua/cua-driver-darwin-arm64',
    'node_modules/@ubjs/core',
    'node_modules/@ubjs/node',
    'node_modules/sherpa-onnx-node',
    'node_modules/sherpa-onnx-darwin-arm64',
    'node_modules/opusscript',
    'node_modules/@larksuiteoapi/node-sdk',
    'node_modules/playwright-core',
  ]) {
    assert.equal(fs.existsSync(path.join(root, gone)), false, 'Expected stripped path absent: ' + gone);
  }

  // Strictly preserved files
  for (const kept of [
    'node_modules/compiled-pkg/dist/index.js',
    'node_modules/compiled-pkg/LICENSE',
    'node_modules/compiled-pkg/node_modules/zod-fixture/index.js',
    'node_modules/compiled-pkg/node_modules/zod-fixture/index.cjs',
    'node_modules/ts-runtime-pkg/src/index.ts',
    'node_modules/ts-runtime-pkg/src/helper.tsx',
    'node_modules/ts-bin-pkg/bin/cli.ts',
    'node_modules/yaml-fixture/dist/doc/Document.js',
    'node_modules/yaml-fixture/browser/dist/doc/Document.js',
    'node_modules/@openbot/bot-agent-runtime/src/index.js',
    'node_modules/@openbot/bot-agent-runtime/src/runner.js',
    'node_modules/@openbot/bot-agent-runtime/src/sdk-profile.js',
    'node_modules/@openbot/bot-agent-runtime/plugins/host-bridge.js',
    'node_modules/@openbot/bot-agent-runtime/docs/DSH-LICENSE',
    'node_modules/@deepseek-ai/dsh/lib/bin.js',
    'node_modules/@deepseek-ai/dsh/lib/profile-boot.js',
    'node_modules/@deepseek-ai/dsh-sdk-client/lib/index.js',
    'node_modules/@deepseek-ai/dsh-sdk-minimal/cordis.patch.yml',
    'node_modules/@deepseek-ai/dsh-subagent/lib/index.js',
    'node_modules/@deepseek-ai/dsh-agent-team/lib/index.js',
  ]) {
    assert.equal(fs.existsSync(path.join(root, kept)), true, 'Expected preserved path present: ' + kept);
  }

  assert.throws(() => trimSlimmedPayload(root), /already slimmed/);

  const manifest = productionFingerprint(root, { requireDesktopSlimming: true });
  assert.deepEqual(manifest.desktopSlimming, receipt);
  const verified = verifySlimmedDistribution(receipt, lock, manifest.productionFiles, Object.keys(manifest.productionFiles), root);
  assert.equal(verified.schema, SLIMMING_SCHEMA);
  assert.equal(verified.omittedPackages, 18);
});

test('trimSlimmedPayload and verifySlimmedDistribution enforce safety guards and reject tampering', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-src.guard-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const lock = buildSlimmingFixture(root);

  // Refuse dev checkout markers (.git / electron)
  fs.mkdirSync(path.join(root, '.git'));
  assert.throws(() => trimSlimmedPayload(root), /development checkout/);
  fs.rmSync(path.join(root, '.git'), { recursive: true });

  // Refuse symlink inside node_modules
  const sym = path.join(root, 'node_modules/compiled-pkg/evil-link.js');
  fs.symlinkSync(path.join(root, 'package-lock.json'), sym);
  assert.throws(() => trimSlimmedPayload(root), /Physical snapshot path/);
  fs.unlinkSync(sym);

  // Refuse non-openbot-src directory when mutating
  const plainDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'arbitrary-dir-')));
  t.after(() => fs.rmSync(plainDir, { recursive: true, force: true }));
  assert.throws(() => trimSlimmedPayload(plainDir), /Only a private managed source snapshot/);

  const receipt = trimSlimmedPayload(root);
  const manifest = productionFingerprint(root, { requireDesktopSlimming: true });

  // Forged omitted core must fail validation
  const forgedCore = structuredClone(receipt);
  forgedCore.omittedPackages['node_modules/@openbot/bot-agent-runtime'] = {
    version: DSH_RUNTIME_VERSION,
    integrity: lock.packages['node_modules/@openbot/bot-agent-runtime'].integrity,
    files: 1,
    bytes: 1,
    category: 'dsh-otel',
  };
  forgedCore.omittedPackages = Object.fromEntries(Object.entries(forgedCore.omittedPackages).sort(([a], [b]) => a.localeCompare(b)));
  assert.throws(() => validateSlimmingReceipt(forgedCore, lock), /required runtime core/);

  // Forged tsEntrypointPackages without .ts entrypoint in package.json must fail
  const forgedTs = structuredClone(receipt);
  forgedTs.tsEntrypointPackages = [...forgedTs.tsEntrypointPackages, 'node_modules/compiled-pkg'].sort();
  assert.throws(() => verifySlimmedDistribution(forgedTs, lock, manifest.productionFiles, [], root), /Forged tsEntrypointPackage/);

  // Leftover .map in productionFiles must fail
  const leakedMap = { ...manifest.productionFiles, 'node_modules/compiled-pkg/dist/leaked.js.map': 'a'.repeat(64) };
  assert.throws(() => verifySlimmedDistribution(receipt, lock, leakedMap, [], root), /Unstripped source\/type map/);

  // Raw receipt inside ASAR entries must fail
  assert.throws(() => verifySlimmedDistribution(receipt, lock, manifest.productionFiles, [SLIMMING_RECEIPT], root), /slimming receipt must not ship/);
});

test('desktopAsarOptions and release-check enforce physical workers/.node/.dylib while keeping non-worker sources packed', async t => {
  const asar = await import('@electron/asar');
  const { desktopAsarOptions } = await import('../scripts/package-mac.mjs');

  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-src.asar-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stage = path.join(root, 'openbot-src.stage');
  const archive = path.join(root, 'app.asar');
  const lock = buildSlimmingFixture(stage);

  const pkg = {
    name: 'openbot',
    productName: 'Bot Studio',
    version: '1.0.33',
    main: 'main.js',
    dependencies: {
      '@openbot/bot-agent-runtime': 'file:vendor/runtime.tgz',
      '@earendil-works/pi-agent-core': '1.3.0',
      '@earendil-works/pi-ai': '1.3.0',
    },
  };
  put(stage, 'package.json', JSON.stringify(pkg));
  put(stage, 'main.js', '// main\n');
  put(stage, 'src/desktop-plugin-worker.js', '// worker\n');
  put(stage, 'src/desktop-plugin-contract.js', '// contract\n');
  put(stage, 'src/non-worker-helper.js', '// packed in asar\n');
  put(stage, 'native/browser-ocr.swift', '// swift source\n');
  const ocrBin = Buffer.from('#!/bin/sh\nexit 0\n');
  put(stage, 'native/browser-ocr', ocrBin, 0o755);
  const cuaBin = Buffer.from('#!/bin/sh\nexit 0\n');
  put(stage, 'vendor/cua-driver/cua-driver', cuaBin, 0o755);
  put(stage, 'vendor/cua-driver/LICENSE.md', 'MIT\n');
  put(stage, 'vendor/dsh-superterminal-openbot/scoped-core.mjs', 'export const ok = true;\n');
  put(stage, 'vendor/dsh-superterminal-openbot/provenance.json', '{"schema":1}\n');
  put(stage, 'node_modules/compiled-pkg/native/addon.node', Buffer.from('node-addon'));
  put(stage, 'node_modules/compiled-pkg/native/libfoo.dylib', Buffer.from('dylib-bytes'));
  put(stage, 'bin/openbot', '#!/usr/bin/env node\n', 0o755);

  lock.packages['node_modules/compiled-pkg'] = makeLockPkg('compiled-pkg', '2.0.0');
  put(stage, 'package-lock.json', JSON.stringify(lock, null, 2));

  const slimming = trimSlimmedPayload(stage);
  const prod = productionFingerprint(stage, { requireDesktopSlimming: true });

  const files = {};
  for (const rel of [
    'main.js',
    'src/desktop-plugin-worker.js',
    'src/desktop-plugin-contract.js',
    'src/non-worker-helper.js',
    'native/browser-ocr.swift',
    'vendor/cua-driver/cua-driver',
    'vendor/cua-driver/LICENSE.md',
    'vendor/dsh-superterminal-openbot/scoped-core.mjs',
    'vendor/dsh-superterminal-openbot/provenance.json',
    'bin/openbot',
  ]) {
    files[rel] = sha256(fs.readFileSync(path.join(stage, rel)));
  }

  const build = {
    sourceSha256: 'fixture-source-sha',
    files,
    nativeHelpers: { 'native/browser-ocr': sha256(ocrBin) },
    ...prod,
  };
  put(stage, 'build-info.json', JSON.stringify(build));

  // Create ASAR excluding desktop-slimming.json like package-mac.mjs does
  fs.unlinkSync(path.join(stage, SLIMMING_RECEIPT));
  await asar.createPackageWithOptions(stage, archive, desktopAsarOptions);

  // Verify physical vs packed layout
  for (const unpackedPath of [
    'native/browser-ocr',
    'vendor/cua-driver/cua-driver',
    'vendor/dsh-superterminal-openbot/scoped-core.mjs',
    'src/desktop-plugin-worker.js',
    'src/desktop-plugin-contract.js',
    'node_modules/compiled-pkg/native/addon.node',
    'node_modules/compiled-pkg/native/libfoo.dylib',
    'bin/openbot',
  ]) {
    assert.equal(Boolean(asar.statFile(archive, unpackedPath).unpacked), true, 'Expected unpacked: ' + unpackedPath);
  }
  for (const packedPath of [
    'native/browser-ocr.swift',
    'vendor/cua-driver/LICENSE.md',
    'vendor/dsh-superterminal-openbot/provenance.json',
    'src/non-worker-helper.js',
  ]) {
    assert.equal(Boolean(asar.statFile(archive, packedPath).unpacked), false, 'Expected packed inside ASAR: ' + packedPath);
  }

  const verified = verifyPackagedApp(asar, archive, build, pkg, lock);
  assert.equal(verified.dshRuntime.unpacked, true);
  assert.equal(verified.desktopSlimming.omittedPackages, 18);

  // Mutating unpacked cua-driver fails release-check
  const physicalCua = path.join(archive + '.unpacked', 'vendor/cua-driver/cua-driver');
  fs.chmodSync(physicalCua, 0o644);
  assert.throws(() => verifyPackagedApp(asar, archive, build, pkg, lock), /EACCES/);
  fs.chmodSync(physicalCua, 0o755);

  // Replacing unpacked .dylib with symlink fails release-check
  const physicalDylib = path.join(archive + '.unpacked', 'node_modules/compiled-pkg/native/libfoo.dylib');
  fs.renameSync(physicalDylib, physicalDylib + '.orig');
  fs.symlinkSync(physicalDylib + '.orig', physicalDylib);
  assert.throws(() => verifyPackagedApp(asar, archive, build, pkg, lock), /physical regular file|Native binary/);
});
