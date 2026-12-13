'use strict';

// A local inventory format, not an installer, permission grant, or process runner.
// Only trusted host code registers approved profiles. Capability observations
// remain separate from declarations and are scoped by the caller to a live run.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { normalizePackage } = require('./agent-adapter-package');

const SCHEMA = 'openbot.agent-adapter';
const VERSION = 1;
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_DIRECTORY_MANIFESTS = 64;
const FEATURES = Object.freeze(['cli', 'acp', 'modelSelection', 'sessionLoad', 'mcp']);
const BLOCKED_COMMANDS = new Set(['sh', 'bash', 'zsh', 'fish', 'dash', 'cmd', 'powershell', 'pwsh',
  'node', 'nodejs', 'deno', 'python', 'python3', 'ruby', 'perl', 'php', 'osascript',
  'env', 'eval', 'exec', 'npx', 'npm', 'pnpm', 'pnpx', 'yarn', 'bun', 'bunx', 'uv', 'uvx', 'pip', 'pip3', 'curl', 'wget']);
const RESERVED_ADAPTER_IDS = new Set(['dsh', 'legacy', 'default', 'auto']);
const fail = (code, message) => Object.assign(new Error(message), { code });
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
function freeze(value) {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
}
function jsonCopy(value, depth = 0) {
  if (depth > 12) throw fail('INVALID_MANIFEST', 'Manifest nesting exceeds the limit');
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (!value || typeof value !== 'object' || Object.getOwnPropertySymbols(value).length) {
    throw fail('INVALID_MANIFEST', 'Manifest must contain JSON values only');
  }
  if (Array.isArray(value)) {
    if (Object.getOwnPropertyNames(value).length !== value.length + 1) throw fail('INVALID_MANIFEST', 'Manifest arrays must be dense');
    return Array.from({ length: value.length }, (_, index) => {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
      if (!descriptor || !own(descriptor, 'value')) throw fail('INVALID_MANIFEST', 'Manifest accessors are not allowed');
      return jsonCopy(descriptor.value, depth + 1);
    });
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw fail('INVALID_MANIFEST', 'Manifest objects must be plain JSON objects');
  const result = Object.create(null);
  for (const key of Object.getOwnPropertyNames(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (['__proto__', 'constructor', 'prototype'].includes(key) || !descriptor.enumerable || !own(descriptor, 'value')) {
      throw fail('INVALID_MANIFEST', 'Manifest contains an unsafe object property');
    }
    result[key] = jsonCopy(descriptor.value, depth + 1);
  }
  return result;
}
function fields(value, allowed, label) {
  if (!value || Array.isArray(value) || typeof value !== 'object' || Object.keys(value).some(key => !allowed.includes(key))) {
    throw fail('INVALID_MANIFEST', 'Unexpected fields in ' + label);
  }
}
function string(value, max, label, optional = false) {
  if (optional && value === undefined) return '';
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) {
    throw fail('INVALID_MANIFEST', 'Invalid ' + label);
  }
  return value;
}
function command(value) {
  const result = string(value, 80, 'command');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(result) || BLOCKED_COMMANDS.has(result.toLowerCase().replace(/\.(exe|cmd|bat)$/i, ''))) {
    throw fail('INVALID_MANIFEST', 'Command must name an approved agent binary, not a shell, runtime, or installer');
  }
  return result;
}
function argv(value, promptAllowed) {
  if (!Array.isArray(value) || value.length > 64) throw fail('INVALID_MANIFEST', 'Invalid argument list');
  return value.map(argument => {
    if (typeof argument !== 'string' || argument.length > 2048 || /[\u0000-\u001f\u007f]/.test(argument) ||
      /[;&|<>`]|\$\(|https?:\/\//i.test(argument) || /\{[^}]*\}/.test(argument.replaceAll('{prompt}', ''))) {
      throw fail('INVALID_MANIFEST', 'Arguments must be literal values without shell, URL, or script expansion');
    }
    if (argument.includes('{prompt}') && (!promptAllowed || argument !== '{prompt}')) {
      throw fail('INVALID_MANIFEST', 'Prompt must occupy one complete CLI argument');
    }
    return argument;
  });
}
function enumValue(value, options, label) {
  if (!options.includes(value)) throw fail('INVALID_MANIFEST', 'Invalid ' + label);
  return value;
}
function normalizeManifest(input) {
  const value = jsonCopy(input);
  if (Buffer.byteLength(JSON.stringify(value)) > MAX_MANIFEST_BYTES) throw fail('MANIFEST_TOO_LARGE', 'Manifest exceeds the size limit');
  fields(value, ['schema', 'version', 'id', 'name', 'vendor', 'description', 'homepage', 'command', 'transports', 'capabilities', 'modelFlag',
    'packageVersion', 'compatibility', 'source', 'logo'], 'manifest');
  if (value.schema !== SCHEMA || value.version !== VERSION) throw fail('MANIFEST_VERSION_UNSUPPORTED', 'Unsupported adapter manifest schema or version');
  const id = string(value.id, 64, 'id');
  if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(id) || RESERVED_ADAPTER_IDS.has(id)) throw fail('INVALID_MANIFEST', 'Invalid or reserved adapter ID');
  const result = { schema: SCHEMA, version: VERSION, id, name: string(value.name, 100, 'name'), command: command(value.command), transports: {} };
  for (const key of ['vendor', 'description']) if (value[key] !== undefined) result[key] = string(value[key], key === 'vendor' ? 100 : 1000, key);
  if (value.homepage !== undefined) {
    const homepage = string(value.homepage, 2048, 'homepage');
    let url; try { url = new URL(homepage); } catch (_) { throw fail('INVALID_MANIFEST', 'Invalid homepage'); }
    if (url.protocol !== 'https:' || url.username || url.password) throw fail('INVALID_MANIFEST', 'Homepage must be an HTTPS information link');
    result.homepage = homepage;
  }
  fields(value.transports, ['cli', 'acp'], 'transports');
  if (value.transports.cli !== undefined) {
    const cli = value.transports.cli;
    fields(cli, ['args', 'prompt', 'output'], 'CLI transport');
    const mode = enumValue(cli.prompt, ['stdin', 'argument'], 'CLI prompt mode');
    const args = argv(cli.args, true);
    const placeholders = args.filter(argument => argument === '{prompt}').length;
    if (placeholders !== (mode === 'argument' ? 1 : 0)) throw fail('INVALID_MANIFEST', 'CLI prompt mode and arguments disagree');
    result.transports.cli = { args, prompt: mode, output: enumValue(cli.output, ['events', 'text'], 'CLI output mode') };
  }
  if (value.transports.acp !== undefined) {
    const acp = value.transports.acp;
    fields(acp, ['args', 'protocolVersion'], 'ACP transport');
    if (acp.protocolVersion !== 1) throw fail('MANIFEST_VERSION_UNSUPPORTED', 'Only ACP protocol version 1 is supported');
    result.transports.acp = { args: argv(acp.args, false), protocolVersion: 1 };
  }
  if (!Object.keys(result.transports).length) throw fail('INVALID_MANIFEST', 'At least one transport is required');
  const capabilities = value.capabilities || {};
  fields(capabilities, ['models', 'sessions', 'mcp'], 'capabilities');
  result.capabilities = {
    models: enumValue(capabilities.models ?? 'native-default', ['native-default', 'cli-flag', 'acp'], 'model selection strategy'),
    sessions: enumValue(capabilities.sessions ?? 'oneshot', ['oneshot', 'acp-load'], 'session strategy'),
    mcp: enumValue(capabilities.mcp ?? 'none', ['none', 'codex-cli', 'claude-cli', 'acp'], 'MCP injection strategy')
  };
  const cap = result.capabilities;
  if ((cap.models === 'acp' || cap.sessions === 'acp-load' || cap.mcp === 'acp') && !result.transports.acp) throw fail('INVALID_MANIFEST', 'ACP capabilities require an ACP transport');
  if ((cap.models === 'cli-flag' || ['codex-cli', 'claude-cli'].includes(cap.mcp)) && !result.transports.cli) throw fail('INVALID_MANIFEST', 'CLI capabilities require a CLI transport');
  if (cap.models === 'cli-flag') {
    if (typeof value.modelFlag !== 'string' || !/^--?[a-z][a-z0-9-]{0,39}$/.test(value.modelFlag)) throw fail('INVALID_MANIFEST', 'CLI model selection requires a literal flag');
    result.modelFlag = value.modelFlag;
  } else if (value.modelFlag !== undefined) throw fail('INVALID_MANIFEST', 'Model flag requires CLI model selection');
  Object.assign(result, normalizePackage(value));
  return freeze(result);
}

function fromLegacySpec(spec) {
  if (!spec || typeof spec !== 'object') throw fail('INVALID_MANIFEST', 'Missing legacy adapter');
  const transports = {};
  if (spec.cli) transports.cli = { args: spec.cli.args, prompt: spec.cli.stdin ? 'stdin' : 'argument', output: spec.cli.output === 'text' ? 'text' : 'events' };
  if (spec.acp) transports.acp = { args: spec.acp.args, protocolVersion: 1 };
  return normalizeManifest({ schema: SCHEMA, version: VERSION, id: spec.id, name: spec.name, command: spec.bin,
    ...(spec.vendor ? { vendor: spec.vendor } : {}), ...(spec.desc ? { description: spec.desc } : {}),
    ...(spec.site ? { homepage: spec.site } : {}), transports,
    capabilities: { models: 'native-default', sessions: spec.acp ? 'acp-load' : 'oneshot',
      mcp: spec.id === 'claude' ? 'claude-cli' : spec.acp ? 'acp' : 'none' } });
}
function toRuntimeSpec(input, { approvedExecutables = {} } = {}) {
  const manifest = normalizeManifest(input);
  const bin = own(approvedExecutables, manifest.id) ? approvedExecutables[manifest.id] : manifest.command;
  if (bin !== manifest.command && (typeof bin !== 'string' || !path.isAbsolute(bin) || /[\u0000-\u001f\u007f]/.test(bin))) {
    throw fail('INVALID_EXECUTABLE_MAPPING', 'Approved executable mapping must be an absolute local path');
  }
  const cli = manifest.transports.cli;
  return { id: manifest.id, name: manifest.name, vendor: manifest.vendor || '', bin,
    desc: manifest.description || '', site: manifest.homepage || '',
    cli: cli ? { args: [...cli.args], stdin: cli.prompt === 'stdin', ...(cli.output === 'text' ? { output: 'text' } : {}) } : null,
    acp: manifest.transports.acp ? { args: [...manifest.transports.acp.args] } : null,
    adapter: { schema: SCHEMA, version: VERSION, capabilities: { ...manifest.capabilities }, ...normalizePackage(manifest),
      ...(manifest.modelFlag ? { modelFlag: manifest.modelFlag } : {}) } };
}
function projectCapabilities(input, { negotiated = {}, hostAllowed = {} } = {}) {
  const manifest = normalizeManifest(input);
  const declared = { cli: !!manifest.transports.cli, acp: !!manifest.transports.acp,
    modelSelection: manifest.capabilities.models !== 'native-default', sessionLoad: manifest.capabilities.sessions === 'acp-load', mcp: manifest.capabilities.mcp !== 'none' };
  const observations = {}, effective = {};
  for (const feature of FEATURES) {
    observations[feature] = typeof negotiated[feature] === 'boolean' ? negotiated[feature] : 'unknown';
    effective[feature] = !declared[feature] ? 'unsupported' : hostAllowed[feature] === false ? 'disabled' : hostAllowed[feature] !== true ? 'unknown' :
      observations[feature] === true ? 'available' : observations[feature] === false ? 'unsupported' : 'unknown';
  }
  return freeze({ adapterId: manifest.id, declared, negotiated: observations, effective });
}

function createRegistry({ builtinSpecs = [], approvedExecutables = {} } = {}) {
  if (!Array.isArray(builtinSpecs)) throw fail('INVALID_MANIFEST', 'Built-in catalog must be an array');
  const manifests = new Map(), legacy = new Map();
  const mappings = Object.create(null);
  const executableMap = jsonCopy(approvedExecutables);
  fields(executableMap, Object.keys(executableMap), 'approved executable mapping');
  for (const [id, bin] of Object.entries(executableMap)) {
    if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(id) || RESERVED_ADAPTER_IDS.has(id) || typeof bin !== 'string' || !path.isAbsolute(bin) || /[\u0000-\u001f\u007f]/.test(bin)) {
      throw fail('INVALID_EXECUTABLE_MAPPING', 'Approved executable mapping must bind an adapter ID to an absolute local path');
    }
    mappings[id] = bin;
  }
  const appServerOnlyBuiltins = new Set();
  for (const spec of builtinSpecs) {
    // App Server-only built-ins (Codex) have no CLI/ACP manifest transport; reserve their IDs.
    if (spec && !spec.cli && !spec.acp && spec.appserver) { appServerOnlyBuiltins.add(spec.id); continue; }
    const manifest = fromLegacySpec(spec);
    if (manifests.has(manifest.id)) throw fail('ADAPTER_COLLISION', 'Duplicate built-in adapter: ' + manifest.id);
    manifests.set(manifest.id, manifest); legacy.set(manifest.id, structuredClone(spec));
  }
  const checkNew = (manifest, batch) => {
    if (manifests.has(manifest.id) || appServerOnlyBuiltins.has(manifest.id) || batch?.has(manifest.id)) throw fail('ADAPTER_COLLISION', 'Adapter ID is already registered: ' + manifest.id);
  };
  const registry = {
    get: id => manifests.get(id) || null,
    list: () => Object.freeze([...manifests.values()]),
    register(input, { source } = {}) {
      if (source !== 'approved-local') throw fail('LOCAL_APPROVAL_REQUIRED', 'Only explicitly approved local manifests may be registered');
      const manifest = normalizeManifest(input); checkNew(manifest); manifests.set(manifest.id, manifest); return manifest;
    },
    loadDirectory(directory, { source } = {}) {
      if (source !== 'approved-local') throw fail('LOCAL_APPROVAL_REQUIRED', 'An explicitly approved local manifest directory is required');
      if (typeof directory !== 'string' || !path.isAbsolute(directory)) throw fail('INVALID_MANIFEST_DIRECTORY', 'Manifest directory must be an absolute local path');
      const stat = fs.lstatSync(directory);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw fail('INVALID_MANIFEST_DIRECTORY', 'Manifest directory must be a real local directory');
      const names = fs.readdirSync(directory).filter(name => name.endsWith('.json')).sort();
      if (names.length > MAX_DIRECTORY_MANIFESTS) throw fail('MANIFEST_LIMIT', 'Too many adapter manifests');
      const batch = new Map();
      for (const name of names) {
        const filename = path.join(directory, name);
        let fd;
        try {
          if (fs.lstatSync(filename).isSymbolicLink()) throw fail('INVALID_MANIFEST_FILE', 'Manifest symlinks are not allowed');
          const before = fs.lstatSync(filename);
          if (!before.isFile() || before.isSymbolicLink()) throw fail('INVALID_MANIFEST_FILE', 'Manifest must be a regular local file');
          fd = fs.openSync(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
          const file = fs.fstatSync(fd);
          if (!file.isFile()) throw fail('INVALID_MANIFEST_FILE', 'Manifest must be a regular local file');
          if (file.size > MAX_MANIFEST_BYTES) throw fail('MANIFEST_TOO_LARGE', 'Manifest exceeds the size limit');
          const bytes = Buffer.alloc(MAX_MANIFEST_BYTES + 1);
          let count = 0;
          while (count < bytes.length) {
            const read = fs.readSync(fd, bytes, count, bytes.length - count, count);
            if (!read) break;
            count += read;
          }
          if (count > MAX_MANIFEST_BYTES) throw fail('MANIFEST_TOO_LARGE', 'Manifest exceeds the size limit');
          const encoded = bytes.subarray(0, count), text = encoded.toString('utf8');
          if (!Buffer.from(text, 'utf8').equals(encoded)) throw fail('INVALID_MANIFEST', 'Manifest must use valid UTF-8');
          let parsed; try { parsed = JSON.parse(text); }
          catch (_) { throw fail('INVALID_MANIFEST', 'Manifest is not valid JSON: ' + name); }
          const manifest = normalizeManifest(parsed); checkNew(manifest, batch); batch.set(manifest.id, manifest);
        } finally { if (fd !== undefined) fs.closeSync(fd); }
      }
      for (const [id, manifest] of batch) manifests.set(id, manifest);
      return Object.freeze([...batch.values()]);
    },
    toRuntimeSpec(id) {
      const manifest = manifests.get(id);
      if (!manifest) return null;
      const result = toRuntimeSpec(manifest, { approvedExecutables: mappings });
      // Preserve built-in informational metadata without admitting those fields
      // through the installed manifest schema.
      const original = legacy.get(id);
      for (const key of ['acpNote', 'appserver']) if (original?.[key] !== undefined) result[key] = structuredClone(original[key]);
      return result;
    },
    digest(id) {
      const manifest = manifests.get(id);
      return manifest ? crypto.createHash('sha256').update(JSON.stringify(manifest)).digest('hex') : null;
    }
  };
  return Object.freeze(registry);
}

module.exports = { SCHEMA, VERSION, MAX_MANIFEST_BYTES, MAX_DIRECTORY_MANIFESTS, FEATURES,
  normalizeManifest, fromLegacySpec, toRuntimeSpec, projectCapabilities, createRegistry };
