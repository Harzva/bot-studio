#!/usr/bin/env node
'use strict';
// Real Mac Electron -> SSH tunnel -> deployed Linux Node -> actual Chromium.
// Requires an explicitly armed durable twelve-request proxy; never reruns paid work.
const assert = require('assert/strict');
const fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto');
const { _electron } = require('playwright-core');
const { Config } = require('../src/config');
const { fingerprint } = require('../scripts/build-manifest');
const root = path.resolve(__dirname, '..'), pkg = require('../package.json');
const nodeUrl = String(process.env.OPENBOT_CLOUD_NODE_URL || 'http://127.0.0.1:14718').replace(/\/$/, '');
const fixtureUrl = String(process.env.OPENBOT_CLOUD_FIXTURE_URL || 'http://127.0.0.1:14721').replace(/\/$/, '');
const selected = process.env.OPENBOT_E2E_APP && path.resolve(process.env.OPENBOT_E2E_APP);
const executable = selected && (selected.endsWith('.app') ? path.join(selected, 'Contents/MacOS/OpenBot') : selected);
const output = path.resolve(process.env.OPENBOT_E2E_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-cloud-node-evidence-')));
const owned = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-cloud-node-owned-')), desktopDir = path.join(owned, 'desktop');
const ids = { brain: 'wave_brain', alpha: 'wave_scout', beta: 'wave_verify' };
const run = crypto.randomBytes(9).toString('hex');
const results = [], runtimeErrors = [], logs = [], toolEvents = [], taskUpdates = [], reviewedApprovals = [];
let providerSecrets = [], brainProvider;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
let app, page, origin, actualBuild, failure, nodeToken = '', fixtureToken = '', cloudDescription, lastFixtureState, finalNodeTasks, finalAudits;
function privateToken(name) {
  const file = process.env[name]; assert(file && fs.existsSync(file), name + ' is required');
  const stat = fs.statSync(file); assert.equal(stat.mode & 0o077, 0, name + ' must be private');
  const token = fs.readFileSync(file, 'utf8').trim(); assert(token.length >= 24, name + ' is invalid'); return token;
}
function clean(value) {
  let text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  for (const secret of [nodeToken, fixtureToken, ...providerSecrets].filter(Boolean)) text = text.split(secret).join('[redacted]');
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
function bot(role) {
  const book = ['alpha', 'beta'].map(name => ({ botId: ids[name], title: 'Cloud live ' + name + ' ' + run, mode: 'browser',
    instruction: 'CLOUD_LIVE_' + run + ' 打开 http://127.0.0.1:4721/page/' + name + '?run=' + run +
      '，读取截图中“屏幕标记”后的六位大写十六进制字符，返回 ' + name.toUpperCase() + ':<实际六位字符>。只观察，不点击或输入；不要猜测读屏标记。' }));
  const persona = role === 'brain'
    ? '你是受控云端协作验收主脑。CLOUD_LIVE_' + run + '。两个执行Bot已存在，ID在任务书里，不需要先列清单。' +
      '先对两个不同Bot分别调用tasks_dispatch，mode=browser，不填写agentId。两项都派出后再tasks_wait等实际结果。' +
      '逐字使用以下任务书instruction，不自己开网页、不伪造读屏标记、不重复派单。任务书：' + JSON.stringify(book) +
      '只有两个task均done、各自结果里都有实际读到的六位读屏标记后才汇总。最后只回复ALPHA:<实际值> BETA:<实际值>。'
    : '只用于本次已授权的云端浏览器验收。';
  return { id: ids[role], name: role === 'brain' ? 'HarvisBrain' : role === 'alpha' ? 'ScoutBot' : 'VerifyBot',
    providerId: role === 'brain' ? 'cloud_live_brain' : 'unconfigured_local_' + role, model: '',
    harness: role === 'beta' ? 'pi' : 'legacy', temperature: 0.2, toolsEnabled: true, agent: null,
    executionLocation: role === 'brain' ? 'local' : 'node', persona,
    avatar: role === 'brain' ? 'orbit' : role === 'alpha' ? 'sprout' : 'spark', color: '#7aa2f7',
    messages: [], files: [], skills: [], channels: {}, memory: { profile: '', journal: [] } };
}
function seed() {
  const config = new Config(desktopDir);
  assert(config.upsertProfile({ id: 'cloud_live_brain', name: 'DeepSeek cloud acceptance brain', apiKey: brainProvider.apiKey,
    baseUrl: fixtureUrl + '/live/deepseek/v1', model: brainProvider.model }).ok);
  assert(config.selectProfile('cloud_live_brain').ok); assert(config.setNode({ url: nodeUrl, token: nodeToken }).ok);
  fs.writeFileSync(path.join(desktopDir, 'bots.json'), JSON.stringify({ version: 6, activeId: ids.brain, primaryBotId: ids.brain, orgMinimal: true,
    showProgress: true, showToolDetails: false, configOpen: false, bots: ['brain', 'alpha', 'beta'].map(bot), shared: { files: [], skills: [] } }), { mode: 0o600 });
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
let approvalTimer, approvalBusy = false, approvalFailure;
async function reviewPendingApprovals() {
  if (approvalBusy || !page || page.isClosed()) return;
  approvalBusy = true;
  try {
    const pending = (await page.evaluate(() => window.__cloudApprovals)).filter(item => !item.used);
    for (const approval of pending) {
      const args = approval.args || {}; let permitted = false;
      if (approval.name === 'tasks_dispatch' && approval.botId === ids.brain) {
        const role = args.botId === ids.alpha ? 'alpha' : args.botId === ids.beta ? 'beta' : '';
        permitted = !!role && args.mode === 'browser' && String(args.instruction).includes('CLOUD_LIVE_' + run) &&
          String(args.instruction).includes('http://127.0.0.1:4721/page/' + role + '?run=' + run) &&
          !reviewedApprovals.some(item => item.name === 'tasks_dispatch' && item.targetBotId === args.botId);
      } else if (approval.name === 'screen_open') {
        const role = approval.botId === ids.alpha ? 'alpha' : approval.botId === ids.beta ? 'beta' : '';
        permitted = !!role && args.botId === approval.botId && args.url === 'http://127.0.0.1:4721/page/' + role + '?run=' + run;
        if (permitted) assert.equal((await state()).pages.filter(item => item.role === role).length, 0, 'Actual browser must wait for approval');
      }
      if (!permitted) {
        await page.evaluate(id => window.grokbot.toolApprove({ id, allow: false }), approval.id).catch(() => {});
        throw Error('Unexpected live tool approval; stopped without authorizing it: ' + approval.name);
      }
      const button = page.locator('[data-approval-allow="' + approval.id + '"]'); await button.waitFor(); await button.click();
      await page.evaluate(id => { const item = window.__cloudApprovals.find(item => item.id === id); if (item) item.used = true; }, approval.id);
      reviewedApprovals.push({ id: approval.id, name: approval.name, botId: approval.botId, targetBotId: args.botId, at: Date.now() });
    }
  } catch (error) { approvalFailure = error; } finally { approvalBusy = false; }
}
(async () => {
  assert.equal(process.env.OPENBOT_CLOUD_LIVE, '1', 'Explicit OPENBOT_CLOUD_LIVE=1 required');
  assert.equal(process.env.OPENBOT_CLOUD_LIVE_MAX_CALLS, '12', 'Explicit total allowance 12 required');
  nodeToken = privateToken('OPENBOT_CLOUD_TOKEN_FILE'); fixtureToken = privateToken('OPENBOT_CLOUD_FIXTURE_TOKEN_FILE');
  const file = process.env.OPENBOT_LIVE_PROVIDERS_FILE; assert(file && (fs.statSync(file).mode & 0o077) === 0, 'Private provider file required');
  const profiles = JSON.parse(fs.readFileSync(file, 'utf8')); providerSecrets = profiles.map(item => item.apiKey).filter(Boolean);
  brainProvider = profiles.find(item => item.id === 'deepseek'); assert(brainProvider?.apiKey && brainProvider.model === 'deepseek-flash');
  fs.mkdirSync(output, { recursive: true }); fs.mkdirSync(desktopDir, { recursive: true, mode: 0o700 });
  cloudDescription = await node('describe'); assert(cloudDescription.available); assert.equal(cloudDescription.host.platform, 'linux');
  for (const [role, model, harness] of [['alpha', 'deepseek-flash', 'legacy'], ['beta', 'qwen3.7-plus', 'pi']]) {
    const plan = cloudDescription.bots.find(item => item.id === ids[role])?.plan?.apiExecution;
    assert(plan && plan.model === model && plan.harness === harness, 'Actual node provider/Harness plan must be ready before live test');
  }
  const initialProxy = await state(); assert.equal(initialProxy.armed, false); assert.equal(initialProxy.charged, 0);
  seed(); await launch();
  const connected = await page.evaluate(() => window.grokbot.nodeExecutionConnect()); assert(connected.connected, clean(connected));
  assert.notEqual(connected.host.id, (await page.evaluate(() => window.grokbot.info())).executionHost.id);
  for (const role of ['alpha', 'beta']) {
    const screen = await page.evaluate(id => window.grokbot.screenStatus(id), ids[role]);
    if (screen.running && screen.owner === 'human') {
      assert(/^http:\/\/127\.0\.0\.1:472[01]\/page\//.test(screen.url), 'Do not hand back unrelated private work');
      const frame = await page.evaluate(id => window.grokbot.captureScreen(id, { persist: false }), ids[role]); assert(frame.ok);
      assert((await page.evaluate(({ id, target }) => window.grokbot.screenControl(id, 'release', target), { id: ids[role], target: target(frame) })).ok);
    }
  }
  record('最终 App、实际云节点、两订阅模型及不同 Harness 已核对；付费前完成原生设置验收');
  await request(fixtureUrl, fixtureToken, '/arm', { run, maxCalls: 12 });
  approvalTimer = setInterval(() => reviewPendingApprovals(), 200);
  await page.locator('#chat-input').fill('CLOUD_LIVE_' + run + ' 按当前任务书委派已有执行 Bot，等真实结果读回后汇总。'); await page.locator('#btn-send').click();
  await until(async () => { if (approvalFailure) throw approvalFailure; const s = await state(); return s.holds.some(item => item.role === 'alpha' && !item.releasedAt) && s; }, 'actual Alpha image response held for handoff', 90000);
  const ownedTasks = await until(async () => { if (approvalFailure) throw approvalFailure; const ts = (await tasks()).filter(task => task.instruction.includes('CLOUD_LIVE_' + run)); return ts.length === 2 && ts; }, 'both actual primary dispatches');
  assert(ownedTasks.every(task => task.executorKind === 'remote' && task.parentRunId && task.hostId === connected.host.id));
  const before = await page.evaluate(id => window.grokbot.captureScreen(id, { persist: false }), ids.alpha); assert(before.ok);
  const takeover = await page.evaluate(({ id, target }) => window.grokbot.screenControl(id, 'takeover', target), { id: ids.alpha, target: target(before) }); assert(takeover.ok && takeover.owner === 'human');
  const stale = await page.evaluate(({ id, target }) => window.grokbot.actScreen(id, { type: 'click', x: 60, y: 40 }, target), { id: ids.alpha, target: target(before) }); assert.equal(stale.ok, false);
  assert.equal((await state()).effects.length, 0);
  const human = await page.evaluate(id => window.grokbot.captureScreen(id, { persist: false }), ids.alpha); assert(human.ok);
  assert((await page.evaluate(({ id, target }) => window.grokbot.actScreen(id, { type: 'click', x: 60, y: 40 }, target), { id: ids.alpha, target: target(human) })).ok);
  await until(async () => (await state()).effects.length === 1, 'actual live cloud human click');
  const handed = await page.evaluate(id => window.grokbot.captureScreen(id, { persist: false }), ids.alpha); assert(handed.ok);
  fs.writeFileSync(path.join(output, 'cloud-live-human-frame.png'), Buffer.from(handed.dataUrl.split(',')[1], 'base64'));
  await request(fixtureUrl, fixtureToken, '/releaseAlpha', {});
  await sleep(300);
  assert.equal((await node('tasks')).tasks.find(task => task.requestId === ownedTasks.find(task => task.botId === ids.alpha).id)?.status, 'running', 'Final Alpha response must wait for explicit handback');
  assert((await page.evaluate(({ id, target }) => window.grokbot.screenControl(id, 'release', target), { id: ids.alpha, target: target(handed) })).ok);
  record('实际模型响应期间 Mac 接管云屏，旧输入被拒，人工点击真实生效，执行 Bot 等待显式交还');
  const final = await until(async () => {
    if (approvalFailure) throw approvalFailure;
    const all = (await tasks()).filter(task => task.instruction.includes('CLOUD_LIVE_' + run));
    if (all.some(task => ['failed', 'canceled', 'interrupted'].includes(task.status))) throw Error('Live worker stopped: ' + all.filter(task => task.status !== 'done').map(task => task.error || task.status).join('; '));
    const st = await page.evaluate(() => window.grokbot.loadState());
    return all.length === 2 && all.every(task => task.status === 'done') && st.bots.find(bot => bot.id === ids.brain).messages.find(message => message.role === 'bot');
  }, 'actual main brain results summary', 90000);
  lastFixtureState = await state();
  for (const role of ['alpha', 'beta']) assert(final.text.toUpperCase().includes(lastFixtureState.markers[role]), 'Main brain must return unknown actual body-only code for ' + role);
  finalNodeTasks = (await node('tasks')).tasks.filter(task => task.instruction.includes('CLOUD_LIVE_' + run)); assert.equal(finalNodeTasks.length, 2);
  for (const role of ['alpha', 'beta']) {
    const task = finalNodeTasks.find(task => task.botId === ids[role]); assert.equal(task.status, 'done');
    assert(task.output.toUpperCase().includes(lastFixtureState.markers[role]));
    const observed = lastFixtureState.requests.filter(item => item.role === role && item.imageCount > 0);
    assert(observed.length && observed.some(item => item.responseContainsCode?.[role]));
    assert(observed.every(item => !item.metadataContainsExpectedCode), 'Worker code must come from image, not prompt or page-title metadata');
  }
  assert.equal(lastFixtureState.effects.length, 1); assert.equal(lastFixtureState.effects[0].cookieRole, 'alpha');
  assert(lastFixtureState.charged <= 12 && lastFixtureState.charged >= 5); assert.equal(lastFixtureState.errors.length, 0);
  assert.equal(runtimeErrors.length, 0); assert(reviewedApprovals.filter(item => item.name === 'tasks_dispatch').length === 2);
  await snapshot('live-summary'); record('DeepSeek 与千问从实际云屏图像读出未知正文读屏标记，主脑读回两个持久完成结果再汇总', { modelRequests: lastFixtureState.charged });
  assert.equal((await page.evaluate(() => window.grokbot.nodeExecutionDisconnect())).connected, false);
  record('真实订阅验收结束后关闭控制通道，持久预算限制总调用不超过十二次，未自动重试');
})().catch(error => { failure = { message: clean(error.message), stack: clean(error.stack) }; console.error(clean(error.stack)); process.exitCode = 1; }).finally(async () => {
  clearInterval(approvalTimer);
  fs.mkdirSync(output, { recursive: true });
  if (page && !page.isClosed()) try {
    if (failure) { await request(fixtureUrl, fixtureToken, '/releaseAlpha', {}).catch(() => {});
      for (const task of (await tasks()).filter(task => ['queued', 'running'].includes(task.status))) await page.evaluate(id => window.grokbot.cancelTask(id), task.id); }
    await snapshot('live-final'); fs.writeFileSync(path.join(output, 'cloud-live-dom.txt'), clean(await page.locator('body').innerText()));
    toolEvents.push(...await page.evaluate(() => window.__cloudTools || []));
    taskUpdates.push(...await page.evaluate(() => window.__cloudTasks || []));
  } catch (_) {}
  if (app) await app.close().catch(error => { failure ||= { message: clean(error.message) }; process.exitCode = 1; });
  if (nodeToken) try { finalNodeTasks = (await node('tasks')).tasks.filter(task => task.instruction.includes('CLOUD_LIVE_' + run));
    finalAudits = await Promise.all(['alpha', 'beta'].map(role => node('audit?botId=' + ids[role] + '&limit=100'))); } catch (_) {}
  if (fixtureToken) try { lastFixtureState = await state(); } catch (_) {}
  fs.writeFileSync(path.join(output, 'cloud-live-receipt.json'), clean({ version: pkg.version, run, actualBuild, cloudDescription,
    realProviders: true, maxModelRequests: 12, actualModelRequests: lastFixtureState?.charged, budgetScope: 'Durably charged before a single fixed-origin forward; no automatic re-arm or retry.',
    environment: 'Actual native Mac App -> private SSH tunnel -> deployed Linux Node and Chromium -> real DeepSeek and Aliyun subscriptions.',
    passed: results.length, totalPlanned: 4, failed: failure ? 1 : 0, results, reviewedApprovals, proxy: lastFixtureState, runtimeErrors,
    nodeTasks: finalNodeTasks, audits: finalAudits, toolEvents, taskUpdates, ...(failure ? { failure } : {}) }) + '\n');
  for (const stream of ['stdout', 'stderr']) fs.writeFileSync(path.join(output, 'cloud-live-' + stream + '.log'), clean(logs.filter(item => item.stream === stream).map(item => item.text).join('')));
  fs.rmSync(owned, { recursive: true, force: true }); console.log(results.length + '/4 passed' + (failure ? '; failed' : ''));
});
