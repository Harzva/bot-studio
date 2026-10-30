'use strict';
const assert = require('assert');
const http = require('http');
const { RemoteExecution, connectionKey, validateRemoteExecution } = require('../src/remote-execution');
const { NodeClient } = require('../src/remote');
const { ScreenManager } = require('../src/screen');
const { newTask, publicTask, TaskBoard } = require('../src/tasks');
const { DesktopTools } = require('../src/desktop-tools');
const delegation = require('../src/delegation');
const agentDriver = require('../src/agent-driver');

function fixture() {
  const bot = { id: 'node_bot', name: 'Node Bot', model: 'fixture-model', toolsEnabled: true, executionLocation: 'node' };
  const plan = delegation.planApiDispatch(bot, { apiKey: 'fixture-only', baseUrl: 'http://127.0.0.1:1/v1', model: bot.model },
    agentDriver.describeAgentDriver('legacy'), { mode: 'browser', screenDriverId: 'chromium-browser' });
  const host = { id: 'local_11111111-1111-4111-8111-111111111111' };
  const calls = [], events = [];
  let submitted = 0, networkBroken = false;
  const client = { url: 'http://127.0.0.1:4718', token: 'private-fixture',
    executionDescribe: async () => ({ ok: true, available: true, host, bots: [{ id: bot.id, plan }] }),
    executionOpen: async () => ({ ok: true, sessionId: 'session_fixture', leaseMs: 30000 }),
    executionClose: async () => ({ ok: true }), executionHeartbeat: async () => ({ ok: !networkBroken, message: '断线' }),
    executionEvents: async () => ({ ok: true, events, cursor: 20 }),
    executionSubmit: async input => { calls.push(input); submitted++; return { ok: true, task: { id: 'remote_task', botId: bot.id, hostId: host.id } }; },
    executionTask: async () => ({ ok: true, task: { id: 'remote_task', botId: bot.id, hostId: host.id, status: 'done', output: '来自真实节点的结果', completionStatus: 'not-required' } }),
    executionCancel: async () => ({ ok: true }),
    executionScreen: async (botId, op, body) => { calls.push({ botId, op, body }); return { ok: true, hostId: host.id }; },
    executionApprove: async (...args) => { calls.push(args); return { ok: true }; }
  };
  const forwarded = [];
  const bridge = new RemoteExecution({ getClient: () => client, pollMs: 10000, onEvent: (channel, payload) => forwarded.push({ channel, payload }) });
  return { bot, plan, host, client, bridge, calls, forwarded, events, count: () => submitted, breakNetwork: () => { networkBroken = true; } };
}
function externalApproval(f, overrides = {}) {
  return { id: 'external_approval', sessionId: 'session_fixture', botId: f.bot.id,
    hostId: f.host.id, screenDriverId: 'chromium-browser', screenId: 'external_screen', generation: 1, inputRevision: 0,
    taskId: 'node_external_worker', sourceTaskId: 'node_external_worker', runId: 'node_external_run',
    externalRequestId: 'ext_owned_request', parentRunId: 'ext_owned_request', parentTaskId: 'ext_owned_request',
    dispatchApprovalId: 'dispatch_allowed', name: 'screen_click', args: { botId: f.bot.id, x: 1, y: 2 }, ...overrides };
}
function bindExternalNode(f, bots = [{ id: f.bot.id, plan: f.plan }]) {
  f.bridge.getBotHost = id => bots.some(bot => bot.id === id) ? f.host.id : '';
  f.client.executionDescribe = async () => ({ ok: true, available: true, host: f.host,
    screenDriver: { id: 'chromium-browser' }, bots });
}
function bindBrowserNode(f) {
  bindExternalNode(f);
  f.client.executionDescribe = async () => ({ ok: true, available: true, host: f.host,
    screenDriver: { id: 'chromium-browser', capabilities: ['browser-screen', 'browser-dom'] },
    bots: [{ id: f.bot.id, plan: f.plan }] });
}
function browserTarget(f) {
  return { hostId: f.host.id, screenDriverId: 'chromium-browser', screenId: 'browser_owned', generation: 5, inputRevision: 8 };
}
async function run() {
  const results = [];
  const check = async (name, fn) => { let f; try { f = fixture(); await fn(f); results.push('PASS | ' + name); } catch (error) { results.push('FAIL | ' + name + ': ' + error.stack); } finally { await f?.bridge.disconnect(); } };
  await check('任务附件随唯一提交发送，产物按远端任务归属读取后才完成', async f => {
    f.client.executionDescribe = async () => ({ ok: true, available: true, host: f.host, bots: [{ id: f.bot.id, plan: f.plan }],
      screenDriver: { id: 'chromium-browser', capabilities: ['browser-dom', 'browser-files'] } });
    await f.bridge.connect();
    const descriptor = f.bridge.plan(f.bot.id);
    const task = newTask({ botId: f.bot.id, executorKind: 'remote', transport: 'node', model: f.bot.model,
      remoteExecution: descriptor, hostId: descriptor.hostId, screenDriverId: descriptor.screenDriverId, instruction: '下载文件' });
    const attachment = { name: 'input.bin', data: 'AAEC', sha256: 'owned-digest' };
    let imports = 0;
    f.bridge.prepareAttachments = async value => { assert.strictEqual(value.id, task.id); return [attachment]; };
    f.client.executionTask = async () => ({ ok: true, task: { id: 'remote_task', botId: f.bot.id,
      hostId: f.host.id, status: 'done', output: 'saved', artifacts: [{ artifactId: 'artifact_owned' }] } });
    f.client.executionArtifact = async (id, artifactId, sessionId) => {
      assert.strictEqual(id, 'remote_task'); assert.strictEqual(artifactId, 'artifact_owned');
      assert.strictEqual(sessionId, 'session_fixture');
      return { ok: true, artifactId, data: 'AAEC' };
    };
    f.bridge.importArtifacts = async (value, artifacts, context) => {
      context.guard(); assert.strictEqual(value.id, task.id);
      assert.strictEqual((await context.download(artifacts[0].artifactId)).data, 'AAEC'); imports++;
    };
    assert.strictEqual((await f.bridge.run(task, { save() {} })).text, 'saved');
    assert.strictEqual(imports, 1); assert.strictEqual(f.count(), 1);
    assert.deepStrictEqual(f.calls[0].attachments, [attachment]);
  });
  await check('等待任务附件时连接改变则不提交远端任务', async f => {
    await f.bridge.connect();
    const descriptor = f.bridge.plan(f.bot.id);
    const task = newTask({ botId: f.bot.id, executorKind: 'remote', transport: 'node', model: f.bot.model,
      remoteExecution: descriptor, hostId: descriptor.hostId, screenDriverId: descriptor.screenDriverId, instruction: '上传文件' });
    f.bridge.prepareAttachments = async () => { f.client.token = 'replacement'; return []; };
    await assert.rejects(f.bridge.run(task, { save() {} }));
    assert.strictEqual(f.count(), 0); assert.strictEqual(task.remoteSubmission, undefined);
  });
  await check('附件 Promise 等待期间 Bot 从 A 改绑 B，保持连接也零提交', async f => {
    bindExternalNode(f); await f.bridge.connect();
    const task = { id: 'attachment_rebound', botId: f.bot.id, remoteExecution: f.bridge.plan(f.bot.id), timeoutMs: 1000 };
    const connection = f.bridge.connection;
    let finishAttachments, saves = 0, queries = 0;
    f.bridge.prepareAttachments = () => new Promise(resolve => { finishAttachments = resolve; });
    f.client.executionTask = async () => { queries++; throw Error('must not query'); };
    const pending = f.bridge.run(task, { save() { saves++; } });
    assert.strictEqual(typeof finishAttachments, 'function');
    f.bridge.getBotHost = () => 'local_rebound_host';
    finishAttachments([]);
    await assert.rejects(pending, error => error.code === 'REMOTE_TARGET_MISMATCH');
    assert.strictEqual(f.bridge.connection, connection);
    assert.strictEqual(f.count(), 0); assert.strictEqual(queries, 0); assert.strictEqual(saves, 0);
    assert.strictEqual(task.remoteSubmission, undefined); assert.strictEqual(task.remoteTaskId, undefined);
  });
  for (const cancelOk of [true, false]) await check('查询 Promise 等待期间改绑，拒收 A 完成结果并记录取消：' + cancelOk, async f => {
    bindExternalNode(f); await f.bridge.connect();
    const task = { id: 'query_rebound', botId: f.bot.id, remoteExecution: f.bridge.plan(f.bot.id), timeoutMs: 1000 };
    let finishQuery, queryStarted, cancels = 0, imports = 0;
    const started = new Promise(resolve => { queryStarted = resolve; });
    const saved = [];
    f.client.executionTask = () => new Promise(resolve => { finishQuery = resolve; queryStarted(); });
    f.client.executionCancel = async (id, sessionId) => {
      assert.strictEqual(id, 'remote_task'); assert.strictEqual(sessionId, 'session_fixture');
      cancels++; return { ok: cancelOk };
    };
    f.bridge.importArtifacts = async () => { imports++; };
    const pending = f.bridge.run(task, { save() { saved.push(structuredClone(task)); } });
    await started;
    f.bridge.getBotHost = () => 'local_rebound_host';
    finishQuery({ ok: true, task: { id: 'remote_task', botId: f.bot.id, hostId: f.host.id,
      status: 'done', output: 'must not deliver', ...(!cancelOk ? { artifacts: [{ artifactId: 'stale_artifact' }] } : {}) } });
    await assert.rejects(pending, error => error.code === 'REMOTE_TARGET_MISMATCH');
    assert.strictEqual(f.count(), 1); assert.strictEqual(cancels, 1); assert.strictEqual(imports, 0);
    assert.strictEqual(task.remoteSubmission, 'accepted'); assert.strictEqual(task.remoteTaskId, 'remote_task');
    assert.strictEqual(task.remoteCancelPending, !cancelOk);
    assert(saved.some(value => value.remoteCancelPending === true));
    assert.strictEqual(f.bridge.proxies.size, 0);
    if (!cancelOk) assert.strictEqual(f.bridge.connection, null);
    await assert.rejects(f.bridge.run(task, { save() {} }), error => error.code === 'REMOTE_ALREADY_SUBMITTED');
    assert.strictEqual(f.count(), 1);
  });
  await check('提交 Promise 等待期间改绑，保留接单 ID 并取消，不轮询或重派', async f => {
    bindExternalNode(f); await f.bridge.connect();
    const task = { id: 'submit_rebound', botId: f.bot.id, remoteExecution: f.bridge.plan(f.bot.id), timeoutMs: 1000 };
    let finishSubmit, submitStarted, cancels = 0, queries = 0;
    const started = new Promise(resolve => { submitStarted = resolve; });
    f.client.executionSubmit = input => {
      f.calls.push(input); submitStarted(); return new Promise(resolve => { finishSubmit = resolve; });
    };
    f.client.executionCancel = async id => { assert.strictEqual(id, 'remote_task'); cancels++; return { ok: true }; };
    f.client.executionTask = async () => { queries++; throw Error('must not query'); };
    const saved = [];
    const pending = f.bridge.run(task, { save() { saved.push(structuredClone(task)); } });
    await started;
    f.bridge.getBotHost = () => 'local_rebound_host';
    finishSubmit({ ok: true, task: { id: 'remote_task', botId: f.bot.id, hostId: f.host.id } });
    await assert.rejects(pending, error => error.code === 'REMOTE_TARGET_MISMATCH');
    assert.strictEqual(f.calls.length, 1); assert.strictEqual(queries, 0); assert.strictEqual(cancels, 1);
    assert.strictEqual(task.remoteTaskId, 'remote_task'); assert.strictEqual(task.remoteSubmission, 'accepted');
    assert(saved.some(value => value.remoteCancelPending === true));
    assert.strictEqual(task.remoteCancelPending, false); assert.strictEqual(f.bridge.proxies.size, 0);
  });
  await check('查询等待期间停止，迟到的完成正文不能覆盖停止且取消只发送一次', async f => {
    bindExternalNode(f); await f.bridge.connect();
    const task = { id: 'query_stopped', botId: f.bot.id, remoteExecution: f.bridge.plan(f.bot.id), timeoutMs: 1000 };
    const controller = new AbortController();
    let finishQuery, queryStarted, cancels = 0;
    const started = new Promise(resolve => { queryStarted = resolve; });
    f.client.executionTask = () => new Promise(resolve => { finishQuery = resolve; queryStarted(); });
    f.client.executionCancel = async id => { assert.strictEqual(id, 'remote_task'); cancels++; return { ok: true }; };
    const pending = f.bridge.run(task, { signal: controller.signal, save() {} });
    await started; controller.abort();
    finishQuery({ ok: true, task: { id: 'remote_task', botId: f.bot.id, hostId: f.host.id,
      status: 'done', output: 'must not deliver after stop' } });
    await assert.rejects(pending, error => error.code === 'ABORTED');
    assert.strictEqual(cancels, 1); assert.strictEqual(f.count(), 1);
    assert.strictEqual(task.remoteCancelPending, false); assert.strictEqual(f.bridge.proxies.size, 0);
  });
  for (const variant of ['import-failed', 'other-task']) await check('远端附件失败封闭在途任务：' + variant, async f => {
    await f.bridge.connect();
    const descriptor = f.bridge.plan(f.bot.id);
    const task = newTask({ botId: f.bot.id, executorKind: 'remote', transport: 'node', model: f.bot.model,
      remoteExecution: descriptor, hostId: descriptor.hostId, screenDriverId: descriptor.screenDriverId, instruction: '下载文件' });
    let cancels = 0, imports = 0;
    f.client.executionTask = async () => ({ ok: true, task: { id: variant === 'other-task' ? 'foreign_task' : 'remote_task',
      botId: f.bot.id, hostId: f.host.id, status: 'running', artifacts: [{ artifactId: 'owned' }] } });
    f.client.executionCancel = async id => { assert.strictEqual(id, 'remote_task'); cancels++; return { ok: true }; };
    f.bridge.importArtifacts = async () => { imports++; throw Object.assign(new Error('save failed'), { code: 'STORE_FAILED' }); };
    await assert.rejects(f.bridge.run(task, { save() {} }), error => error.code ===
      (variant === 'other-task' ? 'REMOTE_TARGET_MISMATCH' : 'STORE_FAILED'));
    assert.strictEqual(cancels, 1); assert.strictEqual(f.count(), 1);
    assert.strictEqual(imports, variant === 'other-task' ? 0 : 1);
    assert.strictEqual(task.remoteCancelPending, false);
  });
  await check('节点派单固定自己的模型计划；公开记录不含连接指纹和凭据', async f => {
    await f.bridge.connect();
    const d = f.bridge.plan(f.bot.id);
    assert.strictEqual(d.apiExecution.model, f.bot.model);
    const task = newTask({ botId: f.bot.id, executorKind: 'remote', transport: 'node', model: f.bot.model,
      remoteExecution: d, hostId: d.hostId, screenDriverId: d.screenDriverId, instruction: '读取网页', dispatchSource: 'user' });
    task.runId = task.id;
    const safe = JSON.stringify(publicTask(task));
    assert(!safe.includes(d.connectionKey)); assert(!safe.includes(f.client.token));
    const persisted = [];
    const output = await f.bridge.run(task, { signal: new AbortController().signal, save: () => persisted.push(JSON.parse(JSON.stringify(task))) });
    assert.strictEqual(output.text, '来自真实节点的结果'); assert.strictEqual(f.count(), 1);
    assert.strictEqual(persisted[0].remoteSubmission, 'sending'); assert.strictEqual(persisted[1].remoteTaskId, 'remote_task');
    assert.strictEqual(f.calls[0].requestId, task.id); assert.deepStrictEqual(f.calls[0].apiExecution, d.apiExecution);
  });
  await check('节点地址或令牌改变不会把旧任务移到其他主机', async f => {
    await f.bridge.connect(); const descriptor = f.bridge.plan(f.bot.id);
    f.client.token = 'rotated-fixture';
    assert.throws(() => f.bridge._live(descriptor), /断开/); assert.strictEqual(f.count(), 0);
    assert.notStrictEqual(connectionKey(f.client), descriptor.connectionKey);
  });
  await check('同 ID Bot 的节点绑定阻止跨主机派单、屏幕、审计与授权串台', async f => {
    f.bridge.getBotHost = () => 'local_other_host';
    f.events.push({channel:'tool:event',payload:{botId:f.bot.id,type:'started'}});
    f.events.push({channel:'screen:update',payload:{screens:[{botId:f.bot.id}]}});
    f.events.push({channel:'tool:approval',payload:{id:'foreign',botId:f.bot.id,sourceTaskId:'node_task',sessionId:'session_fixture'}});
    f.client.executionEvents = async () => ({ok:true,events:f.events,approvals:[{id:'foreign_list',botId:f.bot.id,sourceTaskId:'node_task',sessionId:'session_fixture'}]});
    f.client.executionScreens = async () => ({ok:true,screens:[{botId:f.bot.id}]});
    await f.bridge.connect();
    assert.throws(() => f.bridge.plan(f.bot.id), error => error.code === 'REMOTE_TARGET_MISMATCH');
    await assert.rejects(f.bridge.screen(f.bot.id,'status'), error => error.code === 'REMOTE_TARGET_MISMATCH');
    await assert.rejects(f.bridge.audit(f.bot.id), error => error.code === 'REMOTE_TARGET_MISMATCH');
    assert.deepStrictEqual(await f.bridge.screens(),[]);assert.strictEqual(f.forwarded.length,1);assert.deepStrictEqual(f.forwarded[0].payload.screens,[]);assert.strictEqual(f.bridge.approvals.size,0);assert.strictEqual(f.calls.length,0);
    f.bridge.approvals.set('stale',{botId:f.bot.id});await assert.rejects(f.bridge.approve('stale',true),error=>error.code==='REMOTE_TARGET_MISMATCH');assert.strictEqual(f.calls.length,0);
    f.bridge.getBotHost = () => f.host.id;assert(f.bridge.plan(f.bot.id));
  });
  await check('提交响应丢失只提交一次，并保留 unknown 记录供核查', async f => {
    await f.bridge.connect(); const d = f.bridge.plan(f.bot.id);
    f.client.executionSubmit = async input => { f.calls.push(input); return { ok: false, message: '响应丢失' }; };
    const task = { id: 'task_unknown', botId: f.bot.id, remoteExecution: d, timeoutMs: 1000 };
    await assert.rejects(f.bridge.run(task, { save() {} }), /未自动重派/);
    assert.strictEqual(task.remoteSubmission, 'unknown'); assert.strictEqual(f.calls.length, 1);
    await assert.rejects(f.bridge.run(task, { save() {} }), /已经提交过/); assert.strictEqual(f.calls.length, 1);
  });
  await check('旧屏幕身份逐字段原样发送，不用最新状态代替用户画面', async f => {
    await f.bridge.connect();
    const target = { hostId: f.host.id, screenDriverId: 'chromium-browser', screenId: 'screen_old', generation: 4, inputRevision: 9 };
    await f.bridge.screen(f.bot.id, 'input', { ...target, botId: f.bot.id, persist: true, action: { type: 'click', x: 1, y: 2 } });
    assert.deepStrictEqual(f.calls.at(-1).body, { ...target, action: { type: 'click', x: 1, y: 2 }, sessionId: 'session_fixture' });
    await assert.rejects(f.bridge.screen(f.bot.id, 'input', { ...target, hostId: 'local_other' }), /主机已变化/);
  });
  await check('旧Node的四条浏览器通道明确要求升级，不发送或回退成截图操作', async f => {
    await f.bridge.connect();
    for (const operation of ['browser-state', 'browser-command', 'browser-upload', 'browser-download']) {
      await assert.rejects(f.bridge.screen(f.bot.id, operation, { command: { type: 'reload' } }),
        error => error.code === 'NODE_BROWSER_UPGRADE_REQUIRED');
    }
    assert.strictEqual(f.calls.length, 0);
    await f.bridge.screen(f.bot.id, 'capture');
    assert.strictEqual(f.calls.length, 1); assert.strictEqual(f.calls[0].op, 'capture');
  });
  await check('新版浏览器通道固定当前session与画面身份，文件路径和调用者session不转发', async f => {
    bindBrowserNode(f); await f.bridge.connect();
    const target = browserTarget(f);
    for (const [operation, payload] of [
      ['browser-state', {}],
      ['browser-command', { command: { type: 'upload', ref: 'field_owned', artifactId: 'artifact_owned' } }],
      ['browser-upload', { name: 'owned.txt', data: 'b3duZWQ=' }],
      ['browser-download', { artifactId: 'artifact_owned' }]
    ]) {
      await f.bridge.screen(f.bot.id, operation, { ...target, ...payload, sessionId: 'caller_stale', path: '/private/forbidden', botId: 'foreign_bot' });
      const call = f.calls.at(-1);
      assert.strictEqual(call.botId, f.bot.id); assert.strictEqual(call.op, operation);
      assert.deepStrictEqual(call.body, { ...target, ...payload, sessionId: 'session_fixture' });
    }
  });
  await check('浏览器command迟到时重连拒绝旧结果并保留已派发不确定标记，绝不重发', async f => {
    bindBrowserNode(f); await f.bridge.connect();
    let finish;
    f.client.executionScreen = async (botId, op, body) => {
      f.calls.push({ botId, op, body }); return new Promise(resolve => { finish = resolve; });
    };
    const pending = f.bridge.screen(f.bot.id, 'browser-command', { ...browserTarget(f), command: { type: 'reload' } });
    await f.bridge.connect(); const newConnection = f.bridge.connection;
    finish({ ok: true, hostId: f.host.id, actionApplied: true });
    await assert.rejects(pending, error => error.code === 'REMOTE_TARGET_MISMATCH' && error.actionApplied === true && error.requiresObservation === true);
    assert.strictEqual(f.calls.length, 1); assert.strictEqual(f.bridge.connection, newConnection);
    assert.strictEqual(f.bridge.status().connected, true);
  });
  await check('浏览器command无确认迟到且令牌变化时保留unknown，不把已发送动作当未执行', async f => {
    bindBrowserNode(f); await f.bridge.connect();
    let finish;
    f.client.executionScreen = async (botId, op, body) => {
      f.calls.push({ botId, op, body }); return new Promise(resolve => { finish = resolve; });
    };
    const pending = f.bridge.screen(f.bot.id, 'browser-command', { ...browserTarget(f), command: { type: 'dialog', accept: true } });
    f.client.token = 'rotated_after_browser_dispatch';
    finish({ ok: false, code: 'BROWSER_RESULT_UNKNOWN', actionApplied: true, requiresObservation: true });
    await assert.rejects(pending, error => error.code === 'REMOTE_DISCONNECTED' && error.actionApplied === true && error.requiresObservation === true);
    assert.strictEqual(f.calls.length, 1);
  });
  await check('浏览器upload迟到时切连接也保留已登记结果不确定，绝不自动重复上传', async f => {
    bindBrowserNode(f); await f.bridge.connect();
    let finish;
    f.client.executionScreen = async (botId, op, body) => {
      f.calls.push({ botId, op, body }); return new Promise(resolve => { finish = resolve; });
    };
    const pending = f.bridge.screen(f.bot.id, 'browser-upload', { ...browserTarget(f), name: 'owned.txt', data: 'b3duZWQ=' });
    await f.bridge.connect();
    finish({ ok: true, hostId: f.host.id, artifactId: 'registered_owned' });
    await assert.rejects(pending, error => error.code === 'REMOTE_TARGET_MISMATCH' && error.actionApplied === true && error.requiresObservation === true);
    assert.strictEqual(f.calls.length, 1);
  });
  await check('真实HTTP浏览器command发送后正文超时返回unknown，仅发送一次且不回退', async f => {
    bindBrowserNode(f); await f.bridge.connect();
    const received = [];
    const server = http.createServer(async (req, res) => {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      received.push({ method: req.method, path: req.url, auth: req.headers.authorization,
        body: JSON.parse(Buffer.concat(chunks).toString()) });
      res.writeHead(200, { 'Content-Type': 'application/json' }); res.write('{"ok":');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const client = new NodeClient({ url: 'http://127.0.0.1:' + server.address().port,
        token: 'owned-browser-timeout', timeout: 150, fetch });
      f.client.executionScreen = (...args) => client.executionScreen(...args);
      const target = browserTarget(f), command = { type: 'reload' };
      const result = await f.bridge.screen(f.bot.id, 'browser-command', { ...target, command });
      assert.strictEqual(result.ok, false); assert.match(result.message, /超时 150ms/);
      assert.strictEqual(result.actionApplied, true); assert.strictEqual(result.requiresObservation, true);
      assert.strictEqual(result.remote, true); assert.strictEqual(received.length, 1);
      assert.deepStrictEqual(received[0], { method: 'POST', path: '/api/v1/execution/screens/node_bot/browser-command',
        auth: 'Bearer owned-browser-timeout', body: { ...target, command, sessionId: 'session_fixture' } });
      assert.strictEqual(f.calls.length, 0, 'no coordinate, screenshot or second browser request');
    } finally {
      server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    }
  });
  await check('断线使授权失效且不自动打开控制会话', async f => {
    await f.bridge.connect(); f.bridge.approvals.set('approval_old', { botId: f.bot.id, runId: 'run_old' });
    f.bridge._lost(new Error('连接断开')); assert.strictEqual(f.bridge.status().connected, false);
    assert.strictEqual(f.bridge.approvals.size, 0); assert.strictEqual(f.forwarded.at(-1).payload.ok, false);
    assert.strictEqual((await f.bridge.approve('approval_old', true)).ok, false);
  });
  await check('代理保留父子轮次，Node 原始身份单独记录', async f => {
    const proxy = { id: 'proxy_task', runId: 'proxy_run', parentRunId: 'brain_run', parentTaskId: 'brain_action', dispatchApprovalId: 'dispatch_ok' };
    f.bridge.proxies.set('node_task', proxy);
    const mapped = f.bridge._map({ sourceTaskId: 'node_task', runId: 'node_run', botId: f.bot.id });
    assert.strictEqual(mapped.sourceTaskId, 'proxy_task'); assert.strictEqual(mapped.runId, 'proxy_run');
    assert.strictEqual(mapped.remoteRunId, 'node_run'); assert.strictEqual(mapped.parentRunId, 'brain_run');
  });
  await check('远程 Bot 派单在本机模型和执行器检查前分流，无本机回退', async f => {
    const dt = new DesktopTools({ getState: () => ({ bots: [f.bot], primaryBotId: f.bot.id }),
      remoteDispatch: bot => ({ id: 'proxy_task', botId: bot.id }),
      prepareApiDispatch: () => { throw new Error('不应读取本机凭据'); } });
    assert.strictEqual((await dt.dispatch({ botId: f.bot.id, instruction: '读取页面', mode: 'browser' })).id, 'proxy_task');
    delete dt.remoteDispatch;
    await assert.rejects(dt.dispatch({ botId: f.bot.id, instruction: '读取页面', mode: 'browser' }), /节点尚未连接/);
  });
  await check('重启不会重新提交远程排队或运行任务', async f => {
    const board = new TaskBoard({ runner: () => { throw new Error('不应重跑'); } });
    board.load([{ id: 'proxy_restart', botId: f.bot.id, status: 'running', executorKind: 'remote', transport: 'node', remoteSubmission: 'sending' }]);
    assert.strictEqual(board.get('proxy_restart').status, 'interrupted'); assert.strictEqual(f.count(), 0);
    assert.throws(() => validateRemoteExecution({ version: 1 }), /固定的节点归属/);
  });
  await check('远程接单后本机保存失败立即取消节点任务，不留下无人跟踪执行', async f => {
    await f.bridge.connect(); const d = f.bridge.plan(f.bot.id); let canceled = 0, saved = 0;
    f.client.executionCancel = async () => { canceled++; return { ok: true }; };
    const task = { id: 'save_failed_task', botId: f.bot.id, remoteExecution: d };
    await assert.rejects(f.bridge.run(task, { save() { if (++saved === 2) throw Error('磁盘失败'); } }), /磁盘失败/);
    assert.strictEqual(canceled, 1); assert.strictEqual(task.remoteCancelPending, true); assert.strictEqual(f.bridge.proxies.size, 0);
  });
  await check('重连先取消离线已取消、中断和提交结果不确定的任务，再开放审批', async f => {
    await f.bridge.connect(); const d = f.bridge.plan(f.bot.id); await f.bridge.disconnect();
    const stale = ['canceled', 'interrupted', 'failed'].map((status, index) => ({ id: 'proxy_' + index, botId: f.bot.id,
      executorKind: 'remote', remoteExecution: d, status, remoteCancelPending: true }));
    f.bridge.getTasks = () => stale; const order = [];
    f.client.executionTasks = async () => ({ ok: true, tasks: stale.map((task, i) => ({ id: 'node_' + i, requestId: task.id, status: 'running', hostId: d.hostId, botId: f.bot.id })) });
    f.client.executionCancel = async id => { order.push(id); assert.strictEqual(f.bridge.status().connected, false); return { ok: true }; };
    await f.bridge.connect(); assert.deepStrictEqual(order, ['node_0', 'node_1', 'node_2']);
    assert(stale.every(task => task.remoteCancelPending === false)); assert.strictEqual(f.count(), 0);
  });
  await check('旧屏幕列表响应不能关闭重连后的新会话', async f => {
    await f.bridge.connect(); let finish;
    f.client.executionScreens = () => new Promise(resolve => { finish = resolve; });
    const pending = f.bridge.screens(); await f.bridge.connect();
    finish({ ok: false, message: '旧请求失效' }); await assert.rejects(pending, /连接已变化/);
    assert.strictEqual(f.bridge.status().connected, true);
  });
  await check('有次数上限或页面条件的主脑任务跨节点在入队前拒绝', async f => {
    const fs = require('fs'), vm = require('vm'), path = require('path');
    const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
    const start = source.indexOf('function dispatchRemote('), end = source.indexOf('\nasync function workbenchScreenList', start);
    await f.bridge.connect(); const parent = { botId: 'brain', runIds: ['brain_run'], contract: { rules: [{ screenBotId: 'brain', limits: { click: 1 } }], postconditions: [] } };
    let queued = 0;
    const dispatch = vm.runInNewContext(source.slice(start, end) + '\ndispatchRemote', { assertExecutionOpen() {}, remoteExecution: f.bridge,
      tasksLib: require('../src/tasks'), desktopArtifactRequest: require('../src/desktop-artifact-request').desktopArtifactRequest, contractForDispatch: require('../src/action-contract').contractForDispatch,
      actionLedger: { inspect: () => parent }, board: { enqueue: () => queued++ } });
    const ctx = { runId: 'brain_run', actionTaskId: 'brain_action', approvalId: 'approved' };
    for (const contract of [{ rules: parent.contract.rules, postconditions: [] }, { rules: [], postconditions: [{ kind: 'text-includes' }] }]) {
      parent.contract = contract;
      assert.throws(() => dispatch(f.bot, { instruction: '只读取标题', mode: 'browser' }, ctx, { id: 'brain' }), error => error.code === 'REMOTE_BUDGET_NOT_SUPPORTED');
    }
    assert.strictEqual(queued, 0); assert.strictEqual(f.count(), 0);
  });
  await check('历史裁剪保留离线取消和提交不确定记录，核查后才允许归档', async f => {
    const { pruneTasks } = require('../src/tasks');
    const pending = { id: 'pending_cancel', botId: f.bot.id, status: 'canceled', remoteCancelPending: true, createdAt: 1 };
    const unknown = { id: 'unknown_submit', botId: f.bot.id, status: 'failed', remoteSubmission: 'unknown', createdAt: 2 };
    const ended = Array.from({ length: 40 }, (_, i) => ({ id: 'ended_' + i, botId: f.bot.id, status: 'done', createdAt: i + 10 }));
    assert(pruneTasks([pending, unknown, ...ended], 30).some(t => t.id === pending.id));
    assert(pruneTasks([pending, unknown, ...ended], 30).some(t => t.id === unknown.id));
    pending.remoteCancelPending = false; unknown.remoteSubmission = 'reconciled';
    assert(!pruneTasks([pending, unknown, ...ended], 30).some(t => [pending.id, unknown.id].includes(t.id)));
  });
  await check('真实 HTTP 轮询将无本机代理的外部审批交给现有审批接口，保留真实来源且只发送一次', async f => {
    const approval = externalApproval(f), requests = [];
    let pending = true;
    const server = http.createServer(async (req, res) => {
      const reply = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
      try {
        if (req.headers.authorization !== 'Bearer owned-http-fixture') return reply(401, { ok: false, message: 'unauthorized' });
        const url = new URL(req.url, 'http://127.0.0.1'), chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined;
        requests.push({ method: req.method, path: url.pathname, body });
        if (req.method === 'GET' && url.pathname.endsWith('/describe')) return reply(200, { ok: true, available: true,
          host: f.host, screenDriver: { id: 'chromium-browser' }, bots: [{ id: f.bot.id, plan: f.plan }] });
        if (req.method === 'POST' && url.pathname.endsWith('/session/open')) return reply(200, { ok: true, sessionId: approval.sessionId });
        if (req.method === 'POST' && /\/session\/(heartbeat|close)$/.test(url.pathname)) {
          assert.strictEqual(body.sessionId, approval.sessionId); return reply(200, { ok: true });
        }
        if (req.method === 'GET' && url.pathname.endsWith('/events')) return reply(200, { ok: true, cursor: 1,
          events: Number(url.searchParams.get('after')) < 1 ? [{ channel: 'tool:approval', payload: approval }] : [],
          approvals: pending ? [approval] : [] });
        if (req.method === 'GET' && url.pathname.endsWith('/tasks')) return reply(200, { ok: true, tasks: [] });
        if (req.method === 'POST' && url.pathname.endsWith('/approvals')) {
          assert.deepStrictEqual(body, { sessionId: approval.sessionId, id: approval.id, decision: 'approve' });
          pending = false; return reply(200, { ok: true });
        }
        reply(404, { ok: false, message: 'unexpected fixture route' });
      } catch (error) { reply(500, { ok: false, message: error.message }); }
    });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    try {
      const client = new NodeClient({ url: 'http://127.0.0.1:' + server.address().port, token: 'owned-http-fixture', fetch });
      const unauthorized = new NodeClient({ url: client.url, token: 'wrong-owned-token', fetch });
      assert.strictEqual((await unauthorized.executionDescribe()).ok, false);
      f.bridge.getClient = () => client;
      f.bridge.getBotHost = id => id === f.bot.id ? f.host.id : '';
      await f.bridge.connect();
      const forwarded = f.forwarded.filter(event => event.channel === 'tool:approval');
      assert.strictEqual(forwarded.length, 1); assert.strictEqual(f.bridge.proxies.size, 0);
      assert.deepStrictEqual(forwarded[0].payload, { ...approval, remote: true, nodeExternalApproval: true,
        remoteTaskId: approval.taskId, remoteRunId: approval.runId });
      await f.bridge._poll(); assert.strictEqual(f.forwarded.filter(event => event.channel === 'tool:approval').length, 1);
      assert.strictEqual((await f.bridge.approve(approval.id, true)).ok, true);
      assert.strictEqual((await f.bridge.approve(approval.id, true)).ok, false);
      assert.strictEqual(requests.filter(request => request.path.endsWith('/approvals')).length, 1);
      assert.strictEqual(f.bridge.approvals.size, 0); assert.strictEqual(f.count(), 0);
    } finally {
      await f.bridge.disconnect();
      server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    }
  });
  await check('外部主脑的浏览器委派审批保留 ext 父身份，接收 Bot 也必须属于当前节点', async f => {
    const worker = { id: 'node_worker', plan: { ...f.plan, botId: 'node_worker' } };
    bindExternalNode(f, [{ id: f.bot.id, plan: f.plan }, worker]);
    const approval = externalApproval(f, { id: 'external_dispatch', botId: worker.id, kind: 'delegation', name: 'tasks_dispatch',
      taskId: 'ext_owned_request', sourceTaskId: 'ext_owned_request', runId: 'ext_owned_request',
      args: { botId: worker.id, mode: 'browser', instruction: '读取本 Bot 的页面' } });
    f.events.push({ channel: 'tool:approval', payload: approval });
    await f.bridge.connect();
    assert.strictEqual(f.bridge.approvals.size, 1); assert.strictEqual(f.bridge.proxies.size, 0);
    assert.strictEqual(f.forwarded[0].payload.remoteTaskId, 'ext_owned_request');
    assert.strictEqual(f.forwarded[0].payload.parentRunId, 'ext_owned_request');
    assert.strictEqual((await f.bridge.approve(approval.id, false)).ok, true);
    assert.deepStrictEqual(f.calls, [['session_fixture', approval.id, false]]);
  });
  await check('首次 screen_open 使用真实未建屏状态，省略 revision 的审批仍可转发与批准', async f => {
    bindExternalNode(f);
    const manager = new ScreenManager({ createWindow() { throw new Error('审批阶段不应创建屏幕'); } });
    const screen = manager.status(f.bot.id);
    assert.strictEqual(screen.running, false); assert.strictEqual(screen.generation, 0);
    assert.strictEqual(Object.hasOwn(screen, 'inputRevision'), false);
    const approval = JSON.parse(JSON.stringify(externalApproval(f, { kind: 'screen', name: 'screen_open',
      args: { botId: f.bot.id, url: 'https://owned.test/first-screen' }, screenId: screen.screenId,
      generation: screen.generation, inputRevision: screen.inputRevision })));
    assert.strictEqual(Object.hasOwn(approval, 'inputRevision'), false);
    f.client.executionEvents = async () => ({ ok: true, cursor: 1,
      events: [{ channel: 'tool:approval', payload: approval }], approvals: [approval] });
    await f.bridge.connect();
    assert.strictEqual(f.forwarded.length, 1); assert.strictEqual(f.forwarded[0].channel, 'tool:approval');
    assert.strictEqual(f.forwarded[0].payload.remoteTaskId, approval.taskId);
    assert.strictEqual(f.forwarded[0].payload.generation, 0);
    assert.strictEqual(Object.hasOwn(f.forwarded[0].payload, 'inputRevision'), false);
    assert.strictEqual(f.bridge.proxies.size, 0); assert.strictEqual(manager.sessions.size, 0);
    assert.strictEqual((await f.bridge.approve(approval.id, true)).ok, true);
    assert.deepStrictEqual(f.calls, [['session_fixture', approval.id, true]]);
  });
  await check('仅 screen_open 可缺省 revision；已有屏幕动作缺省或导航提供非法 revision 均拒绝', async f => {
    bindExternalNode(f);
    const invalid = ['screen_click', 'screen_type', 'screen_key', 'screen_scroll', 'screen_capture'].map((name, i) =>
      externalApproval(f, { id: 'missing_revision_' + i, name, inputRevision: undefined }));
    invalid.push(...[null, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '0'].map((inputRevision, i) =>
      externalApproval(f, { id: 'invalid_open_revision_' + i, name: 'screen_open', inputRevision })));
    f.client.executionEvents = async () => ({ ok: true, events: invalid.map(payload => ({ channel: 'tool:approval', payload })), approvals: invalid });
    await f.bridge.connect();
    assert.strictEqual(f.forwarded.length, 0); assert.strictEqual(f.bridge.approvals.size, 0); assert.strictEqual(f.calls.length, 0);
  });
  await check('无代理审批拒绝未知、未绑定、异地 Bot 以及旧会话和伪造来源字段', async f => {
    const known = [{ id: f.bot.id, plan: f.plan }, { id: 'unbound_bot', plan: f.plan }, { id: 'foreign_bot', plan: f.plan }];
    bindExternalNode(f, known);
    f.bridge.getBotHost = id => id === f.bot.id ? f.host.id : id === 'foreign_bot' ? 'local_foreign_host' : '';
    const invalid = [
      ['unknown_bot', { botId: 'unknown_bot', args: { botId: 'unknown_bot' } }],
      ['unbound_bot', { botId: 'unbound_bot', args: { botId: 'unbound_bot' } }],
      ['foreign_bot', { botId: 'foreign_bot', args: { botId: 'foreign_bot' } }],
      ['foreign_host', { hostId: 'local_foreign_host' }], ['missing_host', { hostId: undefined }],
      ['old_session', { sessionId: 'session_old' }], ['missing_session', { sessionId: undefined }],
      ['wrong_driver', { screenDriverId: 'foreign_driver' }], ['missing_driver', { screenDriverId: undefined }],
      ['mismatched_source', { sourceTaskId: 'arbitrary_unknown_task' }], ['missing_task', { taskId: undefined }],
      ['bad_task', { taskId: 'bad task', sourceTaskId: 'bad task' }], ['bad_run', { runId: 'bad run' }],
      ['bad_approval', { id: 'bad approval' }], ['no_external_source', { externalRequestId: undefined }],
      ['empty_external_source', { externalRequestId: 'ext_', parentRunId: 'ext_' }],
      ['wrong_parent', { parentRunId: 'ext_foreign_request' }], ['bad_parent_task', { parentTaskId: 'bad parent' }],
      ['bad_dispatch_approval', { dispatchApprovalId: 'bad approval' }],
      ['forged_remote_task', { remoteTaskId: 'forged_task', externalRequestId: undefined, nodeExternalApproval: true }],
      ['wrong_screen_bot', { args: { botId: 'foreign_bot' } }], ['unknown_tool', { name: 'shell_exec' }],
      ['bad_screen', { screenId: 'screen bad' }], ['bad_generation', { generation: -1 }],
      ['bad_revision', { inputRevision: 1.5 }], ['input_with_parent_task', { taskId: 'ext_owned_request', sourceTaskId: 'ext_owned_request' }]
    ].map(([label, change]) => externalApproval(f, { id: 'reject_' + label, ...change }));
    f.events.push(...invalid.map(payload => ({ channel: 'tool:approval', payload })));
    f.client.executionEvents = async () => ({ ok: true, cursor: 30, events: f.events, approvals: invalid });
    await f.bridge.connect();
    assert.strictEqual(f.forwarded.length, 0); assert.strictEqual(f.bridge.approvals.size, 0); assert.strictEqual(f.bridge.proxies.size, 0);
    for (const approval of invalid) assert.strictEqual((await f.bridge.approve(approval.id, true)).ok, false);
    assert.strictEqual(f.calls.length, 0);
  });
  await check('外部委派审批拒绝不属于当前 host 或 driver 的目标和伪造 worker 来源', async f => {
    const known = [{ id: f.bot.id, plan: f.plan }, { id: 'unbound_worker', plan: f.plan },
      { id: 'foreign_worker', plan: f.plan }, { id: 'wrong_driver_worker', plan: { ...f.plan, screenDriverId: 'other_driver' } }];
    bindExternalNode(f, known);
    f.bridge.getBotHost = id => id === 'foreign_worker' ? 'local_foreign_host' : id === 'unbound_worker' ? '' : f.host.id;
    const base = { name: 'tasks_dispatch', taskId: 'ext_owned_request', sourceTaskId: 'ext_owned_request', runId: 'ext_owned_request' };
    const invalid = ['unknown_worker', 'unbound_worker', 'foreign_worker', 'wrong_driver_worker'].map((botId, i) =>
      externalApproval(f, { ...base, id: 'reject_dispatch_' + i, args: { mode: 'browser', botId } }));
    invalid.push(externalApproval(f, { ...base, id: 'reject_text_dispatch', args: { mode: 'text', botId: f.bot.id } }),
      externalApproval(f, { ...base, id: 'reject_fake_dispatch_task', taskId: 'unknown_worker_task', sourceTaskId: 'unknown_worker_task', args: { mode: 'browser', botId: f.bot.id } }),
      externalApproval(f, { ...base, id: 'reject_fake_dispatch_run', runId: 'unknown_parent_run', args: { mode: 'browser', botId: f.bot.id } }));
    f.client.executionEvents = async () => ({ ok: true, events: invalid.map(payload => ({ channel: 'tool:approval', payload })), approvals: invalid });
    await f.bridge.connect(); assert.strictEqual(f.forwarded.length, 0); assert.strictEqual(f.bridge.approvals.size, 0); assert.strictEqual(f.calls.length, 0);
  });
  await check('外部审批确认前再次检查 Bot 绑定，解绑或委派目标变化均不发送批准', async f => {
    bindExternalNode(f, [{ id: f.bot.id, plan: f.plan }, { id: 'node_worker', plan: f.plan }]);
    const input = externalApproval(f), dispatch = externalApproval(f, { id: 'external_dispatch', name: 'tasks_dispatch',
      taskId: 'ext_owned_request', sourceTaskId: 'ext_owned_request', runId: 'ext_owned_request', args: { mode: 'browser', botId: 'node_worker' } });
    f.events.push({ channel: 'tool:approval', payload: input }, { channel: 'tool:approval', payload: dispatch });
    await f.bridge.connect(); assert.strictEqual(f.bridge.approvals.size, 2);
    f.bridge.getBotHost = () => '';
    assert.strictEqual((await f.bridge.approve(input.id, true)).code, 'REMOTE_APPROVAL_SCOPE_CHANGED');
    f.bridge.getBotHost = id => id === f.bot.id ? f.host.id : 'local_other';
    assert.strictEqual((await f.bridge.approve(dispatch.id, true)).code, 'REMOTE_APPROVAL_SCOPE_CHANGED');
    assert.strictEqual(f.calls.length, 0); assert.strictEqual(f.bridge.approvals.size, 0);
    assert.strictEqual(f.forwarded.filter(event => event.payload.type === 'approval-resolved' && event.payload.ok === false).length, 2);
  });
  await check('轮询期间令牌改变后拒绝旧连接审批，不把响应归到新连接', async f => {
    bindExternalNode(f); await f.bridge.connect();
    let finish;
    f.client.executionEvents = () => new Promise(resolve => { finish = resolve; });
    const pending = f.bridge._poll();
    f.client.token = 'rotated-fixture';
    finish({ ok: true, events: [{ channel: 'tool:approval', payload: externalApproval(f) }] });
    await assert.rejects(pending, error => error.code === 'REMOTE_DISCONNECTED');
    assert.strictEqual(f.forwarded.length, 0); assert.strictEqual(f.bridge.approvals.size, 0); assert.strictEqual(f.calls.length, 0);
  });
  await check('事件重置用当前快照对账，清理旧审批且不回放过时控制事件', async f => {
    bindExternalNode(f); await f.bridge.connect();
    f.bridge.approvals.set('stale', externalApproval(f, { id: 'stale' }));
    f.client.executionEvents = async () => ({ ok: true, cursor: 40, reset: true, approvals: [],
      events: [{ channel: 'tool:approval', payload: externalApproval(f) },
        { channel: 'tool:event', payload: { botId: f.bot.id, type: 'started' } }],
      snapshot: { cursor: 40, tasks: [{ id: 'owned_task', botId: f.bot.id, hostId: f.host.id, status: 'done', output: 'current result' },
        { id: 'foreign_task', botId: f.bot.id, hostId: 'local_other', status: 'running' }],
      screens: [{ botId: f.bot.id, hostId: f.host.id, owner: 'user' }, { botId: 'unknown_bot', hostId: f.host.id }] } });
    await f.bridge._poll();
    assert.strictEqual(f.bridge.connection.cursor, 40); assert.strictEqual(f.bridge.approvals.size, 0);
    assert.strictEqual(f.forwarded.filter(event => event.channel === 'tool:approval').length, 0);
    assert.strictEqual(f.forwarded.filter(event => event.payload.type === 'started').length, 0);
    assert.strictEqual(f.forwarded.filter(event => event.payload.id === 'stale' && event.payload.type === 'approval-resolved').length, 1);
    const snapshot = f.forwarded.find(event => event.channel === 'execution:reset').payload;
    assert.deepStrictEqual(snapshot.tasks.map(task => task.id), ['owned_task']);
    assert.strictEqual(snapshot.tasks[0].output, 'current result');
    assert.deepStrictEqual(f.forwarded.find(event => event.channel === 'screen:update').payload.screens.map(screen => screen.botId), [f.bot.id]);
    assert.strictEqual(f.count(), 0); assert.strictEqual(f.calls.length, 0);
  });
  await check('旧节点reset会查询任务和屏幕，超前游标可回到节点当前游标', async f => {
    await f.bridge.connect(); f.bridge.connection.cursor = 100;
    let tasks = 0, screens = 0;
    f.client.executionEvents = async () => ({ ok: true, cursor: 3, reset: true, events: [], approvals: [] });
    f.client.executionTasks = async () => { tasks++; return { ok: true, tasks: [] }; };
    f.client.executionScreens = async () => { screens++; return { ok: true, screens: [] }; };
    await f.bridge._poll();
    assert.strictEqual(tasks, 1); assert.strictEqual(screens, 1); assert.strictEqual(f.bridge.connection.cursor, 3);
    assert.strictEqual(f.count(), 0); assert.strictEqual(f.calls.length, 0);
  });
  await check('快照查询迟到后若令牌改变，不更新屏幕和审批', async f => {
    await f.bridge.connect();
    let finish;
    f.client.executionEvents = async () => ({ ok: true, cursor: 40, reset: true, events: [], approvals: [] });
    f.client.executionTasks = () => new Promise(resolve => { finish = resolve; });
    f.client.executionScreens = async () => ({ ok: true, screens: [{ botId: f.bot.id }] });
    const pending = f.bridge._poll();
    await new Promise(resolve => setImmediate(resolve));
    f.client.token = 'rotated_during_snapshot'; finish({ ok: true, tasks: [] });
    await assert.rejects(pending, error => error.code === 'REMOTE_DISCONNECTED');
    assert.strictEqual(f.forwarded.length, 0); assert.strictEqual(f.bridge.approvals.size, 0);
  });
  await check('拒绝游标不一致的快照，不消费事件或恢复审批', async f => {
    await f.bridge.connect();
    f.client.executionEvents = async () => ({ ok: true, cursor: 40, reset: true, events: [],
      approvals: [externalApproval(f)], snapshot: { cursor: 39, tasks: [], screens: [] } });
    await assert.rejects(f.bridge._poll(), error => error.code === 'REMOTE_SNAPSHOT_INVALID');
    assert.strictEqual(f.bridge.connection.cursor, 20); assert.strictEqual(f.forwarded.length, 0);
    assert.strictEqual(f.bridge.approvals.size, 0); assert.strictEqual(f.calls.length, 0);
  });
  await check('快照任务ID与旧节点代理碰撞时，不改写旧本机任务身份', async f => {
    await f.bridge.connect();
    f.bridge.proxies.set('colliding_remote_id', { id: 'local_old_task', botId: f.bot.id,
      remoteExecution: { hostId: 'local_other_host', connectionKey: f.bridge.connection.key } });
    f.client.executionEvents = async () => ({ ok: true, cursor: 40, reset: true, events: [], approvals: [],
      snapshot: { cursor: 40, tasks: [{ id: 'colliding_remote_id', botId: f.bot.id, hostId: f.host.id, status: 'done' }], screens: [] } });
    await f.bridge._poll();
    const task = f.forwarded.find(event => event.channel === 'execution:reset').payload.tasks[0];
    assert.strictEqual(task.id, 'colliding_remote_id'); assert.strictEqual(task.remoteTaskId, 'colliding_remote_id');
    assert.strictEqual(task.sourceTaskId, undefined); assert.strictEqual(f.count(), 0);
  });
  await check('首次连接只读恢复当前任务并携带连接epoch，未变更时不重复查询', async f => {
    bindExternalNode(f); let reads = 0;
    f.client.executionTasks = async () => { reads++; return { ok: true, tasks: [
      { id: 'restored_task', botId: f.bot.id, hostId: f.host.id, status: 'running', output: 'current task text' },
      { id: 'foreign_task', botId: f.bot.id, hostId: 'local_other', status: 'done' },
      { id: 'unknown_bot_task', botId: 'unknown', hostId: f.host.id, status: 'done' }
    ] }; };
    const status = await f.bridge.connect();
    assert(Number.isSafeInteger(status.epoch) && status.epoch > 0);
    const snapshot = f.forwarded.find(event => event.channel === 'execution:tasks').payload;
    assert.strictEqual(snapshot.epoch, status.epoch); assert.strictEqual(snapshot.hostId, f.host.id);
    assert.strictEqual(snapshot.cursor, 20); assert.deepStrictEqual(snapshot.tasks.map(task => task.id), ['restored_task']);
    assert.strictEqual(snapshot.tasks[0].remoteTaskId, 'restored_task');
    await f.bridge._poll(); assert.strictEqual(reads, 1);
    assert.strictEqual(f.count(), 0); assert.strictEqual(f.calls.length, 0);
  });
  await check('一批任务metadata只触发一次完整读取，不伪造结果或清有效审批', async f => {
    bindExternalNode(f); let reads = 0;
    f.client.executionTasks = async () => { reads++; return { ok: true, tasks: [
      { id: 'actual_task', botId: f.bot.id, hostId: f.host.id, status: 'running', output: 'authoritative endpoint result' }
    ] }; };
    await f.bridge.connect(); f.forwarded.length = 0;
    const approval = externalApproval(f, { id: 'still_valid_approval' });
    f.bridge.approvals.set(approval.id, approval);
    f.events.push(...[1, 2, 3].map(index => ({ channel: 'task:update', payload: { task: {
      id: 'metadata_only_' + index, botId: f.bot.id, hostId: f.host.id, status: 'done', output: 'forged metadata result'
    } } })));
    await f.bridge._poll();
    assert.strictEqual(reads, 2, 'one additional GET for the batch');
    const snapshots = f.forwarded.filter(event => event.channel === 'execution:tasks');
    assert.strictEqual(snapshots.length, 1);
    assert.strictEqual(snapshots[0].payload.tasks[0].output, 'authoritative endpoint result');
    assert.deepStrictEqual(snapshots[0].payload.tasks.map(task => task.id), ['actual_task']);
    assert.strictEqual(f.bridge.approvals.get(approval.id), approval);
    assert.strictEqual(f.forwarded.some(event => event.channel === 'task:update' || event.payload.type === 'approval-resolved'), false);
    assert.strictEqual(f.count(), 0); assert.strictEqual(f.calls.length, 0);
  });
  await check('无任务事件的旧节点以有界间隔刷新，空列表也替换旧视图', async f => {
    bindExternalNode(f); let reads = 0;
    f.client.executionTasks = async () => ({ ok: true, tasks: ++reads === 1 ? [
      { id: 'gone_task', botId: f.bot.id, hostId: f.host.id, status: 'done' }
    ] : [] });
    await f.bridge.connect(); await f.bridge._poll(); assert.strictEqual(reads, 1);
    f.bridge.connection.taskSnapshotAt -= 15001;
    await f.bridge._poll(); assert.strictEqual(reads, 2);
    const snapshots = f.forwarded.filter(event => event.channel === 'execution:tasks');
    assert.strictEqual(snapshots.length, 2); assert.deepStrictEqual(snapshots[1].payload.tasks, []);
    assert.strictEqual(f.count(), 0); assert.strictEqual(f.calls.length, 0);
  });
  await check('历史reset自带任务时不重复读取任务接口，仍清理过期审批', async f => {
    bindExternalNode(f); let reads = 0;
    f.client.executionTasks = async () => { reads++; throw Error('must reuse the embedded snapshot'); };
    f.client.executionEvents = async () => ({ ok: true, cursor: 44, reset: true, events: [], approvals: [],
      snapshot: { cursor: 44, tasks: [{ id: 'embedded_task', botId: f.bot.id, hostId: f.host.id, status: 'done' }], screens: [] } });
    await f.bridge.connect();
    const reset = f.forwarded.find(event => event.channel === 'execution:reset').payload;
    assert.strictEqual(reads, 0); assert.strictEqual(reset.epoch, f.bridge.status().epoch);
    assert.deepStrictEqual(reset.tasks.map(task => task.id), ['embedded_task']);
    assert.strictEqual(f.forwarded.some(event => event.channel === 'execution:tasks'), false);
    assert.strictEqual(f.count(), 0);
  });
  await check('普通任务读取迟到时令牌改变则拒绝旧数据，未发布任务快照', async f => {
    bindExternalNode(f); await f.bridge.connect();
    let finish;
    f.client.executionTasks = () => new Promise(resolve => { finish = resolve; });
    const pending = f.bridge._poll(); await new Promise(resolve => setImmediate(resolve));
    f.client.token = 'rotated_during_task_read';
    finish({ ok: true, tasks: [{ id: 'stale_task', botId: f.bot.id, hostId: f.host.id, status: 'done' }] });
    await assert.rejects(pending, error => error.code === 'REMOTE_DISCONNECTED');
    assert.strictEqual(f.forwarded.length, 0); assert.strictEqual(f.count(), 0);
  });
  await check('普通任务读取后重新核对当前Bot绑定，重绑定的旧数据不进入视图', async f => {
    bindExternalNode(f); await f.bridge.connect();
    let finish;
    f.client.executionTasks = () => new Promise(resolve => { finish = resolve; });
    const pending = f.bridge._poll(); await new Promise(resolve => setImmediate(resolve));
    f.bridge.getBotHost = () => 'local_rebound_host';
    finish({ ok: true, tasks: [{ id: 'rebound_task', botId: f.bot.id, hostId: f.host.id, status: 'done', output: 'old host text' }] });
    await pending;
    const snapshot = f.forwarded.find(event => event.channel === 'execution:tasks').payload;
    assert.deepStrictEqual(snapshot.tasks, []); assert.strictEqual(f.count(), 0); assert.strictEqual(f.calls.length, 0);
  });
  await check('旧读取不阻塞重连首次快照，旧finally也不能解除新连接的轮询锁', async f => {
    bindExternalNode(f); await f.bridge.connect();
    let finishOld;
    f.client.executionTasks = () => new Promise(resolve => { finishOld = resolve; });
    const oldPoll = f.bridge._poll(); await new Promise(resolve => setImmediate(resolve));
    const oldEpoch = f.bridge.status().epoch;
    let newReads = 0;
    f.client.executionTasks = async () => { newReads++; return { ok: true, tasks: [
      { id: 'new_connection_task', botId: f.bot.id, hostId: f.host.id, status: 'running' }
    ] }; };
    await f.bridge.connect();
    assert.strictEqual(newReads, 1, 'new connection bootstraps while old read is unresolved');
    const current = f.bridge.connection; assert(current.epoch > oldEpoch);
    let finishNew;
    f.client.executionTasks = () => new Promise(resolve => { newReads++; finishNew = resolve; });
    f.events.push({ channel: 'task:update', payload: { task: { id: 'metadata' } } });
    const newPoll = f.bridge._poll(); await new Promise(resolve => setImmediate(resolve));
    finishOld({ ok: true, tasks: [{ id: 'old_connection_task', botId: f.bot.id, hostId: f.host.id, status: 'done' }] });
    await assert.rejects(oldPoll, error => error.code === 'REMOTE_TARGET_MISMATCH');
    assert.strictEqual(f.bridge.busy, current);
    await f.bridge._poll(); assert.strictEqual(newReads, 2, 'new in-flight poll remains deduplicated');
    finishNew({ ok: true, tasks: [] }); await newPoll;
    assert.strictEqual(f.bridge.busy, null);
    const tasks = f.forwarded.filter(event => event.channel === 'execution:tasks');
    assert(tasks.every(event => event.payload.epoch === current.epoch));
    assert.strictEqual(tasks.some(event => event.payload.tasks.some(task => task.id === 'old_connection_task')), false);
    assert.strictEqual(f.count(), 0); assert.strictEqual(f.calls.length, 0);
  });
  await check('普通任务读取返回残缺列表时拒绝，不把残缺值当成空快照', async f => {
    bindExternalNode(f); await f.bridge.connect();
    f.client.executionTasks = async () => ({ ok: true });
    await assert.rejects(f.bridge._poll(), error => error.code === 'REMOTE_SNAPSHOT_REQUIRED');
    assert.strictEqual(f.forwarded.length, 0); assert.strictEqual(f.count(), 0);
  });
  return results;
}
module.exports = { run };
if (require.main === module) run().then(results => { console.log(results.join('\n')); process.exitCode = results.some(s => s.startsWith('FAIL')) ? 1 : 0; });
