#!/usr/bin/env node
'use strict';
const {appAction}=require('./ui-helpers');
// Real Electron IPC and its task queue against a separate Node process's real
// HTTP executor, owned model replies and real Chromium. No subscription keys.
const assert = require('assert/strict');
const fs = require('fs'), path = require('path'), os = require('os'), http = require('http'), crypto = require('crypto');
const { _electron } = require('playwright-core');
const { gracefulClose } = require('./org-chart-fixtures');
const { waitForProfileArchive } = require('../src/unified-workspace-profile');
const { execFileSync } = require('node:child_process');
const { validateConsolidatedCandidate } = require('./consolidation-candidate-helper');
const { Config } = require('../src/config');
const { NodeRuntime } = require('../node/runtime');
const { createNodeServer } = require('../node/server');
const { BROWSER_TOOLS } = require('../src/delegation');
const { fingerprint } = require('../scripts/build-manifest');
const root = path.resolve(__dirname, '..'), pkg = require('../package.json');
const selected = process.env.OPENBOT_E2E_APP && path.resolve(process.env.OPENBOT_E2E_APP);
const executable = selected && (selected.endsWith('.app') ? path.join(selected, 'Contents/MacOS/OpenBot') : selected);
const browserExecutable = process.env.OPENBOT_TEST_BROWSER_EXECUTABLE;
const useCloudWizard = process.env.OPENBOT_E2E_CLOUD_WIZARD === '1', totalPlanned = useCloudWizard ? 10 : 7;
let wizardNodeURL;
const output = path.resolve(process.env.OPENBOT_E2E_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-remote-node-evidence-')));
const owned = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-remote-node-owned-'));
const desktopDir = path.join(owned, 'desktop'), nodeDir = path.join(owned, 'node');
const ids = { brain: 'remote_brain', alpha: 'remote_alpha', beta: 'remote_beta' };
const keys = { brain: 'OWNED_DESKTOP_BRAIN', alpha: 'OWNED_NODE_ALPHA_ONLY', beta: 'OWNED_NODE_BETA_ONLY' };
const results = [], requests = [], pageRequests = [], runtimeErrors = [], logs = [], toolEvents = [];
const steps = new Map(), held = new Map();
let app, page, origin, runtime, nodeServer, actualBuild, failure;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
async function until(fn, label, timeout = 25000) { const end = Date.now() + timeout; while (Date.now() < end) { const value = await fn(); if (value) return value; await sleep(40); } throw Error('Timeout: ' + label); }
function record(name, detail = {}) { results.push({ name, ok: true, ...detail }); console.log('PASS | ' + name); }
function json(res, value, status = 200) { if (!res.destroyed) { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); } }
function reply(res, body, text, calls) { json(res, { model: body.model, choices: [{ message: { role: 'assistant', content: text || null,
  ...(calls ? { tool_calls: calls } : {}) }, finish_reason: calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }); }
const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
function toolResults(body, name) {
  const names = new Map(body.messages.filter(m => m.role === 'assistant').flatMap(m => m.tool_calls || []).map(c => [c.id, c.function.name]));
  return body.messages.filter(m => m.role === 'tool' && names.get(m.tool_call_id) === name).map(m => JSON.parse(m.content));
}
function textOf(body) { return body.messages.filter(m => m.role === 'user').map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n'); }
const fixture = http.createServer(async (req, res) => {
  if (req.url.startsWith('/page/')) {
    const name = req.url.split('/').pop(); pageRequests.push({ name, at: Date.now() });
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><meta charset="utf-8"><title>NODE_${name.toUpperCase()}_ACTUAL_TITLE</title><link rel="icon" href="data:,"><style>body{margin:0;font:20px system-ui;background:#fafafa}button{position:absolute;left:20px;top:20px;width:180px;height:50px}p{position:absolute;top:100px;left:20px}</style><button id="owned" data-count="0">Owned manual action</button><p id="count">Count: 0</p><script>let count=0;document.querySelector('button').onclick=()=>{count++;document.querySelector('#owned').setAttribute('data-count',String(count));document.querySelector('#count').textContent='Count: '+count}</script>`); return;
  }
  const name = req.url.match(/^\/(brain|alpha|beta)\/v1\/chat\/completions$/)?.[1];
  if (!name) { res.writeHead(404); res.end(); return; }
  const entry = { name, at: Date.now() }; requests.push(entry); res.on('close', () => { entry.closed = true; });
  try {
    assert(requests.length <= 18, 'owned fixture request cap'); assert.equal(req.headers.authorization, 'Bearer ' + keys[name]);
    let raw = ''; for await (const chunk of req) raw += chunk; const body = JSON.parse(raw), text = textOf(body);
    assert.equal(body.model, 'owned-remote-' + name); assert(!body.stream);
    const label = name === 'brain' ? 'HAPPY' : text.includes('REMOTE_CANCEL') ? 'CANCEL' : 'HAPPY';
    const counter = name + ':' + label, step = (steps.get(counter) || 0) + 1; steps.set(counter, step); Object.assign(entry, { label, step, model: body.model });
    if (label === 'CANCEL') { assert.equal(step, 1); held.set('CANCEL', { res, body, entry }); return; }
    if (name === 'brain') {
      if (step === 1) return reply(res, body, null, ['alpha', 'beta'].map(worker => call('dispatch_' + worker, 'tasks_dispatch', {
        botId: ids[worker], title: 'Remote owned ' + worker, mode: 'browser',
        instruction: 'REMOTE_HAPPY_' + worker.toUpperCase() + ' 打开 ' + origin + '/page/' + worker + '，只观察页面标题，不点击、不输入、不修改页面。返回实际看到的标题。' })));
      if (step === 2) {
        const tasks = toolResults(body, 'tasks_dispatch').filter(r => r.ok).map(r => r.data); assert.equal(tasks.length, 2);
        assert(tasks.every(t => t.parentRunId && t.delegatorBotId === ids.brain && t.executorKind === 'remote'));
        entry.tasks = tasks.map(t => ({ id: t.id, botId: t.botId, hostId: t.hostId, parentRunId: t.parentRunId }));
        return reply(res, body, null, tasks.map((t, i) => call('wait_' + i, 'tasks_wait', { taskId: t.id, timeoutMs: 30000 })));
      }
      assert.equal(step, 3, 'one actual readback before summary');
      const tasks = toolResults(body, 'tasks_wait').filter(r => r.ok).map(r => r.data); assert.equal(tasks.length, 2);
      assert(tasks.every(t => t.status === 'done')); assert(tasks.some(t => t.conclusion.includes('NODE_ALPHA_ACTUAL_TITLE'))); assert(tasks.some(t => t.conclusion.includes('NODE_BETA_ACTUAL_TITLE')));
      entry.readResults = tasks.map(t => ({ id: t.id, botId: t.botId, status: t.status, conclusion: t.conclusion }));
      return reply(res, body, 'REMOTE_REAL_SUMMARY NODE_ALPHA_ACTUAL_TITLE + NODE_BETA_ACTUAL_TITLE');
    }
    const offered = body.tools.map(tool => tool.function.name).sort();
    assert.deepEqual(offered, [...BROWSER_TOOLS].sort(), 'Node model receives exactly the host-authorized browser/screen catalog, without desktop, tasks or settings tools');
    entry.offeredTools = offered;
    entry.browserDomObservationSeen = body.messages.some(message => typeof message.content === 'string' && message.content.includes('当前网页的新结构观察'));
    // This scenario intentionally calls screen_open, whose production tool
    // returns a real capture. It does not claim browser_click/fill acceptance.
    if (step === 1) return reply(res, body, null, [call('open_' + name, 'screen_open', { botId: ids[name], url: origin + '/page/' + name })]);
    assert.equal(step, 2); const opened = toolResults(body, 'screen_open'); assert.equal(opened.length, 1); assert(opened[0].ok);
    const frames = body.messages.flatMap(m => Array.isArray(m.content) ? m.content.filter(c => c.type === 'image_url') : []);
    assert(frames.length && frames.at(-1).image_url.url.startsWith('data:image/png;base64,') && frames.at(-1).image_url.url.length > 1000, 'node model receives actual Chromium screenshot');
    entry.sawActualImage = true;
    return reply(res, body, 'NODE_' + name.toUpperCase() + '_ACTUAL_TITLE');
  } catch (e) { entry.fixtureError = e.message; json(res, { error: { message: 'Owned remote fixture: ' + e.message } }, 503); }
});
function bot(name, node) {
  return { id: ids[name], name: name === 'brain' ? '超级大脑' : name === 'alpha' ? '节点分析 Bot' : '节点观察 Bot',
    providerId: name === 'brain' ? 'owned_brain' : node ? 'owned_node_' + name : 'unconfigured_local_' + name,
    model: '', harness: name === 'beta' ? 'pi' : 'legacy', temperature: 0.2, toolsEnabled: true, agent: null,
    executionLocation: name === 'brain' ? 'local' : 'node', persona: 'Only perform this owned acceptance task.',
    avatar: name === 'brain' ? 'orbit' : name === 'alpha' ? 'sprout' : 'spark', color: '#7aa2f7',
    messages: [], files: [], skills: [], channels: {}, memory: { profile: '', journal: [] } };
}
async function seed() {
  runtime = new NodeRuntime({ home: nodeDir, startChannels: false });
  assert(runtime.replaceState({ version: 6, bots: ['alpha', 'beta'].map(n => bot(n, true)), shared: { files: [], skills: [] }, primaryBotId: ids.alpha }).ok);
  for (const name of ['alpha', 'beta']) assert(runtime.config.upsertProfile({ id: 'owned_node_' + name, name: 'Node ' + name,
    apiKey: keys[name], baseUrl: origin + '/' + name + '/v1', model: 'owned-remote-' + name }).ok);
  nodeServer = createNodeServer({ runtime, rateLimit: 0, execution: { executablePath: browserExecutable, leaseMs: 30000 } });
  const bound = await nodeServer.listen(0, '127.0.0.1');
  const config = new Config(desktopDir);
  assert(config.upsertProfile({ id: 'owned_brain', name: 'Desktop Brain', apiKey: keys.brain, baseUrl: origin + '/brain/v1', model: 'owned-remote-brain' }).ok);
  assert(config.selectProfile('owned_brain').ok);
  wizardNodeURL = 'http://127.0.0.1:' + bound.port;
  if (!useCloudWizard) assert(config.setNode({ url:wizardNodeURL, token:runtime.token }).ok);
  fs.writeFileSync(path.join(desktopDir, 'bots.json'), JSON.stringify({ version: 6, activeId: ids.brain, primaryBotId: ids.brain, orgMinimal: true,
    showProgress: true, showToolDetails: false, configOpen: false, bots: (useCloudWizard ? ['brain'] : ['brain','alpha','beta']).map(n => bot(n, false)), shared: { files: [], skills: [] } }), { mode: 0o600 });
  const localConfig = fs.readFileSync(path.join(desktopDir, 'config.json'), 'utf8');
  assert(!localConfig.includes(keys.alpha) && !localConfig.includes(keys.beta), 'node model credentials never seeded on desktop');
}
async function inspectBuild() {
  const expected = fingerprint();
  const runtimeFiles = Object.fromEntries(Object.entries(expected.files).filter(([name]) => !['package.json', 'package-lock.json'].includes(name)).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  const groups = [...new Set(Object.keys(runtimeFiles).map(name => name.includes('/') ? name.split('/')[0] : name))];
  const actual = await app.evaluate(({ app }, names) => {
    const load = process.getBuiltinModule('module').createRequire(app.getAppPath() + '/package.json');
    const fs = load('fs'), path = load('path'), crypto = load('crypto'), files = {}, hash = value => crypto.createHash('sha256').update(value).digest('hex');
    const visit = name => { const p = path.join(app.getAppPath(), name); if (fs.statSync(p).isDirectory()) fs.readdirSync(p).sort().forEach(child => visit(name + '/' + child)); else files[name] = hash(fs.readFileSync(p)); };
    names.forEach(visit);
    const info = path.join(app.getAppPath(), 'build-info.json'), build = fs.existsSync(info) ? JSON.parse(fs.readFileSync(info)) : null, pkg = load(app.getAppPath() + '/package.json');
    return { version: app.getVersion(), packaged: app.isPackaged, executablePath: process.execPath, appPath: app.getAppPath(), userData: app.getPath('userData'),
      runtimeSha256: hash(JSON.stringify(Object.fromEntries(Object.entries(files).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)))), runtimeDigestOrder: 'sorted-paths', packageIdentity: { name: pkg.name, version: pkg.version, main: pkg.main, dependencies: pkg.dependencies }, sourceSha256: build?.sourceSha256 || null };
  }, groups);
  assert.equal(actual.version, pkg.version); assert.equal(actual.userData, desktopDir);
  assert.deepEqual(actual.packageIdentity, { name: pkg.name, version: pkg.version, main: pkg.main, dependencies: pkg.dependencies });
  assert.equal(actual.runtimeSha256, sha(JSON.stringify(runtimeFiles)));
  if (executable) { assert(actual.packaged); assert.equal(fs.realpathSync(actual.executablePath), fs.realpathSync(executable)); assert.equal(actual.sourceSha256, expected.sourceSha256);
    actual.asarSha256 = sha(fs.readFileSync(actual.appPath)); if (process.env.OPENBOT_E2E_ASAR_SHA256) assert.equal(actual.asarSha256, process.env.OPENBOT_E2E_ASAR_SHA256);
  } else { assert(!actual.packaged); actual.sourceSha256 = expected.sourceSha256; }
  return actual;
}
const sourceBefore = fingerprint().sourceSha256, teardown = [], archiveProofs = [];
function validateCandidate() {
  assert.equal(fingerprint().sourceSha256, sourceBefore, 'Runtime source changed');
  if (selected) assert(validateConsolidatedCandidate(selected, output, root), 'Use exact owned consolidated candidate');
}
async function archiveAfterExit(home) {
  const started = Date.now();
  try {
    const result = await waitForProfileArchive({ home, timeoutMs: 30000 });
    assert(['complete', 'unused'].includes(result.status));
    if (result.status === 'unused') assert(!fs.existsSync(path.join(home, 'unified-workspace/workspace.db')));
    const helpers = execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' }).split('\n').filter(line => line.includes(' --archive-after-exit ' + home + ' '));
    assert.deepEqual(helpers, [], 'Owned profile archive helper must exit before restart/removal');
    archiveProofs.push({ ok: true, home, elapsedMs: Date.now() - started, result, ownedHelpers: [] });
  } catch (error) {
    archiveProofs.push({ ok: false, home, elapsedMs: Date.now() - started, error: { code: error.code, message: error.message } });
    throw error;
  }
}
async function closeApp() {
  if (!app) return;
  const closing = app; app = null; page = null;
  try { teardown.push(await gracefulClose(closing, output, { timeoutMs: 55000 })); await archiveAfterExit(desktopDir); }
  catch (error) { teardown.push(error.quitProof || { graceful: false, error: error.message }); throw error; }
}
async function launch() {
  validateCandidate();
  const env = { ...process.env, OPENBOT_USERDATA: desktopDir };
  for (const key of Object.keys(env)) if (/^(ELECTRON_RUN_AS_NODE|NODE_OPTIONS|GROKBOT_USERDATA|OPENBOT_LIVE_PROVIDERS_FILE)$|(?:API_KEY|API_BASE|BASE_URL)$/.test(key)) delete env[key];
  app = await _electron.launch({ executablePath: executable || require('electron'), args: executable ? [] : [root], cwd: root, env, timeout: 25000 });
  for (const [stream, pipe] of [['stdout', app.process().stdout], ['stderr', app.process().stderr]]) if (pipe) pipe.on('data', b => logs.push({ stream, text: String(b) }));
  page = await app.firstWindow(); page.on('pageerror', e => runtimeErrors.push(e.message));
  await page.locator('#chat-input').waitFor();
  const state = await page.evaluate(() => window.grokbot.loadState());
  assert.equal(state.activeId, ids.brain); assert.equal(state.primaryBotId, ids.brain);
  assert.equal(await page.locator('.bot-item[data-id="' + ids.brain + '"]').count(), 1, 'Retained primary exists even when Jarvis sidebar is collapsed');
  actualBuild = await inspectBuild();
  await page.evaluate(() => {
    window.__remoteApprovals = []; window.__remoteTools = [];
    window.grokbot.onToolApproval(e => window.__remoteApprovals.push(e)); window.grokbot.onToolEvent(e => window.__remoteTools.push(e));
  });
}
async function tasks() { return (await page.evaluate(() => window.grokbot.listTasks())).tasks; }
async function waitTask(id, status) { return until(async () => { const task = (await tasks()).find(t => t.id === id); return task?.status === status ? task : false; }, 'desktop task ' + status); }
async function approve(name, botId) {
  const request = await until(async () => (await page.evaluate(() => window.__remoteApprovals)).find(r => !r.used && r.name === name && r.botId === botId), 'native approval ' + name + '/' + botId);
  const button = page.locator('[data-approval-allow="' + request.id + '"]'); await button.waitFor(); await button.click();
  await page.evaluate(id => { window.__remoteApprovals.find(r => r.id === id).used = true; }, request.id);
  return request;
}
const target = s => ({ hostId: s.hostId, screenDriverId: s.screenDriverId, screenId: s.screenId, generation: s.generation, inputRevision: s.inputRevision });
async function snapshot(label) { await page.screenshot({ path: path.join(output, 'remote-node-' + label + '.png') }); }
(async () => {
  assert(browserExecutable && fs.existsSync(browserExecutable), 'explicit OPENBOT_TEST_BROWSER_EXECUTABLE required');
  fs.mkdirSync(output, { recursive: true }); fs.mkdirSync(desktopDir, { recursive: true, mode: 0o700 });
  await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve)); origin = 'http://127.0.0.1:' + fixture.address().port;
  await seed(); await launch();
  if (useCloudWizard) {
    await appAction(page, '#btn-cloud'); await page.locator('#cloud-existing').waitFor(); await snapshot('cloud-entry');
    assert.match(await page.locator('[data-cloud-step="choose"]').innerText(), /账号登录、二维码配对和手机端还在后续阶段/);
    await page.locator('#cloud-new').click();
    assert.equal(await page.locator('#cloud-server-target').isVisible(), true);
    assert.equal(await page.locator('.cloud-providers a').count(), 3);
    assert.equal(await page.locator('#cloud-start-deploy').isVisible(), false);
    await snapshot('cloud-new-node');
    await page.locator('[data-cloud-step="server"] [data-cloud-back="choose"]').click();
    record('桌面一个连接云端入口提供新部署与已有节点；新部署先检查再确认，官方云商链接可见');
    await page.locator('#cloud-existing').click(); await page.locator('#cloud-node-address').fill(wizardNodeURL);
    await page.locator('#cloud-access-token').fill('OWNED_WRONG_TOKEN'); await page.locator('#cloud-test-existing').click();
    await until(async()=> (await page.locator('#cloud-status').innerText()).includes('令牌不对'), 'wrong node token visible');
    assert.equal(new Config(desktopDir).nodeConfig().token, ''); assert.equal((await page.evaluate(()=>window.grokbot.nodeExecutionStatus())).connected,false);
    record('已有节点的无效令牌如实失败，不保存配置、不建立执行会话');
    await page.locator('#cloud-access-token').fill(runtime.token); await page.locator('#cloud-test-existing').click();
    await page.locator('#cloud-remote-bots .cloud-bot-row').first().waitFor();
    assert.equal(await page.locator('input[name="cloud-remote-bot"]:checked').count(),2);
    await snapshot('cloud-node-review'); await page.locator('#cloud-finish-connect').click();
    await page.locator('[data-cloud-step="ready"]:visible').waitFor(); await snapshot('cloud-ready');
    const mirrored=await page.evaluate(()=>window.grokbot.loadState());
    assert.equal(mirrored.bots.length,3); assert(mirrored.bots.filter(b=>b.id!==ids.brain).every(b=>b.executionLocation==='node' && b.nodeHostId));
    const privateConfig=fs.readFileSync(path.join(desktopDir,'config.json'),'utf8');assert(!privateConfig.includes(keys.alpha)&&!privateConfig.includes(keys.beta));
    await page.locator('#cloud-done').click();
    record('从只有主脑的桌面通过真实向导认证，选中两个节点Bot并保持ID；节点模型密钥与历史未下载');
  }
  const connected = await page.evaluate(wizard => wizard ? window.grokbot.nodeExecutionStatus() : window.grokbot.nodeExecutionConnect(),useCloudWizard); assert(connected.connected, JSON.stringify(connected));
  assert.notEqual(app.process().pid, process.pid, 'Node executor and Electron run in separate OS processes');
  const plans = connected.bots.map(b => b.plan.apiExecution);
  assert(plans.some(p => p.model === 'owned-remote-alpha' && p.harness === 'legacy'));
  assert(plans.some(p => p.model === 'owned-remote-beta' && p.harness === 'pi'));
  assert.equal(requests.length, 0);
  record('原生 Electron 与独立 Node 进程身份/构建指纹对应，节点独有两模型和 legacy/Pi 内核可用');

  await page.locator('#chat-input').fill('REMOTE_HAPPY 把网页观察派给两个节点 Bot，等真实结果读回后汇总。'); await page.locator('#btn-send').click();
  await approve('tasks_dispatch', ids.brain); await approve('tasks_dispatch', ids.brain);
  const opens = [];
  for (const name of ['alpha', 'beta']) {
    await until(async () => (await page.evaluate(() => window.__remoteApprovals)).some(r => r.name === 'screen_open' && r.botId === ids[name]), name + ' node open approval');
    assert.equal(pageRequests.filter(p => p.name === name).length, 0, 'no browser page before approval');
    const req = await approve('screen_open', ids[name]); assert.equal(req.hostId, connected.host.id); assert(req.remote); opens.push(req);
  }
  record('主脑两次派单与节点两次页面授权均真实通过原生 UI，批准前页面访问为零');
  const final = await until(async () => {
    const state = await page.evaluate(() => window.grokbot.loadState());
    return state.bots.find(b => b.id === ids.brain).messages.find(m => m.role === 'bot' && m.text.includes('REMOTE_REAL_SUMMARY'));
  }, 'primary actual tasks_wait summary', 45000);
  const completed = (await tasks()).filter(t => t.title.startsWith('Remote owned ')); assert.equal(completed.length, 2);
  assert(completed.every(t => t.status === 'done' && t.executorKind === 'remote' && t.hostId === connected.host.id));
  assert(requests.filter(r => r.name !== 'brain').every(r => r.step !== 2 || r.sawActualImage));
  assert.equal(runtime.execution.board.tasks.length, 2);
  assert.equal(new Set(runtime.execution.board.tasks.map(t => t.apiExecution.harness)).size, 2);
  record('两个节点 Bot 各用自己的模型/Pi 或默认内核，在各自实际 Chromium 屏幕观察并将真实截图回灌模型');
  assert(requests.find(r => r.name === 'brain' && r.step === 3).readResults.every(t => t.status === 'done'));
  assert(final.text.includes('NODE_ALPHA_ACTUAL_TITLE') && final.text.includes('NODE_BETA_ACTUAL_TITLE'));
  await snapshot('summary'); record('主脑 tasks_wait 读到两条真实节点完成记录后才汇总，不依赖桌面执行 Bot 凭据');

  const before = await page.evaluate(id => window.grokbot.captureScreen(id, { persist: false }), ids.alpha); assert(before.ok, JSON.stringify(before));
  assert(!('path' in before)); assert(before.dataUrl.startsWith('data:image/png;base64,'));
  const takeover = await page.evaluate(({ id, target }) => window.grokbot.screenControl(id, 'takeover', target), { id: ids.alpha, target: target(before) }); assert(takeover.ok && takeover.owner === 'human', JSON.stringify(takeover));
  const stale = await page.evaluate(({ id, target }) => window.grokbot.actScreen(id, { type: 'click', x: 60, y: 40 }, target), { id: ids.alpha, target: target(before) }); assert.equal(stale.ok, false);
  assert.equal(await runtime.execution.browserWindows.windows.get(ids.alpha)._page.locator('#owned').getAttribute('data-count'), '0');
  const humanFrame = await page.evaluate(id => window.grokbot.captureScreen(id, { persist: false }), ids.alpha); assert(humanFrame.ok);
  const clicked = await page.evaluate(({ id, target }) => window.grokbot.actScreen(id, { type: 'click', x: 60, y: 40 }, target), { id: ids.alpha, target: target(humanFrame) }); assert(clicked.ok, JSON.stringify(clicked));
  assert.equal(await runtime.execution.browserWindows.windows.get(ids.alpha)._page.locator('#owned').getAttribute('data-count'), '1');
  const after = await page.evaluate(id => window.grokbot.captureScreen(id, { persist: false }), ids.alpha); assert(after.ok); assert.notEqual(after.dataUrl, humanFrame.dataUrl);
  fs.writeFileSync(path.join(output, 'remote-node-manual-frame.png'), Buffer.from(after.dataUrl.split(',')[1], 'base64'));
  assert((await page.evaluate(({ id, target }) => window.grokbot.screenControl(id, 'release', target), { id: ids.alpha, target: target(after) })).ok);
  record('Mac IPC 接管节点屏幕后拒绝旧帧输入，新预览身份支持真实点击并返回改变后的实际画面');

  const cancel = await page.evaluate(id => window.grokbot.dispatchTask({ botId: id, title: 'Owned remote cancel', mode: 'browser', instruction: 'REMOTE_CANCEL 只读取自己的屏幕标题并等待，不点击、不输入。' }), ids.alpha); assert(cancel.ok, JSON.stringify(cancel));
  await until(() => held.has('CANCEL'), 'pending node-owned model');
  const remoteTask = await until(() => runtime.execution.board.tasks.find(t => t.title === 'Owned remote cancel' && t.status === 'running'), 'node task running');
  assert((await page.evaluate(id => window.grokbot.cancelTask(id), cancel.task.id)).ok);
  await waitTask(cancel.task.id, 'canceled'); await until(() => runtime.execution.board.get(remoteTask.id).status === 'canceled', 'cancel reaches Node');
  await until(() => held.get('CANCEL').entry.closed, 'node abort closes owned model response');
  record('桌面取消真实传播到 Node 队列和在途模型请求，不留下后台继续运行');

  const count = runtime.execution.board.tasks.length, modelCount = requests.length;
  assert.equal((await page.evaluate(() => window.grokbot.nodeExecutionDisconnect())).connected, false);
  const rejected = await page.evaluate(id => window.grokbot.dispatchTask({ botId: id, title: 'Must not replay', mode: 'browser', instruction: '读取自己的页面，不点击、不输入。' }), ids.beta); assert.equal(rejected.ok, false);
  await sleep(1500); assert.equal((await page.evaluate(() => window.grokbot.nodeExecutionStatus())).connected, false);
  assert.equal(runtime.execution.board.tasks.length, count); assert.equal(requests.length, modelCount); assert.equal(runtime.execution.session, null);
  assert(!requests.some(r => r.fixtureError), JSON.stringify(requests.filter(r => r.fixtureError))); assert.equal(runtimeErrors.length, 0);
  await snapshot('disconnected'); record('显式断开后保持断开，拒绝新派单，不自动重连、重复提交或重放页面输入');
})().catch(e => { failure = { message: e.message, stack: e.stack }; console.error(e.stack); process.exitCode = 1; }).finally(async () => {
  fs.mkdirSync(output, { recursive: true });
  if (page && !page.isClosed()) try { await snapshot('final'); fs.writeFileSync(path.join(output, 'remote-node-dom.txt'), await page.locator('body').innerText()); toolEvents.push(...await page.evaluate(() => window.__remoteTools || [])); } catch (_) {}
  if (app) await closeApp().catch(e => { failure ||= { message: e.message }; process.exitCode = 1; });
  const nodeTasks = runtime?.execution?.tasks().tasks || [], nodeHistory = runtime?.execution?.history?.data || null;
  if (nodeServer) await nodeServer.close().catch(() => {});
  fixture.closeAllConnections(); await new Promise(resolve => fixture.close(resolve));
  try { validateCandidate(); } catch (error) { failure ||= { message: error.message }; process.exitCode = 1; }
  fs.writeFileSync(path.join(output, 'remote-node-receipt.json'), JSON.stringify({ ok: !failure && results.length === totalPlanned, checks: results, teardown, archiveProofs, sourceBefore, sourceAfter: fingerprint().sourceSha256, version: pkg.version, actualBuild, realProviders: false,
    environment: 'Actual packaged Electron IPC + source NodeRuntime in the separate test Node process + two persistent Chromium contexts + owned loopback chatOnce model/page fixtures; no production or remote cloud deployment',
    passed: results.length, totalPlanned, cloudWizard:useCloudWizard, failed: failure ? 1 : 0, results, requests, pageRequests, runtimeErrors, nodeTasks, nodeHistory, toolEvents, ...(failure ? { failure } : {}) }, null, 2) + '\n');
  for (const stream of ['stdout', 'stderr']) fs.writeFileSync(path.join(output, 'remote-node-' + stream + '.log'), logs.filter(l => l.stream === stream).map(l => l.text).join(''));
  if (!failure) fs.rmSync(owned, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }); console.log(results.length + '/'+totalPlanned+' passed' + (failure ? '; failed' : ''));
});
