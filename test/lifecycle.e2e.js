#!/usr/bin/env node
'use strict';
// Real Electron lifecycle acceptance. All data, HTTP responses and subprocesses
// belong to this test. No external account, installed agent or paid API is used.
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { _electron } = require('playwright-core');
const { fingerprint } = require('../scripts/build-manifest');

const root = path.resolve(__dirname, '..');
const expectedPackage = require('../package.json');
const selected = process.env.OPENBOT_E2E_APP && path.resolve(process.env.OPENBOT_E2E_APP);
const executable = selected && (selected.endsWith('.app') ? path.join(selected, 'Contents/MacOS/OpenBot') : selected);
const output = process.env.OPENBOT_E2E_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-lifecycle-evidence-'));
const owned = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-lifecycle-owned-'));
const dir = path.join(owned, 'userdata'), probe = path.join(owned, 'cli');
const script = path.join(probe, 'lifecycle-worker.js'), launcher = path.join(probe, 'lifecycle-worker');
const agentId = 'owned-lifecycle-worker', fixtureKey = 'OWNED_LIFECYCLE_API_KEY_ONLY';
const ids = { cliVictim: 'lifecycle_cli_victim', cliSurvivor: 'lifecycle_cli_survivor',
  apiVictim: 'lifecycle_api_victim', apiSurvivor: 'lifecycle_api_survivor', queue: 'lifecycle_queue' };
const results = [], requests = [], nativeLogs = [], runtimeErrors = [], checkpoints = [], launches = [], cleanup = [];
const responses = new Map(), streamIds = {};
let app, page, actualBuild, identity, origin, failure = null, launchCount = 0, shutdownChecks = [], queueTasks = [];
fs.mkdirSync(output, { recursive: true });
fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
fs.mkdirSync(probe, { recursive: true, mode: 0o700 });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const record = (name, detail = {}) => { results.push({ name, ok: true, ...detail }); console.log('PASS | ' + name); };
async function until(fn, label, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (await fn()) return; await sleep(60); }
  throw new Error('Timeout: ' + label);
}
function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { if (error.code === 'ESRCH') return false; throw error; }
}
function processEvents() {
  const file = path.join(probe, 'events.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
}
function readDisk(name = 'bots.json') { return JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); }
function write(name, value) { fs.writeFileSync(path.join(dir, name), JSON.stringify(value, null, 2) + '\n', { mode: 0o600 }); }
function fixtureBot(id, label, native) {
  return { id, name: '生命周期验收 ' + label, avatar: native ? 'orbit' : 'sprout', color: '#7aa2f7',
    model: 'owned-lifecycle-' + label.toLowerCase(), persona: 'Owned lifecycle acceptance', temperature: 0,
    toolsEnabled: false, messages: [{ id: 'retained_' + id, role: 'user', text: 'RETAINED_' + label, ts: 1 }],
    files: [], skills: [], channels: {}, memory: { profile: '', journal: [] },
    agent: native ? { id: agentId, name: '生命周期验收执行器', transport: 'cli', model: '' } : null };
}
function makeFixture() {
  fs.writeFileSync(script, `'use strict';
const fs=require('fs'),path=require('path'),dir=${JSON.stringify(probe)};
if(process.argv.includes('--version')){console.log('owned-lifecycle-worker 1.0.0');process.exit(0);}
let input='';process.stdin.setEncoding('utf8');process.stdin.on('data',chunk=>input+=chunk);
process.stdin.on('end',()=>{
 const match=input.match(/LIFECYCLE_(CLI_VICTIM|CLI_SURVIVOR|QUIT_RUNNING|QUIT_QUEUED|BLOCKED_CLI|BLOCKED_TASK)/);
 if(!match){console.error('Missing owned lifecycle case');process.exit(2);}
 const label=match[1],event=kind=>fs.appendFileSync(path.join(dir,'events.jsonl'),JSON.stringify({event:kind,label,pid:process.pid,at:Date.now()})+'\\n');
 event('started');console.log(JSON.stringify({type:'text',text:'LIFECYCLE_'+label+'_STARTED'}));
 process.on('SIGTERM',()=>{event('stopped');console.log(JSON.stringify({type:'text',text:'LIFECYCLE_'+label+'_LATE_AFTER_CANCEL'}));setTimeout(()=>process.exit(0),60);});
 if(label==='QUIT_QUEUED'||label.startsWith('BLOCKED')){event('unexpected-start');process.exit(91);return;}
 setInterval(()=>{if(fs.existsSync(path.join(dir,'complete-'+label))){event('finished');console.log(JSON.stringify({type:'text',text:'LIFECYCLE_'+label+'_COMPLETED'}));process.exit(0);}},30);
});
`, { mode: 0o600 });
  const quote = value => "'" + value.replace(/'/g, "'\\''") + "'";
  fs.writeFileSync(launcher, '#!/bin/sh\nexec ' + quote(process.execPath) + ' ' + quote(script) + ' "$@"\n', { mode: 0o700 });
  write('config.json', { apiKey: fixtureKey, baseUrl: origin + '/v1', model: 'owned-lifecycle-default' });
  write('bots.json', { version: 3, activeId: ids.cliVictim, primaryBotId: ids.cliSurvivor, configOpen: false,
    showProgress: true, showToolDetails: false,
    bots: [fixtureBot(ids.cliVictim, 'CLI_VICTIM', true), fixtureBot(ids.cliSurvivor, 'CLI_SURVIVOR', true),
      fixtureBot(ids.apiVictim, 'API_VICTIM', false), fixtureBot(ids.apiSurvivor, 'API_SURVIVOR', false),
      fixtureBot(ids.queue, 'QUEUE', true)], shared: { files: [], skills: [] } });
}
function delta(res, label, suffix) {
  return res.write('data: ' + JSON.stringify({ choices: [{ index: 0,
    delta: { content: 'LIFECYCLE_' + label + '_' + suffix }, finish_reason: null }] }) + '\n\n');
}
function finishResponse(label, suffix) {
  const item = responses.get(label); assert(item, 'owned response exists: ' + label);
  item.request.finishAttempt = suffix;
  try { delta(item.res, label, suffix); item.res.end('data: [DONE]\n\n'); }
  catch (error) { item.request.finishError = error.message; }
}
const server = http.createServer(async (req, res) => {
  const entry = { method: req.method, url: req.url, at: Date.now() }; requests.push(entry);
  try {
    assert.equal(req.headers.authorization, 'Bearer ' + fixtureKey);
    assert.equal(req.method, 'POST'); assert.equal(req.url, '/v1/chat/completions');
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw), text = body.messages.map(message => typeof message.content === 'string' ? message.content : '').join('\n');
    const label = text.match(/LIFECYCLE_(API_VICTIM|API_SURVIVOR|BLOCKED_API)/)?.[1];
    Object.assign(entry, { label: label || 'UNEXPECTED', model: body.model, stream: body.stream });
    assert(label && label !== 'BLOCKED_API', 'unexpected model execution'); assert.equal(body.stream, true);
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    res.flushHeaders(); delta(res, label, 'STARTED');
    res.on('close', () => { entry.closedAt = Date.now(); entry.closedBeforeFinish = !entry.finishAttempt; });
    responses.set(label, { res, request: entry });
  } catch (error) {
    entry.error = error.message;
    if (!res.headersSent) res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Owned lifecycle fixture: ' + error.message } }));
  }
});
async function inspectBuild(sourceIdentity) {
  const actual = await app.evaluate(({ app }) => {
    const load = process.getBuiltinModule('module').createRequire(app.getAppPath() + '/package.json');
    const fs = load('fs'), path = load('path'), crypto = load('crypto'), files = {};
    const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
    const visit = name => {
      const file = path.join(app.getAppPath(), name);
      if (fs.statSync(file).isDirectory()) fs.readdirSync(file).sort().forEach(child => visit(name + '/' + child));
      else files[name] = hash(fs.readFileSync(file));
    };
    ['main.js', 'preload.js', 'LICENSE', 'THIRD_PARTY_LICENSES.txt', 'src', 'renderer'].forEach(visit);
    const buildFile = path.join(app.getAppPath(), 'build-info.json');
    const build = fs.existsSync(buildFile) ? JSON.parse(fs.readFileSync(buildFile, 'utf8')) : null;
    const pkg = load(app.getAppPath() + '/package.json');
    return { version: app.getVersion(), packaged: app.isPackaged, appPath: app.getAppPath(), userData: app.getPath('userData'),
      executablePath: process.execPath, runtimeSha256: hash(JSON.stringify(files)),
      packageIdentity: { name: pkg.name, version: pkg.version, main: pkg.main, dependencies: pkg.dependencies },
      buildInfoVersion: build && build.version || null, sourceSha256: build && build.sourceSha256 || null };
  });
  assert.equal(actual.version, expectedPackage.version); assert.equal(actual.userData, dir);
  assert.deepEqual(actual.packageIdentity, { name: expectedPackage.name, version: expectedPackage.version,
    main: expectedPackage.main, dependencies: expectedPackage.dependencies });
  const runtimeFiles = Object.fromEntries(Object.entries(sourceIdentity.files).filter(([name]) => !['package.json', 'package-lock.json'].includes(name)));
  assert.equal(actual.runtimeSha256, sha(JSON.stringify(runtimeFiles)), 'actual ASAR runtime files match this source');
  if (executable) {
    assert.equal(actual.packaged, true); assert.equal(fs.realpathSync(actual.executablePath), fs.realpathSync(executable));
    assert(actual.appPath.endsWith('app.asar'), 'release acceptance requires an actual ASAR package');
    assert.equal(actual.buildInfoVersion, expectedPackage.version); assert.equal(actual.sourceSha256, sourceIdentity.sourceSha256);
    actual.asarSha256 = sha(fs.readFileSync(actual.appPath));
    if (process.env.OPENBOT_E2E_ASAR_SHA256) assert.equal(actual.asarSha256, process.env.OPENBOT_E2E_ASAR_SHA256, 'frozen ASAR identity');
  } else {
    assert.equal(actual.packaged, false); assert.equal(path.resolve(actual.appPath), root); actual.sourceSha256 = sourceIdentity.sourceSha256;
  }
  return { ...actual, candidateSource: !actual.packaged, versionMeaning: actual.packaged ?
    'Actual packaged App, executable, embedded build fingerprint and ASAR runtime verified' : 'Unpackaged candidate source acceptance only' };
}
async function launch() {
  const env = { ...process.env, OPENBOT_USERDATA: dir, OPENBOT_AGENT_ENGINE: 'pi' };
  for (const key of Object.keys(env)) if (/^(ELECTRON_RUN_AS_NODE|NODE_OPTIONS|GROKBOT_USERDATA)$|(?:API_KEY|API_BASE|BASE_URL)$/.test(key)) delete env[key];
  const sourceIdentity = fingerprint();
  app = await _electron.launch({ executablePath: executable || require('electron'), args: executable ? [] : [root], cwd: root, env, timeout: 20000 });
  launchCount++;
  const child = app.process(), launch = launchCount;
  for (const [stream, pipe] of [['stdout', child.stdout], ['stderr', child.stderr]]) if (pipe) {
    pipe.on('data', chunk => nativeLogs.push({ launch, stream, text: String(chunk) }));
  }
  page = await app.firstWindow(); page.on('pageerror', error => runtimeErrors.push({ launch, message: error.message }));
  await page.locator('.bot-item').first().waitFor();
  const build = await inspectBuild(sourceIdentity); if (actualBuild) assert.deepEqual(build, actualBuild); else actualBuild = build;
  const host = (await page.evaluate(() => window.grokbot.info())).executionHost;
  assert(host.available && host.id); if (identity) assert.equal(host.id, identity.id); else identity = host;
  await app.evaluate(({ app }, { launcher, agentId }) => {
    const load = process.getBuiltinModule('module').createRequire(app.getAppPath() + '/package.json');
    // Restrict discovery and execution to the owned fixture. No real installed
    // agent catalog entry is probed or executed by the acceptance.
    load(app.getAppPath() + '/src/agents').CATALOG.splice(0, Infinity, {
      id: agentId, name: '生命周期验收执行器', bin: launcher, cli: { args: [], stdin: true }
    });
  }, { launcher, agentId });
  await page.evaluate(() => {
    window.__lifecycleEvents = [];
    for (const [method, kind] of [['onDelta', 'delta'], ['onDone', 'done'], ['onError', 'error'], ['onStatus', 'status']]) {
      window.grokbot[method](event => window.__lifecycleEvents.push({ kind, ...event }));
    }
  });
  await sleep(500); launches.push({ launch, pid: child.pid, hostId: host.id, sourceSha256: build.sourceSha256, asarSha256: build.asarSha256 || null });
}
async function events() { return page.evaluate(() => window.__lifecycleEvents); }
async function chat(botId, label) {
  await page.locator('.bot-item[data-id="' + botId + '"]').click();
  await page.locator('#chat-input').fill('LIFECYCLE_' + label);
  await page.locator('#btn-send').click();
  await until(async () => {
    const first = (await events()).find(event => event.kind === 'delta' && String(event.text).includes('LIFECYCLE_' + label + '_STARTED'));
    if (first) streamIds[label] = first.streamId;
    return !!first;
  }, label + ' actual chat starts');
}
async function deleteBot(botId) {
  await page.locator('.bot-item[data-id="' + botId + '"]').click();
  if (!await page.locator('#btn-del').isVisible()) { await page.locator('#btn-more').click(); await page.locator('#toggle-config').click(); }
  await page.locator('#btn-del').click(); await page.locator('#del-yes').click();
  await until(() => page.evaluate(async id => !(await window.grokbot.loadState()).bots.some(bot => bot.id === id), botId), 'UI deletion persisted: ' + botId);
}
async function capture(label) {
  const state = await page.evaluate(() => window.grokbot.loadState());
  const tasks = (await page.evaluate(() => window.grokbot.listTasks())).tasks;
  const snapshot = { label, state, disk: readDisk(), tasks, events: await events(), processEvents: processEvents(), requests };
  checkpoints.push({ label, botIds: state.bots.map(bot => bot.id), taskStatuses: tasks.map(({ id, status }) => ({ id, status })) });
  fs.writeFileSync(path.join(output, 'lifecycle-' + label + '.json'), JSON.stringify(snapshot, null, 2) + '\n');
  return snapshot;
}
async function dispatch(label) {
  const response = await page.evaluate(req => window.grokbot.dispatchTask(req), {
    botId: ids.queue, agentId, transport: 'cli', title: label, instruction: 'LIFECYCLE_' + label
  });
  assert(response.ok, JSON.stringify(response)); return response.task;
}
async function installQuitGate() {
  await app.evaluate(({ app }) => {
    const load = process.getBuiltinModule('module').createRequire(app.getAppPath() + '/package.json');
    const { AgentRuntime } = load(app.getAppPath() + '/src/agent-runtime');
    const original = AgentRuntime.prototype.closeAll;
    const gate = global.__lifecycleQuit = { entered: false, released: false, completed: false };
    const hold = new Promise(resolve => { gate.release = () => { gate.released = true; resolve(); }; });
    AgentRuntime.prototype.closeAll = async function (...args) {
      gate.entered = true; await hold;
      try { return await original.apply(this, args); } finally { gate.completed = true; }
    };
  });
}
async function releaseQuitGate() {
  if (app) await app.evaluate(() => { if (global.__lifecycleQuit && global.__lifecycleQuit.release) global.__lifecycleQuit.release(); }).catch(() => {});
}

(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); origin = 'http://127.0.0.1:' + server.address().port;
  makeFixture(); await launch(); assert.equal(requests.length, 0); assert.equal(processEvents().length, 0);
  record('实际App、版本、源码与ASAR身份一致，测试只使用独立数据和自有执行器', { packaged: actualBuild.packaged, sourceSha256: actualBuild.sourceSha256, asarSha256: actualBuild.asarSha256 || null });

  await chat(ids.cliVictim, 'CLI_VICTIM'); await chat(ids.cliSurvivor, 'CLI_SURVIVOR');
  const victim = processEvents().find(event => event.label === 'CLI_VICTIM' && event.event === 'started');
  const survivor = processEvents().find(event => event.label === 'CLI_SURVIVOR' && event.event === 'started');
  assert(victim && survivor && alive(victim.pid) && alive(survivor.pid));
  await deleteBot(ids.cliVictim);
  await until(() => !alive(victim.pid), 'deleted Bot direct CLI terminates');
  await until(async () => (await events()).some(event => event.kind === 'error' && event.streamId === streamIds.CLI_VICTIM), 'deleted CLI chat reports stop');
  assert(processEvents().some(event => event.label === 'CLI_VICTIM' && event.event === 'stopped'));
  assert(alive(survivor.pid)); assert(!processEvents().some(event => event.label === 'CLI_SURVIVOR' && event.event === 'stopped'));
  fs.writeFileSync(path.join(probe, 'complete-CLI_SURVIVOR'), 'allow explicitly');
  await until(async () => (await events()).some(event => event.kind === 'done' && event.streamId === streamIds.CLI_SURVIVOR && event.text.includes('COMPLETED')), 'other Bot direct CLI completes');
  const audit = await page.evaluate(() => window.grokbot.auditList());
  assert(audit.runs.some(run => run.id === streamIds.CLI_VICTIM && run.status === 'canceled'));
  record('真实界面删除Bot终止其直接CLI聊天，取消审计可查且另一Bot继续完成', { deletedPid: victim.pid, survivorPid: survivor.pid });

  await chat(ids.apiVictim, 'API_VICTIM'); await chat(ids.apiSurvivor, 'API_SURVIVOR');
  await deleteBot(ids.apiVictim);
  await until(() => responses.get('API_VICTIM').request.closedBeforeFinish, 'deleted API stream HTTP connection aborts');
  await until(async () => (await events()).some(event => event.kind === 'error' && event.streamId === streamIds.API_VICTIM && event.code === 'ABORTED'), 'deleted API stream reports ABORTED');
  assert(!responses.get('API_SURVIVOR').request.closedAt, 'other Bot API stream remains connected');
  finishResponse('API_VICTIM', 'LATE_AFTER_CANCEL'); finishResponse('API_SURVIVOR', 'COMPLETED');
  await until(async () => (await events()).some(event => event.kind === 'done' && event.streamId === streamIds.API_SURVIVOR && event.text.includes('COMPLETED')), 'other Bot API stream completes');
  record('真实界面删除Bot取消普通API连接并返回ABORTED，另一Bot流式回复继续完成');

  await sleep(500); const deleted = await capture('after-deletions');
  for (const state of [deleted.state, deleted.disk]) {
    assert(!state.bots.some(bot => [ids.cliVictim, ids.apiVictim].includes(bot.id)));
    for (const id of [ids.cliSurvivor, ids.apiSurvivor]) {
      const bot = state.bots.find(bot => bot.id === id); assert(bot);
      assert.equal(bot.messages.filter(message => message.role === 'bot' && message.text.includes('COMPLETED')).length, 1);
      assert.equal(bot.messages.filter(message => message.id === 'retained_' + id).length, 1);
    }
    assert(!JSON.stringify(state).includes('LATE_AFTER_CANCEL'));
  }
  assert(!deleted.events.some(event => event.kind === 'done' && [streamIds.CLI_VICTIM, streamIds.API_VICTIM].includes(event.streamId)));
  assert(!deleted.events.some(event => String(event.text).includes('LATE_AFTER_CANCEL')));
  record('取消后的CLI和HTTP迟到内容没有成功事件、没有回复回写，已删除Bot不会复活');

  queueTasks = [await dispatch('QUIT_RUNNING'), await dispatch('QUIT_QUEUED')];
  await until(() => processEvents().some(event => event.label === 'QUIT_RUNNING' && event.event === 'started'), 'real queued task executor starts');
  const queued = (await page.evaluate(() => window.grokbot.listTasks())).tasks.find(task => task.id === queueTasks[1].id);
  assert.equal(queued.status, 'queued');
  const running = processEvents().find(event => event.label === 'QUIT_RUNNING' && event.event === 'started');
  await installQuitGate();
  await app.evaluate(({ app }) => { app.quit(); });
  await until(() => app.evaluate(() => !!global.__lifecycleQuit?.entered), 'actual before-quit enters real runtime closeAll');
  await until(() => !alive(running.pid), 'existing runner settles during graceful-quit gate');
  assert(processEvents().some(event => event.label === 'QUIT_RUNNING' && event.event === 'stopped'));
  await until(() => page.evaluate(async id => (await window.grokbot.listTasks()).tasks.some(task =>
    task.id === id && task.status === 'interrupted'), queueTasks[0].id), 'shutdown runner is truthfully interrupted, never failed');
  assert(!processEvents().some(event => event.label === 'QUIT_QUEUED'), 'settling runner never pumps the queued CLI during quit');
  assert.equal((await app.evaluate(() => global.__lifecycleQuit.released)), false);
  const gateSnapshot = await capture('before-quit-held');
  assert(gateSnapshot.tasks.some(task => task.id === queueTasks[1].id && task.status === 'queued'));
  record('真实before-quit暂停期间，原执行器已停止，同Bot排队任务从未启动', { runningTask: queueTasks[0].id, queuedTask: queueTasks[1].id, stoppedPid: running.pid });

  const requestCount = requests.length, starts = processEvents().filter(event => event.event === 'started').length;
  shutdownChecks = await page.evaluate(async ({ ids, agentId }) => {
    const attempts = [
      ['chat-api', () => window.grokbot.chat({ botId: ids.apiSurvivor, streamId: 'blocked_api', model: 'owned-blocked', messages: [{ role: 'user', content: 'LIFECYCLE_BLOCKED_API' }] })],
      ['chat-cli', () => window.grokbot.chat({ botId: ids.cliSurvivor, streamId: 'blocked_cli', messages: [{ role: 'user', content: 'LIFECYCLE_BLOCKED_CLI' }] })],
      ['health-api', () => window.grokbot.checkRuntimeHealth(ids.apiSurvivor)],
      ['health-cli', () => window.grokbot.checkRuntimeHealth(ids.cliSurvivor)],
      ['task-dispatch', () => window.grokbot.dispatchTask({ botId: ids.queue, agentId, transport: 'cli', instruction: 'LIFECYCLE_BLOCKED_TASK', title: 'blocked' })]
    ];
    return Promise.all(attempts.map(async ([name, fn]) => {
      try { return { name, accepted: true, result: await fn() }; }
      catch (error) { return { name, accepted: false, message: error.message, code: error.code || null }; }
    }));
  }, { ids, agentId });
  assert.equal(shutdownChecks.length, 5);
  for (const attempt of shutdownChecks) { assert.equal(attempt.accepted, false, attempt.name); assert.match(attempt.message, /APP_SHUTTING_DOWN/, attempt.name); }
  await sleep(250); assert.equal(requests.length, requestCount);
  assert.equal(processEvents().filter(event => event.event === 'started').length, starts);
  assert.equal((await page.evaluate(() => window.grokbot.listTasks())).tasks.length, queueTasks.length);
  record('退出期间真实聊天、健康检查和派单桥接全部拒绝APP_SHUTTING_DOWN，不产生新请求或CLI', { attempts: shutdownChecks.map(attempt => attempt.name) });

  const beforeRestart = await capture('before-quit-release'), beforeEvents = processEvents();
  const quittingApp = app, quittingProcess = app.process();
  await releaseQuitGate();
  await until(() => !alive(quittingProcess.pid), 'real app process exits after graceful cleanup gate releases');
  await quittingApp.close().catch(() => {}); app = null; page = null;
  assert(processEvents().filter(event => event.event === 'started').every(event => !alive(event.pid)));
  assert(!processEvents().some(event => event.label === 'QUIT_QUEUED' || event.label.startsWith('BLOCKED')));
  assert.equal(requests.length, requestCount);
  record('放行清理后实际App正常退出，所有自有子进程已退出且排队任务没有抢跑', { appPid: quittingProcess.pid });

  await launch(); await sleep(500); const restarted = await capture('cold-restart');
  assert.deepEqual(processEvents(), beforeEvents, 'cold restart must never replay CLI work'); assert.equal(requests.length, requestCount);
  assert(!restarted.state.bots.some(bot => [ids.cliVictim, ids.apiVictim].includes(bot.id)));
  for (const task of queueTasks) {
    const retained = restarted.tasks.find(item => item.id === task.id); assert(retained);
    assert.equal(retained.status, 'interrupted', 'shutdown work is interrupted, never failed or replayed');
  }
  assert.equal(restarted.tasks.find(task => task.id === queueTasks[1].id).status, 'interrupted');
  for (const id of [ids.cliSurvivor, ids.apiSurvivor]) {
    assert.deepEqual(restarted.state.bots.find(bot => bot.id === id), beforeRestart.state.bots.find(bot => bot.id === id));
  }
  assert.equal(runtimeErrors.length, 0);
  record('冷启动保留已完成会话与删除结果，未执行排队任务如实中断，不重放CLI或模型请求');
})().catch(error => {
  failure = { message: error.message, stack: error.stack }; console.error(error.stack || error); process.exitCode = 1;
}).finally(async () => {
  if (page && !page.isClosed()) {
    try { await capture('final-live'); } catch (error) { nativeLogs.push({ captureFailure: error.message }); }
    try { fs.writeFileSync(path.join(output, 'lifecycle-dom.txt'), await page.locator('body').innerText()); } catch (_) {}
  }
  await releaseQuitGate();
  if (app) await app.close().catch(error => { if (!failure) { failure = { message: 'App cleanup: ' + error.message }; process.exitCode = 1; } });
  const ownedStarts = processEvents().filter(event => event.event === 'started');
  for (const event of ownedStarts) if (alive(event.pid)) {
    cleanup.push({ pid: event.pid, label: event.label, signal: 'SIGKILL', reason: 'Final cleanup of owned fixture only' });
    try { process.kill(-event.pid, 'SIGKILL'); } catch (_) { try { process.kill(event.pid, 'SIGKILL'); } catch (_) {} }
  }
  try { await until(() => ownedStarts.every(event => !alive(event.pid)), 'owned fixture cleanup', 5000); }
  catch (error) { if (!failure) { failure = { message: 'Fixture cleanup: ' + error.message }; process.exitCode = 1; } }
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  const receipt = { ok: !failure && results.length === 8, generatedAt: new Date().toISOString(), version: expectedPackage.version,
    versionMeaning: actualBuild ? actualBuild.versionMeaning : 'Build identity unverified; no acceptance claim',
    actualBuild: actualBuild || null, selectedExecutable: executable || null, sourceRoot: root,
    environment: 'Real Electron UI and IPC + owned streaming HTTP and real CLI subprocesses + actual before-quit with scoped runtime cleanup gate',
    userDataIsolated: true, realProviders: false, realAccounts: false, productionSourceModified: false,
    hostId: identity?.id || null, results, passed: results.length, failed: failure ? 1 : 0,
    shutdownChecks, queueTasks, streamIds, launches, checkpoints, requests, runtimeErrors,
    processEvents: processEvents(), cleanup, ...(failure ? { failure } : {}) };
  fs.writeFileSync(path.join(output, 'lifecycle-receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
  fs.writeFileSync(path.join(output, 'lifecycle-native-log.json'), JSON.stringify(nativeLogs, null, 2) + '\n');
  for (const stream of ['stdout', 'stderr']) fs.writeFileSync(path.join(output, 'lifecycle-' + stream + '.log'),
    nativeLogs.filter(item => item.stream === stream).map(item => item.text).join(''));
  fs.writeFileSync(path.join(output, 'lifecycle-process-events.json'), JSON.stringify(processEvents(), null, 2) + '\n');
  fs.writeFileSync(path.join(output, 'lifecycle-requests.json'), JSON.stringify(requests, null, 2) + '\n');
  if (fs.existsSync(path.join(probe, 'events.jsonl'))) fs.copyFileSync(path.join(probe, 'events.jsonl'), path.join(output, 'lifecycle-cli-events.jsonl'));
  if (fs.existsSync(script)) fs.copyFileSync(script, path.join(output, 'lifecycle-owned-worker.js'));
  console.log(results.length + '/8 passed' + (failure ? '; failed' : ''));
  fs.rmSync(owned, { recursive: true, force: true });
});
