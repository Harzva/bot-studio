#!/usr/bin/env node
'use strict';

// Bot Studio Wave 3 Local Third-Party Sandboxed Plugin Developer CLI.
// Commands:
//   node scripts/plugin-dev-cli.js init <dir> --id <pluginId> [--slot <slot>] [--name <title>] [--version <semver>] [--force]
//   node scripts/plugin-dev-cli.js verify <dir>
//   node scripts/plugin-dev-cli.js pack <dir> --out <outDir> [--private-key <pem>] [--publisher <id>] [--key-id <id>] [--state-schema-major <n>] [--built-at <iso>]
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
  HOST_API_VERSION,
  MANIFEST_SCHEMA,
  UI_SLOT_TARGETS,
  id: validateId,
  assertCompatible,
  assertNoCordisPatchInDirectory,
} = require('../src/desktop-plugin-contract');
const {
  auditPluginDirectory,
} = require('../src/sandboxed-slot-bridge');
const {
  buildSignedPack,
  verifyPack,
} = require('../src/unified-cas-pack-substrate');

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      if (eq !== -1) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('--')) {
          flags[key] = true;
        } else {
          flags[key] = next;
          i++;
        }
      }
    } else {
      positionals.push(token);
    }
  }
  return { command: positionals[0] || '', positionals: positionals.slice(1), flags };
}

function titleFromId(pluginId) {
  return pluginId
    .split(/[.-]+/)
    .filter(Boolean)
    .map(part => part[0].toUpperCase() + part.slice(1))
    .join(' ');
}

function buildScaffoldFiles({ pluginId, slot, title, version }) {
  const slotId = `${pluginId}.main`;
  const manifest = {
    schema: MANIFEST_SCHEMA,
    id: pluginId,
    name: title,
    version,
    hostApi: '^1.2.0',
    platforms: ['darwin', 'win32', 'linux'],
    architectures: ['arm64', 'x64'],
    minimumOS: {},
    runtime: {
      kind: 'sandboxed-iframe',
      nativeAddons: false,
    },
    entry: 'ui/index.html',
    dataVersion: 1,
    capabilities: [
      'slot.read.theme',
      'slot.emit.toast',
    ],
    contributions: {
      tools: [],
      actions: [],
      settings: [],
      panels: [],
    },
    nativeHelpers: [],
    uiSlots: [
      {
        id: slotId,
        type: 'sandboxed-iframe',
        slot,
        title,
        entry: 'ui/index.html',
        permissions: [
          'slot.read.theme',
          'slot.emit.toast',
        ],
        description: `${title} sandboxed UI contribution for ${slot}`,
      },
    ],
  };

  const indexHtml = [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '  <meta charset="utf-8">',
    '  <meta name="viewport" content="width=device-width, initial-scale=1">',
    `  <title>${title}</title>`,
    '  <style>',
    '    :root { color-scheme: light dark; font-family: system-ui, -apple-system, sans-serif; }',
    '    body { margin: 0; padding: 14px; background: transparent; color: #e5e7eb; }',
    '    .card { border: 1px solid rgba(148, 163, 184, 0.25); border-radius: 10px; padding: 12px; }',
    '    .title { font-size: 14px; font-weight: 600; margin: 0 0 6px; }',
    '    .meta { font-size: 12px; opacity: 0.78; margin: 0 0 10px; }',
    '    button { border: 0; border-radius: 6px; padding: 6px 10px; cursor: pointer; background: #2563eb; color: #fff; font-size: 12px; }',
    '  </style>',
    '</head>',
    '<body>',
    '  <main class="card" id="app">',
    `    <h1 class="title">${title}</h1>`,
    `    <p class="meta" id="slot-status">Waiting for openbot.slot.v1 mount (${slot})...</p>`,
    '    <button type="button" id="ping-host">Ping Host Toast</button>',
    '  </main>',
    '  <script src="./widget.js"></script>',
    '</body>',
    '</html>',
    '',
  ].join('\n');

  const widgetJs = [
    '(function () {',
    '  "use strict";',
    '  const PROTOCOL = "openbot.slot.v1";',
    '  let port = null;',
    '  let rpcSeq = 0;',
    '  const pending = new Map();',
    '',
    '  function setStatus(text) {',
    '    const el = document.getElementById("slot-status");',
    '    if (el) el.textContent = text;',
    '  }',
    '',
    '  function post(envelope) {',
    '    if (port) port.postMessage(envelope);',
    '  }',
    '',
    '  function callHost(method, params) {',
    '    if (!port) return Promise.reject(new Error("Host MessagePort not attached"));',
    '    const id = "w_" + (++rpcSeq);',
    '    return new Promise(function (resolve, reject) {',
    '      pending.set(id, { resolve: resolve, reject: reject });',
    '      post({ protocol: PROTOCOL, jsonrpc: "2.0", id: id, method: method, params: params || {} });',
    '    });',
    '  }',
    '',
    '  function applyTheme(theme) {',
    '    if (theme && theme.mode === "light") {',
    '      document.body.style.color = "#0f172a";',
    '    } else {',
    '      document.body.style.color = "#e5e7eb";',
    '    }',
    '  }',
    '',
    '  function handlePortMessage(event) {',
    '    const msg = event && event.data;',
    '    if (!msg || msg.protocol !== PROTOCOL || msg.jsonrpc !== "2.0") return;',
    '    if (typeof msg.method === "string") {',
    '      const params = msg.params || {};',
    '      if (msg.method === "mount") {',
    '        applyTheme(params.theme);',
    '        setStatus("Mounted on " + String(params.targetSlot || "slot") + " (Host API " + String(params.hostApiVersion || "1.2.0") + ")");',
    '        post({ protocol: PROTOCOL, jsonrpc: "2.0", id: msg.id, result: { mounted: true } });',
    '      } else if (msg.method === "resize") {',
    '        const vp = params.viewport || {};',
    '        setStatus("Resized: " + String(vp.width || 0) + "x" + String(vp.height || 0));',
    '        post({ protocol: PROTOCOL, jsonrpc: "2.0", id: msg.id, result: { resized: true } });',
    '      } else if (msg.method === "themeChange") {',
    '        applyTheme(params.theme);',
    '        post({ protocol: PROTOCOL, jsonrpc: "2.0", id: msg.id, result: { themeApplied: true } });',
    '      } else if (msg.method === "dispose") {',
    '        setStatus("Disposed");',
    '        post({ protocol: PROTOCOL, jsonrpc: "2.0", id: msg.id, result: { disposed: true } });',
    '      } else {',
    '        post({ protocol: PROTOCOL, jsonrpc: "2.0", id: msg.id, error: { code: "SLOT_LIFECYCLE_UNKNOWN", message: "Unsupported method" } });',
    '      }',
    '      return;',
    '    }',
    '    const waiter = pending.get(msg.id);',
    '    if (!waiter) return;',
    '    pending.delete(msg.id);',
    '    if (msg.error) waiter.reject(new Error(msg.error.message || "RPC error"));',
    '    else waiter.resolve(msg.result);',
    '  }',
    '',
    '  window.addEventListener("message", function (event) {',
    '    if (!event || !event.data || event.data.type !== "openbot.slot.v1.init" || !event.ports || !event.ports[0]) return;',
    '    port = event.ports[0];',
    '    port.addEventListener("message", handlePortMessage);',
    '    port.start();',
    '  });',
    '',
    '  const btn = document.getElementById("ping-host");',
    '  if (btn) {',
    '    btn.addEventListener("click", function () {',
    `      callHost("slot.emitToast", { message: "Hello from ${pluginId}", tone: "info" }).catch(function () {});`,
    '    });',
    '  }',
    '})();',
    '',
  ].join('\n');

  const readme = [
    `# ${title} (\`${pluginId}\`)`,
    '',
    `Bot Studio Wave 3 L3 Sandboxed UI Plugin targeting \`HOST_API_VERSION ${HOST_API_VERSION}\` and slot \`${slot}\`.`,
    '',
    '## Security Model',
    '- Runs strictly inside `<iframe sandbox="allow-scripts">` (never `allow-same-origin`).',
    '- Zero Electron preload, zero Node.js integration, zero `cordis.patch.yml`, zero native binaries.',
    '- Communicates solely via `openbot.slot.v1` MessageChannel JSON-RPC 2.0 with user-approved permissions.',
    '',
    '## Commands',
    '```bash',
    'node scripts/plugin-dev-cli.js verify <plugin-dir>',
    'node scripts/plugin-dev-cli.js pack <plugin-dir> --out <out-dir> --private-key <ed25519-key.pem>',
    '```',
    '',
  ].join('\n');

  return {
    'manifest.json': JSON.stringify(manifest, null, 2) + '\n',
    'ui/index.html': indexHtml,
    'ui/widget.js': widgetJs,
    'README.md': readme,
  };
}

function runInit({ dir, pluginId, slot = 'right-pane', name = null, version = '0.1.0', force = false } = {}) {
  if (!dir || typeof dir !== 'string') {
    throw Object.assign(new Error('Target directory is required: init <dir> --id <pluginId> --slot <slot>'), { code: 'CLI_INVALID_ARGS' });
  }
  if (!pluginId || typeof pluginId !== 'string') {
    throw Object.assign(new Error('--id <pluginId> is required'), { code: 'CLI_INVALID_ARGS' });
  }
  validateId(pluginId);
  if (!UI_SLOT_TARGETS.includes(slot)) {
    throw Object.assign(
      new Error(`Invalid --slot "${slot}". Allowed targets: ${UI_SLOT_TARGETS.join(', ')}`),
      { code: 'UI_SLOT_TARGET_INVALID' }
    );
  }
  const absDir = path.resolve(dir);
  if (fs.existsSync(absDir)) {
    const existing = fs.readdirSync(absDir);
    if (existing.length > 0 && !force) {
      throw Object.assign(
        new Error(`Target directory is not empty: ${absDir} (pass --force to overwrite)`),
        { code: 'CLI_DIR_NOT_EMPTY' }
      );
    }
  }
  const title = (typeof name === 'string' && name.trim()) ? name.trim() : titleFromId(pluginId);
  const files = buildScaffoldFiles({ pluginId, slot, title, version });
  fs.mkdirSync(absDir, { recursive: true, mode: 0o700 });
  const written = [];
  for (const [rel, content] of Object.entries(files)) {
    const dest = path.join(absDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    fs.writeFileSync(dest, content, { mode: 0o600 });
    written.push(rel);
  }
  return {
    ok: true,
    command: 'init',
    hostApiVersion: HOST_API_VERSION,
    pluginId,
    slot,
    version,
    dir: absDir,
    files: written.sort(),
  };
}

function runVerify({ dir } = {}) {
  if (!dir || typeof dir !== 'string') {
    throw Object.assign(new Error('Plugin directory is required: verify <dir>'), { code: 'CLI_INVALID_ARGS' });
  }
  const absDir = path.resolve(dir);
  const report = auditPluginDirectory(absDir, { requireUiSlots: true, requireHostApi12: true });

  // Double-check contract-level cordis.patch.yml enforcement & host API 1.2.0 compatibility
  if (report.ok) {
    try {
      assertNoCordisPatchInDirectory(absDir);
    } catch (err) {
      report.violations.push({
        code: err?.code || 'CORDIS_PATCH_FORBIDDEN',
        severity: 'error',
        file: err?.patchPath || 'cordis.patch.yml',
        message: String(err?.message || err),
      });
    }
  }
  if (report.manifest) {
    try {
      assertCompatible(report.manifest, { api: HOST_API_VERSION });
    } catch (err) {
      report.violations.push({
        code: err?.code || 'DESKTOP_PLUGIN_INCOMPATIBLE',
        severity: 'error',
        file: 'manifest.json',
        message: String(err?.message || err),
      });
    }
  }

  const ok = report.violations.length === 0;
  return {
    ok,
    command: 'verify',
    hostApiVersion: HOST_API_VERSION,
    pluginDir: absDir,
    pluginId: report.manifest?.id || null,
    version: report.manifest?.version || null,
    uiSlots: report.manifest?.uiSlots || [],
    fileCount: report.fileCount,
    auditedFiles: report.auditedFiles,
    violations: report.violations,
  };
}

function loadSigningKey(privateKeyPath) {
  if (privateKeyPath) {
    const pem = fs.readFileSync(path.resolve(privateKeyPath), 'utf8');
    const privateKey = crypto.createPrivateKey(pem);
    if (privateKey.asymmetricKeyType !== 'ed25519') {
      throw Object.assign(new Error('Signing key must be an Ed25519 private key'), { code: 'CLI_INVALID_KEY' });
    }
    const publicKeyPem = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'pem' });
    return { privateKey, publicKeyPem, ephemeralDevKey: false };
  }
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' });
  return { privateKey, publicKeyPem, ephemeralDevKey: true };
}

function runPack({
  dir,
  outDir,
  privateKeyPath = null,
  publisher = 'third-party-dev',
  keyId = 'local-dev-key-1',
  stateSchemaMajor = 1,
  builtAt = undefined,
} = {}) {
  if (!dir || typeof dir !== 'string') {
    throw Object.assign(new Error('Plugin directory is required: pack <dir> --out <outDir>'), { code: 'CLI_INVALID_ARGS' });
  }
  if (!outDir || typeof outDir !== 'string') {
    throw Object.assign(new Error('--out <outDir> is required'), { code: 'CLI_INVALID_ARGS' });
  }
  validateId(publisher);
  validateId(keyId);

  // Fail-closed: run complete verification BEFORE building any pack.
  const verifyReport = runVerify({ dir });
  if (!verifyReport.ok) {
    return {
      ok: false,
      command: 'pack',
      code: 'PACK_VERIFY_FAILED',
      hostApiVersion: HOST_API_VERSION,
      pluginDir: verifyReport.pluginDir,
      violations: verifyReport.violations,
    };
  }

  const absDir = verifyReport.pluginDir;
  const absOut = path.resolve(outDir);
  const sourceManifest = JSON.parse(fs.readFileSync(path.join(absDir, 'manifest.json'), 'utf8'));
  const files = {};
  for (const rel of [...verifyReport.auditedFiles].sort()) {
    const abs = path.join(absDir, rel);
    const targetRel = rel === 'manifest.json' ? 'plugin-manifest.json' : rel;
    files[targetRel] = fs.readFileSync(abs);
  }

  const { privateKey, publicKeyPem, ephemeralDevKey } = loadSigningKey(privateKeyPath);
  const parsedMajor = Number(stateSchemaMajor);
  const built = buildSignedPack({
    outDir: absOut,
    packKind: 'sandboxed-ui',
    packId: sourceManifest.id,
    version: sourceManifest.version,
    stateSchemaMajor: Number.isSafeInteger(parsedMajor) && parsedMajor >= 1 ? parsedMajor : 1,
    publisher,
    keyId,
    hostApi: sourceManifest.hostApi,
    uiSlots: sourceManifest.uiSlots,
    capabilities: sourceManifest.capabilities,
    files,
    privateKey,
    ...(builtAt ? { builtAt } : {}),
  });

  // Self-verify produced pack immediately through UnifiedCasPackSubstrate.
  verifyPack({
    packDir: absOut,
    expectedDigest: built.releaseDigest,
    expectedKind: 'sandboxed-ui',
    expectedId: sourceManifest.id,
    trustKeys: [{ id: keyId, publisher, publicKey: publicKeyPem, revoked: false }],
  });

  return {
    ok: true,
    command: 'pack',
    hostApiVersion: HOST_API_VERSION,
    packKind: built.packKind,
    packId: built.packId,
    version: built.version,
    stateSchemaMajor: built.stateSchemaMajor,
    releaseDigest: built.releaseDigest,
    outDir: absOut,
    publisher,
    keyId,
    ephemeralDevKey,
    publicKeyPem,
    fileCount: built.fileCount,
    uiSlotsCount: sourceManifest.uiSlots.length,
  };
}

function main(argv) {
  const { command, positionals, flags } = parseArgs(argv);
  try {
    if (command === 'init') {
      const res = runInit({
        dir: positionals[0],
        pluginId: flags.id,
        slot: flags.slot || 'right-pane',
        name: flags.name || null,
        version: flags.version || '0.1.0',
        force: Boolean(flags.force),
      });
      process.stdout.write(JSON.stringify(res, null, 2) + '\n');
      return 0;
    }
    if (command === 'verify') {
      const res = runVerify({ dir: positionals[0] });
      process.stdout.write(JSON.stringify(res, null, 2) + '\n');
      return res.ok ? 0 : 1;
    }
    if (command === 'pack') {
      const res = runPack({
        dir: positionals[0],
        outDir: flags.out,
        privateKeyPath: flags['private-key'] || null,
        publisher: flags.publisher || 'third-party-dev',
        keyId: flags['key-id'] || 'local-dev-key-1',
        stateSchemaMajor: flags['state-schema-major'] || 1,
        builtAt: flags['built-at'] || undefined,
      });
      process.stdout.write(JSON.stringify(res, null, 2) + '\n');
      return res.ok ? 0 : 1;
    }
    process.stdout.write(JSON.stringify({
      ok: false,
      code: 'CLI_USAGE',
      usage: [
        'node scripts/plugin-dev-cli.js init <dir> --id <pluginId> [--slot right-pane|health-center|bottom-drawer|modal-panel]',
        'node scripts/plugin-dev-cli.js verify <dir>',
        'node scripts/plugin-dev-cli.js pack <dir> --out <outDir> [--private-key <pem>]',
      ],
    }, null, 2) + '\n');
    return 1;
  } catch (err) {
    process.stdout.write(JSON.stringify({
      ok: false,
      command: command || null,
      code: err?.code || 'CLI_ERROR',
      message: String(err?.message || err),
    }, null, 2) + '\n');
    return 1;
  }
}

if (require.main === module) {
  const exitCode = main(process.argv.slice(2));
  process.exit(exitCode);
}

module.exports = {
  parseArgs,
  buildScaffoldFiles,
  runInit,
  runVerify,
  runPack,
  main,
};
