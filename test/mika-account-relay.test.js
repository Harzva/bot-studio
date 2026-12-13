'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const WebSocket = require('ws');

const { createHumanTeamServer } = require('../src/human-team-server');
const { createAccountPhoneRelayClient } = require('../src/mika-account-relay-client');
const { MikaMcpClient, sanitizeExtraHeaders } = require('../src/mika-mcp-client');
const { createMikaMcpHost, redactProfileForView } = require('../src/mika-mcp-host');
const { MIKA_PHONE_BOT_ID } = require('../src/mika-phone-bot');
const { MIKA_PHONE_TOOL_NAMES } = require('../src/mika-phone-tools');
const { createToolPolicy } = require('../src/tools');

const ACCOUNT_A_TOKEN = 'acct_a_session_token_9876543210abcdef';
const ACCOUNT_B_TOKEN = 'acct_b_session_token_fedcba0123456789';
const PHONE_MCP_TOKEN = 'phone_mcp_secret_token_abcdef0123456789';

function makeTempDir(prefix = 'mika-account-relay-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFakeVerifier() {
  const principals = new Map([
    [`Bearer ${ACCOUNT_A_TOKEN}`, {
      issuer: 'https://id.test.local',
      id: 'acct_alice_001',
      email: 'alice@example.com',
      name: 'Alice',
      sessionId: 'sess_alice_1',
      emailVerified: true,
      accountType: 'email',
    }],
    [`Bearer ${ACCOUNT_B_TOKEN}`, {
      issuer: 'https://id.test.local',
      id: 'acct_bob_002',
      email: 'bob@example.com',
      name: 'Bob',
      sessionId: 'sess_bob_1',
      emailVerified: true,
      accountType: 'email',
    }],
  ]);
  return async headers => principals.get(headers.get('authorization')) || null;
}

function connectRelayWs(wsUrl, { token, protocols } = {}) {
  return new Promise((resolve, reject) => {
    const opts = {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    };
    const ws = protocols !== undefined
      ? new WebSocket(wsUrl, protocols, opts)
      : new WebSocket(wsUrl, opts);
    let settled = false;
    ws.once('open', () => {
      if (settled) return;
      settled = true;
      resolve(ws);
    });
    ws.once('unexpected-response', (_req, res) => {
      if (settled) return;
      settled = true;
      res.resume();
      const err = new Error(`Unexpected HTTP ${res.statusCode}`);
      err.statusCode = res.statusCode;
      reject(err);
    });
    ws.once('error', err => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function attachMockWeMikaRelayHandler(ws, { phoneMcpToken = PHONE_MCP_TOKEN } = {}) {
  const tasks = new Map();
  const receivedFrames = [];
  const runGoals = [];
  const tools = [
    'mika_run_task',
    'mika_task_status',
    'mika_wait_task',
    'mika_answer',
    'mika_steer_task',
    'mika_cancel_task',
    'mika_list_tasks',
    'mika_device_state',
    'wemika_status',
  ];

  ws.on('message', async raw => {
    const frame = JSON.parse(raw.toString('utf8'));
    receivedFrames.push(frame);
    if (frame.type !== 'request') return;

    const respond = (status, obj, headers = { 'content-type': 'application/json' }) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      ws.send(JSON.stringify({
        type: 'response',
        id: frame.id,
        status,
        headers,
        body: Buffer.from(JSON.stringify(obj), 'utf8').toString('base64'),
      }));
    };

    if (frame.headers?.authorization !== `Bearer ${phoneMcpToken}`) {
      return respond(401, { jsonrpc: '2.0', error: { code: -32600, message: 'Unauthorized' } });
    }

    const msg = JSON.parse(Buffer.from(frame.body || '', 'base64').toString('utf8'));
    const reply = result => respond(200, { jsonrpc: '2.0', id: msg.id, result });
    const toolOk = obj => reply({
      content: [{ type: 'text', text: JSON.stringify(obj) }],
      structuredContent: obj,
      isError: false,
    });
    const toolErr = text => reply({
      content: [{ type: 'text', text }],
      isError: true,
    });

    if (msg.method === 'initialize') {
      return reply({
        protocolVersion: '2025-11-25',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'mika', title: 'WeMika', version: '0.2.0' },
      });
    }
    if (msg.method === 'tools/list') {
      return reply({
        tools: tools.map(name => ({ name, description: name, inputSchema: { type: 'object', properties: {} } })),
      });
    }
    if (msg.method === 'tools/call') {
      const { name, arguments: args = {} } = msg.params || {};
      if (name === 'mika_device_state') {
        return toolOk({ status: 'state', enabled: true, device: { interactive: true, device_locked: false, ready: true } });
      }
      if (name === 'mika_run_task') {
        const taskId = args.request_id || crypto.randomUUID();
        const conversation = args.conversation || `relay-conv-${crypto.randomUUID().slice(0, 8)}`;
        const task = {
          task_id: taskId,
          status: 'running',
          conversation,
          goal: args.goal,
          step: 1,
          progress: '正在手机端执行',
          answerable: false,
        };
        runGoals.push(args.goal);
        tasks.set(taskId, task);
        return toolOk(task);
      }
      if (name === 'mika_wait_task' || name === 'mika_task_status') {
        const task = tasks.get(args.task_id);
        if (!task) return toolErr(`Unknown task ${args.task_id}`);
        if (task.status === 'running') {
          await new Promise(r => setTimeout(r, 20));
          task.status = 'done';
          task.answer = `手机已完成：${task.goal}`;
          task.verified = true;
        }
        return toolOk({ ...task, changed: true });
      }
      if (name === 'mika_cancel_task') {
        const task = tasks.get(args.task_id);
        if (task) task.status = 'cancelled';
        return toolOk({ task_id: args.task_id, cancelled: true, status: 'cancelled' });
      }
      if (name === 'mika_list_tasks') {
        return toolOk({ tasks: [...tasks.values()] });
      }
      return toolErr(`Unknown tool: ${name}`);
    }
    return respond(400, { jsonrpc: '2.0', error: { code: -32601, message: 'Unsupported method' } });
  });

  return { tasks, receivedFrames, runGoals };
}

test('End-to-end account-scoped mika-relay.v2: pairing, WS handshake, cross-account isolation, MikaMcpHost + ToolPolicy run/batch, and unpair', async t => {
  const dir = makeTempDir();
  const hostHome = makeTempDir('mika-relay-host-');
  let server = null;
  let host = null;
  let phoneWs = null;
  t.after(async () => {
    try { phoneWs?.terminate(); } catch (_) {}
    if (host) await host.close().catch(() => {});
    if (server) await server.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(hostHome, { recursive: true, force: true });
  });

  server = await createHumanTeamServer({
    dir,
    verify: createFakeVerifier(),
    companyData: false,
  });

  const relayA = createAccountPhoneRelayClient({
    baseUrl: server.url,
    getAccountAuthHeader: () => `Bearer ${ACCOUNT_A_TOKEN}`,
  });
  const relayB = createAccountPhoneRelayClient({
    baseUrl: server.url,
    getAccountAuthHeader: () => `Bearer ${ACCOUNT_B_TOKEN}`,
  });

  // 1. Account A generates a one-time pair code; WeMika pairs via POST /pair
  const pairCodeRes = await relayA.createPairCode({ deviceName: 'HONOR 200 Pro' });
  assert.equal(pairCodeRes.ok, true);
  assert.equal(typeof pairCodeRes.code, 'string');
  assert.ok(pairCodeRes.code.length >= 8 && pairCodeRes.code.length <= 64);
  assert.equal(pairCodeRes.deviceName, 'HONOR 200 Pro');
  assert.equal(pairCodeRes.gatewayUrl, server.url);

  const pairResp = await fetch(`${server.url}/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: pairCodeRes.code }),
  });
  assert.equal(pairResp.status, 200);
  const pairJson = await pairResp.json();
  assert.deepEqual(Object.keys(pairJson).sort(), ['deviceToken', 'mcpUrl']);
  assert.match(pairJson.deviceToken, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(pairJson.mcpUrl, `${server.url}/mcp`);

  // Reusing the one-time pair code must fail with 401
  const reuseResp = await fetch(`${server.url}/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: pairCodeRes.code }),
  });
  assert.equal(reuseResp.status, 401);

  // Persisted device store must NEVER contain plaintext deviceToken
  const devicesStorePath = path.join(dir, 'mika-relay', 'mika-relay-devices.json');
  const rawStore = fs.readFileSync(devicesStorePath, 'utf8');
  assert.ok(!rawStore.includes(pairJson.deviceToken), 'mika-relay-devices.json must not store plaintext deviceToken');
  const expectedHash = crypto.createHash('sha256').update(pairJson.deviceToken, 'utf8').digest('hex');
  assert.ok(rawStore.includes(expectedHash), 'mika-relay-devices.json must store SHA-256 hash of deviceToken');

  // 2. WeMika simulated RelayClient connects via GET /device
  const wsUrl = `${server.url.replace(/^http/, 'ws')}/device`;

  // Wrong device token -> 401
  await assert.rejects(
    () => connectRelayWs(wsUrl, { token: 'invalid_device_token_aaaaaaaaaaaaaaaaaaaaaaa', protocols: 'mika-relay.v2' }),
    err => err.statusCode === 401
  );

  // Missing mika-relay.v2 subprotocol -> 426
  await assert.rejects(
    () => connectRelayWs(wsUrl, { token: pairJson.deviceToken }),
    err => err.statusCode === 426
  );

  // Valid token + mika-relay.v2 subprotocol -> open & echoed subprotocol
  phoneWs = await connectRelayWs(wsUrl, {
    token: pairJson.deviceToken,
    protocols: 'mika-relay.v2',
  });
  assert.equal(phoneWs.protocol, 'mika-relay.v2');
  const phoneMock = attachMockWeMikaRelayHandler(phoneWs, { phoneMcpToken: PHONE_MCP_TOKEN });

  // 3. Account A discovers online device; Account B is strictly isolated
  const listA = await relayA.listDevices();
  assert.equal(listA.ok, true);
  assert.equal(listA.devices.length, 1);
  const devA = listA.devices[0];
  assert.equal(devA.name, 'HONOR 200 Pro');
  assert.equal(devA.online, true);
  assert.equal(devA.deviceToken, undefined);
  assert.equal(devA.deviceTokenHash, undefined);
  assert.ok(!JSON.stringify(listA).includes(pairJson.deviceToken));

  const listB = await relayB.listDevices();
  assert.equal(listB.ok, true);
  assert.deepEqual(listB.devices, []);

  // Account B direct call to Account A's /mcp endpoint must be rejected (403)
  const crossMcpRes = await fetch(
    `${server.url}/api/v1/phone-relay/devices/${encodeURIComponent(devA.deviceId)}/mcp`,
    {
      method: 'POST',
      headers: {
        'x-openbot-account-token': `Bearer ${ACCOUNT_B_TOKEN}`,
        Authorization: `Bearer ${PHONE_MCP_TOKEN}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    }
  );
  assert.ok(crossMcpRes.status === 403 || crossMcpRes.status === 404, `Expected 403/404, got ${crossMcpRes.status}`);

  // Account B unpairDevice on Account A's device must fail with 404
  await assert.rejects(
    () => relayB.unpairDevice(devA.deviceId),
    err => err.httpStatus === 404
  );

  // 4. Account A builds MCP connection, configures MikaMcpHost, verifies redaction, and runs mika_phone_run + mika_phone_batch
  const conn = relayA.buildMcpConnection({
    deviceId: devA.deviceId,
    phoneMcpToken: PHONE_MCP_TOKEN,
  });
  assert.equal(conn.transport, 'http');
  assert.equal(conn.url, `${server.url}/api/v1/phone-relay/devices/${encodeURIComponent(devA.deviceId)}/mcp`);
  assert.equal(conn.token, PHONE_MCP_TOKEN);
  assert.equal(conn.extraHeaders['x-openbot-account-token'], `Bearer ${ACCOUNT_A_TOKEN}`);

  host = createMikaMcpHost({
    home: hostHome,
    enablePrivateCallbackIngress: false,
    waitSliceSeconds: 1,
  });

  const configuredView = host.configure({ botId: MIKA_PHONE_BOT_ID, ...conn });
  assert.equal(configuredView.hasToken, true);
  assert.equal(configuredView.token, undefined);
  assert.deepEqual(configuredView.extraHeaders, { 'x-openbot-account-token': '[REDACTED]' });
  assert.deepEqual(configuredView.extraHeaderKeys, ['x-openbot-account-token']);
  assert.ok(!JSON.stringify(configuredView).includes(ACCOUNT_A_TOKEN));
  assert.ok(!JSON.stringify(configuredView).includes(PHONE_MCP_TOKEN));

  const redactedDirect = redactProfileForView(host.getProfile(MIKA_PHONE_BOT_ID));
  assert.deepEqual(redactedDirect.extraHeaders, { 'x-openbot-account-token': '[REDACTED]' });
  assert.ok(!JSON.stringify(redactedDirect).includes(ACCOUNT_A_TOKEN));

  const probed = await host.probe({ botId: MIKA_PHONE_BOT_ID });
  assert.equal(probed.ok, true);
  assert.equal(probed.connected, true);
  assert.equal(probed.flavor, 'wemika');
  assert.ok(!JSON.stringify(probed).includes(ACCOUNT_A_TOKEN));
  assert.ok(!JSON.stringify(probed).includes(PHONE_MCP_TOKEN));

  // Verify phone received phone MCP Authorization header and NEVER received x-openbot-account-token
  assert.ok(phoneMock.receivedFrames.length >= 2);
  for (const fr of phoneMock.receivedFrames.filter(f => f.type === 'request')) {
    assert.equal(fr.headers.authorization, `Bearer ${PHONE_MCP_TOKEN}`);
    assert.equal(fr.headers['x-openbot-account-token'], undefined);
  }

  // Real createToolPolicy: mika_phone_run + mika_phone_batch (serial + parallel)
  const policy = createToolPolicy({
    allowedTools: MIKA_PHONE_TOOL_NAMES,
    context: { botId: 'wave_brain', runId: 'run_relay_e2e' },
    deps: {
      mikaPhoneInvoke: (kind, args, ctx) => host.invokeAsTool(kind, args, { botId: 'wave_brain', runId: ctx?.runId }),
    },
    approve: async () => ({ ok: true }),
    callModel: async () => ({}),
  });

  // 4a. mika_phone_run (sync)
  const [runCall] = policy.acceptReply({
    content: '',
    tool_calls: [{
      id: 'tc_relay_run',
      type: 'function',
      function: {
        name: 'mika_phone_run',
        arguments: JSON.stringify({ goal: '查询手机今日日程', wait: true }),
      },
    }],
  });
  const runOut = await policy.executeCall(runCall);
  assert.equal(runOut.outcome.ok, true);
  assert.equal(runOut.outcome.data.mode, 'sync');
  assert.equal(runOut.outcome.data.status, 'done');
  assert.equal(runOut.outcome.data.answer, '手机已完成：查询手机今日日程');

  // 4b. mika_phone_batch (serial with passContext)
  const [serialCall] = policy.acceptReply({
    content: '',
    tool_calls: [{
      id: 'tc_relay_batch_serial',
      type: 'function',
      function: {
        name: 'mika_phone_batch',
        arguments: JSON.stringify({
          title: '串行中继任务',
          mode: 'serial',
          passContext: true,
          wait: true,
          tasks: ['第一步打开备忘录', '第二步汇总待办'],
        }),
      },
    }],
  });
  const serialOut = await policy.executeCall(serialCall);
  assert.equal(serialOut.outcome.ok, true);
  assert.equal(serialOut.outcome.data.mode, 'sync');
  assert.equal(serialOut.outcome.data.batch.status, 'done');
  assert.equal(serialOut.outcome.data.batch.items.length, 2);
  assert.deepEqual(serialOut.outcome.data.batch.items.map(i => i.status), ['done', 'done']);
  assert.ok(
    phoneMock.runGoals.some(g => g.includes('第一步打开备忘录') && g.includes('第二步汇总待办')),
    'serial passContext should pass step 1 output into step 2 goal'
  );

  // 4c. mika_phone_batch (parallel concurrency=2 across 3 tasks)
  const [parallelCall] = policy.acceptReply({
    content: '',
    tool_calls: [{
      id: 'tc_relay_batch_parallel',
      type: 'function',
      function: {
        name: 'mika_phone_batch',
        arguments: JSON.stringify({
          title: '并行中继任务',
          mode: 'parallel',
          concurrency: 2,
          wait: true,
          tasks: ['并行查天气', '并行查快递', '并行查电量'],
        }),
      },
    }],
  });
  const parallelOut = await policy.executeCall(parallelCall);
  assert.equal(parallelOut.outcome.ok, true);
  assert.equal(parallelOut.outcome.data.mode, 'sync');
  assert.equal(parallelOut.outcome.data.batch.status, 'done');
  assert.equal(parallelOut.outcome.data.batch.items.length, 3);
  assert.deepEqual(parallelOut.outcome.data.batch.items.map(i => i.status), ['done', 'done', 'done']);

  // 5. Phone unpairs via DELETE /device -> WS closes, device removed, old token reconnect returns 401
  const wsClosed = new Promise(resolve => {
    if (phoneWs.readyState === WebSocket.CLOSED) return resolve();
    phoneWs.once('close', () => resolve());
  });
  const unpairResp = await fetch(`${server.url}/device`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${pairJson.deviceToken}` },
  });
  assert.equal(unpairResp.status, 204);
  await wsClosed;

  const listAfterUnpair = await relayA.listDevices();
  assert.equal(listAfterUnpair.ok, true);
  assert.deepEqual(listAfterUnpair.devices, []);

  await assert.rejects(
    () => connectRelayWs(wsUrl, { token: pairJson.deviceToken, protocols: 'mika-relay.v2' }),
    err => err.statusCode === 401
  );

  const repeatUnpair = await fetch(`${server.url}/device`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${pairJson.deviceToken}` },
  });
  assert.equal(repeatUnpair.status, 401);
});

test('MikaMcpClient extraHeaders sanitizes reserved/invalid headers and redacts leaked extraHeader secrets', async () => {
  const cleaned = sanitizeExtraHeaders({
    'x-openbot-account-token': 'Bearer super_secret_acct_token_12345',
    Authorization: 'Bearer hijack_1',
    authorization: 'Bearer hijack_2',
    'Content-Type': 'text/plain',
    Accept: '*/*',
    Host: 'evil.example',
    'Content-Length': '12',
    'x-bad-newline': 'a\r\nb',
    '__proto__': 'pollute',
  });
  assert.deepEqual(cleaned, {
    'x-openbot-account-token': 'Bearer super_secret_acct_token_12345',
  });

  let observedKeys = null;
  const client = new MikaMcpClient({
    url: 'http://127.0.0.1:9999/mcp',
    token: 'phone_secret_token_xyz98765',
    extraHeaders: {
      'x-openbot-account-token': 'Bearer super_secret_acct_token_12345',
      authorization: 'Bearer hijack',
    },
    requestImpl: async (_url, opts) => {
      observedKeys = Object.keys(opts.headers);
      assert.equal(opts.headers.Authorization, 'Bearer phone_secret_token_xyz98765');
      assert.equal(opts.headers['x-openbot-account-token'], 'Bearer super_secret_acct_token_12345');
      throw new Error('Upstream failed for Bearer super_secret_acct_token_12345 and phone_secret_token_xyz98765');
    },
  });

  await assert.rejects(
    () => client.initialize(),
    err => {
      assert.ok(!err.message.includes('super_secret_acct_token_12345'));
      assert.ok(!err.message.includes('phone_secret_token_xyz98765'));
      return true;
    }
  );
  assert.ok(observedKeys.indexOf('x-openbot-account-token') < observedKeys.indexOf('Authorization'));
  assert.ok(!observedKeys.includes('authorization'));
});

test('MikaMcpClient emits X-Mika-Client, X-Mika-Device-Name, and X-Mika-Device-Id headers', async () => {
  let capturedHeaders = null;
  const client = new MikaMcpClient({
    url: 'http://127.0.0.1:8766/mcp',
    token: 'phone_secret_token_xyz98765',
    deviceName: '我的 Mac Studio',
    deviceId: 'mac-studio-01',
    requestImpl: async (_url, opts) => {
      capturedHeaders = opts.headers;
      return {
        statusCode: 200,
        headers: {},
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: { serverInfo: { name: 'mika', version: '0.1.52' } },
        }),
      };
    },
  });

  await client.initialize();
  assert.equal(capturedHeaders['X-Mika-Client'], 'mac-studio-01');
  assert.equal(decodeURIComponent(capturedHeaders['X-Mika-Device-Name']), '我的 Mac Studio');
  assert.equal(capturedHeaders['X-Mika-Device-Id'], 'mac-studio-01');
  assert.equal(capturedHeaders['X-Mika-Caller-Bot'], undefined);
});

test('MikaMcpClient emits URL-encoded X-Mika-Caller-Bot header and normalizes syncBatch() payload', async () => {
  const calls = [];
  const client = new MikaMcpClient({
    url: 'http://127.0.0.1:8766/mcp',
    token: 'phone_secret_token_xyz98765',
    deviceName: 'Mac Studio',
    deviceId: 'mac-studio',
    callerBot: '默认助手\r\n',
    requestImpl: async (_url, opts) => {
      const body = JSON.parse(opts.body);
      calls.push({ headers: opts.headers, body });
      return {
        statusCode: 200,
        headers: {},
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            content: [{ type: 'text', text: JSON.stringify({ ok: true, batch_id: 'b1', item_count: 2, status: 'partial' }) }],
            structuredContent: { ok: true, batch_id: 'b1', item_count: 2, status: 'partial' },
            isError: false,
          },
        }),
      };
    },
  });

  await client.runTask({ goal: '打开微信' });
  assert.equal(decodeURIComponent(calls[0].headers['X-Mika-Caller-Bot']), '默认助手');

  const syncRes = await client.syncBatch({
    batchId: 'mikabatch_abc123',
    title: '早间巡检\n清单',
    mode: 'serial',
    status: 'partial_failed',
    callerBotId: 'wave_brain',
    callerBotName: '阿波',
    transport: 'http',
    createdAt: 1700000000000,
    updatedAt: 1700000005000,
    items: [
      {
        id: 'item_1',
        index: 0,
        title: '查消息',
        goal: '查看微信未读',
        status: 'done',
        taskId: 't_1',
        conversationId: 'c_1',
        answer: '3 条未读',
      },
      {
        id: 'item_2',
        index: 1,
        title: '回复',
        goal: '回复联系人',
        status: 'waiting_for_answer',
        taskId: 't_2',
        question: '确认发送吗？',
        waitingFor: 'confirm',
      },
    ],
  });

  assert.equal(syncRes.ok, true);
  assert.equal(decodeURIComponent(calls[1].headers['X-Mika-Caller-Bot']), '阿波');
  assert.equal(calls[1].body.method, 'tools/call');
  assert.equal(calls[1].body.params.name, 'wemika_sync_batch');
  assert.deepEqual(calls[1].body.params.arguments, {
    batch_id: 'mikabatch_abc123',
    title: '早间巡检 清单',
    mode: 'serial',
    status: 'partial',
    caller_bot_id: 'wave_brain',
    caller_bot_name: '阿波',
    device_name: 'Mac Studio',
    device_id: 'mac-studio',
    transport: 'network',
    created_at_ms: 1700000000000,
    updated_at_ms: 1700000005000,
    items: [
      {
        id: 'item_1',
        index: 0,
        title: '查消息',
        goal: '查看微信未读',
        status: 'done',
        task_id: 't_1',
        conversation_id: 'c_1',
        answer: '3 条未读',
      },
      {
        id: 'item_2',
        index: 1,
        title: '回复',
        goal: '回复联系人',
        status: 'waiting_for_answer',
        task_id: 't_2',
        question: '确认发送吗？',
        waiting_for: 'confirm',
      },
    ],
  });

  // Per-request empty callerBot suppresses X-Mika-Caller-Bot header cleanly
  await client.callTool('mika_device_state', {}, { callerBot: null });
  assert.equal(calls[2].headers['X-Mika-Caller-Bot'], undefined);

  // Validation rejects missing batch_id, bad status, and >20 items
  await assert.rejects(() => client.syncBatch({ status: 'running', items: [] }), err => err.code === 'MIKA_INVALID_BATCH');
  await assert.rejects(() => client.syncBatch({ batchId: 'b1', status: 'bogus', items: [] }), err => err.code === 'MIKA_INVALID_BATCH');
  await assert.rejects(
    () => client.syncBatch({
      batchId: 'b1',
      status: 'running',
      items: Array.from({ length: 21 }, (_, i) => ({ id: `i${i}`, goal: `g${i}`, status: 'queued' })),
    }),
    err => err.code === 'MIKA_INVALID_BATCH'
  );
});

test('Relay preflight readiness suspends mika_run_task when phone helper_available=false and auto-resumes on recovery', async t => {
  const dir = makeTempDir('mika-relay-preflight-');
  const hostHome = makeTempDir('mika-relay-preflight-host-');
  let server = null;
  let host = null;
  let phoneWs = null;
  t.after(async () => {
    try { phoneWs?.terminate(); } catch (_) {}
    if (host) await host.close().catch(() => {});
    if (server) await server.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(hostHome, { recursive: true, force: true });
  });

  server = await createHumanTeamServer({
    dir,
    verify: createFakeVerifier(),
    companyData: false,
  });

  const relayA = createAccountPhoneRelayClient({
    baseUrl: server.url,
    getAccountAuthHeader: () => `Bearer ${ACCOUNT_A_TOKEN}`,
  });
  const pairCodeRes = await relayA.createPairCode({ deviceName: 'HONOR Relay Preflight' });
  const pairResp = await fetch(`${server.url}/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: pairCodeRes.code }),
  });
  const pairJson = await pairResp.json();

  phoneWs = await connectRelayWs(`${server.url.replace(/^http/, 'ws')}/device`, {
    token: pairJson.deviceToken,
    protocols: 'mika-relay.v2',
  });

  let helperReady = false;
  let runTaskCount = 0;
  const tasks = new Map();
  phoneWs.on('message', raw => {
    const frame = JSON.parse(raw.toString('utf8'));
    if (frame.type !== 'request') return;
    const msg = JSON.parse(Buffer.from(frame.body || '', 'base64').toString('utf8'));
    const reply = result => phoneWs.send(JSON.stringify({
      type: 'response',
      id: frame.id,
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }), 'utf8').toString('base64'),
    }));
    const toolOk = obj => reply({
      content: [{ type: 'text', text: JSON.stringify(obj) }],
      structuredContent: obj,
      isError: false,
    });
    if (msg.method === 'initialize') {
      return reply({ protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 'mika', title: 'WeMika', version: '0.2.0' } });
    }
    if (msg.method === 'tools/list') {
      return reply({
        tools: ['mika_run_task', 'mika_wait_task', 'mika_device_state'].map(name => ({ name, inputSchema: { type: 'object', properties: {} } })),
      });
    }
    if (msg.method === 'tools/call') {
      const { name, arguments: args = {} } = msg.params || {};
      if (name === 'mika_device_state') {
        return toolOk({
          status: 'state',
          enabled: true,
          device: { interactive: true, device_locked: false, helper_available: helperReady, ready: helperReady },
        });
      }
      if (name === 'mika_run_task') {
        runTaskCount += 1;
        const taskId = args.request_id || crypto.randomUUID();
        const task = { task_id: taskId, status: 'running', conversation: 'conv-relay-pf', goal: args.goal };
        tasks.set(taskId, task);
        return toolOk(task);
      }
      if (name === 'mika_wait_task') {
        const task = tasks.get(args.task_id);
        task.status = 'done';
        task.answer = `中继恢复完成：${task.goal}`;
        return toolOk({ ...task, changed: true });
      }
    }
  });

  const devices = await relayA.listDevices();
  const conn = relayA.buildMcpConnection({
    deviceId: devices.devices[0].deviceId,
    phoneMcpToken: PHONE_MCP_TOKEN,
  });

  const feedbacks = [];
  host = createMikaMcpHost({
    home: hostHome,
    enablePrivateCallbackIngress: false,
    waitSliceSeconds: 1,
    preflightPollIntervalMs: 25,
    preflightMaxWaitMs: 3000,
    healUsb: async () => ({ healed: false, serial: null, reason: 'no_usb_device' }),
    onFeedback: fb => feedbacks.push(fb),
  });
  host.configure({ botId: MIKA_PHONE_BOT_ID, ...conn });

  const waitingEvents = [];
  const res = await host.runAsTool({
    callerBotId: 'wave_brain',
    goal: '远程中继预检测试',
    wait: true,
    onWaitingOnPhone: ev => {
      waitingEvents.push(ev);
      assert.equal(runTaskCount, 0);
      setTimeout(() => { helperReady = true; }, 40);
    },
  });

  assert.equal(waitingEvents.length, 1);
  assert.equal(waitingEvents[0].waitingFor, 'phone_setup');
  assert.ok(feedbacks.some(f => f.status === 'waiting_on_phone' && f.waitingFor === 'phone_setup'));
  assert.equal(runTaskCount, 1);
  assert.equal(res.ok, true);
  assert.equal(res.status, 'done');
  assert.equal(res.answer, '中继恢复完成：远程中继预检测试');
});
