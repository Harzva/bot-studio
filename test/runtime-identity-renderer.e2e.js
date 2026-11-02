#!/usr/bin/env node
'use strict';

// Actual source Electron/main/preload/DOM and actual loopback NodeRuntime HTTP.
// Browser/model execution is intentionally unavailable; identity reads alone
// must not allocate a screen, submit a task or change either primary role.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _electron } = require('playwright-core');
const { Store } = require('../src/store');
const { Config } = require('../src/config');
const { NodeRuntime } = require('../node/runtime');
const { createNodeServer } = require('../node/server');
const { ScreenManager } = require('../src/screen');
const { BrowserScreenDriver } = require('../src/screen-driver');

const root = path.resolve(__dirname, '..');
const version = require('../package.json').version;
const owned = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-runtime-identity-renderer-'));
const desktopHome = path.join(owned, 'desktop'), nodeHome = path.join(owned, 'node');
const evidence = process.env.OPENBOT_RUNTIME_IDENTITY_EVIDENCE
  ? path.resolve(process.env.OPENBOT_RUNTIME_IDENTITY_EVIDENCE)
  : fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-runtime-identity-evidence-'));
const screenshots = { collapsed: path.join(evidence, 'node-runtime-collapsed.png'), expanded: path.join(evidence, 'node-runtime-expanded.png') };
const localId = 'runtime_local_brain', nodeId = 'runtime_node_brain', workerId = 'runtime_node_worker';
const results = [], errors = [], requests = [];
let app, page, runtime, server, manager, timer, failure, appClosed = false;
let browserScreens = 0, modelExecutions = 0, viewport;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const cleanEnv = source => {
  const env = { ...source };
  for (const key of Object.keys(env)) if (/^(?:OPENBOT_|GROKBOT_)/.test(key) || /^(?:ELECTRON_RUN_AS_NODE|NODE_OPTIONS)$/.test(key) || /(?:API_KEY|API_BASE|BASE_URL|TOKEN|SECRET|PASSWORD)$/.test(key)) delete env[key];
  return env;
};
function record(name, detail = {}) { results.push({ name, ok: true, ...detail }); console.log('PASS | ' + name); }
async function until(fn, label, timeout = 9000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { const value = await fn(); if (value) return value; await sleep(35); }
  throw Error('Timeout: ' + label);
}
function bot(id, name, node = false, hostId = '') {
  return { id, name, persona: 'Owned runtime metadata acceptance only.', model: '', agent: null,
    toolsEnabled: false, containerEnabled: false, permissionRevision: 0, harness: 'legacy',
    executionLocation: node ? 'node' : 'local', ...(node ? { nodeHostId: hostId } : {}),
    messages: [], files: [], skills: [], channels: {}, memory: { profile: '', journal: [] }, createdAt: 1 };
}
function artifacts(state) { return state.bots.map(item => ({ id: item.id, messages: item.messages, files: item.files, memory: item.memory })); }
async function readApp() { return page.evaluate(() => window.grokbot.info()); }
async function readState() { return page.evaluate(() => window.grokbot.loadState()); }
async function status() { return page.evaluate(() => window.grokbot.nodeExecutionStatus()); }
async function getNode(url, route, authenticated = true) {
  const response = await fetch(url + '/api/v1/' + route, { headers: authenticated ? { Authorization: 'Bearer ' + runtime.token } : {} });
  return { status: response.status, body: await response.json() };
}
function noExecution() {
  assert.equal(browserScreens, 0); assert.equal(modelExecutions, 0);
  assert.equal(manager.resources().inUse, 0); assert.equal(runtime.execution.board.list().length, 0);
  assert.equal(requests.filter(request => request.method === 'POST' && /\/execution\/tasks(?:\/|$)/.test(request.path)).length, 0);
}

async function run() {
  // Strip inherited model/account variables from this owned fixture process as
  // well as the child App. No credential value is printed or copied.
  const environment = cleanEnv(process.env);
  for (const key of Object.keys(process.env)) if (!(key in environment)) delete process.env[key];
  fs.mkdirSync(evidence, { recursive: true });
  runtime = new NodeRuntime({ home: nodeHome, startChannels: false, device: 'Owned runtime identity Node' });
  runtime.replaceState({ primaryBotId: nodeId, activeId: workerId, shared: { files: [], skills: [] },
    bots: [bot(nodeId, 'RuntimeNodeBrain'), bot(workerId, 'RuntimeWorkerBot')] });
  runtime.config.upsertProfile({ id: 'owned_runtime', name: 'Owned runtime fixture', apiKey: 'OWNED_RUNTIME_FIXTURE_KEY',
    baseUrl: 'http://127.0.0.1:1/v1', model: 'owned-metadata-no-network' });
  manager = new ScreenManager({ dir: nodeHome, createWindow() { browserScreens++; throw Error('metadata must not open a browser'); } });
  runtime.enableExecution({ screens: new BrowserScreenDriver({ manager }), runAgentTask() { modelExecutions++; throw Error('metadata must not run a model'); } });
  server = createNodeServer({ runtime, rateLimit: 0 });
  server.server.on('request', req => requests.push({ method: req.method, path: new URL(req.url, 'http://127.0.0.1').pathname }));
  const bound = await server.listen(0, '127.0.0.1'), url = 'http://127.0.0.1:' + bound.port;
  const hostId = runtime.execution.host.describe().id;
  const store = new Store(desktopHome);
  assert.equal(store.save({ bots: [bot(localId, 'RuntimeLocalBrain'), bot(nodeId, 'RuntimeNodeBrain', true, hostId), bot(workerId, 'RuntimeWorkerBot', true, hostId)],
    primaryBotId: localId, activeId: localId, orgMinimal: false, showProgress: true, showToolDetails: false,
    view: 'chat', configOpen: false, shared: { files: [], skills: [] } }).ok, true);
  assert.equal(new Config(desktopHome).setNode({ url, token: runtime.token }).ok, true);
  const env = { ...environment, OPENBOT_USERDATA: desktopHome };
  app = await _electron.launch({ executablePath: require('electron'), args: [root], cwd: root, env, timeout: 15000 });
  page = await app.firstWindow({ timeout: 10000 }); page.setDefaultTimeout(5000);
  page.on('pageerror', error => errors.push(error.message));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1024, 900));
  await page.locator('.bot-item[data-id="' + localId + '"]').waitFor();
  const identity = await app.evaluate(({ app, BrowserWindow }) => ({ home: app.getPath('userData'), packaged: app.isPackaged, windows: BrowserWindow.getAllWindows().length }));
  assert.deepEqual(identity, { home: desktopHome, packaged: false, windows: 1 });
  assert.equal((await page.evaluate(() => window.grokbot.getConfig())).hasKey, false);
  const localInfo = await readApp(), health = await getNode(url, 'health'), description = await getNode(url, 'execution/describe');
  assert.equal(health.status, 200); assert.equal(description.status, 200);
  assert.equal(localInfo.appVersion, version); assert.equal(localInfo.runtime.appVersion, version);
  assert.equal(localInfo.primaryBotId, localId);
  assert.equal(localInfo.runtime.build.status, 'source-snapshot'); assert.equal(localInfo.runtime.build.scope, 'desktop-source-v1');
  assert.match(localInfo.runtime.build.sourceSha256, /^[a-f0-9]{64}$/);
  assert.equal(health.body.version, 1, 'legacy schema field is preserved, not used as the product version');
  for (const nodeInfo of [health.body, description.body]) {
    assert.equal(nodeInfo.appVersion, version); assert.equal(nodeInfo.runtime.appVersion, version);
    assert.equal(nodeInfo.runtime.runtimeId, runtime.runtimeDescriptor().runtimeId);
    assert.equal(nodeInfo.runtime.build.scope, 'node-source-v1'); assert.equal(nodeInfo.primaryBotId, nodeId);
  }
  noExecution();
  record('real source App and authenticated Node report actual package versions and separate startup fingerprint scopes');

  const ping = await getNode(url, 'ping', false), denied = await getNode(url, 'health', false);
  assert.equal(ping.status, 200); assert.equal(ping.body.appVersion, version); assert.equal(ping.body.runtime, undefined);
  assert.equal(denied.status, 401);
  const baseline = artifacts(await readState());
  await page.locator('#btn-settings').click(); await page.locator('#set-tab-data').click(); await page.locator('#set-node').click();
  await page.locator('#node-mask').waitFor({ state: 'visible' });
  assert.equal((await page.evaluate(() => window.grokbot.nodeExecutionConnect())).connected, true);
  await until(async () => (await page.locator('#node-execution-status').innerText()).includes('节点 v' + version), 'version summary in actual DOM');
  const connected = await status();
  assert.equal(connected.runtime.runtimeId, runtime.runtimeDescriptor().runtimeId); assert.equal(connected.primaryBotId, nodeId);
  assert.equal(await page.locator('#node-runtime-details').evaluate(element => element.open), false);
  const summary = await page.locator('#node-execution-status').innerText();
  assert(summary.includes('本机 v' + version)); assert(!/节点 v1(?:\b|\s|$)/.test(summary));
  viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  await page.screenshot({ path: screenshots.collapsed, animations: 'disabled' });
  noExecution();
  record('real connection summary uses appVersion while runtime details remain collapsed by default', { viewport });

  await page.locator('#node-runtime-details > summary').click();
  await until(async () => (await page.locator('#node-runtime-info').innerText()).includes('RuntimeNodeBrain'), 'runtime identities in expanded DOM');
  const details = await page.locator('#node-runtime-info').innerText();
  for (const value of ['本机主 Bot：RuntimeLocalBrain', '节点主 Bot：RuntimeNodeBrain', localId, nodeId,
    'desktop-source-v1', 'node-source-v1', localInfo.runtime.build.sourceSha256, runtime.runtimeDescriptor().build.sourceSha256]) assert(details.includes(value), value);
  assert(!details.includes(desktopHome)); assert(!details.includes(nodeHome)); assert(!details.includes('OWNED_RUNTIME_FIXTURE_KEY'));
  await page.locator('#node-runtime-info').scrollIntoViewIfNeeded();
  await page.screenshot({ path: screenshots.expanded, animations: 'disabled' });
  record('expanded runtime information shows independent primary Bots and full scoped digests without private paths');

  const oldRevision = connected.identityRevision;
  runtime.replaceState({ ...runtime.state, primaryBotId: workerId });
  await until(async () => (await page.locator('#node-runtime-info').innerText()).includes('节点主 Bot：RuntimeWorkerBot'), 'real heartbeat refreshes changed Node primary', 11000);
  const changed = await status();
  assert.equal(changed.primaryBotId, workerId); assert(changed.identityRevision > oldRevision);
  assert.equal(changed.runtime.runtimeId, connected.runtime.runtimeId);
  assert.equal((await readState()).primaryBotId, localId);
  assert.equal((await readApp()).primaryBotId, localId);
  assert.deepEqual(artifacts(await readState()), baseline);
  noExecution();
  record('authenticated heartbeat refreshes the Node primary without changing the Mac role or delivering task results');

  runtime.replaceState({ ...runtime.state, primaryBotId: 'missing_owned_bot' });
  await until(async () => (await page.locator('#node-runtime-info').innerText()).includes('节点主 Bot：身份不存在'), 'heartbeat reports missing identity without guessing', 11000);
  assert.equal((await status()).primaryBotId, null); assert.equal((await readState()).primaryBotId, localId);
  noExecution();
  record('missing Node primary is explicitly unavailable instead of borrowing the selected or local Bot');

  await page.evaluate(() => window.grokbot.nodeExecutionDisconnect());
  await until(async () => (await page.locator('#node-runtime-info').innerText()).includes('节点：未连接'), 'disconnect clears old Node runtime details');
  const disconnected = await page.locator('#node-runtime-info').innerText();
  assert(disconnected.includes('本机主 Bot：RuntimeLocalBrain')); assert(!disconnected.includes(connected.runtime.runtimeId));
  assert.equal((await status()).runtime, null); assert.equal((await status()).primaryBotId, null);
  assert.equal((await readState()).primaryBotId, localId); assert.deepEqual(artifacts(await readState()), baseline);
  noExecution();
  record('disconnect removes remote runtime evidence while retaining the local role and startup information');

  assert.deepEqual((await page.evaluate(() => window.grokbot.listTasks())).tasks, []);
  assert.deepEqual(errors, []); noExecution();
  assert.equal((await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)), 1);
  for (const file of Object.values(screenshots)) assert(fs.statSync(file).size > 1000);
  record('all identity reads use zero tasks, model calls and browser allocations, with screenshots saved for separate visual review');
}

(async () => {
  try { await Promise.race([run(), new Promise((_resolve, reject) => { timer = setTimeout(() => reject(Error('Runtime identity renderer verification exceeded 55 seconds')), 55000); })]); }
  catch (error) { failure = error; console.error('FAIL | ' + error.stack); }
  finally {
    clearTimeout(timer);
    if (app) {
      let closeTimer;
      try { await Promise.race([app.close(), new Promise((_resolve, reject) => { closeTimer = setTimeout(() => reject(Error('Electron close exceeded 4 seconds')), 4000); })]); appClosed = true; }
      catch (error) { app.process().kill('SIGKILL'); appClosed = app.process().exitCode !== null || app.process().signalCode !== null; failure ||= error; }
      finally { clearTimeout(closeTimer); }
    }
    if (server) {
      try { await server.close(); } catch (error) { failure ||= error; }
    } else if (runtime) {
      try { await runtime.stop(); } catch (error) { failure ||= error; }
    }
    fs.rmSync(owned, { recursive: true, force: true });
    console.log(JSON.stringify({ passed: results.length, failed: failure ? 1 : 0, appClosed: !app || appClosed,
      temporaryProfileRemoved: !fs.existsSync(owned), actualNodeHTTP: true, paidModels: false, realTaskExecution: false,
      browserScreens, modelExecutions, remoteTaskWrites: requests.filter(request => request.method === 'POST' && /\/execution\/tasks(?:\/|$)/.test(request.path)).length,
      nodeTaskCount: runtime?.execution?.board.list().length || 0, screenshots, viewport,
      fixture: 'real source Electron/main/preload/DOM with real loopback NodeRuntime HTTP and a browser factory that rejects any allocation', checks: results }));
    if (failure) process.exitCode = 1;
  }
})();
