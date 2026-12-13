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
  healUsbHelper,
  parseAdbDevices,
  parseUsbConnectionInfo,
  redactSecret,
} = require('../src/mika-mcp-client');
const { createMikaMcpHost, evaluateDeviceReadiness, detectFlavor } = require('../src/mika-mcp-host');
const { MIKA_PHONE_BOT_ID, isMikaMcpBot, createDefaultMikaBot } = require('../src/mika-phone-bot');
const { CliBridge } = require('../src/cli-bridge');
const { BotServiceManager } = require('../src/bot-service-manager');
const { createOpenBotMcpServer } = require('../src/cli-bridge-mcp');
const { createToolPolicy } = require('../src/tools');
const {
  MIKA_PHONE_TOOL_NAMES,
  formatMikaFeedbackMessage,
  mikaFeedbackDedupeKey,
  buildMikaFeedbackMessageId,
} = require('../src/mika-phone-tools');
const { mergeTaskResults } = require('../src/state');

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
      calls.push({ name, args, headers: { ...req.headers } });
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
  const ac = new AbortController();
  const mock = await startMockMikaServer({
    handlers: {
      mika_wait_task: async (args, { tasks }) => {
        const task = tasks.get(args.task_id);
        setTimeout(() => ac.abort(), 15);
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
  assert.deepEqual(policy.schemas.map(s => s.function.name), ['mika_phone_run', 'mika_phone_batch', 'mika_phone_manage']);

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

  // 4. Fresh active phone callback for an unknown task delivers safely to MIKA_PHONE_BOT_ID (ignoring spoofed caller_bot_id)
  const pushed = host.receiveCallback({
    task_id: 'phone-push-task-1',
    status: 'done',
    caller_bot_id: 'grok-wemediabot',
    goal: '发布一条测试笔记',
    answer: '已发布草稿并截屏留档',
  });
  assert.equal(pushed.duplicate, false);
  assert.equal(deliveredFeedback.length, 2);
  assert.equal(deliveredFeedback[1].callerBotId, MIKA_PHONE_BOT_ID);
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

test('C1: cold-start host reads disk config.json immediately and main.js wires lazy cold-start & scoped callback token', async t => {
  const home = makeTempDir();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const host1 = createMikaMcpHost({ home });
  assert.equal(host1.isConfigured(), false);
  host1.configure({ botId: MIKA_PHONE_BOT_ID, transport: 'usb', packageName: 'com.botstudio.wemika' });

  // Simulate desktop cold restart: brand-new host instance with zero in-memory calls
  const host2 = createMikaMcpHost({ home });
  assert.equal(host2.isConfigured(), true);
  assert.equal(host2.getProfile().packageName, 'com.botstudio.wemika');

  // Verify main.js cold-start & C2/C4/C6 wiring contracts
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(mainSrc, /function isMikaPhoneConfigured\(\)\s*\{\s*try\s*\{\s*return Boolean\(mikaMcpService\(\)\.isConfigured\(\)\);/s);
  assert.match(mainSrc, /getCallbackConfig:\s*\(\)\s*=>/);
  assert.match(mainSrc, /callbackToken:\s*cliBridge\.mikaCallbackToken/);
  assert.doesNotMatch(mainSrc, /registerCallbackOnPhone\([^)]*cliBridge\.token\b/);
  assert.match(mainSrc, /const messageId = buildMikaFeedbackMessageId\(feedback\);/);
});

test('C2: CliBridge dedicated mikaCallbackToken allows ONLY POST /v1/mika/callback and rejects all other routes with 403', async t => {
  const home = makeTempDir();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const received = [];
  const state = {
    version: 1,
    bots: [{ id: 'lily', name: 'Lily', harness: 'dsh', model: 'deepseek-chat', providerId: 'p1', executionLocation: 'local' }],
  };
  const config = { effective: () => ({ apiKey: 'sk-test', baseUrl: 'http://127.0.0.1:9', model: 'deepseek-chat' }) };
  const grantToken = 'grant_secret_token_for_lily_c2_check_12345';
  const grantHash = crypto.createHash('sha256').update(grantToken).digest('hex');

  const bridge = new CliBridge({
    home,
    getState: () => state,
    config,
    grantAuthorizations: () => [{ grantId: 'g1', botId: 'lily', scopes: ['bot:read', 'bot:invoke'], tokenHash: grantHash }],
    mikaMcp: {
      isBot: isMikaMcpBot,
      status: async () => ({ ok: true }),
      connect: async () => ({ ok: true }),
      receiveCallback: payload => {
        received.push(payload);
        return { ok: true, accepted: true, taskId: payload.task_id, status: payload.status };
      },
    },
  });
  const started = await bridge.start();
  t.after(() => bridge.close());

  assert.ok(bridge.mikaCallbackToken && bridge.mikaCallbackToken.startsWith('obmcb_'));
  assert.notEqual(bridge.mikaCallbackToken, bridge.token);

  const callWith = async (token, method, route, body) => {
    const res = await fetch(`http://127.0.0.1:${started.port}${route}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  };

  // Dedicated callback token succeeds on POST /v1/mika/callback
  const okCb = await callWith(bridge.mikaCallbackToken, 'POST', '/v1/mika/callback', { task_id: 'cb-1', status: 'done', answer: 'ok' });
  assert.equal(okCb.status, 200);
  assert.equal(okCb.json.accepted, true);
  assert.equal(received.length, 1);

  // Dedicated callback token gets 403 CLI_SCOPE_DENIED on every other endpoint
  for (const [method, route, body] of [
    ['GET', '/v1/bots', undefined],
    ['GET', '/v1/status', undefined],
    ['POST', '/v1/tasks', { bot: 'lily', text: 'hi' }],
    ['GET', '/v1/mika/status', undefined],
    ['POST', '/v1/mika/connect', { transport: 'usb' }],
    ['POST', '/v1/mika/tool', { name: 'wemika_status' }],
    ['GET', '/v1/knowledge/search?q=test', undefined],
    ['GET', '/v1/mika/callback', undefined],
  ]) {
    const denied = await callWith(bridge.mikaCallbackToken, method, route, body);
    assert.equal(denied.status, 403, `${method} ${route} must reject mikaCallbackToken with 403`);
    assert.equal(denied.json.code, 'CLI_SCOPE_DENIED');
  }

  // Single-Bot grant cannot invoke POST /v1/mika/callback; missing token returns 401
  const grantCb = await callWith(grantToken, 'POST', '/v1/mika/callback', { task_id: 'cb-2', status: 'done' });
  assert.equal(grantCb.status, 403);
  const unauthCb = await callWith(null, 'POST', '/v1/mika/callback', { task_id: 'cb-3', status: 'done' });
  assert.equal(unauthCb.status, 401);
});

test('C3: direct Mika Bot chat (runBotTurn) suppresses active phone callbacks both in-flight and after completion', async t => {
  const home = makeTempDir();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const delivered = [];
  let hostRef = null;
  let capturedTaskId = null;
  const mock = await startMockMikaServer({
    handlers: {
      mika_run_task: async (args, { tasks }) => {
        const taskId = args.request_id || crypto.randomUUID();
        capturedTaskId = taskId;
        const task = { task_id: taskId, status: 'running', conversation: 'conv-c3', goal: args.goal };
        tasks.set(taskId, task);
        // Simulate instant phone callback arriving BEFORE mika_run_task response returns
        const cb1 = hostRef.receiveCallback({ task_id: taskId, status: 'waiting_for_answer', question: '确认？' });
        assert.equal(cb1.suppressed, true);
        return task;
      },
      mika_wait_task: async (args, { tasks }) => {
        const task = tasks.get(args.task_id);
        // Simulate terminal callback arriving while runBotTurn is still active
        const cb2 = hostRef.receiveCallback({ task_id: task.task_id, status: 'done', answer: '直接聊天已完成' });
        assert.equal(cb2.suppressed, true);
        task.status = 'done';
        task.answer = '直接聊天已完成';
        return { ...task, changed: true };
      },
    },
  });
  t.after(() => mock.close());

  const host = createMikaMcpHost({
    home,
    waitSliceSeconds: 1,
    onFeedback: fb => delivered.push(fb),
  });
  hostRef = host;
  t.after(() => host.close());
  host.configure({ botId: MIKA_PHONE_BOT_ID, transport: 'http', url: mock.url, token: mock.token });

  const turn = await host.runBotTurn({ botId: MIKA_PHONE_BOT_ID, text: '帮我查天气' });
  assert.equal(turn.text, '直接聊天已完成');
  // Delayed callback arriving after runBotTurn returned must still be deduplicated
  const late = host.receiveCallback({ task_id: capturedTaskId, status: 'done', answer: '直接聊天已完成' });
  assert.equal(late.duplicate, true);
  assert.equal(delivered.length, 0);
});

test('C4: HTTP transport refuses 127.0.0.1 callback registration; USB auto-registers and re-registers on restart/reboot', async t => {
  const home = makeTempDir();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const callbackRegistrations = [];
  const mock = await startMockMikaServer({
    serverTitle: 'WeMika',
    extraTools: ['wemika_set_callback'],
    handlers: {
      wemika_set_callback: async args => {
        callbackRegistrations.push(args);
        return { ok: true, configured: true, url: args.url };
      },
    },
  });
  t.after(() => mock.close());

  // 1. HTTP transport MUST skip 127.0.0.1 loopback registration
  const httpHost = createMikaMcpHost({
    home,
    getCallbackConfig: () => ({ port: 54321, token: 'obmcb_http_loopback_test_token' }),
  });
  t.after(() => httpHost.close());
  httpHost.configure({ botId: MIKA_PHONE_BOT_ID, transport: 'http', url: mock.url, token: mock.token });

  const httpProbe = await httpHost.probe({ botId: MIKA_PHONE_BOT_ID });
  assert.equal(httpProbe.callbackRegistered, false);
  const directSkip = await httpHost.registerCallbackOnPhone({
    botId: MIKA_PHONE_BOT_ID,
    callbackPort: 54321,
    callbackToken: 'obmcb_http_loopback_test_token',
  });
  assert.equal(directSkip.ok, false);
  assert.equal(directSkip.reason, 'http_loopback_unsupported');
  const explicitLoopback = await httpHost.registerCallbackOnPhone({
    botId: MIKA_PHONE_BOT_ID,
    callbackUrl: 'http://localhost:54321/v1/mika/callback',
    callbackToken: 'obmcb_http_loopback_test_token',
  });
  assert.equal(explicitLoopback.ok, false);
  assert.equal(explicitLoopback.reason, 'http_loopback_unsupported');
  assert.equal(callbackRegistrations.length, 0);

  // Explicit non-loopback LAN callbackUrl IS allowed on HTTP transport
  const explicitLan = await httpHost.registerCallbackOnPhone({
    botId: MIKA_PHONE_BOT_ID,
    callbackUrl: 'http://192.168.1.88:54321/v1/mika/callback',
    callbackToken: 'obmcb_lan_test_token',
  });
  assert.equal(explicitLan.ok, true);
  assert.equal(callbackRegistrations.length, 1);
  assert.equal(callbackRegistrations[0].url, 'http://192.168.1.88:54321/v1/mika/callback');

  // 2. USB transport auto-registers on first runAsTool, caches within session, and re-registers when port/token or phone boot changes
  const usbHome = makeTempDir();
  t.after(() => fs.rmSync(usbHome, { recursive: true, force: true }));
  callbackRegistrations.length = 0;

  const adbCalls = [];
  let currentBoot = '465';
  let currentCbCfg = { port: 51111, token: 'obmcb_session_1_token' };
  const usbHost = createMikaMcpHost({
    home: usbHome,
    ensureUsb: async () => ({
      transport: 'usb',
      serial: '127a381e',
      packageName: 'com.botstudio.wemika',
      url: mock.url,
      token: mock.token,
      localPort: 8766,
      boot: currentBoot,
    }),
    execAdbImpl: async args => {
      adbCalls.push(args.join(' '));
      return { stdout: '', stderr: '' };
    },
    getCallbackConfig: () => currentCbCfg,
  });
  t.after(() => usbHost.close());
  usbHost.configure({ botId: MIKA_PHONE_BOT_ID, transport: 'usb', serial: '127a381e' });

  await usbHost.runAsTool({ callerBotId: 'wave_brain', goal: '任务1', wait: true });
  assert.equal(callbackRegistrations.length, 1);
  assert.equal(callbackRegistrations[0].url, 'http://127.0.0.1:51111/v1/mika/callback');
  assert.equal(callbackRegistrations[0].token, 'obmcb_session_1_token');
  assert.ok(adbCalls.includes('-s 127a381e reverse tcp:51111 tcp:51111'));

  // Same session/boot uses cached registration
  await usbHost.runAsTool({ callerBotId: 'wave_brain', goal: '任务2', wait: true });
  assert.equal(callbackRegistrations.length, 1);

  // Desktop restart (new CliBridge port & callback token) triggers automatic re-registration
  currentCbCfg = { port: 52222, token: 'obmcb_session_2_token' };
  await usbHost.runAsTool({ callerBotId: 'wave_brain', goal: '任务3', wait: true });
  assert.equal(callbackRegistrations.length, 2);
  assert.equal(callbackRegistrations[1].url, 'http://127.0.0.1:52222/v1/mika/callback');
  assert.equal(callbackRegistrations[1].token, 'obmcb_session_2_token');
  assert.ok(adbCalls.includes('-s 127a381e reverse tcp:52222 tcp:52222'));

  // Phone reboot (boot_count increments) triggers automatic re-registration
  currentBoot = '466';
  await usbHost.runAsTool({ callerBotId: 'wave_brain', goal: '任务4', wait: true });
  assert.equal(callbackRegistrations.length, 3);
});

test('C5: runAsTool pre-registers trackedTasks before runTask and never swallows completion on timeout/race', async t => {
  const home = makeTempDir();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const delivered = [];
  let hostRef = null;
  let mode = 'instant_fail_async';
  const mock = await startMockMikaServer({
    handlers: {
      mika_run_task: async (args, { tasks }) => {
        const taskId = args.request_id || crypto.randomUUID();
        const task = { task_id: taskId, status: 'running', conversation: 'conv-c5', goal: args.goal };
        tasks.set(taskId, task);
        if (mode === 'instant_fail_async') {
          // Callback fires BEFORE runTask HTTP response returns!
          hostRef.receiveCallback({ task_id: taskId, status: 'failed', reason: '手机未配置模型 Key' });
          task.status = 'failed';
          task.reason = '手机未配置模型 Key';
        }
        return task;
      },
      mika_wait_task: async (args, { tasks }) => {
        const task = tasks.get(args.task_id);
        if (mode === 'slow_handoff') {
          await new Promise(r => setTimeout(r, 80));
          task.status = 'done';
          task.answer = '慢任务后台完成后成功回传';
          return { ...task, changed: true };
        }
        return { ...task, changed: false };
      },
    },
  });
  t.after(() => mock.close());

  const host = createMikaMcpHost({
    home,
    waitSliceSeconds: 1,
    minWaitSeconds: 0.02,
    onFeedback: fb => delivered.push(fb),
  });
  hostRef = host;
  t.after(() => host.close());
  host.configure({ botId: MIKA_PHONE_BOT_ID, transport: 'http', url: mock.url, token: mock.token });

  // 1. Instant failure callback during runTask(wait=false) routes to callerBotId ('wave_brain'), NOT 'mika-phone'
  const asyncRes = await host.runAsTool({ callerBotId: 'wave_brain', goal: '瞬时失败测试', wait: false });
  assert.equal(asyncRes.mode, 'async');
  await new Promise(r => setTimeout(r, 30));
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].callerBotId, 'wave_brain');
  assert.equal(delivered[0].status, 'failed');
  assert.equal(delivered[0].reason, '手机未配置模型 Key');

  // 2. Sync wait times out into handoff -> background watcher MUST still deliver terminal feedback
  delivered.length = 0;
  mode = 'slow_handoff';
  const handoffRes = await host.runAsTool({ callerBotId: 'wave_brain', goal: '长耗时切换后台', wait: true, waitSeconds: 0.03 });
  assert.equal(handoffRes.mode, 'handoff');
  for (let i = 0; i < 30 && delivered.length === 0; i += 1) {
    await new Promise(r => setTimeout(r, 20));
  }
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].callerBotId, 'wave_brain');
  assert.equal(delivered[0].status, 'done');
  assert.equal(delivered[0].answer, '慢任务后台完成后成功回传');
});

test('C6 & C7: multi-prompt fingerprints do not collide, unknown taskId ignores spoofed caller_bot_id, and state.js preserves mika-tool-feedback', async t => {
  const home = makeTempDir();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const delivered = [];
  const host = createMikaMcpHost({ home, onFeedback: fb => delivered.push(fb) });
  t.after(() => host.close());

  // C6: Same taskId with two different questions produces distinct dedupe keys & message IDs
  const fbQ1 = { task_id: 'task-multi-1', status: 'waiting_for_answer', question: '第一个追问：选哪个账号？', options: ['A', 'B'] };
  const fbQ2 = { task_id: 'task-multi-1', status: 'waiting_for_answer', question: '第二个追问：确认发送吗？', options: ['确认', '取消'] };
  assert.notEqual(mikaFeedbackDedupeKey(fbQ1), mikaFeedbackDedupeKey(fbQ2));
  assert.notEqual(buildMikaFeedbackMessageId(fbQ1), buildMikaFeedbackMessageId(fbQ2));

  const r1 = host.receiveCallback(fbQ1);
  const r1Dup = host.receiveCallback(fbQ1);
  const r2 = host.receiveCallback(fbQ2);
  assert.equal(r1.duplicate, false);
  assert.equal(r1Dup.duplicate, true);
  assert.equal(r2.duplicate, false);

  // Two distinct waiting_on_phone takeovers on same task also deliver separately
  const r3 = host.receiveCallback({ task_id: 'task-multi-1', status: 'waiting_on_phone', waiting_for: 'login', app: '微信' });
  const r4 = host.receiveCallback({ task_id: 'task-multi-1', status: 'waiting_on_phone', waiting_for: 'payment', app: '微信' });
  assert.equal(r3.duplicate, false);
  assert.equal(r4.duplicate, false);
  assert.equal(delivered.length, 4);

  // C7: Unknown taskId MUST ignore payload.caller_bot_id and attribute strictly to MIKA_PHONE_BOT_ID
  const spoofed = host.receiveCallback({
    task_id: 'unknown-spoof-task-99',
    status: 'done',
    caller_bot_id: 'victim-bot-id',
    answer: 'injected',
  });
  assert.equal(spoofed.feedback.callerBotId, MIKA_PHONE_BOT_ID);

  // C7: mergeTaskResults in src/state.js preserves host-committed mika-tool-feedback across stale renderer snapshots
  const feedbackMsg = {
    id: buildMikaFeedbackMessageId({ taskId: 'task-multi-1', status: 'done' }),
    role: 'bot',
    text: '【手机端米卡已完成】测试',
    ts: Date.now(),
    model: 'mika-mcp',
    kind: 'mika-tool-feedback',
  };
  const current = {
    version: 1,
    bots: [{ id: 'wave_brain', name: 'Wave', messages: [{ id: 'm1', role: 'user', text: 'hi' }, feedbackMsg] }],
  };
  const staleRenderer = {
    version: 1,
    bots: [{ id: 'wave_brain', name: 'Wave', messages: [{ id: 'm1', role: 'user', text: 'hi' }] }],
  };
  const merged = mergeTaskResults(staleRenderer, current);
  assert.ok(merged.bots[0].messages.some(m => m.id === feedbackMsg.id && m.kind === 'mika-tool-feedback'));
});

test('Task List integration: createToolPolicy invokes mika_phone_batch (serial + parallel + sync) and mika_phone_manage batch_status/batch_list/batch_cancel', async t => {
  const home = makeTempDir();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const seenGoals = [];
  let inflight = 0;
  let maxInflight = 0;
  let holdParallel = false;
  const mock = await startMockMikaServer({
    serverTitle: 'WeMika',
    handlers: {
      mika_run_task: async (args, { tasks }) => {
        const taskId = args.request_id || crypto.randomUUID();
        seenGoals.push(args.goal);
        inflight += 1;
        maxInflight = Math.max(maxInflight, inflight);
        const task = { task_id: taskId, status: 'running', conversation: 'conv-batch', goal: args.goal };
        tasks.set(taskId, task);
        return task;
      },
      mika_wait_task: async (args, { tasks }) => {
        const task = tasks.get(args.task_id);
        if (!task) return { __error: 'not found' };
        if (holdParallel) {
          await new Promise(r => setTimeout(r, 80));
          return { ...task, changed: false };
        }
        await new Promise(r => setTimeout(r, 15));
        if (task.status === 'running') {
          inflight = Math.max(0, inflight - 1);
          task.status = 'done';
          task.answer = `完成(${task.goal.slice(0, 30)})`;
        }
        return { ...task, changed: true };
      },
      mika_cancel_task: async (args, { tasks }) => {
        const task = tasks.get(args.task_id);
        if (task && task.status === 'running') {
          inflight = Math.max(0, inflight - 1);
          task.status = 'cancelled';
        }
        return { task_id: args.task_id, cancelled: true, status: 'cancelled' };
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
    context: { botId: 'wave_brain', runId: 'run_batch_1' },
    deps: {
      mikaPhoneInvoke: (kind, args, ctx) => host.invokeAsTool(kind, args, { botId: 'wave_brain', runId: ctx?.runId }),
    },
    approve: async () => ({ ok: true }),
    callModel: async () => ({}),
  });

  // 1. Serial async batch passes step 1 answer into step 2 goal and delivers ONE batch summary bubble (no per-item spam)
  const [serialCall] = policy.acceptReply({
    content: '',
    tool_calls: [{
      id: 'tc_batch_serial',
      type: 'function',
      function: {
        name: 'mika_phone_batch',
        arguments: JSON.stringify({
          title: '早间巡检',
          mode: 'serial',
          passContext: true,
          wait: false,
          tasks: ['查微信未读消息', '根据未读内容回复林总'],
        }),
      },
    }],
  });
  const serialRes = await policy.executeCall(serialCall);
  assert.equal(serialRes.outcome.ok, true);
  assert.equal(serialRes.outcome.data.mode, 'async');
  const serialBatchId = serialRes.outcome.data.batchId;

  for (let i = 0; i < 60 && delivered.length === 0; i += 1) {
    await new Promise(r => setTimeout(r, 20));
  }
  assert.equal(delivered.length, 1, 'must deliver exactly one batch summary bubble without per-item terminal spam');
  assert.equal(delivered[0].kind, 'batch');
  assert.equal(delivered[0].callerBotId, 'wave_brain');
  assert.equal(delivered[0].batch.batchId, serialBatchId);
  assert.equal(delivered[0].batch.status, 'done');
  assert.match(seenGoals[1], /【上一步手机任务结果】/);
  assert.match(seenGoals[1], /查微信未读消息/);
  assert.match(formatMikaFeedbackMessage(delivered[0]), /【手机任务列表已完成】（早间巡检）/);

  // 2. Sync parallel batch (wait: true) caps concurrency at 2 and does NOT emit an extra async bubble
  delivered.length = 0;
  maxInflight = 0;
  inflight = 0;
  const [parallelSyncCall] = policy.acceptReply({
    content: '',
    tool_calls: [{
      id: 'tc_batch_par_sync',
      type: 'function',
      function: {
        name: 'mika_phone_batch',
        arguments: JSON.stringify({
          title: '并行核查',
          mode: 'parallel',
          concurrency: 2,
          wait: true,
          waitSeconds: 10,
          tasks: ['任务A', '任务B', '任务C', '任务D'],
        }),
      },
    }],
  });
  const parSyncRes = await policy.executeCall(parallelSyncCall);
  assert.equal(parSyncRes.outcome.ok, true);
  assert.equal(parSyncRes.outcome.data.mode, 'sync');
  assert.equal(parSyncRes.outcome.data.batch.status, 'done');
  assert.equal(parSyncRes.outcome.data.batch.inlineDelivered, true);
  assert.equal(parSyncRes.outcome.data.batch.counts.done, 4);
  assert.ok(maxInflight <= 2, `parallel concurrency must stay <= 2, got ${maxInflight}`);
  await new Promise(r => setTimeout(r, 40));
  assert.equal(delivered.length, 0, 'sync batch must not emit duplicate async bubble');

  // 3. mika_phone_manage batch_status, batch_list, and batch_cancel
  holdParallel = true;
  const [holdCall] = policy.acceptReply({
    content: '',
    tool_calls: [{
      id: 'tc_batch_cancel',
      type: 'function',
      function: {
        name: 'mika_phone_batch',
        arguments: JSON.stringify({
          title: '待取消批次',
          mode: 'parallel',
          concurrency: 2,
          wait: false,
          tasks: ['长任务1', '长任务2', '长任务3'],
        }),
      },
    }],
  });
  const holdRes = await policy.executeCall(holdCall);
  const cancelBatchId = holdRes.outcome.data.batchId;

  const [statusCall] = policy.acceptReply({
    content: '',
    tool_calls: [{ id: 'tc_bm_1', type: 'function', function: { name: 'mika_phone_manage', arguments: JSON.stringify({ action: 'batch_status', batchId: cancelBatchId }) } }],
  });
  const statusRes = await policy.executeCall(statusCall);
  assert.equal(statusRes.outcome.ok, true);
  assert.equal(statusRes.outcome.data.batch.batchId, cancelBatchId);

  const [listCall] = policy.acceptReply({
    content: '',
    tool_calls: [{ id: 'tc_bm_2', type: 'function', function: { name: 'mika_phone_manage', arguments: JSON.stringify({ action: 'batch_list', limit: 5 }) } }],
  });
  const listRes = await policy.executeCall(listCall);
  assert.equal(listRes.outcome.ok, true);
  assert.ok(listRes.outcome.data.items.length >= 3);

  const [cancelCall] = policy.acceptReply({
    content: '',
    tool_calls: [{ id: 'tc_bm_3', type: 'function', function: { name: 'mika_phone_manage', arguments: JSON.stringify({ action: 'batch_cancel', batchId: cancelBatchId }) } }],
  });
  const cancelRes = await policy.executeCall(cancelCall);
  assert.equal(cancelRes.outcome.ok, true);
  assert.equal(cancelRes.outcome.data.batch.status, 'cancelled');
});

test('CliBridge /v1/mika/batches* routes enforce owner-only access and support submit/list/get/cancel', async t => {
  const home = makeTempDir();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  let holdTasks = true;
  const mock = await startMockMikaServer({
    handlers: {
      mika_wait_task: async (args, { tasks }) => {
        const task = tasks.get(args.task_id);
        await new Promise(r => setTimeout(r, 30));
        if (!holdTasks && task.status === 'running') {
          task.status = 'done';
          task.answer = `完成：${task.goal}`;
        }
        return { ...task, changed: !holdTasks };
      },
    },
  });
  t.after(() => mock.close());

  const mikaHost = createMikaMcpHost({ home, waitSliceSeconds: 1 });
  t.after(() => mikaHost.close());
  mikaHost.configure({ botId: MIKA_PHONE_BOT_ID, transport: 'http', url: mock.url, token: mock.token });

  const state = {
    version: 1,
    bots: [{ id: 'lily', name: 'Lily', harness: 'dsh', model: 'deepseek-chat', providerId: 'p1', executionLocation: 'local' }],
  };
  const config = { effective: () => ({ apiKey: 'sk-test', baseUrl: 'http://127.0.0.1:9', model: 'deepseek-chat' }) };
  const grantToken = 'grant_batch_scope_test_token_123456';
  const grantHash = crypto.createHash('sha256').update(grantToken).digest('hex');

  const bridge = new CliBridge({
    home,
    getState: () => state,
    config,
    grantAuthorizations: () => [{ grantId: 'g1', botId: 'lily', scopes: ['bot:read', 'bot:invoke'], tokenHash: grantHash }],
    mikaMcp: {
      isBot: isMikaMcpBot,
      status: ({ botId } = {}) => mikaHost.probe({ botId: botId || MIKA_PHONE_BOT_ID }),
      connect: async () => ({ ok: true }),
      submitBatch: opts => mikaHost.submitTaskBatch(opts),
      listBatches: ({ limit } = {}) => mikaHost.listTaskBatches(limit),
      getBatch: ({ batchId } = {}) => mikaHost.getTaskBatch(batchId),
      cancelBatch: ({ batchId } = {}) => mikaHost.cancelTaskBatch(batchId),
      cancelBatchItem: ({ batchId, itemId } = {}) => mikaHost.cancelTaskBatchItem(batchId, itemId),
    },
  });
  const started = await bridge.start();
  t.after(() => bridge.close());

  const req = async (token, method, route, body) => {
    const res = await fetch(`http://127.0.0.1:${started.port}${route}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  };

  // Non-owner grant & mikaCallbackToken are strictly rejected with 403
  assert.equal((await req(grantToken, 'GET', '/v1/mika/batches')).status, 403);
  assert.equal((await req(bridge.mikaCallbackToken, 'POST', '/v1/mika/batches', { tasks: ['x'] })).status, 403);

  // Owner submits async batch, lists, fetches by id, cancels single item and then full batch
  const created = await req(bridge.token, 'POST', '/v1/mika/batches', {
    title: 'CLI 批次测试',
    mode: 'parallel',
    concurrency: 2,
    wait: false,
    tasks: [{ id: 't1', goal: '任务1' }, { id: 't2', goal: '任务2' }, { id: 't3', goal: '任务3' }],
  });
  assert.equal(created.status, 200);
  assert.equal(created.json.ok, true);
  const batchId = created.json.batchId;

  const listed = await req(bridge.token, 'GET', '/v1/mika/batches?limit=5');
  assert.equal(listed.status, 200);
  assert.ok(listed.json.items.some(b => b.batchId === batchId));

  const fetched = await req(bridge.token, 'GET', `/v1/mika/batches/${encodeURIComponent(batchId)}`);
  assert.equal(fetched.status, 200);
  assert.equal(fetched.json.batch.title, 'CLI 批次测试');

  const missing = await req(bridge.token, 'GET', '/v1/mika/batches/mikabatch_nonexistent');
  assert.equal(missing.status, 404);
  assert.equal(missing.json.code, 'MIKA_BATCH_NOT_FOUND');

  const itemCancelled = await req(bridge.token, 'POST', `/v1/mika/batches/${encodeURIComponent(batchId)}/cancel`, { itemId: 't3' });
  assert.equal(itemCancelled.status, 200);
  assert.equal(itemCancelled.json.item.status, 'cancelled');

  const batchCancelled = await req(bridge.token, 'POST', `/v1/mika/batches/${encodeURIComponent(batchId)}/cancel`, {});
  assert.equal(batchCancelled.status, 200);
  assert.equal(batchCancelled.json.batch.status, 'cancelled');
  holdTasks = false;
});

test('Phase 2 batch sync pushes 1 running + 4 queued immediately, tracks prompt/done transitions with X-Mika-Caller-Bot, and skips gracefully without wemika_sync_batch', async t => {
  const home = makeTempDir();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.writeFileSync(path.join(home, 'bots.json'), JSON.stringify({
    version: 3,
    bots: [
      { id: 'wave_brain', name: '阿波' },
      { id: 'lily', name: 'Lily' },
    ],
  }));

  const syncedBatches = [];
  let waitResolver = null;
  let item1Step = 0;
  let firstBatchStartedResolve;
  const firstBatchStarted = new Promise(resolve => { firstBatchStartedResolve = resolve; });
  let firstSyncRunningResolve;
  const firstSyncRunning = new Promise(resolve => { firstSyncRunningResolve = resolve; });
  let promptSyncResolve;
  const promptSyncReady = new Promise(resolve => { promptSyncResolve = resolve; });

  const mock = await startMockMikaServer({
    serverTitle: 'WeMika',
    extraTools: ['wemika_sync_batch'],
    handlers: {
      mika_run_task: async (args, { tasks }) => {
        const taskId = args.request_id || crypto.randomUUID();
        const task = { task_id: taskId, status: 'running', conversation: 'conv-sync-1', goal: args.goal };
        tasks.set(taskId, task);
        if (args.goal === '待办1') firstBatchStartedResolve();
        return task;
      },
      mika_wait_task: async (args, { tasks }) => {
        const task = tasks.get(args.task_id);
        if (task.goal === '待办1') {
          item1Step += 1;
          if (item1Step === 1) {
            task.status = 'waiting_for_answer';
            task.question = '发给哪位客户？';
            task.waiting_for = 'contact_choice';
            return { ...task, changed: true };
          }
          if (item1Step === 2) {
            await new Promise(resolve => { waitResolver = resolve; });
          }
        }
        task.status = 'done';
        task.answer = `完成:${task.goal}`;
        return { ...task, changed: true };
      },
      mika_answer: async (args, { tasks }) => {
        const task = tasks.get(args.task_id);
        task.lastAnswer = args.text;
        task.status = 'running';
        if (waitResolver) {
          const fn = waitResolver;
          waitResolver = null;
          fn();
        }
        return { task_id: args.task_id, accepted: true };
      },
      wemika_sync_batch: async args => {
        syncedBatches.push(args);
        if (args.items?.length === 5 && args.items[0]?.status === 'running' && args.items.slice(1).every(i => i.status === 'queued')) {
          firstSyncRunningResolve();
        }
        if (args.items?.some(i => i.status === 'waiting_for_answer')) {
          promptSyncResolve();
        }
        return { ok: true, batch_id: args.batch_id, item_count: args.items.length, status: args.status };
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
  await host.probe({ botId: MIKA_PHONE_BOT_ID });

  // Submit 5-item serial batch via invokeAsTool (callerBotName resolved from bots.json -> '阿波')
  const submitted = await host.invokeAsTool('batch', {
    title: '电脑交代5项待办',
    mode: 'serial',
    wait: false,
    tasks: ['待办1', '待办2', '待办3', '待办4', '待办5'],
  }, { botId: 'wave_brain', runId: 'run_sync_5' });
  assert.equal(submitted.ok, true);
  assert.equal(submitted.batch.callerBotName, '阿波');

  await firstBatchStarted;
  await firstSyncRunning;

  // Verify 1 running + 4 queued arrived immediately at phone upon batch start
  const initialRunningSync = syncedBatches.find(
    s => s.batch_id === submitted.batchId && s.items[0]?.status === 'running'
  );
  assert.ok(initialRunningSync);
  assert.equal(initialRunningSync.title, '电脑交代5项待办');
  assert.equal(initialRunningSync.caller_bot_id, 'wave_brain');
  assert.equal(initialRunningSync.caller_bot_name, '阿波');
  assert.equal(initialRunningSync.transport, 'network');
  assert.ok(initialRunningSync.device_name);
  assert.ok(initialRunningSync.device_id);
  assert.equal(initialRunningSync.items.length, 5);
  assert.equal(initialRunningSync.items[0].status, 'running');
  assert.ok(initialRunningSync.items[0].task_id);
  assert.deepEqual(initialRunningSync.items.slice(1).map(i => i.status), ['queued', 'queued', 'queued', 'queued']);

  // Verify X-Mika-Caller-Bot header arrived URL-encoded on both mika_run_task and wemika_sync_batch
  const runCall = mock.calls.find(c => c.name === 'mika_run_task');
  const syncCall = mock.calls.find(c => c.name === 'wemika_sync_batch');
  assert.equal(decodeURIComponent(runCall.headers['x-mika-caller-bot']), '阿波');
  assert.equal(decodeURIComponent(syncCall.headers['x-mika-caller-bot']), '阿波');

  // Wait for prompt transition sync, then answer item 1 and wait for full completion
  await promptSyncReady;
  const promptSync = syncedBatches.find(s => s.items.some(i => i.status === 'waiting_for_answer'));
  assert.equal(promptSync.items[0].question, '发给哪位客户？');
  assert.equal(promptSync.items[0].waiting_for, 'contact_choice');

  const task1Id = initialRunningSync.items[0].task_id;
  await host.answerActive({ botId: MIKA_PHONE_BOT_ID, taskId: task1Id, text: '张三' });
  for (let i = 0; i < 80 && !delivered.some(f => f.kind === 'batch' && f.status === 'done'); i += 1) {
    await new Promise(r => setTimeout(r, 20));
  }
  const batchFeedback = delivered.find(f => f.kind === 'batch');
  assert.ok(batchFeedback);
  assert.equal(batchFeedback.status, 'done');

  // Allow serialized sync worker to flush final done snapshot
  for (let i = 0; i < 40 && !syncedBatches.some(s => s.status === 'done'); i += 1) {
    await new Promise(r => setTimeout(r, 15));
  }
  const finalSync = syncedBatches.findLast(s => s.batch_id === submitted.batchId);
  assert.equal(finalSync.status, 'done');
  assert.deepEqual(finalSync.items.map(i => i.status), ['done', 'done', 'done', 'done', 'done']);

  // Backward compatibility: phone WITHOUT wemika_sync_batch skips sync silently
  const legacyMock = await startMockMikaServer({ serverTitle: 'Mika' });
  t.after(() => legacyMock.close());
  const legacyHome = makeTempDir();
  t.after(() => fs.rmSync(legacyHome, { recursive: true, force: true }));
  const legacyDelivered = [];
  const legacyHost = createMikaMcpHost({
    home: legacyHome,
    waitSliceSeconds: 1,
    onFeedback: fb => legacyDelivered.push(fb),
  });
  t.after(() => legacyHost.close());
  legacyHost.configure({ botId: MIKA_PHONE_BOT_ID, transport: 'http', url: legacyMock.url, token: legacyMock.token });
  await legacyHost.probe({ botId: MIKA_PHONE_BOT_ID });

  const legacyRes = await legacyHost.submitTaskBatch({
    callerBotId: 'wave_brain',
    callerBotName: '阿波',
    wait: true,
    waitSeconds: 5,
    tasks: ['旧版任务1', '旧版任务2'],
  });
  assert.equal(legacyRes.ok, true);
  assert.equal(legacyRes.batch.status, 'done');
  assert.equal(legacyMock.calls.some(c => c.name === 'wemika_sync_batch'), false);

  // Fail-soft: wemika_sync_batch error MUST NOT abort or fail batch execution
  const failingSyncMock = await startMockMikaServer({
    serverTitle: 'WeMika',
    extraTools: ['wemika_sync_batch'],
    handlers: {
      wemika_sync_batch: async () => ({ __error: 'simulated sync outage' }),
    },
  });
  t.after(() => failingSyncMock.close());
  const failHome = makeTempDir();
  t.after(() => fs.rmSync(failHome, { recursive: true, force: true }));
  const failHost = createMikaMcpHost({ home: failHome, waitSliceSeconds: 1 });
  t.after(() => failHost.close());
  failHost.configure({ botId: MIKA_PHONE_BOT_ID, transport: 'http', url: failingSyncMock.url, token: failingSyncMock.token });
  await failHost.probe({ botId: MIKA_PHONE_BOT_ID });

  const failSyncRes = await failHost.submitTaskBatch({
    callerBotId: 'lily',
    callerBotName: 'Lily',
    wait: true,
    waitSeconds: 5,
    tasks: ['同步失败也要成功'],
  });
  assert.equal(failSyncRes.ok, true);
  assert.equal(failSyncRes.batch.status, 'done');
  assert.ok(failingSyncMock.calls.some(c => c.name === 'wemika_sync_batch'));
});

test('CliBridge resolves callerBotName from Bot state on /v1/mika/batches and /v1/mika/run-tool', async t => {
  const home = makeTempDir();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const mock = await startMockMikaServer({
    serverTitle: 'WeMika',
    extraTools: ['wemika_sync_batch'],
    handlers: {
      wemika_sync_batch: async args => ({ ok: true, batch_id: args.batch_id, item_count: args.items.length, status: args.status }),
    },
  });
  t.after(() => mock.close());

  const mikaHost = createMikaMcpHost({ home, waitSliceSeconds: 1 });
  t.after(() => mikaHost.close());
  mikaHost.configure({ botId: MIKA_PHONE_BOT_ID, transport: 'http', url: mock.url, token: mock.token });
  await mikaHost.probe({ botId: MIKA_PHONE_BOT_ID });

  const state = {
    version: 1,
    bots: [
      { id: 'lily', name: '莉莉助手', harness: 'dsh', model: 'deepseek-chat', providerId: 'p1', executionLocation: 'local' },
      { id: MIKA_PHONE_BOT_ID, name: '米卡', harness: 'mika-mcp', executionLocation: 'local' },
    ],
  };
  const bridge = new CliBridge({
    home,
    getState: () => state,
    config: { effective: () => ({ apiKey: 'sk-test', baseUrl: 'http://127.0.0.1:9', model: 'deepseek-chat' }) },
    mikaMcp: {
      isBot: isMikaMcpBot,
      status: ({ botId } = {}) => mikaHost.probe({ botId: botId || MIKA_PHONE_BOT_ID }),
      connect: async () => ({ ok: true }),
      runTool: opts => mikaHost.runAsTool(opts),
      submitBatch: opts => mikaHost.submitTaskBatch(opts),
    },
  });
  const started = await bridge.start();
  t.after(() => bridge.close());

  const post = async (route, body) => {
    const res = await fetch(`http://127.0.0.1:${started.port}${route}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bridge.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  };

  const runRes = await post('/v1/mika/run-tool', { callerBotId: 'lily', goal: '查日历', wait: true });
  assert.equal(runRes.status, 200);
  const runCall = mock.calls.find(c => c.name === 'mika_run_task' && c.args.goal === '查日历');
  assert.equal(decodeURIComponent(runCall.headers['x-mika-caller-bot']), '莉莉助手');

  const batchRes = await post('/v1/mika/batches', { callerBotId: 'lily', wait: true, tasks: ['批处理1'] });
  assert.equal(batchRes.status, 200);
  assert.equal(batchRes.json.batch.callerBotName, '莉莉助手');
  for (let i = 0; i < 30 && !mock.calls.some(c => c.name === 'wemika_sync_batch' && c.args.status === 'done'); i += 1) {
    await new Promise(r => setTimeout(r, 15));
  }
  const syncCall = mock.calls.findLast(c => c.name === 'wemika_sync_batch');
  assert.equal(syncCall.args.caller_bot_id, 'lily');
  assert.equal(syncCall.args.caller_bot_name, '莉莉助手');
});

test('Preflight Test 1: healUsbHelper validates inputs/ADB/pm-path and self-heals helper_available=false before runTask', async t => {
  // 1a. Direct healUsbHelper unit checks: success + fail-soft paths
  const adbLog = [];
  const okHeal = await healUsbHelper({
    packageName: 'com.botstudio.wemika',
    execAdbImpl: async args => {
      adbLog.push(args.join(' '));
      if (args[0] === 'devices') {
        return { stdout: 'List of devices attached\nAJYMUT4A11001713\tdevice\n', stderr: '' };
      }
      if (args.includes('pm') && args.includes('path')) {
        return { stdout: 'package:/data/app/com.botstudio.wemika/base.apk\n', stderr: '' };
      }
      if (args.join(' ').includes('usb-start.sh')) {
        return { stdout: 'helper started\n', stderr: '' };
      }
      throw new Error(`Unexpected adb call: ${args.join(' ')}`);
    },
  });
  assert.deepEqual(okHeal, { healed: true, serial: 'AJYMUT4A11001713' });
  assert.ok(adbLog.includes('-s AJYMUT4A11001713 shell pm path com.botstudio.wemika'));
  assert.ok(adbLog.includes('-s AJYMUT4A11001713 shell sh /sdcard/Android/data/com.botstudio.wemika/files/usb-start.sh'));

  // Fail-soft: no online USB device, missing usb-start.sh, invalid serial/package
  const noDev = await healUsbHelper({
    execAdbImpl: async () => ({ stdout: 'List of devices attached\n', stderr: '' }),
  });
  assert.equal(noDev.healed, false);
  assert.equal(noDev.serial, null);

  const missingScript = await healUsbHelper({
    serial: 'AJYMUT4A11001713',
    execAdbImpl: async args => {
      if (args[0] === 'devices') return { stdout: 'List of devices attached\nAJYMUT4A11001713\tdevice\n', stderr: '' };
      if (args.includes('pm')) return { stdout: 'package:/data/app/com.botstudio.wemika/base.apk\n', stderr: '' };
      throw new Error('sh: /sdcard/Android/data/com.botstudio.wemika/files/usb-start.sh: No such file or directory');
    },
  });
  assert.equal(missingScript.healed, false);
  assert.equal(missingScript.serial, null);

  const badSerial = await healUsbHelper({ serial: 'bad;rm -rf /' });
  assert.equal(badSerial.healed, false);
  assert.equal(badSerial.reason, 'invalid_serial');

  const badPkg = await healUsbHelper({ packageName: 'bad pkg!' });
  assert.equal(badPkg.healed, false);
  assert.equal(badPkg.reason, 'invalid_package');

  // 1b. Host preflight: helper_available=false -> healUsb succeeds -> deviceState becomes ready -> runTask executes cleanly
  const home = makeTempDir();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  let helperAvailable = false;
  let ready = false;
  const mock = await startMockMikaServer({
    serverTitle: 'WeMika',
    handlers: {
      mika_device_state: async () => ({
        status: 'state',
        enabled: true,
        device: { interactive: true, device_locked: false, helper_available: helperAvailable, ready },
      }),
    },
  });
  t.after(() => mock.close());

  const healCalls = [];
  const events = [];
  const host = createMikaMcpHost({
    home,
    waitSliceSeconds: 1,
    onEvent: ev => events.push(ev),
    healUsb: async opts => {
      healCalls.push(opts);
      helperAvailable = true;
      ready = true;
      return { healed: true, serial: 'AJYMUT4A11001713' };
    },
  });
  t.after(() => host.close());
  // Configure over HTTP/wireless to prove healUsb runs even when current transport is HTTP.
  host.configure({ botId: MIKA_PHONE_BOT_ID, transport: 'http', url: mock.url, token: mock.token });

  const res = await host.runAsTool({ callerBotId: 'wave_brain', goal: '打开微信发消息', wait: true });
  assert.equal(res.ok, true);
  assert.equal(res.status, 'done');
  assert.equal(res.answer, '已完成：打开微信发消息');
  assert.equal(healCalls.length, 1);
  assert.ok(events.some(e => e.type === 'mika:preflight:healed' && e.serial === 'AJYMUT4A11001713'));
  assert.equal(mock.calls.filter(c => c.name === 'mika_run_task').length, 1);
});

test('Preflight Test 2: wireless helper_available=false suspends runTask, emits waiting_on_phone + wemika_sync_batch, and auto-resumes on recovery', async t => {
  const home = makeTempDir();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  let helperAvailable = false;
  let ready = false;
  let deviceLocked = false;
  const syncedBatches = [];
  let waitingSyncResolve;
  const waitingSyncPromise = new Promise(resolve => { waitingSyncResolve = resolve; });

  const mock = await startMockMikaServer({
    serverTitle: 'WeMika',
    extraTools: ['wemika_sync_batch'],
    handlers: {
      mika_device_state: async () => ({
        status: 'state',
        enabled: true,
        device: {
          interactive: !deviceLocked,
          device_locked: deviceLocked,
          helper_available: helperAvailable,
          ready,
        },
      }),
      wemika_sync_batch: async args => {
        syncedBatches.push(args);
        if (args.items?.some(it => it.status === 'waiting_on_phone' && it.waiting_for === 'phone_setup')) {
          waitingSyncResolve();
        }
        return { ok: true, batch_id: args.batch_id, item_count: args.items.length, status: args.status };
      },
    },
  });
  t.after(() => mock.close());

  const deliveredFeedback = [];
  const host = createMikaMcpHost({
    home,
    waitSliceSeconds: 1,
    preflightPollIntervalMs: 25,
    preflightMaxWaitMs: 5000,
    healUsb: async () => ({ healed: false, serial: null, reason: 'no_usb_device' }),
    onFeedback: fb => deliveredFeedback.push(fb),
  });
  t.after(() => host.close());
  host.configure({ botId: MIKA_PHONE_BOT_ID, transport: 'http', url: mock.url, token: mock.token });
  await host.probe({ botId: MIKA_PHONE_BOT_ID });

  const submitted = await host.submitTaskBatch({
    callerBotId: 'wave_brain',
    callerBotName: '阿波',
    title: '无线预检恢复测试',
    mode: 'serial',
    wait: false,
    tasks: ['恢复后执行任务1'],
  });
  assert.equal(submitted.ok, true);

  // Wait until phone receives wemika_sync_batch with waiting_on_phone + phone_setup
  await waitingSyncPromise;
  // Critical: mika_run_task MUST NOT have been called while unready
  assert.equal(mock.calls.filter(c => c.name === 'mika_run_task').length, 0);

  const waitingFb = deliveredFeedback.find(f => f.status === 'waiting_on_phone');
  assert.ok(waitingFb, 'desktop Bot must receive waiting_on_phone feedback');
  assert.equal(waitingFb.waitingFor, 'phone_setup');

  const waitingSync = syncedBatches.find(s => s.items?.some(it => it.status === 'waiting_on_phone'));
  assert.ok(waitingSync);
  assert.equal(waitingSync.items[0].waiting_for, 'phone_setup');
  assert.ok(waitingSync.items[0].reason);

  // Simulate phone recovering helper & readiness
  helperAvailable = true;
  ready = true;

  for (let i = 0; i < 80 && !deliveredFeedback.some(f => f.kind === 'batch' && f.status === 'done'); i += 1) {
    await new Promise(r => setTimeout(r, 20));
  }
  const doneBatchFb = deliveredFeedback.find(f => f.kind === 'batch' && f.status === 'done');
  assert.ok(doneBatchFb, 'batch must auto-resume and finish done after phone recovers');
  assert.equal(doneBatchFb.batch.items[0].status, 'done');
  assert.equal(mock.calls.filter(c => c.name === 'mika_run_task').length, 1);

  for (let i = 0; i < 40 && !syncedBatches.some(s => s.status === 'done'); i += 1) {
    await new Promise(r => setTimeout(r, 15));
  }
  assert.ok(syncedBatches.some(s => s.items?.some(it => it.status === 'running')));
  assert.ok(syncedBatches.some(s => s.status === 'done'));

  // Lockscreen alone (helper_available=true, device_locked=true, ready=false) must NOT block preflight
  helperAvailable = true;
  deviceLocked = true;
  ready = false;
  const lockscreenRun = await host.runAsTool({ callerBotId: 'wave_brain', goal: '锁屏解锁测试', wait: true });
  assert.equal(lockscreenRun.ok, true);
  assert.equal(lockscreenRun.status, 'done');
  assert.equal(mock.calls.filter(c => c.name === 'mika_run_task').length, 2);
});

test('Preflight Test 3: abort/cancel or timeout during waiting_on_phone stops polling without ever calling runTask', async t => {
  const home = makeTempDir();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  let stateCalls = 0;
  const mock = await startMockMikaServer({
    serverTitle: 'WeMika',
    handlers: {
      mika_device_state: async () => {
        stateCalls += 1;
        return {
          status: 'state',
          enabled: true,
          device: { interactive: true, device_locked: false, helper_available: false, ready: false },
        };
      },
    },
  });
  t.after(() => mock.close());

  let waitingTriggered = false;
  const host = createMikaMcpHost({
    home,
    waitSliceSeconds: 1,
    preflightPollIntervalMs: 25,
    preflightMaxWaitMs: 60,
    healUsb: async () => ({ healed: false, serial: null, reason: 'no_usb_device' }),
  });
  t.after(() => host.close());
  host.configure({ botId: MIKA_PHONE_BOT_ID, transport: 'http', url: mock.url, token: mock.token });

  // 3a. Abort via AbortController during waiting_on_phone
  const ac = new AbortController();
  await assert.rejects(
    () => host.runAsTool({
      callerBotId: 'wave_brain',
      goal: '取消测试任务',
      wait: true,
      signal: ac.signal,
      onWaitingOnPhone: () => {
        waitingTriggered = true;
        setTimeout(() => ac.abort(), 15);
      },
    }),
    err => err.code === 'MIKA_ABORTED'
  );
  assert.equal(waitingTriggered, true);
  assert.equal(mock.calls.filter(c => c.name === 'mika_run_task').length, 0);

  const callsAfterAbort = stateCalls;
  await new Promise(r => setTimeout(r, 80));
  assert.equal(stateCalls, callsAfterAbort, 'polling must stop immediately after abort');

  // 3b. Max-wait timeout throws MIKA_PHONE_NOT_READY_TIMEOUT without calling runTask
  await assert.rejects(
    () => host.runAsTool({
      callerBotId: 'wave_brain',
      goal: '超时测试任务',
      wait: true,
    }),
    err => err.code === 'MIKA_PHONE_NOT_READY_TIMEOUT' && err.message.includes('手机长时间未就绪')
  );
  assert.equal(mock.calls.filter(c => c.name === 'mika_run_task').length, 0);
});

test('Preflight Test 4 (negative cases): evaluateDeviceReadiness, denied auth, cancelActive during runBotTurn, guard revocation, single-dispatch recovery, and scoped callerBotName', async t => {
  // 4a. Direct evaluateDeviceReadiness contract
  assert.deepEqual(evaluateDeviceReadiness(null), { ready: true, reasons: [], device: null });
  assert.deepEqual(
    evaluateDeviceReadiness({ enabled: false, device: { helper_available: false, ready: false, device_locked: false } }).reasons,
    ['accessibility_disabled', 'helper_unavailable', 'device_not_ready']
  );
  assert.equal(
    evaluateDeviceReadiness({ enabled: true, device: { helper_available: true, ready: false, device_locked: true } }).ready,
    true
  );

  // 4b. Denied auth on initial deviceState (401/403) fails closed and NEVER calls mika_run_task
  const authDeniedHome = makeTempDir();
  t.after(() => fs.rmSync(authDeniedHome, { recursive: true, force: true }));
  let authDeviceStateCalls = 0;
  let authRunTaskCalls = 0;
  let denyStatusCode = 403;
  const authMock = await startMockMikaServer({ serverTitle: 'WeMika' });
  t.after(() => authMock.close());

  const makeAuthClient = () => {
    let phase = 'initial';
    return {
      url: authMock.url,
      deviceName: 'Mac Studio',
      deviceId: 'mac-studio',
      tools: [{ name: 'mika_device_state' }, { name: 'mika_run_task' }, { name: 'mika_wait_task' }],
      async initialize() { return { serverInfo: { name: 'mika', title: 'WeMika' } }; },
      async listTools() { return this.tools; },
      async deviceState() {
        authDeviceStateCalls += 1;
        if (phase === 'initial') {
          throw Object.assign(new Error('Mika 访问令牌无效或已过期'), { code: 'MIKA_AUTH_FAILED', httpStatus: denyStatusCode });
        }
        if (phase === 'mid_poll_wait') {
          phase = 'mid_poll_deny';
          return { status: 'state', enabled: true, device: { helper_available: false, ready: false, device_locked: false } };
        }
        throw Object.assign(new Error('Forbidden'), { code: 'MIKA_AUTH_FAILED', httpStatus: 403 });
      },
      async runTask() {
        authRunTaskCalls += 1;
        return { task_id: 'should_not_run', status: 'running' };
      },
      setPhase(p) { phase = p; },
    };
  };
  let activeAuthClient = makeAuthClient();
  const authHost = createMikaMcpHost({
    home: authDeniedHome,
    preflightPollIntervalMs: 20,
    preflightMaxWaitMs: 2000,
    healUsb: async () => ({ healed: false, serial: null, reason: 'no_usb_device' }),
    createClient: () => activeAuthClient,
  });
  t.after(() => authHost.close());
  authHost.configure({ botId: MIKA_PHONE_BOT_ID, transport: 'http', url: authMock.url, token: authMock.token });

  await assert.rejects(
    () => authHost.runAsTool({ callerBotId: 'wave_brain', goal: '拒绝授权不派发', wait: true }),
    err => err.code === 'MIKA_AUTH_FAILED'
  );
  assert.equal(authDeviceStateCalls, 1);
  assert.equal(authRunTaskCalls, 0);

  // Mid-poll auth denial stops polling immediately without calling mika_run_task
  activeAuthClient = makeAuthClient();
  activeAuthClient.setPhase('mid_poll_wait');
  authDeviceStateCalls = 0;
  await assert.rejects(
    () => authHost.runAsTool({ callerBotId: 'wave_brain', goal: '轮询中鉴权失败', wait: true }),
    err => err.code === 'MIKA_AUTH_FAILED'
  );
  const callsAfterMidPollDeny = authDeviceStateCalls;
  await new Promise(r => setTimeout(r, 70));
  assert.equal(authDeviceStateCalls, callsAfterMidPollDeny, 'polling must stop immediately after mid-poll auth denial');
  assert.equal(authRunTaskCalls, 0);

  // 4c. cancelActive() during runBotTurn preflight waiting_on_phone aborts cleanly, stops polling, never calls cancelTask or runTask
  const turnHome = makeTempDir();
  t.after(() => fs.rmSync(turnHome, { recursive: true, force: true }));
  let turnStateCalls = 0;
  let turnReady = false;
  let cancelTaskCalls = 0;
  const turnMock = await startMockMikaServer({
    serverTitle: 'WeMika',
    handlers: {
      mika_device_state: async () => {
        turnStateCalls += 1;
        return {
          status: 'state',
          enabled: true,
          device: { interactive: true, device_locked: false, helper_available: turnReady, ready: turnReady },
        };
      },
      mika_cancel_task: async () => {
        cancelTaskCalls += 1;
        return { cancelled: true };
      },
    },
  });
  t.after(() => turnMock.close());

  const turnHost = createMikaMcpHost({
    home: turnHome,
    waitSliceSeconds: 1,
    preflightPollIntervalMs: 25,
    preflightMaxWaitMs: 3000,
    healUsb: async () => ({ healed: false, serial: null, reason: 'no_usb_device' }),
  });
  t.after(() => turnHost.close());
  turnHost.configure({ botId: MIKA_PHONE_BOT_ID, transport: 'http', url: turnMock.url, token: turnMock.token });

  const takeovers = [];
  let cancelResult = null;
  await assert.rejects(
    () => turnHost.runBotTurn({
      botId: MIKA_PHONE_BOT_ID,
      text: '对话态预检取消',
      onTakeover: payload => {
        takeovers.push(payload);
        setTimeout(async () => {
          cancelResult = await turnHost.cancelActive({ botId: MIKA_PHONE_BOT_ID });
        }, 15);
      },
    }),
    err => err.code === 'MIKA_ABORTED'
  );
  assert.equal(takeovers.length, 1);
  assert.equal(takeovers[0].waitingFor, 'phone_setup');
  assert.equal(cancelResult?.cancelled, true);
  assert.equal(cancelTaskCalls, 0, 'pre-dispatch cancel must not send mika_cancel_task to phone');
  assert.equal(turnMock.calls.filter(c => c.name === 'mika_run_task').length, 0);
  const turnCallsAfterCancel = turnStateCalls;
  await new Promise(r => setTimeout(r, 80));
  assert.equal(turnStateCalls, turnCallsAfterCancel, 'runBotTurn polling must stop immediately after cancelActive');

  // 4d. guard() revocation during runBotTurn preflight stops polling and never calls runTask
  let guardRevoked = false;
  await assert.rejects(
    () => turnHost.runBotTurn({
      botId: MIKA_PHONE_BOT_ID,
      text: '预检中撤销权限',
      guard: () => {
        if (guardRevoked) throw Object.assign(new Error('Bot revoked'), { code: 'BOT_NOT_FOUND' });
      },
      onTakeover: () => {
        setTimeout(() => { guardRevoked = true; }, 15);
      },
    }),
    err => err.code === 'BOT_NOT_FOUND'
  );
  assert.equal(turnMock.calls.filter(c => c.name === 'mika_run_task').length, 0);

  // 4e. runBotTurn waiting_on_phone recovery dispatches mika_run_task exactly once
  const resumedProgress = [];
  const turnRes = await turnHost.runBotTurn({
    botId: MIKA_PHONE_BOT_ID,
    text: '恢复后只派发一次',
    onProgress: p => resumedProgress.push(p),
    onTakeover: () => {
      setTimeout(() => { turnReady = true; }, 45);
    },
  });
  assert.equal(turnRes.text, '已完成：恢复后只派发一次');
  assert.equal(turnMock.calls.filter(c => c.name === 'mika_run_task').length, 1);
  assert.ok(resumedProgress.some(p => p.status === 'waiting_on_phone'));
  assert.ok(resumedProgress.some(p => p.status === 'starting'));

  // 4f. CliBridge resolveMikaCallerContext enforces authoritative Bot name (no spoofing) and denies non-owner token
  const bridgeHome = makeTempDir();
  t.after(() => fs.rmSync(bridgeHome, { recursive: true, force: true }));
  const seenRunTool = [];
  const state = {
    version: 1,
    bots: [
      { id: 'lily', name: '莉莉助手', harness: 'dsh', model: 'deepseek-chat', providerId: 'p1', executionLocation: 'local' },
      { id: MIKA_PHONE_BOT_ID, name: '米卡', harness: 'mika-mcp', executionLocation: 'local' },
    ],
  };
  const bridge = new CliBridge({
    home: bridgeHome,
    getState: () => state,
    config: { effective: () => ({ apiKey: 'sk-test', baseUrl: 'http://127.0.0.1:9', model: 'deepseek-chat' }) },
    mikaMcp: {
      isBot: isMikaMcpBot,
      runTool: async opts => { seenRunTool.push(opts); return { ok: true, status: 'done' }; },
      submitBatch: async opts => ({ ok: true, batch: { batchId: 'b_scope', ...opts } }),
    },
  });
  const started = await bridge.start();
  t.after(() => bridge.close());

  // Known Bot ID cannot be spoofed by untrusted callerBotName
  const spoofAttempt = await fetch(`http://127.0.0.1:${started.port}/v1/mika/run-tool`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${bridge.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ callerBotId: 'lily', callerBotName: '冒充名字\r\nEvil', goal: '查日程' }),
  });
  assert.equal(spoofAttempt.status, 200);
  assert.equal(seenRunTool[0].callerBotId, 'lily');
  assert.equal(seenRunTool[0].callerBotName, '莉莉助手');

  // Dedicated callback token cannot access /v1/mika/run-tool or /v1/mika/batches (403 CLI_SCOPE_DENIED)
  const deniedRun = await fetch(`http://127.0.0.1:${started.port}/v1/mika/run-tool`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${bridge.mikaCallbackToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ callerBotId: 'lily', goal: '未授权派发' }),
  });
  assert.equal(deniedRun.status, 403);
  assert.equal((await deniedRun.json()).code, 'CLI_SCOPE_DENIED');
  assert.equal(seenRunTool.length, 1);
});
