#!/usr/bin/env node
'use strict';

// Real source Electron/preload/IPC/DOM, against a loopback-only controlled Node
// API. The remote records are fixtures, not executed browser/model tasks.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { _electron } = require('playwright-core');
const { Store } = require('../src/store');
const { Config } = require('../src/config');

const root = path.resolve(__dirname, '..');
const owned = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-task-projection-renderer-'));
const hostId = 'local_55555555-5555-4555-8555-555555555555';
const workerId = 'projection_worker', localId = 'projection_local';
const token = 'owned-task-projection-fixture-only';
const results = [], pageErrors = [], requests = [];
let app, page, server, taskWatcher, timer, failure, appClosed = false, baselineTasks, baselineArtifacts;
let localTaskFilesystemNotifications = 0;
let remoteTasks = [], cursor = 1, taskQueries = 0;
const taskEvents = [];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function record(name, detail = {}) {
  results.push({ name, ok: true, ...detail }); console.log('PASS | ' + name);
}
async function until(fn, label, timeout = 6500) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { const value = await fn(); if (value) return value; await sleep(30); }
  throw Error('Timeout: ' + label);
}
function fixtureBot(id, node = false) {
  return { id, name: node ? 'ProjectionWorkerBot' : 'ProjectionLocalBot', persona: 'Owned task projection fixture.',
    model: '', agent: null, toolsEnabled: false, containerEnabled: false, permissionRevision: 0,
    executionLocation: node ? 'node' : 'local', ...(node ? { nodeHostId: hostId } : {}),
    messages: [], files: [], skills: [], channels: {}, memory: { profile: '', journal: [] }, createdAt: 1 };
}
function remoteTask(status = 'running') {
  return { id: 'owned_node_task', botId: workerId, botName: 'ProjectionWorkerBot', hostId,
    screenDriverId: 'chromium-browser', title: 'Owned remote snapshot task', status, createdAt: 100,
    preview: status === 'done' ? 'Owned current result preview' : 'Owned current progress',
    prompt: 'PRIVATE_PROMPT_MUST_NOT_PROJECT', output: 'PRIVATE_FULL_OUTPUT_MUST_NOT_PROJECT',
    cwd: '/PRIVATE_REMOTE_PATH_MUST_NOT_PROJECT', attach: ['PRIVATE_REMOTE_ATTACHMENT'],
    sessionId: 'PRIVATE_REMOTE_SESSION', args: { secret: 'PRIVATE_REMOTE_ARGS' } };
}
function publish(tasks) {
  remoteTasks = tasks; cursor++;
  taskEvents.push({ id: cursor, channel: 'task:update', payload: { task: { id: 'owned_node_task', botId: workerId, status: tasks[0]?.status || 'done' } } });
}
async function startServer() {
  server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    requests.push({ method: req.method, pathname: url.pathname });
    let body = ''; for await (const part of req) body += part;
    let response;
    if (req.headers.authorization !== 'Bearer ' + token) { res.writeHead(401); res.end(JSON.stringify({ ok: false })); return; }
    const base = '/api/v1/execution/';
    if (url.pathname === base + 'describe') response = { ok: true, available: true, host: { id: hostId }, bots: [{ id: workerId }] };
    else if (url.pathname === base + 'session/open') response = { ok: true, sessionId: 'owned_projection_session', leaseMs: 30000 };
    else if (url.pathname === base + 'session/heartbeat' || url.pathname === base + 'session/close') response = { ok: true };
    else if (url.pathname === base + 'events') {
      const after = Number(url.searchParams.get('after') || 0);
      response = { ok: true, cursor, events: taskEvents.filter(event => event.id > after), approvals: [] };
      if (!after) response = { ...response, reset: true, events: [], snapshot: { cursor, tasks: remoteTasks, screens: [], approvals: [] } };
    } else if (url.pathname === base + 'tasks' && req.method === 'GET') {
      taskQueries++; response = { ok: true, tasks: remoteTasks };
    } else if (url.pathname === base + 'screens') response = { ok: true, screens: [] };
    else if (url.pathname === base + 'audit') response = { ok: true, events: [], runs: [], usage: {} };
    else { res.writeHead(404); res.end(JSON.stringify({ ok: false, message: 'Owned fixture forbids this route' })); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(response));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return 'http://127.0.0.1:' + server.address().port;
}
function artifacts(snapshot) {
  return snapshot.bots.map(bot => ({ id: bot.id, messages: bot.messages, files: bot.files, memory: bot.memory }));
}
async function assertReadOnlySideEffects() {
  assert.deepEqual(fs.readFileSync(path.join(owned, 'tasks.json')), baselineTasks, 'projection must not persist local tasks');
  assert.equal(localTaskFilesystemNotifications, 0, 'no task-file notifications during read-only projection');
  assert.deepEqual(artifacts(await page.evaluate(() => window.grokbot.loadState())), baselineArtifacts,
    'projection must not deliver a transcript message, file or memory');
  assert.equal(requests.some(req => req.method === 'POST' && /\/tasks(?:\/|$)/.test(req.pathname)), false,
    'reading a projection never submits or cancels remote work');
}
async function readTasks() { return (await page.evaluate(() => window.grokbot.listTasks())).tasks; }
async function projectedRows() { return page.locator('.org-task-row[data-task-id^="remote_view_"]').count(); }

async function run() {
  const url = await startServer();
  const local = fixtureBot(localId), worker = fixtureBot(workerId, true);
  local.messages.push({ id: 'msg_owned_local_task', role: 'bot', text: 'Already saved local result', kind: 'task', taskId: 'owned_local_task', taskResultSaved: true, ts: 1 });
  assert.equal(new Store(owned).save({ bots: [local, worker], primaryBotId: localId, activeId: workerId,
    orgMinimal: false, showProgress: true, showToolDetails: false, view: 'chat', configOpen: false,
    shared: { files: [], skills: [] } }).ok, true);
  fs.writeFileSync(path.join(owned, 'tasks.json'), JSON.stringify({ version: 1, tasks: [{ id: 'owned_local_task', botId: localId,
    botName: local.name, title: 'Owned retained local task', instruction: 'Already finished fixture', status: 'done',
    createdAt: 1, endedAt: 2, output: '', transport: 'cli', resultPending: false }] }));
  assert.equal(new Config(owned).setNode({ url, token }).ok, true);
  remoteTasks = [remoteTask()];
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(?:OPENBOT_|GROKBOT_)/.test(key) || /^(?:ELECTRON_RUN_AS_NODE|NODE_OPTIONS)$/.test(key) || /(?:API_KEY|API_BASE|BASE_URL|TOKEN|SECRET|PASSWORD)$/.test(key)) delete env[key];
  env.OPENBOT_USERDATA = owned;
  app = await _electron.launch({ executablePath: require('electron'), args: [root], cwd: root, env, timeout: 15000 });
  page = await app.firstWindow({ timeout: 10000 }); page.setDefaultTimeout(5000);
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.locator('.bot-item[data-id="' + workerId + '"]').waitFor();
  const runtime = await app.evaluate(({ app, BrowserWindow }) => ({ dir: app.getPath('userData'), windows: BrowserWindow.getAllWindows().length, packaged: app.isPackaged }));
  assert.deepEqual(runtime, { dir: owned, windows: 1, packaged: false });
  assert.equal((await page.evaluate(() => window.grokbot.getConfig())).hasKey, false);
  await page.locator('.bot-item[data-id="' + workerId + '"]').click();
  await until(async () => (await readTasks()).some(task => task.id === 'owned_local_task'), 'local retained task loaded');
  // Startup delivery reconciliation is outside the projection. Establish the
  // immutable task/state baseline after that existing startup step has settled.
  baselineTasks = fs.readFileSync(path.join(owned, 'tasks.json'));
  baselineArtifacts = artifacts(await page.evaluate(() => window.grokbot.loadState()));
  taskWatcher = fs.watch(owned, (_event, name) => { if (String(name) === 'tasks.json') localTaskFilesystemNotifications++; });
  await page.locator('#btn-organize').click();
  await page.locator('[data-org-tab="tasks"]').click();
  const listTab = page.locator('[data-task-view="list"]');
  if (await listTab.count()) await listTab.click();
  await page.locator('.org-task-row[data-task-id="owned_local_task"]').waitFor();
  record('isolated source App starts with one retained local task and no model key');

  assert.equal((await page.evaluate(() => window.grokbot.nodeExecutionConnect())).connected, true);
  const projected = await until(async () => (await readTasks()).find(task => task.remoteTaskId === 'owned_node_task'), 'authenticated remote snapshot in real task:list');
  await page.locator('.org-task-row[data-task-id="' + projected.id + '"]').waitFor();
  await page.locator('#task-strip').getByText('Owned remote snapshot task', { exact: true }).waitFor();
  assert.equal(projected.readOnly, true); assert.equal(projected.status, 'running');
  for (const value of Object.values(projected)) assert(!String(value).includes('PRIVATE_'), 'private source field leaked');
  await assertReadOnlySideEffects();
  record('authenticated Node snapshot restores a read-only card through main, preload and DOM');

  assert.equal(await page.locator('#task-strip [data-task-cancel]').count(), 0);
  await page.locator('.org-task-row[data-task-id="' + projected.id + '"]').waitFor();
  assert.equal(await page.locator('[data-task-cancel-drawer="' + projected.id + '"]').count(), 0);
  const denied = await page.evaluate(async id => ({ cancel: await window.grokbot.cancelTask(id), reveal: await window.grokbot.revealTask(id) }), projected.id);
  assert.equal(denied.cancel.code, 'REMOTE_TASK_READ_ONLY'); assert.equal(denied.reveal.code, 'REMOTE_TASK_READ_ONLY');
  await assertReadOnlySideEffects();
  record('both task surfaces omit stop controls and real IPC rejects cancel and reveal');

  publish([remoteTask('done')]);
  await until(async () => /已完成/.test(await page.locator('.org-task-row[data-task-id="' + projected.id + '"]').innerText()), 'task invalidation replaces the DOM with current completion');
  assert.equal((await readTasks()).find(task => task.id === projected.id).preview, 'Owned current result preview');
  assert.match(await page.locator('.org-task-row[data-task-id="' + projected.id + '"]').innerText(), /已完成/);
  assert(taskQueries >= 1, 'task metadata causes a complete read');
  await assertReadOnlySideEffects();
  record('task metadata triggers a full read; completion changes the view without delivering a result');

  publish([]);
  await until(async () => (await projectedRows()) === 0, 'empty authoritative task snapshot removes stale DOM card');
  assert.deepEqual((await readTasks()).map(task => task.id), ['owned_local_task']);
  assert.equal(await page.locator('.org-task-row[data-task-id="' + projected.id + '"]').count(), 0);
  await assertReadOnlySideEffects();
  record('an empty remote snapshot removes old cards while preserving the local task');

  publish([remoteTask()]);
  await until(async () => (await projectedRows()) === 1, 'remote card restored before disconnect');
  await page.evaluate(() => window.grokbot.nodeExecutionDisconnect());
  await until(async () => (await projectedRows()) === 0, 'disconnect invalidates renderer projection');
  assert.deepEqual((await readTasks()).map(task => task.id), ['owned_local_task']);
  await assertReadOnlySideEffects();
  record('disconnect clears only the remote view and never removes local task state');

  await page.evaluate(() => window.grokbot.nodeExecutionConnect());
  await until(async () => (await projectedRows()) === 1, 'projection before binding change');
  const rebinding = await page.evaluate(async ({ workerId }) => {
    const snapshot = await window.grokbot.loadState();
    snapshot.bots.find(bot => bot.id === workerId).nodeHostId = 'local_66666666-6666-4666-8666-666666666666';
    return window.grokbot.saveState(snapshot);
  }, { workerId });
  assert.equal(rebinding.ok, true);
  await until(async () => (await projectedRows()) === 0, 'binding save invalidates old host DOM cards');
  assert.deepEqual((await readTasks()).map(task => task.id), ['owned_local_task']);
  await assertReadOnlySideEffects();
  assert.deepEqual(pageErrors, []);
  assert.equal(fs.existsSync(path.join(owned, 'browser-profiles')), false);
  assert.equal((await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)), 1);
  record('binding changes discard the previous host without task writes, model calls or browser allocation');
}

(async () => {
  try { await Promise.race([run(), new Promise((_resolve, reject) => { timer = setTimeout(() => reject(Error('Task projection renderer verification exceeded 55 seconds')), 55000); })]); }
  catch (error) { failure = error; console.error('FAIL | ' + error.stack); }
  finally {
    clearTimeout(timer);
    taskWatcher?.close();
    if (app) {
      let closeTimer;
      try { await Promise.race([app.close(), new Promise((_resolve, reject) => { closeTimer = setTimeout(() => reject(Error('Electron close exceeded 4 seconds')), 4000); })]); appClosed = true; }
      catch (error) { app.process().kill('SIGKILL'); appClosed = app.process().exitCode !== null || app.process().signalCode !== null; failure ||= error; }
      finally { clearTimeout(closeTimer); }
    }
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    fs.rmSync(owned, { recursive: true, force: true });
    console.log(JSON.stringify({ passed: results.length, failed: failure ? 1 : 0, appClosed: !app || appClosed,
      temporaryProfileRemoved: !fs.existsSync(owned), paidModels: false, realTaskExecution: false, realBrowserScreens: false,
      fixture: 'real source Electron/preload/IPC/DOM with controlled loopback Node API', taskQueries,
      localTaskFilesystemNotifications,
      remoteTaskWrites: requests.filter(req => req.method === 'POST' && /\/tasks(?:\/|$)/.test(req.pathname)).length, checks: results }));
    if (failure) process.exitCode = 1;
  }
})();
