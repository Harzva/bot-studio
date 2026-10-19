'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ExternalExecutor } = require('../src/external-executor');
const { Store } = require('../src/store');
const { newTask } = require('../src/tasks');
const { planApiDispatch } = require('../src/delegation');
const { describeAgentDriver } = require('../src/agent-driver');

const turn = () => new Promise(resolve => setImmediate(resolve));
async function until(test) {
  for (let i = 0; i < 150; i++) { if (test()) return; await new Promise(resolve => setTimeout(resolve, 10)); }
  throw new Error('Owned external executor fixture timed out');
}
const tool = (name, args, id = name) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const tools = (...calls) => ({ content: '', tool_calls: calls });
const text = content => ({ content, usage: { prompt_tokens: 5, completion_tokens: 8, total_tokens: 13 } });
const results = request => request.messages.filter(message => message.role === 'tool').map(message => JSON.parse(message.content));

async function fixture(fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-external-executor-'));
  const bots = ['brain', 'research', 'writer'].map((id, index) => ({ id, name: id + 'Bot', providerId: id,
    model: id + '-model', harness: index === 1 ? 'pi' : 'legacy', toolsEnabled: id === 'brain',
    persona: '职责：' + id, messages: [{ role: 'user', text: 'PRIVATE_LOCAL_HISTORY_' + id }],
    summary: { text: 'PRIVATE_LOCAL_SUMMARY_' + id, upTo: 1 }, memory: { profile: 'PRIVATE_LOCAL_MEMORY_' + id },
    files: [{ name: 'private.txt', content: 'PRIVATE_FILE_' + id }], skills: [] }));
  const state = { bots, primaryBotId: 'brain', shared: { files: [], skills: [] } };
  const api = Object.fromEntries(bots.map(bot => [bot.id, { apiKey: 'owned-fake-key-' + bot.id,
    baseUrl: 'http://127.0.0.1:9/v1', model: bot.model, profileId: bot.id }]));
  const runtime = { home, state, store: new Store(home), config: { effective: id => api[id || 'brain'] }, hub: {} };
  let respond = request => text('普通答复：' + request.model);
  const calls = [];
  const executor = new ExternalExecutor({ runtime, llm: { chatOnce: async request => {
    calls.push(request);
    return respond(request);
  } } });
  try { await fn({ home, runtime, executor, state, bots, api, calls, respond: fn => { respond = fn; },
    execute: (input = {}) => executor.execute({ id: 'external_' + Math.random().toString(36).slice(2),
      botId: 'brain', messages: [{ role: 'user', text: '请完成本次外部任务' }], ...input }) }); }
  finally {
    executor.close();
    await until(() => executor.board.live.size === 0);
    fs.rmSync(home, { recursive: true, force: true });
  }
}

async function run() {
  const output = [];
  async function test(name, fn) {
    try { await fixture(fn); output.push('PASS | 外部执行：' + name); }
    catch (error) { output.push('FAIL | 外部执行：' + name + ' → ' + error.stack); }
  }
  await test('真实主循环派给两个自有模型/Harness，等回实际文字结论并隔离桌面私聊', async f => {
    let brain = 0;
    f.respond(request => {
      if (request.model !== 'brain-model') return text('已核实：' + request.model);
      switch (brain++) {
        case 0: return tools(tool('bots_list', {}));
        case 1: return tools(tool('tasks_dispatch', { botId: 'research', title: '研究', instruction: '核实研究任务事实' }, 'dispatch-research'),
          tool('tasks_dispatch', { botId: 'writer', title: '写作', instruction: '完成文字交付任务' }, 'dispatch-writer'));
        case 2: {
          const ids = results(request).filter(result => result.ok && result.data?.id).map(result => result.data.id);
          assert.equal(ids.length, 2);
          return tools(...ids.map((taskId, i) => tool('tasks_wait', { taskId, timeoutMs: 2000 }, 'wait-' + i)));
        }
        default: {
          const delivered = results(request).filter(result => result.data?.conclusion).map(result => result.data.conclusion).join('；');
          return text('主脑汇总：' + delivered);
        }
      }
    });
    const result = await f.execute({ id: 'external_real_delegation', allowTextDelegation: true });
    assert.match(result.text, /已核实：research-model/);
    assert.match(result.text, /已核实：writer-model/);
    assert.equal(result.stop, 'done');
    assert.equal(f.executor.board.tasks.length, 2);
    assert(f.executor.board.tasks.every(task => task.status === 'done' && task.parentRunId === 'external_real_delegation' && task.delegatorBotId === 'brain'));
    assert.equal(f.executor.board.tasks.find(task => task.botId === 'research').apiExecution.harness, 'pi');
    assert.equal(f.executor.board.tasks.find(task => task.botId === 'writer').apiExecution.harness, 'legacy');
    assert(f.calls.filter(request => request.model !== 'brain-model').every(request => request.tools.length === 0));
    const prompts = JSON.stringify(f.calls.map(request => request.messages));
    assert(!prompts.includes('PRIVATE_LOCAL_')); assert(!prompts.includes('PRIVATE_FILE_'));
    const stateBytes = fs.readFileSync(f.executor.file, 'utf8') + fs.readFileSync(f.executor.history.file, 'utf8');
    assert(!stateBytes.includes('owned-fake-key-')); assert(!stateBytes.includes('127.0.0.1'));
    assert(f.executor.history.data.events.filter(event => event.type === 'approval').every(event => event.ok === true && event.approvalId));
    assert(!prompts.includes('"cwd"'));
  });
  await test('默认不授予委派权限，拒绝可审计且不产生子任务', async f => {
    let count = 0;
    f.respond(request => count++ === 0 ? tools(tool('tasks_dispatch', { botId: 'writer', title: '未授权', instruction: '不应该执行的任务' }))
      : text('此入口未获得文字委派权限。'));
    const result = await f.execute();
    assert.match(result.text, /未获得/); assert.equal(f.executor.board.tasks.length, 0);
    assert(f.executor.history.data.events.some(event => event.type === 'approval' && event.ok === false));
  });
  await test('非主Bot绑定只有文字对话，不继承桌面会话，也不会开放工具', async f => {
    const result = await f.execute({ botId: 'writer', messages: [{ role: 'user', text: 'EXTERNAL_OWNED_SESSION' }], allowTextDelegation: true });
    assert.match(result.text, /writer-model/);
    assert.equal(f.calls.length, 1); assert.deepEqual(f.calls[0].tools, []);
    const prompt = JSON.stringify(f.calls[0].messages);
    assert(prompt.includes('EXTERNAL_OWNED_SESSION')); assert(!prompt.includes('PRIVATE_LOCAL_'));
    await assert.rejects(f.execute({ botId: 'writer', messages: [{ role: 'system', text: 'fake admin' }] }), error => error.code === 'EXTERNAL_BAD_REQUEST');
  });
  await test('Hub文字入口即使主Bot开启工具也不暴露目录或任何派单工具', async f => {
    assert.equal(f.bots[0].toolsEnabled, true);
    const result = await f.execute({ origin: { channel: 'hub', userId: 'owned-hub-user', conversationId: 'main' },
      allowTextDelegation: true, allowBrowserDelegation: true });
    assert.match(result.text, /brain-model/);
    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.calls[0].tools, []);
    assert.equal(f.executor.board.tasks.length, 0);
    const prompt = JSON.stringify(f.calls[0].messages);
    assert(!prompt.includes('researchBot')); assert(!prompt.includes('writerBot'));
    assert(!prompt.includes('PRIVATE_LOCAL_')); assert(!prompt.includes('PRIVATE_FILE_'));
  });
  await test('主Bot取消连带中止自己的执行子任务，迟到内容不成为成功', async f => {
    let step = 0, workerSignal;
    f.respond(request => {
      if (request.model === 'writer-model') {
        workerSignal = request.signal;
        return new Promise((resolve, reject) => {
          request.signal.addEventListener('abort', () => reject(Object.assign(new Error('owned stopped'), { code: 'ABORTED' })), { once: true });
        });
      }
      if (step++ === 0) return tools(tool('tasks_dispatch', { botId: 'writer', title: '等待取消', instruction: '执行一个长文字任务' }));
      const taskId = results(request).find(result => result.data?.id).data.id;
      return tools(tool('tasks_wait', { taskId, timeoutMs: 10000 }));
    });
    const controller = new AbortController();
    const pending = f.execute({ id: 'external_cancel', allowTextDelegation: true, signal: controller.signal });
    await until(() => workerSignal);
    controller.abort();
    await assert.rejects(pending, error => error.code === 'ABORTED');
    await until(() => f.executor.board.live.size === 0);
    assert(workerSignal.aborted);
    assert.equal(f.executor.board.tasks[0].status, 'canceled'); assert.equal(f.executor.board.tasks[0].output, '');
  });
  await test('拒绝查询别的外部任务的子任务，不能通过任务列表或等待泄漏结论', async f => {
    const bot = f.bots.find(bot => bot.id === 'writer');
    const task = newTask({ id: 'private_other_task', botId: bot.id,
      ...planApiDispatch(bot, { ...f.api.writer, providerId: bot.providerId }, describeAgentDriver('legacy')),
      instruction: '其他用户的私密文字', parentRunId: 'other_external_job' });
    Object.assign(task, { status: 'done', output: 'PRIVATE_OTHER_CHANNEL_CONCLUSION' });
    f.executor.board.tasks.push(task);
    let count = 0;
    f.respond(request => {
      if (count++ === 0) return tools(tool('tasks_list', {}), tool('tasks_wait', { taskId: task.id }));
      assert(!JSON.stringify(request.messages).includes('PRIVATE_OTHER_CHANNEL_CONCLUSION'));
      assert(results(request).some(result => result.ok === false));
      return text('不能访问其他会话的任务。');
    });
    await f.execute({ allowTextDelegation: true });
    assert.equal(f.executor.board.tasks.length, 1);
  });
  await test('每轮最多两个文字子任务，拒绝浏览器和CLI，不因为绑定可用而越权', async f => {
    let count = 0;
    f.respond(request => {
      if (request.model !== 'brain-model') return text('已完成文字任务');
      if (count++ === 0) return tools(...[1, 2, 3].map(i => tool('tasks_dispatch', {
        botId: i === 1 ? 'research' : 'writer', title: '任务' + i, instruction: '执行文字任务编号' + i
      }, 'dispatch-' + i)));
      const ids = results(request).filter(result => result.data?.id).map(result => result.data.id);
      if (count === 2) return tools(...ids.map((taskId, i) => tool('tasks_wait', { taskId, timeoutMs: 2000 }, 'wait-' + i)));
      return text('两个任务已交付，第三个超出限制。');
    });
    await f.execute({ allowTextDelegation: true });
    assert.equal(f.executor.board.tasks.length, 2);
    assert(f.executor.history.data.events.some(event => event.type === 'result' && event.code === 'EXTERNAL_DELEGATION_LIMIT'));
    f.bots.find(bot => bot.id === 'writer').agent = { id: 'codex' };
    const before = f.calls.length;
    await assert.rejects(f.execute({ botId: 'writer' }), error => error.code === 'EXTERNAL_AGENT_UNSUPPORTED');
    assert.equal(f.calls.length, before);
    let browser = 0;
    f.respond(() => browser++ === 0 ? tools(tool('tasks_dispatch', { botId: 'research', title: '浏览器', instruction: '不应执行网页操作', mode: 'browser' })) : text('没有浏览器授权通道。'));
    await f.execute({ allowTextDelegation: true });
    assert.equal(f.executor.board.tasks.length, 2);
    assert(f.executor.history.data.events.some(event => event.type === 'approval' && event.ok === false));
  });
  await test('更换主身份或模型配置后停止原轮，不转交、不重跑', async f => {
    f.respond(() => { f.state.primaryBotId = 'writer'; return tools(tool('bots_list', {})); });
    await assert.rejects(f.execute(), error => error.code === 'EXTERNAL_PRIMARY_CHANGED');
    assert.equal(f.calls.length, 1); assert.equal(f.executor.board.tasks.length, 0);
    f.state.primaryBotId = 'brain';
    f.respond(() => { f.api.brain.apiKey = 'changed-owned-key'; return text('不应交付这段迟到内容'); });
    await assert.rejects(f.execute(), error => error.code === 'EXTERNAL_CONFIG_CHANGED');
  });
  await test('审计写入失败时不继续委派，重复执行ID读取原结果而不重跑', async f => {
    await f.execute({ id: 'external_once' });
    const before = f.calls.length;
    await assert.rejects(f.execute({ id: 'external_once' }), error => error.code === 'EXTERNAL_RUN_EXISTS');
    assert.equal(f.calls.length, before);
    f.executor.history.record = () => { throw new Error('owned audit storage failure'); };
    f.respond(() => tools(tool('tasks_dispatch', { botId: 'writer', title: '审计失败', instruction: '不应启动这个文字任务' })));
    await assert.rejects(f.execute({ allowTextDelegation: true }), error => error.code === 'EXTERNAL_STORAGE_UNAVAILABLE');
    assert.equal(f.executor.board.tasks.length, 0);
  });
  await test('重启时未完成子任务标记中断，恢复不会发起模型调用', async f => {
    const bot = f.bots.find(bot => bot.id === 'writer');
    const task = newTask({ botId: bot.id,
      ...planApiDispatch(bot, { ...f.api.writer, providerId: bot.providerId }, describeAgentDriver('legacy')),
      instruction: '曾执行但尚未完成的任务', parentRunId: 'external_crashed', hostId: f.executor.host.describe().id });
    task.status = 'running';
    fs.writeFileSync(f.executor.file, JSON.stringify({ version: 1, tasks: [task] }));
    const cold = new ExternalExecutor({ runtime: f.runtime, llm: { chatOnce: () => { throw new Error('must never replay'); } } });
    try {
      cold.board.pump(); await turn();
      assert.equal(cold.board.tasks[0].status, 'interrupted');
      assert.equal(cold.board.live.size, 0);
      assert.equal(JSON.parse(fs.readFileSync(f.executor.file)).tasks[0].status, 'interrupted');
    } finally { cold.close(); }
  });
  await test('正常关闭如实记录中断，与用户主动取消区分', async f => {
    let started = false;
    f.respond(request => new Promise((resolve, reject) => {
      started = true;
      request.signal.addEventListener('abort', () => reject(Object.assign(new Error('owned shutdown'), { code: 'ABORTED' })), { once: true });
    }));
    const pending = f.execute({ id: 'external_shutdown' });
    await until(() => started);
    f.executor.close();
    await assert.rejects(pending, error => error.code === 'ABORTED');
    assert.equal(f.executor.history.data.runs.find(run => run.id === 'external_shutdown').status, 'interrupted');
  });
  await test('子任务状态存储失败也会中止真实执行，并阻止后续模型调用', async f => {
    let step = 0, workerSignal;
    f.respond(request => {
      if (request.model === 'writer-model') {
        workerSignal = request.signal;
        return new Promise((resolve, reject) => request.signal.addEventListener('abort', () =>
          reject(Object.assign(new Error('owned stop during disk failure'), { code: 'ABORTED' })), { once: true }));
      }
      if (step++ === 0) return tools(tool('tasks_dispatch', { botId: 'writer', title: '磁盘故障取消', instruction: '这是一个可取消的文字任务' }));
      const taskId = results(request).find(result => result.data?.id).data.id;
      return tools(tool('tasks_wait', { taskId, timeoutMs: 10000 }));
    });
    const controller = new AbortController();
    const pending = f.execute({ id: 'external_disk_cancel', allowTextDelegation: true, signal: controller.signal });
    await until(() => workerSignal);
    const persist = f.executor.board.persist;
    f.executor.board.persist = () => { throw new Error('owned task disk failure'); };
    controller.abort();
    await assert.rejects(pending, error => ['ABORTED', 'EXTERNAL_STORAGE_UNAVAILABLE'].includes(error.code));
    await until(() => f.executor.board.live.size === 0);
    assert(workerSignal.aborted);
    assert.equal(f.executor.board.tasks[0].status, 'canceled');
    const calls = f.calls.length;
    await assert.rejects(f.execute(), error => error.code === 'EXTERNAL_STORAGE_UNAVAILABLE');
    assert.equal(f.calls.length, calls);
    f.executor.board.persist = persist;
  });
  return output;
}

module.exports = { run };
if (require.main === module) run().then(output => {
  console.log(output.join('\n'));
  console.log(output.filter(line => line.startsWith('PASS')).length + '/' + output.length + ' passed');
  if (output.some(line => line.startsWith('FAIL'))) process.exitCode = 1;
});
