'use strict';

// Externalized heavy runtime pack registry, strict physical/SHA-256 verifier,
// and lazy UI plugin pack metadata catalog (Cut 2).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const semver = require('semver');
const { plain, canonical, fields } = require('./desktop-plugin-contract');

const OPTIONAL_PACK_SCHEMA = 'openbot.optional-runtime-pack/1';
const OPTIONAL_PACK_MANIFEST_FILE = 'pack-manifest.json';
const OPTIONAL_PACKS_SUBDIR = path.join('desktop-plugins-v1', 'packs');
const HASH_RE = /^[a-f0-9]{64}$/;
const ID_RE = /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_PACK_FILE_BYTES = 256 * 1024 * 1024;
const MAX_PACK_FILES = 4096;
const READ_FLAGS = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;

function freezeDeep(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freezeDeep(child);
    Object.freeze(value);
  }
  return value;
}

function packError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

const OPTIONAL_RUNTIME_PACKS = freezeDeep({
  cua: {
    id: 'cua',
    name: 'CUA Native Driver Runtime',
    description: 'Externalized @trycua/cua-driver SDK and pinned cua-driver macOS daemon binary (deduplicates bundled vendor/cua-driver + node_modules/@trycua).',
    version: '0.38.0',
    platforms: ['darwin'],
    architectures: ['arm64'],
    nativeAddons: true,
    packages: ['@trycua/cua-driver', '@trycua/cua-driver-darwin-arm64'],
    deduplicates: ['vendor/cua-driver', 'node_modules/@trycua/cua-driver', 'node_modules/@trycua/cua-driver-darwin-arm64'],
    modules: ['@trycua/cua-driver', 'cua-driver'],
    estimatedSavingsBytes: 146128212,
    estimatedSavingsMb: 139.36,
    manifestRelativePath: 'plugins/optional-packs/cua/pack-manifest.json',
    installHint: 'CUA 原生桌面控制运行时包尚未安装。请在设置 → 插件中下载安装 "cua" 运行时包，或将其部署到 <userData>/desktop-plugins-v1/packs/cua。 / Optional runtime pack "cua" is not installed.',
  },
  'local-voice': {
    id: 'local-voice',
    name: 'Local Voice ASR/VAD/Opus Runtime',
    description: 'Externalized sherpa-onnx-node (darwin-arm64 ONNX/Sherpa native libs) and opusscript codec runtime.',
    version: '1.13.8',
    platforms: ['darwin'],
    architectures: ['arm64'],
    nativeAddons: true,
    packages: ['sherpa-onnx-node', 'sherpa-onnx-darwin-arm64', 'opusscript'],
    deduplicates: ['node_modules/sherpa-onnx-node', 'node_modules/sherpa-onnx-darwin-arm64', 'node_modules/opusscript'],
    modules: ['sherpa-onnx-node', 'opusscript'],
    estimatedSavingsBytes: 35098548,
    estimatedSavingsMb: 33.47,
    manifestRelativePath: 'plugins/optional-packs/local-voice/pack-manifest.json',
    installHint: '本地语音识别与 Opus 编解码运行时包尚未安装。请在设置 → 插件中下载安装 "local-voice" 运行时包，或将其部署到 <userData>/desktop-plugins-v1/packs/local-voice。 / Optional runtime pack "local-voice" is not installed.',
  },
  'feishu-channel': {
    id: 'feishu-channel',
    name: 'Feishu Channel SDK Runtime',
    description: 'Externalized @larksuiteoapi/node-sdk runtime for Feishu bot connections and customer pilot transport.',
    version: '1.76.0',
    platforms: ['darwin', 'linux', 'win32'],
    architectures: ['arm64', 'x64'],
    nativeAddons: false,
    packages: ['@larksuiteoapi/node-sdk'],
    deduplicates: ['node_modules/@larksuiteoapi/node-sdk'],
    modules: ['@larksuiteoapi/node-sdk'],
    estimatedSavingsBytes: 30259126,
    estimatedSavingsMb: 28.86,
    manifestRelativePath: 'plugins/optional-packs/feishu-channel/pack-manifest.json',
    installHint: '飞书通道 SDK 运行时包尚未安装。请在设置 → 插件中下载安装 "feishu-channel" 运行时包，或将其部署到 <userData>/desktop-plugins-v1/packs/feishu-channel。 / Optional runtime pack "feishu-channel" is not installed.',
  },
  'browser-automation': {
    id: 'browser-automation',
    name: 'Browser Automation Runtime (Playwright Core)',
    description: 'Externalized playwright-core runtime for NodeBrowserWindows headless and persistent Chromium automation.',
    version: '1.62.1',
    platforms: ['darwin', 'linux', 'win32'],
    architectures: ['arm64', 'x64'],
    nativeAddons: false,
    packages: ['playwright-core'],
    deduplicates: ['node_modules/playwright-core'],
    modules: ['playwright-core'],
    estimatedSavingsBytes: 13442086,
    estimatedSavingsMb: 12.82,
    manifestRelativePath: 'plugins/optional-packs/browser-automation/pack-manifest.json',
    installHint: '浏览器自动化运行时包尚未安装。请在设置 → 插件中下载安装 "browser-automation" 运行时包，或将其部署到 <userData>/desktop-plugins-v1/packs/browser-automation。 / Optional runtime pack "browser-automation" is not installed.',
  },
});

const OPTIONAL_PACK_IDS = Object.freeze(Object.keys(OPTIONAL_RUNTIME_PACKS));

// Metadata catalog of lazy-loadable UI plugin packs so renderer startup avoids
// eagerly parsing/bundling heavy optional surfaces unless their slot/MCP is invoked.
const OPTIONAL_UI_PLUGIN_PACKS = freezeDeep({
  superterminal: {
    id: 'superterminal',
    name: 'DSH SuperTerminal',
    description: 'Lazy-loaded xterm.js UI surface and PTY terminal broker plugin.',
    kind: 'desktop-plugin-assets',
    lazyLoadStrategy: 'openbot-desktop-assets',
    estimatedSavingsBytes: 765526,
    estimatedSavingsMb: 0.73,
    runtimePackDependencies: [],
    surfaces: {
      slots: ['#superterminal-section', '#superterminal-root'],
      mcpTools: [
        'terminal_manage',
        'desktop_plugin:terminal.list',
        'desktop_plugin:terminal.open',
        'desktop_plugin:terminal.read',
        'desktop_plugin:terminal.claim',
        'desktop_plugin:terminal.write',
        'desktop_plugin:terminal.resize',
        'desktop_plugin:terminal.close',
        'desktop_plugin:terminal.commands',
        'desktop_plugin:terminal.rerun',
        'desktop_plugin:terminal.settings',
        'desktop_plugin:terminal.settings-update',
        'desktop_plugin:terminal.panel',
      ],
      rendererAssets: [
        'plugins/superterminal/renderer/xterm.js',
        'plugins/superterminal/renderer/addon-fit.js',
        'plugins/superterminal/renderer/openbot-superterminal.js',
        'plugins/superterminal/renderer/xterm.css',
        'plugins/superterminal/renderer/openbot-superterminal.css',
      ],
      hostModules: [
        'vendor/dsh-superterminal-openbot',
        'src/superterminal-host.js',
        'src/superterminal-tools.js',
        'src/desktop-plugin-terminal-broker.js',
        'src/desktop-plugin-terminal-protocol.js',
      ],
    },
  },
  'desktop-capture': {
    id: 'desktop-capture',
    name: 'DSH Desktop Capture',
    description: 'Lazy-loaded app observation, screen recording, and narration demo plugin.',
    kind: 'desktop-plugin-assets',
    lazyLoadStrategy: 'openbot-desktop-assets',
    estimatedSavingsBytes: 1050232,
    estimatedSavingsMb: 1.00,
    runtimePackDependencies: [],
    surfaces: {
      slots: ['[data-ob-desktop-capture]', '#app-observation-slot'],
      mcpTools: [
        'app_observe',
        'app_demo',
        'desktop_plugin:capture.applications',
        'desktop_plugin:capture.screenshot',
        'desktop_plugin:capture.record',
        'desktop_plugin:capture.demo-prepare',
        'desktop_plugin:capture.voices',
        'desktop_plugin:capture.narrate',
      ],
      rendererAssets: [
        'plugins/desktop-capture/renderer/openbot-app-recording.js',
        'plugins/desktop-capture/renderer/openbot-app-observation.js',
        'plugins/desktop-capture/renderer/openbot-app-observation.css',
        'plugins/desktop-capture/renderer/openbot-app-recording.css',
      ],
      hostModules: [
        'src/desktop-capture-download.js',
        'src/desktop-capture-plugin-manager.js',
        'src/desktop-capture-release.json',
        'src/desktop-plugin-generic-host.js',
        'src/desktop-plugin-capture-protocol.js',
      ],
    },
  },
  'virtual-office': {
    id: 'virtual-office',
    name: 'Virtual Office (Habblaud)',
    description: 'Lazy-loaded Habblaud 2D office canvas runtime and projection styles.',
    kind: 'desktop-plugin-assets',
    lazyLoadStrategy: 'openbot-desktop-assets',
    estimatedSavingsBytes: 2351566,
    estimatedSavingsMb: 2.24,
    runtimePackDependencies: [],
    surfaces: {
      slots: ['OpenBotDesktopPluginAssets:virtual-office', '#virtual-office-slot'],
      mcpTools: ['office-plaza-projection', 'desktop_plugin:virtual-office'],
      rendererAssets: [
        'plugins/virtual-office/renderer/habblaud-runtime.js',
        'plugins/virtual-office/renderer/openbot-habblaud-projection.js',
        'plugins/virtual-office/renderer/openbot-habblaud-office.js',
        'plugins/virtual-office/renderer/openbot-habblaud-office.css',
      ],
      hostModules: ['src/desktop-plugin-renderer-assets.js', 'src/algorithm-lab.js'],
    },
  },
  'game-space': {
    id: 'game-space',
    name: 'Game Space & Market',
    description: 'Lazy-loadable game lobby, rails/tycoon/caravan/lantern-watch UI, and game market pack.',
    kind: 'lazy-ui-surface',
    lazyLoadStrategy: 'dynamic-slot-import',
    estimatedSavingsBytes: 1129909,
    estimatedSavingsMb: 1.08,
    runtimePackDependencies: [],
    surfaces: {
      slots: ['#btn-game-space', '#game-space-dialog', 'renderer/game-room-viewer.html'],
      mcpTools: ['game-space-service', 'game-market', 'game-room-capture'],
      rendererAssets: [
        'renderer/game-room-viewer.html',
        'renderer/openbot-game-art.js',
        'renderer/openbot-game-benchmark.css',
        'renderer/openbot-game-benchmark.js',
        'renderer/openbot-game-caravan-map.js',
        'renderer/openbot-game-market.js',
        'renderer/openbot-game-rails-map.js',
        'renderer/openbot-game-rails.css',
        'renderer/openbot-game-rails.js',
        'renderer/openbot-game-room-viewer.css',
        'renderer/openbot-game-room-viewer.js',
        'renderer/openbot-game-space.css',
        'renderer/openbot-game-space.js',
        'renderer/openbot-game-tycoon-map.js',
        'renderer/openbot-game-tycoon.css',
        'renderer/openbot-game-tycoon.js',
      ],
      hostModules: [
        'plugins/game-market',
        'vendor/game-market',
        'src/game-benchmark.js',
        'src/game-market.js',
        'src/game-plugin',
        'src/game-rails',
        'src/game-registry.js',
        'src/game-room-capture.js',
        'src/game-room-recording-host.js',
        'src/game-room-viewer-preload.js',
        'src/game-social.js',
        'src/game-space-runner.js',
        'src/game-space-service.js',
        'src/game-tycoon',
        'src/guest-room-card-game.js',
      ],
    },
  },
  hardware: {
    id: 'hardware',
    name: 'Hardware Voice & Avatar Workbench',
    description: 'Lazy-loadable hardware companion catalog, avatar canvas, and local voice controls.',
    kind: 'lazy-ui-surface',
    lazyLoadStrategy: 'dynamic-slot-import',
    estimatedSavingsBytes: 849060,
    estimatedSavingsMb: 0.81,
    runtimePackDependencies: ['local-voice'],
    surfaces: {
      slots: ['#hardware-section', 'renderer/hardware-avatar-render.html'],
      mcpTools: ['hardware-gateway', 'hardware-display', 'hardware-voice'],
      rendererAssets: [
        'renderer/hardware-avatar-render.html',
        'renderer/hardware-avatar-runtime.js',
        'renderer/openbot-hardware-catalog.css',
        'renderer/openbot-hardware-catalog.js',
        'renderer/openbot-hardware.css',
        'renderer/openbot-hardware.js',
      ],
      hostModules: [
        'vendor/hardware-audio-licenses',
        'src/hardware-audio-endpoint.js',
        'src/hardware-audio-worker.js',
        'src/hardware-audio.js',
        'src/hardware-avatar.js',
        'src/hardware-cancellation-ledger.js',
        'src/hardware-chat.js',
        'src/hardware-config.js',
        'src/hardware-display.js',
        'src/hardware-gateway.js',
        'src/hardware-input-mode-store.js',
        'src/hardware-input-mode.js',
        'src/hardware-inventory.js',
        'src/hardware-local-runtime.js',
        'src/hardware-local-tts.js',
        'src/hardware-manager.js',
        'src/hardware-ptt-control.js',
        'src/hardware-qwen-tts.js',
        'src/hardware-renderer-cancellation.js',
        'src/hardware-runtime.js',
        'src/hardware-voice.js',
      ],
    },
  },
  'org-and-meetings': {
    id: 'org-and-meetings',
    name: 'Organization Workspaces & Meetings',
    description: 'Lazy-loadable org chart, shared workspace dialogs, and Tencent/external meeting surface.',
    kind: 'lazy-ui-surface',
    lazyLoadStrategy: 'dynamic-slot-import',
    estimatedSavingsBytes: 875618,
    estimatedSavingsMb: 0.84,
    runtimePackDependencies: ['local-voice'],
    surfaces: {
      slots: ['#org-workspaces-open', '#org-workspaces-dialog', '#btn-meetings'],
      mcpTools: ['org-workspace-service', 'meeting-service', 'tencent_meeting_*'],
      rendererAssets: [
        'renderer/openbot-meetings.css',
        'renderer/openbot-meetings.js',
        'renderer/openbot-org-chart.css',
        'renderer/openbot-org-chart.js',
        'renderer/openbot-org-workspaces.css',
        'renderer/openbot-org-workspaces.js',
        'renderer/org-chart-model.js',
      ],
      hostModules: [
        'src/external-meeting-session.js',
        'src/meeting-schedule-executor.js',
        'src/meeting-schedule-service.js',
        'src/meeting-service.js',
        'src/org-memory-store.js',
        'src/org-workspace-executor.js',
        'src/org-workspace-service.js',
        'src/organization-scopes.js',
        'src/organization.js',
        'src/tencent-meeting-connector.js',
        'src/tencent-meeting-tools.js',
      ],
    },
  },
});

function listOptionalRuntimePacks() {
  return OPTIONAL_PACK_IDS.map(id => OPTIONAL_RUNTIME_PACKS[id]);
}

function listOptionalUiPluginPacks() {
  return Object.values(OPTIONAL_UI_PLUGIN_PACKS);
}

function defaultUserDataDir(env = process.env, home = os.homedir()) {
  const explicit = env?.OPENBOT_USERDATA || env?.GROKBOT_USERDATA;
  if (typeof explicit === 'string' && explicit.trim()) {
    return path.resolve(explicit.trim());
  }
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'openbot');
  }
  if (process.platform === 'win32') {
    return path.join(env?.APPDATA || path.join(home, 'AppData', 'Roaming'), 'openbot');
  }
  return path.join(env?.XDG_CONFIG_HOME || path.join(home, '.config'), 'openbot');
}

function packRelativePath(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 240 || /[\u0000-\u001f]/.test(value)) {
    throw packError('OPTIONAL_PACK_INVALID', 'Invalid optional pack relative path');
  }
  if (value.startsWith('/') || value.includes('\\') || value.includes(':')) {
    throw packError('OPTIONAL_PACK_UNTRUSTED', `Optional pack path must stay inside pack root: ${value}`);
  }
  const parts = value.split('/');
  if (parts.some(segment => !segment || segment === '.' || segment === '..' || segment === '.git')) {
    throw packError('OPTIONAL_PACK_UNTRUSTED', `Optional pack path traversal is forbidden: ${value}`);
  }
  return value;
}

function assertValidPackId(packId) {
  if (typeof packId !== 'string' || !ID_RE.test(packId) || !Object.hasOwn(OPTIONAL_RUNTIME_PACKS, packId)) {
    throw packError('OPTIONAL_PACK_INVALID', `Unknown optional runtime pack: ${String(packId)}`, { packId });
  }
  return OPTIONAL_RUNTIME_PACKS[packId];
}

function assertValidModuleName(pack, moduleName) {
  if (typeof moduleName !== 'string' || !moduleName || moduleName.length > 214 || /[\u0000-\u001f\\]/.test(moduleName)) {
    throw packError('OPTIONAL_PACK_INVALID', `Invalid optional pack module name: ${String(moduleName)}`, { packId: pack.id });
  }
  if (!pack.modules.includes(moduleName)) {
    throw packError('OPTIONAL_PACK_INVALID', `Module "${moduleName}" is not declared by optional pack "${pack.id}"`, {
      packId: pack.id,
      moduleName,
    });
  }
}

function packDirectoryFor(userDataDir, packId) {
  assertValidPackId(packId);
  if (typeof userDataDir !== 'string' || !path.isAbsolute(userDataDir) || userDataDir.includes('\0')) {
    throw packError('OPTIONAL_PACK_UNTRUSTED', 'Optional pack userDataDir must be an absolute path', { packId });
  }
  const normalized = path.resolve(userDataDir);
  if (path.normalize(userDataDir).replace(/\/+$/, '') !== normalized.replace(/\/+$/, '')) {
    throw packError('OPTIONAL_PACK_UNTRUSTED', 'Optional pack userDataDir must be normalized without traversal', { packId });
  }
  return path.join(normalized, OPTIONAL_PACKS_SUBDIR, packId);
}

function validateOptionalPackManifest(raw, expectedPackId) {
  let manifest;
  try {
    manifest = plain(raw);
    canonical(manifest);
  } catch (error) {
    throw packError('OPTIONAL_PACK_INVALID', error.message || 'Invalid optional pack manifest');
  }

  const required = [
    'schema',
    'id',
    'name',
    'version',
    'hostApi',
    'platforms',
    'architectures',
    'minimumOS',
    'runtime',
    'modules',
    'files',
    'estimatedSavingsBytes',
  ];
  const allowed = [
    ...required,
    'description',
    'packages',
    'deduplicates',
    'pins',
    'installHint',
    'sourceRoots',
  ];
  try {
    fields(manifest, allowed, required);
  } catch (error) {
    throw packError('OPTIONAL_PACK_INVALID', error.message || 'Invalid optional pack manifest fields');
  }

  if (manifest.schema !== OPTIONAL_PACK_SCHEMA) {
    throw packError('OPTIONAL_PACK_INVALID', `Unsupported optional pack schema: ${String(manifest.schema)}`);
  }
  const spec = assertValidPackId(manifest.id);
  if (expectedPackId !== undefined && manifest.id !== expectedPackId) {
    throw packError('OPTIONAL_PACK_INVALID', `Optional pack manifest id "${manifest.id}" does not match "${expectedPackId}"`, {
      packId: expectedPackId,
    });
  }
  if (typeof manifest.name !== 'string' || !manifest.name.trim() || manifest.name.length > 160 || /[\u0000-\u001f]/.test(manifest.name)) {
    throw packError('OPTIONAL_PACK_INVALID', 'Invalid optional pack name', { packId: manifest.id });
  }
  if (typeof manifest.version !== 'string' || manifest.version.length > 64 || semver.valid(manifest.version) !== manifest.version) {
    throw packError('OPTIONAL_PACK_INVALID', 'Optional pack requires an exact semantic version', { packId: manifest.id });
  }
  if (typeof manifest.hostApi !== 'string' || manifest.hostApi.length > 100 || !semver.validRange(manifest.hostApi) || manifest.hostApi === '*') {
    throw packError('OPTIONAL_PACK_INVALID', 'Optional pack requires an explicit hostApi range', { packId: manifest.id });
  }
  if (!Array.isArray(manifest.platforms) || !manifest.platforms.length || manifest.platforms.length > 3 ||
      manifest.platforms.some(p => !['darwin', 'win32', 'linux'].includes(p)) ||
      new Set(manifest.platforms).size !== manifest.platforms.length) {
    throw packError('OPTIONAL_PACK_INVALID', 'Invalid optional pack platforms', { packId: manifest.id });
  }
  if (!Array.isArray(manifest.architectures) || !manifest.architectures.length || manifest.architectures.length > 2 ||
      manifest.architectures.some(a => !['arm64', 'x64'].includes(a)) ||
      new Set(manifest.architectures).size !== manifest.architectures.length) {
    throw packError('OPTIONAL_PACK_INVALID', 'Invalid optional pack architectures', { packId: manifest.id });
  }
  if (!manifest.minimumOS || Array.isArray(manifest.minimumOS) || typeof manifest.minimumOS !== 'object') {
    throw packError('OPTIONAL_PACK_INVALID', 'Invalid optional pack minimumOS', { packId: manifest.id });
  }
  for (const [plat, minVer] of Object.entries(manifest.minimumOS)) {
    if (!manifest.platforms.includes(plat) || typeof minVer !== 'string' || semver.valid(minVer) !== minVer) {
      throw packError('OPTIONAL_PACK_INVALID', 'Invalid optional pack minimumOS version', { packId: manifest.id });
    }
  }
  try {
    fields(manifest.runtime, ['kind', 'node', 'nativeAddons']);
  } catch (error) {
    throw packError('OPTIONAL_PACK_INVALID', error.message, { packId: manifest.id });
  }
  if (manifest.runtime.kind !== 'node-process' || typeof manifest.runtime.nativeAddons !== 'boolean' ||
      typeof manifest.runtime.node !== 'string' || manifest.runtime.node.length > 100 ||
      !semver.validRange(manifest.runtime.node) || manifest.runtime.node === '*') {
    throw packError('OPTIONAL_PACK_INVALID', 'Invalid optional pack runtime specification', { packId: manifest.id });
  }
  if (!Number.isSafeInteger(manifest.estimatedSavingsBytes) || manifest.estimatedSavingsBytes < 1) {
    throw packError('OPTIONAL_PACK_INVALID', 'Invalid optional pack estimatedSavingsBytes', { packId: manifest.id });
  }

  if (!Array.isArray(manifest.files) || !manifest.files.length || manifest.files.length > MAX_PACK_FILES) {
    throw packError('OPTIONAL_PACK_INVALID', 'Optional pack files inventory must be non-empty', { packId: manifest.id });
  }
  const fileMap = new Map();
  const seenFolded = new Set();
  for (const row of manifest.files) {
    try {
      fields(row, ['path', 'bytes', 'sha256', 'sourcePath', 'executable', 'role'], ['path', 'bytes', 'sha256']);
    } catch (error) {
      throw packError('OPTIONAL_PACK_INVALID', error.message, { packId: manifest.id });
    }
    const rel = packRelativePath(row.path);
    const folded = rel.normalize('NFD').toLowerCase();
    if (seenFolded.has(folded)) {
      throw packError('OPTIONAL_PACK_INVALID', `Duplicate optional pack file path: ${rel}`, { packId: manifest.id });
    }
    seenFolded.add(folded);
    if (!Number.isSafeInteger(row.bytes) || row.bytes < 0 || row.bytes > MAX_PACK_FILE_BYTES || !HASH_RE.test(row.sha256)) {
      throw packError('OPTIONAL_PACK_INVALID', `Invalid optional pack file pin: ${rel}`, { packId: manifest.id });
    }
    if (row.sourcePath !== undefined) packRelativePath(row.sourcePath);
    if (row.executable !== undefined && typeof row.executable !== 'boolean') {
      throw packError('OPTIONAL_PACK_INVALID', `Invalid executable flag on ${rel}`, { packId: manifest.id });
    }
    fileMap.set(rel, row);
  }

  if (!manifest.modules || Array.isArray(manifest.modules) || typeof manifest.modules !== 'object' || !Object.keys(manifest.modules).length) {
    throw packError('OPTIONAL_PACK_INVALID', 'Optional pack modules map is required', { packId: manifest.id });
  }
  for (const [modName, entrySpec] of Object.entries(manifest.modules)) {
    assertValidModuleName(spec, modName);
    try {
      fields(entrySpec, ['entry', 'format', 'bytes', 'sha256'], ['entry', 'format', 'bytes', 'sha256']);
    } catch (error) {
      throw packError('OPTIONAL_PACK_INVALID', error.message, { packId: manifest.id });
    }
    const entryPath = packRelativePath(entrySpec.entry);
    if (!['cjs', 'esm', 'binary'].includes(entrySpec.format)) {
      throw packError('OPTIONAL_PACK_INVALID', `Unsupported module format for ${modName}`, { packId: manifest.id });
    }
    if (!Number.isSafeInteger(entrySpec.bytes) || entrySpec.bytes < 1 || entrySpec.bytes > MAX_PACK_FILE_BYTES || !HASH_RE.test(entrySpec.sha256)) {
      throw packError('OPTIONAL_PACK_INVALID', `Invalid module pin for ${modName}`, { packId: manifest.id });
    }
    const pinned = fileMap.get(entryPath);
    if (!pinned || pinned.bytes !== entrySpec.bytes || pinned.sha256 !== entrySpec.sha256) {
      throw packError('OPTIONAL_PACK_INVALID', `Module "${modName}" entry must match a pinned entry in files`, { packId: manifest.id });
    }
  }

  if (manifest.pins !== undefined) {
    if (!manifest.pins || Array.isArray(manifest.pins) || typeof manifest.pins !== 'object') {
      throw packError('OPTIONAL_PACK_INVALID', 'Invalid optional pack pins object', { packId: manifest.id });
    }
    for (const [pinName, pinHash] of Object.entries(manifest.pins)) {
      if (typeof pinName !== 'string' || !pinName || typeof pinHash !== 'string' || !HASH_RE.test(pinHash)) {
        throw packError('OPTIONAL_PACK_INVALID', `Invalid optional pack pin: ${pinName}`, { packId: manifest.id });
      }
    }
  }

  return manifest;
}

function checkNativeRuntimeAbiCompatibility(manifest, host = {}) {
  const current = {
    platform: process.platform,
    arch: process.arch,
    node: process.versions.node,
    abiModules: String(process.versions.modules || ''),
    ...host,
  };
  const runtime = manifest?.runtime || {};
  if (runtime.nativeAddons !== true) {
    return { compatible: true, nativeAddons: false, packId: manifest?.id || null };
  }
  if (Array.isArray(manifest?.platforms) && !manifest.platforms.includes(current.platform)) {
    return { compatible: false, nativeAddons: true, packId: manifest?.id || null, code: 'OPTIONAL_PACK_ABI_MISMATCH', suspendedOnlyThisPack: true, reason: `Platform ${current.platform} unsupported` };
  }
  if (Array.isArray(manifest?.architectures) && !manifest.architectures.includes(current.arch)) {
    return { compatible: false, nativeAddons: true, packId: manifest?.id || null, code: 'OPTIONAL_PACK_ABI_MISMATCH', suspendedOnlyThisPack: true, reason: `Arch ${current.arch} unsupported` };
  }
  if (typeof runtime.node !== 'string' || !semver.validRange(runtime.node) || runtime.node === '*' || !semver.satisfies(current.node, runtime.node)) {
    return { compatible: false, nativeAddons: true, packId: manifest?.id || null, code: 'OPTIONAL_PACK_ABI_MISMATCH', suspendedOnlyThisPack: true, reason: `Node ${current.node} outside ${runtime.node}` };
  }
  if (runtime.abiModules !== undefined && runtime.abiModules !== null) {
    const allowed = Array.isArray(runtime.abiModules) ? runtime.abiModules.map(String) : [String(runtime.abiModules)];
    if (!allowed.includes(String(current.abiModules))) {
      return {
        compatible: false,
        nativeAddons: true,
        packId: manifest?.id || null,
        code: 'OPTIONAL_PACK_ABI_MISMATCH',
        suspendedOnlyThisPack: true,
        reason: `Node ABI ${current.abiModules} incompatible with pack ABI [${allowed.join(', ')}]`,
      };
    }
  }
  return { compatible: true, nativeAddons: true, packId: manifest?.id || null, hostNode: current.node, hostAbi: String(current.abiModules) };
}

function assertOptionalPackCompatible(manifest, host = {}) {
  const { HOST_API_VERSION } = require('./desktop-plugin-contract');
  const current = {
    api: HOST_API_VERSION,
    platform: process.platform,
    arch: process.arch,
    node: process.versions.node,
    abiModules: String(process.versions.modules || ''),
    osVersion: os.release(),
    ...host,
  };
  if (!semver.satisfies(current.api, manifest.hostApi) ||
      !manifest.platforms.includes(current.platform) ||
      !manifest.architectures.includes(current.arch) ||
      !semver.satisfies(current.node, manifest.runtime.node) ||
      (manifest.minimumOS[current.platform] && (!semver.valid(current.osVersion) || semver.lt(current.osVersion, manifest.minimumOS[current.platform])))) {
    throw packError('OPTIONAL_PACK_INCOMPATIBLE', `Optional pack "${manifest.id}" is incompatible with host (${current.platform}/${current.arch})`, {
      packId: manifest.id,
    });
  }
  if (manifest.runtime?.nativeAddons === true && manifest.runtime.abiModules !== undefined) {
    const abi = checkNativeRuntimeAbiCompatibility(manifest, current);
    if (!abi.compatible) {
      throw packError(abi.code, abi.reason, { packId: manifest.id, suspendedOnlyThisPack: true });
    }
  }
  return manifest;
}

function assertTrustedDirectory(dir, packId) {
  const stat = fs.lstatSync(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw packError('OPTIONAL_PACK_UNTRUSTED', `Optional pack directory must be a physical directory: ${dir}`, { packId });
  }
  if ((stat.mode & 0o022) !== 0 || (stat.uid !== process.getuid() && stat.uid !== 0)) {
    throw packError('OPTIONAL_PACK_UNTRUSTED', `Optional pack directory has unsafe ownership or permissions: ${dir}`, { packId });
  }
  return stat;
}

function verifyUserDataBase(userDataDir, packId) {
  const normalized = path.resolve(userDataDir);
  assertTrustedDirectory(normalized, packId);
  const realBase = fs.realpathSync(normalized);
  const darwinSystemAlias = process.platform === 'darwin' &&
    /^\/(?:var|tmp)(?:\/|$)/.test(normalized) &&
    realBase === '/private' + normalized;
  if (realBase !== normalized && !darwinSystemAlias) {
    throw packError('OPTIONAL_PACK_UNTRUSTED', `Optional pack userDataDir traverses a symbolic link: ${userDataDir}`, { packId });
  }
  return realBase;
}

function readTrustedFile(filePath, packId, expected = null) {
  const before = fs.lstatSync(filePath);
  if (before.isSymbolicLink() || !before.isFile()) {
    throw packError('OPTIONAL_PACK_UNTRUSTED', `Optional pack file must be a regular non-symlink file: ${filePath}`, { packId });
  }
  if ((before.mode & 0o022) !== 0 || (before.uid !== process.getuid() && before.uid !== 0)) {
    throw packError('OPTIONAL_PACK_UNTRUSTED', `Optional pack file has unsafe permissions or owner: ${filePath}`, { packId });
  }
  const maxBytes = expected ? expected.bytes : MAX_MANIFEST_BYTES;
  if (before.size > MAX_PACK_FILE_BYTES || (!expected && before.size > MAX_MANIFEST_BYTES)) {
    throw packError('OPTIONAL_PACK_INTEGRITY', `Optional pack file exceeds maximum size: ${filePath}`, { packId });
  }
  if (expected && before.size !== expected.bytes) {
    throw packError('OPTIONAL_PACK_INTEGRITY', `Optional pack file size mismatch: ${filePath}`, { packId });
  }
  if (expected?.executable && !(before.mode & 0o100)) {
    throw packError('OPTIONAL_PACK_INTEGRITY', `Optional pack executable lacks execute permission: ${filePath}`, { packId });
  }

  let fd;
  try {
    fd = fs.openSync(filePath, READ_FLAGS);
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.ino !== before.ino || opened.dev !== before.dev || opened.size !== before.size) {
      throw packError('OPTIONAL_PACK_INTEGRITY', `Optional pack file changed during open: ${filePath}`, { packId });
    }
    const hasher = crypto.createHash('sha256');
    let total = 0;
    const chunks = expected ? null : [];
    const chunkSize = Math.min(1024 * 1024, Math.max(4096, opened.size));
    const buf = Buffer.allocUnsafe(chunkSize);
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (!n) break;
      total += n;
      if (total > maxBytes) {
        throw packError('OPTIONAL_PACK_INTEGRITY', `Optional pack file exceeded expected size while reading: ${filePath}`, { packId });
      }
      const slice = buf.subarray(0, n);
      hasher.update(slice);
      if (chunks) chunks.push(Buffer.from(slice));
    }
    const after = fs.lstatSync(filePath);
    if (total !== opened.size || after.ino !== opened.ino || after.dev !== opened.dev || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs) {
      throw packError('OPTIONAL_PACK_INTEGRITY', `Optional pack file changed during read: ${filePath}`, { packId });
    }
    const actualSha256 = hasher.digest('hex');
    if (expected && actualSha256 !== expected.sha256) {
      throw packError('OPTIONAL_PACK_INTEGRITY', `Optional pack SHA-256 mismatch for ${filePath}`, {
        packId,
        expected: expected.sha256,
        actual: actualSha256,
      });
    }
    return chunks ? Buffer.concat(chunks) : actualSha256;
  } catch (error) {
    if (error?.code?.startsWith('OPTIONAL_PACK_')) throw error;
    if (error?.code === 'ELOOP') {
      throw packError('OPTIONAL_PACK_UNTRUSTED', `Symbolic link refused while reading: ${filePath}`, { packId });
    }
    throw packError('OPTIONAL_PACK_INTEGRITY', `Failed to read optional pack file: ${error.message}`, { packId, cause: error });
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function walkSubpathNoSymlinks(packRealDir, relPath, packId) {
  const parts = relPath.split('/');
  let cursor = packRealDir;
  for (let i = 0; i < parts.length - 1; i++) {
    cursor = path.join(cursor, parts[i]);
    let st;
    try {
      st = fs.lstatSync(cursor);
    } catch (error) {
      if (error.code === 'ENOENT') {
        throw packError('OPTIONAL_PACK_INTEGRITY', `Missing optional pack directory segment: ${relPath}`, { packId });
      }
      throw error;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw packError('OPTIONAL_PACK_UNTRUSTED', `Optional pack intermediate path is not a physical directory: ${cursor}`, { packId });
    }
    if ((st.mode & 0o022) !== 0 || (st.uid !== process.getuid() && st.uid !== 0)) {
      throw packError('OPTIONAL_PACK_UNTRUSTED', `Optional pack subdirectory has unsafe permissions: ${cursor}`, { packId });
    }
  }
  const target = path.join(cursor, parts[parts.length - 1]);
  let realTarget;
  try {
    // Check lstat before realpath so symlinks are explicitly categorized untrusted.
    const st = fs.lstatSync(target);
    if (st.isSymbolicLink()) {
      throw packError('OPTIONAL_PACK_UNTRUSTED', `Optional pack symlink refused: ${target}`, { packId });
    }
    realTarget = fs.realpathSync(target);
  } catch (error) {
    if (error?.code?.startsWith('OPTIONAL_PACK_')) throw error;
    if (error?.code === 'ENOENT') {
      throw packError('OPTIONAL_PACK_INTEGRITY', `Missing pinned optional pack file: ${relPath}`, { packId });
    }
    throw packError('OPTIONAL_PACK_INTEGRITY', `Unable to verify optional pack file ${relPath}: ${error.message}`, { packId });
  }
  if (!realTarget.startsWith(packRealDir + path.sep)) {
    throw packError('OPTIONAL_PACK_UNTRUSTED', `Optional pack file escapes pack root: ${relPath}`, { packId });
  }
  return realTarget;
}

function locateInstalledPackDir(userDataDir, packId) {
  const packSpec = assertValidPackId(packId);
  const targetPackDir = packDirectoryFor(userDataDir, packId);
  const normalizedUserData = path.resolve(userDataDir);

  try {
    fs.lstatSync(normalizedUserData);
  } catch (error) {
    if (error.code === 'ENOENT') return { installed: false, packDir: targetPackDir, spec: packSpec };
    throw packError('OPTIONAL_PACK_UNTRUSTED', `Cannot inspect userDataDir: ${error.message}`, { packId });
  }

  const realUserData = verifyUserDataBase(normalizedUserData, packId);
  let cursor = realUserData;
  for (const segment of ['desktop-plugins-v1', 'packs', packId]) {
    cursor = path.join(cursor, segment);
    let st;
    try {
      st = fs.lstatSync(cursor);
    } catch (error) {
      if (error.code === 'ENOENT') return { installed: false, packDir: targetPackDir, spec: packSpec };
      throw packError('OPTIONAL_PACK_UNTRUSTED', `Cannot inspect optional pack directory ${cursor}: ${error.message}`, { packId });
    }
    assertTrustedDirectory(cursor, packId);
  }

  const packRealDir = fs.realpathSync(cursor);
  if (packRealDir !== cursor) {
    throw packError('OPTIONAL_PACK_UNTRUSTED', `Optional pack directory resolved through symbolic link: ${cursor}`, { packId });
  }
  return { installed: true, packDir: packRealDir, spec: packSpec };
}

function verifyInstalledOptionalPack(packId, { userDataDir, checkCompatibility = true, host = {} } = {}) {
  const located = locateInstalledPackDir(userDataDir, packId);
  if (!located.installed) {
    return { installed: false, verified: false, packId, packDir: located.packDir, spec: located.spec };
  }
  const { packDir, spec } = located;
  const manifestFile = walkSubpathNoSymlinks(packDir, OPTIONAL_PACK_MANIFEST_FILE, packId);
  let rawManifest;
  try {
    const manifestBytes = readTrustedFile(manifestFile, packId, null);
    rawManifest = JSON.parse(manifestBytes.toString('utf8'));
  } catch (error) {
    if (error?.code?.startsWith('OPTIONAL_PACK_')) throw error;
    throw packError('OPTIONAL_PACK_INVALID', `Invalid JSON in ${OPTIONAL_PACK_MANIFEST_FILE}: ${error.message}`, { packId });
  }

  const manifest = validateOptionalPackManifest(rawManifest, packId);
  if (checkCompatibility) assertOptionalPackCompatible(manifest, host);

  for (const row of manifest.files) {
    const rel = packRelativePath(row.path);
    const verifiedPath = walkSubpathNoSymlinks(packDir, rel, packId);
    readTrustedFile(verifiedPath, packId, row);
  }

  return { installed: true, verified: true, packId, packDir, manifest, spec };
}

function isMissingModuleError(error) {
  return Boolean(error && ['MODULE_NOT_FOUND', 'ERR_MODULE_NOT_FOUND', 'ERR_PACKAGE_PATH_NOT_EXPORTED'].includes(error.code));
}

function resolveUserDataOption(options = {}) {
  if (Object.hasOwn(options, 'userDataDir') && options.userDataDir !== undefined) {
    if (options.userDataDir === null || options.userDataDir === '') return null;
    if (typeof options.userDataDir !== 'string' || !path.isAbsolute(options.userDataDir)) {
      throw packError('OPTIONAL_PACK_UNTRUSTED', 'Optional pack userDataDir must be an absolute path');
    }
    return options.userDataDir;
  }
  if (options.allowDefaultUserData === false) return null;
  return defaultUserDataDir();
}

function resolveOptionalPackPath(packId, moduleName, options = {}) {
  const spec = assertValidPackId(packId);
  assertValidModuleName(spec, moduleName);
  const userDataDir = resolveUserDataOption(options);

  if (userDataDir) {
    const verified = verifyInstalledOptionalPack(packId, {
      userDataDir,
      checkCompatibility: options.checkCompatibility !== false,
      host: options.host,
    });
    if (verified.installed) {
      const moduleSpec = verified.manifest.modules[moduleName];
      if (!moduleSpec) {
        throw packError('OPTIONAL_PACK_INVALID', `Module "${moduleName}" missing from installed pack manifest`, { packId, moduleName });
      }
      const entryPath = walkSubpathNoSymlinks(verified.packDir, moduleSpec.entry, packId);
      return {
        source: 'pack',
        packId,
        moduleName,
        format: moduleSpec.format,
        packDir: verified.packDir,
        entryPath,
        manifest: verified.manifest,
      };
    }
  }

  if (typeof options.fallbackResolve === 'function') {
    try {
      const resolved = options.fallbackResolve(moduleName);
      if (resolved) {
        if (typeof resolved === 'string') {
          return { source: 'fallback', packId, moduleName, entryPath: resolved };
        }
        if (typeof resolved === 'object' && typeof resolved.entryPath === 'string' && resolved.entryPath) {
          return { source: 'fallback', packId, moduleName, ...resolved };
        }
      }
    } catch (error) {
      if (!isMissingModuleError(error)) throw error;
    }
  }

  throw packError('OPTIONAL_PACK_NOT_INSTALLED', spec.installHint, {
    packId,
    moduleName,
    installHint: spec.installHint,
    expectedPackDir: userDataDir ? packDirectoryFor(userDataDir, packId) : null,
  });
}

function resolveOptionalPackModule(packId, moduleName, { userDataDir, fallbackRequire, allowDefaultUserData = true, checkCompatibility = true, host } = {}) {
  const spec = assertValidPackId(packId);
  assertValidModuleName(spec, moduleName);
  const resolvedUserData = resolveUserDataOption({ userDataDir, allowDefaultUserData });

  if (resolvedUserData) {
    const verified = verifyInstalledOptionalPack(packId, {
      userDataDir: resolvedUserData,
      checkCompatibility,
      host,
    });
    if (verified.installed) {
      const moduleSpec = verified.manifest.modules[moduleName];
      if (!moduleSpec) {
        throw packError('OPTIONAL_PACK_INVALID', `Module "${moduleName}" missing from installed pack manifest`, { packId, moduleName });
      }
      if (moduleSpec.format === 'binary') {
        throw packError('OPTIONAL_PACK_INVALID', `Binary asset "${moduleName}" must be resolved via resolveOptionalPackPath`, { packId, moduleName });
      }
      const entryPath = walkSubpathNoSymlinks(verified.packDir, moduleSpec.entry, packId);
      return require(entryPath);
    }
  }

  if (typeof fallbackRequire === 'function') {
    try {
      const loaded = fallbackRequire(moduleName);
      if (loaded !== undefined && loaded !== null) {
        return loaded;
      }
    } catch (error) {
      if (!isMissingModuleError(error)) throw error;
    }
  }

  throw packError('OPTIONAL_PACK_NOT_INSTALLED', spec.installHint, {
    packId,
    moduleName,
    installHint: spec.installHint,
    expectedPackDir: resolvedUserData ? packDirectoryFor(resolvedUserData, packId) : null,
  });
}

function getOptionalPackStatus(packId, { userDataDir, allowDefaultUserData = true, checkCompatibility = true, host } = {}) {
  const spec = assertValidPackId(packId);
  const resolvedUserData = resolveUserDataOption({ userDataDir, allowDefaultUserData });
  const expectedDir = resolvedUserData ? packDirectoryFor(resolvedUserData, packId) : null;
  if (!resolvedUserData) {
    return {
      packId,
      name: spec.name,
      installed: false,
      verified: false,
      state: 'not-installed',
      version: null,
      estimatedSavingsBytes: spec.estimatedSavingsBytes,
      estimatedSavingsMb: spec.estimatedSavingsMb,
      packDir: null,
      installHint: spec.installHint,
      errorCode: null,
      error: null,
    };
  }
  try {
    const result = verifyInstalledOptionalPack(packId, { userDataDir: resolvedUserData, checkCompatibility, host });
    if (!result.installed) {
      return {
        packId,
        name: spec.name,
        installed: false,
        verified: false,
        state: 'not-installed',
        version: null,
        estimatedSavingsBytes: spec.estimatedSavingsBytes,
        estimatedSavingsMb: spec.estimatedSavingsMb,
        packDir: result.packDir,
        installHint: spec.installHint,
        errorCode: null,
        error: null,
      };
    }
    return {
      packId,
      name: spec.name,
      installed: true,
      verified: true,
      state: 'installed',
      version: result.manifest.version,
      estimatedSavingsBytes: spec.estimatedSavingsBytes,
      estimatedSavingsMb: spec.estimatedSavingsMb,
      packDir: result.packDir,
      installHint: spec.installHint,
      errorCode: null,
      error: null,
    };
  } catch (error) {
    return {
      packId,
      name: spec.name,
      installed: true,
      verified: false,
      state: 'invalid',
      version: null,
      estimatedSavingsBytes: spec.estimatedSavingsBytes,
      estimatedSavingsMb: spec.estimatedSavingsMb,
      packDir: expectedDir,
      installHint: spec.installHint,
      errorCode: error.code || 'OPTIONAL_PACK_INTEGRITY',
      error: error.message,
    };
  }
}

function listOptionalPackStatuses(options = {}) {
  return OPTIONAL_PACK_IDS.map(packId => getOptionalPackStatus(packId, options));
}

module.exports = {
  OPTIONAL_PACK_SCHEMA,
  OPTIONAL_PACK_MANIFEST_FILE,
  OPTIONAL_PACKS_SUBDIR,
  OPTIONAL_PACK_IDS,
  OPTIONAL_RUNTIME_PACKS,
  OPTIONAL_UI_PLUGIN_PACKS,
  listOptionalRuntimePacks,
  listOptionalUiPluginPacks,
  defaultUserDataDir,
  packDirectoryFor,
  validateOptionalPackManifest,
  checkNativeRuntimeAbiCompatibility,
  assertOptionalPackCompatible,
  verifyInstalledOptionalPack,
  resolveOptionalPackPath,
  resolveOptionalPackModule,
  getOptionalPackStatus,
  listOptionalPackStatuses,
};
