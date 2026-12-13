'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { SharedDesktopHost } = require('../desktop-runtime/shared-host');
const { LinuxDesktop } = require('../desktop-runtime/linux-desktop');
const { validateDesktopConfig, readDesktopConfig } = require('../desktop-runtime/config');
const { DesktopRuntimeClient } = require('../src/desktop-runtime-client');
const { DesktopScreenDriver, ACCEPTANCE_VERSION } = require('../src/desktop-screen-driver');
const { LocalExecutionHost } = require('../src/execution-hosts');
const { NodeRuntime } = require('../node/runtime');
const { ScreenManager } = require('../src/screen');
const { BrowserScreenDriver } = require('../src/screen-driver');
const image = Buffer.alloc(24);
Buffer.from('89504e470d0a1a0a', 'hex').copy(image);
image.writeUInt32BE(1280, 16); image.writeUInt32BE(820, 20);
const dataUrl = 'data:image/png;base64,' + image.toString('base64');

async function fixture(t, ids = ['alpha', 'beta'], mutate = () => {}, configure = () => {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ob-shared-')));
  const config = { version: 1, acceptanceVersion: ACCEPTANCE_VERSION,
    runtimes: Object.fromEntries(ids.map(id => [id, { socketPath: path.join(dir, id + '.sock') }])) };
  configure(config, dir);
  const host = new SharedDesktopHost({ config, home: path.join(dir, 'homes'), workspace: path.join(dir, 'workspace'),
    backendFactory(options) {
      const files = new LinuxDesktop(options);
      return { ...options, filesBackend: files, available: true, calls: [], started: false,
        async start() { this.started = true; },
        async close() { this.started = false; },
        async capture() { return { dataUrl, width: 1280, height: 820 }; },
        async act(action, { state }) { state.dispatched = true; this.calls.push(action); await mutate(this); },
        async launch(app, { state }) { state.dispatched = true; this.calls.push(app); },
        async reset() {}, interrupt() {},
        files: () => files.files(), read: name => files.read(name), write: (...args) => files.write(...args)
      };
    } });
  await host.start();
  const cleanup = [];
  t.after(async () => { try { for (const fn of cleanup) await fn(); } finally { await host.stop(); fs.rmSync(dir, { recursive: true, force: true }); } });
  const client = id => new DesktopRuntimeClient({ botId: id, socketPath: typeof config.runtimes[id] === 'string' ? config.runtimes[id] : config.runtimes[id].socketPath });
  return { dir, config, host, client, cleanup };
}
const target = value => ({ sessionId: value.sessionId, runtimeGeneration: value.runtimeGeneration });

test('one shared host exposes many lazy Bot runtimes with separate homes and shared files', async t => {
  const { host, client } = await fixture(t, ['alpha', 'beta', 'gamma', 'delta']);
  assert.equal(host.status().bots.length, 4);
  assert(host.status().bots.every(bot => !bot.ready));
  const a = client('alpha'), b = client('beta');
  const [ah, bh] = await Promise.all([a.request('/open'), b.request('/open')]);
  assert.notEqual(ah.runtimeId, bh.runtimeId);
  assert.notEqual(ah.sessionId, bh.sessionId);
  const aa = host.entries.get('alpha').backend, bb = host.entries.get('beta').backend;
  assert.notEqual(aa.home, bb.home);
  assert.equal(aa.workspace, bb.workspace);
  assert.equal(host.entries.get('gamma').backend.started, false);
  const written = await a.request('/file/write', { ...target(ah), requestId: 'shared_file_1',
    name: 'team.txt', dataBase64: Buffer.from('共享成果').toString('base64') });
  assert.equal(written.ok, true);
  const read = await b.request('/file/read', { sessionId: bh.sessionId, name: 'team.txt' });
  assert.equal(Buffer.from(read.dataBase64, 'base64').toString(), '共享成果');
  const cross = await b.request('/act', { ...target(ah), requestId: 'wrong_session', action: { type: 'key', key: 'Enter' } });
  assert.equal(cross.code, 'DESKTOP_SESSION_STALE');
  assert.equal(bb.calls.length, 0);
  await a.request('/close', target(ah));
  assert.equal(aa.started, false);
  assert.equal(bb.started, true);
  assert.equal((await b.request('/capture', { sessionId: bh.sessionId })).ok, true);
  assert.notEqual((await a.request('/open')).sessionId, ah.sessionId);
  assert.equal(fs.readFileSync(path.join(aa.workspace, 'team.txt'), 'utf8'), '共享成果');
});

test('existing Node screen driver routes input/takeover independently through shared host sockets', async t => {
  const { dir, host, config, cleanup } = await fixture(t);
  const driver = new DesktopScreenDriver({ ...config, dir });
  new LocalExecutionHost({ dir, screenDrivers: [driver], runAgentTask() {} });
  cleanup.push(() => driver.shutdown());
  for (const id of ['alpha', 'beta']) assert.equal((await driver.open(id, { actor: 'agent' })).ok, true);
  const a = await driver.capture('alpha', { actor: 'agent', persist: false });
  const b = await driver.capture('beta', { actor: 'agent', persist: false });
  const opts = frame => ({ actor: 'agent', generation: frame.generation, inputRevision: frame.inputRevision });
  driver.control('alpha', 'takeover');
  assert.equal((await driver.act('alpha', { type: 'key', key: 'Enter' }, opts(a))).ok, false);
  assert.equal((await driver.act('beta', { type: 'type', text: 'beta only' }, opts(b))).ok, true);
  assert.equal(host.entries.get('alpha').backend.calls.length, 0);
  assert.deepEqual(host.entries.get('beta').backend.calls, [{ type: 'type', text: 'beta only' }]);
  assert.equal((await driver.act('beta', { type: 'key', key: 'Enter' }, opts(b))).code, 'SCREEN_NEEDS_OBSERVATION');
});

test('a blocked Bot queue does not block another Bot; same request never replays', async t => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const { client, host } = await fixture(t, ['alpha', 'beta'], backend => backend.home.endsWith('alpha') ? pending : undefined);
  const a = client('alpha'), b = client('beta');
  const ah = await a.request('/open'), bh = await b.request('/open');
  const body = { ...target(ah), requestId: 'request_once', action: { type: 'key', key: 'Enter' } };
  const first = a.request('/act', body), duplicate = a.request('/act', body);
  try {
    assert.equal((await b.request('/act', { ...target(bh), requestId: 'request_beta', action: { type: 'key', key: 'Enter' } })).ok, true);
  } finally { release(); }
  assert.equal((await first).ok, true); assert.equal((await duplicate).ok, true);
  assert.equal(host.entries.get('alpha').backend.calls.length, 1);
});

test('partial startup refuses occupied endpoint and rolls back only its own sockets', async t => {
  const { dir, config, client } = await fixture(t);
  const other = new SharedDesktopHost({ config: { version: 1, runtimes: {
    gamma: { socketPath: path.join(dir, 'gamma.sock') }, alpha: config.runtimes.alpha
  } }, home: path.join(dir, 'other'), workspace: path.join(dir, 'workspace'),
  backendFactory: () => ({ available: true, async close() {} }) });
  await assert.rejects(other.start(), { code: 'DESKTOP_SOCKET_EXISTS' });
  assert.equal(fs.existsSync(path.join(dir, 'gamma.sock')), false);
  assert.equal((await client('alpha').request('/health')).ok, true);
});

test('trusted shared config rejects alias sockets, duplicate identity and traversal before allocation', t => {
  for (const runtimes of [
    { alpha: '/tmp/same.sock', beta: '/tmp/same.sock' },
    { alpha: { socketPath: '/tmp/a', runtimeId: 'same' }, beta: { socketPath: '/tmp/b', runtimeId: 'same' } },
    { '../alpha': '/tmp/a' }, { alpha: { socketPath: '/tmp/a', display: ':1' } }
  ]) assert.throws(() => validateDesktopConfig({ version: 1, runtimes }), { code: 'BAD_DESKTOP_CONFIG' });
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ob-config-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'desktop.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, runtimes: { alpha: '/tmp/a' } }), { mode: 0o600 });
  assert.equal(readDesktopConfig(file).version, 1);
  fs.chmodSync(file, 0o666);
  assert.throws(() => readDesktopConfig(file), { code: 'BAD_DESKTOP_CONFIG' });
});


test('trusted per-Bot workspace overrides bind file roots and process cwd without changing the default Bot', async t => {
  const { dir, host, client } = await fixture(t, ['alpha', 'beta'], () => {}, (config, root) => {
    config.runtimes.alpha.workspace = path.join(root, 'private-alpha');
    config.runtimes.beta = config.runtimes.beta.socketPath; // Legacy string entries retain the global workspace.
  });
  const alpha = host.entries.get('alpha').backend, beta = host.entries.get('beta').backend;
  assert.equal(alpha.workspace, path.join(dir, 'private-alpha'));
  assert.equal(beta.workspace, path.join(dir, 'workspace'));
  assert.notEqual(alpha.workspace, beta.workspace);
  const a = client('alpha'), b = client('beta'), ah = await a.request('/open'), bh = await b.request('/open');
  for (const [connection, health, content] of [[a, ah, 'alpha only'], [b, bh, 'beta only']]) {
    assert.equal((await connection.request('/file/write', { ...target(health), requestId: 'workspace_write_1',
      name: 'same.txt', dataBase64: Buffer.from(content).toString('base64') })).ok, true);
  }
  for (const [connection, health, backend, content] of [[a, ah, alpha, 'alpha only'], [b, bh, beta, 'beta only']]) {
    const read = await connection.request('/file/read', { sessionId: health.sessionId, name: 'same.txt' });
    assert.equal(Buffer.from(read.dataBase64, 'base64').toString(), content);
    assert.equal(fs.readFileSync(path.join(backend.workspace, 'same.txt'), 'utf8'), content);
    const listed = await connection.request('/files', { sessionId: health.sessionId });
    assert.deepEqual(listed.files.map(file => file.name), ['same.txt']);
  }
  const overridden = await b.request('/file/write', { ...target(bh), requestId: 'workspace_attack',
    workspace: alpha.workspace, name: 'injected.txt', dataBase64: Buffer.from('wrong root').toString('base64') });
  assert.equal(overridden.ok, false, 'request-time workspace remains forbidden');
  assert.equal(fs.existsSync(path.join(alpha.workspace, 'injected.txt')), false);
  assert.equal(fs.existsSync(path.join(beta.workspace, 'injected.txt')), false);
  const launched = [];
  for (const backend of [alpha, beta]) {
    const files = backend.filesBackend;
    files.spawnProcess = (file, args, options) => {
      launched.push({ file, cwd: options.cwd });
      const child = new EventEmitter(); child.stdin = new PassThrough();
      setImmediate(() => child.emit('close', 0, null)); return child;
    };
    await files.child('/fixture/editor', [], { env: {} }).result;
  }
  assert.deepEqual(launched.map(call => call.cwd), [alpha.workspace, beta.workspace]);
});

test('trusted config rejects invalid workspace values while omitted workspace stays compatible', () => {
  for (const workspace of ['', 'relative/path', null, 42, {}, '/absolute/with\0nul']) {
    assert.throws(() => validateDesktopConfig({ version: 1, runtimes: { alpha: { socketPath: '/managed/a.sock', workspace } } }), { code: 'BAD_DESKTOP_CONFIG' });
  }
  for (const alpha of ['/managed/a.sock', { socketPath: '/managed/a.sock' }, { socketPath: '/managed/a.sock', workspace: '/managed/work' }]) {
    assert.equal(validateDesktopConfig({ version: 1, runtimes: { alpha } }).version, 1);
  }
});

test('Node advertises desktop from operator file with a supervisor-only workspace', async t => {
  const { dir, config, host, cleanup } = await fixture(t, ['alpha'], () => {}, (value, root) => {
    value.runtimes.alpha.workspace = path.join(root, 'private-alpha');
    value.runtimes.alpha.runtimeId = 'runtime_alpha';
  });
  const file = path.join(dir, 'desktop.json');
  fs.writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
  const runtime = new NodeRuntime({ home: path.join(dir, 'node'), startChannels: false });
  cleanup.push(() => runtime.stop());
  const screens = new BrowserScreenDriver({ manager: new ScreenManager({ dir: runtime.home,
    createWindow() { throw Error('browser must not open for desktop'); } }) });
  const execution = runtime.enableExecution({ screens, desktopConfigPath: file });
  await execution.desktopProbe;
  const description = execution.describe();
  assert.equal(description.desktopWarning, '');
  assert.equal(description.screenDrivers.find(driver => driver.id === 'linux-desktop')?.available, true);
  assert.equal(execution.desktopScreens.entries.get('alpha').pinnedRuntimeId, 'runtime_alpha');
  assert.equal(host.entries.get('alpha').backend.workspace, config.runtimes.alpha.workspace);
  assert.deepEqual(readDesktopConfig(file), config, 'supervisor retains the full validated config');
  for (const patch of [{ workspace: 'relative/path' }, { workspace: null }, { display: ':99' }]) {
    fs.writeFileSync(file, JSON.stringify({ ...config, runtimes: { alpha: { ...config.runtimes.alpha, ...patch } } }));
    assert.throws(() => readDesktopConfig(file), { code: 'BAD_DESKTOP_CONFIG' });
  }
  assert.throws(() => new DesktopScreenDriver({ runtimes: config.runtimes }), { code: 'BAD_DESKTOP_RUNTIME' },
    'programmatic driver mappings retain their strict address-only contract');
});

test('workspace override rejects linked ancestors, symlinks, non-directories and public permissions before backend allocation', async t => {
  for (const kind of ['symlink', 'linked-ancestor', 'file', 'public-mode']) await t.test(kind, async sub => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ob-unsafe-'))), destination = path.join(dir, 'target');
    fs.mkdirSync(destination, { mode: 0o700 });
    let workspace = path.join(dir, 'override');
    if (kind === 'symlink') fs.symlinkSync(destination, workspace);
    else if (kind === 'linked-ancestor') {
      fs.symlinkSync(destination, workspace); workspace = path.join(workspace, 'must-not-create');
    } else if (kind === 'file') fs.writeFileSync(workspace, 'regular file', { mode: 0o600 });
    else {
      fs.mkdirSync(workspace, { mode: 0o755 });
      // A private CI umask can strip the public bits from mkdir's mode.
      fs.chmodSync(workspace, 0o755);
      assert.equal(fs.statSync(workspace).mode & 0o777, 0o755);
    }
    let allocations = 0;
    const host = new SharedDesktopHost({ home: path.join(dir, 'homes'), workspace: path.join(dir, 'default'),
      config: { version: 1, runtimes: { alpha: { socketPath: path.join(dir, 'a.sock'), workspace } } },
      backendFactory() { allocations++; throw Error('unsafe workspace reached backend'); } });
    sub.after(async () => { await host.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
    await assert.rejects(host.start(), { code: 'BAD_DESKTOP_CONFIG' });
    assert.equal(allocations, 0);
    assert.equal(fs.existsSync(path.join(dir, 'a.sock')), false);
    assert.equal(fs.existsSync(path.join(destination, 'must-not-create')), false, 'no mkdir through a linked ancestor');
  });
});
