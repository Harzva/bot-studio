'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { CodexAppServerHostManager } = require('../src/codex-appserver-host');

function fakeSpawn(script) {
  const calls = [];
  const spawn = (bin, args, options) => {
    const key = args.join(' ');
    calls.push({ bin, args: [...args], options });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.killed = false;
    child.kill = () => { child.killed = true; };
    const reply = script[key];
    setImmediate(() => {
      if (reply && reply.hang) return;
      if (!reply) { child.emit('close', 1); return; }
      if (reply.stdout != null) child.stdout.emit('data', reply.stdout);
      if (reply.stderr != null) child.stderr.emit('data', reply.stderr);
      child.emit('close', reply.code ?? 0);
    });
    return child;
  };
  return { spawn, calls };
}

async function socketFixture(t, { outside = false } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-host-home-')));
  const other = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-host-other-')));
  t.after(() => { try { fs.chmodSync(home, 0o700); } catch (_) {} fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(other, { recursive: true, force: true }); });
  const codexPath = path.join(home, 'codex');
  fs.writeFileSync(codexPath, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(codexPath, 0o700);
  const socketPath = path.join(outside ? other : home, 'daemon.sock');
  const server = net.createServer(socket => socket.end());
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve); });
  fs.chmodSync(socketPath, 0o600);
  t.after(() => { try { server.close(); } catch (_) {} });
  const stat = fs.statSync(home);
  return { home, other, socketPath, server, codexPath,
    context: { bin: codexPath, env: { CODEX_HOME: home }, cwd: home,
      home: { id: 'aaaaaaaaaaaa', path: home, identity: `${stat.dev}:${stat.ino}` } } };
}

const versionFor = (socketPath, managedCodexPath) => ({ stdout: JSON.stringify({ socketPath, version: '0.165.0', pid: 4242, managedCodexPath }) });
const startFor = (socketPath, managedCodexPath) => ({ stdout: JSON.stringify({ socketPath, version: '0.165.0', pid: 4242, managedCodexPath, running: true }) });

test('missing package falls back to direct with a safe error code', async () => {
  const fixture = await socketFixture(test);
  const fake = fakeSpawn({
    'app-server daemon version': { code: 1, stdout: '', stderr: 'this CLI has no complete local package' },
    'app-server daemon start': { code: 1, stdout: '', stderr: 'this CLI has no complete local package' }
  });
  const host = new CodexAppServerHostManager({ spawn: fake.spawn, platform: 'darwin' });
  const result = await host.probe(fixture.context);
  assert.equal(result.backend, 'direct');
  assert.equal(result.reason, 'daemon-unavailable');
  assert.deepEqual(result.probeError, { code: 'CODEX_DAEMON_START_FAILED' });
  assert.equal(JSON.stringify(result).includes('complete local package'), false);
  assert.equal(fake.calls.length, 2);
});

test('an already running daemon is external and never owned', async () => {
  const fixture = await socketFixture(test);
  const fake = fakeSpawn({ 'app-server daemon version': versionFor(fixture.socketPath, fixture.codexPath) });
  const host = new CodexAppServerHostManager({ spawn: fake.spawn, platform: 'darwin' });
  const result = await host.probe(fixture.context);
  assert.equal(result.backend, 'daemon');
  assert.equal(result.reason, 'daemon-external');
  assert.equal(result.daemon.owned, false);
  assert.equal(result.daemon.socketPath, fixture.socketPath);
  assert.equal(fake.calls.length, 1);
  const ensured = await host.ensureDaemon(fixture.context);
  assert.equal(ensured.owned, false);
  assert.equal(ensured.startedNow, false);
});

test('a daemon built from a different Codex binary falls back to direct', async t => {
  const fixture = await socketFixture(t);
  const otherCodex = path.join(fixture.other, 'codex');
  fs.writeFileSync(otherCodex, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(otherCodex, 0o700);
  const fake = fakeSpawn({ 'app-server daemon version': versionFor(fixture.socketPath, otherCodex) });
  const host = new CodexAppServerHostManager({ spawn: fake.spawn, platform: 'darwin' });
  const result = await host.probe(fixture.context);
  assert.equal(result.backend, 'direct');
  assert.deepEqual(result.probeError, { code: 'CODEX_DAEMON_BINARY_CHANGED' });
});

test('a reused socket path is never promoted to owned', async t => {
  const fixture = await socketFixture(t);
  const script = {
    'app-server daemon version': { code: 1 },
    'app-server daemon start': startFor(fixture.socketPath, fixture.codexPath)
  };
  const fake = fakeSpawn(script);
  const host = new CodexAppServerHostManager({ spawn: fake.spawn, platform: 'darwin' });
  assert.equal((await host.probe(fixture.context)).daemon.owned, true);

  await new Promise(resolve => fixture.server.close(resolve));
  if (fs.existsSync(fixture.socketPath)) fs.unlinkSync(fixture.socketPath);
  const replacement = net.createServer(socket => socket.end());
  await new Promise((resolve, reject) => { replacement.once('error', reject); replacement.listen(fixture.socketPath, resolve); });
  fs.chmodSync(fixture.socketPath, 0o600);
  t.after(() => replacement.close());
  script['app-server daemon version'] = versionFor(fixture.socketPath, fixture.codexPath);

  host.invalidateHome('aaaaaaaaaaaa');
  const result = await host.probe(fixture.context);
  assert.equal(result.backend, 'daemon');
  assert.equal(result.reason, 'daemon-external');
  assert.equal(result.daemon.owned, false);
});

test('daemon start verifies a real socket and reports owned once', async () => {
  const fixture = await socketFixture(test);
  const fake = fakeSpawn({
    'app-server daemon version': { code: 1, stdout: '', stderr: 'not running' },
    'app-server daemon start': startFor(fixture.socketPath, fixture.codexPath)
  });
  const host = new CodexAppServerHostManager({ spawn: fake.spawn, platform: 'darwin' });
  const result = await host.probe(fixture.context);
  assert.equal(result.backend, 'daemon');
  assert.equal(result.reason, 'daemon-ready');
  assert.equal(result.daemon.owned, true);
  const first = await host.ensureDaemon(fixture.context);
  assert.equal(first.startedNow, true);
  const second = await host.ensureDaemon(fixture.context);
  assert.equal(second.startedNow, false);
  const third = await host.ensureDaemon(fixture.context);
  assert.equal(third.startedNow, false);
});

test('socket safety checks reject type, mode, parent, location and owner', async t => {
  const cases = [];
  {
    const fixture = await socketFixture(t);
    fs.chmodSync(fixture.socketPath, 0o666);
    cases.push({ fixture, code: 'CODEX_SOCKET_MODE' });
  }
  {
    const fixture = await socketFixture(t, { outside: true });
    cases.push({ fixture, code: 'CODEX_SOCKET_LOCATION' });
  }
  {
    const fixture = await socketFixture(t);
    fs.chmodSync(fixture.home, 0o770);
    cases.push({ fixture, code: 'CODEX_SOCKET_PARENT_MODE' });
  }
  {
    const fixture = await socketFixture(t);
    const link = path.join(fixture.home, 'link.sock');
    fs.symlinkSync(fixture.socketPath, link);
    cases.push({ fixture: { ...fixture, socketPath: link }, code: 'CODEX_SOCKET_TYPE' });
  }
  for (const { fixture, code } of cases) {
    const fake = fakeSpawn({ 'app-server daemon version': versionFor(fixture.socketPath, fixture.codexPath) });
    const host = new CodexAppServerHostManager({ spawn: fake.spawn, platform: 'darwin' });
    const result = await host.probe(fixture.context);
    assert.equal(result.backend, 'direct', code);
    assert.deepEqual(result.probeError, { code });
    assert.equal(fake.calls.some(call => call.args.includes('daemon')), true);
  }
  {
    const fixture = await socketFixture(t);
    const fake = fakeSpawn({ 'app-server daemon version': versionFor(fixture.socketPath, fixture.codexPath) });
    const host = new CodexAppServerHostManager({ spawn: fake.spawn, platform: 'darwin',
      uid: typeof process.getuid === 'function' ? process.getuid() + 1 : 99999 });
    const result = await host.probe(fixture.context);
    assert.equal(result.backend, 'direct');
    assert.deepEqual(result.probeError, { code: 'CODEX_SOCKET_OWNER' });
  }
});

test('ensureDaemon refuses a socket replaced after probe', async t => {
  const fixture = await socketFixture(t);
  const fake = fakeSpawn({ 'app-server daemon start': startFor(fixture.socketPath, fixture.codexPath) });
  const host = new CodexAppServerHostManager({ spawn: fake.spawn, platform: 'darwin' });
  const result = await host.probe(fixture.context);
  assert.equal(result.backend, 'daemon');
  assert.ok(await host.ensureDaemon(fixture.context));
  fs.unlinkSync(fixture.socketPath);
  const replacement = net.createServer(socket => socket.end());
  await new Promise(resolve => replacement.listen(fixture.socketPath, resolve));
  fs.chmodSync(fixture.socketPath, 0o600);
  t.after(() => replacement.close());
  assert.equal(await host.ensureDaemon(fixture.context), null);
});

test('owned daemon stop is attempted; external daemon is preserved', async t => {
  const externalFixture = await socketFixture(t);
  const externalSpawn = fakeSpawn({ 'app-server daemon version': versionFor(externalFixture.socketPath, externalFixture.codexPath) });
  const externalHost = new CodexAppServerHostManager({ spawn: externalSpawn.spawn, platform: 'darwin' });
  await externalHost.probe(externalFixture.context);
  const preserved = await externalHost.stopOwned('aaaaaaaaaaaa');
  assert.deepEqual(preserved, { stopped: false, external: true,
    evidence: { homeId: 'aaaaaaaaaaaa', socketPath: externalFixture.socketPath, pid: 4242, status: 'external-preserved' } });
  assert.equal(externalSpawn.calls.some(call => call.args.join(' ') === 'app-server daemon stop'), false);

  const ownedFixture = await socketFixture(t);
  const ownedSpawn = fakeSpawn({
    'app-server daemon version': { code: 1 },
    'app-server daemon start': startFor(ownedFixture.socketPath, ownedFixture.codexPath),
    'app-server daemon stop': { stdout: '{}' }
  });
  const ownedHost = new CodexAppServerHostManager({ spawn: ownedSpawn.spawn, platform: 'darwin' });
  await ownedHost.probe(ownedFixture.context);
  const stopped = await ownedHost.stopOwned('aaaaaaaaaaaa');
  assert.equal(stopped.stopped, true);
  assert.equal(ownedSpawn.calls.filter(call => call.args.join(' ') === 'app-server daemon stop').length, 1);
  assert.deepEqual(ownedHost.snapshot().daemons, []);
});

test('owned stop refuses a replaced socket instead of stopping another daemon', async t => {
  const fixture = await socketFixture(t);
  const fake = fakeSpawn({
    'app-server daemon version': { code: 1 },
    'app-server daemon start': startFor(fixture.socketPath, fixture.codexPath),
    'app-server daemon stop': { stdout: '{}' }
  });
  const host = new CodexAppServerHostManager({ spawn: fake.spawn, platform: 'darwin' });
  await host.probe(fixture.context);
  await new Promise(resolve => fixture.server.close(resolve));
  if (fs.existsSync(fixture.socketPath)) fs.unlinkSync(fixture.socketPath);
  const replacement = net.createServer(socket => socket.end());
  await new Promise((resolve, reject) => { replacement.once('error', reject); replacement.listen(fixture.socketPath, resolve); });
  fs.chmodSync(fixture.socketPath, 0o600);
  t.after(() => replacement.close());

  const result = await host.stopOwned('aaaaaaaaaaaa');
  assert.equal(result.stopped, false);
  assert.equal(result.external, 'uncertain');
  assert.equal(result.evidence.code, 'CODEX_DAEMON_IDENTITY_CHANGED');
  assert.equal(fake.calls.some(call => call.args.join(' ') === 'app-server daemon stop'), false);
  assert.equal(host.snapshot().daemons.length, 1, 'uncertain ownership keeps the record for inspection');
  const calls = fake.calls.length;
  await host.probe(fixture.context);
  assert.equal(fake.calls.length, calls, 'uncertain stop must keep the cached probe result');
});

test('a vanished owned socket is cleaned as already gone without sending stop', async t => {
  const fixture = await socketFixture(t);
  const fake = fakeSpawn({
    'app-server daemon version': { code: 1 },
    'app-server daemon start': startFor(fixture.socketPath, fixture.codexPath),
    'app-server daemon stop': { stdout: '{}' }
  });
  const host = new CodexAppServerHostManager({ spawn: fake.spawn, platform: 'darwin' });
  await host.probe(fixture.context);
  await new Promise(resolve => fixture.server.close(resolve));
  if (fs.existsSync(fixture.socketPath)) fs.unlinkSync(fixture.socketPath);

  const result = await host.stopOwned('aaaaaaaaaaaa');
  assert.deepEqual(result, { stopped: false, external: false, evidence: {
    homeId: 'aaaaaaaaaaaa', socketPath: fixture.socketPath, pid: 4242, status: 'already-gone' } });
  assert.equal(fake.calls.some(call => call.args.join(' ') === 'app-server daemon stop'), false);
  assert.deepEqual(host.snapshot().daemons, []);
});

test('shared identity restrictions and unsupported platforms never spawn', async () => {
  const fixture = await socketFixture(test);
  const fake = fakeSpawn({});
  const host = new CodexAppServerHostManager({ spawn: fake.spawn, platform: 'darwin' });
  const mcp = await host.probe({ ...fixture.context, mcpServers: [{ name: 'custom', command: 'tool' }] });
  assert.equal(mcp.backend, 'direct');
  assert.equal(mcp.reason, 'unsupported-identity');
  const authorization = await host.probe({ ...fixture.context, runtimeAuthorization: {} });
  assert.equal(authorization.reason, 'unsupported-identity');
  assert.equal(fake.calls.length, 0);
  const otherPlatform = new CodexAppServerHostManager({ spawn: fake.spawn, platform: 'win32' });
  const unsupported = await otherPlatform.probe({ ...fixture.context, home: { ...fixture.context.home, id: 'cccccccccccc' } });
  assert.equal(unsupported.reason, 'platform-unsupported');
  assert.equal(fake.calls.length, 0);
});

test('probe is cached per Home identity and binary', async () => {
  const fixture = await socketFixture(test);
  const fake = fakeSpawn({ 'app-server daemon version': versionFor(fixture.socketPath, fixture.codexPath) });
  const host = new CodexAppServerHostManager({ spawn: fake.spawn, platform: 'darwin' });
  await host.probe(fixture.context);
  await host.probe(fixture.context);
  assert.equal(fake.calls.length, 1);
  host.invalidateHome('aaaaaaaaaaaa');
  await host.probe(fixture.context);
  assert.equal(fake.calls.length, 2);
});

test('daemon probe timeout is safe and kills the child', async () => {
  const fixture = await socketFixture(test);
  const fake = fakeSpawn({ 'app-server daemon version': { hang: true } });
  const host = new CodexAppServerHostManager({ spawn: fake.spawn, platform: 'darwin', daemonProbeTimeoutMs: 20 });
  const result = await host.probe(fixture.context);
  assert.equal(result.backend, 'direct');
  assert.deepEqual(result.probeError, { code: 'CODEX_DAEMON_TIMEOUT' });
});

test('invalid context throws but unavailable daemon does not', async () => {
  const fake = fakeSpawn({});
  const host = new CodexAppServerHostManager({ spawn: fake.spawn, platform: 'darwin' });
  await assert.rejects(host.probe(null), { code: 'CODEX_HOST_CONTEXT_INVALID' });
  await assert.rejects(host.probe({ bin: 'codex', cwd: '/tmp' }), { code: 'CODEX_HOST_CONTEXT_INVALID' });
});
