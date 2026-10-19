#!/usr/bin/env node
'use strict';
// Native task-result acceptance. OPENBOT_E2E_APP selects an exact packaged
// executable; otherwise source Electron is used. Every CLI and data file is
// owned by this test. No production source, account or provider is modified.
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const { _electron } = require('playwright-core');
const { fingerprint } = require('../scripts/build-manifest');

const root = path.resolve(__dirname, '..');
const expectedVersion = require('../package.json').version;
const executable = process.env.OPENBOT_E2E_APP && path.resolve(process.env.OPENBOT_E2E_APP);
const output = process.env.OPENBOT_E2E_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-task-results-evidence-'));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-task-results-user-'));
const probe = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-task-results-cli-'));
const botId = 'task_results_owned', agentId = 'task-results-owned';
const results = [], requests = [], launches = [], runtimeErrors = [], nativeLogs = [], faults = [], checkpoints = [];
const fixtureCleanup = [];
let app, page, actualBuild, identity, failure = null, origin, launchCount = 0;
fs.mkdirSync(output, { recursive: true });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const clone = value => JSON.parse(JSON.stringify(value));
const record = (name, ok, detail = {}) => { assert(ok, name); results.push({ name, ok: true, ...detail }); console.log('PASS | ' + name); };
async function until(fn, label, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (await fn()) return; await sleep(60); }
  throw new Error('Timeout: ' + label);
}
function processAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { if (error.code === 'ESRCH') return false; throw error; }
}
function processEvents() {
  const file = path.join(probe, 'events.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
}
function cleanupOwned(event, signal, reason) {
  assert(event && event.event === 'started' && Number.isSafeInteger(event.pid), 'cleanup must use an owned CLI start record');
  if (!processAlive(event.pid)) return;
  let target = 'process-group';
  try { process.kill(-event.pid, signal); }
  catch (_) { target = 'pid'; process.kill(event.pid, signal); }
  fixtureCleanup.push({ pid: event.pid, label: event.label, signal, reason, target, at: new Date().toISOString() });
}
function readDisk() { return JSON.parse(fs.readFileSync(path.join(dir, 'bots.json'), 'utf8')); }
function artifacts(state, id) {
  const bot = state.bots.find(item => item.id === botId);
  assert(bot, 'owned Bot must remain present');
  return { messages: (bot.messages || []).filter(item => item && (item.taskId === id || item.id === 'msg_' + id)),
    files: (bot.files || []).filter(item => item && item.id === 'f_' + id),
    journal: (bot.memory && bot.memory.journal || []).filter(item => item && item.taskId === id) };
}
async function inspectBuild() {
  const actual = await app.evaluate(({ app }) => {
    const load = process.getBuiltinModule('module').createRequire(app.getAppPath() + '/package.json');
    const fs = load('fs'), path = load('path'), file = path.join(app.getAppPath(), 'build-info.json');
    const build = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
    return { version: app.getVersion(), packageVersion: load(app.getAppPath() + '/package.json').version,
      packaged: app.isPackaged, appPath: app.getAppPath(), userData: app.getPath('userData'), executablePath: process.execPath,
      buildInfoVersion: build && build.version || null, sourceSha256: build && build.sourceSha256 || null };
  });
  assert.equal(actual.version, expectedVersion, 'actual runtime version must match the source package');
  assert.equal(actual.packageVersion, expectedVersion, 'actual package version must match the source package');
  assert.equal(actual.userData, dir, 'only isolated owned userData may be used');
  if (executable) {
    assert.equal(actual.packaged, true, 'OPENBOT_E2E_APP requires a packaged App');
    assert.equal(fs.realpathSync(actual.executablePath), fs.realpathSync(executable));
    assert.equal(actual.buildInfoVersion, expectedVersion);
    assert.equal(actual.sourceSha256, fingerprint().sourceSha256, 'packaged runtime fingerprint must match the current source');
  } else {
    assert.equal(actual.packaged, false);
    assert.equal(path.resolve(actual.appPath), root);
    actual.sourceSha256 = fingerprint().sourceSha256;
  }
  return { ...actual, candidateSource: !actual.packaged,
    versionMeaning: actual.packaged ? 'Actual packaged App ' + actual.packageVersion + '; runtime source fingerprint verified' :
      'Candidate source package ' + actual.packageVersion + '; unpackaged Electron acceptance only' };
}
const server = http.createServer(async (req, res) => {
  // Any unexpected model request remains local and fails the acceptance.
  requests.push({ method: req.method, url: req.url });
  req.resume(); res.writeHead(503, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: { message: 'Task-result acceptance never requests a model' } }));
});
const script = path.join(probe, 'owned-result-worker.js'), launcher = path.join(probe, 'owned-result-worker');
function makeFixture() {
  fs.writeFileSync(script, `'use strict';
const fs=require('fs'),path=require('path'),dir=${JSON.stringify(probe)};
if(process.argv.includes('--version')){console.log('owned-result-worker 1.0.0');process.exit(0);}
let input='';process.stdin.setEncoding('utf8');process.stdin.on('data',chunk=>input+=chunk);
process.stdin.on('end',()=>{
 const match=input.match(/RESULT_CASE_(DONE_LONG|FAILURE|CANCEL|FILE_RETRY|SAVE_RETRY|INTERRUPTED)/);
 if(!match){console.error('Missing owned test case');process.exit(2);}
 const label=match[1],event=kind=>fs.appendFileSync(path.join(dir,'events.jsonl'),JSON.stringify({event:kind,label,pid:process.pid,at:Date.now()})+'\\n');
 event('started');process.on('SIGTERM',()=>{event('stopped');process.exit(0);});
 if(label==='CANCEL'||label==='INTERRUPTED'){setInterval(()=>{},1000);return;}
 if(label==='FAILURE'){event('failed');console.log(JSON.stringify({type:'error',message:'RESULT_CLI_FAILURE'}));process.exit(1);}
 const body=label==='DONE_LONG'||label==='FILE_RETRY'?'owned result body 0123456789\\n'.repeat(420):'owned saved result';
 event('finished');console.log(JSON.stringify({type:'result',result:'## 结论\\nRESULT_'+label+'_OK\\n'+body+'\\nRESULT_'+label+'_TAIL'}));
});
`, { mode: 0o600 });
  const quote = value => "'" + value.replace(/'/g, "'\\''") + "'";
  fs.writeFileSync(launcher, '#!/bin/sh\nexec ' + quote(process.execPath) + ' ' + quote(script) + ' "$@"\n', { mode: 0o700 });
}
async function launch() {
  const env = { ...process.env, OPENBOT_USERDATA: dir, OPENBOT_AGENT_ENGINE: 'pi' };
  for (const key of Object.keys(env)) if (/^(ELECTRON_RUN_AS_NODE|NODE_OPTIONS)$|(?:API_KEY|API_BASE|BASE_URL)$/.test(key)) delete env[key];
  app = await _electron.launch({ executablePath: executable || require('electron'), args: executable ? [] : [root], cwd: root, env, timeout: 20000 });
  launchCount++;
  const child = app.process();
  for (const [name, stream] of [['stdout', child.stdout], ['stderr', child.stderr]]) {
    if (stream) stream.on('data', chunk => nativeLogs.push({ launch: launchCount, stream: name, text: String(chunk) }));
  }
  page = await app.firstWindow();
  page.on('pageerror', error => runtimeErrors.push({ launch: launchCount, message: error.message }));
  await page.waitForSelector('.bot-item[data-id="' + botId + '"]');
  const build = await inspectBuild();
  if (actualBuild) assert.deepEqual(build, actualBuild); else actualBuild = build;
  const host = (await page.evaluate(() => window.grokbot.info())).executionHost;
  assert(host.available && host.id);
  if (identity) assert.equal(host.id, identity.id); else identity = host;
  await app.evaluate(({ app }, { launcher, agentId }) => {
    const load = process.getBuiltinModule('module').createRequire(app.getAppPath() + '/package.json');
    // Restrict detection and execution to this test's owned CLI; no installed
    // real provider CLI is probed or invoked.
    const agents = load(app.getAppPath() + '/src/agents');
    agents.CATALOG.splice(0, agents.CATALOG.length, { id: agentId, name: '结果回写验收执行器', vendor: 'Owned fixture',
      bin: launcher, cli: { args: [], stdin: true } });
  }, { launcher, agentId });
  await page.evaluate(() => {
    window.__taskResultEvents = [];
    window.grokbot.onTaskUpdate(event => window.__taskResultEvents.push(event));
  });
  await page.locator('.bot-item[data-id="' + botId + '"]').click();
  // Finish normal startup migration and the renderer's 300ms snapshot debounce.
  await sleep(500);
  launches.push({ launch: launchCount, pid: child.pid, build, hostId: host.id });
}
async function capture(label) {
  const state = await page.evaluate(() => window.grokbot.loadState());
  const tasks = (await page.evaluate(() => window.grokbot.listTasks())).tasks;
  const snapshot = { label, state, disk: readDisk(), tasks, processEvents: processEvents(),
    events: await page.evaluate(() => window.__taskResultEvents || []) };
  checkpoints.push({ label, taskStatuses: tasks.map(({ id, status }) => ({ id, status })),
    messages: state.bots.find(bot => bot.id === botId).messages.map(({ id, taskId, text }) => ({ id, taskId, text })) });
  fs.writeFileSync(path.join(output, 'task-results-' + label + '.json'), JSON.stringify(snapshot, null, 2) + '\n');
  return snapshot;
}
async function restart(label) {
  await capture(label + '-before-restart');
  const before = processEvents();
  await app.close(); app = null; page = null;
  await launch();
  assert.deepEqual(processEvents(), before, 'restarting must never replay an executor');
  return capture(label + '-after-restart');
}
async function dispatch(label, title) {
  const reply = await page.evaluate(request => window.grokbot.dispatchTask(request),
    { botId, agentId, transport: 'cli', instruction: 'RESULT_CASE_' + label, title });
  assert(reply && reply.ok, JSON.stringify(reply));
  return reply.task;
}
async function waitForTask(id, status) {
  await until(() => page.evaluate(async ({ id, status }) => (await window.grokbot.listTasks()).tasks.some(task => task.id === id && task.status === status),
    { id, status }), id + ' becomes ' + status);
  // A terminal task is persisted before its result is ingested and published.
  await sleep(450);
}
function assertResult(snapshot, task, status) {
  const matches = snapshot.tasks.filter(item => item.id === task.id);
  assert.equal(matches.length, 1); assert.equal(matches[0].status, status);
  assert.equal(matches[0].resultPending, false, 'delivered results must clear pending status');
  assert.equal(matches[0].resultError, '', 'delivered results must clear the delivery error');
  for (const state of [snapshot.state, snapshot.disk]) {
    const result = artifacts(state, task.id);
    assert.equal(result.messages.length, 1, 'exactly one result message for ' + task.id);
    assert.equal(result.files.length, status === 'done' ? 1 : 0, 'result file metadata follows the actual outcome');
    assert.equal(result.journal.length, status === 'done' ? 1 : 0, 'only successful tasks enter memory');
    if (status === 'done') {
      assert.match(result.messages[0].text, /派单完成/);
      const file = path.join(dir, 'spaces', botId, 'files', result.files[0].name);
      assert.equal(fs.readFileSync(file, 'utf8'), result.files[0].content, 'actual result file must match metadata');
      assert(result.files[0].content.includes('RESULT_' + task.label + '_TAIL'));
    } else {
      assert(!result.messages[0].text.includes('派单完成'));
      assert(!result.messages[0].text.includes('完整内容见'));
    }
    const metadata = state.bots.find(bot => bot.id === botId).files || [];
    assert.equal(new Set(metadata.map(file => file.name)).size, metadata.length, 'result files must have unique names');
    assert.deepEqual(fs.readdirSync(path.join(dir, 'spaces', botId, 'files')).sort(), metadata.map(file => file.name).sort(),
      'every physical result file must have exactly one metadata entry after delivery');
  }
}
async function installFault(kind, title) {
  await app.evaluate(({ app }, { dir, botId, kind, title }) => {
    const load = process.getBuiltinModule('module').createRequire(app.getAppPath() + '/package.json');
    const { Store } = load(app.getAppPath() + '/src/store');
    const original = Store.prototype[kind];
    global.__taskResultFault = { kind, title, hits: 0, ownedUserData: dir };
    Store.prototype[kind] = function (...args) {
      const target = this.dir === dir && (kind === 'writeFile' ? args[0] === botId && String(args[1]).includes(title) :
        args[0] && (args[0].bots || []).some(bot => bot.id === botId && (bot.messages || []).some(message =>
          message.kind === 'task' && String(message.text).includes(title))));
      if (target && global.__taskResultFault.hits === 0) {
        global.__taskResultFault.hits++;
        return { ok: false, message: 'OWNED_E2E_' + kind.toUpperCase() + '_FAILURE' };
      }
      return original.apply(this, args);
    };
  }, { dir, botId, kind, title });
}
async function assertUnpublished(task, kind) {
  await until(async () => (await app.evaluate(() => global.__taskResultFault)).hits === 1, kind + ' owned fault actually triggered');
  await waitForTask(task.id, 'done');
  const snapshot = await capture(kind + '-failed');
  const pending = snapshot.tasks.find(item => item.id === task.id);
  assert.equal(pending.resultPending, true, 'failed delivery must remain explicitly pending');
  assert.match(pending.resultError, new RegExp('OWNED_E2E_' + kind.toUpperCase() + '_FAILURE'));
  for (const state of [snapshot.state, snapshot.disk]) {
    assert.deepEqual(artifacts(state, task.id), { messages: [], files: [], journal: [] }, 'failed write must publish no success or dedupe blocker');
  }
  assert(!snapshot.events.some(event => event.task && event.task.id === task.id && (event.message || event.file || event.memory)),
    'failed write must not publish result payloads to the renderer');
  const injected = await app.evaluate(() => global.__taskResultFault);
  faults.push({ ...injected, taskId: task.id, injectedNativeStoreFailureObserved: true });
  return snapshot;
}

(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = 'http://127.0.0.1:' + server.address().port;
  makeFixture();
  fs.writeFileSync(path.join(dir, 'bots.json'), JSON.stringify({ version: 3, activeId: botId, primaryBotId: botId, configOpen: false,
    bots: [{ id: botId, name: '结果回写验收', model: 'owned-task-results-no-model', toolsEnabled: false, avatar: 'orbit', color: '#7aa2f7',
      persona: 'Owned task result acceptance', messages: [{ id: 'retained_message', role: 'user', text: '保留原有会话', ts: 1 }],
      files: [], skills: [], channels: {}, memory: { profile: '', journal: [] },
      agent: { id: agentId, name: '结果回写验收执行器', transport: 'cli', model: '' } }], shared: { files: [], skills: [] } }), { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ apiKey: 'owned-task-results-key', baseUrl: origin + '/v1', model: 'owned-task-results-no-model' }), { mode: 0o600 });
  fs.mkdirSync(path.join(dir, 'spaces', botId, 'files'), { recursive: true, mode: 0o700 });
  await launch();
  record('实际App版本与构建指纹通过核对，独立数据和本机身份可用', requests.length === 0,
    { packaged: actualBuild.packaged, candidateSource: actualBuild.candidateSource, hostId: identity.id, sourceSha256: actualBuild.sourceSha256 });

  // At least one task is dispatched with real form clicks, not a synthetic
  // task record. Further cases use the same production IPC directly.
  await page.locator('#btn-more').click(); await page.locator('#btn-task').click();
  await until(() => page.locator('#task-agent option[value="' + agentId + '"]').count(), 'owned CLI detected by native task dialog');
  await page.locator('#task-agent').selectOption(agentId);
  await page.locator('#task-options > summary').click();
  await page.locator('#task-title').fill('回写长结果'); await page.locator('#task-instruction').fill('RESULT_CASE_DONE_LONG');
  await page.locator('#task-start').click();
  await page.locator('#task-mask').waitFor({ state: 'hidden' });
  await until(() => page.evaluate(async () => (await window.grokbot.listTasks()).tasks.some(task => task.title === '回写长结果')), 'UI task is persisted');
  const done = { ...(await page.evaluate(() => window.grokbot.listTasks())).tasks.find(task => task.title === '回写长结果'), label: 'DONE_LONG' };
  await waitForTask(done.id, 'done');
  const successful = await capture('long-success'); assertResult(successful, done, 'done');
  const doneResult = artifacts(successful.state, done.id);
  assert(doneResult.files[0].content.length > 6000); assert(doneResult.files[0].content.includes('RESULT_DONE_LONG_TAIL'));
  assert(!doneResult.messages[0].text.includes('RESULT_DONE_LONG_TAIL'), 'long chat result should be a clipped summary');
  assert.equal(processEvents().filter(event => event.label === done.label && event.event === 'started').length, 1);
  record('真实界面派单后，长结果只写一条会话、一个完整文件和一条结论', true, { taskId: done.id });

  const failed = { ...await dispatch('FAILURE', '回写明确失败'), label: 'FAILURE' };
  await waitForTask(failed.id, 'failed'); const failedSnapshot = await capture('cli-failure'); assertResult(failedSnapshot, failed, 'failed');
  assert.match(artifacts(failedSnapshot.state, failed.id).messages[0].text, /RESULT_CLI_FAILURE/);
  const beforeReject = clone(failedSnapshot.tasks), beforeRejectEvents = processEvents();
  for (const request of [{ botId, instruction: 'rejected', agentId: 'missing-owned-fixture' }, { botId, instruction: '', agentId }]) {
    const rejected = await page.evaluate(request => window.grokbot.dispatchTask(request), request); assert.equal(rejected.ok, false);
  }
  assert.deepEqual((await page.evaluate(() => window.grokbot.listTasks())).tasks, beforeReject);
  assert.deepEqual(processEvents(), beforeRejectEvents);
  record('执行器明确失败及派单请求被拒绝时，不产生成功文件、结论或额外任务', true, { failedTaskId: failed.id, rejectedRequests: 2 });

  const canceled = { ...await dispatch('CANCEL', '回写主动取消'), label: 'CANCEL' };
  await until(() => processEvents().some(event => event.label === 'CANCEL' && event.event === 'started'), 'cancel case actual CLI starts');
  assert((await page.evaluate(id => window.grokbot.cancelTask(id), canceled.id)).ok);
  await waitForTask(canceled.id, 'canceled');
  await until(() => processEvents().some(event => event.label === 'CANCEL' && event.event === 'stopped'), 'owned canceled process stopped');
  const canceledSnapshot = await capture('canceled'); assertResult(canceledSnapshot, canceled, 'canceled');
  assert.match(artifacts(canceledSnapshot.state, canceled.id).messages[0].text, /取消/);
  record('用户取消真实运行中的派单后，只回写一次取消结果且没有成功产物', true, { taskId: canceled.id });

  await installFault('writeFile', '回写文件失败重试');
  const fileRetry = { ...await dispatch('FILE_RETRY', '回写文件失败重试'), label: 'FILE_RETRY' };
  await assertUnpublished(fileRetry, 'writeFile');
  const fileRecovered = await restart('file-recovery'); assertResult(fileRecovered, fileRetry, 'done');
  record('实际文件写失败不发布成功，冷启动补齐同一任务且执行器不重放', true, { taskId: fileRetry.id, injectedMethod: 'Store.writeFile' });

  await installFault('save', '回写状态失败重试');
  const saveRetry = { ...await dispatch('SAVE_RETRY', '回写状态失败重试'), label: 'SAVE_RETRY' };
  await assertUnpublished(saveRetry, 'save');
  const saveRecovered = await restart('save-recovery'); assertResult(saveRecovered, saveRetry, 'done');
  record('实际Store保存失败不留下去重阻塞，冷启动补齐一次结果和文件', true, { taskId: saveRetry.id, injectedMethod: 'Store.save' });

  const interrupted = { ...await dispatch('INTERRUPTED', '回写崩溃中断'), label: 'INTERRUPTED' };
  await until(() => processEvents().some(event => event.label === interrupted.label && event.event === 'started'), 'interrupted case actual CLI starts');
  await waitForTask(interrupted.id, 'running'); await capture('crash-before-kill');
  const rawTask = JSON.parse(fs.readFileSync(path.join(dir, 'tasks.json'), 'utf8')).tasks.find(task => task.id === interrupted.id);
  assert.equal(rawTask.status, 'running');
  const processBeforeCrash = app.process(), crashPid = processBeforeCrash.pid;
  processBeforeCrash.kill('SIGKILL');
  await until(() => !processAlive(crashPid), 'only this test Electron process exits');
  await app.close().catch(() => {}); app = null; page = null;
  // The detached CLI belongs to this fixture. Stop it explicitly after the
  // crash; the App must recover persisted status without starting it again.
  for (const event of processEvents().filter(event => event.label === interrupted.label && event.event === 'started')) {
    cleanupOwned(event, 'SIGTERM', 'Explicit fixture cleanup of owned detached CLI after simulated App crash');
  }
  await until(() => processEvents().some(event => event.label === interrupted.label && event.event === 'stopped'), 'orphaned owned CLI stopped');
  await until(() => processEvents().filter(event => event.label === interrupted.label && event.event === 'started').every(event => !processAlive(event.pid)),
    'explicitly cleaned fixture process has exited');
  const eventsAfterCrash = processEvents();
  await launch(); await waitForTask(interrupted.id, 'interrupted');
  const crashRecovered = await capture('crash-recovered'); assertResult(crashRecovered, interrupted, 'interrupted');
  assert.match(artifacts(crashRecovered.state, interrupted.id).messages[0].text, /中断/);
  assert.deepEqual(processEvents(), eventsAfterCrash);
  record('实际App中断后的运行任务恢复为中断，仅回写一次且不重跑CLI', true, { taskId: interrupted.id, crashPid });

  const finalBefore = await capture('final-before-restart');
  const final = await restart('stable-recovery');
  for (const [task, status] of [[done, 'done'], [failed, 'failed'], [canceled, 'canceled'], [fileRetry, 'done'], [saveRetry, 'done'], [interrupted, 'interrupted']]) assertResult(final, task, status);
  assert.deepEqual(final.tasks, finalBefore.tasks);
  const beforeBot = finalBefore.state.bots.find(bot => bot.id === botId), afterBot = final.state.bots.find(bot => bot.id === botId);
  assert.deepEqual(afterBot.messages, beforeBot.messages); assert.deepEqual(afterBot.files, beforeBot.files); assert.deepEqual(afterBot.memory, beforeBot.memory);
  assert.equal(afterBot.messages.filter(message => message.id === 'retained_message').length, 1);
  assert.equal(processEvents().filter(event => event.event === 'started').length, 6, 'exactly six explicitly dispatched CLI executions');
  assert.equal(requests.length, 0); assert.equal(runtimeErrors.length, 0);
  record('再次冷启动保留全部终态和原会话，结果不重复、执行器与模型均不重放', true, { taskCount: final.tasks.length, actualCliStarts: 6 });
})().catch(error => {
  failure = { message: error.message, stack: error.stack }; console.error(error.stack || error); process.exitCode = 1;
}).finally(async () => {
  if (page && !page.isClosed()) {
    try { await capture('final-live'); } catch (error) { nativeLogs.push({ captureFailure: error.message }); }
    try { fs.writeFileSync(path.join(output, 'task-results-dom.txt'), await page.locator('body').innerText()); } catch (_) {}
    try { await page.screenshot({ path: path.join(output, 'task-results-final.png') }); } catch (_) {}
  }
  if (app) await app.close().catch(error => { if (!failure) { failure = { message: 'App cleanup: ' + error.message }; process.exitCode = 1; } });
  // Every PID comes from this test's owned CLI journal.
  const ownedStarts = processEvents().filter(event => event.event === 'started');
  for (const event of ownedStarts) {
    try { cleanupOwned(event, 'SIGKILL', 'Final cleanup of this test fixture'); } catch (_) {}
  }
  try { await until(() => ownedStarts.every(event => !processAlive(event.pid)), 'all owned fixture processes exit during cleanup', 5000); }
  catch (error) {
    if (!failure) { failure = { message: 'Fixture cleanup: ' + error.message }; process.exitCode = 1; }
    nativeLogs.push({ fixtureCleanupFailure: error.message });
  }
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  const receipt = { ok: !failure && results.length === 8, generatedAt: new Date().toISOString(), version: expectedVersion,
    versionMeaning: actualBuild ? actualBuild.versionMeaning : 'Build identity was not verified; no acceptance claim',
    packaged: actualBuild ? actualBuild.packaged : null, candidateSource: actualBuild ? actualBuild.candidateSource : null,
    actualBuild: actualBuild || null, selectedExecutable: executable || null, sourceRoot: root,
    environment: 'Real isolated Electron + native task IPC + actual owned CLI subprocesses + scoped native Store fault injection',
    userDataIsolated: true, realProviders: false, realAccounts: false, productionSourceModified: false,
    hostId: identity && identity.id || null, results, passed: results.length, failed: failure ? 1 : 0,
    faults, fixtureCleanup, launches, checkpoints, requests, runtimeErrors, processEvents: processEvents(), ...(failure ? { failure } : {}) };
  fs.writeFileSync(path.join(output, 'task-results-receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
  fs.writeFileSync(path.join(output, 'task-results-native-log.json'), JSON.stringify(nativeLogs, null, 2) + '\n');
  fs.writeFileSync(path.join(output, 'task-results-process-events.json'), JSON.stringify(processEvents(), null, 2) + '\n');
  if (fs.existsSync(script)) fs.copyFileSync(script, path.join(output, 'task-results-owned-worker.js'));
  console.log(results.length + '/8 passed' + (failure ? '; failed' : ''));
  fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(probe, { recursive: true, force: true });
});
