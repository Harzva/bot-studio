#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { _electron } = require('playwright-core');
const { gracefulClose, until, write } = require('./org-chart-fixtures');

const source = path.resolve(__dirname, '..');
const root = path.dirname(source);
const packagedApp = process.env.OPENBOT_RSI_PACKAGED_APP;
if (packagedApp) assert.ok(path.isAbsolute(packagedApp) && packagedApp.startsWith('/Volumes/SanDisk/OpenBot/build-runs/'));
const evidence = fs.mkdtempSync(path.join(root, 'evidence', 'consultation-e2e-'));
const scratch = fs.mkdtempSync(path.join(root, 'tmp', 'consultation-e2e-'));
const home = path.join(scratch, 'home');
const profile = path.join(scratch, 'profile');
for (const folder of [home, profile]) fs.mkdirSync(folder, { mode: 0o700 });
const worker = 'fixture-consult-worker', expert = 'grok-rsibot';
const delivery = '## 执行步骤\n- 独立核对样本来源和原始适用范围。\n- 逐项检查差异并保存可复查的结果。';
const markers = new Map([['RSI-FIXTURE-PERSONAL', '请判断个人任务该先补什么证据。'],
  ['RSI-FIXTURE-WORKSPACE', '请判断当前空间该先验证什么。'], ['RSI-FIXTURE-NO-EXPERT', '请在没有专用 Bot 时返回实际状态。']]);
const suppliedAdvice = { decision: 'observe', reason: '需要先保留源任务和稳定的输入。', evidenceIds: [],
  missing: ['一项独立任务的验证回执。'], nextCheck: '用独立任务复验。' };
const receipt = { checks: [], launches: [], toolReceipts: {}, expertRequests: [], errors: [], teardown: [] };
let app, page, server, failed;

function answer(res, message, finishReason = 'stop') {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ model: 'owned-consultation-model', choices: [{ message, finish_reason: finishReason }],
    usage: { prompt_tokens: 9, completion_tokens: 5, total_tokens: 14 } }));
}

async function startServer() {
  server = http.createServer(async (req, res) => {
    try {
      assert.equal(req.url, '/v1/chat/completions');
      assert.equal(req.headers.authorization, 'Bearer OWNED_CONSULT_LOOPBACK_KEY');
      const body = JSON.parse(await Array.fromAsync(req).then(chunks => Buffer.concat(chunks).toString('utf8')));
      if (body.messages[0].content?.startsWith('你是 RsiBot，提供只读任务咨询')) {
        assert.equal(body.stream, false);
        assert.ok(!body.tools?.length);
        const payload = JSON.parse(body.messages[1].content);
        assert.deepEqual(Object.keys(payload), ['question', 'evidence']);
        assert.ok(!body.messages[1].content.includes('PRIVATE_FIXTURE_PERSONA'));
        receipt.expertRequests.push(payload);
        return answer(res, { role: 'assistant', content: JSON.stringify(suppliedAdvice) });
      }
      const prompt = body.messages.filter(x => x.role === 'user').map(x => x.content).join('\n');
      const marker = [...markers.keys()].find(key => prompt.includes(key));
      assert.ok(marker, 'Unexpected worker call');
      if (marker === 'RSI-FIXTURE-NO-EXPERT') {
        assert.ok(!body.tools?.length);
        if (body.stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          return res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: delivery }, finish_reason: null }] }) + '\n\n' +
            'data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
        }
        return answer(res, { role: 'assistant', content: delivery });
      }
      const toolOutput = body.messages.find(x => x.role === 'tool');
      if (!toolOutput) {
        assert.deepEqual(body.tools.map(x => x.function.name), ['rsi_consult']);
        return answer(res, { role: 'assistant', content: null, tool_calls: [{ id: 'call_consult', type: 'function',
          function: { name: 'rsi_consult', arguments: JSON.stringify({ question: markers.get(marker) }) } }] }, 'tool_calls');
      }
      const value = JSON.parse(toolOutput.content);
      receipt.toolReceipts[marker] = value;
      return answer(res, { role: 'assistant', content: delivery });
    } catch (error) {
      receipt.errors.push(error.message);
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Consultation fixture rejected request' } }));
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}/v1`;
}

async function launch() {
  const executablePath = packagedApp ? path.join(packagedApp, 'Contents', 'MacOS', 'Bot Studio') : require('electron');
  app = await _electron.launch({ executablePath, cwd: source,
    args: [...(packagedApp ? [] : [source]), '--use-mock-keychain', '--disable-background-networking'], timeout: 35000,
    env: { HOME: home, CFFIXED_USER_HOME: home, USERPROFILE: home, TMPDIR: scratch, PATH: '/usr/bin:/bin',
      USER: process.env.USER, LOGNAME: process.env.LOGNAME, LANG: 'en_US.UTF-8', OPENBOT_USERDATA: profile,
      OPENBOT_NO_FOREGROUND: '1', OPENBOT_DISABLE_BG_DISCOVERY: '1', OPENBOT_DISCOVERY_AGENT_HOMES_JSON: '[]',
      OPENBOT_CODEX_HISTORY_SOURCES: '[]', OPENBOT_AGENT_HISTORY_SOURCES: '[]' } });
  app.process().stderr?.on('data', data => fs.appendFileSync(path.join(evidence, 'electron.stderr.log'), data));
  page = await until(() => app.windows().find(window => window.url().endsWith('/renderer/index.html')), 'owned workbench');
  await page.locator('#chat-input').waitFor({ state: 'attached' });
  await page.waitForFunction(() => document.body.dataset.sidebarNavigationMode === 'views');
  page.on('pageerror', error => receipt.errors.push(error.message));
  const identity = await app.evaluate(({ app }) => ({ profile: app.getPath('userData'), package: app.isPackaged, src: app.getAppPath() }));
  assert.equal(identity.profile, profile);
  assert.equal(identity.package, Boolean(packagedApp));
  await (await app.browserWindow(page)).evaluate(win => { win.setFocusable(false); });
  receipt.launches.push(identity);
}

async function close() {
  if (!app) return;
  const closing = app; app = null;
  receipt.teardown.push(await gracefulClose(closing, evidence, { timeoutMs: 30000 }));
}

function ipc(method, input) {
  return page.evaluate(({ method, input }) => window.grokbot[method](input), { method, input });
}

async function scopeWithTask(marker, hasExpert) {
  const created = await ipc('orgWorkspaceCreate', { name: marker, leaderBotId: worker, memberBotIds: hasExpert ? [worker, expert] : [worker] });
  const target = { spaceId: created.spaces.find(space => space.name === marker).id, scopeRevision: 0 };
  const instance = (await ipc('orgWorkspaceInstanceRead', { spaceId: target.spaceId, botId: worker })).instance;
  const read = () => ipc('unifiedWorkspaceState', target);
  const ref = (await read()).bots.find(bot => bot.botId === worker);
  async function command(action, details) {
    const result = await ipc('unifiedWorkspaceCommand', { ...target, action, operationId: marker + ':' + action, ...details });
    assert.notEqual(result.ok, false, JSON.stringify(result));
    return result;
  }
  const botRef = { type: 'BotInstanceRef', id: ref.id };
  const task = (await command('createTask', { goal: marker, acceptanceCriteria: '核对方法来源', ownerBotRef: botRef })).entity;
  const thread = (await command('createThread', { botRef, title: marker, taskId: task.id })).entity;
  await command('sendThread', { threadId: thread.id, text: marker });
  await until(async () => {
    const current = (await read()).tasks.find(row => row.id === task.id);
    if (['failed', 'waiting_input', 'canceled'].includes(current?.status)) assert.fail(JSON.stringify(current));
    return current?.status === 'awaiting_review';
  }, 'workspace task settles');
  return { spaceId: target.spaceId, botId: worker, instanceId: instance.instanceId, taskId: task.id };
}

async function consultStatus(scope, id) {
  const { spaceId, botId, instanceId } = scope;
  return ipc('botTaskReflection', { action: 'consultStatus', spaceId, botId, instanceId, receiptId: id });
}

async function run() {
  const endpoint = await startServer();
  const bots = [worker, expert].map(id => ({ id, name: id === expert ? 'RsiBot' : '咨询测试伙伴', avatar: 'orbit', color: '#5b8cff',
    harness: 'pi', model: 'owned-consultation-model', providerId: '', toolsEnabled: id === worker, containerEnabled: false, executionLocation: 'local',
    agent: null, persona: 'PRIVATE_FIXTURE_PERSONA', messages: [], skills: [], files: [], settingsRevision: 0, permissionRevision: 0,
    memory: { profile: '', journal: [] }, createdAt: 1 }));
  write(path.join(profile, 'bots.json'), { version: 7, bots, primaryBotId: worker, activeId: worker, view: 'chat', botMode: 'all',
    boardLayout: 'grid', sidebarNavigationMode: 'views', sidebarViews: ['bots'], workspacePerspectiveExperiment: true, shared: { files: [], skills: [] } });
  write(path.join(profile, 'config.json'), { apiKey: 'OWNED_CONSULT_LOOPBACK_KEY', baseUrl: endpoint, model: 'owned-consultation-model', profiles: [] });
  await launch();
  const personal = await ipc('dispatchTask', { botId: worker, mode: 'text', title: 'RSI-FIXTURE-PERSONAL', instruction: 'RSI-FIXTURE-PERSONAL', requestId: 'rsi-e2e-personal' });
  assert.equal(personal.ok, true, JSON.stringify(personal));
  const result = await until(async () => {
    const tasks = (await ipc('listTasks', worker)).tasks;
    const row = tasks.find(item => item.id === personal.task.id);
    return row && ['done', 'failed', 'interrupted', 'canceled'].includes(row.status) && row;
  }, 'normal personal task settlement');
  assert.equal(result.status, 'done', JSON.stringify(result));
  const personalTool = Object.values(receipt.toolReceipts['RSI-FIXTURE-PERSONAL']).find(x => x?.id) ?? receipt.toolReceipts['RSI-FIXTURE-PERSONAL'];
  assert.equal(personalTool.taskId, personal.task.id);
  assert.equal(personalTool.advice.decision, 'observe');
  receipt.checks.push('Personal TaskBoard calls only the scoped consultation tool and settles');
  const team = await scopeWithTask('RSI-FIXTURE-WORKSPACE', true);
  const teamTool = Object.values(receipt.toolReceipts['RSI-FIXTURE-WORKSPACE']).find(x => x?.id) ?? receipt.toolReceipts['RSI-FIXTURE-WORKSPACE'];
  assert.equal(teamTool.taskId, team.taskId);
  assert.equal(teamTool.advice.decision, 'observe');
  const noExpert = await scopeWithTask('RSI-FIXTURE-NO-EXPERT', false);
  assert.equal((await ipc('botTaskReflection', { ...noExpert, action: 'consult', query: { question: '当前有专用咨询 Bot 吗？' } })).code,
    'RSI_CONSULT_UNAVAILABLE');
  assert.equal(receipt.expertRequests.length, 2);
  receipt.checks.push('Same-space RsiBot responds and missing same-space expert allows normal settlement');
  assert.equal((await consultStatus(team, teamTool.id)).receipt.id, teamTool.id);
  assert.equal((await consultStatus(noExpert, teamTool.id)).code, 'RSI_CONSULT_NOT_FOUND');
  const owner = { ...team, action: 'consult', query: { question: '负责人：缺什么证据？' } };
  const manual = await ipc('botTaskReflection', owner);
  assert.equal(manual.receipt.status, 'completed');
  assert.equal(manual.receipt.taskId, team.taskId);
  assert.equal((await ipc('botTaskReflection', owner)).receipt.id, manual.receipt.id);
  await close(); await launch();
  assert.equal((await consultStatus(team, teamTool.id)).receipt.taskId, team.taskId);
  assert.equal((await consultStatus(team, manual.receipt.id)).receipt.advice.decision, 'observe');
  assert.equal(receipt.expertRequests.length, 3);
  receipt.checks.push('Authorized receipts survive restart and replay; a different instance cannot read them');
  assert.deepEqual(receipt.errors, []);
}

run().catch(error => { failed = error; console.error(error.stack); })
  .finally(async () => {
    try { await close(); } catch (error) { failed ||= error; console.error(error.stack); }
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    write(path.join(evidence, 'verification.json'), { ...receipt, ok: !failed, failure: failed?.message ?? null });
    console.log(JSON.stringify({ ok: !failed, evidence, checks: receipt.checks.length, expertRequests: receipt.expertRequests.length }));
    process.exitCode = failed ? 1 : 0;
  });
