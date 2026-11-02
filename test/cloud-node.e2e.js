#!/usr/bin/env node
'use strict';
// Real Mac Electron -> SSH tunnel -> deployed Linux Node -> actual Chromium.
// The fixture mode is deliberately separate from paid subscription testing.
const assert = require('assert/strict');
const fs = require('fs'), path = require('path'), os = require('os'), http = require('http'), crypto = require('crypto');
const { _electron } = require('playwright-core');
const { Config } = require('../src/config');
const { fingerprint } = require('../scripts/build-manifest');
const root = path.resolve(__dirname, '..'), pkg = require('../package.json');
const nodeUrl = String(process.env.OPENBOT_CLOUD_NODE_URL || 'http://127.0.0.1:14718').replace(/\/$/, '');
const fixtureUrl = String(process.env.OPENBOT_CLOUD_FIXTURE_URL || 'http://127.0.0.1:14720').replace(/\/$/, '');
const selected = process.env.OPENBOT_E2E_APP && path.resolve(process.env.OPENBOT_E2E_APP);
const executable = selected && (selected.endsWith('.app') ? path.join(selected, 'Contents/MacOS/OpenBot') : selected);
const output = path.resolve(process.env.OPENBOT_E2E_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-cloud-node-evidence-')));
const owned = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-cloud-node-owned-')), desktopDir = path.join(owned, 'desktop');
const ids = { brain: 'wave_brain', alpha: 'wave_scout', beta: 'wave_verify' };
const run = crypto.randomBytes(9).toString('hex'), brainKey = 'OWNED_DESKTOP_CLOUD_BRAIN';
const results = [], brainRequests = [], runtimeErrors = [], logs = [], toolEvents = [], taskUpdates = [];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
let app, page, origin, actualBuild, failure, nodeToken = '', fixtureToken = '', cloudDescription, lastFixtureState, finalNodeTasks, finalAudits;
const manualBeforeSummary=process.env.OPENBOT_CLOUD_TAKEOVER_BEFORE_SUMMARY==='1';
let releaseSummary;const summaryGate=new Promise(resolve=>releaseSummary=resolve);
const sequence=[];
function privateToken(name) {
  const file = process.env[name]; assert(file && fs.existsSync(file), name + ' is required');
  const stat = fs.statSync(file); assert.equal(stat.mode & 0o077, 0, name + ' must be private');
  const token = fs.readFileSync(file, 'utf8').trim(); assert(token.length >= 24, name + ' is invalid'); return token;
}
function clean(value) {
  let text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  for (const secret of [nodeToken, fixtureToken].filter(Boolean)) text = text.split(secret).join('[redacted]');
  return text;
}
async function until(fn, label, timeout = 35000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const value = await fn(); if (value) return value; await sleep(150); }
  throw Error('Timeout: ' + label);
}
function record(name, detail = {}) { results.push({ name, ok: true, ...detail }); console.log('PASS | ' + name); }
async function request(base, token, route, body) {
  const response = await fetch(base + route, { method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: 'Bearer ' + token, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(10000), redirect: 'error' });
  const payload = await response.json(); assert(response.ok && payload.ok, clean(payload)); return payload;
}
const node = (route, body) => request(nodeUrl, nodeToken, '/api/v1/execution/' + route, body);
const state = () => request(fixtureUrl, fixtureToken, '/state');
const json = (res, value, status = 200) => { if (!res.destroyed) { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); } };
const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
function reply(res, body, text, calls) {
  json(res, { model: body.model, choices: [{ message: { role: 'assistant', content: text || null,
    ...(calls ? { tool_calls: calls } : {}) }, finish_reason: calls ? 'tool_calls' : 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
}
function toolResults(body, name) {
  const names = new Map(body.messages.filter(m => m.role === 'assistant').flatMap(m => m.tool_calls || []).map(c => [c.id, c.function.name]));
  return body.messages.filter(m => m.role === 'tool' && names.get(m.tool_call_id) === name).map(m => JSON.parse(m.content));
}
const brainFixture = http.createServer(async (req, res) => {
  const entry = { at: Date.now() }; brainRequests.push(entry);
  try {
    assert.equal(req.url, '/brain/v1/chat/completions'); assert.equal(req.method, 'POST');
    assert.equal(req.headers.authorization, 'Bearer ' + brainKey); assert(brainRequests.length <= 6, 'Owned brain request cap');
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw); assert.equal(body.model, 'owned-cloud-brain'); assert(!body.stream);
    const dispatched = toolResults(body, 'tasks_dispatch'), waited = toolResults(body, 'tasks_wait');
    if (!dispatched.length) {
      entry.phase = 'dispatch';
      return reply(res, body, null, ['alpha', 'beta'].map(role => call('cloud_dispatch_' + role, 'tasks_dispatch', {
        botId: ids[role], title: 'Cloud owned ' + role + ' ' + run, mode: 'browser',
        instruction: 'CLOUD_HAPPY_' + run + '_' + role.toUpperCase() + ' 打开 http://127.0.0.1:4720/page/' + role + '?run=' + run +
          '，只观察页面标题，不点击、不输入、不修改页面。返回实际看到的标题。' })));
    }
    assert.equal(dispatched.length, 2); const tasks = dispatched.filter(result => result.ok).map(result => result.data); assert.equal(tasks.length, 2);
    assert(tasks.every(task => task.parentRunId && task.delegatorBotId === ids.brain && task.executorKind === 'remote'));
    if (!waited.length) {
      entry.phase = 'wait'; entry.tasks = tasks.map(task => ({ id: task.id, botId: task.botId, parentRunId: task.parentRunId, hostId: task.hostId }));
      return reply(res, body, null, tasks.map((task, i) => call('cloud_wait_' + i, 'tasks_wait', { taskId: task.id, timeoutMs: 30000 })));
    }
    assert.equal(waited.length, 2); const completed = waited.filter(result => result.ok).map(result => result.data); assert.equal(completed.length, 2);
    assert(completed.every(task => task.status === 'done'));
    for (const role of ['alpha', 'beta']) assert(completed.some(task => task.conclusion.includes('CLOUD_' + role.toUpperCase() + '_ACTUAL_TITLE_' + run)));
    entry.phase = 'summary'; entry.readResults = completed.map(task => ({ id: task.id, botId: task.botId, status: task.status, conclusion: task.conclusion }));
    if(manualBeforeSummary)await summaryGate;sequence.push({phase:'brain-summary',at:Date.now()});
    return reply(res, body, 'CLOUD_REAL_SUMMARY ' + ['ALPHA', 'BETA'].map(role => 'CLOUD_' + role + '_ACTUAL_TITLE_' + run).join(' + '));
  } catch (error) { entry.fixtureError = String(error.message).split('\n')[0]; json(res, { error: { message: 'Owned brain fixture rejected request' } }, 503); }
});
function bot(role) {
  return { id: ids[role], name: role === 'brain' ? 'HarvisBrain' : role === 'alpha' ? 'ScoutBot' : 'VerifyBot',
    providerId: role === 'brain' ? 'owned_cloud_brain' : 'unconfigured_local_' + role,
    model: '', harness: role === 'beta' ? 'pi' : 'legacy', temperature: 0.2, toolsEnabled: true, agent: null,
    executionLocation: role === 'brain' ? 'local' : 'node', persona: 'Only perform the owned cloud acceptance task.',
    avatar: role === 'brain' ? 'orbit' : role === 'alpha' ? 'sprout' : 'spark', color: '#7aa2f7',
    messages: [], files: [], skills: [], channels: {}, memory: { profile: '', journal: [] } };
}
function seed() {
  const config = new Config(desktopDir);
  assert(config.upsertProfile({ id: 'owned_cloud_brain', name: 'Owned Cloud Brain', apiKey: brainKey, baseUrl: origin + '/brain/v1', model: 'owned-cloud-brain' }).ok);
  assert(config.selectProfile('owned_cloud_brain').ok); assert(config.setNode({ url: nodeUrl, token: nodeToken }).ok);
  fs.writeFileSync(path.join(desktopDir, 'bots.json'), JSON.stringify({ version: 6, activeId: ids.brain, primaryBotId: ids.brain, orgMinimal: true,
    showProgress: true, showToolDetails: false, configOpen: false, bots: ['brain', 'alpha', 'beta'].map(bot), shared: { files: [], skills: [] } }), { mode: 0o600 });
  const configText = fs.readFileSync(path.join(desktopDir, 'config.json'), 'utf8');
  assert(!configText.includes('OWNED_CLOUD_ALPHA') && !configText.includes('OWNED_CLOUD_BETA'), 'Node model credentials are not copied to Mac');
}
async function inspectBuild() {
  const expected = fingerprint();
  const runtimeFiles = Object.fromEntries(Object.entries(expected.files).filter(([name]) => !['package.json', 'package-lock.json'].includes(name)));
  const groups = [...new Set(Object.keys(runtimeFiles).map(name => name.includes('/') ? name.split('/')[0] : name))];
  const actual = await app.evaluate(({ app }, names) => {
    const load = process.getBuiltinModule('module').createRequire(app.getAppPath() + '/package.json');
    const fs = load('fs'), path = load('path'), crypto = load('crypto'), files = {}, hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
    const visit = name => { const file = path.join(app.getAppPath(), name); if (fs.statSync(file).isDirectory()) fs.readdirSync(file).sort().forEach(child => visit(name + '/' + child)); else files[name] = hash(fs.readFileSync(file)); };
    names.forEach(visit); const info = path.join(app.getAppPath(), 'build-info.json');
    const build = fs.existsSync(info) ? JSON.parse(fs.readFileSync(info)) : null, pkg = load(app.getAppPath() + '/package.json');
    return { version: app.getVersion(), packaged: app.isPackaged, executablePath: process.execPath, appPath: app.getAppPath(),
      userData: app.getPath('userData'), runtimeSha256: hash(JSON.stringify(files)), packageIdentity: { name: pkg.name, version: pkg.version, main: pkg.main, dependencies: pkg.dependencies }, sourceSha256: build?.sourceSha256 || null };
  }, groups);
  assert.equal(actual.version, pkg.version); assert.equal(actual.userData, desktopDir);
  assert.deepEqual(actual.packageIdentity, { name: pkg.name, version: pkg.version, main: pkg.main, dependencies: pkg.dependencies });
  assert.equal(actual.runtimeSha256, sha(JSON.stringify(runtimeFiles)));
  if (executable) { assert(actual.packaged); assert.equal(fs.realpathSync(actual.executablePath), fs.realpathSync(executable)); assert.equal(actual.sourceSha256, expected.sourceSha256); actual.asarSha256 = sha(fs.readFileSync(actual.appPath)); }
  else { assert(!actual.packaged); actual.sourceSha256 = expected.sourceSha256; }
  return actual;
}
async function launch() {
  const env = { ...process.env, OPENBOT_USERDATA: desktopDir };
  for (const key of Object.keys(env)) if (/^(ELECTRON_RUN_AS_NODE|NODE_OPTIONS|GROKBOT_USERDATA|OPENBOT_LIVE_PROVIDERS_FILE)$|(?:API_KEY|API_BASE|BASE_URL)$/.test(key)) delete env[key];
  app = await _electron.launch({ executablePath: executable || require('electron'), args: executable ? [] : [root], cwd: root, env, timeout: 30000 });
  for (const [stream, pipe] of [['stdout', app.process().stdout], ['stderr', app.process().stderr]]) if (pipe) pipe.on('data', chunk => logs.push({ stream, text: clean(String(chunk)) }));
  page = await app.firstWindow(); page.on('pageerror', error => runtimeErrors.push(clean(error.message))); await page.locator('.bot-item').first().waitFor(); actualBuild = await inspectBuild();
  await page.evaluate(() => { window.__cloudApprovals = []; window.__cloudTools = []; window.__cloudTasks = [];
    window.grokbot.onToolApproval(event => window.__cloudApprovals.push(event)); window.grokbot.onToolEvent(event => window.__cloudTools.push(event));
    window.grokbot.onTaskUpdate(event => window.__cloudTasks.push({ at: Date.now(), task: event.task, messageId: event.message?.id || '' })); });
}
const tasks = async () => (await page.evaluate(() => window.grokbot.listTasks())).tasks;
async function approve(name, botId) {
  const approval = await until(async () => (await page.evaluate(() => window.__cloudApprovals)).find(item => !item.used && item.name === name && item.botId === botId), 'native approval ' + name + '/' + botId);
  const button = page.locator('[data-approval-allow="' + approval.id + '"]'); await button.waitFor(); await button.click();
  await page.evaluate(id => { window.__cloudApprovals.find(item => item.id === id).used = true; }, approval.id); return approval;
}
const target = screen => ({ hostId: screen.hostId, screenDriverId: screen.screenDriverId, screenId: screen.screenId, generation: screen.generation, inputRevision: screen.inputRevision });
const snapshot = label => page.screenshot({ path: path.join(output, 'cloud-node-' + label + '.png') });
async function performManual(connected) {
  const before = await page.evaluate(id => window.grokbot.captureScreen(id, { persist: false }), ids.alpha); assert(before.ok, clean(before));
  assert.equal(before.hostId, connected.host.id); assert(!('path' in before)); assert(before.dataUrl.startsWith('data:image/png;base64,'));
  const takeover = await page.evaluate(({ id, target }) => window.grokbot.screenControl(id, 'takeover', target), { id: ids.alpha, target: target(before) }); assert(takeover.ok && takeover.owner === 'human', clean(takeover));
  const stale = await page.evaluate(({ id, target }) => window.grokbot.actScreen(id, { type: 'click', x: 60, y: 40 }, target), { id: ids.alpha, target: target(before) }); assert.equal(stale.ok, false);
  assert.equal((await state()).effects.length, 0);
  const human = await page.evaluate(id => window.grokbot.captureScreen(id, { persist: false }), ids.alpha); assert(human.ok);
  const clicked = await page.evaluate(({ id, target }) => window.grokbot.actScreen(id, { type: 'click', x: 60, y: 40 }, target), { id: ids.alpha, target: target(human) }); assert(clicked.ok, clean(clicked));
  await until(async () => (await state()).effects.length === 1, 'one actual cloud page effect'); await sleep(150);
  lastFixtureState = await state(); assert.equal(lastFixtureState.effects[0].role, 'alpha'); assert.equal(lastFixtureState.effects[0].cookieRole, 'alpha');
  assert.equal(lastFixtureState.pages.filter(item => item.role === 'beta').length, 1, 'Other Bot browser remains undisturbed');
  const after = await page.evaluate(id => window.grokbot.captureScreen(id, { persist: false }), ids.alpha); assert(after.ok); assert.notEqual(after.dataUrl, human.dataUrl);
  fs.writeFileSync(path.join(output, 'cloud-node-manual-frame.png'), Buffer.from(after.dataUrl.split(',')[1], 'base64'));
  assert((await page.evaluate(({ id, target }) => window.grokbot.screenControl(id, 'release', target), { id: ids.alpha, target: target(after) })).ok);
  record('Mac 接管一块云屏，旧帧点击被拒，新画面点击实际生效且独立 cookie 与另一 Bot 屏幕保持隔离');

  sequence.push({phase:'manual-takeover-complete',at:Date.now()});
}
(async () => {
  assert.notEqual(process.env.OPENBOT_CLOUD_LIVE, '1', 'Paid provider tests require their separate bounded harness');
  nodeToken = privateToken('OPENBOT_CLOUD_TOKEN_FILE'); fixtureToken = privateToken('OPENBOT_CLOUD_FIXTURE_TOKEN_FILE');
  fs.mkdirSync(output, { recursive: true }); fs.mkdirSync(desktopDir, { recursive: true, mode: 0o700 });
  cloudDescription = await node('describe'); assert(cloudDescription.available); assert.equal(cloudDescription.host.platform, 'linux');
  for (const [role, harness] of [['alpha', 'legacy'], ['beta', 'pi']]) {
    const plan = cloudDescription.bots.find(item => item.id === ids[role])?.plan?.apiExecution;
    assert(plan && plan.model === 'owned-cloud-' + role && plan.harness === harness, 'Cloud must be configured with owned fixture models before this no-paid test');
  }
  await request(fixtureUrl, fixtureToken, '/reset', { run });
  await new Promise(resolve => brainFixture.listen(0, '127.0.0.1', resolve)); origin = 'http://127.0.0.1:' + brainFixture.address().port;
  seed(); await launch();
  const connected = await page.evaluate(() => window.grokbot.nodeExecutionConnect()); assert(connected.connected, clean(connected));
  const desktop = await page.evaluate(() => window.grokbot.info());
  assert.notEqual(connected.host.id, desktop.executionHost.id); assert.equal(connected.host.platform, 'linux');
  // A prior owned run deliberately disconnected without handing back. Reusing
  // the same cloud installation requires an explicit, fresh handoff; never
  // release an unrelated page as test setup.
  for (const role of ['alpha', 'beta']) {
    const screen = await page.evaluate(id => window.grokbot.screenStatus(id), ids[role]);
    if (screen.running && screen.owner === 'human') {
      assert(screen.url.startsWith('http://127.0.0.1:4720/page/'), 'Refuse to hand back a page outside this owned fixture');
      const fresh = await page.evaluate(id => window.grokbot.captureScreen(id, { persist: false }), ids[role]); assert(fresh.ok);
      assert((await page.evaluate(({ id, target }) => window.grokbot.screenControl(id, 'release', target), { id: ids[role], target: target(fresh) })).ok);
    }
  }
  record('原生 Mac App 连接实际 Linux 云节点，两种节点模型计划和 Pi/默认内核正确，主机身份独立');

  await page.locator('#chat-input').fill('CLOUD_HAPPY 把网页观察派给两个节点 Bot，等真实结果读回后汇总。'); await page.locator('#btn-send').click();
  await approve('tasks_dispatch', ids.brain); await approve('tasks_dispatch', ids.brain);
  for (const role of ['alpha', 'beta']) {
    await until(async () => (await page.evaluate(() => window.__cloudApprovals)).some(item => item.name === 'screen_open' && item.botId === ids[role]), role + ' cloud open approval');
    assert.equal((await state()).pages.filter(item => item.role === role).length, 0, 'Cloud page must not load before approval');
    const approval = await approve('screen_open', ids[role]); assert.equal(approval.hostId, connected.host.id); assert(approval.remote);
  }
  record('主脑派单与两台云端浏览器的逐次授权均经真实 App 审批，批准前没有页面访问');
  if(manualBeforeSummary){await until(()=>brainRequests.some(item=>item.phase==='summary'),'real results read before manual takeover',60000);await performManual(connected);releaseSummary();}
  const final = await until(async () => {
    const state = await page.evaluate(() => window.grokbot.loadState());
    return state.bots.find(item => item.id === ids.brain).messages.find(item => item.role === 'bot' && item.text.includes('CLOUD_REAL_SUMMARY'));
  }, 'real cloud task results read back', 60000);
  const completed = (await tasks()).filter(task => task.title.endsWith(run)); assert.equal(completed.length, 2);
  assert(completed.every(task => task.status === 'done' && task.executorKind === 'remote' && task.hostId === connected.host.id));
  lastFixtureState = await state(); assert.equal(lastFixtureState.requests.filter(item => item.sawActualImage).length, 2);
  const remote = (await node('tasks')).tasks.filter(task => completed.some(proxy => proxy.id === task.requestId)); assert.equal(remote.length, 2);
  assert(remote.every(task => task.status === 'done')); assert.equal(new Set(remote.map(task => task.harness)).size, 2);
  record('两个执行 Bot 在 Linux 独立 Chromium 屏幕观察，真实 PNG 回灌各自模型，云端任务均完成');
  assert(brainRequests.find(item => item.phase === 'summary').readResults.every(task => task.status === 'done'));
  for (const role of ['ALPHA', 'BETA']) assert(final.text.includes('CLOUD_' + role + '_ACTUAL_TITLE_' + run));
  await until(async () => {
    const updates = await page.evaluate(() => window.__cloudTasks);
    return completed.every(task => updates.some(event => event.task?.id === task.id && event.task.status === 'done'))
      && !await page.locator('#btn-send.stop').count();
  }, 'both terminal task:update events and primary terminal UI');
  // Let one full remote event poll arrive as well: late final/paused events
  // must not recreate a completed worker's quiet progress line.
  await sleep(1700);
  assert.deepEqual(await page.locator('.tool-event .tool-event-owner').allTextContents(), [], 'Completed worker progress must disappear from quiet primary chat');
  await snapshot('summary'); fs.writeFileSync(path.join(output, 'cloud-node-summary-dom.txt'), clean(await page.locator('body').innerText()));
  record('Mac 主脑通过 tasks_wait 读回两条真实结果并汇总，两个终态事件抵达后不残留执行 Bot 进度');

  if(!manualBeforeSummary)await performManual(connected);

  const cancel = await page.evaluate(({ id, run }) => window.grokbot.dispatchTask({ botId: id, title: 'Cloud owned cancel ' + run, mode: 'browser',
    instruction: 'CLOUD_CANCEL_' + run + '_ALPHA 只读取自己的屏幕标题并等待，不点击、不输入。' }), { id: ids.alpha, run }); assert(cancel.ok, clean(cancel));
  await until(async () => (await state()).requests.some(item => item.held && !item.closed), 'held cloud owned model');
  const nodeTask = await until(async () => (await node('tasks')).tasks.find(task => task.requestId === cancel.task.id && task.status === 'running'), 'cloud cancel task running');
  assert((await page.evaluate(id => window.grokbot.cancelTask(id), cancel.task.id)).ok);
  await until(async () => (await tasks()).find(task => task.id === cancel.task.id)?.status === 'canceled', 'Mac task canceled');
  await until(async () => (await node('tasks/' + nodeTask.id)).task.status === 'canceled', 'cancel reaches actual cloud node');
  await until(async () => (await state()).requests.some(item => item.held && item.closed), 'cloud node aborts in-flight model request');
  record('Mac 取消传播到实际云节点，停止持久任务并中止模型 HTTP 请求');

  if(manualBeforeSummary)assert(sequence.findIndex(e=>e.phase==='manual-takeover-complete')<sequence.findIndex(e=>e.phase==='brain-summary'));
  const count = (await node('tasks')).tasks.length, modelCount = (await state()).requests.length;
  assert.equal((await page.evaluate(() => window.grokbot.nodeExecutionDisconnect())).connected, false);
  const rejected = await page.evaluate(id => window.grokbot.dispatchTask({ botId: id, title: 'Must not replay', mode: 'browser', instruction: '读取自己的页面，不点击、不输入。' }), ids.beta); assert.equal(rejected.ok, false);
  await sleep(1700); assert.equal((await page.evaluate(() => window.grokbot.nodeExecutionStatus())).connected, false);
  assert.equal((await node('tasks')).tasks.length, count); assert.equal((await state()).requests.length, modelCount);
  assert(!brainRequests.some(item => item.fixtureError)); assert.equal((await state()).errors.length, 0); assert.equal(runtimeErrors.length, 0);
  await snapshot('disconnected'); record('断开后保持断开，拒绝新派单，不自动重连、重复提交或重放云端输入');
})().catch(error => { failure = { message: clean(error.message), stack: clean(error.stack) }; console.error(clean(error.stack)); process.exitCode = 1; }).finally(async () => {
  fs.mkdirSync(output, { recursive: true });
  if (page && !page.isClosed()) try {
    if (failure) for (const task of (await tasks()).filter(task => ['queued', 'running'].includes(task.status))) await page.evaluate(id => window.grokbot.cancelTask(id), task.id);
    await snapshot('final'); fs.writeFileSync(path.join(output, 'cloud-node-dom.txt'), clean(await page.locator('body').innerText()));
    toolEvents.push(...await page.evaluate(() => window.__cloudTools || []));
    taskUpdates.push(...await page.evaluate(() => window.__cloudTasks || []));
  } catch (_) {}
  releaseSummary();
  if (app) await app.close().catch(error => { failure ||= { message: clean(error.message) }; process.exitCode = 1; });
  if (nodeToken) try { finalNodeTasks = (await node('tasks')).tasks.filter(task => task.instruction.includes(run));
    finalAudits = await Promise.all(['alpha', 'beta'].map(role => node('audit?botId=' + ids[role] + '&limit=100'))); } catch (_) {}
  if (fixtureToken) try { lastFixtureState = await state(); } catch (_) {}
  brainFixture.closeAllConnections(); await new Promise(resolve => brainFixture.close(resolve));
  fs.writeFileSync(path.join(output, 'cloud-node-receipt.json'), clean({ version: pkg.version, run, actualBuild, cloudDescription,
    manualBeforeSummary, sequence, realProviders: false, paidProviderCalls: 0, environment: 'Actual native Mac Electron App, SSH tunnel, remote Linux Node and Chromium; owned local-to-each-host model protocol fixtures.',
    passed: results.length, totalPlanned: 7, failed: failure ? 1 : 0, results, brainRequests, fixture: lastFixtureState, runtimeErrors,
    nodeTasks: finalNodeTasks, audits: finalAudits, toolEvents, taskUpdates, ...(failure ? { failure } : {}) }) + '\n');
  for (const stream of ['stdout', 'stderr']) fs.writeFileSync(path.join(output, 'cloud-node-' + stream + '.log'), clean(logs.filter(item => item.stream === stream).map(item => item.text).join('')));
  fs.rmSync(owned, { recursive: true, force: true }); console.log(results.length + '/7 passed' + (failure ? '; failed' : ''));
});
