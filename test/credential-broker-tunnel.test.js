'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { inspect } = require('node:util');
const { HarzvaCredentialTunnel } = require('../src/credential-broker-tunnel');

const ADMIN = 'a'.repeat(64), DEVICE = 'b'.repeat(64), CAP = 'c'.repeat(64), CODE = 'd'.repeat(64), EPOCH = 'e'.repeat(64);
const DID = 'bd_' + '1'.repeat(32), CID = 'ac_' + '2'.repeat(32), ACTION = 'github.profile.read', SECRET = 'ssh-upstream-private-message';
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
function safe(value) { const output = inspect(value, { depth: 10 }); for (const secret of [ADMIN, DEVICE, CAP, CODE, SECRET]) assert.equal(output.includes(secret), false); }
function errorCode(code) { return error => { assert.equal(error.code, code); safe(error); assert.equal(error.cause, undefined); return true; }; }
function json(res, value, status = 200) { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); }
async function fixture(t, options = {}) {
  const state = { children: [], requests: [], mode: 'ready', startupDelay: 2, ignoreTerm: false, neverExit: false, handler: null };
  const spawnImpl = (file, args, spawnOptions) => {
    const child = new EventEmitter(); Object.assign(child, { pid: 43000 + state.children.length, exitCode: null, signalCode: null, stderr: new PassThrough(), signals: [], servers: [], sockets: new Set(), stopped: false });
    const forwards = args.flatMap((arg, index) => arg === '-L' ? [args[index + 1]] : []);
    child.runtimeSocket=forwards[0].replace(/:10\.203\.0\.1:14719$/, '');child.port=state.children.length;
    child.socket = forwards[1].replace(/:\/run\/openbot-credentials\/admin\.sock$/, '');
    child.directory = path.dirname(child.socket); child.bind = path.join(child.directory, '.fixture-' + child.pid);
    child.invocation = { file, args, options: spawnOptions }; state.children.push(child);
    child.stop = async (signal = 'SIGTERM') => {
      if (child.stopped) return; child.stopped = true; clearTimeout(child.startTimer);
      for (const socket of child.sockets) socket.destroy();
      await Promise.all(child.servers.map(server => new Promise(resolve => server.listening ? server.close(resolve) : resolve())));
      child.signalCode = signal; child.exitCode = signal ? null : 255; child.emit('exit', child.exitCode, signal);
    };
    child.kill = signal => { child.signals.push(signal); if (state.neverExit || state.ignoreTerm && signal === 'SIGTERM') return true; child.stop(signal).catch(() => {}); return true; };
    const create = admin => {
      const server = http.createServer(async (req, res) => {
        try {
          const chunks = []; for await (const chunk of req) chunks.push(chunk);
          const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw), record = { child, admin, path: req.url, headers: req.headers, body, raw };
          state.requests.push(record);
          if (state.handler && await state.handler(record, res)) return;
          if (req.url === '/v1/device.pairing') json(res, { ok: true, code: CODE });
          else if (req.url === '/v1/pair') json(res, { ok: true, deviceId: DID, deviceToken: DEVICE });
          else if (req.url === '/v1/connections.list') json(res, { ok: true, epoch: EPOCH, connections: [{ id: CID, actions: [ACTION] }] });
          else if (req.url === '/v1/capability') json(res, { ok: true, epoch: EPOCH, capability: CAP });
          else json(res, { ok: true, source: child.pid, botId: body.botId || null });
        } catch { res.destroy(); }
      });
      server.on('connection', socket => { child.sockets.add(socket); socket.once('close', () => child.sockets.delete(socket)); });
      child.servers.push(server); return server;
    };
    child.startTimer = setTimeout(async () => {
      try {
        if (child.stopped || state.mode === 'stall') return;
        if (state.mode === 'fail') { child.stderr.write(SECRET + ' ' + ADMIN + ' Host key verification failed\n'); await child.stop(null); return; }
        if (state.mode === 'error') { child.emit('error', Error(SECRET)); return; }
        const runtime = create(false), admin = create(true);
        await new Promise((resolve, reject) => { runtime.once('error', reject); runtime.listen(child.runtimeSocket, resolve); });
        await fs.chmod(child.runtimeSocket,0o600);if (child.stopped) { runtime.close(); return; }
        await new Promise((resolve, reject) => { admin.once('error', reject); admin.listen(child.bind, resolve); });
        await fs.chmod(child.bind, 0o600);
        // Mirror ssh ownership while avoiding libuv unlinking a replacement of
        // the public name when this fixture listener is closed.
        await fs.link(child.bind, child.socket);
      } catch { if (!child.stopped) await child.stop(null); }
    }, state.startupDelay);
    return child;
  };
  const tunnel = new HarzvaCredentialTunnel({ spawnImpl, startupTimeoutMs: 250, pollIntervalMs: 3, stopTimeoutMs: 25, ...options });
  t.after(async () => {
    await tunnel.close().catch(() => {});
    for (const child of state.children) {
      state.neverExit = false; await child.stop('SIGKILL');
      // Fixture cleanup may remove only its own recorded files/directories.
      for (const file of [child.socket, child.bind]) { try { await fs.unlink(file); } catch {} }
      try { await fs.rmdir(child.directory); } catch {}
    }
  });
  return { state, tunnel, options: { runtimeAddress: 'http://127.0.0.1:1', adminSocket: '/tmp/stale-broker.sock', getAdminToken: () => ADMIN, getDeviceToken: () => DEVICE } };
}

test('concurrent ensure starts one fixed harzva child with private fresh forwards and no credential environment', async t => {
  const f = await fixture(t), environment = JSON.stringify({ ...process.env });
  const endpoints = await Promise.all(Array.from({ length: 5 }, () => f.tunnel.ensure()));
  assert.equal(f.state.children.length, 1); for (const endpoint of endpoints) assert.deepEqual(endpoint, endpoints[0]);
  const endpoint = endpoints[0], child = f.state.children[0], { file, args, options } = child.invocation;
  assert.equal(file, '/usr/bin/ssh'); assert.equal(options.shell, false); assert.deepEqual(options.stdio, ['ignore', 'ignore', 'pipe']);
  assert.deepEqual(Object.keys(options.env).sort(), ['PATH', 'LANG', 'SSH_AUTH_SOCK'].filter(key => typeof process.env[key] === 'string').sort());
  assert.equal(JSON.stringify({ ...process.env }) === environment, true, 'Tunnel does not modify the environment.');
  for (const argument of ['-N', '-T', 'BatchMode=yes', 'ExitOnForwardFailure=yes', 'StrictHostKeyChecking=yes', 'StreamLocalBindMask=0177',
    'StreamLocalBindUnlink=no', 'ConnectTimeout=10', 'ServerAliveInterval=30', 'ServerAliveCountMax=2', 'IdentitiesOnly=yes',
    'HostName=100.96.0.3', 'User=root', 'IdentityFile=/Users/mac/.ssh/id_ed25519_cluster', 'UserKnownHostsFile=/Users/mac/.ssh/known_hosts_tailnet']) assert.equal(args.includes(argument), true);
  assert.equal(args.at(-1), 'aliyun-ts'); assert.deepEqual(args.slice(0, 2), ['-F', '/dev/null']);
  assert.equal(args.includes(`${child.runtimeSocket}:10.203.0.1:14719`), true); assert.equal(args.includes(`${endpoint.adminSocket}:/run/openbot-credentials/admin.sock`), true);
  assert.match(endpoint.runtimeAddress, /^http:\/\/127\.0\.0\.1:\d+$/); assert.equal(path.dirname(endpoint.adminSocket).startsWith(process.env.TMPDIR+'/obct-'),true);
  assert.equal((await fs.stat(child.directory)).mode & 0o777, 0o700); assert.equal((await fs.stat(endpoint.adminSocket)).mode & 0o777, 0o600);
  safe(child.invocation); assert.equal(Object.isFrozen(f.tunnel), true); assert.deepEqual(Object.keys(f.tunnel), []); safe(inspect(f.tunnel));
  const boundFactory = f.tunnel.clientFactory; assert.equal(Object.isFrozen(boundFactory(f.options)), true);
  await f.tunnel.close(); assert.deepEqual(child.signals, ['SIGTERM']);
  await assert.rejects(fs.lstat(child.directory), { code: 'ENOENT' });
});

test('factory replaces stale stored endpoints and keeps auth/capability only in broker headers', async t => {
  const f = await fixture(t), client = f.tunnel.clientFactory(f.options);
  assert.equal((await client.admin('device.pairing')).code, CODE);
  assert.equal((await client.pair({ code: CODE })).deviceToken, DEVICE);
  const alpha = client.forBot('alpha'); assert.equal(Object.isFrozen(alpha), true);
  assert.equal((await alpha.call({ connectionId: CID, action: ACTION, botId: 'beta', runId: 'spoof' })).botId, 'alpha');
  assert.equal(f.state.children.length, 1); assert.equal(f.state.requests.length, 5);
  for (const r of f.state.requests) {
    assert.equal(r.headers.authorization, r.admin ? `Bearer ${ADMIN}` : r.path === '/v1/pair' ? undefined : `Bearer ${DEVICE}`);
    assert.equal(r.headers['x-openbot-capability'], r.path === '/v1/call' ? CAP : undefined);
    assert.equal(r.raw.includes(ADMIN), false); assert.equal(r.raw.includes(DEVICE), false); assert.equal(r.raw.includes(CAP), false);
    assert.equal(r.body.runId, undefined);
  }
  safe(f.state.children[0].invocation); safe(inspect(client));
});

test('transport exit is not retried and only the next explicit request starts fresh paths and port', async t => {
  const f = await fixture(t), client = f.tunnel.clientFactory(f.options), context = client.forBot('alpha');
  await context.listForBot(); const first = f.state.children[0];
  await first.stop(null); assert.equal(f.state.children.length, 1); await wait(10); assert.equal(f.state.children.length, 1);
  await context.listForBot(); const second = f.state.children[1];
  assert.notEqual(second.directory, first.directory); assert.notEqual(second.socket, first.socket); assert.notEqual(second.port, first.port);
  assert.deepEqual(f.state.requests.map(r => r.child.pid), [first.pid, second.pid]);
  await assert.rejects(fs.lstat(first.directory), { code: 'ENOENT' });
});

test('provider failure is delegated once without tunnel restart, remint or replay', async t => {
  const f = await fixture(t); f.state.handler = (r, res) => {
    if (r.path !== '/v1/call') return false;
    json(res, { ok: false, code: 'BROKER_CALL_FAILED', message: SECRET + DEVICE + CAP }, 502); return true;
  };
  await assert.rejects(f.tunnel.clientFactory(f.options).forBot('alpha').call({ connectionId: CID, action: ACTION }), errorCode('BROKER_CALL_FAILED'));
  assert.deepEqual(f.state.requests.map(r => r.path), ['/v1/connections.list', '/v1/capability', '/v1/call']); assert.equal(f.state.children.length, 1);
});

test('child death during a provider request aborts late delivery without replay', async t => {
  const f = await fixture(t), called = deferred(), release = deferred();
  f.state.handler = async (r, res) => {
    if (r.path !== '/v1/call') return false;
    called.resolve(); await release.promise; json(res, { ok: true, result: 'late' }); return true;
  };
  const call = f.tunnel.clientFactory(f.options).forBot('alpha').call({ connectionId: CID, action: ACTION });
  const rejected = assert.rejects(call, errorCode('BROKER_UNAVAILABLE'));
  await called.promise; await f.state.children[0].stop(null); await rejected; release.resolve();
  assert.equal(f.state.children.length, 1); assert.equal(f.state.requests.filter(r => r.path === '/v1/call').length, 1);
});

test('startup stderr, child errors and timeouts expose fixed errors and clean only the owned child', async t => {
  for (const mode of ['fail', 'error', 'stall']) {
    const f = await fixture(t, { startupTimeoutMs: 30 }); f.state.mode = mode;
    await assert.rejects(f.tunnel.ensure(), errorCode(mode === 'stall' ? 'BROKER_TIMEOUT' : mode === 'fail' ? 'BROKER_DENIED' : 'BROKER_UNAVAILABLE'));
    assert.equal(f.state.children.length, 1); assert.equal(f.state.children[0].stopped, true);
    await assert.rejects(fs.lstat(f.state.children[0].directory), { code: 'ENOENT' });
  }
});

test('caller cancellation before start creates nothing; sole startup cancellation terminates its child', async t => {
  const f = await fixture(t), early = new AbortController(); early.abort();
  await assert.rejects(f.tunnel.ensure({ signal: early.signal }), errorCode('BROKER_ABORTED')); assert.equal(f.state.children.length, 0);
  f.state.mode = 'stall'; const abort = new AbortController(), pending = f.tunnel.ensure({ signal: abort.signal });
  const rejected = assert.rejects(pending, errorCode('BROKER_ABORTED'));
  while (!f.state.children.length) await wait(2); abort.abort(); await rejected;
  assert.deepEqual(f.state.children[0].signals, ['SIGTERM']); await assert.rejects(fs.lstat(f.state.children[0].directory), { code: 'ENOENT' });
});

test('one cancelled waiter does not kill startup still owned by another waiter', async t => {
  const f = await fixture(t); f.state.startupDelay = 35;
  const abort = new AbortController(), first = f.tunnel.ensure({ signal: abort.signal }), second = f.tunnel.ensure();
  const rejected = assert.rejects(first, errorCode('BROKER_ABORTED')); abort.abort(); await rejected;
  assert.match((await second).runtimeAddress, /^http:\/\/127\.0\.0\.1:/); assert.equal(f.state.children.length, 1); assert.deepEqual(f.state.children[0].signals, []);
});

test('close during startup or a request denies late results and never starts a replacement', async t => {
  const starting = await fixture(t); starting.state.mode = 'stall';
  const ensure = starting.tunnel.ensure(), denied = assert.rejects(ensure, errorCode('BROKER_CLOSED'));
  while (!starting.state.children.length) await wait(2); await starting.tunnel.close(); await denied;
  await assert.rejects(starting.tunnel.ensure(), errorCode('BROKER_CLOSED')); assert.equal(starting.state.children.length, 1);
  const f = await fixture(t), called = deferred(), release = deferred();
  f.state.handler = async (r, res) => { called.resolve(); await release.promise; json(res, { ok: true }); return true; };
  const call = f.tunnel.clientFactory(f.options).admin('status'), rejected = assert.rejects(call, errorCode('BROKER_CLOSED'));
  await called.promise; await f.tunnel.close(); await rejected; release.resolve(); assert.equal(f.state.children.length, 1);
});

test('close escalates only the same owned child when graceful termination is ignored', async t => {
  const f = await fixture(t); f.state.ignoreTerm = true; await f.tunnel.ensure();
  const child = f.state.children[0]; await f.tunnel.close();
  assert.deepEqual(child.signals, ['SIGTERM', 'SIGKILL']); assert.equal(f.state.children.length, 1);
});

test('bounded close reports an unkillable owned child without starting another process', async t => {
  const f = await fixture(t, { stopTimeoutMs: 8 }); await f.tunnel.ensure(); f.state.neverExit = true;
  const closing = f.tunnel.close(); assert.equal(closing, f.tunnel.close());
  await assert.rejects(closing, errorCode('BROKER_BUSY'));
  assert.deepEqual(f.state.children[0].signals, ['SIGTERM', 'SIGKILL']);
  await assert.rejects(f.tunnel.ensure(), errorCode('BROKER_CLOSED')); assert.equal(f.state.children.length, 1);
});

test('unrelated TCP listener never receives credentials when runtime uses private Unix forwarding', async t => {
 const other=http.createServer((req,res)=>{throw Error('Runtime used unrelated TCP listener');});await new Promise(resolve=>other.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>other.close(resolve)));
 const f=await fixture(t);const client=f.tunnel.clientFactory({...f.options,runtimeAddress:'http://127.0.0.1:'+other.address().port});await client.forBot('alpha').listForBot();assert.equal(f.state.requests.length,1);assert.equal(f.state.requests[0].headers.authorization,'Bearer '+DEVICE);assert.equal(other.listening,true);assert(f.state.children[0].runtimeSocket.endsWith('/r.sock'));
});

test('cleanup preserves a replacement socket path and unrelated files', async t => {
  const f = await fixture(t), endpoint = await f.tunnel.ensure(), child = f.state.children[0];
  const previous = await fs.lstat(endpoint.adminSocket);
  await fs.unlink(endpoint.adminSocket);
  const replacement = net.createServer(socket => socket.destroy());
  await new Promise(resolve => replacement.listen(endpoint.adminSocket, resolve)); await fs.chmod(endpoint.adminSocket, 0o600);
  const identity = await fs.lstat(endpoint.adminSocket); assert.notEqual(identity.ino, previous.ino);
  const unrelated = path.join(child.directory, 'do-not-remove'); await fs.writeFile(unrelated, 'unknown-file');
  await f.tunnel.close(); assert.equal((await fs.lstat(endpoint.adminSocket)).ino, identity.ino); assert.equal(replacement.listening, true); assert.equal(await fs.readFile(unrelated, 'utf8'), 'unknown-file');
  await new Promise(resolve => replacement.close(resolve)); await fs.unlink(unrelated); await fs.rmdir(child.directory);
});

test('invalid factory shapes and override attempts never reach SSH or public state', async t => {
  const f = await fixture(t);
  assert.throws(() => new HarzvaCredentialTunnel({ target: 'wave' }), errorCode('BROKER_INVALID'));
  assert.throws(() => f.tunnel.clientFactory({ ...f.options, proxy: 'http://example.test' }), errorCode('BROKER_INVALID'));
  assert.throws(() => f.tunnel.clientFactory({ ...f.options, runtimeAddress: 'http://example.test' }), errorCode('BROKER_INVALID'));
  const client = f.tunnel.clientFactory(f.options);
  assert.throws(() => client.forBot('__proto__'), errorCode('BROKER_INVALID'));
  assert.throws(() => client.forBot('alpha').listForBot({ headers: { Authorization: ADMIN } }), errorCode('BROKER_INVALID'));
  assert.throws(() => client.pair(Object.defineProperty({ code: CODE }, 'signal', { enumerable: true, get() { throw Error(SECRET); } })), errorCode('BROKER_INVALID'));
  await assert.rejects(f.tunnel.ensure({ signal: {} }), errorCode('BROKER_INVALID')); assert.equal(f.state.children.length, 0);
});
