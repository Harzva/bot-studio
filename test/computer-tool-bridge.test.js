'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { createComputerToolBridge, toMcpResult, LIMITS, ENV } = require('../src/computer-tool-bridge');

const tools = () => [{ name: 'browser_snapshot', description: 'Observe the assigned browser', inputSchema:
  { type: 'object', properties: { label: { type: 'string', maxLength: 30 }, count: { type: 'integer', minimum: 0, maximum: 3 } }, additionalProperties: false } }];
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
async function bridge(t, options = {}) {
  const value = await createComputerToolBridge({ tools: tools(), nodePath: process.execPath, call: async () => ({ ok: true }), ...options });
  t.after(() => value.close()); return value;
}
function client(t, b, overrideEnv = {}) {
  const config = b.mcpServers[0], environment = Object.fromEntries(config.env.map(entry => [entry.name, entry.value]));
  const child = spawn(config.command, config.args, { env: { ...process.env, ...environment, ...overrideEnv }, stdio: ['pipe', 'pipe', 'pipe'] });
  const events = new EventEmitter(), messages = []; let stdout = '', stderr = '', remainder = '', sequence = 1, exited = false;
  child.stdin.on('error', () => {});
  child.stdout.on('data', chunk => {
    stdout += chunk.toString('utf8'); remainder += chunk.toString('utf8');
    let newline;
    while ((newline = remainder.indexOf('\n')) !== -1) {
      const line = remainder.slice(0, newline); remainder = remainder.slice(newline + 1);
      if (line) { messages.push(JSON.parse(line)); events.emit('message'); }
    }
  });
  child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
  const exit = new Promise(resolve => child.once('close', (code, signal) => { exited = true; resolve({ code, signal }); }));
  t.after(async () => { if (!exited) child.kill('SIGTERM'); await exit; });
  function next(from, predicate) {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { events.removeListener('message', check); reject(new Error('Protocol response timed out')); }, 5000);
      function check() {
        const value = messages.slice(from).find(predicate);
        if (value) { clearTimeout(timeout); events.removeListener('message', check); resolve(value); }
      }
      events.on('message', check); check();
    });
  }
  function send(message) { child.stdin.write(JSON.stringify(message) + '\n'); }
  function rpc(method, params, id = sequence++) {
    const response = next(messages.length, value => value.id === id);
    send({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });
    return response;
  }
  return { child, rpc, send, next, messages, exit, get stdout() { return stdout; }, get stderr() { return stderr; },
    initialize: () => rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'owned-test', version: '1' } }) };
}
const call = (x, args = {}, id) => x.rpc('tools/call', { name: 'browser_snapshot', arguments: args }, id);

test('real stdio process negotiates MCP and returns only fixed schemas, JSON and bounded screenshot content', async t => {
  const definitions = tools(), received = [], phases = [];
  const image = 'data:image/png;base64,' + Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1]).toString('base64');
  const b = await bridge(t, { tools: definitions, guard: context => { phases.push(context.phase); },
    call: async (name, args, id, context) => { received.push({ name, args, id, signal: context.signal });
      return { outcome: { ok: true, data: { text: '页面🙂', shot: { dataUrl: image, width: 20 } } }, content: 'old projection' }; } });
  definitions[0].inputSchema.properties.injected = { type: 'string' };
  const x = client(t, b);
  const init = await x.initialize();
  assert.equal(init.result.protocolVersion, '2025-03-26');
  assert.deepEqual(init.result.capabilities, { tools: {} });
  assert.deepEqual((await x.rpc('ping')).result, {});
  const list = (await x.rpc('tools/list')).result.tools;
  assert.equal(list[0].name, 'browser_snapshot'); assert.equal(list[0].inputSchema.properties.injected, undefined);
  const result = (await call(x, { label: 'hello', count: 2 })).result;
  assert.equal(result.structuredContent.data.text, '页面🙂');
  assert.deepEqual(result.structuredContent.data.shot, { width: 20 });
  assert.equal(result.content[1].type, 'image'); assert.equal(result.content[1].mimeType, 'image/png');
  assert.equal(result.content[1].data, image.split(',')[1]); assert.ok(!result.content[0].text.includes('base64'));
  assert.deepEqual(phases, ['before', 'after']); assert.equal(received.length, 1);
  assert.match(received[0].id, /^[a-f0-9]{24}:\d+$/); assert.equal(received[0].signal.aborted, false);
  assert.equal(x.stderr, '');
});

test('private turn config materializes the exact bundled proxy and removes directory on close', async t => {
  const b = await bridge(t), config = b.mcpServers[0], proxy = config.args[0], directory = path.dirname(proxy);
  assert.equal(config.name, 'openbot_browser'); assert.equal(config.command, process.execPath); assert.equal(config.args.length, 1);
  assert.deepEqual(await fs.readFile(proxy), await fs.readFile(path.join(__dirname, '../src/computer-tool-proxy.cjs')));
  assert.deepEqual((await fs.readdir(directory)).sort(), process.platform === 'win32' ? ['proxy.cjs'] : ['proxy.cjs', 's']);
  if (process.platform !== 'win32') {
    assert.equal((await fs.stat(directory)).mode & 0o777, 0o700);
    assert.equal((await fs.stat(proxy)).mode & 0o777, 0o600);
    assert.equal((await fs.stat(path.join(directory, 's'))).mode & 0o777, 0o600);
  }
  const key = config.env.find(entry => entry.name === ENV.key).value;
  assert.match(key, /^[a-f0-9]{64}$/); assert.ok(!proxy.includes(key));
  await b.close(); await b.close(); assert.equal(b.closed, true);
  await assert.rejects(fs.stat(directory), { code: 'ENOENT' });
  const x = client(t, b); const exit = await x.exit;
  assert.notEqual(exit.code, 0); assert.equal(x.stdout, ''); assert.ok(!x.stderr.includes(key));
});

test('host denies unknown tools, identity routing, missing or malformed arguments before effects', async t => {
  let effects = 0;
  const b = await bridge(t, { tools: [{ name: 'browser_snapshot', inputSchema: { type: 'object', properties: {
    label: { type: 'string', maxLength: 4 }, count: { type: 'integer', minimum: 0, maximum: 3 },
    values: { type: 'array', items: { type: 'boolean' }, maxItems: 2 } }, required: ['label'], additionalProperties: false } }], call: async () => { effects++; return { ok: true }; } });
  const x = client(t, b); await x.initialize();
  for (const args of [{}, { label: 'longer' }, { label: 'ok', botId: 'other' }, { label: 'ok', hostId: 'remote' },
    { label: 'ok', port: 1234 }, { label: 'ok', count: 3.1 }, { label: 'ok', values: [true, 'no'] }, { label: 'ok', values: [true, false, true] }]) {
    assert.equal((await call(x, args)).error.code, -32602);
  }
  assert.equal((await x.rpc('tools/call', { name: 'run_arbitrary_script', arguments: {} })).error.code, -32602);
  assert.equal((await x.rpc('arbitrary/method')).error.code, -32601);
  assert.equal(effects, 0);
  assert.equal((await call(x, { label: 'ok', count: 3, values: [true] })).result.structuredContent.ok, true);
  assert.equal(effects, 1);
});

test('all calls are sequential, duplicated request ids never repeat effects, and typed ids stay distinct', async t => {
  const entered = deferred(), release = deferred(), invocations = [];
  t.after(() => release.resolve());
  const b = await bridge(t, { call: async (_name, args) => { invocations.push(args.label); if (args.label === 'first') { entered.resolve(); await release.promise; } return { ok: true }; } });
  const x = client(t, b); await x.initialize();
  const first = call(x, { label: 'first' }, 'owned-call'); await entered.promise;
  const second = call(x, { label: 'second' }, 'second');
  const duplicate = await call(x, { label: 'duplicate' }, 'owned-call');
  assert.equal(duplicate.error.code, -32600); assert.deepEqual(invocations, ['first']);
  release.resolve(); await first; await second;
  assert.deepEqual(invocations, ['first', 'second']);
  assert.equal((await call(x, {}, 55)).result.structuredContent.ok, true);
  assert.equal((await call(x, {}, '55')).result.structuredContent.ok, true);
  await b.drain(); assert.equal(invocations.length, 4);
});

test('request cancellation aborts the running tool, skips a queued tool, and preserves the serialization barrier', async t => {
  const entered = deferred(), release = deferred(), aborted = deferred(); let effects = 0;
  t.after(() => release.resolve());
  const b = await bridge(t, { call: async (_name, _args, _id, { signal }) => { effects++; entered.resolve();
    signal.addEventListener('abort', () => aborted.resolve(), { once: true }); await release.promise; return { ok: true, secretStale: 'must-not-return' }; } });
  const x = client(t, b); await x.initialize();
  const first = call(x, {}, 'active'); await entered.promise;
  const from = x.messages.length;
  x.send({ jsonrpc: '2.0', id: 'queued', method: 'tools/call', params: { name: 'browser_snapshot' } });
  x.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'queued' } });
  x.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'active' } });
  await aborted.promise;
  let drained = false; const drain = b.drain().then(() => { drained = true; }); await Promise.resolve(); assert.equal(drained, false);
  release.resolve(); const response = await first; await drain;
  assert.equal(response.result.structuredContent.code, 'ABORTED'); assert.ok(!x.stdout.includes('must-not-return'));
  assert.equal(effects, 1); assert.equal(x.messages.slice(from).filter(message => message.id === 'queued' && message.result?.structuredContent.ok).length, 0);
});

test('close marks the bridge closed immediately, aborts active effects, waits for real completion, and removes the socket', async t => {
  const entered = deferred(), release = deferred(), aborted = deferred(); let effects = 0;
  t.after(() => release.resolve());
  const b = await bridge(t, { call: async (_name, _args, _id, { signal }) => { effects++; entered.resolve();
    signal.addEventListener('abort', () => aborted.resolve(), { once: true }); await release.promise; return { ok: true }; } });
  const directory = path.dirname(b.mcpServers[0].args[0]), x = client(t, b); await x.initialize();
  x.send({ jsonrpc: '2.0', id: 'active', method: 'tools/call', params: { name: 'browser_snapshot' } }); await entered.promise;
  x.send({ jsonrpc: '2.0', id: 'pending', method: 'tools/call', params: { name: 'browser_snapshot' } });
  let finished = false; const closing = b.close().then(() => { finished = true; });
  assert.equal(b.closed, true); await aborted.promise; await Promise.resolve(); assert.equal(finished, false);
  const exit = await x.exit;
  assert.equal(exit.signal, null); assert.equal(exit.code, 0); assert.equal(x.stderr, '');
  release.resolve(); await closing; assert.equal(effects, 1); await assert.rejects(fs.stat(directory), { code: 'ENOENT' });
});

test('turn AbortSignal closes transport; a revoked guard blocks effects and stale results', async t => {
  const controller = new AbortController(), entered = deferred(), release = deferred(); let effects = 0, valid = true;
  t.after(() => release.resolve());
  const b = await bridge(t, { signal: controller.signal, guard: () => valid, call: async () => { effects++; entered.resolve(); await release.promise; return { ok: true, label: 'stale-result' }; } });
  const x = client(t, b); await x.initialize();
  valid = false; const blocked = await call(x); assert.equal(blocked.result.structuredContent.code, 'SCOPE_CHANGED'); assert.equal(effects, 0);
  valid = true; const pending = call(x); await entered.promise; valid = false; release.resolve();
  assert.equal((await pending).result.structuredContent.code, 'SCOPE_CHANGED'); assert.ok(!x.stdout.includes('stale-result'));
  controller.abort(); await x.exit; await b.close(); assert.equal(b.closed, true);
  await assert.rejects(createComputerToolBridge({ tools: tools(), call: async () => ({}), nodePath: process.execPath, signal: controller.signal }), { code: 'ABORTED' });
});

test('each turn has isolated endpoint, credentials and ids; bad credentials including Unicode cannot reach the host', async t => {
  let first = 0, second = 0;
  const a = await bridge(t, { call: async () => ({ ok: true, side: ++first }) });
  const b = await bridge(t, { call: async () => ({ ok: true, side: ++second }) });
  const envA = Object.fromEntries(a.mcpServers[0].env.map(entry => [entry.name, entry.value]));
  const envB = Object.fromEntries(b.mcpServers[0].env.map(entry => [entry.name, entry.value]));
  assert.notEqual(envA[ENV.key], envB[ENV.key]); assert.notEqual(envA[ENV.endpoint], envB[ENV.endpoint]);
  const bad = client(t, a, { [ENV.key]: envB[ENV.key] });
  bad.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
  await bad.exit; assert.equal(bad.stdout, ''); assert.equal(bad.stderr, '');
  const unicode = net.createConnection(envA[ENV.endpoint]); unicode.on('error', () => {});
  const disconnected = new Promise(resolve => unicode.once('close', resolve));
  unicode.write(JSON.stringify({ key: '界'.repeat(64), request: { jsonrpc: '2.0', id: 1, method: 'ping' } }) + '\n'); await disconnected;
  const x = client(t, a), y = client(t, b); await x.initialize(); await y.initialize();
  assert.equal((await call(x)).result.structuredContent.side, 1); assert.equal((await call(y)).result.structuredContent.side, 1);
  assert.equal(first, 1); assert.equal(second, 1);
});

test('malformed JSON recovers with a protocol error; initialization and payload bounds are enforced', async t => {
  let effects = 0; const b = await bridge(t, { call: async () => { effects++; return { ok: true }; } });
  const x = client(t, b);
  assert.equal((await x.rpc('tools/list')).error.code, -32002);
  const parsed = x.next(x.messages.length, message => message.id === null); x.child.stdin.write('{bad json}\n');
  assert.equal((await parsed).error.code, -32700);
  await x.initialize(); assert.equal((await call(x)).result.structuredContent.ok, true);
  x.child.stdin.write('x'.repeat(LIMITS.requestBytes + 1));
  const exit = await x.exit; assert.notEqual(exit.code, 0); assert.equal(effects, 1); assert.equal(x.stderr, '');
});

test('closing stdio input exits the owned proxy and aborts in-flight host work', async t => {
  const entered = deferred(), aborted = deferred();
  const b = await bridge(t, { call: async (_name, _args, _id, { signal }) => { entered.resolve();
    await new Promise(resolve => signal.addEventListener('abort', () => { aborted.resolve(); resolve(); }, { once: true })); return { ok: true }; } });
  const x = client(t, b); await x.initialize(); x.send({ jsonrpc: '2.0', id: 'work', method: 'tools/call', params: { name: 'browser_snapshot' } });
  await entered.promise; x.child.stdin.end(); await x.exit; await aborted.promise; await b.drain(); assert.equal(x.stderr, '');
});

test('host errors expose opaque codes only; malformed or oversized images/results fail as tools', async t => {
  const b = await bridge(t, { call: async (_name, args) => {
    if (args.label === 'exception') throw new Error('private credential=must-not-log');
    if (args.label === 'large') return { ok: true, text: 'x'.repeat(LIMITS.responseBytes) };
    if (args.label === 'invalid') return { ok: true, dataUrl: 'data:image/png;base64,eA==' };
    return { ok: false, code: 'DENIED', error: 'User denied the action' };
  } });
  const x = client(t, b); await x.initialize();
  for (const [label, code] of [['exception', 'TOOL_FAILED'], ['large', 'BRIDGE_RESULT_LIMIT'], ['invalid', 'BRIDGE_IMAGE_INVALID']]) {
    const result = (await call(x, { label })).result; assert.equal(result.isError, true); assert.equal(result.structuredContent.code, code);
  }
  assert.equal((await call(x)).result.structuredContent.code, 'DENIED');
  assert.ok(!x.stdout.includes('must-not-log')); assert.equal(x.stderr, '');
  assert.throws(() => toMcpResult({ dataUrl: 'data:image/svg+xml;base64,eA==' }), { code: 'BRIDGE_IMAGE_LIMIT' });
});

test('bridge refuses ambiguous schemas, caller-selected routes, relative runtime paths and environment overrides', async () => {
  const base = { tools: tools(), nodePath: process.execPath, call: async () => ({}) };
  for (const schema of [
    { type: 'object', properties: { botId: { type: 'string' } }, additionalProperties: false },
    { type: 'object', properties: {}, additionalProperties: true },
    { type: 'object', properties: { value: { type: 'string', pattern: '.*' } }, additionalProperties: false }
  ]) await assert.rejects(createComputerToolBridge({ ...base, tools: [{ name: 'browser_snapshot', inputSchema: schema }] }), { code: 'BRIDGE_BAD_SCHEMA' });
  await assert.rejects(createComputerToolBridge({ ...base, nodePath: 'node' }), { code: 'BRIDGE_BAD_OPTIONS' });
  await assert.rejects(createComputerToolBridge({ ...base, nodeEnv: { [ENV.key]: 'replace' } }), { code: 'BRIDGE_BAD_ENV' });
});

test('a real child with a long TMPDIR uses a short private socket, connects over stdio and cleans normal and failed creation',
  { skip: process.platform === 'win32' }, async t => {
    const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'ob-long-tmp-test-'));
    t.after(() => fs.rm(parent, { recursive: true, force: true }));
    const longTemp = path.join(parent, 'owned-'.repeat(20), 'tmp');
    await fs.mkdir(longTemp, { recursive: true });
    assert(Buffer.byteLength(path.join(longTemp, 'ob-tool-XXXXXX', 's')) > 104);
    // A separate process changes os.tmpdir() without racing other tests. All
    // filesystem/socket operations are real; recording mkdtemp's return lets
    // us prove cleanup of a failure which occurs after socket creation too.
    const source = '(' + (async function ownedLongTempChild() {
      const assert = require('node:assert/strict');
      const fs = require('node:fs/promises');
      const path = require('node:path');
      const os = require('node:os');
      const { spawn } = require('node:child_process');
      const created = [], mkdtemp = fs.mkdtemp;
      fs.mkdtemp = async (...args) => { const directory = await mkdtemp(...args); created.push(directory); return directory; };
      const { createComputerToolBridge, ENV, LIMITS } = require(process.argv[1]);
      const options = { nodePath: process.execPath, tools: [{ name: 'browser_snapshot',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false } }],
        call: async () => ({ ok: true, nonce: 'owned-long-temp-rpc' }) };
      let bridge, proxy, exit, proxyExited = false;
      try {
        assert(Buffer.byteLength(os.tmpdir()) > 104);
        bridge = await createComputerToolBridge(options);
        const config = bridge.mcpServers[0], values = Object.fromEntries(config.env.map(entry => [entry.name, entry.value]));
        const endpoint = values[ENV.endpoint], directory = path.dirname(config.args[0]);
        assert.equal(path.dirname(directory), '/tmp');
        assert.equal(path.dirname(endpoint), directory);
        assert(Buffer.byteLength(endpoint) <= LIMITS.socketPathBytes);
        assert.equal((await fs.stat(directory)).mode & 0o777, 0o700);
        assert.equal((await fs.stat(config.args[0])).mode & 0o777, 0o600);
        assert.equal((await fs.stat(endpoint)).mode & 0o777, 0o600);
        const pending = new Map(); let buffer = '', nextId = 0, stderr = '';
        proxy = spawn(config.command, config.args, { env: { ...process.env, ...values }, stdio: ['pipe', 'pipe', 'pipe'] });
        proxy.stdin.on('error', () => {});
        proxy.stdout.on('data', bytes => {
          buffer += bytes.toString('utf8'); let newline;
          while ((newline = buffer.indexOf('\n')) >= 0) {
            const message = JSON.parse(buffer.slice(0, newline)); buffer = buffer.slice(newline + 1);
            const request = pending.get(message.id);
            if (request) { clearTimeout(request.timer); pending.delete(message.id); request.resolve(message); }
          }
        });
        proxy.stderr.on('data', bytes => { stderr += bytes; });
        exit = new Promise(resolve => proxy.once('close', (code, signal) => { proxyExited = true; resolve({ code, signal }); }));
        function rpc(method, params) {
          const id = nextId++;
          const response = new Promise((resolve, reject) => {
            const timer = setTimeout(() => { pending.delete(id); reject(new Error('Owned long-temp MCP timed out')); }, 5000);
            pending.set(id, { resolve, timer });
          });
          proxy.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
          return response;
        }
        assert.equal((await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {} })).result.serverInfo.name, 'openbot_browser');
        assert.equal((await rpc('tools/list')).result.tools[0].name, 'browser_snapshot');
        const result = await rpc('tools/call', { name: 'browser_snapshot', arguments: {} });
        assert.deepEqual(result.result.structuredContent, { ok: true, nonce: 'owned-long-temp-rpc' });
        await bridge.close(); assert.deepEqual(await exit, { code: 0, signal: null }); assert.equal(stderr, '');
        await assert.rejects(fs.stat(directory), { code: 'ENOENT' });
        // nodeEnv is checked after the actual listen/chmod path. This must
        // remove the fallback directory, copied proxy and bound socket too.
        await assert.rejects(createComputerToolBridge({ ...options, nodeEnv: { [ENV.key]: 'forbidden' } }), { code: 'BRIDGE_BAD_ENV' });
        assert.equal(created.length, 2);
        for (const entry of created) await assert.rejects(fs.stat(entry), { code: 'ENOENT' });
        assert.deepEqual(await fs.readdir(os.tmpdir()), []);
        process.stdout.write(JSON.stringify({ ok: true, tempBytes: Buffer.byteLength(os.tmpdir()),
          endpointBytes: Buffer.byteLength(endpoint), normalCleanup: true, failedCreationCleanup: true, stdioCall: true }));
      } finally {
        fs.mkdtemp = mkdtemp;
        if (proxy && !proxyExited) { proxy.kill('SIGTERM'); await exit; }
        if (bridge) await bridge.close();
        for (const entry of created) await fs.rm(entry, { recursive: true, force: true });
      }
    }).toString() + ')().catch(error => { process.stderr.write(error.stack); process.exitCode = 1; });';
    const child = spawn(process.execPath, ['-e', source, require.resolve('../src/computer-tool-bridge')], {
      env: { ...process.env, TMPDIR: longTemp, TMP: longTemp, TEMP: longTemp }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', finished = false;
    child.stdout.on('data', value => { stdout += value; }); child.stderr.on('data', value => { stderr += value; });
    const exit = new Promise(resolve => child.once('close', (code, signal) => { finished = true; resolve({ code, signal }); }));
    t.after(async () => { if (!finished) child.kill('SIGTERM'); await exit; });
    assert.deepEqual(await exit, { code: 0, signal: null }, stderr);
    const result = JSON.parse(stdout);
    assert.equal(result.ok, true); assert.equal(result.stdioCall, true);
    assert.equal(result.normalCleanup, true); assert.equal(result.failedCreationCleanup, true);
    assert(result.tempBytes > 104); assert(result.endpointBytes <= 96); assert.equal(stderr, '');
    assert.deepEqual(await fs.readdir(longTemp), []);
  });
