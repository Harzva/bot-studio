#!/usr/bin/env node
'use strict';
// Actual UI/IPC, native Chromium input and fixed local model replies. No paid
// model or external site is contacted. Supports the final packaged App too.
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const crypto = require('crypto');
const { _electron } = require('playwright-core');
const root = path.resolve(__dirname, '..');
const output = process.env.OPENBOT_E2E_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-action-evidence-'));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-action-native-'));
fs.mkdirSync(output, { recursive: true });
let app, origin, actualVersion, actualIdentity, sourceIdentity, hostIdentity;
const results = [], requests = [], counts = {}, firstImages = {};
const verifiedLineages = [];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const record = (name, evidence) => { results.push({ name, ok: true, evidence }); console.log('PASS | ' + name); };
async function until(fn, label, timeout = 20000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const value = await fn(); if (value) return value; await sleep(60); }
  throw new Error('Timeout: ' + label);
}
const call = (name, args, id = 'reused-model-call-id') => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
function reply(res, calls, content = '') {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ model: 'owned-action-fixture', choices: [{ message: { role: 'assistant', content: content || null,
    ...(calls ? { tool_calls: calls } : {}) }, finish_reason: calls ? 'tool_calls' : 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }));
}
const ids = ['budget_pi', 'budget_legacy', 'budget_confirm', 'budget_unmet', 'budget_double', 'budget_type'];
const server = http.createServer(async (req, res) => {
  if (req.method === 'GET') {
    if (!req.url.startsWith('/owned/')) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end('<!doctype html><title>Owned action budget fixture</title><body style="margin:0;background:#fff;font:20px sans-serif">' +
      '<button id="target" data-count="0" data-double="0" style="position:absolute;left:60px;top:80px;width:180px;height:60px" ' +
      'onclick="this.dataset.count=String(Number(this.dataset.count)+1);document.getElementById(\'status\').textContent=\'目标已点击\'" ' +
      'ondblclick="this.dataset.double=String(Number(this.dataset.double)+1)">目标</button>' +
      '<input id="note" data-value="" style="position:absolute;left:60px;top:190px;width:220px;height:50px" oninput="this.dataset.value=this.value">' +
      '<div id="status" style="position:absolute;left:60px;top:300px">尚未点击</div></body>');
    return;
  }
  try {
    let raw = ''; for await (const part of req) raw += part;
    const body = JSON.parse(raw), id = body.model;
    assert(ids.includes(id), 'only owned fixture models');
    const n = counts[id] = (counts[id] || 0) + 1;
    const frames = body.messages.flatMap(m => Array.isArray(m.content) ? m.content.filter(c => c.type === 'image_url') : []);
    const image = frames.at(-1)?.image_url?.url;
    requests.push({ botId: id, step: n, images: frames.length,
      imageSha256: image ? crypto.createHash('sha256').update(image).digest('hex') : null });
    if (n === 1) return reply(res, [call('screen_open', { botId: id, url: origin + '/owned/' + id })]);
    assert(image && image.length > 1000, 'actual image supplied to model after opening');
    if (n === 2) {
      firstImages[id] = image;
      if (id === 'budget_unmet') return reply(res, null, '模型提前声称：全部完成。');
      if (id === 'budget_type') return reply(res, [call('screen_click', { botId: id, x: 130, y: 210 })]);
      return reply(res, [call('screen_click', { botId: id, x: 130, y: 110, ...(id === 'budget_double' ? { clickCount: 2 } : {}) })]);
    }
    if (id === 'budget_type') {
      if (n <= 5) return reply(res, [call('screen_type', { botId: id, text: 'a' })]);
      return reply(res, null, '连续输入完成。');
    }
    if (id === 'budget_pi' || id === 'budget_legacy') {
      if (n === 3) {
        assert.notEqual(image, firstImages[id], 'second action request follows a fresh changed screenshot');
        return reply(res, [call('screen.click', { y: 110, x: 130, botId: id }, 'another-model-id')]);
      }
      if (n === 4) return reply(res, [call('screen_click', { botId: id, x: 130, y: 110, budget: 99 })]);
    }
    return reply(res, null, '模型表示任务结束。');
  } catch (error) {
    console.error('OWNED_ACTION_PROVIDER_ERROR ' + error.message);
    res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: { message: error.message } }));
  }
});

(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); origin = 'http://127.0.0.1:' + server.address().port;
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ apiKey: 'owned-fixture-key', baseUrl: origin + '/v1' }), { mode: 0o600 });
  const make = id => ({ id, name: id, model: id, harness: id === 'budget_legacy' ? 'legacy' : 'pi', toolsEnabled: true, persona: '本地预算验收',
    color: '#7aa2f7', avatar: 'orbit', temperature: 0, messages: [], files: [], skills: [], channels: {}, memory: { profile: '', journal: [] } });
  fs.writeFileSync(path.join(dir, 'bots.json'), JSON.stringify({ version: 3, primaryBotId: ids[0], activeId: ids[0], bots: ids.map(make), shared: { files: [], skills: [] } }));
  const env = { ...process.env, OPENBOT_USERDATA: dir }; delete env.ELECTRON_RUN_AS_NODE; delete env.NODE_OPTIONS;
  const executable = process.env.OPENBOT_E2E_APP;
  const launch = () => _electron.launch({ executablePath: executable || require('electron'), args: executable ? [] : [root], cwd: root, env, timeout: 20000 });
  sourceIdentity = require('../scripts/build-manifest').fingerprint();
  app = await launch(); let page = await app.firstWindow(); await page.waitForSelector('.bot-item');
  actualIdentity = await app.evaluate(({ app }) => {
    const load = process.mainModule ? process.mainModule.require.bind(process.mainModule) : process.getBuiltinModule('module').createRequire(app.getAppPath() + '/package.json');
    const fs = load('node:fs'), path = load('node:path'), crypto = load('node:crypto'), files = {};
    const hash = value => crypto.createHash('sha256').update(value).digest('hex');
    const visit = name => {
      const file = path.join(app.getAppPath(), name);
      if (fs.statSync(file).isDirectory()) fs.readdirSync(file).sort().forEach(child => visit(name + '/' + child));
      else files[name] = hash(fs.readFileSync(file));
    };
    // electron-packager normalizes package.json and omits package-lock.json.
    // Compare every executable source file independently; validate package
    // identity below and leave lock/production closure to release-check.
    ['main.js', 'preload.js', 'LICENSE', 'THIRD_PARTY_LICENSES.txt', 'src', 'renderer'].forEach(visit);
    const embedded = path.join(app.getAppPath(), 'build-info.json');
    const pkg = load(app.getAppPath() + '/package.json');
    return { version: app.getVersion(), runtimeSha256: hash(JSON.stringify(files)),
      packageIdentity: { name: pkg.name, version: pkg.version, main: pkg.main, dependencies: pkg.dependencies },
      embeddedSourceSha256: fs.existsSync(embedded) ? JSON.parse(fs.readFileSync(embedded, 'utf8')).sourceSha256 : null };
  });
  actualVersion = actualIdentity.version;
  assert.equal(actualVersion, require('../package.json').version, 'actual tested App version must match source version');
  const expectedRuntime = Object.fromEntries(Object.entries(sourceIdentity.files).filter(([name]) => !['package.json', 'package-lock.json'].includes(name)));
  assert.equal(actualIdentity.runtimeSha256, crypto.createHash('sha256').update(JSON.stringify(expectedRuntime)).digest('hex'), 'actual App runtime files must match test source fingerprint');
  const pkg = require('../package.json');
  assert.deepEqual(actualIdentity.packageIdentity, { name: pkg.name, version: pkg.version, main: pkg.main, dependencies: pkg.dependencies }, 'normalized package must preserve runtime identity');
  if (executable) assert.equal(actualIdentity.embeddedSourceSha256, sourceIdentity.sourceSha256, 'packaged build fingerprint must match source');
  record('被测原生App版本和运行源码指纹与本轮源码对应', { actualVersion, sourceSha256: sourceIdentity.sourceSha256,
    runtimeSha256: actualIdentity.runtimeSha256, packageIdentityVerified: true, executable: executable ? path.basename(executable) : 'source Electron' });
  const subscribe = () => page.evaluate(() => {
    window.__budgetEvents = []; window.__budgetApprovals = []; window.__budgetErrors = [];
    window.grokbot.onToolEvent(event => window.__budgetEvents.push(event));
    window.grokbot.onToolApproval(request => { window.__budgetApprovals.push(request); window.grokbot.toolApprove({ id: request.id, allow: true }); });
    window.grokbot.onError(error => window.__budgetErrors.push(error));
  });
  await subscribe();
  hostIdentity = await page.evaluate(async () => (await window.grokbot.info()).executionHost);
  assert(hostIdentity && /^local_[0-9a-f-]{36}$/i.test(hostIdentity.id), 'App reports its durable local execution host');
  assert.equal(hostIdentity.available, true);
  assert.equal(hostIdentity.screenDriver.id, 'chromium-browser');
  const rejectionSource = await page.evaluate(async () => {
    const state = await window.grokbot.loadState(), bot = state.bots.find(b => b.id === 'budget_pi');
    const message = { id: 'human_unknown_execution_target', role: 'user', text: '点击目标按钮一次', ts: Date.now() };
    bot.messages.push(message); const saved = await window.grokbot.saveState(state);
    if (!saved.ok) throw new Error(saved.message);
    return message;
  });
  const beforeRejected = await page.evaluate(async () => ({ audit: await window.grokbot.auditList({ limit: 200 }),
    screens: await window.grokbot.screenList(), approvals: window.__budgetApprovals.length, events: window.__budgetEvents.length }));
  assert(!beforeRejected.audit.actionTasks.some(task => task.sourceMessageId === rejectionSource.id), 'rejection source is a fresh user message without any prior task');
  const requestsBeforeRejected = requests.length;
  const rejectTargets = [
    { name: '未知执行主机在模型请求、建任务和审批前拒绝，不回退本机', target: { hostId: 'local_ffffffff-ffff-4fff-8fff-ffffffffffff' }, expected: /未知的?执行主机|UNKNOWN_EXECUTION_HOST/ },
    { name: '未知屏幕后端在模型请求、建任务和审批前拒绝，不代用浏览器', target: { hostId: hostIdentity.id, screenDriverId: 'not-a-screen-driver' }, expected: /未知的?屏幕后端|UNKNOWN_SCREEN_DRIVER/ },
    { name: '伪造屏幕身份在模型请求、建任务和控制操作前拒绝', target: { hostId: hostIdentity.id, screenDriverId: 'chromium-browser', screenId: 'screen_forged_never_created' }, expected: /屏幕.*(?:不匹配|不一致|不存在|无效|未知|尚未)|(?:UNKNOWN|STALE|INVALID|MISMATCH).*SCREEN/ }
  ];
  for (const item of rejectTargets) {
    const error = await page.evaluate(async ({ source, target }) => {
      try {
        await window.grokbot.chat({ botId: 'budget_pi', streamId: 'rejected_' + Object.keys(target).join('_'), sourceMessageId: source.id,
          messages: [{ role: 'user', content: source.text }], ...target });
        return '';
      } catch (error) { return String(error.message); }
    }, { source: rejectionSource, target: item.target });
    assert.match(error, item.expected, 'must reject the selected target itself, not an already-processed task');
    const after = await page.evaluate(async () => ({ audit: await window.grokbot.auditList({ limit: 200 }),
      screens: await window.grokbot.screenList(), approvals: window.__budgetApprovals.length, events: window.__budgetEvents.length }));
    assert.deepEqual(after, beforeRejected, 'invalid execution selection must not create runs, tasks, approvals or screens');
    assert.equal(requests.length, requestsBeforeRejected, 'invalid execution selection must not call the model');
    record(item.name, { sourceMessageId: rejectionSource.id, error, noPriorTask: true, noModelRequests: true, noTaskOrApprovalOrControlEffects: true });
  }
  const waitDone = async id => until(async () => {
    const audit = await page.evaluate(() => window.grokbot.auditList({ limit: 200 }));
    const run = audit.runs.find(r => r.botId === id);
    return run && !['running', 'paused', 'approval'].includes(run.status) ? { audit, run, task: audit.actionTasks.find(t => t.id === run.actionTaskId) } : false;
  }, id + ' terminal run');
  const throughUI = async (id, text) => {
    await page.locator('.bot-item[data-id="' + id + '"]').click(); await page.locator('#chat-input').fill(text); await page.locator('#btn-send').click();
    return waitDone(id);
  };
  // A structured constraint is user configuration saved before the public IPC
  // request. No model reply or assembled role label can create this authority.
  const withContract = async (id, contract) => {
    await page.evaluate(async ({ id, contract }) => {
      const state = await window.grokbot.loadState(), bot = state.bots.find(b => b.id === id);
      const message = { id: 'human_' + id, role: 'user', text: '执行本地受控页面任务', ts: Date.now(), actionContract: contract };
      bot.messages.push(message); const saved = await window.grokbot.saveState(state);
      if (!saved.ok) throw new Error(saved.message);
      await window.grokbot.chat({ botId: id, streamId: 'native_' + id, sourceMessageId: message.id, messages: [{ role: 'user', content: message.text }] });
    }, { id, contract });
    return waitDone(id);
  };
  for (const id of ['budget_pi', 'budget_legacy']) {
    const { audit, run, task } = await throughUI(id, '打开本地页面，点击目标按钮一次，然后结束。');
    const screen = app.windows().find(window => window.url().endsWith('/owned/' + id)); assert(screen);
    const count = await screen.locator('#target').getAttribute('data-count'); assert.equal(count, '1');
    assert.equal(run.engine, id === 'budget_pi' ? 'pi' : 'legacy'); assert.equal(run.status, 'done');
    assert.equal(task.remaining.find(r => r.type === 'click').remaining, 0);
    assert(audit.events.some(e => e.runId === run.id && e.code === 'ACTION_BUDGET_EXCEEDED'));
    assert(audit.events.some(e => e.runId === run.id && e.code === 'BAD_ARGS'));
    const approvals = await page.evaluate(id => window.__budgetApprovals.filter(a => a.botId === id && a.name === 'screen_click').length, id);
    assert.equal(approvals, 1); assert.equal(run.completionStatus, 'unknown');
    record(run.engine + '跨轮新图后的重复请求与模型伪造额度均不增加实际点击', { targetCount: 1, clickApprovals: approvals, taskId: task.id, remaining: 0, completion: run.completionStatus });
    const reservation = task.reservations.find(r => r.type === 'click'); assert(reservation);
    assert.equal(run.taskId, task.id); assert.equal(run.actionTaskId, task.id);
    for (const value of [run, task, reservation]) {
      assert.equal(value.hostId, hostIdentity.id); assert.equal(value.screenDriverId, 'chromium-browser');
    }
    assert.equal(reservation.runId, run.id); assert.equal(reservation.state, 'applied');
    assert.equal(reservation.screenBotId, id); assert.equal(typeof reservation.screenId, 'string');
    assert(reservation.approvalId && reservation.callId, 'dispatch reservation identifies both the human approval and model call');
    const approval = audit.events.find(e => e.type === 'approval' && e.decision === 'allowed' && e.approvalId === reservation.approvalId);
    const result = audit.events.find(e => e.type === 'result' && e.reservationId === reservation.id);
    assert(approval && result, 'approval, applied input and result must be joinable');
    for (const event of [approval, result]) {
      assert.equal(event.taskId, task.id); assert.equal(event.actionTaskId, task.id); assert.equal(event.runId, run.id);
      assert.equal(event.botId, id); assert.equal(event.hostId, hostIdentity.id); assert.equal(event.screenDriverId, 'chromium-browser');
      assert.equal(event.screenBotId, id); assert.equal(event.screenId, reservation.screenId); assert.equal(event.generation, reservation.generation);
      assert.equal(event.approvalId, reservation.approvalId); assert.equal(event.callId, reservation.callId);
    }
    assert.equal(reservation.inputRevision, approval.inputRevision + 1, 'reservation records the next native input after the approved observation');
    assert.equal(result.inputRevision, reservation.inputRevision); assert.equal(result.actionApplied, true);
    const status = await page.evaluate(id => window.grokbot.screenStatus(id), id);
    assert.equal(status.hostId, hostIdentity.id); assert.equal(status.screenDriverId, 'chromium-browser'); assert.equal(status.screenId, reservation.screenId);
    const lineage = { botId: id, taskId: task.id, runId: run.id, hostId: hostIdentity.id, screenDriverId: 'chromium-browser',
      sourceMessageId: task.sourceMessageId, reservation: { ...reservation }, approvalId: approval.approvalId };
    verifiedLineages.push(lineage);
    const storedTask = JSON.parse(fs.readFileSync(path.join(dir, 'action-tasks.json'))).tasks.find(t => t.id === task.id);
    assert(!Object.hasOwn(storedTask, 'text')); assert(!Object.hasOwn(storedTask, 'messages')); assert(!Object.hasOwn(reservation, 'args'));
    record(run.engine + '真实点击的任务、主机、屏幕、审批、预留和结果构成同一持久责任链', lineage);
  }
  const confirmed = await throughUI('budget_confirm', '打开本地页面，点击目标按钮一次，确认画面显示目标已点击后结束。');
  assert.equal(confirmed.run.completionStatus, 'confirmed'); assert.equal(confirmed.task.completion.source, 'host-declared-browser-checks');
  assert.equal(confirmed.task.completion.checks[0].source, 'browser-dom');
  assert.equal(counts.budget_confirm, 2, 'confirmed host condition must finish without another model decision');
  record('显式页面文字条件由宿主核查，与模型结束文本分开记录', { completion: confirmed.task.completion, modelRequests: counts.budget_confirm });
  const unmet = await throughUI('budget_unmet', '打开本地页面，点击目标按钮一次，确认画面显示目标已点击后结束。');
  assert.equal(unmet.run.completionStatus, 'unmet'); assert.equal(unmet.task.status, 'needs-review');
  assert.equal(unmet.task.reservations.length, 0);
  record('模型提前宣称完成不会把未满足的页面条件登记为成功', { completion: unmet.run.completionStatus, taskStatus: unmet.task.status });
  const doubled = await withContract('budget_double', { version: 1, rules: [{ screenBotId: 'budget_double', limits: { click: 2 } }],
    postconditions: [{ screenBotId: 'budget_double', kind: 'attribute-equals', selector: '#target', attribute: 'data-count', expected: '2' }] });
  const doubleScreen = app.windows().find(window => window.url().endsWith('/owned/budget_double'));
  assert.equal(await doubleScreen.locator('#target').getAttribute('data-count'), '2');
  assert.equal(await doubleScreen.locator('#target').getAttribute('data-double'), '1');
  assert.equal(doubled.task.reservations[0].units, 2); assert.equal(doubled.run.completionStatus, 'confirmed');
  record('用户允许的原生双击正常触发dblclick，并持久扣减两次额度', { clicks: 2, doubleClicks: 1, units: doubled.task.reservations[0].units });
  const typed = await withContract('budget_type', { version: 1, rules: [{ screenBotId: 'budget_type', limits: { click: 1, type: 3 } }],
    postconditions: [{ screenBotId: 'budget_type', kind: 'attribute-equals', selector: '#note', attribute: 'data-value', expected: 'aaa' }] });
  const typeScreen = app.windows().find(window => window.url().endsWith('/owned/budget_type'));
  assert.equal(await typeScreen.locator('#note').inputValue(), 'aaa'); assert.equal(typed.run.completionStatus, 'confirmed');
  assert.equal(typed.task.remaining.find(r => r.type === 'type').remaining, 0);
  const storedTyped = JSON.parse(fs.readFileSync(path.join(dir, 'action-tasks.json'))).tasks.find(t => t.id === typed.task.id);
  for (const reservation of storedTyped.reservations) for (const privateField of ['text', 'content', 'args', 'dataUrl', 'x', 'y']) {
    assert(!Object.hasOwn(reservation, privateField), 'durable input records retain identifiers and counts, not input payloads or coordinates');
  }
  record('有限用户预算允许三轮相同文字输入，通用重复闸门不误拦', { value: 'aaa', inputs: 3, completion: typed.run.completionStatus, inputPayloadStored: false });
  const before = { ...counts };
  fs.copyFileSync(path.join(dir, 'action-tasks.json'), path.join(output, 'action-tasks-receipt.json'));
  await app.close(); app = await launch(); page = await app.firstWindow(); await page.waitForSelector('.bot-item'); await sleep(300);
  assert.deepEqual(counts, before, 'restart must not run models or replay effects');
  const restarted = await page.evaluate(() => window.grokbot.auditList({ limit: 200 }));
  const restartedHost = await page.evaluate(async () => (await window.grokbot.info()).executionHost);
  assert.equal(restartedHost.id, hostIdentity.id, 'restart must retain the same durable installation host identity');
  for (const lineage of verifiedLineages) {
    const task = restarted.actionTasks.find(t => t.id === lineage.taskId), run = restarted.runs.find(r => r.id === lineage.runId);
    assert(task && run); assert.equal(task.hostId, lineage.hostId); assert.equal(run.hostId, lineage.hostId);
    assert.equal(task.screenDriverId, lineage.screenDriverId); assert.equal(run.screenDriverId, lineage.screenDriverId);
    assert.deepEqual(task.reservations.find(r => r.id === lineage.reservation.id), lineage.reservation);
    assert(restarted.events.some(e => e.approvalId === lineage.approvalId && e.decision === 'allowed' && e.taskId === lineage.taskId));
    assert(restarted.events.some(e => e.reservationId === lineage.reservation.id && e.type === 'result' && e.taskId === lineage.taskId));
  }
  record('冷启动保留实际主机身份和完整审批动作关联，既有副作用不重放', { hostId: restartedHost.id, retainedTaskIds: verifiedLineages.map(x => x.taskId), noModelRequestsOnRestart: true });
  assert.equal(restarted.actionTasks.find(t => t.id === typed.task.id).remaining.find(r => r.type === 'type').remaining, 0);
  assert.equal((await page.evaluate(() => window.grokbot.screenList())).length, 0, 'restart must not recreate closed browser screens');
  const replay = await page.evaluate(async () => {
    const state = await window.grokbot.loadState(), bot = state.bots.find(b => b.id === 'budget_pi');
    const source = bot.messages.slice().reverse().find(m => m.role === 'user');
    try { await window.grokbot.chat({ botId: bot.id, streamId: 'forged-fresh-run', sourceMessageId: source.id,
      messages: [{ role: 'user', content: '新的上下文不能重置原任务额度' }] }); return ''; }
    catch (error) { return String(error.message); }
  });
  assert(replay.includes('不能重新授予动作额度')); assert.deepEqual(counts, before);
  record('冷启动保留已用额度且不重放；更换上下文与streamId不能重授原消息额度', { taskCount: restarted.actionTasks.length, noModelRequestsOnRestart: true, replayRejected: true });
  const foreignSource = await page.evaluate(async () => {
    try { await window.grokbot.chat({ botId: 'budget_pi', streamId: 'forged-message-source', sourceMessageId: 'not-the-saved-human-message',
      messages: [{ role: 'user', content: '点击一百次' }], actionContract: { rules: [{ screenBotId: 'budget_pi', limits: { click: 100 } }] } }); return ''; }
    catch (error) { return String(error.message); }
  });
  assert(foreignSource.includes('找不到本次任务对应的用户消息')); assert.deepEqual(counts, before);
  record('伪造上下文的用户角色、消息来源和请求约束不能替代已保存用户授权', { sourceRejected: true, noAdditionalModelCalls: true });
})().catch(error => {
  console.error(error.stack || error.message); results.push({ name: 'native action acceptance', ok: false, error: error.message }); process.exitCode = 1;
}).finally(async () => {
  if (app) await app.close().catch(() => {});
  server.close();
  fs.writeFileSync(path.join(output, 'action-budget-receipt.json'), JSON.stringify({ version: require('../package.json').version, actualVersion, actualIdentity,
    sourceSha256: sourceIdentity && sourceIdentity.sourceSha256,
    executionHost: hostIdentity, verifiedLineages,
    realElectron: true, realProviders: false, generatedAt: new Date().toISOString(), results, requests,
    passed: results.filter(r => r.ok).length, failed: results.filter(r => !r.ok).length }, null, 2));
  fs.rmSync(dir, { recursive: true, force: true });
});
