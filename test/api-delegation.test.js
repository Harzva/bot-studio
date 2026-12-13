'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { DesktopTools, normalizePrimary } = require('../src/desktop-tools');
const { Store } = require('../src/store');
const { TaskBoard, newTask, publicTask } = require('../src/tasks');
const { planApiDispatch, resolveApiDispatch, runApiDispatch } = require('../src/delegation');
const { describeAgentDriver, runAgentTools } = require('../src/agent-driver');
const llm = require('../src/llm');
const { TOOLS, runToolLoop } = require('../src/tools');
const turn = () => new Promise(resolve => setImmediate(resolve));
const copy = value => JSON.parse(JSON.stringify(value));
async function until(fn) { for (let i = 0; i < 500; i++) { if (fn()) return; await new Promise(resolve => setTimeout(resolve, 10)); } throw new Error('Owned delegation fixture timeout'); }
async function fixture(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-api-delegation-')), requests = [], releases = new Map();
  let held = false, responseMode = 'text';
  const server = http.createServer(async (req, res) => {
    let text = ''; for await (const chunk of req) text += chunk;
    const body = JSON.parse(text); const entry = { model: body.model, temperature: body.temperature, authorization: req.headers.authorization,
      tools: body.tools, prompt: body.messages.map(message => typeof message.content === 'string' ? message.content : '').join('\n') };
    requests.push(entry);
    let finished = false;
    const finish = () => { if (finished || res.destroyed) return; finished = true; res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ model: body.model,
      choices: [{ message: responseMode === 'tool' ? { content: '', tool_calls: [{ id: 'forbidden-tool', type: 'function', function: { name: 'tasks_dispatch', arguments: '{}' } }] }
        : { role: 'assistant', content: '# 交付\n' + body.model + ' 已完成角色任务\n## 结论\n本轮仅返回文本。' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 } })); };
    if (held) releases.set(body.model, finish); else finish();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = 'http://127.0.0.1:' + server.address().port + '/v1';
  const state = normalizePrimary({ primaryBotId: 'brain', bots: [{ id: 'brain', name: '总协调', model: '', providerId: 'brain-profile', harness: 'pi', messages: [] },
    { id: 'analyst', name: '研究Bot', model: 'analyst-model', providerId: 'a', harness: 'pi', persona: '只分析事实，不编造数据',
      messages: [{ role: 'user', text: 'ROLE_PRIVATE_ANALYST_HISTORY' }], memory: { profile: '需要引用证据', journal: [] } },
    { id: 'writer', name: '写作Bot', model: 'writer-model', providerId: 'b', harness: 'legacy', persona: '中文写作，避免空话', messages: [] }] });
  const apiFor = bot => ({ apiKey: 'owned-key-' + bot.providerId, baseUrl, model: bot.model || 'profile-model', temperature: 0.3 });
  let persisted = [], board;
  const host = { describe: () => ({ id: 'local_00000000-0000-4000-8000-000000000070' }), requireCapability() {},
    runAgentTask: (options, driver) => runAgentTools(options, driver) };
  const run = (task, context) => {
    const bot = state.bots.find(bot => bot.id === task.botId), driver = describeAgentDriver(bot.harness);
    const api = resolveApiDispatch(task, bot, apiFor(bot), driver);
    return runApiDispatch(task, context, { api, driver, executionHost: host, llm });
  };
  board = new TaskBoard({ persist: list => { persisted = copy(list); }, runner: run });
  const tools = new DesktopTools({ getState: () => state, store: new Store(dir), board, executionHost: host,
    prepareApiDispatch: bot => planApiDispatch(bot, apiFor(bot), describeAgentDriver(bot.harness)), changed() {} });
  const admin = tools.depsFor('brain', new Map(), new Set());
  try { await fn({ dir, state, apiFor, requests, releases, tools, admin, board, host, run, persisted: () => persisted,
    hold: () => { held = true; }, respondWithTool: () => { responseMode = 'tool'; } }); }
  finally { board.close(); releases.forEach(release => release()); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); fs.rmSync(dir, { recursive: true, force: true }); }
}
async function run() {
  const results = [];
  const test = async (name, fn) => { try { await fixture(fn); results.push('PASS | API派单：' + name); } catch (error) { results.push('FAIL | API派单：' + name + ' → ' + error.stack); } };
  await test('实际Pi/legacy各用接收Bot模型、职责和独立任务书，凭据不落任务记录', async f => {
    const a = await f.admin.dispatch({ botId: 'analyst', title: '研究事实', instruction: '分析三点事实并给出文字结论' }, { runId: 'parent_round', approvalId: 'approval_a' });
    const b = await f.admin.dispatch({ botId: 'writer', title: '写简报', instruction: '写一份三段中文简报' }, { runId: 'parent_round', approvalId: 'approval_b' });
    await until(() => f.board.get(a.id).status === 'done' && f.board.get(b.id).status === 'done').catch(() => assert.fail(JSON.stringify([f.board.get(a.id),f.board.get(b.id)].map(t=>({status:t.status,error:t.error, kind:t.executorKind})))));
    assert.equal(f.requests.length, 2);
    const research = f.requests.find(request => request.model === 'analyst-model'), writing = f.requests.find(request => request.model === 'writer-model');
    assert.equal(research.authorization, 'Bearer owned-key-a'); assert.equal(writing.authorization, 'Bearer owned-key-b');
    assert(research.prompt.includes('只分析事实，不编造数据')); assert(research.prompt.includes('ROLE_PRIVATE_ANALYST_HISTORY'));
    assert(writing.prompt.includes('中文写作，避免空话')); assert(!writing.prompt.includes('ROLE_PRIVATE_ANALYST_HISTORY'));
    assert(f.requests.every(request => !request.tools || request.tools.length === 0));
    for (const task of [a, b]) {
      assert.equal(task.dispatchSource, 'bot'); assert.equal(task.delegatorBotId, 'brain'); assert.equal(task.parentRunId, 'parent_round');
      assert.equal(task.transport, 'api'); assert.equal(task.executorKind, 'api'); assert(!('apiExecution' in task));
    }
    const bytes = JSON.stringify(f.persisted()); assert(!bytes.includes('owned-key-')); assert(!bytes.includes('http://127.0.0.1'));
    assert.equal(f.board.get(a.id).apiExecution.harness, 'pi'); assert.equal(f.board.get(b.id).apiExecution.harness, 'legacy');
    const conclusion = await f.admin.waitTask(a.id, 1, {}); assert(conclusion.conclusion.includes('本轮仅返回文本'));
  });
  await test('同Bot继续串行、不同Bot并行，取消后迟到内容不变成成功', async f => {
    f.hold();
    const first = await f.admin.dispatch({ botId: 'analyst', instruction: '分析第一个议题' }, {});
    const second = await f.admin.dispatch({ botId: 'analyst', instruction: '分析第二个议题' }, {});
    const other = await f.admin.dispatch({ botId: 'writer', instruction: '写独立第三个议题' }, {});
    await until(() => f.requests.length === 2); assert.equal(f.board.get(second.id).status, 'queued');
    f.board.cancel(first.id); await until(() => f.requests.length === 3 && f.board.get(second.id).status === 'running');
    f.releases.get('writer-model')(); f.releases.get('analyst-model')();
    await until(() => f.board.get(other.id).status === 'done' && f.board.get(second.id).status === 'done');
    assert.equal(f.board.get(first.id).status, 'canceled'); assert.equal(f.board.get(first.id).output, '');
  });
  await test('排队后模型、温度、凭据、URL、框架、绑定或Bot变化均在请求前拒绝', async f => {
    const bot = f.state.bots.find(bot => bot.id === 'analyst'), api = f.apiFor(bot), driver = describeAgentDriver('pi');
    const task = newTask({ botId: bot.id, ...planApiDispatch(bot, api, driver), instruction: '明确分析任务', prompt: '任务书' });
    for (const changed of [{ api: { ...api, model: 'changed' } }, { api: { ...api, apiKey: 'changed-key' } },
      { api: { ...api, baseUrl: api.baseUrl + '/changed' } }, { api: { ...api, temperature: 0.8 } },
      { driver: describeAgentDriver('legacy') }, { bot: { ...bot, providerId: 'changed' } },
      { bot: { ...bot, id: 'writer' } }, { bot: { ...bot, agent: { id: 'codex' } } }]) {
      assert.throws(() => resolveApiDispatch(task, changed.bot || bot, changed.api || api, changed.driver || driver), e => e.code === 'API_TASK_CONFIG_CHANGED');
    }
    await assert.rejects(runApiDispatch(task, {}, { api: { ...api, apiKey: 'changed-key' }, driver, executionHost: f.host, llm }), e => e.code === 'API_TASK_CONFIG_CHANGED');
    assert.equal(f.requests.length, 0);
  });
  await test('只读子任务拒绝模型提出的嵌套派单，不执行任何工具副作用', async f => {
    f.respondWithTool(); const task = await f.admin.dispatch({ botId: 'writer', instruction: '交付一份明确文字简报' }, {});
    await until(() => f.board.get(task.id).status === 'failed'); assert.equal(f.requests.length, 1);
    assert.equal(f.board.tasks.length, 1); assert.equal(f.board.get(task.id).output, '');
  });
  await test('非主Bot不能派组织任务，取消信号和无凭据均不入队', async f => {
    await assert.rejects(() => f.tools.depsFor('writer', new Map(), new Set()).dispatch({ botId: 'analyst', instruction: '越权任务不应执行' }, {}), e => e.code === 'SCOPE_DENIED');
    const stopped = new AbortController(); stopped.abort();
    await assert.rejects(f.admin.dispatch({ botId: 'analyst', instruction: '取消任务不应执行' }, { signal: stopped.signal }), e => e.code === 'ABORTED');
    f.tools.prepareApiDispatch = bot => planApiDispatch(bot, { ...f.apiFor(bot), apiKey: '' }, describeAgentDriver(bot.harness));
    await assert.rejects(f.admin.dispatch({ botId: 'analyst', instruction: '无凭据任务不应执行' }, {}), e => e.code === 'API_TASK_NOT_CONFIGURED');
    assert.equal(f.board.tasks.length, 0); assert.equal(f.requests.length, 0);
  });
  await test('API描述符严格校验且不接受secret扩展，CLI旧任务保持原格式，重启不重放API工作', async f => {
    const bot = f.state.bots.find(bot => bot.id === 'analyst');
    const input = { botId: bot.id, ...planApiDispatch(bot, f.apiFor(bot), describeAgentDriver(bot.harness)), instruction: '恢复验收任务' };
    for (const broken of [{ ...input, apiExecution: { ...input.apiExecution, apiKey: 'not-allowed' } }, { ...input, botId: 'writer' },
      { ...input, apiExecution: null }, { ...input, transport: 'cli' }, { ...input, agentId: 'codex' }]) {
      assert.throws(() => newTask(broken), e => e.code === 'INVALID_API_TASK');
    }
    const old = newTask({ botId: 'writer', agentId: 'codex' }); assert.equal(old.transport, 'cli'); assert(!('apiExecution' in old));
    const pending = newTask(input); let replayed = 0; const cold = new TaskBoard({ runner: () => { replayed++; } });
    cold.load([pending]); cold.pump(); await turn(); assert.equal(replayed, 0); assert.equal(cold.get(pending.id).status, 'interrupted');
    assert.equal(publicTask(pending).harness, 'pi'); cold.close();
  });
  await test('派单工具仍需逐次批准，拒绝不入队，来源不能由模型参数伪造', async f => {
    const dispatch = TOOLS.find(tool => tool.name === 'tasks_dispatch'); assert.equal(dispatch.risk, 'confirm');
    let approvals = 0; const response = { content: '', tool_calls: [{ id: 'assign', type: 'function', function: { name: 'tasks_dispatch', arguments: JSON.stringify({ botId: 'writer', title: '任务', instruction: '写一个完整结论' }) } }] };
    await runToolLoop({ messages: [{ role: 'user', content: '委派测试' }], allowedTools: ['tasks_dispatch'], maxSteps: 1,
      callModel: async () => response, deps: f.admin, approve: async () => { approvals++; return false; }, context: { botId: 'brain', runId: 'owned_parent' } });
    assert.equal(approvals, 1); assert.equal(f.board.tasks.length, 0);
    await assert.rejects(dispatch.run({ botId: 'writer', title: '任务', instruction: '写一个完整结论', delegatorBotId: 'writer' },
      f.tools.depsFor('writer', new Map(), new Set()), {}), e => e.code === 'SCOPE_DENIED');
  });
  await test('SDK等待期间执行条件失效或取消，真实模型请求前再次检查', async f => {
    const bot = f.state.bots.find(bot => bot.id === 'writer'), api = f.apiFor(bot), driver = describeAgentDriver('legacy');
    const task = newTask({ botId: bot.id, ...planApiDispatch(bot, api, driver), instruction: '执行前边界', prompt: '文字任务书' });
    let release, available = true;
    const gate = new Promise(resolve => { release = resolve; });
    const host = { runAgentTask: async options => { await gate; await options.callModel({ messages: options.messages, tools: [], signal: options.signal });
      return { stop: 'done', calls: [], text: 'would complete' }; } };
    const pending = runApiDispatch(task, {}, { api, driver, executionHost: host, llm, beforeModel: () => {
      if (!available) throw Object.assign(new Error('Bot removed'), { code: 'BOT_REMOVED' });
    } });
    available = false; release(); await assert.rejects(pending, e => e.code === 'BOT_REMOVED'); assert.equal(f.requests.length, 0);
    const stopped = new AbortController(); stopped.abort();
    await assert.rejects(runApiDispatch(task, { signal: stopped.signal }, { api, driver, executionHost: f.host, llm }), e => e.code === 'ABORTED');
    const inherited = planApiDispatch({ ...bot, providerId: '' }, { ...api, providerId: 'actual-active-profile' }, driver);
    assert.equal(inherited.apiExecution.providerId, 'actual-active-profile');
  });
  await test('创建API接收Bot继承父连接并跟随DSH默认，空模型保持继承而非造grok-4', async f => {
    const bot = await f.admin.createBot({ name: '新分析员' }, {});
    assert.equal(bot.model, ''); assert.equal(bot.providerId, 'brain-profile'); assert.equal(bot.harness, ''); assert.equal(bot.toolsEnabled, false);
  });
  return results;
}
module.exports = { run };
if (require.main === module) run().then(results => { console.log(results.join('\n')); console.log(results.filter(item => item.startsWith('PASS')).length + '/' + results.length + ' passed'); if (results.some(item => item.startsWith('FAIL'))) process.exitCode = 1; });
