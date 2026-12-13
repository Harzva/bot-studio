'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { EventEmitter } = require('events');
const { NodeRuntime } = require('../node/runtime');
const { createNodeServer } = require('../node/server');
const { ScreenManager } = require('../src/screen');
const { BrowserScreenDriver } = require('../src/screen-driver');
const { pngImage } = require('../src/node-browser-window');
const { writeJson } = require('../src/persistence');

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate, timeout = 7000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const value = await predicate(); if (value) return value; await delay(15); }
  throw new Error('fixture timed out');
}
function bot(id) { return { id, name: id, model: 'owned-model', harness: 'legacy', toolsEnabled: true,
  executionLocation: 'node', providerId: 'owned', messages: [], files: [], skills: [], channels: {}, memory: { journal: [] } }; }
function fakeScreens(home) {
  const windows = new Map();
  const png = Buffer.alloc(24); Buffer.from([137,80,78,71,13,10,26,10]).copy(png); png.writeUInt32BE(1280,16); png.writeUInt32BE(820,20);
  const manager = new ScreenManager({ dir: home, postInputFrameWaitMs: 20, createWindow(id) {
    let url = ''; const wc = new EventEmitter(), win = new EventEmitter();
    const image = pngImage(png);
    Object.assign(wc, { getURL: () => url, getTitle: () => 'owned fixture', capturePage: async () => image,
      sendInputEvent: () => { win.inputs++; }, insertText: async () => { win.inputs++; },
      invalidate: () => wc.emit('paint', {}, image), executeJavaScript: async () => undefined,
      stop: () => {}, setWindowOpenHandler: () => {}, session: new EventEmitter() });
    Object.assign(win, { webContents: wc, inputs: 0, loadURL: async next => { url = next; },
      isDestroyed: () => !!win.closed, destroy: () => { win.closed = true; win.emit('closed'); }, hide: () => {}, show: () => {} });
    windows.set(id, win); return win;
  } });
  return { screens: new BrowserScreenDriver({ manager }), manager, windows };
}
async function boot(options = {}) {
  const home = options.home || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-node-execution-'));
  const runtime = new NodeRuntime({ home, startChannels: false });
  runtime.replaceState({ bots: [bot('alpha'), bot('beta')], shared: { files: [], skills: [] }, primaryBotId: 'alpha' });
  runtime.config.upsertProfile({ id: 'owned', name: 'Owned fixture', apiKey: 'node-only-owned-key',
    baseUrl: options.baseUrl || 'http://127.0.0.1:1/v1', model: 'owned-model' });
  const fake = options.realBrowser ? null : fakeScreens(home);
  const server = createNodeServer({ runtime, rateLimit: 0, execution: options.disabled ? false : {
    ...(fake || {}), executablePath: options.executablePath, leaseMs: options.leaseMs || 30000,
    ...(options.llm ? { llm: options.llm } : {}), ...(options.runAgentTask ? { runAgentTask: options.runAgentTask } : {}) } });
  const bound = await server.listen(0, '127.0.0.1');
  const call = async (method, route, body, token = runtime.token) => {
    const response = await fetch('http://127.0.0.1:' + bound.port + '/api/v1/execution/' + route,
      { method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', Connection: 'close' },
        body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const n = { home, runtime, server, call, url: 'http://127.0.0.1:' + bound.port, fake, execution: runtime.execution,
    stop: async (remove = true) => { await server.close(); if (remove) fs.rmSync(home, { recursive: true, force: true }); } };
  if (!options.disabled) {
    const reply = await call('POST', 'session/open', { clientId: 'owned-desktop' });
    n.sessionId = reply.body.sessionId;
  }
  return n;
}
function taskRequest(n, requestId = 'request_one', botId = 'alpha', instruction = '查看本 Bot 的网页并报告页面标题') {
  return { sessionId: n.sessionId, requestId, botId, instruction, mode: 'browser' };
}
function modelReply(name, args) {
  return { choices: [{ message: { role: 'assistant', content: '', tool_calls: [{ id: 'fixture_call', type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] };
}

async function run() {
  const results = [];
  const check = async (name, fn) => {
    try { await fn(); results.push('PASS | ' + name); }
    catch (error) { results.push('FAIL | ' + name + ' :: ' + error.stack); }
  };
  await check('节点执行默认关闭；所有执行接口需要主令牌', async () => {
    const n = await boot({ disabled: true });
    try {
      assert.strictEqual((await n.call('GET', 'describe', undefined, 'wrong')).status, 401);
      const reply = await n.call('GET', 'describe'); assert.strictEqual(reply.status, 503); assert.strictEqual(reply.body.code, 'EXECUTION_UNAVAILABLE');
    } finally { await n.stop(); }
  });
  await check('节点独立读取 Bot 模型/Harness；不接收客户端凭据，缺浏览器明确 unavailable', async () => {
    const n = await boot();
    try {
      const info = (await n.call('GET', 'describe')).body;
      assert.strictEqual(info.available, true); assert.strictEqual(info.bots[0].plan.apiExecution.model, 'owned-model');
      assert.ok(!JSON.stringify(info).includes('node-only-owned-key'));
      const reply = await n.call('POST', 'tasks', { ...taskRequest(n), apiKey: 'must-not-be-imported' });
      assert.strictEqual(reply.status, 400); assert.strictEqual(n.execution.board.tasks.length, 0);
    } finally { await n.stop(); }
    const unavailable = await boot({ realBrowser: true, executablePath: '/missing/openbot-chrome' });
    try { assert.strictEqual((await unavailable.call('GET', 'describe')).body.available, false); }
    finally { await unavailable.stop(); }
  });
  await check('requestId 原子持久去重，冲突拒绝；进程重启只标 interrupted 不重跑', async () => {
    let entered;
    const started = new Promise(resolve => { entered = resolve; });
    const n = await boot({ runAgentTask: async options => { entered(); await new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(Object.assign(new Error('stopped'), { code: 'ABORTED' })), { once: true });
    }); } });
    let taskId;
    try {
      const request = taskRequest(n);
      const first = await n.call('POST', 'tasks', request); taskId = first.body.task.id; await started;
      assert.strictEqual(first.body.task.requestId, request.requestId);
      const second = await n.call('POST', 'tasks', request); assert.strictEqual(second.body.task.id, taskId); assert.strictEqual(second.body.deduplicated, true);
      assert.strictEqual(second.body.task.requestId, request.requestId);
      assert.strictEqual((await n.call('GET', 'tasks/' + taskId)).body.task.requestId, request.requestId);
      assert.strictEqual((await n.call('GET', 'tasks')).body.tasks[0].requestId, request.requestId);
      const conflict = await n.call('POST', 'tasks', { ...request, instruction: 'different' }); assert.strictEqual(conflict.status, 409);
      assert.strictEqual(n.execution.board.tasks.length, 1);
      const saved = JSON.parse(fs.readFileSync(path.join(n.home, 'node-execution.json')));
      assert.strictEqual(saved.requests.request_one.taskId, taskId); assert.strictEqual(saved.tasks[0].status, 'running');
    } finally { await n.stop(false); }
    let resumed = 0;
    const next = await boot({ home: n.home, runAgentTask: async () => { resumed++; return { text: 'should never run' }; } });
    try {
      await delay(30); assert.strictEqual(resumed, 0);
      const task = (await next.call('GET', 'tasks/' + taskId)).body.task; assert.strictEqual(task.status, 'interrupted');
      assert.strictEqual(task.requestId, 'request_one');
      assert.strictEqual((await next.call('GET', 'tasks')).body.tasks[0].requestId, 'request_one');
      const duplicate = await next.call('POST', 'tasks', taskRequest(next)); assert.strictEqual(duplicate.body.task.id, taskId);
      assert.strictEqual(duplicate.body.task.status, 'interrupted');
      assert.strictEqual(duplicate.body.task.requestId, 'request_one');
    } finally { await next.stop(); }
  });
  await check('屏幕接管/输入强制身份、generation 与 revision；过期连接旧输入拒绝', async () => {
    const n = await boot();
    try {
      let screen = (await n.call('POST', 'screens/alpha/status', { sessionId: n.sessionId })).body;
      const target = value => ({ sessionId: n.sessionId, hostId: value.hostId, screenDriverId: value.screenDriverId,
        screenId: value.screenId, generation: value.generation, inputRevision: value.inputRevision });
      assert.strictEqual((await n.call('POST', 'screens/alpha/open', { ...target(screen), url: 'http://a:b@owned.test/' })).status, 400);
      assert.strictEqual((await n.call('POST', 'screens/alpha/open', { ...target(screen), url: 'http://owned.test/' })).body.ok, true);
      screen = (await n.call('POST', 'screens/alpha/capture', { sessionId: n.sessionId })).body;
      assert.ok(screen.dataUrl); assert.ok(!('path' in screen));
      const input = { ...target(screen), action: { type: 'click', x: 10, y: 10 } };
      assert.strictEqual((await n.call('POST', 'screens/alpha/input', { ...input, screenId: 'screen_beta' })).status, 409);
      assert.strictEqual((await n.call('POST', 'screens/alpha/input', input)).body.ok, true);
      assert.strictEqual((await n.call('POST', 'screens/alpha/input', input)).status, 409);
      const count = n.fake.windows.get('alpha').inputs;
      const sessionId = n.sessionId; await n.call('POST', 'session/close', { sessionId });
      assert.strictEqual((await n.call('POST', 'screens/alpha/input', input)).status, 409);
      n.sessionId = (await n.call('POST', 'session/open', { clientId: 'owned-desktop' })).body.sessionId;
      assert.strictEqual((await n.call('POST', 'screens/alpha/input', { ...input, sessionId: n.sessionId })).status, 409);
      assert.strictEqual(n.fake.windows.get('alpha').inputs, count);
    } finally { await n.stop(); }
  });
  await check('授权一次一问，拒绝不可改为批准；过期授权不转交新连接', async () => {
    const n = await boot();
    try {
      const run = { id: 'run_owned', taskId: 'task_owned', botId: 'alpha', hostId: n.execution.host.describe().id,
        screenDriverId: n.execution.screens.describe().id };
      const request = { id: 'call_owned', name: 'screen_open', title: 'open', risk: 'confirm', args: { botId: 'alpha', url: 'http://owned.test/' } };
      const waiting = n.execution.approve(request, run, new AbortController().signal, () => {});
      const approval = await until(() => n.execution.pendingApprovals()[0]);
      assert.strictEqual((await n.call('POST', 'approvals', { sessionId: n.sessionId, id: approval.id, decision: 'deny' })).body.decision.ok, false);
      assert.strictEqual((await waiting).ok, false);
      assert.strictEqual((await n.call('POST', 'approvals', { sessionId: n.sessionId, id: approval.id, decision: 'approve' })).body.decision.ok, false);
      const waiting2 = n.execution.approve(request, run, new AbortController().signal, () => {});
      const approval2 = await until(() => n.execution.pendingApprovals()[0]);
      await n.call('POST', 'session/close', { sessionId: n.sessionId }); assert.strictEqual((await waiting2).ok, false);
      n.sessionId = (await n.call('POST', 'session/open', { clientId: 'owned-desktop' })).body.sessionId;
      const stale = await n.call('POST', 'approvals', { sessionId: n.sessionId, id: approval2.id, decision: 'approve' }); assert.strictEqual(stale.status, 409);
      assert.strictEqual(n.execution.history.data.events.filter(event => event.type === 'approval' && event.decision === 'denied').length, 2);
    } finally { await n.stop(); }
  });
  await check('失联时模型下一轮暂停；新连接显式恢复且取消可终止等待', async () => {
    const n = await boot();
    try {
      n.execution.history.begin({ id: 'run_waiting', botId: 'alpha', model: 'owned' });
      await n.call('POST', 'session/close', { sessionId: n.sessionId });
      const controller = new AbortController(); let resumed = false;
      const waiting = n.execution.waitSession(controller.signal, { id: 'run_waiting', botId: 'alpha' }).then(() => { resumed = true; });
      await delay(30); assert.strictEqual(resumed, false);
      assert.strictEqual(n.execution.history.data.runs.find(run => run.id === 'run_waiting').status, 'paused');
      n.sessionId = (await n.call('POST', 'session/open', { clientId: 'owned-desktop' })).body.sessionId;
      await waiting; assert.strictEqual(resumed, true);
      await n.call('POST', 'session/close', { sessionId: n.sessionId });
      const stopped = n.execution.waitSession(controller.signal); controller.abort(); await assert.rejects(stopped, error => error.code === 'ABORTED');
    } finally { await n.stop(); }
  });
  await check('租约使用单调时钟，公开到期时间调整不会延长实际控制权', async () => {
    const n = await boot({ leaseMs: 100 });
    try {
      n.execution.screens.control('alpha', 'takeover', { create: true });
      const shown=n.execution.screens.control('alpha', 'release');
      n.execution.session.expiresAt += 60000;
      await delay(180);
      assert.strictEqual(n.execution.session,null);
      const expired=n.execution.screens.status('alpha');
      assert.strictEqual(expired.owner,'human');assert(expired.generation>shown.generation);
    } finally { await n.stop(); }
  });
  await check('真实 lease 过期使人工画面失效，并中止已排队旧输入', async () => {
    const n = await boot({ leaseMs: 100 });
    try {
      let target = n.execution.screens.status('alpha');
      assert.strictEqual((await n.call('POST', 'screens/alpha/open', { ...target, sessionId: n.sessionId, url: 'http://owned.test/' })).body.ok, true);
      const shown = n.execution.screens.status('alpha'); assert.strictEqual(shown.owner, 'human');
      let entered, proceed; const reached = new Promise(resolve => { entered = resolve; });
      const block = new Promise(resolve => { proceed = resolve; });
      const window = n.fake.windows.get('alpha'); window.webContents.prepareInput = () => { entered(); return block; };
      const input = { sessionId: n.sessionId, hostId: shown.hostId, screenDriverId: shown.screenDriverId,
        screenId: shown.screenId, generation: shown.generation, inputRevision: shown.inputRevision, action: { type: 'click', x: 10, y: 10 } };
      const sending = n.call('POST', 'screens/alpha/input', input); await reached;
      await delay(150); assert.strictEqual(n.execution.session, null);
      assert.strictEqual((await sending).body.ok, false); assert.strictEqual(window.inputs, 0);
      assert.ok(n.execution.screens.status('alpha').generation > shown.generation);
      n.sessionId = (await n.call('POST', 'session/open', { clientId: 'owned-desktop' })).body.sessionId;
      proceed();
      const delayed = await n.call('POST', 'screens/alpha/input', { ...input, sessionId: n.sessionId });
      assert.strictEqual(delayed.status, 409); assert.strictEqual(window.inputs, 0);
    } finally { await n.stop(); }
  });
  await check('事件游标有界可重置，不包含节点绝对路径；队列并发且同 Bot 串行', async () => {
    let release; const running = []; const waiting = new Promise(resolve => { release = resolve; });
    const n = await boot({ runAgentTask: async options => { running.push(options.context.botId); await waiting; throw new Error('fixture stop'); } });
    try {
      const first = (await n.call('POST', 'tasks', taskRequest(n, 'a1'))).body.task;
      await n.call('POST', 'tasks', taskRequest(n, 'a2'));
      await n.call('POST', 'tasks', taskRequest(n, 'b1', 'beta'));
      await until(() => running.length === 2); assert.deepStrictEqual(running.sort(), ['alpha', 'beta']);
      assert.strictEqual(n.execution.board.get(first.id).status, 'running');
      for (let i = 0; i < 550; i++) n.execution.emit('screen:update', { path: '/secret/node/path', value: i });
      const events = (await n.call('GET', 'events?after=1')).body;
      assert.strictEqual(events.events.length, 500); assert.strictEqual(events.reset, true); assert.ok(!JSON.stringify(events).includes('/secret/node/path'));
    } finally { release(); await n.stop(); }
  });
  const roomId = 'group_00000000-0000-4000-8000-000000000001';
  const runId = 'meeting_' + 'a'.repeat(64);
  const groupRequest = n => ({
    sessionId: n.sessionId,
    hostId: n.execution.host.describe().id,
    botId: 'alpha',
    roomId,
    runId,
    context: JSON.stringify({
      meeting: {
        id: roomId,
        participants: [
          { id: 'user_public', name: 'PUBLIC_GROUP_CONTEXT' },
          { id: 'alpha', name: 'alpha' }
        ]
      },
      transcript: []
    })
  });

  await check('群聊远端执行校验节点令牌、session 与 host', async () => {
    let calls = 0;
    const n = await boot({ llm: { chatOnce: async () => { calls++; return { text: '不应执行' }; } } });
    try {
      const request = groupRequest(n);
      assert.strictEqual((await n.call('POST', 'group-chat/turn', request, 'wrong')).status, 401);
      assert.strictEqual((await n.call('POST', 'group-chat/turn', { ...request, sessionId: 'session_invalid' })).status, 409);
      assert.strictEqual((await n.call('POST', 'group-chat/turn', { ...request, hostId: 'host_invalid' })).status, 409);
      assert.strictEqual(calls, 0);
    } finally { await n.stop(); }
  });

  await check('真实节点配置在工具关闭时仅发送公共群上下文并返回纯文本', async () => {
    const calls = [];
    const n = await boot({ llm: { chatOnce: async opts => { calls.push(opts); return { text: '群聊纯文本回复' }; } } });
    try {
      const alpha = n.runtime.state.bots.find(item => item.id === 'alpha');
      const beta = n.runtime.state.bots.find(item => item.id === 'beta');
      alpha.toolsEnabled = false;
      alpha.persona = 'ALPHA_OWN_PERSONA';
      alpha.messages = [{ role: 'user', content: 'ALPHA_PRIVATE_CHAT_INPUT' }];
      beta.persona = 'BETA_PRIVATE_PERSONA';
      beta.messages = [{ role: 'user', content: 'BETA_PRIVATE_CHAT_INPUT' }];
      const request = groupRequest(n);
      const clientCredential = await n.call('POST', 'group-chat/turn', {
        ...request,
        runId: 'meeting_' + 'b'.repeat(64),
        apiKey: 'DESKTOP_PRIVATE_KEY'
      });
      assert.strictEqual(clientCredential.status, 400);
      assert.strictEqual(calls.length, 0);

      const reply = await n.call('POST', 'group-chat/turn', request);
      assert.strictEqual(reply.status, 200, JSON.stringify(reply));
      assert.deepStrictEqual(reply.body, {
        ok: true,
        text: '群聊纯文本回复',
        runId: request.runId,
        botId: 'alpha',
        roomId,
        hostId: request.hostId
      });
      assert.strictEqual(calls.length, 1);
      assert.strictEqual(calls[0].model, 'owned-model');
      assert.strictEqual(calls[0].apiKey, 'node-only-owned-key');
      assert.ok(Array.isArray(calls[0].messages));
      assert.strictEqual(Object.prototype.hasOwnProperty.call(calls[0], 'tools'), false);
      const messages = JSON.stringify(calls[0].messages);
      assert.ok(messages.includes('PUBLIC_GROUP_CONTEXT'));
      assert.ok(messages.includes(roomId));
      assert.ok(messages.includes('ALPHA_OWN_PERSONA'));
      assert.ok(!messages.includes('ALPHA_PRIVATE_CHAT_INPUT'));
      assert.ok(!messages.includes('BETA_PRIVATE_PERSONA'));
      assert.ok(!messages.includes('BETA_PRIVATE_CHAT_INPUT'));
      assert.ok(!JSON.stringify(calls[0]).includes('DESKTOP_PRIVATE_KEY'));
    } finally { await n.stop(); }
  });

  await check('群聊 runId 去重且冲突 body 拒绝，撤销 session 后不执行', async () => {
    let calls = 0;
    const n = await boot({ llm: { chatOnce: async () => { calls++; return { text: '只执行一次' }; } } });
    try {
      const request = groupRequest(n);
      const first = await n.call('POST', 'group-chat/turn', request);
      assert.strictEqual(first.status, 200, JSON.stringify(first));
      const duplicate = await n.call('POST', 'group-chat/turn', request);
      assert.strictEqual(duplicate.status, 200, JSON.stringify(duplicate));
      assert.deepStrictEqual(duplicate.body, first.body);
      assert.strictEqual(calls, 1);

      const conflict = await n.call('POST', 'group-chat/turn', {
        ...request,
        context: request.context.replace('PUBLIC_GROUP_CONTEXT', 'CONFLICTING_CONTEXT')
      });
      assert.strictEqual(conflict.status, 409);
      assert.strictEqual(calls, 1);

      assert.strictEqual((await n.call('POST', 'session/close', { sessionId: n.sessionId })).status, 200);
      const revoked = await n.call('POST', 'group-chat/turn', {
        ...request,
        runId: 'meeting_' + 'c'.repeat(64)
      });
      assert.strictEqual(revoked.status, 409);
      assert.strictEqual(calls, 1);
    } finally { await n.stop(); }
  });

  await check('群聊模型异常仅返回公开错误', async () => {
    const n = await boot({ llm: { chatOnce: async () => {
      throw new Error('PRIVATE_MODEL_FAILURE node-only-owned-key /secret/node/path');
    } } });
    try {
      const reply = await n.call('POST', 'group-chat/turn', groupRequest(n));
      assert.ok(reply.status >= 400, JSON.stringify(reply));
      const exposed = JSON.stringify(reply.body);
      assert.ok(!exposed.includes('PRIVATE_MODEL_FAILURE'));
      assert.ok(!exposed.includes('node-only-owned-key'));
      assert.ok(!exposed.includes('/secret/node/path'));
      assert.ok(!exposed.includes('stack'));
      assert.strictEqual(Object.prototype.hasOwnProperty.call(reply.body, 'text'), false);
    } finally { await n.stop(); }
  });

  return results;
}

// Owned HTTP fixture + actual Chromium, no external model subscription/cloud.
async function runBrowser({ executablePath, evidenceDir } = {}) {
  assert.ok(executablePath, 'OPENBOT_TEST_BROWSER_EXECUTABLE is required');
  const requests = [], calls = new Map();
  let fixtureBase;
  const fixture = http.createServer(async (req, res) => {
    if (req.url === '/v1/chat/completions') {
      let body = ''; for await (const chunk of req) body += chunk;
      const json = JSON.parse(body); requests.push({ authorization: req.headers.authorization, model: json.model, tools: json.tools.map(tool => tool.function.name) });
      const instruction = json.messages.find(message => message.role === 'user' && typeof message.content === 'string').content;
      const botId = instruction.includes('beta') ? 'beta' : 'alpha';
      const count = calls.get(botId) || 0; calls.set(botId, count + 1);
      let response;
      if (count === 0) response = modelReply('screen_open', { botId, url: fixtureBase + '/page/' + botId });
      else if (count === 1) response = modelReply('screen_click', { botId, x: 100, y: 45 });
      else response = { choices: [{ message: { role: 'assistant', content: botId + ' 已完成真实浏览器任务。' } }] };
      res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(response)); return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<!doctype html><title>Owned Node</title><style>body{margin:0}button{position:absolute;left:20px;top:20px;width:180px;height:50px}</style><button id="owned" data-count="0">Run</button><p id="result" style="position:absolute;top:100px">Waiting</p><script>document.querySelector("button").onclick=()=>{document.querySelector("#owned").setAttribute("data-count","1");document.querySelector("#result").textContent="Completed"}</script>');
  });
  await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve)); fixtureBase = 'http://127.0.0.1:' + fixture.address().port;
  const n = await boot({ realBrowser: true, executablePath, baseUrl: fixtureBase + '/v1' });
  n.runtime.state.bots.find(bot => bot.id === 'beta').harness = 'pi';
  const findings = [];
  let heartbeat;
  try {
    heartbeat = setInterval(() => n.call('POST', 'session/heartbeat', { sessionId: n.sessionId }).catch(() => {}), 3000);
    const submitted = [];
    for (const id of ['alpha', 'beta']) {
      const instruction = id + ': 打开自己的网页，点击最多 1 次；确认页面显示 Completed 后结束';
      const reply = await n.call('POST', 'tasks', taskRequest(n, 'real_' + id, id, instruction));
      assert.strictEqual(reply.status, 200, JSON.stringify(reply)); submitted.push(reply.body.task.id);
    }
    const decided = new Set();
    await until(async () => {
      for (const approval of n.execution.pendingApprovals()) {
        if (decided.has(approval.id)) continue; decided.add(approval.id);
        assert.strictEqual(approval.hostId, n.execution.host.describe().id);
        assert.ok(submitted.includes(approval.sourceTaskId));
        const answer = await n.call('POST', 'approvals', { sessionId: n.sessionId, id: approval.id, decision: 'approve' });
        assert.strictEqual(answer.body.decision.ok, true, JSON.stringify(answer));
      }
      return submitted.every(id => ['done', 'failed', 'canceled'].includes(n.execution.board.get(id).status));
    }, 45000);
    for (const id of submitted) {
      const task = n.execution.board.get(id); assert.strictEqual(task.status, 'done', JSON.stringify({ task: n.execution.publicTask(task),
        history: n.execution.history.list({ botId: task.botId }), ledger: n.execution.ledger.inspect(task.actionTaskId) }));
      assert.strictEqual(task.completionStatus, 'confirmed');
      const ledger = n.execution.ledger.inspect(task.actionTaskId);
      assert.strictEqual(ledger.reservations.length, 1); assert.strictEqual(ledger.reservations[0].state, 'applied');
      const frame = (await n.call('POST', 'screens/' + task.botId + '/capture', { sessionId: n.sessionId })).body;
      assert.strictEqual(frame.ok, true); assert.ok(frame.dataUrl.startsWith('data:image/png;base64,')); assert.ok(!frame.path);
      if (evidenceDir) { fs.mkdirSync(evidenceDir, { recursive: true }); fs.writeFileSync(path.join(evidenceDir, 'node-execution-' + task.botId + '.png'), Buffer.from(frame.dataUrl.split(',')[1], 'base64')); }
    }
    assert.ok(requests.length >= 4); assert.ok(requests.every(request => request.authorization === 'Bearer node-only-owned-key' && request.model === 'owned-model'));
    assert.ok(requests.every(request => request.tools.every(name => /^screen_/.test(name))));
    findings.push('PASS | owned model HTTP → Node persistent TaskBoard → two independent actual Chromium screens → approved clicks → declarative completion + ledger');
    findings.push('PASS | Node-owned model key only; actual screenshots returned without server paths; no desktop model loop');
    if (evidenceDir) writeJson(path.join(evidenceDir, 'node-execution.json'), { tasks: n.execution.tasks().tasks, ledger: n.execution.ledger.list(), requests: requests.map(({ model, tools }) => ({ model, tools })) });
  } finally { clearInterval(heartbeat); await n.stop(); await new Promise(resolve => fixture.close(resolve)); }
  return findings;
}

module.exports = { run, runBrowser, boot };
if (require.main === module) {
  (async () => {
    const results = await run(); console.log(results.join('\n'));
    if (results.some(result => result.startsWith('FAIL'))) process.exitCode = 1;
    if (process.env.OPENBOT_TEST_BROWSER_EXECUTABLE) console.log((await runBrowser({ executablePath: process.env.OPENBOT_TEST_BROWSER_EXECUTABLE,
      evidenceDir: process.env.OPENBOT_NODE_EXECUTION_EVIDENCE_DIR })).join('\n'));
  })().catch(error => { console.error(error); process.exitCode = 1; });
}
