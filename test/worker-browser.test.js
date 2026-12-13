'use strict';
const assert = require('assert/strict');
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const { DesktopTools, normalizePrimary } = require('../src/desktop-tools');
const { TaskBoard, newTask, publicTask, composeDispatchPrompt } = require('../src/tasks');
const { planApiDispatch, resolveApiDispatch, runApiDispatch, validateApiExecution, BROWSER_TOOLS } = require('../src/delegation');
const { describeAgentDriver, runAgentTools } = require('../src/agent-driver');
const { TOOLS, runToolLoop } = require('../src/tools');
const { Store } = require('../src/store');
const { ScreenRunHolds } = require('../src/screen-run-holds');
const llm = require('../src/llm');
const vm = require('vm');
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aFuQAAAAASUVORK5CYII=';
const HOST = 'local_00000000-0000-4000-8000-000000000080';
const SCREEN = 'chromium-browser';
const turn = () => new Promise(resolve => setImmediate(resolve));
const tool = (name, args) => ({ content: '', tool_calls: [{ id: 'owned-call', type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
async function until(fn) { for (let i = 0; i < 250; i++) { if (fn()) return; await new Promise(resolve => setTimeout(resolve, 10)); } throw new Error('Owned browser-worker fixture timeout'); }
async function fixture(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-worker-browser-'));
  const state = normalizePrimary({ primaryBotId: 'brain', bots: [{ id: 'brain', name: '主脑', toolsEnabled: true, model: 'brain-model' },
    { id: 'worker', name: '浏览器执行员', toolsEnabled: true, model: 'worker-model', providerId: 'worker-profile', harness: 'legacy', persona: '仅核查本屏事实' }] });
  const f = { dir, state, requests: [], approvals: [], navigations: [], inputs: [], callbackCount: 0, beforeInput: null, reply: () => ({ content: '文字结论' }) };
  const server = http.createServer(async (req, res) => {
    let data = ''; for await (const chunk of req) data += chunk;
    const body = JSON.parse(data); f.requests.push({ ...body, authorization: req.headers.authorization });
    const message = await f.reply(body, f.requests.length);
    if (res.destroyed) return;
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ choices: [{ message, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  f.apiFor = bot => ({ apiKey: 'owned-worker-key', baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1', model: bot.model, providerId: bot.providerId || '', temperature: 0.2 });
  const revision = new Map();
  const shot = id => ({ ok: true, botId: id, generation: 1, inputRevision: revision.get(id) || 0, dataUrl: PNG });
  f.screens = { status: id => ({ ...shot(id), hostId: HOST, screenDriverId: SCREEN, screenId: 'screen_' + id }),
    navigate: async (id, url) => { f.navigations.push({ id, url }); return { ok: true }; },
    capture: async id => shot(id),
    act: async (id, action, options) => {
      if (f.beforeInput) await f.beforeInput();
      if (options.beforeDispatch) options.beforeDispatch(action);
      f.inputs.push({ id, action }); revision.set(id, (revision.get(id) || 0) + 1); return { ok: true, actionApplied: true };
    } };
  f.host = { describe: () => ({ id: HOST }), requireCapability: (_cap, target = {}) => {
    assert(!target.hostId || target.hostId === HOST); assert(!target.screenDriverId || target.screenDriverId === SCREEN);
  }, runAgentTask: (options, driver) => runAgentTools(options, driver) };
  const guard = task => { if (!state.bots.some(bot => bot.id === task.botId)) throw Object.assign(new Error('Bot removed'), { code: 'BOT_REMOVED' });
    if (task.apiExecution.version === 2 && state.bots.find(bot => bot.id === task.botId).toolsEnabled !== true) throw Object.assign(new Error('tools revoked'), { code: 'BROWSER_TOOLS_DISABLED' }); };
  f.runBrowserTask = async (task, ctx, { driver, callModel }) => {
    f.callbackCount++;
    return f.host.runAgentTask({ messages: [{ role: 'user', content: task.prompt }], signal: ctx.signal, allowedTools: BROWSER_TOOLS, maxSteps: 4,
      context: { botId: task.botId, runId: task.id, hostId: HOST, screenDriverId: SCREEN },
      deps: f.tools.depsFor(task.botId, new Map(), new Set(), { selfOnly: true, beforeScreen: () => guard(task) }),
      approve: async request => { f.approvals.push(request.name); return f.allow !== false; }, callModel
    }, driver.id).then(result => ({ ...result, completion: { status: f.inputs.length ? 'confirmed' : 'not-required' } }));
  };
  f.run = (task, ctx) => { const bot = state.bots.find(bot => bot.id === task.botId), driver = describeAgentDriver(bot.harness);
    const api = resolveApiDispatch(task, bot, f.apiFor(bot), driver);
    return runApiDispatch(task, ctx, { api, driver, executionHost: f.host, llm, beforeModel: () => guard(task), runBrowserTask: f.runBrowserTask }); };
  f.board = new TaskBoard({ runner: f.run });
  // The host output guard reads the committed owner, including selfOnly turns.
  const store = new Store(dir); assert.equal(store.save(state).ok, true);
  f.tools = new DesktopTools({ getState: () => state, store, screens: f.screens, board: f.board, executionHost: f.host,
    prepareApiDispatch: (bot, req) => planApiDispatch(bot, f.apiFor(bot), describeAgentDriver(bot.harness), { mode: req.mode, screenDriverId: SCREEN }), changed() {} });
  f.admin = f.tools.depsFor('brain', new Map(), new Set());
  try { await fn(f); } finally { f.board.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); fs.rmSync(dir, { recursive: true, force: true }); }
}
async function run() {
  const results = [];
  const test = async (name, fn) => { try { await fixture(fn); results.push('PASS | 浏览器执行Bot：' + name); } catch (error) { results.push('FAIL | 浏览器执行Bot：' + name + ' → ' + error.stack); } };
  await test('省略模式始终v1文本，即使已开工具也不进入浏览器回调', async f => {
    const task = await f.admin.dispatch({ botId: 'worker', instruction: '写一份简短文字结论' }, { runId: 'parent', approvalId: 'approved_text' });
    await until(() => f.board.get(task.id).status === 'done');
    assert.equal(f.board.get(task.id).apiExecution.version, 1); assert.equal(task.mode, 'text'); assert.equal(f.callbackCount, 0);
    assert(!f.requests[0].tools || !f.requests[0].tools.length); assert.equal(f.navigations.length, 0); assert.equal(f.inputs.length, 0);
  });
  await test('显式browser拒绝未开启工具与native绑定，不静默降级或改变设置', async f => {
    const bot = f.state.bots[1]; bot.toolsEnabled = false;
    await assert.rejects(f.admin.dispatch({ botId: bot.id, mode: 'browser', instruction: '请浏览目标页面' }, {}), e => e.code === 'BROWSER_TOOLS_DISABLED');
    assert.equal(bot.toolsEnabled, false); bot.agent = { id: 'claude', transport: 'cli' }; bot.toolsEnabled = true;
    await assert.rejects(f.admin.dispatch({ botId: bot.id, mode: 'browser', instruction: '请浏览目标页面' }, {}), e => e.code === 'BROWSER_TASK_NOT_SUPPORTED');
    await assert.rejects(f.admin.dispatch({ botId: bot.id, mode: 'auto', instruction: '不允许模糊模式' }, {}), e => e.code === 'BAD_ARGS');
    assert.equal(f.board.tasks.length, 0); assert.equal(f.requests.length, 0);
  });
  await test('浏览器入队前同步合同hook接收真实task与审批来源，文本不调用且异步hook拒绝入队', async f => {
    f.board.runner = null; const entries = [];
    f.tools.beforeBrowserEnqueue = (task, ctx) => { assert(!f.board.get(task.id)); assert(task.prompt.includes('自己的虚拟浏览器屏幕')); entries.push({ task, ctx }); };
    await f.admin.dispatch({ botId: 'worker', instruction: '只交付一段文字' }, { runId: 'parent' }); assert.equal(entries.length, 0);
    const browser = await f.admin.dispatch({ botId: 'worker', mode: 'browser', instruction: '批准范围内检查网页' }, { runId: 'parent', actionTaskId: 'parent_action', approvalId: 'dispatch_approval' });
    assert.equal(entries.length, 1); assert.equal(entries[0].task.id, browser.id); assert.equal(entries[0].task.parentTaskId, 'parent_action'); assert.equal(entries[0].ctx.approvalId, 'dispatch_approval');
    const count = f.board.tasks.length; f.tools.beforeBrowserEnqueue = () => Promise.resolve();
    await assert.rejects(f.admin.dispatch({ botId: 'worker', mode: 'browser', instruction: '不允许异步绕过合同' }, {}), e => e.code === 'BAD_EXECUTION_GUARD');
    assert.equal(f.board.tasks.length, count); assert.equal(f.requests.length, 0);
  });
  await test('Pi与legacy实际HTTP回合只获得六项屏幕工具，逐次审批并回灌点击后新图', async f => {
    for (const harness of ['legacy', 'pi']) {
      const bot = f.state.bots[1]; bot.harness = harness; let step = 0;
      f.reply = () => ++step === 1 ? tool('screen_open', { botId: bot.id, url: 'https://owned.invalid/test' })
        : step === 2 ? tool('screen_click', { botId: bot.id, x: 10, y: 20 }) : { content: '已核查点击后页面，交回实际结论' };
      const start = f.requests.length;
      const task = await f.admin.dispatch({ botId: bot.id, mode: 'browser', instruction: '打开指定页面，点击一次并核查实际结果' }, { runId: 'parent_browser', actionTaskId: 'parent_action', approvalId: 'dispatch_approved' });
      await until(() => ['done', 'failed'].includes(f.board.get(task.id).status)); assert.equal(f.board.get(task.id).status, 'done', f.board.get(task.id).error);
      const requests = f.requests.slice(start); assert.equal(requests.length, 3);
      assert(requests.every(request => request.model === 'worker-model' && request.authorization === 'Bearer owned-worker-key'));
      assert(requests.every(request => JSON.stringify(request.tools.map(t => t.function.name).sort()) === JSON.stringify([...BROWSER_TOOLS].sort())));
      const observations = requests[2].messages.filter(m => Array.isArray(m.content)).flatMap(m => m.content);
      assert(observations.some(block => block.type === 'image_url')); assert(observations.some(block => block.type === 'text' && block.text.includes('inputRevision')));
      const saved = f.board.get(task.id); assert.equal(saved.parentRunId, 'parent_browser'); assert.equal(saved.parentTaskId, 'parent_action'); assert.equal(saved.dispatchApprovalId, 'dispatch_approved');
      assert.equal(publicTask(saved).completionStatus, 'confirmed'); assert.equal(saved.apiExecution.version, 2);
      assert(!JSON.stringify(saved).includes('owned-worker-key')); assert(!JSON.stringify(saved).includes(f.apiFor(bot).baseUrl));
      assert(!('apiExecution' in publicTask(saved))); assert.equal(publicTask(saved).mode, 'browser');
    }
    assert.deepEqual(f.approvals, ['screen_open', 'screen_click', 'screen_open', 'screen_click']); assert.equal(f.inputs.length, 2);
  });
  await test('屏幕审批拒绝不会导航或输入，能力列表只来自保存设置', async f => {
    f.allow = false; let step = 0; f.reply = () => ++step === 1 ? tool('screen_open', { botId: 'worker', url: 'https://owned.invalid' }) : { content: '用户拒绝，未打开网页' };
    const task = await f.admin.dispatch({ botId: 'worker', mode: 'browser', instruction: '浏览网页但遵守授权' }, {});
    await until(() => f.board.get(task.id).status === 'done'); assert.deepEqual(f.approvals, ['screen_open']); assert.equal(f.navigations.length, 0); assert.equal(f.inputs.length, 0);
    const list = await TOOLS.find(t => t.name === 'bots_list').run({}, f.admin, {}); assert(list.find(b => b.id === 'worker').capabilities.includes('browser'));
    f.state.bots[1].toolsEnabled = false; const next = await TOOLS.find(t => t.name === 'bots_list').run({}, f.admin, {}); assert.deepEqual(next.find(b => b.id === 'worker').capabilities, ['text']);
  });
  await test('selfOnly接收Bot即使成为primary也不能跨屏或取得组织文件依赖', async f => {
    f.state.primaryBotId = 'worker'; const deps = f.tools.depsFor('worker', new Map(), new Set(), { selfOnly: true });
    assert.deepEqual(Object.keys(deps).sort(), ['browserAct', 'browserFiles', 'browserSnapshot', 'browserTabs', 'memoryOutputGuard', 'screenAct', 'screenCapture', 'screenOcr', 'screenOpen']);
    for (const [method, args] of [['screenOpen', ['brain', 'https://owned.invalid']], ['screenCapture', ['brain']], ['screenOcr', ['brain', '保存']], ['screenAct', ['brain', { type: 'click' }]]]) {
      await assert.rejects(deps[method](...args, {}), e => e.code === 'SCOPE_DENIED');
    }
    assert.equal(f.navigations.length, 0); assert.equal(f.inputs.length, 0);
    const receipt = await deps.screenAct('worker', { type: 'click', x: 1, y: 2 }, { taskId: 'queued_child', actionTaskId: 'action_child', sourceTaskId: 'queued_child', runId: 'child_run' });
    assert.equal(receipt.taskId, 'queued_child'); assert.equal(receipt.actionTaskId, 'action_child'); assert.equal(receipt.sourceTaskId, 'queued_child');
    const result = await runToolLoop({ messages: [{ role: 'user', content: '不允许子任务组织或文件工具' }], maxSteps: 1, allowedTools: BROWSER_TOOLS, deps,
      callModel: async () => tool('tasks_dispatch', { botId: 'brain', instruction: '越权嵌套任务' }), approve: () => { throw new Error('must not ask'); } });
    assert.equal(result.calls[0].code, 'TOOL_NOT_ALLOWED'); assert.equal(f.board.tasks.length, 0);
  });
  await test('等待原生输入队列期间撤销权限，在beforeDispatch再次拒绝且不发输入', async f => {
    let release, entered = false; const gate = new Promise(resolve => { release = resolve; });
    f.beforeInput = async () => { entered = true; await gate; };
    const deps = f.tools.depsFor('worker', new Map([['worker', { generation: 1, inputRevision: 0 }]]), new Set(), { selfOnly: true,
      beforeScreen: () => { if (!f.state.bots[1].toolsEnabled) throw Object.assign(new Error('revoked'), { code: 'BROWSER_TOOLS_DISABLED' }); } });
    const pending = deps.screenAct('worker', { type: 'click', x: 1, y: 2 }, {}); await until(() => entered);
    f.state.bots[1].toolsEnabled = false; release(); await assert.rejects(pending, e => e.code === 'BROWSER_TOOLS_DISABLED'); assert.equal(f.inputs.length, 0);
  });
  await test('排队浏览器任务撤权后不发送请求，描述符与屏幕绑定严格校验', async f => {
    let release; const gate = new Promise(resolve => { release = resolve; }); f.reply = async () => { await gate; return { content: '先完成文字任务' }; };
    const first = await f.admin.dispatch({ botId: 'worker', instruction: '先写完整文字结论' }, {}); await until(() => f.requests.length === 1);
    const second = await f.admin.dispatch({ botId: 'worker', mode: 'browser', instruction: '排队浏览器任务' }, {}); assert.equal(f.board.get(second.id).status, 'queued');
    const saved = f.board.get(second.id), bot = f.state.bots[1], api = f.apiFor(bot), driver = describeAgentDriver(bot.harness);
    assert.throws(() => validateApiExecution({ ...saved.apiExecution, apiKey: 'forbidden' }), e => e.code === 'INVALID_API_TASK');
    assert.throws(() => resolveApiDispatch({ ...saved, screenDriverId: 'other' }, bot, api, driver), e => e.code === 'INVALID_API_TASK');
    assert.throws(() => resolveApiDispatch(saved, bot, { ...api, model: 'other-model' }, driver), e => e.code === 'API_TASK_CONFIG_CHANGED');
    f.state.bots[1].toolsEnabled = false; release(); await until(() => f.board.get(second.id).status === 'failed');
    assert.equal(f.board.get(first.id).status, 'done'); assert.equal(f.requests.length, 1); assert.equal(f.callbackCount, 0);
  });
  await test('SDK或接管等待后真实请求前guard生效，完成状态仅保存安全枚举', async f => {
    const bot = f.state.bots[1], driver = describeAgentDriver(bot.harness), api = f.apiFor(bot);
    const task = newTask({ botId: bot.id, ...planApiDispatch(bot, api, driver, { mode: 'browser', screenDriverId: SCREEN }), instruction: '等待后不能继续执行' });
    let release; const gate = new Promise(resolve => { release = resolve; });
    const pending = runApiDispatch(task, {}, { api, driver, llm, executionHost: f.host,
      beforeModel: () => { if (!bot.toolsEnabled) throw Object.assign(new Error('revoked'), { code: 'BROWSER_TOOLS_DISABLED' }); },
      runBrowserTask: async (_task, _ctx, { callModel }) => { await gate; await callModel({ messages: [], tools: [] }); return { stop: 'done', calls: [], text: 'never' }; } });
    bot.toolsEnabled = false; release(); await assert.rejects(pending, e => e.code === 'BROWSER_TOOLS_DISABLED'); assert.equal(f.requests.length, 0);
    await assert.rejects(runApiDispatch(task, {}, { api, driver, llm, executionHost: f.host }), e => e.code === 'BROWSER_TASK_NOT_WIRED');
    const failed = newTask({ botId: 'worker', actionTaskId: 'action_child' }), board = new TaskBoard(); board.tasks = [failed]; board.finish(failed.id, Object.assign(new Error('页面结果仍待核查'), { code: 'BROWSER_TASK_INCOMPLETE', completionStatus: 'unknown', completion: { dataUrl: PNG } }));
    assert.equal(publicTask(failed).completionStatus, 'unknown'); assert.equal(failed.status, 'failed'); assert(!('completion' in failed));
    assert.equal(publicTask(failed).actionTaskId, 'action_child'); assert.equal(publicTask(failed).errorCode, 'BROWSER_TASK_INCOMPLETE');
    const invalid = newTask({ botId: 'worker' }); invalid.errorCode = 'STALE'; board.tasks.push(invalid); board.finish(invalid.id, null, { text: '交付', completion: { status: 'invented', dataUrl: PNG } }); assert(!('completionStatus' in invalid)); assert(!('errorCode' in invalid));
    const prompt = composeDispatchPrompt({ bot, task }); assert(prompt.includes('自己的虚拟浏览器屏幕')); assert(prompt.includes('不能访问其他Bot屏幕')); assert(!prompt.includes('本轮没有文件与屏幕工具'));
    board.close(); await turn();
  });
  await test('真实main在成功记账前验证完整交付，非法工具与空白结论不会留下done审计', async () => {
    const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
    const { createTaskExecutionDomain } = require('../src/main-domains/task-execution');
    const { desktopTurnCanPublish } = require('../src/main-domains/desktop-chat-runner').createDesktopChatRunnerDomain({});
    assert.equal(typeof desktopTurnCanPublish, 'function');
    const directoryStart = source.indexOf('function desktopContextOptions('), directoryEnd = source.indexOf('// 独立 userData', directoryStart);
    assert(directoryStart >= 0 && directoryEnd > directoryStart);
    for (const [output, expected] of [
      [{ stop: 'done', calls: [{ name: 'files_write', ok: false }, { name: 'screen_capture', ok: true }], text: '页面已核查' }, 'failed'],
      [{ stop: 'done', calls: [{ name: 'screen_capture', ok: true }], text: '  ' }, 'failed'],
      [{ stop: 'done', calls: [{ name: 'screen_capture', ok: true }], text: ' 页面已核查 ' }, 'done']
    ]) {
      const ledger = [], history = [], streams = new Map(), toolRuns = new Map(), screenClaims = new Map();
      const screens = { status: () => ({ running: false }) };
      const screenRunHolds = new ScreenRunHolds(() => screens);
      const finishStart = source.indexOf('function finishCompanionRun(');
      const finishEnd = source.indexOf('function openCompanionBot(', finishStart);
      assert(finishStart >= 0 && finishEnd > finishStart);
      const context = {
        desktopTurnCanPublish,
        desktopCompanion:null, companionOutcomes:new Map(), delegation: require('../src/delegation'), toolLib: require('../src/tools'), tasksLib: require('../src/tasks'),
        botDirectoryContext: require('../src/bot-directory-context'), remoteExecution: null, process,
        desktopRuntimeInfo: { runtimeId: 'runtime_owned_worker_browser', platform: process.platform },
        currentState: { primaryBotId: 'worker', bots: [{ id: 'worker', name: 'Owned worker', executionLocation: 'local' }] },
        contractForDispatch: require('../src/action-contract').contractForDispatch,
        assertScreenTarget() {}, AbortController, Map, Set, setTimeout, clearTimeout, streams, toolRuns, screenClaims,
        actionLedger: { open: () => ({ id: 'action_child' }), inspect: () => ({ reservations: [] }), finish: (_id, result) => ledger.push(result) },
        toolHistory: { begin() {}, finish: (_id, result) => history.push(result) }, board: { save() {} }, sendWorkbench() {},
        browserToolOptions: ({ observations, run }) => { observations.set(run.botId, { generation: 1 }); return {}; },
        syncBrowserFileRun: async () => {}, closeBrowserFileRun() {},
        executionHost: { describe: () => ({ id: HOST, name: 'Owned worker host', platform: process.platform }),
          runAgentTask: async () => output }, executionTarget: () => ({}), screens, screenRunHolds,
        checkActionCompletion: async () => ({ status: 'confirmed', checks: [] })
      };
      vm.runInNewContext(source.slice(directoryStart, directoryEnd) + source.slice(finishStart, finishEnd), context);
      const { runBrowserQueuedTask: runMain } = createTaskExecutionDomain(context);
      assert.equal(typeof runMain, 'function');
      const task = newTask({ botId: 'worker', dispatchSource: 'user', instruction: '检查当前网页' });
      const pending = runMain(task, { signal: new AbortController().signal }, { driver: { id: 'legacy' },
        callModel() {}, api: { model: 'worker-model' }, run: { id: task.id, botId: task.botId }, guard() {} });
      if (expected === 'failed') await assert.rejects(pending, error => error.code === 'API_TASK_INCOMPLETE' && error.completionStatus === 'confirmed');
      else assert.equal((await pending).text, '页面已核查');
      assert.equal(ledger.length, 1); assert.equal(ledger[0].status, expected); assert.equal(history.length, 1); assert.equal(history[0].status, expected);
      assert.equal(history[0].completion.status, 'confirmed'); assert.equal(streams.size + toolRuns.size + screenClaims.size, 0);
      assert.equal(screenRunHolds.byRun.size, 0);
    }
  });
  return results;
}
module.exports = { run };
if (require.main === module) run().then(results => { console.log(results.join('\n')); console.log(results.filter(item => item.startsWith('PASS')).length + '/' + results.length + ' passed'); if (results.some(item => item.startsWith('FAIL'))) process.exitCode = 1; });
