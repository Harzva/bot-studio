#!/usr/bin/env node
'use strict';
// Real Electron, fresh isolated data and owned HTTP/CLI fixtures only.
// No external provider, subscription or real credential is used.
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const { _electron } = require('playwright-core');
const { fingerprint } = require('../scripts/build-manifest');

const root = path.resolve(__dirname, '..');
const output = process.env.OPENBOT_E2E_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-prototype-evidence-'));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-prototype-user-'));
const probe = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-prototype-process-'));
fs.mkdirSync(output, { recursive: true });
const expectedVersion = require('../package.json').version;
const modelA = 'prototype-model-a', modelB = 'prototype-model-b';
const fixtureKey = 'prototype-owned-test-key';
const victimId = 'prototype_victim', survivorId = 'prototype_survivor';
const results = [], requests = [];
let app, testedBuild, identity, modelsRequests = 0, failure = null;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, label, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (await fn()) return; await sleep(60); }
  throw new Error('Timeout: ' + label);
}
function record(name, ok, detail = {}) {
  assert(ok, name);
  results.push({ name, ok: true, ...detail });
  console.log('PASS | ' + name);
}
function processAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { if (error.code === 'ESRCH') return false; throw error; }
}
function processEvents() {
  const file = path.join(probe, 'events.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
}
function bot(id, name) {
  return { id, name, model: modelA, avatar: 'orbit', color: '#7aa2f7', persona: 'Owned prototype process test',
    toolsEnabled: false, temperature: 0, messages: [], files: [], skills: [], channels: {},
    memory: { profile: '', journal: [] }, agent: { id: 'prototype-worker', name: '原型测试执行器', transport: 'cli', model: '' } };
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.headers.authorization !== 'Bearer ' + fixtureKey) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Owned fixture key required' } }));
      return;
    }
    if (req.method === 'GET' && req.url === '/v1/models') {
      modelsRequests++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: modelA }, { id: modelB }] }));
      return;
    }
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      res.writeHead(404); res.end(); return;
    }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    requests.push({ model: body.model, stream: body.stream === true });
    if (![modelA, modelB].includes(body.model)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Fixture rejects unexpected model', code: 'unknown_model' } }));
      return;
    }
    const text = body.model === modelA ? 'PROTOTYPE_MODEL_A_OK' : 'PROTOTYPE_MODEL_B_OK';
    if (body.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      res.write('data: ' + JSON.stringify({ model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] }) + '\n\n');
      res.write('data: ' + JSON.stringify({ model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + '\n\n');
      res.end('data: [DONE]\n\n');
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ model: body.model, choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }] }));
    }
  } catch (error) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: error.message } }));
  }
});

async function inspectBuild() {
  const actual = await app.evaluate(({ app }) => {
    const load = process.getBuiltinModule('module').createRequire(app.getAppPath() + '/package.json');
    const fs = load('fs'), path = load('path');
    const file = path.join(app.getAppPath(), 'build-info.json');
    const build = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
    return { version: load(app.getAppPath() + '/package.json').version, packaged: app.isPackaged,
      sourceSha256: build && build.sourceSha256 || null };
  });
  assert.equal(actual.version, expectedVersion, 'actual App version must match test source');
  if (process.env.OPENBOT_E2E_APP) {
    assert(actual.packaged, 'packaged acceptance needs a packaged App');
    assert.equal(actual.sourceSha256, fingerprint().sourceSha256, 'actual App source must match current runtime');
  }
  return actual;
}

(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const env = { ...process.env, OPENBOT_USERDATA: dir, OPENBOT_AGENT_ENGINE: 'pi' };
  for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'OPENBOT_API_KEY', 'XAI_API_KEY', 'GROK_API_KEY', 'OPENBOT_API_BASE', 'GROK_API_BASE']) delete env[key];
  const executable = process.env.OPENBOT_E2E_APP;
  const launch = () => _electron.launch({ executablePath: executable || require('electron'), args: executable ? [] : [root], cwd: root, env, timeout: 20000 });
  app = await launch();
  let page = await app.firstWindow();
  await page.waitForSelector('.bot-item');
  testedBuild = await inspectBuild();
  await until(() => page.evaluate(async () => { const s = await window.grokbot.loadState(); return s && s.bots && s.bots.length; }), 'fresh Bot data saved');
  const fresh = await page.evaluate(() => window.grokbot.loadState());
  const apiId = fresh.activeId || fresh.bots[0].id;
  identity = (await page.evaluate(() => window.grokbot.info())).executionHost;
  assert(identity.available && identity.id, 'the prototype must have a verified local Host');
  await page.locator('.bot-item[data-id="' + apiId + '"]').click();
  await page.evaluate(() => { window.__prototypeErrors = []; window.grokbot.onError(error => window.__prototypeErrors.push({ code: error.code, message: error.message })); });

  await page.locator('#btn-settings').click();
  await page.locator('#set-key').fill(fixtureKey);
  await page.locator('#set-base').fill(origin + '/v1');
  await page.locator('#set-model').fill(modelA);
  await page.locator('#set-save').click();
  await page.locator('#set-mask').waitFor({ state: 'hidden' });
  await page.locator('#chat-input').fill('Reply with the owned prototype check.');
  await page.locator('#btn-send').click();
  await until(() => page.evaluate(async id => {
    const s = await window.grokbot.loadState();
    return s.bots.find(b => b.id === id).messages.some(m => m.role === 'bot' && m.text.includes('PROTOTYPE_MODEL_A_OK'));
  }, apiId), 'first reply through the explicitly entered model');
  let saved = JSON.parse(fs.readFileSync(path.join(dir, 'bots.json'), 'utf8'));
  record('全新数据在基础窗口保存模型后立即聊天，真实请求使用所填模型且Key不进入Bot数据',
    saved.bots.find(b => b.id === apiId).model === modelA && requests.length === 1 && requests[0].model === modelA &&
    !fs.readFileSync(path.join(dir, 'bots.json'), 'utf8').includes(fixtureKey) &&
    (await page.evaluate(() => window.__prototypeErrors)).length === 0);

  await page.locator('#btn-settings').click();
  await page.locator('#set-model').fill(modelB);
  const beforeTestChatRequests = requests.length;
  await page.locator('#set-test').click();
  await until(async () => modelsRequests === 1 && !await page.locator('#set-test').isDisabled(), 'GET/models connection check');
  const connectionText = await page.locator('#set-status').innerText();
  saved = JSON.parse(fs.readFileSync(path.join(dir, 'bots.json'), 'utf8'));
  record('测试连接先持久保存模型，只核查接口并明确尚未验证模型回复',
    saved.bots.find(b => b.id === apiId).model === modelB && requests.length === beforeTestChatRequests &&
    /尚未验证模型回复|(?:需|请).*(?:对话|发.*消息)|仅.*接口/.test(connectionText));
  await page.screenshot({ path: path.join(output, 'prototype-connection.png') });
  await page.locator('#set-close').click();

  // A real owned Node child is launched through the production native runner.
  // The survivor waits for an explicit fixture gate, so isolation does not
  // depend on a wall-clock race with the deletion UI.
  const script = path.join(probe, 'owned-worker.js'), launcher = path.join(probe, 'prototype-worker');
  fs.writeFileSync(script, `'use strict';
const fs=require('fs'),path=require('path'),dir=${JSON.stringify(probe)};
if(process.argv.includes('--version')){console.log('prototype-worker 1.0');process.exit(0);}
let input='';process.stdin.setEncoding('utf8');process.stdin.on('data',c=>input+=c);
process.stdin.on('end',()=>{
 const match=input.match(/PROTO_(VICTIM_RUNNING|VICTIM_QUEUED|SURVIVOR)/);if(!match)process.exit(2);
 const label=match[1],event=kind=>fs.appendFileSync(path.join(dir,'events.jsonl'),JSON.stringify({event:kind,label,pid:process.pid,at:Date.now()})+'\\n');
 fs.writeFileSync(path.join(dir,label+'.pid'),String(process.pid));event('started');
 process.on('SIGTERM',()=>{event('stopped');process.exit(0);});
 if(label==='SURVIVOR')setInterval(()=>{if(fs.existsSync(path.join(dir,'allow-survivor-complete'))){event('finished');console.log('## 结论\\nPROTO_SURVIVOR_OK');process.exit(0);}},30);
 else if(label==='VICTIM_QUEUED'){event('unexpected-queued-start');console.log('UNEXPECTED_QUEUED_START');process.exit(0);}
 else setInterval(()=>{},1000);
});
`, { mode: 0o600 });
  const quote = value => "'" + value.replace(/'/g, "'\\''") + "'";
  fs.writeFileSync(launcher, '#!/bin/sh\nexec ' + quote(process.execPath) + ' ' + quote(script) + ' "$@"\n', { mode: 0o700 });
  // Finish the first renderer's normal close/flush before preparing the next
  // fixture phase. An external IPC save followed by reload would let the old
  // renderer's beforeunload snapshot overwrite these test-only worker Bots.
  await app.close(); app = null;
  const withWorkers = JSON.parse(fs.readFileSync(path.join(dir, 'bots.json'), 'utf8'));
  withWorkers.bots.push(bot(victimId, '删除流程验收'), bot(survivorId, '独立工作验收'));
  fs.writeFileSync(path.join(dir, 'bots.json'), JSON.stringify(withWorkers), { mode: 0o600 });
  app = await launch(); page = await app.firstWindow();
  assert.deepEqual(await inspectBuild(), testedBuild);
  await page.waitForSelector('.bot-item[data-id="' + victimId + '"]');
  await app.evaluate(({ app }, launcher) => {
    const load = process.getBuiltinModule('module').createRequire(app.getAppPath() + '/package.json');
    load(app.getAppPath() + '/src/agents').CATALOG.push({ id: 'prototype-worker', name: '原型测试执行器', bin: launcher, cli: { args: [], stdin: true } });
  }, launcher);
  const retained = path.join(dir, 'spaces', victimId, 'files', 'retained-before-delete.txt');
  fs.mkdirSync(path.dirname(retained), { recursive: true, mode: 0o700 });
  fs.writeFileSync(retained, 'Retain user files while stopping deleted Bot work.');
  const dispatch = (botId, instruction) => page.evaluate(req => window.grokbot.dispatchTask(req), { botId, instruction, title: instruction, agentId: 'prototype-worker', transport: 'cli' });
  const running = await dispatch(victimId, 'PROTO_VICTIM_RUNNING'); assert(running.ok);
  const queued = await dispatch(victimId, 'PROTO_VICTIM_QUEUED'); assert(queued.ok);
  const survivor = await dispatch(survivorId, 'PROTO_SURVIVOR'); assert(survivor.ok);
  await until(() => ['VICTIM_RUNNING', 'SURVIVOR'].every(label => processEvents().some(e => e.event === 'started' && e.label === label)), 'two actual independent CLI processes');
  assert.equal((await page.evaluate(id => window.grokbot.listTasks(id), victimId)).tasks.find(t => t.id === queued.task.id).status, 'queued');
  await page.locator('.bot-item[data-id="' + victimId + '"]').click();
  if (!await page.locator('#btn-del').isVisible()) { await page.locator('#btn-more').click(); await page.locator('#toggle-config').click(); }
  await page.locator('#btn-del').click();
  await page.locator('#del-yes').click();
  await until(() => page.evaluate(async ({ botId, ids }) => {
    const s = await window.grokbot.loadState(), tasks = (await window.grokbot.listTasks(botId)).tasks;
    return !s.bots.some(b => b.id === botId) && ids.every(id => tasks.some(t => t.id === id && t.status === 'canceled'));
  }, { botId: victimId, ids: [running.task.id, queued.task.id] }), 'UI deletion cancels running and queued work');
  record('真实界面删除Bot后，正在运行与排队的派单均持久标为取消', true);
  const runningPid = Number(fs.readFileSync(path.join(probe, 'VICTIM_RUNNING.pid'), 'utf8'));
  await until(() => !processAlive(runningPid), 'deleted Bot native process terminated');
  const canceledEvents = processEvents();
  record('删除已终止实际CLI进程，排队派单从未启动',
    canceledEvents.some(e => e.label === 'VICTIM_RUNNING' && e.event === 'stopped') &&
    !canceledEvents.some(e => e.label === 'VICTIM_QUEUED'));
  const survivorPid = Number(fs.readFileSync(path.join(probe, 'SURVIVOR.pid'), 'utf8'));
  assert(processAlive(survivorPid), 'unrelated Bot still owns its live process');
  fs.writeFileSync(path.join(probe, 'allow-survivor-complete'), 'complete after deletion');
  await until(() => page.evaluate(async id => (await window.grokbot.listTasks()).tasks.some(t => t.id === id && t.status === 'done'), survivor.task.id), 'unrelated Bot task completes');
  const survivorTask = (await page.evaluate(id => window.grokbot.listTasks(id), survivorId)).tasks.find(t => t.id === survivor.task.id);
  record('删除一个Bot不停止另一Bot，它的真实执行进程继续完成',
    survivorTask.preview.includes('PROTO_SURVIVOR_OK') && processEvents().some(e => e.label === 'SURVIVOR' && e.event === 'finished') &&
    !processEvents().some(e => e.label === 'SURVIVOR' && e.event === 'stopped'));
  const deletedTasks = (await page.evaluate(id => window.grokbot.listTasks(id), victimId)).tasks;
  const afterDeleteState = await page.evaluate(() => window.grokbot.loadState());
  record('删除后不向不存在Bot回写结论，既有用户文件仍保留',
    !afterDeleteState.bots.some(b => b.id === victimId) && deletedTasks.every(t => t.status === 'canceled' && !t.preview) &&
    fs.readFileSync(retained, 'utf8') === 'Retain user files while stopping deleted Bot work.' &&
    fs.readdirSync(path.dirname(retained)).length === 1);

  const beforeRestartEvents = processEvents(), beforeRestartRequests = requests.length;
  const beforeRestartTasks = (await page.evaluate(() => window.grokbot.listTasks())).tasks.map(t => ({ id: t.id, status: t.status })).sort((a, b) => a.id.localeCompare(b.id));
  await app.close(); app = null;
  app = await launch(); page = await app.firstWindow(); await page.waitForSelector('.bot-item');
  const restartedBuild = await inspectBuild(); assert.deepEqual(restartedBuild, testedBuild);
  await sleep(500);
  const restartedState = await page.evaluate(() => window.grokbot.loadState());
  const restartedTasks = (await page.evaluate(() => window.grokbot.listTasks())).tasks.map(t => ({ id: t.id, status: t.status })).sort((a, b) => a.id.localeCompare(b.id));
  const restartedHost = (await page.evaluate(() => window.grokbot.info())).executionHost;
  assert.deepEqual(restartedTasks, beforeRestartTasks);
  assert.deepEqual(processEvents(), beforeRestartEvents);
  record('冷启动保留所选模型和取消结果，不复活Bot、不重放派单或模型请求',
    !restartedState.bots.some(b => b.id === victimId) && restartedState.bots.find(b => b.id === apiId).model === modelB &&
    restartedHost.id === identity.id && restartedHost.available && requests.length === beforeRestartRequests &&
    !fs.readFileSync(path.join(dir, 'bots.json'), 'utf8').includes(fixtureKey));
  await page.locator('.bot-item[data-id="' + apiId + '"]').click();
  await page.locator('#btn-settings').click(); assert.equal(await page.locator('#set-model').inputValue(), modelB);
  await page.locator('#set-close').click();
  await page.locator('#chat-input').fill('Verify the saved second model.'); await page.locator('#btn-send').click();
  await until(() => page.evaluate(async id => (await window.grokbot.loadState()).bots.find(b => b.id === id).messages.some(m => m.role === 'bot' && m.text.includes('PROTOTYPE_MODEL_B_OK')), apiId), 'saved second model replies after restart');
  record('重启后的实际聊天使用已保存模型，未回退到初始默认模型',
    requests.length === beforeRestartRequests + 1 && requests.at(-1).model === modelB && requests.every(r => [modelA, modelB].includes(r.model)));
})().catch(error => {
  failure = { message: error.message, stack: error.stack };
  console.error(error.stack || error);
  process.exitCode = 1;
}).finally(async () => {
  if (app) await app.close().catch(error => { if (!failure) { failure = { message: 'App cleanup: ' + error.message }; process.exitCode = 1; } });
  // Every PID below was written by this test's owned process fixture.
  for (const event of processEvents().filter(event => event.event === 'started')) {
    if (processAlive(event.pid)) {
      try { process.kill(-event.pid, 'SIGKILL'); } catch (_) { try { process.kill(event.pid, 'SIGKILL'); } catch (_) {} }
    }
  }
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  const receipt = { version: expectedVersion, actualBuild: testedBuild || null,
    environment: 'Real isolated Electron, localhost model and owned native CLI processes; no paid provider requests',
    generatedAt: new Date().toISOString(), hostId: identity && identity.id || null,
    realProviders: false, results, passed: results.length, failed: failure ? 1 : 0,
    requests, modelsRequests, processEvents: processEvents(), ...(failure ? { failure } : {}) };
  fs.writeFileSync(path.join(output, 'prototype-receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
  console.log(results.length + '/8 passed' + (failure ? '; failed' : ''));
});
