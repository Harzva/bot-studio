'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const {
  CALLBACK_PATH,
  DEFAULT_MAX_BODY_BYTES,
  parseIpv4,
  isRfc1918Ipv4,
  isTailscaleCgnatIpv4,
  isPrivateOrTailscaleIpv4,
  selectLocalCallbackAddress,
  createMikaCallbackIngress,
} = require('../src/mika-callback-ingress');
const {
  detectMikaPackages,
  parseDeviceLanAddresses,
  getDeviceLanAddresses,
} = require('../src/mika-mcp-client');
const { createMikaMcpHost } = require('../src/mika-mcp-host');
const { MIKA_PHONE_BOT_ID } = require('../src/mika-phone-bot');

function makeTempDir(prefix = 'mika-ingress-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function httpRequest(urlString, { method = 'POST', headers = {}, body, chunked = false } = {}) {
  const parsed = new URL(urlString);
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : (Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8'));
    const reqHeaders = { ...headers };
    if (payload && !chunked && !('content-length' in reqHeaders) && !('Content-Length' in reqHeaders)) {
      reqHeaders['Content-Length'] = String(payload.length);
    }
    if (chunked) {
      reqHeaders['Transfer-Encoding'] = 'chunked';
    }
    const req = http.request({
      hostname: parsed.hostname,
      port: parsed.port,
      path: `${parsed.pathname}${parsed.search}`,
      method,
      headers: reqHeaders,
      agent: false,
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(raw); } catch (_) {}
        resolve({ status: res.statusCode, headers: res.headers, raw, json });
      });
    });
    req.on('error', reject);
    if (payload) {
      if (chunked) {
        const mid = Math.floor(payload.length / 2);
        req.write(payload.subarray(0, mid));
        req.write(payload.subarray(mid));
      } else {
        req.write(payload);
      }
    }
    req.end();
  });
}

function findRealLocalPrivateIp(kind = 'rfc1918') {
  const ifaces = os.networkInterfaces();
  for (const rows of Object.values(ifaces)) {
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      if (!row || row.internal === true || (row.family !== 'IPv4' && row.family !== 4)) continue;
      if (kind === 'rfc1918' && isRfc1918Ipv4(row.address)) return row;
      if (kind === 'tailscale' && isTailscaleCgnatIpv4(row.address)) return row;
    }
  }
  return null;
}

function makeLoopbackMappedCreateServer(recordedBinds) {
  return requestListener => {
    const real = http.createServer(requestListener);
    const origListen = real.listen.bind(real);
    real.listen = (port, host, ...rest) => {
      recordedBinds.push({ port, host });
      return origListen(0, '127.0.0.1', ...rest);
    };
    return real;
  };
}

function startMockWemikaServer({ token = 'tok_lan_secret_12345678', extraTools = ['wemika_set_callback'], handlers = {} } = {}) {
  const calls = [];
  const tasks = new Map();
  const baseTools = [
    'mika_run_task', 'mika_task_status', 'mika_wait_task', 'mika_device_state',
    ...extraTools,
  ];
  const server = http.createServer(async (req, res) => {
    if (req.url !== '/mcp' || req.method !== 'POST') {
      res.writeHead(404);
      res.end();
      return;
    }
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32600, message: 'Unauthorized' } }));
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const reply = result => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
    };
    const toolOk = obj => reply({
      content: [{ type: 'text', text: JSON.stringify(obj) }],
      structuredContent: obj,
      isError: false,
    });
    if (msg.method === 'initialize') {
      return reply({
        protocolVersion: '2025-11-25',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'mika', title: 'WeMika', version: '0.1.52' },
      });
    }
    if (msg.method === 'tools/list') {
      return reply({
        tools: baseTools.map(name => ({ name, description: name, inputSchema: { type: 'object', properties: {} } })),
      });
    }
    if (msg.method === 'tools/call') {
      const { name, arguments: args = {} } = msg.params || {};
      calls.push({ name, args });
      if (handlers[name]) {
        const out = await handlers[name](args, { tasks, calls });
        return toolOk(out);
      }
      if (name === 'mika_device_state') {
        return toolOk({ status: 'state', enabled: true, device: { ready: true } });
      }
      if (name === 'wemika_set_callback') {
        return toolOk({ ok: true, configured: Boolean(args.url), url: args.url || null });
      }
      if (name === 'mika_run_task') {
        const taskId = args.request_id || crypto.randomUUID();
        const task = { task_id: taskId, status: 'running', conversation: 'conv-lan-1', goal: args.goal };
        tasks.set(taskId, task);
        return toolOk(task);
      }
      if (name === 'mika_wait_task' || name === 'mika_task_status') {
        const task = tasks.get(args.task_id) || { task_id: args.task_id, status: 'running' };
        await new Promise(r => setTimeout(r, 120));
        return toolOk({ ...task, changed: false });
      }
    }
    res.writeHead(400);
    res.end();
  });

  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        port,
        url: `http://127.0.0.1:${port}/mcp`,
        token,
        calls,
        tasks,
        close: () => new Promise(done => server.close(done)),
      });
    });
  });
}

test('IPv4 helpers and selectLocalCallbackAddress enforce RFC1918/Tailscale priority and reject loopback/link-local/public', () => {
  assert.deepEqual(parseIpv4('192.168.31.110'), [192, 168, 31, 110]);
  assert.equal(parseIpv4('192.168.031.110'), null);
  assert.equal(parseIpv4('256.0.0.1'), null);

  assert.equal(isRfc1918Ipv4('10.0.0.1'), true);
  assert.equal(isRfc1918Ipv4('172.16.0.1'), true);
  assert.equal(isRfc1918Ipv4('172.31.255.254'), true);
  assert.equal(isRfc1918Ipv4('172.15.0.1'), false);
  assert.equal(isRfc1918Ipv4('172.32.0.1'), false);
  assert.equal(isRfc1918Ipv4('192.168.31.212'), true);
  assert.equal(isRfc1918Ipv4('127.0.0.1'), false);
  assert.equal(isRfc1918Ipv4('169.254.1.2'), false);
  assert.equal(isRfc1918Ipv4('0.0.0.0'), false);

  assert.equal(isTailscaleCgnatIpv4('100.64.0.1'), true);
  assert.equal(isTailscaleCgnatIpv4('100.96.0.6'), true);
  assert.equal(isTailscaleCgnatIpv4('100.127.255.254'), true);
  assert.equal(isTailscaleCgnatIpv4('100.63.255.255'), false);
  assert.equal(isTailscaleCgnatIpv4('100.128.0.0'), false);
  assert.equal(isPrivateOrTailscaleIpv4('8.8.8.8'), false);

  const mockIfaces = {
    lo0: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', internal: true }],
    en0: [{ address: '169.254.229.127', netmask: '255.255.0.0', family: 'IPv4', internal: false }],
    en1: [{ address: '10.10.0.5', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
    en2: [{ address: '192.168.50.10', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
    en3: [{ address: '192.168.31.212', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
    utun4: [{ address: '100.96.0.6', netmask: '255.255.255.255', family: 'IPv4', internal: false }],
  };

  // Priority 1: exact CIDR match
  assert.equal(selectLocalCallbackAddress('http://192.168.31.110:8766/mcp', mockIfaces), '192.168.31.212');
  // Priority 2: same /16 fallback
  assert.equal(selectLocalCallbackAddress('http://192.168.99.5:8766/mcp', mockIfaces), '192.168.50.10');
  // Priority 3: RFC1918 fallback
  assert.equal(selectLocalCallbackAddress('http://172.20.10.2:8766/mcp', mockIfaces), '10.10.0.5');
  // Tailscale target matches macOS /32 utun4
  assert.equal(selectLocalCallbackAddress('http://100.100.1.2:8766/mcp', mockIfaces), '100.96.0.6');
  // Tailscale target with no local Tailscale interface returns null
  assert.equal(selectLocalCallbackAddress('http://100.100.1.2:8766/mcp', { en3: mockIfaces.en3 }), null);
  // RFC1918 target with only Tailscale local interface returns null
  assert.equal(selectLocalCallbackAddress('http://192.168.31.110:8766/mcp', { utun4: mockIfaces.utun4 }), null);

  // Strictly null for loopback, link-local, domains, public IPs, invalid URLs
  for (const rejected of [
    'http://127.0.0.1:8765/mcp',
    'http://localhost:8765/mcp',
    'http://[::1]:8765/mcp',
    'http://169.254.229.10:8766/mcp',
    'https://relay.example.com/mcp',
    'http://8.8.8.8:8766/mcp',
    'http://0.0.0.0:8766/mcp',
    'ws://192.168.31.110:8766/mcp',
    'not-a-url',
  ]) {
    assert.equal(selectLocalCallbackAddress(rejected, mockIfaces), null, `must reject ${rejected}`);
  }
});

test('detectMikaPackages uses --user 0 first with fallback and getDeviceLanAddresses filters & prioritizes Wi-Fi/Tailscale', async () => {
  const calls = [];
  const pkgs = await detectMikaPackages('HONOR200', {
    adbPath: '/fake/adb',
    execFileImpl: (_bin, args, _opts, cb) => {
      const cmd = args.join(' ');
      calls.push(cmd);
      if (cmd.includes('--user 0')) {
        return cb(null, 'package:com.botstudio.wemika\npackage:com.wangzan101.mika\n', '');
      }
      return cb(new Error('should not fall back when --user 0 succeeds'));
    },
  });
  assert.deepEqual(pkgs, ['com.botstudio.wemika', 'com.wangzan101.mika']);
  assert.equal(calls.length, 1);

  // Fallback when --user 0 errors or returns empty (and ignores noisy SecurityException lines)
  const fallbackPkgs = await detectMikaPackages('HONOR200', {
    adbPath: '/fake/adb',
    execFileImpl: (_bin, args, _opts, cb) => {
      const cmd = args.join(' ');
      if (cmd.includes('--user 0')) return cb(new Error('SecurityException: user 100'), '', 'SecurityException');
      return cb(null, 'Exception occurred while executing\npackage:com.botstudio.wemika\n', '');
    },
  });
  assert.deepEqual(fallbackPkgs, ['com.botstudio.wemika']);

  const ipOutput = [
    '1: lo: <LOOPBACK,UP,LOWER_UP> mtu 65536',
    '    inet 127.0.0.1/8 scope host lo',
    '12: rmnet_data0: <UP,LOWER_UP> mtu 1500',
    '    inet 10.22.33.44/30 scope global rmnet_data0',
    '18: tun0: <POINTOPOINT,UP,LOWER_UP> mtu 1280',
    '    inet 100.100.1.2/32 scope global tun0',
    '23: wlan0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500',
    '    inet 169.254.1.2/16 scope link wlan0',
    '    inet 192.168.31.110/24 brd 192.168.31.255 scope global wlan0',
    '24: eth0: <BROADCAST,MULTICAST,UP,LOWER_UP>',
    '    inet 8.8.8.8/24 scope global eth0',
  ].join('\n');
  assert.deepEqual(parseDeviceLanAddresses(ipOutput), ['192.168.31.110', '100.100.1.2', '10.22.33.44']);

  const queried = await getDeviceLanAddresses('HONOR200', {
    adbPath: '/fake/adb',
    execFileImpl: (_bin, args, _opts, cb) => {
      assert.equal(args.join(' '), '-s HONOR200 shell ip -4 addr show');
      cb(null, ipOutput, '');
    },
  });
  assert.deepEqual(queried, ['192.168.31.110', '100.100.1.2', '10.22.33.44']);
});

test('createMikaCallbackIngress binds single private IP, enforces 200/401/404/413/400/408, reuses/rotates on switch, and closes cleanly', async t => {
  const realLan = findRealLocalPrivateIp('rfc1918');
  const recordedBinds = [];
  const received = [];

  const targetHost = realLan ? realLan.address : '192.168.31.212';
  const mockLanIfaces = realLan
    ? { en0: [realLan] }
    : { en0: [{ address: '192.168.31.212', netmask: '255.255.255.0', family: 'IPv4', internal: false }] };
  const mockTailscaleIfaces = {
    utun4: [{ address: '100.96.0.6', netmask: '255.255.255.255', family: 'IPv4', internal: false }],
  };

  let activeIfaces = mockLanIfaces;
  const ingress = createMikaCallbackIngress({
    onCallback: payload => {
      received.push(payload);
      return { ok: true, accepted: true, taskId: payload.task_id };
    },
    networkInterfaces: () => activeIfaces,
    requestTimeoutMs: 250,
    ...(realLan ? {} : { createServer: makeLoopbackMappedCreateServer(recordedBinds) }),
  });
  t.after(() => ingress.close());

  // 1. Loopback and public URLs are strictly skipped
  const skipLoopback = await ingress.ensureForTarget('http://127.0.0.1:8765/mcp');
  assert.equal(skipLoopback.ok, false);
  assert.equal(skipLoopback.reason, 'no_matching_private_interface');
  const skipPublic = await ingress.ensureForTarget('https://relay.example.com/mcp');
  assert.equal(skipPublic.ok, false);
  assert.equal(ingress.status().running, false);

  // 2. Matching LAN target starts single-IP server with obmcb_ token; status() hides token
  const targetLanUrl = `http://${targetHost}:8766/mcp`;
  const started = await ingress.ensureForTarget(targetLanUrl);
  assert.equal(started.ok, true);
  assert.equal(started.host, targetHost);
  assert.notEqual(started.host, '0.0.0.0');
  assert.ok(started.token.startsWith('obmcb_'));
  assert.equal(started.url, `http://${targetHost}:${started.port}${CALLBACK_PATH}`);
  if (!realLan) {
    assert.equal(recordedBinds[0].host, targetHost);
  }
  const st = ingress.status();
  assert.equal(st.running, true);
  assert.equal(st.host, targetHost);
  assert.equal(st.hasToken, true);
  assert.equal('token' in st, false);

  // Reuse on repeated call for same subnet
  const reused = await ingress.ensureForTarget(targetLanUrl);
  assert.equal(reused.port, started.port);
  assert.equal(reused.token, started.token);

  const reqUrlBase = realLan ? `http://${started.host}:${started.port}` : `http://127.0.0.1:${started.port}`;

  // 3. Valid POST /v1/mika/callback -> 200
  const okRes = await httpRequest(`${reqUrlBase}${CALLBACK_PATH}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${started.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ task_id: 'lan-cb-1', status: 'done', answer: '成功' }),
  });
  assert.equal(okRes.status, 200);
  assert.equal(okRes.json.accepted, true);
  assert.equal(received.length, 1);

  // 4. Missing or wrong token -> 401
  const noAuth = await httpRequest(`${reqUrlBase}${CALLBACK_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ task_id: 'lan-cb-2', status: 'done' }),
  });
  assert.equal(noAuth.status, 401);
  assert.equal(noAuth.json.code, 'UNAUTHENTICATED');

  const wrongAuth = await httpRequest(`${reqUrlBase}${CALLBACK_PATH}`, {
    method: 'POST',
    headers: { Authorization: 'Bearer obmcb_wrong_token_value', 'Content-Type': 'application/json' },
    body: JSON.stringify({ task_id: 'lan-cb-2', status: 'done' }),
  });
  assert.equal(wrongAuth.status, 401);

  // 5. All other paths/methods -> 404 (even with valid token)
  for (const [method, p] of [
    ['GET', CALLBACK_PATH],
    ['PUT', CALLBACK_PATH],
    ['GET', '/v1/bots'],
    ['POST', '/v1/tasks'],
    ['POST', `${CALLBACK_PATH}/extra`],
  ]) {
    const notFound = await httpRequest(`${reqUrlBase}${p}`, {
      method,
      headers: { Authorization: `Bearer ${started.token}` },
    });
    assert.equal(notFound.status, 404, `${method} ${p} must return 404`);
    assert.equal(notFound.json.code, 'NOT_FOUND');
  }

  // 6. Body > 64 KiB -> 413 (declared Content-Length AND chunked)
  const bigBody = JSON.stringify({ task_id: 'big', status: 'done', pad: 'x'.repeat(DEFAULT_MAX_BODY_BYTES + 256) });
  const tooLargeHeader = await httpRequest(`${reqUrlBase}${CALLBACK_PATH}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${started.token}`, 'Content-Type': 'application/json' },
    body: bigBody,
  });
  assert.equal(tooLargeHeader.status, 413);
  assert.equal(tooLargeHeader.json.code, 'PAYLOAD_TOO_LARGE');

  const tooLargeChunked = await httpRequest(`${reqUrlBase}${CALLBACK_PATH}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${started.token}`, 'Content-Type': 'application/json' },
    body: bigBody,
    chunked: true,
  });
  assert.equal(tooLargeChunked.status, 413);
  assert.equal(tooLargeChunked.json.code, 'PAYLOAD_TOO_LARGE');

  // 7. Invalid JSON & non-object JSON -> 400
  const badJson = await httpRequest(`${reqUrlBase}${CALLBACK_PATH}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${started.token}`, 'Content-Type': 'application/json' },
    body: '{broken',
  });
  assert.equal(badJson.status, 400);
  const arrayJson = await httpRequest(`${reqUrlBase}${CALLBACK_PATH}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${started.token}`, 'Content-Type': 'application/json' },
    body: '[1,2,3]',
  });
  assert.equal(arrayJson.status, 400);

  // 8. Stalled body times out with 408
  const timeoutRes = await new Promise((resolve, reject) => {
    const parsed = new URL(`${reqUrlBase}${CALLBACK_PATH}`);
    const req = http.request({
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname,
      method: 'POST',
      headers: {
        Authorization: `Bearer ${started.token}`,
        'Content-Type': 'application/json',
        'Content-Length': '64',
      },
      agent: false,
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    req.on('error', reject);
    req.write('{"task_id":');
  });
  assert.equal(timeoutRes.status, 408);
  assert.equal(timeoutRes.json.code, 'REQUEST_TIMEOUT');

  // 9. Network switch (LAN -> Tailscale) rebinds and rotates token cleanly (using hermetic ingress)
  const switchBinds = [];
  let switchIfaces = {
    en1: [{ address: '192.168.31.212', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
    utun4: [{ address: '100.96.0.6', netmask: '255.255.255.255', family: 'IPv4', internal: false }],
  };
  const switchIngress = createMikaCallbackIngress({
    networkInterfaces: () => switchIfaces,
    createServer: makeLoopbackMappedCreateServer(switchBinds),
  });
  t.after(() => switchIngress.close());
  const firstBind = await switchIngress.ensureForTarget('http://192.168.31.110:8766/mcp');
  const secondBind = await switchIngress.ensureForTarget('http://100.100.1.2:8766/mcp');
  assert.equal(firstBind.host, '192.168.31.212');
  assert.equal(secondBind.host, '100.96.0.6');
  assert.notEqual(secondBind.token, firstBind.token);
  assert.deepEqual(switchBinds.map(b => b.host), ['192.168.31.212', '100.96.0.6']);

  // 10. close() is idempotent and clears host/port/token
  await ingress.close();
  await ingress.close();
  assert.deepEqual(ingress.status(), { running: false, host: null, port: null, url: null, hasToken: false });
});

test('MikaMcpHost auto-starts private callback ingress on LAN HTTP without getCallbackConfig, delivers live callback, skips public relay, and closes cleanly', async t => {
  const home = makeTempDir();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const realLan = findRealLocalPrivateIp('rfc1918');
  const bindIp = realLan ? realLan.address : '192.168.31.212';
  const recordedBinds = [];
  const registrations = [];
  const deliveredFeedback = [];

  const mock = await startMockWemikaServer({
    handlers: {
      wemika_set_callback: async args => {
        registrations.push(args);
        return { ok: true, configured: true, url: args.url };
      },
    },
  });
  t.after(() => mock.close());

  const lanTargetUrl = `http://${bindIp.replace(/\.\d+$/, '.110')}:8766/mcp`;
  const mockIfaces = realLan
    ? { en0: [realLan] }
    : { en0: [{ address: bindIp, netmask: '255.255.255.0', family: 'IPv4', internal: false }] };

  const host = createMikaMcpHost({
    home,
    waitSliceSeconds: 1,
    networkInterfaces: mockIfaces,
    // Redirect MCP client calls to local mock server while preserving connection.url = lanTargetUrl
    createClient: opts => {
      const { MikaMcpClient } = require('../src/mika-mcp-client');
      return new MikaMcpClient({ ...opts, url: mock.url });
    },
    ...(realLan ? {} : {
      createCallbackIngress: opts => createMikaCallbackIngress({
        ...opts,
        createServer: makeLoopbackMappedCreateServer(recordedBinds),
      }),
    }),
    onFeedback: fb => deliveredFeedback.push(fb),
  });
  t.after(() => host.close());

  // Configure wireless LAN HTTP profile with NO getCallbackConfig provided
  host.configure({ botId: MIKA_PHONE_BOT_ID, transport: 'http', url: lanTargetUrl, token: mock.token });

  const probed = await host.probe({ botId: MIKA_PHONE_BOT_ID });
  assert.equal(probed.connected, true);
  assert.equal(probed.callbackRegistered, true);
  assert.match(probed.callbackUrl, new RegExp(`^http://${bindIp.replace(/\./g, '\\.')}:\\d+/v1/mika/callback$`));
  assert.equal('callbackToken' in probed, false);
  assert.equal(registrations.length, 1);
  assert.equal(registrations[0].url, probed.callbackUrl);
  assert.ok(registrations[0].token.startsWith('obmcb_'));
  assert.equal(JSON.stringify(probed).includes(registrations[0].token), false, 'probe must never leak callback token');

  // Run async tool task and simulate phone actively POSTing to the registered private callback URL
  const runRes = await host.runAsTool({ callerBotId: 'wave_brain', goal: '无线查快递', wait: false });
  assert.equal(runRes.mode, 'async');
  // Registration is cached (still 1 call)
  assert.equal(registrations.length, 1);

  const ingressStatus = host.getCallbackIngressStatus();
  assert.equal(ingressStatus.running, true);
  const postUrl = realLan ? registrations[0].url : `http://127.0.0.1:${ingressStatus.port}${CALLBACK_PATH}`;
  const cbRes = await httpRequest(postUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${registrations[0].token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      task_id: runRes.taskId,
      status: 'done',
      answer: '无线主动回调完成：快递已签收',
    }),
  });
  assert.equal(cbRes.status, 200);
  assert.equal(cbRes.json.accepted, true);
  assert.equal(deliveredFeedback.length, 1);
  assert.equal(deliveredFeedback[0].callerBotId, 'wave_brain');
  assert.equal(deliveredFeedback[0].source, 'phone_callback');
  assert.equal(deliveredFeedback[0].answer, '无线主动回调完成：快递已签收');

  // Public HTTPS relay skips LAN ingress listener
  const publicHome = makeTempDir();
  t.after(() => fs.rmSync(publicHome, { recursive: true, force: true }));
  const publicHost = createMikaMcpHost({
    home: publicHome,
    networkInterfaces: mockIfaces,
    createClient: opts => {
      const { MikaMcpClient } = require('../src/mika-mcp-client');
      return new MikaMcpClient({ ...opts, url: mock.url });
    },
  });
  t.after(() => publicHost.close());
  publicHost.configure({ botId: MIKA_PHONE_BOT_ID, transport: 'http', url: 'https://relay.example.com/mcp', token: mock.token });
  const publicProbe = await publicHost.probe({ botId: MIKA_PHONE_BOT_ID });
  assert.equal(publicProbe.callbackRegistered, false);
  assert.equal('callbackUrl' in publicProbe, false);
  assert.equal(publicHost.getCallbackIngressStatus().running, false);

  // host.close() cleanly releases private callback ingress port and clears token
  await host.close();
  assert.deepEqual(host.getCallbackIngressStatus(), {
    running: false,
    host: null,
    port: null,
    url: null,
    hasToken: false,
  });
});
