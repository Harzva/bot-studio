'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { NodeRuntime } = require('../node/runtime');
const { ExternalExecutor } = require('../src/external-executor');
const { ScreenManager } = require('../src/screen');
const { BrowserScreenDriver } = require('../src/screen-driver');
const { pngImage } = require('../src/node-browser-window');

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(test, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { const value = await test(); if (value) return value; await delay(10); }
  throw new Error('external browser fixture timed out');
}
const tool = (name, args, id = name) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const tools = (...calls) => ({ content: '', tool_calls: calls });
const text = content => ({ content });
const toolResults = request => request.messages.filter(message => message.role === 'tool').map(message => JSON.parse(message.content));
const browserRequest = botId => ({ botId, title: '读取页面', instruction: '打开 https://example.test 并报告当前页面标题', mode: 'browser' });
const parent = (runId = 'ext_owned_a', callId = 'dispatch_browser') => ({ runId, callId, botId: 'brain', bindingId: 'binding_owned' });
function fakeScreens(home) {
  const windows = new Map();
  const png = Buffer.alloc(24); Buffer.from([137,80,78,71,13,10,26,10]).copy(png); png.writeUInt32BE(1280,16); png.writeUInt32BE(820,20);
  const manager = new ScreenManager({ dir: home, postInputFrameWaitMs: 1, createWindow(id) {
    let url = ''; const wc = new EventEmitter(), win = new EventEmitter(), image = pngImage(png);
    Object.assign(wc, { getURL: () => url, getTitle: () => 'owned page', capturePage: async () => image,
      sendInputEvent: () => { win.inputs++; }, insertText: async () => { win.inputs++; },
      invalidate: () => wc.emit('paint', {}, image), executeJavaScript: async () => undefined,
      stop: () => {}, setWindowOpenHandler: () => {}, session: new EventEmitter() });
    Object.assign(win, { webContents: wc, inputs: 0, navigations: 0, loadURL: async next => { url = next; win.navigations++; },
      isDestroyed: () => !!win.closed, destroy: () => { win.closed = true; win.emit('closed'); }, hide: () => {}, show: () => {} });
    windows.set(id, win); return win;
  } });
  return { screens: new BrowserScreenDriver({ manager }), windows };
}
async function fixture(options = {}) {
  const home = options.home || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-external-browser-'));
  const runtime = new NodeRuntime({ home, startChannels: false });
  const bots = ['brain', 'research', 'writer'].map(id => ({ id, name: id, providerId: 'owned', model: id + '-model',
    harness: 'legacy', toolsEnabled: true, executionLocation: 'node', persona: '职责：' + id,
    messages: [{ role: 'user', text: 'PRIVATE_LOCAL_CHAT_' + id }], summary: { text: 'PRIVATE_SUMMARY_' + id },
    memory: { profile: 'PRIVATE_MEMORY_' + id, journal: [] }, files: [{ name: 'secret', content: 'PRIVATE_FILE_' + id }],
    skills: [{ name: 'PRIVATE_SKILL_' + id, content: 'private script' }] }));
  runtime.replaceState({ bots, primaryBotId: 'brain', shared: { files: [], skills: [] } });
  runtime.config.upsertProfile({ id: 'owned', name: 'fixture', apiKey: 'owned-secret-fixture', baseUrl: 'http://127.0.0.1:9/v1', model: 'brain-model' });
  const fake = fakeScreens(home), calls = [];
  let respond = () => text('尚未执行');
  const model = { chatOnce: async request => { calls.push(request); return respond(request); } };
  const execution = runtime.enableExecution({ screens: fake.screens, llm: model,
    ...(options.runAgentTask ? { runAgentTask: options.runAgentTask } : {}) });
  const executor = new ExternalExecutor({ runtime, llm: model });
  const f = { home, runtime, bots, execution, executor, calls, fake, sessionId: '',
    respond: fn => { respond = fn; },
    connect: () => { const session = execution.openSession({ clientId: 'desktop_owned' }); f.sessionId = session.sessionId; return session; },
    execute: (input = {}) => executor.execute({ id: 'ext_owned_a', botId: 'brain', bindingId: 'binding_owned',
      messages: [{ role: 'user', text: '请读取页面并报告真实结果' }], allowBrowserDelegation: true, ...input }),
    stop: async (remove = true) => { executor.close(); await execution.close();
      await until(() => executor.board.live.size === 0 && execution.board.live.size === 0);
      if (remove) fs.rmSync(home, { recursive: true, force: true }); }
  };
  return f;
}
async function approval(f, request, p = parent(), decision = 'approve') {
  const pending = f.execution.approveDelegation(request, p);
  const event = await until(() => f.execution.pendingApprovals().find(event => event.kind === 'delegation' && event.parentRunId === p.runId));
  f.execution.decide({ sessionId: f.sessionId, id: event.id, decision });
  return pending;
}
function hanging(options) {
  return new Promise((resolve, reject) => {
    const stop = () => reject(Object.assign(new Error('stopped'), { code: 'ABORTED' }));
    options.signal.addEventListener('abort', stop, { once: true });
    if (options.signal.aborted) stop();
  });
}

async function run() {
  const output = [];
  const test = async (name, fn) => {
    try { await fn(); output.push('PASS | 外部浏览器：' + name); }
    catch (error) { output.push('FAIL | 外部浏览器：' + name + ' :: ' + error.stack); }
  };
  await test('没有桌面 lease 明确拒绝，不能暗中建立授权或队列', async () => {
    const f = await fixture();
    try {
      await assert.rejects(f.execution.approveDelegation(browserRequest('research'), parent()), { code: 'EXECUTION_SESSION_REQUIRED' });
      let step = 0; f.respond(() => step++ === 0 ? tools(tool('tasks_dispatch', browserRequest('research'))) : text('需要桌面授权连接。'));
      assert.match((await f.execute()).text, /需要桌面/);
      assert.equal(f.execution.session, null); assert.equal(f.execution.board.tasks.length, 0); assert.equal(f.fake.windows.size, 0);
    } finally { await f.stop(); }
  });
  await test('拒绝派单不会入队，工具循环保存拒绝且不虚构成功', async () => {
    const f = await fixture();
    try {
      f.connect(); let step = 0;
      f.respond(() => step++ === 0 ? tools(tool('tasks_dispatch', browserRequest('research'))) : text('用户拒绝，尚未执行。'));
      const run = f.execute(); const event = await until(() => f.execution.pendingApprovals()[0]);
      assert.equal(event.kind, 'delegation'); assert.equal(event.externalRequestId, 'ext_owned_a');
      assert.equal(event.parentRunId, event.externalRequestId); assert.equal(event.botId, 'research');
      assert.equal(f.execution.board.tasks.length, 0); assert.equal(f.fake.windows.size, 0);
      f.execution.decide({ sessionId: f.sessionId, id: event.id, decision: 'deny' });
      assert.match((await run).text, /尚未执行/); assert.equal(f.execution.board.tasks.length, 0);
      assert(f.executor.history.data.events.some(event => event.type === 'approval' && event.ok === false));
      assert(f.execution.history.data.events.some(event => event.kind === 'delegation' && event.name === 'tasks_dispatch' &&
        event.parentRunId === 'ext_owned_a' && event.externalRequestId === 'ext_owned_a' && event.bindingId === 'binding_owned' &&
        event.delegatorBotId === 'brain' && event.decision === 'denied'));
    } finally { await f.stop(); }
  });
  await test('真实工具循环批准派单后屏幕仍逐次审批，汇总真实输出且不带入桌面私有上下文', async () => {
    const f = await fixture();
    try {
      f.connect(); let brain = 0, worker = 0; const phases = [];
      f.respond(request => {
        if (request.model === 'research-model') return worker++ === 0
          ? tools(tool('screen_open', { botId: 'research', url: 'https://example.test' }, 'worker_open')) : text('真实读取：owned page');
        switch (brain++) {
          case 0: return tools(tool('bots_list', {}));
          case 1: {
            const listed = toolResults(request)[0].data;
            assert(listed.find(bot => bot.id === 'research').capabilities.includes('browser'));
            return tools(tool('tasks_dispatch', browserRequest('research'), 'dispatch_browser'));
          }
          case 2: return tools(tool('tasks_wait', { taskId: toolResults(request).find(result => result.data?.id)?.data.id, timeoutMs: 3000 }));
          default: return text('主脑汇总：' + toolResults(request).find(result => result.data?.conclusion)?.data.conclusion);
        }
      });
      const running = f.execute({ onProgress: event => phases.push(event.phase) });
      const dispatch = await until(() => f.execution.pendingApprovals().find(event => event.kind === 'delegation'));
      assert.equal(f.execution.board.tasks.length, 0);
      f.execution.decide({ sessionId: f.sessionId, id: dispatch.id, decision: 'approve' });
      const screen = await until(() => f.execution.pendingApprovals().find(event => event.kind === 'screen'));
      const task = f.execution.board.tasks[0];
      assert.equal(screen.externalRequestId, 'ext_owned_a'); assert.equal(screen.parentRunId, 'ext_owned_a');
      assert.equal(screen.taskId, task.id); assert.equal(screen.sourceTaskId, task.id); assert.equal(screen.runId, task.runId);
      assert.notEqual(screen.id, dispatch.id); assert.equal(f.fake.windows.size, 0);
      assert.equal(f.execution.decisions.get(dispatch.id).kind, 'delegation');
      f.execution.decide({ sessionId: f.sessionId, id: screen.id, decision: 'approve' });
      const result = await running;
      assert.match(result.text, /真实读取：owned page/); assert.equal(task.status, 'done');
      assert.equal(task.parentRunId, 'ext_owned_a'); assert.equal(task.delegatorBotId, 'brain');
      assert.equal(f.fake.windows.get('research').navigations, 1); assert(phases.includes('waiting-approval'));
      const prompts = JSON.stringify(f.calls.map(call => call.messages));
      for (const marker of ['PRIVATE_LOCAL_CHAT', 'PRIVATE_SUMMARY', 'PRIVATE_MEMORY', 'PRIVATE_FILE', 'PRIVATE_SKILL']) assert(!prompts.includes(marker), marker);
      const events = f.execution.events.filter(event => event.channel === 'tool:event' && event.payload.runId === task.id);
      assert(events.length > 0); assert(events.every(event => event.payload.externalRequestId === 'ext_owned_a' && event.payload.parentRunId === 'ext_owned_a'));
      assert(!fs.readFileSync(f.execution.file, 'utf8').includes('owned-secret-fixture'));
    } finally { await f.stop(); }
  });
  await test('审批绑定来源、接收 Bot 与配置，屏幕决定不能用来派单', async () => {
    const f = await fixture({ runAgentTask: hanging });
    try {
      f.connect(); const request = browserRequest('research'), p = parent(), decision = await approval(f, request, p);
      assert.throws(() => f.execution.submitDelegated({ ...request, title: '更换内容' }, p, { approvalId: decision.approvalId }), { code: 'APPROVAL_EXPIRED' });
      assert.throws(() => f.execution.submitDelegated(request, parent('ext_other'), { approvalId: decision.approvalId }), { code: 'APPROVAL_EXPIRED' });
      assert.throws(() => f.execution.submitDelegated(browserRequest('writer'), p, { approvalId: decision.approvalId }), { code: 'APPROVAL_EXPIRED' });
      f.execution.decisions.set('screen-decision', { kind: 'screen', sessionId: f.sessionId, digest: f.execution.decisions.get(decision.approvalId).digest,
        parentRunId: p.runId, decision: { ok: true }, consumed: false });
      assert.throws(() => f.execution.submitDelegated(request, p, { approvalId: 'screen-decision' }), { code: 'APPROVAL_EXPIRED' });
      f.bots[1].model = 'changed-model';
      assert.throws(() => f.execution.submitDelegated(request, p, { approvalId: decision.approvalId }), { code: 'APPROVAL_EXPIRED' });
      assert.equal(f.execution.board.tasks.length, 0);
    } finally { await f.stop(); }
  });
  await test('文字与浏览器共用本轮两个子任务预算，列表合并且等待读取真实结论', async () => {
    const f = await fixture();
    try {
      f.connect(); let brain = 0, browser = 0;
      f.respond(request => {
        if (request.model === 'writer-model') return text('文字实际结果');
        if (request.model === 'research-model') return browser++ === 0
          ? tools(tool('screen_open', { botId: 'research', url: 'https://example.test' })) : text('浏览器实际结果');
        switch (brain++) {
          case 0: return tools(tool('tasks_dispatch', { botId: 'writer', title: '文字任务', instruction: '完成文字事实核查' }, 'text_child'),
            tool('tasks_dispatch', browserRequest('research'), 'browser_child'),
            tool('tasks_dispatch', { botId: 'writer', title: '超额任务', instruction: '不应执行第三个子任务' }, 'third_child'));
          case 1: return tools(tool('tasks_list', {}));
          case 2: {
            const listed = toolResults(request).find(result => Array.isArray(result.data))?.data;
            assert.equal(listed.length, 2); assert.deepEqual(new Set(listed.map(task => task.bot)), new Set(['research', 'writer']));
            return tools(...listed.map(task => tool('tasks_wait', { taskId: task.id, timeoutMs: 3000 }, 'wait_' + task.id)));
          }
          default: return text(toolResults(request).filter(result => result.data?.conclusion).map(result => result.data.conclusion).join('；'));
        }
      });
      const running = f.execute({ allowTextDelegation: true });
      const dispatch = await until(() => f.execution.pendingApprovals().find(event => event.kind === 'delegation'));
      f.execution.decide({ sessionId: f.sessionId, id: dispatch.id, decision: 'approve' });
      const screen = await until(() => f.execution.pendingApprovals().find(event => event.kind === 'screen'));
      f.execution.decide({ sessionId: f.sessionId, id: screen.id, decision: 'approve' });
      const result = await running; assert.match(result.text, /文字实际结果/); assert.match(result.text, /浏览器实际结果/);
      assert.equal(f.executor.board.tasks.length, 1); assert.equal(f.execution.board.tasks.length, 1);
      assert(f.executor.history.data.events.some(event => event.type === 'result' && event.code === 'EXTERNAL_DELEGATION_LIMIT'));
    } finally { await f.stop(); }
  });
  await test('两个外部会话的任务不可交叉读取或取消，失联后自己的取消仍有效', async () => {
    const f = await fixture({ runAgentTask: hanging });
    try {
      f.connect(); const a = parent(), b = parent('ext_owned_b'), ar = browserRequest('research'), br = browserRequest('writer');
      const ad = await approval(f, ar, a), bd = await approval(f, br, b);
      const at = f.execution.submitDelegated(ar, a, { approvalId: ad.approvalId }).task;
      const bt = f.execution.submitDelegated(br, b, { approvalId: bd.approvalId }).task;
      assert.throws(() => f.execution.delegatedTask(at.id, b.runId), { code: 'EXTERNAL_TASK_SCOPE_DENIED' });
      assert.throws(() => f.execution.cancelDelegated(bt.id, a.runId), { code: 'EXTERNAL_TASK_SCOPE_DENIED' });
      f.execution.closeSession({ sessionId: f.sessionId });
      assert.equal(f.execution.cancelDelegated(at.id, a.runId).task.status, 'canceled');
      assert.equal(f.execution.delegatedTask(bt.id, b.runId).task.status, 'running');
      f.execution.cancelDelegated(bt.id, b.runId);
      await until(() => f.execution.board.live.size === 0);
    } finally { await f.stop(); }
  });
  await test('同一可信调用持久去重，重启将未完成任务标中断并拒绝静默重跑', async () => {
    const f = await fixture({ runAgentTask: hanging }); let saved;
    try {
      f.connect(); const request = browserRequest('research'), p = parent(), decision = await approval(f, request, p);
      const submitted = f.execution.submitDelegated(request, p, { approvalId: decision.approvalId });
      saved = { id: submitted.task.id, request, p, decision };
      const duplicate = f.execution.submitDelegated(request, p, { approvalId: decision.approvalId });
      assert.equal(duplicate.deduplicated, true); assert.equal(duplicate.task.id, submitted.task.id); assert.equal(f.execution.board.tasks.length, 1);
      assert.throws(() => f.execution.submitDelegated({ ...request, instruction: '不同的页面任务指令' }, p, { approvalId: decision.approvalId }), { code: 'REQUEST_ID_CONFLICT' });
      await until(() => f.execution.board.live.size === 1);
    } finally { await f.stop(false); }
    let restarted = 0;
    const next = await fixture({ home: f.home, runAgentTask: async () => { restarted++; throw new Error('must not run'); } });
    try {
      assert.equal(next.execution.delegatedTask(saved.id, saved.p.runId).task.status, 'interrupted');
      const duplicate = next.execution.submitDelegated(saved.request, saved.p, { approvalId: saved.decision.approvalId });
      assert.equal(duplicate.deduplicated, true); assert.equal(duplicate.task.id, saved.id); assert.equal(restarted, 0);
    } finally { await next.stop(); }
  });
  await test('外部父任务取消能在 lease 失联时停止浏览器子任务', async () => {
    const f = await fixture({ runAgentTask: hanging });
    try {
      f.connect(); let step = 0;
      f.respond(request => step++ === 0 ? tools(tool('tasks_dispatch', browserRequest('research'), 'dispatch_browser'))
        : tools(tool('tasks_wait', { taskId: toolResults(request).find(result => result.data?.id)?.data.id, timeoutMs: 30000 })));
      const controller = new AbortController(), running = f.execute({ signal: controller.signal });
      const outcome = running.then(value => ({ value }), error => ({ error }));
      const event = await until(() => f.execution.pendingApprovals()[0]);
      f.execution.decide({ sessionId: f.sessionId, id: event.id, decision: 'approve' });
      await until(() => f.execution.board.tasks.some(task => task.status === 'running'));
      f.execution.closeSession({ sessionId: f.sessionId }); controller.abort();
      assert.equal((await outcome).error.code, 'ABORTED');
      await until(() => f.execution.board.live.size === 0);
      assert.equal(f.execution.board.tasks[0].status, 'canceled');
    } finally { await f.stop(); }
  });
  await test('撤销入口权限或更换主 Bot 后审批不可入队，guard 每次重新检查', async () => {
    const f = await fixture();
    try {
      f.connect(); let authorized = true, checks = 0;
      const guard = () => { checks++; if (!authorized) throw Object.assign(new Error('revoked'), { code: 'BINDING_REVOKED' }); };
      const request = browserRequest('research'), p = parent();
      const pending = f.execution.approveDelegation(request, p, { guard });
      const event = await until(() => f.execution.pendingApprovals()[0]); authorized = false;
      f.execution.decide({ sessionId: f.sessionId, id: event.id, decision: 'approve' });
      const decision = await pending; assert.equal(decision.ok, false); assert(checks >= 2);
      assert.throws(() => f.execution.submitDelegated(request, p, { guard, approvalId: decision.approvalId }), { code: 'BINDING_REVOKED' });
      authorized = true;
      const next = await approval(f, request, p); f.runtime.state.primaryBotId = 'writer';
      assert.throws(() => f.execution.submitDelegated(request, p, { approvalId: next.approvalId }), { code: 'EXTERNAL_PRIMARY_CHANGED' });
      assert.equal(f.execution.board.tasks.length, 0);
    } finally { await f.stop(); }
  });
  await test('执行期撤权会在下个模型与工具前停止，不发布已撤权的迟到结果', async () => {
    const f = await fixture();
    try {
      f.connect(); let authorized = true, brain = 0, worker = 0;
      const guard = () => { if (!authorized) throw Object.assign(new Error('revoked'), { code: 'BINDING_REVOKED' }); };
      f.respond(request => {
        if (request.model === 'research-model') {
          worker++; authorized = false;
          return tools(tool('screen_open', { botId: 'research', url: 'https://example.test' }));
        }
        if (brain++ === 0) return tools(tool('tasks_dispatch', browserRequest('research')));
        return tools(tool('tasks_wait', { taskId: toolResults(request).find(result => result.data?.id)?.data.id, timeoutMs: 3000 }));
      });
      const outcome = f.execute({ guard }).then(value => ({ value }), error => ({ error }));
      const dispatch = await until(() => f.execution.pendingApprovals()[0]);
      f.execution.decide({ sessionId: f.sessionId, id: dispatch.id, decision: 'approve' });
      assert.equal((await outcome).error.code, 'BINDING_REVOKED');
      await until(() => f.execution.board.live.size === 0);
      assert.equal(worker, 1); assert.equal(f.fake.windows.size, 0); assert.equal(f.execution.pendingApprovals().length, 0);
      assert.notEqual(f.execution.board.tasks[0].status, 'done');
    } finally { await f.stop(); }
  });
  await test('主脑不能在浏览器子任务仍执行时声称完成，结束与关闭会停止自己的任务', async () => {
    for (const close of [false, true]) {
      const f = await fixture({ runAgentTask: hanging });
      try {
        f.connect(); let step = 0;
        f.respond(() => step++ === 0 ? tools(tool('tasks_dispatch', browserRequest('research'))) : text('不应把尚在执行的任务说成完成。'));
        const outcome = f.execute().then(value => ({ value }), error => ({ error }));
        const dispatch = await until(() => f.execution.pendingApprovals()[0]);
        f.execution.decide({ sessionId: f.sessionId, id: dispatch.id, decision: 'approve' });
        if (close) f.executor.close();
        const result = await outcome; assert(result.error); assert.equal(result.value, undefined);
        await until(() => f.execution.board.live.size === 0);
        assert(f.execution.board.tasks.every(task => task.status === 'canceled'));
      } finally { await f.stop(); }
    }
  });
  return output;
}

module.exports = { run };
if (require.main === module) run().then(output => { console.log(output.join('\n')); console.log(output.filter(line => line.startsWith('PASS')).length + '/' + output.length + ' passed');
  if (output.some(line => line.startsWith('FAIL'))) process.exitCode = 1;
}).catch(error => { console.error(error); process.exitCode = 1; });
