'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { createCuaDriverClient } = require('../src/cua-driver-client');
const ROOT = process.env.CUA_TEST_TMPDIR;
if (!ROOT) throw new Error('CUA_TEST_TMPDIR must point at the verified task scratch volume');
function deferred() { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }
async function fixture(t, hooks = {}) {
  const dir = await fs.mkdtemp(path.join(ROOT, 'rt-'));
  const runtimeRoot = path.join(dir, 'bin'), stateRoot = path.join(dir, 'state');
  await fs.mkdir(runtimeRoot, { mode: 0o700 }); await fs.mkdir(stateRoot, { mode: 0o700 });
  const binary = Buffer.from('mock driver, never executed');
  await fs.writeFile(path.join(runtimeRoot, 'cua-driver'), binary, { mode: 0o700 });
  const exit = deferred(); let server, options, starts = 0, stops = 0, calls = [], connects = [];
  const connection = { generation: 'g1', pid: 2345, driverVersion: '0.38.0', contractVersion: '1', mcpProtocolVersion: '2024-11-05' };
  const toolResult = { text: 'native', images: [], structuredJson: '{"pid":8}', isError: false, degraded: false, rawJson: '{"result":"native"}' };
  const host = {
    async start() {
      starts++; await hooks.beforeStart?.();
      server = net.createServer();
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(options.socketPath, resolve); });
      connection.socketPath = options.socketPath;
      return { ...connection, ...hooks.connection };
    },
    async stop() {
      stops++; if (hooks.stop) return hooks.stop(exit);
      if (server?.listening) await new Promise(resolve => server.close(resolve));
      exit.resolve({ generation: 'g1', success: false, code: 143 });
    },
    waitForExit() { return exit.promise; },
    uniffiDestroy() {},
  };
  const driver = { callTool(name, json) { calls.push([name, JSON.parse(json)]); return hooks.callTool ? hooks.callTool(name, json) : Promise.resolve(toolResult); }, uniffiDestroy() {} };
  const sdk = { EmbeddedCuaDriverHost: { withOptions(opts) { options = opts; return host; } }, EmbeddedPermissionMode: { Standard: 0 }, CuaDriver: { connect(socket) { connects.push(socket); return driver; } } };
  const config = { runtimeRoot, stateRoot, hostBundleId: 'com.openbot.test', startupTimeoutMs: 30, shutdownTimeoutMs: 30, testHooks: { binarySha256: crypto.createHash('sha256').update(binary).digest('hex'), loadSdk: async () => sdk } };
  const client = createCuaDriverClient(config);
  t.after(async () => { await client.close().catch(() => {}); if (server?.listening) await new Promise(resolve => server.close(resolve)); await fs.rm(dir, { recursive: true, force: true }); });
  return { client, config, exit, toolResult, dir, runtimeRoot, stateRoot, calls, connects, get options() { return options; }, get starts() { return starts; }, get stops() { return stops; } };
}
test('official private lifecycle coalesces start, pins metadata, passes explicit child env and raw ToolResult', async t => {
  const f = await fixture(t); const [a, b] = await Promise.all([f.client.start(), f.client.start()]);
  assert.deepEqual(a, b); assert.equal(f.starts, 1); assert.equal(f.connects[0], f.options.socketPath);
  assert.equal(f.options.binaryPath, path.join(f.runtimeRoot, 'cua-driver')); assert.equal(f.options.permissionMode, 0);
  assert.equal(f.options.dangerouslyBypassApprovals, false);
  const env = Object.fromEntries(f.options.environment.map(x => [x.name, x.value]));
  assert.equal(env.CUA_DRIVER_RS_TELEMETRY_ENABLED, '0'); assert.equal(env.CUA_DRIVER_RS_UPDATE_CHECK, '0');
  assert.equal(env.CUA_DRIVER_RS_HOME, path.dirname(f.options.socketPath));
  assert.equal(env.TMPDIR, path.dirname(f.options.socketPath));
  assert.equal(env.CUA_DRIVER_EMBEDDED, undefined); // Owned by official serve --embedded, not environment allowlist.
  assert.equal((await fs.stat(path.dirname(f.options.socketPath))).mode & 0o777, 0o700);
  assert.equal(await f.client.callTool('check_permissions', {}), f.toolResult);
  assert.deepEqual(f.calls[0], ['check_permissions', {}]);
  const closed = await f.client.close(); assert.equal(closed.confirmed, true); assert.equal(closed.exit.generation, a.generation);
  assert.equal(f.client.status, 'closed'); assert.equal(await f.client.close(), closed);
  assert.throws(() => f.client.callTool('click', {}), { code: 'CUA_REVOKED' });
});
test('forbidden tools and aborted predispatch calls never reach SDK', async t => {
  const f = await fixture(t); await f.client.start();
  for (const name of ['launch_app', 'run_script', 'health_report', '__proto__']) assert.throws(() => f.client.callTool(name, {}), { code: 'CUA_TOOL_FORBIDDEN' });
  const abort = new AbortController(); abort.abort(); await assert.rejects(f.client.callTool('click', {}, { signal: abort.signal }), { code: 'CUA_ABORTED' });
  assert.equal(f.calls.length, 0);
});
test('caller abort retains pending input; close requires actual daemon exit', async t => {
  const input = deferred(), stopping = deferred(); const f = await fixture(t, { callTool: () => input.promise, stop: () => stopping.promise });
  await f.client.start(); const abort = new AbortController(); const call = f.client.callTool('click', { pid: 8 }, { signal: abort.signal });
  await new Promise(resolve => setImmediate(resolve)); abort.abort(); await assert.rejects(call, { code: 'CUA_ABORTED' });
  assert.equal(f.client.getInfo().pendingCalls, 1);
  let finished = false; const closing = f.client.close().then(x => { finished = true; return x; });
  assert.throws(() => f.client.callTool('click', {}), { code: 'CUA_REVOKED' });
  await new Promise(resolve => setImmediate(resolve)); assert.equal(finished, false);
  stopping.resolve(); await new Promise(resolve => setImmediate(resolve)); assert.equal(finished, false);
  f.exit.resolve({ generation: 'g1', success: false }); assert.equal((await closing).confirmed, true);
  input.resolve(f.toolResult);
});
test('unconfirmed physical exit trips cleanup_unknown and cannot be reused', async t => {
  const f = await fixture(t, { stop: async () => {} }); await f.client.start();
  await assert.rejects(f.client.close(), { code: 'CUA_CLEANUP_UNKNOWN' }); assert.equal(f.client.status, 'cleanup_unknown');
  await assert.rejects(f.client.start(), { code: 'CUA_REVOKED' }); f.exit.resolve({ generation: 'g1', success: false });
});
test('foreign generation exit is never a clean acknowledgment', async t => {
  const f = await fixture(t, { stop: async exit => exit.resolve({ generation: 'foreign', success: true }) }); await f.client.start();
  await assert.rejects(f.client.close(), { code: 'CUA_CLEANUP_UNKNOWN' });
});
test('binary tampering and symlink roots are refused before SDK start', async t => {
  const f = await fixture(t); await fs.appendFile(path.join(f.runtimeRoot, 'cua-driver'), 'tampered');
  await assert.rejects(f.client.start(), { code: 'CUA_INTEGRITY' }); assert.equal(f.starts, 0);
  const link = path.join(f.dir, 'link'); await fs.symlink(f.runtimeRoot, link);
  const linked = createCuaDriverClient({ ...f.config, runtimeRoot: link }); await assert.rejects(linked.start(), { code: 'CUA_UNTRUSTED_PATH' }); await linked.close();
});
test('mismatched pinned driver version refuses connection and still stops owned daemon', async t => {
  const f = await fixture(t, { connection: { driverVersion: '0.39.0' } }); await assert.rejects(f.client.start(), { code: 'CUA_PROVENANCE' });
  assert.equal(f.connects.length, 0); assert.equal((await f.client.close()).confirmed, true);
});
test('close during SDK verification prevents spawning a late daemon', async t => {
  const f = await fixture(t), gate = deferred();
  const client = createCuaDriverClient({ ...f.config, testHooks: { ...f.config.testHooks, loadSdk: () => gate.promise } });
  const starting = client.start(); const closing = client.close(); gate.resolve({});
  await assert.rejects(starting, { code: 'CUA_REVOKED' }); assert.equal((await closing).confirmed, true); assert.equal(f.starts, 0);
});
test('untrusted shared state and mismatched socket refuse use', async t => {
  const f = await fixture(t); await fs.chmod(f.stateRoot, 0o755);
  await assert.rejects(f.client.start(), { code: 'CUA_UNTRUSTED_PATH' }); assert.equal(f.starts, 0);
  const mismatch = await fixture(t, { connection: { socketPath: '/tmp/foreign.sock' } });
  await assert.rejects(mismatch.client.start(), { code: 'CUA_PROVENANCE' });
  assert.equal(mismatch.connects.length, 0); await mismatch.client.close();
});
test('synchronous revoke prevents a queued call dispatch and unexpected exit fences work', async t => {
  const f = await fixture(t); await f.client.start();
  const queued = f.client.callTool('type_text', { text: 'never dispatched' });
  const closing = f.client.close(); await assert.rejects(queued, { code: 'CUA_REVOKED' }); await closing;
  assert.equal(f.calls.length, 0);
  const dead = await fixture(t); await dead.client.start(); dead.exit.resolve({ generation: 'g1', success: false });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(dead.client.status, 'failed'); assert.throws(() => dead.client.callTool('list_apps'), { code: 'CUA_REVOKED' });
});
