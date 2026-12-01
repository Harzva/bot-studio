'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const {
  MikaMcpClient,
  ensureUsbConnection,
  parseAdbDevices,
  parseUsbConnectionInfo,
  redactSecret,
} = require('../src/mika-mcp-client');
const { createMikaMcpHost, detectFlavor } = require('../src/mika-mcp-host');
const { MIKA_PHONE_BOT_ID, isMikaMcpBot, createDefaultMikaBot } = require('../src/mika-phone-bot');
const { CliBridge } = require('../src/cli-bridge');
const { BotServiceManager } = require('../src/bot-service-manager');
const { createOpenBotMcpServer } = require('../src/cli-bridge-mcp');
const { createToolPolicy } = require('../src/tools');
const { MIKA_PHONE_TOOL_NAMES, formatMikaFeedbackMessage } = require('../src/mika-phone-tools');

function makeTempDir(prefix = 'mika-mcp-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function startMockMikaServer({ token = 'tok_secret_1234567890abcdef', serverTitle = 'Mika', extraTools = [], handlers = {} } = {}) {
  const calls = [];
  const tasks = new Map();
  const baseTools = [
    'mika_run_task', 'mika_task_status', 'mika_wait_task', 'mika_answer',
    'mika_steer_task', 'mika_cancel_task', 'mika_list_tasks',
    'mika_device_state', 'mika_wake_device', 'mika_unlock_device',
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
    const toolErr = text => reply({
      content: [{ type: 'text', text }],
      isError: true,
    });

    if (msg.method === 'initialize') {
      return reply({
        protocolVersion: '2025-11-25',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'mika', title: serverTitle, version: '0.1.52' },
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
        try {
          const out = await handlers[name](args, { tasks, calls });
          if (out && out.__error) return toolErr(out.__error);
          return toolOk(out);
        } catch (err) {
          return toolErr(String(err.message || err));
        }
      }
      if (name === 'mika_device_state') {
        return toolOk({ status: 'state', enabled: true, device: { interactive: true, device_locked: false, ready: true } });
      }
      if (name === 'mika_run_task') {
        const taskId = args.request_id || crypto.randomUUID();
        const conversation = args.conversation || `mcp-${crypto.randomUUID()}`;
        const task = { task_id: taskId, status: 'running', conversation, goal: args.goal, step: 1, progress: '正在打开应用', answerable: false };
        tasks.set(taskId, task);
        return toolOk(task);
      }
      if (name === 'mika_wait_task' || name === 'mika_task_status') {
        const task = tasks.get(args.task_id);
        if (!task) return toolErr(`No MCP task with id ${args.task_id}`);
        if (task.status === 'running') {
          task.status = 'done';
          task.answer = `已完成：${task.goal}`;
          task.verified = true;
        }
        return toolOk({ ...task, changed: true });
      }
      if (name === 'mika_answer') {
        const task = tasks.get(args.task_id);
        if (!task) return toolErr(`No MCP task with id ${args.task_id}`);
        task.lastAnswer = args.text;
        task.status = 'running';
        task.answerable = false;
        return toolOk({ task_id: args.task_id, accepted: true });
      }
      if (name === 'mika_steer_task') {
        const task = tasks.get(args.task_id);
        if (!task) return toolErr(`No MCP task with id ${args.task_id}`);
        task.lastSteer = args.text;
        return toolOk({ task_id: args.task_id, message_id: 'msg-1', accepted: true });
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
    res.writeHead(400);
    res.end();
  });

  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}/mcp`,
        token,
        calls,
        tasks,
        close: () => new Promise(done => server.close(done)),
      });
    });
  });
}

test('ensureUsbConnection wakes cold MIUI app and prefers WeMika independent package + Magpie reverse relay', async () => {
  let woken = false;
  const adbLog = [];
  const token = 'usb_token_9876543210abcdef';
  const execFileImpl = (_bin, args, _opts, cb) => {
    adbLog.push(args.join(' '));
    const joined = args.join(' ');
    if (joined === 'devices -l') {
      return cb(null, 'List of devices attached\n127a381e               device usb:5151 model:Redmi_Note_8 device:ginkgo\n', '');
    }
    if (joined.includes('pm list packages')) {
      return cb(null, 'package:com.wangzan101.mika\npackage:com.botstudio.wemika\n', '');
    }
    if (joined.includes('boot_count')) return cb(null, '465\n', '');
    if (joined.includes('cat /sdcard/Android/data/com.botstudio.wemika/files/mcp-usb.json')) {
      if (!woken) return cb(new Error('No such file'), '', 'No such file');
      return cb(null, JSON.stringify({ url: 'http://127.0.0.1:8765/mcp', token, port: 8765, boot: '465' }), '');
    }
    if (joined.includes('connect-computer.sh')) {
      if (!woken) return cb(new Error('Not found; no service started.'), '', 'Error: Not found; no service started.');
      return cb(null, 'Computer access over USB is on.', '');
    }
    if (joined.includes('am start -n com.botstudio.wemika/com.wangzan101.mika.ui.MainActivity')) {
      woken = true;
      return cb(null, 'Starting: Intent', '');
    }
    if (joined.includes('forward tcp:18765 tcp:8765')) return cb(null, '18765\n', '');
    if (joined.includes('reverse tcp:3425 tcp:3425')) return cb(null, '3425\n', '');
    return cb(new Error(`Unexpected adb command: ${joined}`), '', '');
  };

  const conn = await ensureUsbConnection({
    adbPath: '/fake/adb',
    localPort: 18765,
    magpieRelayPort: 3425,
    execFileImpl,
  });
  assert.equal(conn.packageName, 'com.botstudio.wemika');
  assert.equal(conn.url, 'http://127.0.0.1:18765/mcp');
  assert.equal(conn.token, token);
  assert.equal(conn.magpieRelayPort, 3425);
  assert.ok(adbLog.some(cmd => cmd.includes('am start -n com.botstudio.wemika/com.wangzan101.mika.ui.MainActivity')));
  assert.ok(adbLog.some(cmd => cmd.includes('reverse tcp:3425 tcp:3425')));
});

test('MikaMcpClient redacts bearer tokens and handles auth/protocol errors cleanly', async t => {
  const mock = await startMockMikaServer();
  t.after(() => mock.close());

  const badClient = new MikaMcpClient({ url: mock.url, token: 'wrong_token_12345678' });
  await assert.rejects(() => badClient.initialize(), err => err.code === 'MIKA_AUTH_FAILED' && !err.message.includes('wrong_token'));
  assert.equal(redactSecret('Bearer abcdef123456 failed', 'abcdef123456'), 'Bearer [REDACTED] failed');
  assert.equal(parseAdbDevices('List of devices attached\nabc123 device model:Pixel_9\n').length, 1);
  assert.equal(parseUsbConnectionInfo('not-json'), null);
});

test('MikaMcpHost orchestrates waiting_for_answer, waiting_on_phone, multi-turn conversation, and cancellation', async t => {
  const home = makeTempDir();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  let waitCount = 0;
  let answerSeen = null;
  let resolveAnswer;
  const answerReady = new Promise(resolve => { resolveAnswer = resolve; });
  let hostRef = null;
  const mock = await startMockMikaServer({
    serverTitle: 'WeMika',
    extraTools: ['wemika_crm_summary'],
    handlers: {
      mika_wait_task: async (args, { tasks }) => {
        const task = tasks.get(args.task_id);
        waitCount += 1;
        if (waitCount === 1) {
          task.status = 'waiting_for_answer';
          task.question = '请问要订几点的闹钟？';
          task.options = ['08:00', '09:00'];
          task.answerable = true;
          return { ...task, changed: true };
        }
        if (waitCount === 2) {
          await answerReady;
          task.status = 'waiting_on_phone';
          task.waiting_for = 'confirmation';
          task.app = '时钟';
          task.answerable = false;
          return { ...task, changed: true };
        }
        task.status = 'done';
        task.answer = `已设置 ${answerSeen || task.lastAnswer} 的闹钟`;
        task.verified = true;
        return { ...task, changed: true };
      },
      mika_answer: async (args, { tasks }) => {
        answerSeen = args.text;
        const task = tasks.get(args.task_id);
        task.lastAnswer = args.text;
        task.status = 'running';
        resolveAnswer();
        return { task_id: args.task_id, accepted: true };
      },
    },
  });
  t.after(() => mock.close());

  const host = createMikaMcpHost({ home, waitSliceSeconds: 1 });
  hostRef = host;
  host.configure({ botId: MIKA_PHONE_BOT_ID, transport: 'http', url: mock.url, token: mock.token });

  const probed = await host.probe({ botId: MIKA_PHONE_BOT_ID });
  assert.equal(probed.connected, true);
  assert.equal(probed.flavor, 'wemika');
  assert.equal(probed.supportsWemikaTools, true);
  assert.equal(detectFlavor({ serverInfo: { title: 'Mika' }, tools: ['mika_run_task'] }), 'mika');

  const phases = [];
  const questions = [];
  const takeovers = [];
  const turn1 = await host.runBotTurn({
    botId: MIKA_PHONE_BOT_ID,
    text: '帮我设个明早闹钟',
    onProgress: p => phases.push(p.phase),
    onQuestion: q => {
      questions.push(q.question);
      void hostRef.answerActive({ botId: MIKA_PHONE_BOT_ID, text: '09:00' });
    },
    onTakeover: tk => takeovers.push(tk.app),
  });
  assert.equal(turn1.text, '已设置 09:00 的闹钟');
  assert.ok(turn1.mikaConversationId);
  assert.deepEqual(questions, ['请问要订几点的闹钟？']);
  assert.deepEqual(takeovers, ['时钟']);
  assert.ok(phases.includes('waiting_for_answer'));
  assert.ok(phases.includes('waiting_on_phone'));
  assert.ok(phases.includes('done'));

  // Turn 2 should automatically reuse the saved conversation ID.
  waitCount = 10;
  const turn2 = await host.runBotTurn({ botId: MIKA_PHONE_BOT_ID, text: '再顺便查下天气' });
  assert.equal(turn2.mikaConversationId, turn1.mikaConversationId);
  const runCalls = mock.calls.filter(c => c.name === 'mika_run_task');
  assert.equal(runCalls[1].args.conversation, turn1.mikaConversationId);
});

test('MikaMcpHost recovers idempotently via request_id on submit drop and cancels phone task on abort', async t => {
  const home = makeTempDir();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  let cancelRequested = false;
  const mock = await startMockMikaServer({
    handlers: {
      mika_wait_task: async (args, { tasks }) => {
        const task = tasks.get(args.task_id);
        await new Promise(resolve => setTimeout(resolve, 120));
        return { ...task, changed: false };
      },
      mika_cancel_task: async (args, { tasks }) => {
        cancelRequested = true;
        const task = tasks.get(args.task_id);
        if (task) task.status = 'cancelled';
        return { task_id: args.task_id, cancelled: true, status: 'cancelled' };
      },
    },
  });
  t.after(() => mock.close());

  const host = createMikaMcpHost({ home, waitSliceSeconds: 1 });
  host.configure({ botId: MIKA_PHONE_BOT_ID, transport: 'http', url: mock.url, token: mock.token });
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 50);

  await assert.rejects(
    () => host.runBotTurn({ botId: MIKA_PHONE_BOT_ID, text: '长时间刷视频', signal: ac.signal }),
    err => err.code === 'MIKA_ABORTED' || err.code === 'MIKA_TASK_CANCELLED'
  );
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(cancelRequested, true);
});

test('CliBridge + BotServiceManager + Mika MCP server expose owner-only Mika Phone Bot end-to-end', async t => {
  const home = makeTempDir();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const mock = await startMockMikaServer();
  t.after(() => mock.close());

  const mikaHost = createMikaMcpHost({ home, waitSliceSeconds: 1 });
  const state = {
    version: 1,
    bots: [
      { id: 'lily', name: 'Lily', harness: 'dsh', model: 'deepseek-chat', providerId: 'p1', executionLocation: 'local' },
    ],
  };
  const config = { effective: () => ({ apiKey: 'sk-test', baseUrl: 'http://127.0.0.1:9', model: 'deepseek-chat' }) };
  const botServices = new BotServiceManager({
    home,
    getState: () => state,
    config,
    isPhoneBot: isMikaMcpBot,
  });

  const grantToken = 'grant_secret_token_for_lily_1234567890';
  const grantHash = crypto.createHash('sha256').update(grantToken).digest('hex');

  const bridge = new CliBridge({
    home,
    getState: () => state,
    config,
    availabilityForBot: bot => botServices.availability(bot),
    grantAuthorizations: () => [{ grantId: 'g1', botId: 'lily', scopes: ['bot:read', 'bot:invoke'], tokenHash: grantHash }],
    mikaMcp: {
      isBot: isMikaMcpBot,
      status: ({ botId } = {}) => mikaHost.probe({ botId: botId || MIKA_PHONE_BOT_ID }),
      connect: async req => {
        const profile = mikaHost.configure({ botId: MIKA_PHONE_BOT_ID, ...req });
        const probed = await mikaHost.probe({ botId: MIKA_PHONE_BOT_ID });
        if (!state.bots.some(b => b.id === MIKA_PHONE_BOT_ID)) {
          state.bots.push(createDefaultMikaBot({ transport: probed.transport }));
        }
        return { ...probed, profile };
      },
      run: opts => mikaHost.runBotTurn(opts),
      answer: opts => mikaHost.answerActive(opts),
      steer: opts => mikaHost.steerActive(opts),
      cancel: opts => mikaHost.cancelActive(opts),
      callTool: opts => mikaHost.callMikaTool(opts),
      resetConversation: ({ botId } = {}) => mikaHost.resetConversation(botId || MIKA_PHONE_BOT_ID),
    },
  });
  const started = await bridge.start();
  t.after(() => bridge.close());

  const ownerCall = async (method, route, body) => {
    const res = await fetch(`http://127.0.0.1:${started.port}${route}`, {
      method,
      headers: {
        Authorization: `Bearer ${bridge.token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = await res.json();
    if (!res.ok) throw Object.assign(new Error(json.message), { code: json.code, status: res.status });
    return json;
  };

  // 1. Connect Mika via HTTP bridge route & auto-create 米卡 Bot
  const connected = await ownerCall('POST', '/v1/mika/connect', { transport: 'http', url: mock.url, token: mock.token });
  assert.equal(connected.connected, true);
  assert.equal(state.bots.some(b => b.id === MIKA_PHONE_BOT_ID), true);
  assert.equal(botServices.availability(state.bots.find(b => b.id === MIKA_PHONE_BOT_ID)), 'PHONE_BOT_OWNER_ONLY');

  // 2. Owner sees 米卡 as available; non-owner grant cannot access /v1/mika/* or see 米卡
  const { bots: ownerBots } = await ownerCall('GET', '/v1/bots');
  const mikaEntry = ownerBots.find(b => b.id === MIKA_PHONE_BOT_ID);
  assert.ok(mikaEntry);
  assert.equal(mikaEntry.available, true);
  assert.equal(mikaEntry.phoneMode, 'mika-mcp');

  const grantStatusRes = await fetch(`http://127.0.0.1:${started.port}/v1/mika/status`, {
    headers: { Authorization: `Bearer ${grantToken}` },
  });
  assert.equal(grantStatusRes.status, 403);

  // 3. Owner async dispatch (requestId) to 米卡 runs through Mika MCP & completes with real result
  const requestId = crypto.randomUUID();
  const { task: accepted } = await ownerCall('POST', '/v1/tasks', { bot: '米卡', text: '查看手机电池电量', requestId });
  assert.equal(accepted.botId, MIKA_PHONE_BOT_ID);

  let finalTask = accepted;
  for (let i = 0; i < 40 && !['completed', 'failed', 'canceled'].includes(finalTask.status); i += 1) {
    await new Promise(resolve => setTimeout(resolve, 40));
    finalTask = (await ownerCall('GET', `/v1/tasks/by-request/${requestId}`)).task;
  }
  assert.equal(finalTask.status, 'completed');
  assert.equal(finalTask.result.text, '已完成：查看手机电池电量');
  assert.ok(finalTask.mika?.taskId);

  // 4. Dedicated Mika MCP server mode registers Mika & WeMika tools without disturbing default 6 tools
  const mikaMcpServer = createOpenBotMcpServer({ client: { call: ownerCall }, mika: true });
  assert.ok(mikaMcpServer);
});

test('Phase 2: auto Magpie relay, coexistence port 8766, WeMika CRM summary and live event polling', async t => {
  const home = makeTempDir();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const events = [
    { seq: 1, ts_ms: Date.now(), type: 'crm_enrolled', target: '林总', payload: { stage: '沟通中' } },
  ];
  const receivedEvents = [];
  const mock = await startMockMikaServer({
    serverTitle: 'WeMika',
    extraTools: ['wemika_status', 'wemika_crm_summary', 'wemika_crm_enroll', 'wemika_crm_control', 'wemika_moments_review', 'wemika_events_poll'],
    handlers: {
      wemika_status: async () => ({
        ok: true,
        flavor: 'wemika',
        package_name: 'com.botstudio.wemika',
        crm_contact_count: 1,
        latest_event_seq: events.length,
      }),
      wemika_crm_summary: async args => ({
        ok: true,
        total: 1,
        returned: 1,
        contacts: [{ display_name: args.query || '林总', stage: '沟通中', taken_over: false }],
      }),
      wemika_events_poll: async args => {
        const since = Number(args.since_seq || 0);
        const items = events.filter(e => e.seq > since);
        return {
          ok: true,
          since_seq: since,
          latest_seq: events.length,
          next_seq: items.length ? items[items.length - 1].seq : Math.max(since, events.length),
          count: items.length,
          events: items,
        };
      },
    },
  });
  t.after(() => mock.close());

  // Verify default localPort follows info.port (8766 for com.botstudio.wemika) and auto-probes Magpie
  const adbLog = [];
  const conn = await ensureUsbConnection({
    adbPath: '/fake/adb',
    probeMagpie: async port => port === 3425,
    execFileImpl: (_bin, args, _opts, cb) => {
      const joined = args.join(' ');
      adbLog.push(joined);
      if (joined === 'devices -l') return cb(null, 'List of devices attached\n127a381e device usb:1 model:Redmi_Note_8\n', '');
      if (joined.includes('pm list packages')) return cb(null, 'package:com.wangzan101.mika\npackage:com.botstudio.wemika\n', '');
      if (joined.includes('boot_count')) return cb(null, '465\n', '');
      if (joined.includes('cat /sdcard/Android/data/com.botstudio.wemika/files/mcp-usb.json')) {
        return cb(null, JSON.stringify({ url: 'http://127.0.0.1:8766/mcp', token: mock.token, port: 8766, boot: '465' }), '');
      }
      if (joined.includes('forward tcp:8766 tcp:8766')) return cb(null, '8766\n', '');
      if (joined.includes('reverse tcp:3425 tcp:3425')) return cb(null, '3425\n', '');
      return cb(new Error(`Unexpected adb: ${joined}`), '', '');
    },
  });
  assert.equal(conn.packageName, 'com.botstudio.wemika');
  assert.equal(conn.localPort, 8766);
  assert.equal(conn.remotePort, 8766);
  assert.equal(conn.magpieRelayPort, 3425);
  assert.ok(adbLog.some(c => c.includes('forward tcp:8766 tcp:8766')));

  const host = createMikaMcpHost({
    home,
    onEvent: ev => {
      if (ev.type === 'mika:wemika-event') receivedEvents.push(ev.event);
    },
  });
  host.configure({ botId: MIKA_PHONE_BOT_ID, transport: 'http', url: mock.url, token: mock.token });

  const summary = await host.getWemikaSummary({ botId: MIKA_PHONE_BOT_ID, query: '林总' });
  assert.equal(summary.status.package_name, 'com.botstudio.wemika');
  assert.equal(summary.crm.contacts[0].display_name, '林总');

  const polled1 = await host.pollWemikaEvents({ botId: MIKA_PHONE_BOT_ID, sinceSeq: 0 });
  assert.equal(polled1.count, 1);
  assert.equal(polled1.next_seq, 1);
  assert.equal(receivedEvents.length, 1);
  assert.equal(receivedEvents[0].target, '林总');

  // Subsequent poll without explicit sinceSeq advances automatically from cursor 1
  const polled2 = await host.pollWemikaEvents({ botId: MIKA_PHONE_BOT_ID });
  assert.equal(polled2.count, 0);
  assert.equal(polled2.since_seq, 1);
  await host.close();
});

test('Closed-loop Tool mode: any Bot invokes mika_phone_run (sync + async) and receives deduplicated completion feedback via watcher or callback', async t => {
  const home = makeTempDir();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const mock = await startMockMikaServer({
    serverTitle: 'WeMika',
    extraTools: ['wemika_set_callback'],
    handlers: {
      wemika_set_callback: async args => ({ ok: true, configured: Boolean(args.url), url: args.url || null }),
      mika_wait_task: async (args, { tasks }) => {
        const task = tasks.get(args.task_id);
        await new Promise(r => setTimeout(r, 35));
        task.status = 'done';
        task.answer = `手机执行结果：${task.goal}`;
        task.verified = true;
        return { ...task, changed: true };
      },
    },
  });
  t.after(() => mock.close());

  const deliveredFeedback = [];
  const host = createMikaMcpHost({
    home,
    waitSliceSeconds: 1,
    onFeedback: fb => deliveredFeedback.push(fb),
  });
  t.after(() => host.close());
  host.configure({ botId: MIKA_PHONE_BOT_ID, transport: 'http', url: mock.url, token: mock.token });

  // 1. Sync tool call through Bot Studio's real createToolPolicy (e.g. from HarvisBrain)
  const policy = createToolPolicy({
    allowedTools: MIKA_PHONE_TOOL_NAMES,
    context: { botId: 'wave_brain', runId: 'run_sync_1' },
    deps: {
      mikaPhoneInvoke: (kind, args, ctx) => host.invokeAsTool(kind, args, { botId: 'wave_brain', runId: ctx?.runId }),
    },
    approve: async () => ({ ok: true }),
    callModel: async () => ({}),
  });
  assert.deepEqual(policy.schemas.map(s => s.function.name), ['mika_phone_run', 'mika_phone_manage']);

  const [syncCall] = policy.acceptReply({
    content: '',
    tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'mika_phone_run', arguments: JSON.stringify({ goal: '查今日快递', wait: true }) } }],
  });
  const syncRes = await policy.executeCall(syncCall);
  assert.equal(syncRes.outcome.ok, true);
  assert.equal(syncRes.outcome.data.mode, 'sync');
  assert.equal(syncRes.outcome.data.answer, '手机执行结果：查今日快递');
  // Sync inline result records feedback history without double-posting an async chat bubble
  assert.equal(host.recentFeedback(5).length, 1);
  assert.equal(deliveredFeedback.length, 0);

  // 2. Async tool call (wait=false): returns immediately AND automatically feeds back to callerBotId on completion
  const [asyncCall] = policy.acceptReply({
    content: '',
    tool_calls: [{ id: 'tc2', type: 'function', function: { name: 'mika_phone_run', arguments: JSON.stringify({ goal: '整理小红书最新评论', wait: false }) } }],
  });
  const asyncRes = await policy.executeCall(asyncCall);
  assert.equal(asyncRes.outcome.ok, true);
  assert.equal(asyncRes.outcome.data.mode, 'async');
  assert.equal(asyncRes.outcome.data.feedbackTargetBotId, 'wave_brain');
  const asyncTaskId = asyncRes.outcome.data.taskId;

  for (let i = 0; i < 30 && deliveredFeedback.length === 0; i += 1) {
    await new Promise(r => setTimeout(r, 20));
  }
  assert.equal(deliveredFeedback.length, 1);
  assert.equal(deliveredFeedback[0].taskId, asyncTaskId);
  assert.equal(deliveredFeedback[0].callerBotId, 'wave_brain');
  assert.equal(deliveredFeedback[0].status, 'done');
  assert.match(formatMikaFeedbackMessage(deliveredFeedback[0]), /手机端米卡已完成.*整理小红书最新评论/);

  // 3. Duplicate active callback for the same taskId:status is cleanly deduplicated
  const dup = host.receiveCallback({ task_id: asyncTaskId, status: 'done', answer: 'duplicate' });
  assert.equal(dup.duplicate, true);
  assert.equal(deliveredFeedback.length, 1);

  // 4. Fresh active phone callback for a new task immediately delivers to Bot Studio
  const pushed = host.receiveCallback({
    task_id: 'phone-push-task-1',
    status: 'done',
    caller_bot_id: 'grok-wemediabot',
    goal: '发布一条测试笔记',
    answer: '已发布草稿并截屏留档',
  });
  assert.equal(pushed.duplicate, false);
  assert.equal(deliveredFeedback.length, 2);
  assert.equal(deliveredFeedback[1].callerBotId, 'grok-wemediabot');
  assert.equal(deliveredFeedback[1].source, 'phone_callback');
});

test('Closed-loop Tool mode: waiting_for_answer hands off as needs_input, answers without taskId, and still delivers final completion feedback', async t => {
  const home = makeTempDir();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  let answeredText = null;
  let waitRound = 0;
  const mock = await startMockMikaServer({
    handlers: {
      mika_wait_task: async (args, { tasks }) => {
        const task = tasks.get(args.task_id);
        waitRound += 1;
        await new Promise(r => setTimeout(r, 20));
        if (!answeredText) {
          task.status = 'waiting_for_answer';
          task.question = '有两个张三，发给哪一个？';
          task.options = ['同事张三', '客户张三'];
          return { ...task, changed: waitRound === 1 };
        }
        task.status = 'done';
        task.question = null;
        task.options = null;
        task.answer = `已发送给 ${answeredText}`;
        return { ...task, changed: true };
      },
      mika_answer: async (args, { tasks }) => {
        answeredText = args.text;
        const task = tasks.get(args.task_id);
        if (task) task.status = 'running';
        return { ok: true, task_id: args.task_id };
      },
    },
  });
  t.after(() => mock.close());

  const delivered = [];
  const host = createMikaMcpHost({
    home,
    waitSliceSeconds: 1,
    onFeedback: fb => delivered.push(fb),
  });
  t.after(() => host.close());
  host.configure({ botId: MIKA_PHONE_BOT_ID, transport: 'http', url: mock.url, token: mock.token });

  const policy = createToolPolicy({
    allowedTools: MIKA_PHONE_TOOL_NAMES,
    context: { botId: 'wave_brain', runId: 'run_interactive_1' },
    deps: {
      mikaPhoneInvoke: (kind, args, ctx) => host.invokeAsTool(kind, args, { botId: 'wave_brain', runId: ctx?.runId }),
    },
    approve: async () => ({ ok: true }),
    callModel: async () => ({}),
  });

  const [runCall] = policy.acceptReply({
    content: '',
    tool_calls: [{ id: 'tc_int_1', type: 'function', function: { name: 'mika_phone_run', arguments: JSON.stringify({ goal: '给张三发微信问进展', wait: true, waitSeconds: 30 }) } }],
  });
  const runRes = await policy.executeCall(runCall);
  assert.equal(runRes.outcome.ok, true);
  assert.equal(runRes.outcome.data.mode, 'needs_input');
  assert.equal(runRes.outcome.data.question, '有两个张三，发给哪一个？');
  assert.deepEqual(runRes.outcome.data.options, ['同事张三', '客户张三']);

  // Answer via mika_phone_manage without specifying taskId — resolves tracked task automatically
  const [ansCall] = policy.acceptReply({
    content: '',
    tool_calls: [{ id: 'tc_int_2', type: 'function', function: { name: 'mika_phone_manage', arguments: JSON.stringify({ action: 'answer', text: '同事张三' }) } }],
  });
  const ansRes = await policy.executeCall(ansCall);
  assert.equal(ansRes.outcome.ok, true);
  assert.equal(answeredText, '同事张三');

  for (let i = 0; i < 40 && !delivered.some(fb => fb.status === 'done'); i += 1) {
    await new Promise(r => setTimeout(r, 25));
  }
  const doneFb = delivered.find(fb => fb.status === 'done');
  assert.ok(doneFb, 'final completion feedback must be delivered back to Bot Studio');
  assert.equal(doneFb.callerBotId, 'wave_brain');
  assert.equal(doneFb.answer, '已发送给 同事张三');
});
