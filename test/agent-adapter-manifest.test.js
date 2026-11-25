'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CATALOG } = require('../src/agents');
const { SCHEMA, VERSION, MAX_MANIFEST_BYTES, normalizeManifest, fromLegacySpec,
  toRuntimeSpec, createRegistry, projectCapabilities } = require('../src/agent-adapter-manifest');

function profile(id = 'owned-agent') {
  return { schema: SCHEMA, version: VERSION, id, name: 'Owned agent', command: 'owned-agent',
    transports: { cli: { args: ['-p', '{prompt}'], prompt: 'argument', output: 'text' } } };
}
const clone = value => structuredClone(value);
const approved = { source: 'approved-local' };
function directory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-adapter-manifest-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('legacy catalog wraps all existing transports without claiming a successful handshake', () => {
  const registry = createRegistry({ builtinSpecs: CATALOG });
  // App Server-only built-ins (Codex) have no CLI/ACP transport to wrap; their IDs stay reserved.
  const appServerOnly = CATALOG.filter(spec => !spec.cli && !spec.acp && spec.appserver);
  assert.deepEqual(appServerOnly.map(spec => spec.id), ['codex']);
  for (const spec of appServerOnly) assert.equal(registry.get(spec.id), null);
  assert.equal(registry.list().length, CATALOG.length - appServerOnly.length);
  for (const spec of CATALOG.filter(item => !appServerOnly.includes(item))) {
    const manifest = registry.get(spec.id), runtime = registry.toRuntimeSpec(spec.id);
    assert.deepEqual(runtime.cli, spec.cli || null);
    assert.deepEqual(runtime.acp, spec.acp || null);
    assert.equal(runtime.bin, spec.bin);
    assert.equal(runtime.name, spec.name);
    assert.deepEqual(projectCapabilities(manifest).negotiated,
      { cli: 'unknown', acp: 'unknown', modelSelection: 'unknown', sessionLoad: 'unknown', mcp: 'unknown' });
    if (spec.appserver) assert.deepEqual(runtime.appserver, spec.appserver);
    if (spec.acpNote) assert.equal(runtime.acpNote, spec.acpNote);
  }
  assert.equal(registry.get('not-in-the-catalog'), null);
});

test('registration requires an explicitly approved local profile and cannot replace built-ins', () => {
  const registry = createRegistry({ builtinSpecs: CATALOG });
  assert.throws(() => registry.register(profile()), { code: 'LOCAL_APPROVAL_REQUIRED' });
  assert.throws(() => registry.register(profile(), { source: 'remote-marketplace' }), { code: 'LOCAL_APPROVAL_REQUIRED' });
  const installed = registry.register(profile(), approved);
  assert.equal(installed.id, 'owned-agent');
  assert.throws(() => registry.register(profile(), approved), { code: 'ADAPTER_COLLISION' });
  assert.throws(() => registry.register(profile('codex'), approved), { code: 'ADAPTER_COLLISION' }, 'App Server-only Codex ID stays reserved');
  assert.equal(registry.get('codex'), null);
  assert.throws(() => registry.register(profile('claude'), approved), { code: 'ADAPTER_COLLISION' });
  assert.equal(registry.get('claude').command, 'claude');
});

test('registry results are immutable copies and runtime argument edits do not mutate the registry', () => {
  const registry = createRegistry(), input = profile();
  const manifest = registry.register(input, approved);
  input.transports.cli.args[0] = 'changed';
  assert.equal(manifest.transports.cli.args[0], '-p');
  assert.throws(() => { manifest.transports.cli.args[0] = 'changed'; }, TypeError);
  assert.throws(() => registry.list().push(profile()), TypeError);
  const runtime = registry.toRuntimeSpec(input.id);
  runtime.cli.args.push('--new');
  assert.deepEqual(registry.toRuntimeSpec(input.id).cli.args, ['-p', '{prompt}']);
});

test('JSON-only validation rejects functions, accessors, prototypes, cycles and sparse arrays without evaluating code', () => {
  let invoked = 0;
  const accessor = profile();
  Object.defineProperty(accessor, 'name', { enumerable: true, get() { invoked++; return 'Unsafe'; } });
  const arrayAccessor = profile();
  Object.defineProperty(arrayAccessor.transports.cli.args, '0', { enumerable: true, get() { invoked++; return '-p'; } });
  const cycle = profile(); cycle.extra = cycle;
  const sparse = profile(); delete sparse.transports.cli.args[0];
  for (const value of [accessor, arrayAccessor, cycle, sparse, { ...profile(), extra: () => {} },
    Object.assign(Object.create({ inherited: true }), profile()), JSON.parse('{"__proto__":{},"schema":"x"}')]) {
    assert.throws(() => normalizeManifest(value), { code: 'INVALID_MANIFEST' });
  }
  assert.equal(invoked, 0);
});

test('unsupported schemas and authority-like manifest fields are rejected instead of silently promoted', () => {
  assert.throws(() => normalizeManifest({ ...profile(), version: 2 }), { code: 'MANIFEST_VERSION_UNSUPPORTED' });
  for (const extra of [{ verified: true }, { env: { TOKEN: 'not-accepted' } }, { shell: true },
    { execute: 'arbitrary' }, { install: { url: 'https://example.test/a.sh' } }, { permissions: ['desktop'] }]) {
    assert.throws(() => normalizeManifest({ ...profile(), ...extra }), { code: 'INVALID_MANIFEST' });
  }
});

test('execution presets reject shells, runtimes, installers, remote commands and expansion syntax', () => {
  for (const command of ['sh', 'bash', 'env', 'node', 'python3', 'npx', 'npm.cmd', 'powershell.exe',
    'uvx', 'curl', '/tmp/owned-agent', '../owned-agent', 'https://example.test/agent', 'owned-agent --evil']) {
    assert.throws(() => normalizeManifest({ ...profile(), command }), { code: 'INVALID_MANIFEST' });
  }
  for (const arg of ['$(id)', '`id`', 'x;id', 'x|id', 'https://example.test/agent.js', '{script}', '\n']) {
    const input = profile(); input.transports.cli.args.unshift(arg);
    assert.throws(() => normalizeManifest(input), { code: 'INVALID_MANIFEST' });
  }
  const input = profile(); input.command = 'codebuddy';
  assert.equal(normalizeManifest(input).command, 'codebuddy');
});

test('only trusted executable mapping supplies an absolute executable, without placing it in portable metadata', () => {
  const registry = createRegistry({ approvedExecutables: { 'owned-agent': '/owned/install/owned-agent' } });
  registry.register(profile(), approved);
  assert.equal(registry.get('owned-agent').command, 'owned-agent');
  assert.equal(registry.toRuntimeSpec('owned-agent').bin, '/owned/install/owned-agent');
  assert.equal(registry.toRuntimeSpec('missing'), null);
  assert.throws(() => toRuntimeSpec(profile(), { approvedExecutables: { 'owned-agent': '../other' } }), { code: 'INVALID_EXECUTABLE_MAPPING' });
  assert.throws(() => toRuntimeSpec(profile(), { approvedExecutables: { 'owned-agent': 'https://example.test/agent' } }), { code: 'INVALID_EXECUTABLE_MAPPING' });
});

test('transport combinations require one unambiguous prompt channel and supported protocol version', () => {
  for (const cli of [{ args: ['-p'], prompt: 'argument', output: 'text' },
    { args: ['{prompt}', '{prompt}'], prompt: 'argument', output: 'text' },
    { args: ['-p', '{prompt}'], prompt: 'stdin', output: 'events' },
    { args: ['--prompt={prompt}'], prompt: 'argument', output: 'events' }]) {
    assert.throws(() => normalizeManifest({ ...profile(), transports: { cli } }), { code: 'INVALID_MANIFEST' });
  }
  assert.throws(() => normalizeManifest({ ...profile(), transports: {} }), { code: 'INVALID_MANIFEST' });
  assert.throws(() => normalizeManifest({ ...profile(), transports: { acp: { args: ['acp'], protocolVersion: 2 } } }), { code: 'MANIFEST_VERSION_UNSUPPORTED' });
  assert.throws(() => normalizeManifest({ ...profile(), transports: { acp: { args: ['{prompt}'], protocolVersion: 1 } } }), { code: 'INVALID_MANIFEST' });
});

test('capability strategies cannot invent the required transport or a model flag', () => {
  for (const capabilities of [{ models: 'acp' }, { sessions: 'acp-load' }, { mcp: 'acp' }, { models: 'cli-flag' }]) {
    assert.throws(() => normalizeManifest({ ...profile(), capabilities }), { code: 'INVALID_MANIFEST' });
  }
  const manifest = normalizeManifest({ ...profile(), capabilities: { models: 'cli-flag' }, modelFlag: '--model' });
  assert.equal(toRuntimeSpec(manifest).adapter.modelFlag, '--model');
  assert.throws(() => normalizeManifest({ ...profile(), modelFlag: '--model' }), { code: 'INVALID_MANIFEST' });
});

test('effective capability requires declaration, matching live observation, and an explicit host decision', () => {
  const manifest = fromLegacySpec(CATALOG.find(spec => spec.id === 'opencode'));
  assert.equal(projectCapabilities(manifest, { negotiated: { acp: true } }).effective.acp, 'unknown');
  let snapshot = projectCapabilities(manifest, { negotiated: { acp: true, sessionLoad: true, mcp: true, modelSelection: true },
    hostAllowed: { acp: true, sessionLoad: false, mcp: true, modelSelection: true } });
  assert.deepEqual(snapshot.effective, { cli: 'unknown', acp: 'available', modelSelection: 'unsupported', sessionLoad: 'disabled', mcp: 'available' });
  snapshot = projectCapabilities(manifest, { negotiated: { acp: false, sessionLoad: 'true' }, hostAllowed: { acp: true, sessionLoad: true } });
  assert.equal(snapshot.effective.acp, 'unsupported');
  assert.equal(snapshot.effective.sessionLoad, 'unknown');
  assert.equal(snapshot.negotiated.sessionLoad, 'unknown');
});

test('approved local directory loads JSON profiles only and leaves source files untouched', t => {
  const dir = directory(t), registry = createRegistry();
  const input = JSON.stringify(profile()), filename = path.join(dir, 'owned.json');
  fs.writeFileSync(filename, input);
  fs.writeFileSync(path.join(dir, 'ignored.js'), 'throw new Error("never execute")');
  assert.throws(() => registry.loadDirectory(dir), { code: 'LOCAL_APPROVAL_REQUIRED' });
  assert.throws(() => registry.loadDirectory('https://example.test/catalog', approved), { code: 'INVALID_MANIFEST_DIRECTORY' });
  assert.equal(registry.loadDirectory(dir, approved).length, 1);
  assert.equal(fs.readFileSync(filename, 'utf8'), input);
  assert.equal(registry.list().length, 1);
  assert.throws(() => registry.loadDirectory(dir, approved), { code: 'ADAPTER_COLLISION' });
});

test('directory loading is atomic if one profile is malformed or collides with a built-in', t => {
  const dir = directory(t), registry = createRegistry({ builtinSpecs: CATALOG });
  fs.writeFileSync(path.join(dir, 'a-valid.json'), JSON.stringify(profile()));
  fs.writeFileSync(path.join(dir, 'b-invalid.json'), '{bad json');
  assert.throws(() => registry.loadDirectory(dir, approved), { code: 'INVALID_MANIFEST' });
  assert.equal(registry.get('owned-agent'), null);
  fs.writeFileSync(path.join(dir, 'b-invalid.json'), JSON.stringify(profile('codex')));
  assert.throws(() => registry.loadDirectory(dir, approved), { code: 'ADAPTER_COLLISION' });
  assert.equal(registry.get('owned-agent'), null);
});

test('duplicate IDs in one directory do not partially register', t => {
  const dir = directory(t), registry = createRegistry();
  for (const name of ['a.json', 'b.json']) fs.writeFileSync(path.join(dir, name), JSON.stringify(profile()));
  assert.throws(() => registry.loadDirectory(dir, approved), { code: 'ADAPTER_COLLISION' });
  assert.equal(registry.list().length, 0);
});

test('local directory loader rejects oversized files, symlinks, and non-regular JSON entries', t => {
  const dir = directory(t), registry = createRegistry(), file = path.join(dir, 'a.json');
  fs.writeFileSync(file, ' '.repeat(MAX_MANIFEST_BYTES + 1));
  assert.throws(() => registry.loadDirectory(dir, approved), { code: 'MANIFEST_TOO_LARGE' });
  fs.rmSync(file);
  const target = path.join(dir, 'target.txt'); fs.writeFileSync(target, JSON.stringify(profile()));
  fs.symlinkSync(target, file);
  assert.throws(() => registry.loadDirectory(dir, approved));
  fs.rmSync(file); fs.mkdirSync(file);
  assert.throws(() => registry.loadDirectory(dir, approved), { code: 'INVALID_MANIFEST_FILE' });
  const link = path.join(dir, 'linked'); fs.symlinkSync(dir, link);
  assert.throws(() => registry.loadDirectory(link, approved), { code: 'INVALID_MANIFEST_DIRECTORY' });
});

test('large declarations and directory counts have fixed bounds; digest changes only with declared configuration', t => {
  assert.throws(() => normalizeManifest({ ...profile(), description: 'x'.repeat(MAX_MANIFEST_BYTES) }), { code: 'MANIFEST_TOO_LARGE' });
  const dir = directory(t), registry = createRegistry();
  for (let i = 0; i < 65; i++) fs.writeFileSync(path.join(dir, String(i) + '.json'), '{}');
  assert.throws(() => registry.loadDirectory(dir, approved), { code: 'MANIFEST_LIMIT' });
  registry.register(profile(), approved);
  const digest = registry.digest('owned-agent');
  assert.match(digest, /^[a-f0-9]{64}$/);
  assert.equal(digest, registry.digest('owned-agent'));
  assert.equal(registry.digest('missing'), null);
  const other = createRegistry(), changed = clone(profile()); changed.transports.cli.output = 'events';
  other.register(changed, approved);
  assert.notEqual(digest, other.digest('owned-agent'));
});

test('reserved API engine IDs (dsh, legacy, default, auto) are rejected in manifests and executable mappings', () => {
  const registry = createRegistry({ builtinSpecs: CATALOG });
  for (const reservedId of ['dsh', 'legacy', 'default', 'auto']) {
    assert.throws(() => normalizeManifest(profile(reservedId)), { code: 'INVALID_MANIFEST' });
    assert.throws(() => registry.register(profile(reservedId), approved), { code: 'INVALID_MANIFEST' });
    assert.throws(() => createRegistry({ approvedExecutables: { [reservedId]: '/usr/local/bin/' + reservedId } }), { code: 'INVALID_EXECUTABLE_MAPPING' });
  }
});
