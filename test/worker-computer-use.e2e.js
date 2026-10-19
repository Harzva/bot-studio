#!/usr/bin/env node
'use strict';
const {more, revealInspector, appAction}=require('./ui-helpers');
// Actual App, saved API Bots, TaskBoard, Pi/legacy and native Chromium input.
// All model endpoints, pages, credentials and side effects belong to this test.
const assert = require('assert/strict');
const fs = require('fs'), path = require('path'), os = require('os'), http = require('http'), crypto = require('crypto');
const { _electron } = require('playwright-core');
const { Config } = require('../src/config');
const { fingerprint } = require('../scripts/build-manifest');
const root = path.resolve(__dirname, '..'), pkg = require('../package.json');
const selected = process.env.OPENBOT_E2E_APP && path.resolve(process.env.OPENBOT_E2E_APP);
const executable = selected && (selected.endsWith('.app') ? path.join(selected, 'Contents/MacOS/OpenBot') : selected);
const output = path.resolve(process.env.OPENBOT_E2E_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-worker-cu-evidence-')));
const owned = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-worker-cu-owned-')), dir = path.join(owned, 'userdata');
const ids = { brain: 'worker_cu_brain', alpha: 'worker_cu_alpha', beta: 'worker_cu_beta', idle: 'worker_cu_idle' };
const keys = Object.fromEntries(Object.keys(ids).map(name => [name, 'OWNED_WORKER_CU_KEY_' + name.toUpperCase()]));
const models = Object.fromEntries(Object.keys(ids).map(name => [name, 'owned-worker-cu-' + name]));
const screenTools = ['screen_capture', 'screen_click', 'screen_key', 'screen_open', 'screen_scroll', 'screen_type'];
const nonce = crypto.randomBytes(4).toString('hex').toUpperCase();
const results = [], requests = [], pageRequests = [], effects = [], logs = [], runtimeErrors = [], snapshots = [], launches = [], approved = [];
const steps = new Map(), held = new Map();
let app, page, origin, actualBuild, failure = null, retainedFixture = null, launchCount = 0;
fs.mkdirSync(output, { recursive: true }); fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const marker = label => 'OWNED_CU_' + label + '_' + nonce;
const pageUrl = (label, botId) => origin + '/page/' + label + '/' + botId;
const botKey = botId => Object.keys(ids).find(name => ids[name] === botId);
const record = (name, evidence = {}) => { results.push({ name, ok: true, ...evidence }); console.log('PASS | ' + name); };
async function until(fn, label, ms = 25000) { const end = Date.now() + ms; while (Date.now() < end) { const value = await fn(); if (value) return value; await sleep(60); } throw Error('Timeout: ' + label); }
function write(name, value) { fs.writeFileSync(path.join(dir, name), JSON.stringify(value, null, 2) + '\n', { mode: 0o600 }); }
function makeBot(name, harness) {
  const id = ids[name];
  return { id, name: name === 'brain' ? '超级大脑' : name === 'alpha' ? '分析 Bot' : name === 'beta' ? '执行 Bot' : '独立 Bot',
    providerId: 'owned_worker_cu_' + name, model: '', harness, temperature: 0.2, toolsEnabled: false, agent: null,
    persona: 'ROLE_WORKER_CU_' + name.toUpperCase(), avatar: name === 'brain' ? 'orbit' : name === 'alpha' ? 'sprout' : 'spark', color: name === 'alpha' ? '#72b98d' : '#7aa2f7',
    messages: [{ id: 'private_' + id, role: 'user', text: 'PRIVATE_HISTORY_' + id, ts: 1 }], summary: { text: 'SUMMARY_' + id, upTo: 1 },
    files: [], skills: [], channels: {}, memory: { profile: 'MEMORY_' + id, journal: [] } };
}
function seed() {
  const config = new Config(dir);
  for (const name of Object.keys(ids)) assert(config.upsertProfile({ id: 'owned_worker_cu_' + name, name: 'Owned ' + name,
    baseUrl: origin + '/api/' + name + '/v1', apiKey: keys[name], model: models[name] }).ok);
  assert(config.selectProfile('owned_worker_cu_brain').ok);
  write('bots.json', { version: 6, primaryBotId: ids.brain, activeId: ids.brain, orgMinimal: false, configOpen: false,
    showProgress: true, showToolDetails: false, bots: [makeBot('brain', 'pi'), makeBot('alpha', 'pi'), makeBot('beta', 'legacy'), makeBot('idle', 'pi')], shared: { files: [], skills: [] } });
}
function json(res, value, status = 200) { if (!res.destroyed) { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); } }
function reply(res, model, text, calls) { json(res, { model, choices: [{ message: { role: 'assistant', content: text || null,
  ...(calls ? { tool_calls: calls } : {}) }, finish_reason: calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 } }); }
function call(id, name, args) { return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } }; }
function toolResults(body, name) {
  const names = new Map(body.messages.filter(m => m.role === 'assistant').flatMap(m => m.tool_calls || []).map(c => [c.id, c.function.name]));
  return body.messages.filter(m => m.role === 'tool' && (!name || names.get(m.tool_call_id) === name)).map(m => JSON.parse(m.content));
}
function textOf(body) { return body.messages.filter(m => m.role === 'user').flatMap(m => typeof m.content === 'string' ? [m.content] : (m.content || []).filter(c => c.type === 'text').map(c => c.text)).join('\n'); }
function hold(label, res, body, entry) { held.set(label, { res, body, entry }); }
function release(label, calls, text) {
  const value = held.get(label); assert(value, 'Owned request gate exists: ' + label); value.entry.released = true;
  if (value.res.destroyed) { value.entry.releaseAfterClose = true; return; }
  value.entry.finished = true; reply(value.res, value.body.model, text, calls);
}
function instruction(label, botId, options = {}) {
  return 'WORKER_CU_' + label + ' 打开 ' + pageUrl(label, botId) +
    (options.readOnly ? '，只观察页面，不点击、不输入。返回已看到的标题。' : '，点击目标按钮一次，确认页面显示 ' + marker(options.expected || label) + ' 后结束。');
}
const rootPlans = {
  HAPPY: [[ids.alpha, 'HAPPY_ALPHA'], [ids.beta, 'HAPPY_BETA']],
  REFUSE: [[ids.alpha, 'REFUSE']],
  CHILDSTOP: [[ids.alpha, 'CHILDSTOP_ALPHA'], [ids.beta, 'CHILDSTOP_BETA']],
  PARENTSTOP: [[ids.alpha, 'PARENT_ACTIVE'], [ids.beta, 'PARENT_QUEUED']]
};
function primaryReply(label, step, body, res) {
  if (step === 1) return reply(res, body.model, null, [call(label + '_list', 'bots_list', {})]);
  if (step === 2) {
    const bots = toolResults(body, 'bots_list').find(r => r.ok)?.data; assert(Array.isArray(bots));
    return reply(res, body.model, null, rootPlans[label].map(([botId, tag], index) => {
      assert(bots.some(b => b.id === botId));
      return call(label + '_dispatch_' + index, 'tasks_dispatch', { botId, mode: 'browser', title: tag, instruction: instruction(tag, botId) });
    }));
  }
  if (step === 3) {
    const tasks = toolResults(body, 'tasks_dispatch').filter(r => r.ok).map(r => r.data); assert.equal(tasks.length, rootPlans[label].length);
    assert(tasks.every(t => t.mode === 'browser'));
    return reply(res, body.model, null, tasks.map((t, index) => call(label + '_wait_' + index, 'tasks_wait', { taskId: t.id, timeoutMs: 30000 })));
  }
  assert.equal(step, 4, 'Primary must await its actual child results before the final reply');
  const tasks = toolResults(body, 'tasks_wait').filter(r => r.ok).map(r => r.data); assert.equal(tasks.length, rootPlans[label].length);
  if (label === 'HAPPY') assert(tasks.every(t => t.status === 'done' && t.completionStatus === 'confirmed'));
  else if (label === 'REFUSE') assert(tasks.every(t => t.status === 'failed' && t.completionStatus !== 'confirmed'));
  else if (label === 'CHILDSTOP') assert(tasks.some(t => t.status === 'canceled') && tasks.some(t => t.status === 'done' && t.completionStatus === 'confirmed'));
  else throw Error('Canceled primary must not request a final model reply');
  return reply(res, body.model, 'WORKER_CU_MAIN_' + label + '_SUMMARY ' + tasks.map(t => t.botId + ':' + t.status + ':' + t.completionStatus + ':' + t.conclusion).join(' | '));
}
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://owned.local');
  if (req.method === 'GET' && url.pathname.startsWith('/page/')) {
    const [, , label, botId] = url.pathname.split('/'); assert(Object.values(ids).includes(botId));
    pageRequests.push({ at: Date.now(), label, botId });
    const alpha = botId === ids.alpha, x = alpha ? 70 : 380, y = alpha ? 100 : 220;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end('<!doctype html><title>' + label + ' 独立工作屏幕</title><link rel="icon" href="data:,"><body style="margin:0;background:' + (alpha ? '#eef8f1' : '#eef2ff') + ';font:22px system-ui">' +
      '<h1 style="margin:24px">' + botId + ' / ' + label + '</h1><button id="target" data-count="0" style="position:absolute;left:' + x + 'px;top:' + y + 'px;width:200px;height:65px" onclick="this.dataset.count=String(Number(this.dataset.count)+1);document.getElementById(\'status\').textContent=' + JSON.stringify(marker(label)).replace(/"/g, '&quot;') + ';fetch(\'/effect/' + label + '/' + botId + '\',{method:\'POST\'})">目标按钮</button>' +
      '<input id="note" aria-label="人工接管后的备注" style="position:absolute;left:70px;top:380px;width:360px;height:46px"><div id="status" style="position:absolute;left:70px;top:460px">尚未完成</div></body>'); return;
  }
  if (req.method === 'POST' && url.pathname.startsWith('/effect/')) {
    const [, , label, botId] = url.pathname.split('/'); effects.push({ at: Date.now(), label, botId }); json(res, { ok: true }); return;
  }
  if (!url.pathname.startsWith('/api/')) { res.writeHead(404); res.end(); return; }
  const entry = { at: Date.now(), path: url.pathname }; requests.push(entry); res.on('close', () => { entry.closed = true; });
  try {
    assert(requests.length <= 100, 'Owned request budget exhausted');
    const name = url.pathname.match(/^\/api\/(brain|alpha|beta|idle)\/v1\/chat\/completions$/)?.[1]; assert(name);
    assert.equal(req.method, 'POST'); assert.equal(req.headers.authorization, 'Bearer ' + keys[name]);
    let raw = ''; for await (const chunk of req) raw += chunk; const body = JSON.parse(raw), text = textOf(body);
    assert.equal(body.model, models[name]); assert.equal(body.temperature, 0.2); assert(!body.stream);
    const frames = body.messages.flatMap(m => Array.isArray(m.content) ? m.content.filter(c => c.type === 'image_url').map(c => c.image_url.url) : []);
    entry.name = name; entry.model = body.model; entry.tools = (body.tools || []).map(t => t.function.name).sort(); entry.imageHashes = frames.map(sha);
    const label = name === 'brain' ? [...text.matchAll(/WORKER_CU_MAIN_(HAPPY|REFUSE|CHILDSTOP|PARENTSTOP)\b/g)].at(-1)?.[1]
      : text.match(/WORKER_CU_(HAPPY_ALPHA|HAPPY_BETA|SCOPE|BUDGET|REFUSE|CHILDSTOP_ALPHA|CHILDSTOP_BETA|PARENT_ACTIVE|PARENT_QUEUED|UNRELATED|READONLY|RESTART_ACTIVE|RESTART_QUEUED)\b/)?.[1];
    assert(label, 'Owned scenario label required'); entry.label = label;
    const counter = name + ':' + label, step = (steps.get(counter) || 0) + 1; steps.set(counter, step); entry.step = step;
    if (name === 'brain') { assert(entry.tools.includes('tasks_dispatch')); return primaryReply(label, step, body, res); }
    assert.deepEqual(entry.tools, screenTools, 'Browser workers receive exactly six screen tools');
    assert(text.includes('ROLE_WORKER_CU_' + name.toUpperCase()) && text.includes('MEMORY_' + ids[name]));
    assert(!Object.values(ids).some(id => id !== ids[name] && text.includes('MEMORY_' + id)), 'Worker memory never crosses Bot boundaries');
    assert(!text.includes('PRIVATE_HISTORY_'), 'Only the saved bounded summary enters a task book');
    const botId = ids[name], click = () => [call(label + '_click_' + step, 'screen_click', { botId, x: name === 'alpha' ? 150 : 460, y: name === 'alpha' ? 130 : 250 })];
    if (label === 'SCOPE') {
      if (step === 1) return hold('SCOPE_PROMOTE', res, body, entry);
      assert.equal(step, 2); assert(toolResults(body, 'screen_capture').some(r => !r.ok));
      return reply(res, body.model, null, [call('scope_admin', 'files_write', { botId, name: 'forbidden.txt', content: 'forbidden' }),
        call('scope_nested', 'tasks_dispatch', { botId: ids.beta, title: 'forbidden', instruction: 'forbidden', mode: 'browser' })]);
    }
    if (label === 'UNRELATED' && step === 1) return hold('UNRELATED_PENDING', res, body, entry);
    if (step === 1) return reply(res, body.model, null, [call(label + '_open', 'screen_open', { botId, url: pageUrl(label, botId) })]);
    if (label === 'REFUSE') { assert(toolResults(body, 'screen_open').some(r => !r.ok)); return reply(res, body.model, '模型声称已经完成所有点击，但没有工具证据。'); }
    assert(frames.length && frames.at(-1).startsWith('data:image/') && frames.at(-1).length > 1000, 'Worker decision requires its actual Chromium image');
    const opened = toolResults(body, 'screen_open').find(r => r.ok)?.data;
    if (opened) { assert.equal(opened.screenBotId || opened.botId, botId); entry.screenId = opened.screenId; }
    if (label === 'HAPPY_ALPHA') {
      if (step === 2) return hold('HAPPY_ALPHA_OLD_DECISION', res, body, entry);
      assert.equal(step, 3); assert.notEqual(entry.imageHashes.at(-1), held.get('HAPPY_ALPHA_OLD_DECISION').entry.imageHashes.at(-1));
      assert(text.includes('控制权已变化')); return reply(res, body.model, null, click());
    }
    if (label === 'HAPPY_BETA' && step === 2) return hold('HAPPY_BETA_DECISION', res, body, entry);
    if (label === 'CHILDSTOP_BETA' && step === 2) return hold('CHILDSTOP_BETA_DECISION', res, body, entry);
    if (label === 'PARENT_ACTIVE' && step === 2) return hold('PARENT_ACTIVE_DECISION', res, body, entry);
    if (label === 'RESTART_ACTIVE' && step === 2) return hold('RESTART_ACTIVE_DECISION', res, body, entry);
    if (label === 'READONLY' || label === 'UNRELATED') { assert.equal(step, 2); return reply(res, body.model, label + '_ACTUAL_SCREEN_OBSERVED'); }
    if (label === 'BUDGET') {
      if (step === 2 || step === 3) return reply(res, body.model, null, click());
      if (step === 4) return reply(res, body.model, null, [call('budget_forged', 'screen_click', { botId, x: 150, y: 130, budget: 99 })]);
      assert.equal(step, 5); return reply(res, body.model, '模型再次宣称完成，但不能增加已用额度。');
    }
    throw Error('Unexpected worker decision after host-confirmed completion: ' + label + '/' + step);
  } catch (error) { entry.error = error.message; if (!res.headersSent) json(res, { error: { message: 'Owned worker CU fixture: ' + error.message } }, 503); else res.end(); }
});

async function inspectBuild() {
  const expected = fingerprint();
  const actual = await app.evaluate(({ app }) => {
    const load = process.getBuiltinModule('module').createRequire(app.getAppPath() + '/package.json');
    const fs = load('fs'), path = load('path'), crypto = load('crypto'), files = {}, hash = value => crypto.createHash('sha256').update(value).digest('hex');
    const visit = name => { const file = path.join(app.getAppPath(), name); if (fs.statSync(file).isDirectory()) fs.readdirSync(file).sort().forEach(child => visit(name + '/' + child)); else files[name] = hash(fs.readFileSync(file)); };
    ['main.js', 'preload.js', 'LICENSE', 'THIRD_PARTY_LICENSES.txt', 'src', 'renderer', 'node', 'cloud-resources'].forEach(visit);
    const file = path.join(app.getAppPath(), 'build-info.json'), build = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)) : null, pkg = load(app.getAppPath() + '/package.json');
    return { version: app.getVersion(), packaged: app.isPackaged, executablePath: process.execPath, appPath: app.getAppPath(), userData: app.getPath('userData'),
      runtimeSha256: hash(JSON.stringify(files)), packageIdentity: { name: pkg.name, version: pkg.version, main: pkg.main, dependencies: pkg.dependencies },
      sourceSha256: build?.sourceSha256 || null, buildInfoVersion: build?.version || null };
  });
  assert.equal(actual.version, pkg.version); assert.equal(actual.userData, dir);
  assert.deepEqual(actual.packageIdentity, { name: pkg.name, version: pkg.version, main: pkg.main, dependencies: pkg.dependencies });
  assert.equal(actual.runtimeSha256, sha(JSON.stringify(Object.fromEntries(Object.entries(expected.files).filter(([name]) => !['package.json', 'package-lock.json'].includes(name))))));
  if (executable) {
    assert(actual.packaged); assert.equal(fs.realpathSync(actual.executablePath), fs.realpathSync(executable)); assert(actual.appPath.endsWith('app.asar'));
    assert.equal(actual.sourceSha256, expected.sourceSha256); assert.equal(actual.buildInfoVersion, pkg.version);
    actual.asarSha256 = sha(fs.readFileSync(actual.appPath)); if (process.env.OPENBOT_E2E_ASAR_SHA256) assert.equal(actual.asarSha256, process.env.OPENBOT_E2E_ASAR_SHA256);
  } else { assert(!actual.packaged); actual.sourceSha256 = expected.sourceSha256; }
  return actual;
}
async function installObservers() {
  await page.evaluate(() => {
    window.__workerCU = { events: [], approvals: [], done: [], errors: [] };
    window.grokbot.onToolEvent(e => window.__workerCU.events.push(e));
    window.grokbot.onToolApproval(e => window.__workerCU.approvals.push(e));
    window.grokbot.onDone(e => window.__workerCU.done.push(e)); window.grokbot.onError(e => window.__workerCU.errors.push(e));
  });
}
async function launch() {
  const env = { ...process.env, OPENBOT_USERDATA: dir, OPENBOT_AGENT_ENGINE: 'pi' };
  for (const key of Object.keys(env)) if (/^(ELECTRON_RUN_AS_NODE|NODE_OPTIONS|GROKBOT_USERDATA|OPENBOT_LIVE_PROVIDERS_FILE)$|(?:API_KEY|API_BASE|BASE_URL)$/.test(key)) delete env[key];
  app = await _electron.launch({ executablePath: executable || require('electron'), args: executable ? [] : [root], cwd: root, env, timeout: 25000 });
  const launch = ++launchCount;
  for (const [stream, pipe] of [['stdout', app.process().stdout], ['stderr', app.process().stderr]]) if (pipe) pipe.on('data', chunk => logs.push({ launch, stream, text: String(chunk) }));
  page = await app.firstWindow(); page.on('pageerror', error => runtimeErrors.push({ launch, message: error.message })); await page.locator('.bot-item').first().waitFor();
  const build = await inspectBuild(); if (actualBuild) assert.deepEqual(build, actualBuild); else actualBuild = build;
  await installObservers(); launches.push({ launch, pid: app.process().pid, sourceSha256: build.sourceSha256, asarSha256: build.asarSha256 || null }); await sleep(350);
}
async function state() { return page.evaluate(() => window.grokbot.loadState()); }
async function tasks() { return (await page.evaluate(() => window.grokbot.listTasks())).tasks; }
async function task(id) { return (await tasks()).find(t => t.id === id); }
async function audit() { return page.evaluate(() => window.grokbot.auditList({ limit: 200 })); }
async function active() { return page.locator('.bot-item.active').getAttribute('data-id'); }
async function snapshot(label) {
  const value = { label, state: await state(), tasks: await tasks(), audit: await audit(), requests: JSON.parse(JSON.stringify(requests)), pageRequests: [...pageRequests], effects: [...effects] };
  snapshots.push(label); fs.writeFileSync(path.join(output, 'worker-cu-' + label + '.json'), JSON.stringify(value, null, 2)); return value;
}
async function closeDrawer() { if (await page.locator('#org-close').isVisible()) await page.locator('#org-close').click(); }
async function openDrawer(tab) { if (!await page.locator('#org-close').isVisible()) await page.locator('#btn-organize').click(); if (tab) await page.locator('[data-org-tab="' + tab + '"]').click(); }
async function mode(enabled) {
  await closeDrawer(); const current = await state(); if (current.orgMinimal !== enabled) await more(page, '#btn-jarvis-toggle');
  await until(async () => (await state()).orgMinimal === enabled, 'actual Jarvis mode saved');
  if (enabled) { assert.equal(await page.locator('.bot-item').count(), 1); assert.equal(await active(), (await state()).primaryBotId); }
}
async function configForBot(id) {
  await closeDrawer(); let item = page.locator('.bot-item[data-id="' + id + '"]');
  if (!await item.count()) { await openDrawer('bots'); await page.locator('[data-org-bot-open="' + id + '"]').click(); await until(async () => !(await state()).orgMinimal, 'explicit worker configuration opens its real conversation'); }
  else await item.locator('.bot-select').click({position:{x:16,y:16}});
  assert.equal(await active(), id);
  await revealInspector(page, '#cfg-tools-enabled');
}
async function setTools(id, enabled) {
  await configForBot(id); await page.locator('#cfg-tools-enabled').setChecked(enabled);
  await until(async () => (await state()).bots.find(b => b.id === id).toolsEnabled === enabled, 'explicit saved tools setting: ' + id);
}
async function setProgress(enabled) {
  await closeDrawer(); await appAction(page, '#btn-settings'); await page.locator('#set-show-progress').setChecked(enabled); await page.locator('#set-close').click();
  await until(async () => (await state()).showProgress === enabled, 'display preference saved');
}
async function sendRoot(label) {
  await mode(true); assert.equal(await active(), ids.brain); await page.locator('#btn-send:not(.stop)').waitFor();
  // Child task books carry bounded action instructions. The parent request is
  // coordination only, so it cannot ambiguously impose a shared click quota.
  await page.locator('#chat-input').fill('WORKER_CU_MAIN_' + label + ' 请按已有Bot职责委派本轮浏览器工作，等待真实交付并汇总其实际完成或失败。');
  await page.locator('#btn-send').click();
}
async function dispatch(botId, label, options = {}) {
  const r = await page.evaluate(req => window.grokbot.dispatchTask(req), { botId, mode: 'browser', title: label, instruction: instruction(label, botId, options) });
  assert(r.ok, JSON.stringify(r)); assert.equal(r.task.mode, 'browser'); return r.task;
}
function point(botId) { return { botId, x: botId === ids.alpha ? 150 : 460, y: botId === ids.alpha ? 130 : 250 }; }
async function nativePage(label, botId) { return until(() => app.windows().find(window => window.url() === pageUrl(label, botId)), 'native page ' + label); }
async function count(label, botId) { return Number(await (await nativePage(label, botId)).locator('#target').getAttribute('data-count')); }
async function waitTask(id, status) { return until(async () => { const t = await task(id); return t && (Array.isArray(status) ? status.includes(t.status) : t.status === status) ? t : false; }, 'task ' + id + ' -> ' + status); }
async function waitPrimary(label) {
  return until(async () => {
    const st = await state(), message = st.bots.find(b => b.id === ids.brain).messages.find(m => m.role === 'bot' && m.text.includes('WORKER_CU_MAIN_' + label + '_SUMMARY'));
    if (!message) return false;
    const done = await page.evaluate(runId => window.__workerCU.done.some(e => e.streamId === runId), message.runId);
    return done ? message : false;
  }, 'exact primary result saved: ' + label);
}
async function approvalRequest(id) { return page.evaluate(id => window.__workerCU.approvals.find(a => a.id === id), id); }
async function decideApproval(request, decision = 'allow') {
  assert(request && request.id); const attribute = 'data-approval-' + decision, button = page.locator('[' + attribute + '="' + request.id + '"]');
  await button.waitFor(); assert.equal(await button.getAttribute('data-approval-bot'), request.botId);
  if (request.name === 'tasks_dispatch') {
    assert.equal(request.botId, ids.brain); assert.equal(request.args.mode, 'browser'); assert(Object.values(ids).includes(request.args.botId));
  } else {
    assert(screenTools.includes(request.name)); const t = await task(request.taskId);
    assert(t && t.botId === request.botId && t.runId === request.runId && t.mode === 'browser', 'Child approval belongs to its actual TaskBoard run');
    assert(request.actionTaskId && request.actionTaskId !== request.taskId, 'Action authority has its own durable identity');
    if (decision === 'stop') assert.equal(await button.getAttribute('data-approval-task'), t.id);
    assert.equal(request.args.botId, t.botId);
    const tagged = t.title; if (request.name === 'screen_open') assert.equal(request.args.url, pageUrl(tagged, t.botId));
  }
  approved.push({ id: request.id, name: request.name, botId: request.botId, taskId: request.taskId, actionTaskId: request.actionTaskId,
    runId: request.runId, targetBotId: request.args?.botId, decision }); await button.click();
}
async function driveUntil(predicate, decide = () => 'allow', label = 'owned approvals reach target') {
  const started = Date.now();
  for (;;) {
    if (await predicate()) return;
    const button = page.locator('[data-approval-allow]').first();
    if (await button.count()) {
      const request = await approvalRequest(await button.getAttribute('data-approval-allow')); assert(request, 'Actual approval event recorded before UI decision');
      const decision = await decide(request); assert(['allow', 'deny', 'stop'].includes(decision)); await decideApproval(request, decision);
    } else await sleep(60);
    if (Date.now() - started > 25000) throw Error('Timeout: ' + label);
  }
}
async function inspectBrowserTask(t, expected = 'confirmed') {
  const all = await audit(), run = all.runs.find(r => r.taskId === t.id), action = all.actionTasks.find(a => a.id === run?.actionTaskId);
  assert(t.mode === 'browser' && t.executorKind === 'api'); assert(run && action); assert.notEqual(action.id, t.id);
  assert.equal(run.botId, t.botId); assert.equal(run.sourceTaskId, t.id); assert.equal(run.completionStatus, expected); assert.equal(t.completionStatus, expected);
  assert.equal(t.actionTaskId, action.id); assert.equal(run.screenDriverId, 'chromium-browser'); assert.equal(action.hostId, run.hostId);
  if (t.parentRunId) {
    assert.equal(run.parentRunId, t.parentRunId); assert.equal(run.parentTaskId, t.parentTaskId); assert.equal(run.dispatchApprovalId, t.dispatchApprovalId);
    const dispatch = all.events.find(e => e.type === 'approval' && e.approvalId === t.dispatchApprovalId && e.name === 'tasks_dispatch' && e.decision === 'allowed');
    assert(dispatch && dispatch.botId === ids.brain && dispatch.runId === t.parentRunId && dispatch.decision === 'allowed');
  }
  if (expected === 'confirmed') {
    assert.equal(action.completion.status, 'confirmed'); const limit = action.remaining.find(r => r.screenBotId === t.botId && r.type === 'click');
    assert(limit && limit.limit === 1 && limit.spent === 1 && limit.remaining === 0);
    const applied = action.reservations.filter(r => r.type === 'click' && r.state === 'applied'); assert.equal(applied.length, 1);
    const reservation = applied[0], allowed = all.events.find(e => e.type === 'approval' && e.approvalId === reservation.approvalId && e.decision === 'allowed'), result = all.events.find(e => e.type === 'result' && e.reservationId === reservation.id);
    assert(allowed && result); assert.equal(reservation.screenBotId, t.botId);
    for (const item of [allowed, result]) {
      assert.equal(item.botId, t.botId); assert.equal(item.taskId, t.id); assert.equal(item.actionTaskId, action.id); assert.equal(item.runId, run.id);
      assert.equal(item.screenId, reservation.screenId); assert.equal(item.screenBotId, t.botId); assert.equal(item.hostId, run.hostId);
    }
  }
  return { run, action };
}
async function taskByTitle(title) { return (await tasks()).find(t => t.title === title); }
async function controlThroughDrawer(botId, action) {
  await openDrawer('screens');
  // The organization drawer owns this control; selecting a screen must never
  // silently select the hidden worker's chat. Final selector is shared with UI.
  await page.locator('#org-body [data-screen-select="' + botId + '"]').click();
  const button = page.locator('[data-org-screen-control="' + botId + '"]'); await button.waitFor();
  assert((await button.innerText()).includes(action === 'takeover' ? '接管' : '交还')); await button.click();
  await until(async () => (await page.evaluate(id => window.grokbot.screenStatus(id), botId)).owner === (action === 'takeover' ? 'human' : 'agent'), 'screen ownership changes through actual drawer control');
  assert.equal(await active(), ids.brain); assert((await state()).orgMinimal); await closeDrawer();
}

(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); origin = 'http://127.0.0.1:' + server.address().port; seed(); await launch();
  const initial = await state(); assert.equal(requests.length, 0); assert.equal(initial.bots.length, 4);
  for (const id of Object.values(ids)) await setTools(id, true);
  await mode(true); assert.equal(await active(), ids.brain); assert.equal(await page.locator('.bot-item').count(), 1);
  assert((await state()).bots.every(b => b.toolsEnabled)); assert.equal(requests.length, 0, 'Settings and cached health reads do not call models');
  const config = await page.evaluate(() => window.grokbot.getConfig()); assert(Object.values(keys).every(key => !JSON.stringify(config).includes(key)));
  record('实际App/source/ASAR与隔离数据一致，worker权限由真实设置显式开启，主脑默认只展示对话');

  await sendRoot('HAPPY');
  await driveUntil(() => held.has('HAPPY_ALPHA_OLD_DECISION') && held.has('HAPPY_BETA_DECISION'));
  const happy = (await tasks()).filter(t => ['HAPPY_ALPHA', 'HAPPY_BETA'].includes(t.title)); assert.equal(happy.length, 2);
  assert(happy.every(t => t.status === 'running' && t.mode === 'browser' && t.parentRunId && t.parentTaskId && t.dispatchApprovalId));
  assert.equal(new Set(happy.map(t => t.parentRunId)).size, 1);
  for (const [id, harness, model] of [[ids.alpha, 'pi', models.alpha], [ids.beta, 'legacy', models.beta]]) {
    const t = happy.find(t => t.botId === id); assert(t); assert.equal(t.harness, harness); assert.equal(t.model, model); assert.equal(t.delegatorBotId, ids.brain);
    const event = approved.find(a => a.id === t.dispatchApprovalId); assert(event && event.botId === ids.brain && event.targetBotId === id && event.runId === t.parentRunId);
  }
  const aPage = await nativePage('HAPPY_ALPHA', ids.alpha), bPage = await nativePage('HAPPY_BETA', ids.beta);
  const aStatus = await page.evaluate(id => window.grokbot.screenStatus(id), ids.alpha), bStatus = await page.evaluate(id => window.grokbot.screenStatus(id), ids.beta);
  assert(aStatus.screenId && bStatus.screenId && aStatus.screenId !== bStatus.screenId); assert.equal(aStatus.screenDriverId, 'chromium-browser');
  const aRequest = held.get('HAPPY_ALPHA_OLD_DECISION').entry, bRequest = held.get('HAPPY_BETA_DECISION').entry;
  assert(aRequest.imageHashes.length && bRequest.imageHashes.length); assert.notEqual(aRequest.imageHashes.at(-1), bRequest.imageHashes.at(-1));
  await openDrawer('screens'); await page.locator('#org-body [data-screen-select="' + ids.alpha + '"]').click();
  await page.screenshot({ path: path.join(output, 'worker-cu-dual-running.png') }); await closeDrawer();
  record('主脑真实列Bot并逐项授权派发两个browser任务，worker按各自API模型与Pi/legacy运行并收到各自真实屏幕图像', { taskIds: happy.map(t => t.id), screenIds: [aStatus.screenId, bStatus.screenId] });

  await aPage.evaluate(() => localStorage.setItem('owned-worker-screen-isolation', 'alpha-only'));
  assert.equal(await bPage.evaluate(() => localStorage.getItem('owned-worker-screen-isolation')), null);
  await controlThroughDrawer(ids.alpha, 'takeover');
  release('HAPPY_ALPHA_OLD_DECISION', [call('happy_alpha_stale', 'screen_click', point(ids.alpha))]);
  release('HAPPY_BETA_DECISION', [call('happy_beta_click', 'screen_click', point(ids.beta))]);
  const betaTask = happy.find(t => t.botId === ids.beta), alphaTask = happy.find(t => t.botId === ids.alpha);
  await driveUntil(async () => (await task(betaTask.id)).status === 'done' && await page.evaluate(taskId => window.__workerCU.events.some(e => e.taskId === taskId && e.type === 'paused'), alphaTask.id));
  assert.equal(await count('HAPPY_ALPHA', ids.alpha), 0); assert.equal(await count('HAPPY_BETA', ids.beta), 1); assert.equal((await task(alphaTask.id)).status, 'running');
  assert(!(await state()).bots.find(b => b.id === ids.brain).messages.some(m => m.text.includes('WORKER_CU_MAIN_HAPPY_SUMMARY')));
  assert.equal(requests.filter(r => r.label === 'HAPPY_ALPHA').length, 2);
  record('独立浏览器存储不串台，接管废弃worker旧点击，另一worker继续完成，主脑等待尚未交付的结果');

  assert((await page.evaluate(id => window.grokbot.screenShow(id, true), ids.alpha)).ok);
  await aPage.locator('#note').fill('人工接管后的新画面 ' + nonce);
  await controlThroughDrawer(ids.alpha, 'release');
  await driveUntil(async () => (await task(alphaTask.id)).status === 'done'); await waitPrimary('HAPPY');
  assert.equal(await count('HAPPY_ALPHA', ids.alpha), 1); assert.equal(await count('HAPPY_BETA', ids.beta), 1);
  assert.equal(await aPage.locator('#note').inputValue(), '人工接管后的新画面 ' + nonce);
  const newStatus = await page.evaluate(id => window.grokbot.screenStatus(id), ids.alpha); assert(newStatus.generation > aStatus.generation);
  const success = await snapshot('verified-dual-screen');
  for (const t0 of happy) {
    const t = await task(t0.id); assert.equal(t.status, 'done'); await inspectBrowserTask(t);
    const bot = success.state.bots.find(b => b.id === t.botId);
    assert.equal(bot.messages.filter(m => m.taskId === t.id && m.taskResultSaved).length, 1); assert.equal(bot.memory.journal.filter(j => j.taskId === t.id).length, 1);
    assert(bot.files.some(f => f.taskId === t.id));
  }
  const combined = success.state.bots.find(b => b.id === ids.brain).messages.find(m => m.text.includes('WORKER_CU_MAIN_HAPPY_SUMMARY'));
  assert(combined.text.includes(ids.alpha + ':done:confirmed') && combined.text.includes(ids.beta + ':done:confirmed'));
  await page.screenshot({ path: path.join(output, 'worker-cu-verified-summary.png') });
  // Capture the existing successful state for visual review; these controls
  // only change presentation and do not issue another model or input action.
  await closeDrawer();
  if (await page.locator('#cfg-tools-enabled').isVisible()) { await page.locator('#btn-more').click(); await page.locator('#toggle-config').click(); }
  await page.locator('#toast.show').waitFor({ state: 'hidden', timeout: 5000 });
  await page.screenshot({ path: path.join(output, 'final-jarvis-chat.png') });
  await openDrawer('screens'); await page.locator('#org-body [data-screen-select="' + ids.alpha + '"]').click();
  await page.locator('#org-screen-img').waitFor();
  await page.locator('#toast.show').waitFor({ state: 'hidden', timeout: 5000 });
  await page.screenshot({ path: path.join(output, 'final-worker-screens.png') }); await closeDrawer();
  await until(() => effects.filter(e => e.label === 'HAPPY_ALPHA').length === 1 && effects.filter(e => e.label === 'HAPPY_BETA').length === 1, 'native click effects reported once');
  record('交还后新控制代次重新观察，各worker恰好点击一次并经宿主核查；预算、审批、来源、交付和主脑真实汇总持久可追溯');

  const scope = await dispatch(ids.alpha, 'SCOPE'); await until(() => held.has('SCOPE_PROMOTE'), 'independent worker reaches scope probe');
  const beforeScope = { requests: pageRequests.length, effects: effects.length, approvals: approved.length, tasks: (await tasks()).length };
  assert((await page.evaluate(id => window.grokbot.primarySet(id), ids.alpha)).ok);
  await until(async () => (await state()).primaryBotId === ids.alpha && await active() === ids.alpha, 'worker promoted while independent task is running');
  release('SCOPE_PROMOTE', [call('scope_cross', 'screen_capture', { botId: ids.beta })]);
  await waitTask(scope.id, 'failed');
  const scopeAudit = await audit(), scopeEvents = scopeAudit.events.filter(e => e.taskId === scope.id);
  assert(scopeEvents.some(e => e.name === 'screen_capture' && e.ok === false));
  assert(scopeEvents.some(e => e.name === 'files_write' && e.ok === false)); assert(scopeEvents.some(e => e.name === 'tasks_dispatch' && e.ok === false));
  assert.equal(pageRequests.length, beforeScope.requests); assert.equal(effects.length, beforeScope.effects); assert.equal(approved.length, beforeScope.approvals); assert.equal((await tasks()).length, beforeScope.tasks);
  assert(!fs.existsSync(path.join(dir, 'spaces', ids.alpha, 'files', 'forbidden.txt')));
  assert((await page.evaluate(id => window.grokbot.primarySet(id), ids.brain)).ok); await until(async () => await active() === ids.brain, 'real primary restored');
  const budget = await dispatch(ids.alpha, 'BUDGET', { expected: 'NEVER_PRESENT' });
  await driveUntil(async () => (await task(budget.id)).status === 'failed');
  const budgetTask = await task(budget.id), budgetAudit = await audit(), budgetRun = budgetAudit.runs.find(r => r.taskId === budget.id), budgetLedger = budgetAudit.actionTasks.find(t => t.id === budgetRun.actionTaskId);
  assert.equal(budgetTask.errorCode, 'BROWSER_TASK_INCOMPLETE'); assert.equal(budgetTask.completionStatus, 'unmet'); assert.equal(await count('BUDGET', ids.alpha), 1);
  assert(budgetAudit.events.some(e => e.taskId === budget.id && e.code === 'ACTION_BUDGET_EXCEEDED')); assert(budgetAudit.events.some(e => e.taskId === budget.id && e.code === 'BAD_ARGS'));
  assert.equal(approved.filter(a => a.taskId === budget.id && a.name === 'screen_click').length, 1); assert.equal(budgetLedger.remaining.find(r => r.type === 'click').remaining, 0);
  record('worker升为主角色后仍只可操作原绑定屏幕，跨Bot读取、文件管理与递归派单均被拒；新调用ID和伪造额度不会增加原生点击');

  await sendRoot('REFUSE');
  await driveUntil(async () => { const t = await taskByTitle('REFUSE'); return t && t.status === 'failed'; }, request => request.name === 'screen_open' ? 'deny' : 'allow');
  const refused = await taskByTitle('REFUSE'); await waitPrimary('REFUSE');
  assert.equal(refused.errorCode, 'BROWSER_TASK_INCOMPLETE'); assert(['unmet', 'unknown'].includes(refused.completionStatus));
  assert(!pageRequests.some(r => r.label === 'REFUSE')); assert(!effects.some(r => r.label === 'REFUSE'));
  const denied = (await audit()).events.find(e => e.taskId === refused.id && e.type === 'approval' && e.decision === 'denied'); assert(denied && denied.botId === ids.alpha);
  record('主脑中的隐藏worker审批保留实际任务归属，拒绝后没有新页面或动作；模型自称完成仍failed且主脑如实读回失败');

  await setProgress(false); await sendRoot('CHILDSTOP');
  await driveUntil(async () => { const t = await taskByTitle('CHILDSTOP_ALPHA'); return t?.status === 'canceled' && held.has('CHILDSTOP_BETA_DECISION'); }, request => request.name === 'screen_open' && request.botId === ids.alpha ? 'stop' : 'allow');
  const stoppedChild = await taskByTitle('CHILDSTOP_ALPHA'), continuingChild = await taskByTitle('CHILDSTOP_BETA');
  assert.equal((await task(continuingChild.id)).status, 'running'); assert(!pageRequests.some(r => r.label === 'CHILDSTOP_ALPHA'));
  const stopDecision = approved.find(a => a.taskId === stoppedChild.id && a.decision === 'stop'); assert(stopDecision && stopDecision.botId === ids.alpha);
  await openDrawer('tasks'); await page.locator('[data-task-view="list"]').click();
  await page.locator('[data-task-cancel-drawer="' + continuingChild.id + '"]').waitFor(); assert.equal(await active(), ids.brain); await closeDrawer();
  release('CHILDSTOP_BETA_DECISION', [call('childstop_beta_click', 'screen_click', point(ids.beta))]);
  await driveUntil(async () => (await task(continuingChild.id)).status === 'done'); await waitPrimary('CHILDSTOP');
  assert.equal((await task(stoppedChild.id)).status, 'canceled'); assert.equal(await count('CHILDSTOP_BETA', ids.beta), 1);
  record('隐藏进度时子任务审批的停止按钮只取消实际TaskBoard任务，另一worker继续完成；组织任务停止入口仍可达且不切换主聊天');

  const unrelated = await dispatch(ids.idle, 'UNRELATED', { readOnly: true }); await until(() => held.has('UNRELATED_PENDING'), 'independent browser task reserves one existing queue slot');
  await sendRoot('PARENTSTOP');
  await driveUntil(async () => { const queued = await taskByTitle('PARENT_QUEUED'); return held.has('PARENT_ACTIVE_DECISION') && queued?.status === 'queued'; });
  const ownRunning = await taskByTitle('PARENT_ACTIVE'), ownQueued = await taskByTitle('PARENT_QUEUED');
  assert(ownRunning.parentRunId && ownRunning.parentRunId === ownQueued.parentRunId); assert(!unrelated.parentRunId);
  await page.locator('#btn-send.stop').click();
  await until(async () => (await task(ownRunning.id)).status === 'canceled' && (await task(ownQueued.id)).status === 'canceled' && held.get('PARENT_ACTIVE_DECISION').entry.closed, 'primary stop cancels owned running and queued tasks');
  assert.equal((await task(unrelated.id)).status, 'running'); assert(!held.get('UNRELATED_PENDING').entry.closed);
  release('PARENT_ACTIVE_DECISION', [call('parent_canceled_late', 'screen_click', point(ids.alpha))]); await sleep(200);
  assert.equal(await count('PARENT_ACTIVE', ids.alpha), 0); assert(!requests.some(r => r.label === 'PARENT_QUEUED'));
  release('UNRELATED_PENDING', [call('unrelated_open', 'screen_open', { botId: ids.idle, url: pageUrl('UNRELATED', ids.idle) })]);
  await driveUntil(async () => (await task(unrelated.id)).status === 'done');
  assert.equal((await task(unrelated.id)).completionStatus, 'not-required'); assert(!effects.some(e => e.label === 'UNRELATED'));
  record('主脑停止仅取消本轮running与queued浏览器子任务，迟到点击不生效；无父轮次的独立任务保持运行并真实完成');

  const readOnly = await dispatch(ids.beta, 'READONLY', { readOnly: true });
  await driveUntil(async () => (await task(readOnly.id)).status === 'done');
  const observed = await task(readOnly.id); await inspectBrowserTask(observed, 'not-required');
  assert.equal(await count('READONLY', ids.beta), 0); assert(requests.some(r => r.label === 'READONLY' && r.imageHashes.length));
  assert(!effects.some(e => e.label === 'READONLY')); assert.equal(approved.filter(a => a.taskId === readOnly.id && a.name === 'screen_click').length, 0);
  record('显式browser只读任务经过真实截图且没有输入时以not-required完成，能力范围仍限自身屏幕');

  const restartRunning = await dispatch(ids.alpha, 'RESTART_ACTIVE');
  await driveUntil(() => held.has('RESTART_ACTIVE_DECISION'));
  const restartQueued = await dispatch(ids.alpha, 'RESTART_QUEUED'); assert.equal((await task(restartQueued.id)).status, 'queued');
  const before = await snapshot('before-restart'), beforeCounts = { model: requests.length, pages: pageRequests.length, effects: effects.length };
  await app.close(); app = null; page = null; await launch(); await sleep(400);
  const after = await snapshot('cold-restart'); assert.deepEqual({ model: requests.length, pages: pageRequests.length, effects: effects.length }, beforeCounts);
  assert.equal(after.tasks.find(t => t.id === restartRunning.id).status, 'interrupted'); assert.equal(after.tasks.find(t => t.id === restartQueued.id).status, 'interrupted');
  assert.deepEqual(after.state.bots.map(b => b.id), before.state.bots.map(b => b.id)); assert(after.state.orgMinimal); assert.equal(await active(), ids.brain);
  assert.equal((await page.evaluate(() => window.grokbot.screenList())).length, 0, 'Cold start never reopens old browser pages');
  for (const t of success.tasks) {
    const saved = after.tasks.find(v => v.id === t.id); assert(saved && saved.status === 'done' && saved.parentRunId === t.parentRunId && saved.completionStatus === 'confirmed');
    const run = after.audit.runs.find(r => r.taskId === t.id), action = after.audit.actionTasks.find(a => a.id === run.actionTaskId);
    assert.equal(action.remaining.find(r => r.type === 'click').remaining, 0);
    assert.equal(after.state.bots.find(b => b.id === t.botId).messages.filter(m => m.taskId === t.id && m.taskResultSaved).length, 1);
  }
  for (const name of ['tasks.json', 'tool-history.json', 'action-tasks.json']) {
    const bytes = fs.readFileSync(path.join(dir, name), 'utf8'); assert(Object.values(keys).every(key => !bytes.includes(key)));
    assert(!/data:image\//.test(bytes)); assert(Object.keys(ids).every(key => !bytes.includes(origin + '/api/' + key + '/v1')));
  }
  assert.equal(runtimeErrors.length, 0); assert.equal(requests.filter(r => r.error).length, 0);
  record('冷启动保留真实任务来源、结果与已用动作额度，运行及排队如实中断，不重放模型、页面、点击或屏幕；记录无密钥/原始图像');
})().catch(error => { failure = { message: error.message, stack: error.stack }; console.error(error.stack || error); process.exitCode = 1; }).finally(async () => {
  if (page && !page.isClosed()) { try { await snapshot('final-live'); fs.writeFileSync(path.join(output, 'worker-cu-dom.txt'), await page.locator('body').innerText()); } catch (_) {} }
  if (app) await app.close().catch(error => { if (!failure) { failure = { message: 'App cleanup: ' + error.message }; process.exitCode = 1; } });
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  if (!failure && results.length === 10 && process.env.OPENBOT_E2E_FIXTURE_OUT) {
    try {
      retainedFixture = path.resolve(process.env.OPENBOT_E2E_FIXTURE_OUT); fs.mkdirSync(path.dirname(retainedFixture), { recursive: true }); fs.mkdirSync(retainedFixture);
      for (const name of ['bots.json', 'tasks.json', 'tool-history.json', 'action-tasks.json', 'execution-host.json', 'config.json', 'spaces']) {
        const source = path.join(dir, name); if (fs.existsSync(source)) fs.cpSync(source, path.join(retainedFixture, name), { recursive: true });
      }
    } catch (error) { failure = { message: 'Owned fixture retention: ' + error.message }; process.exitCode = 1; }
  }
  const receipt = { ok: !failure && results.length === 10, version: pkg.version, generatedAt: new Date().toISOString(), actualBuild,
    selectedExecutable: executable || null, userDataIsolated: true, realProviders: false, productionSourceModified: false,
    environment: 'Actual Electron UI and IPC + saved API Bots + TaskBoard + Pi/legacy + native Chromium + owned HTTP',
    results, passed: results.length, failed: failure ? 1 : 0, requests, pageRequests, effects, approved, runtimeErrors, launches, snapshots,
    retainedFixture, fixtureEndpointsClosed: true, ...(failure ? { failure } : {}) };
  fs.writeFileSync(path.join(output, 'worker-computer-use-receipt.json'), JSON.stringify(receipt, null, 2));
  for (const stream of ['stdout', 'stderr']) fs.writeFileSync(path.join(output, 'worker-cu-' + stream + '.log'), logs.filter(l => l.stream === stream).map(l => l.text).join(''));
  console.log(results.length + '/10 passed' + (failure ? '; failed' : '')); fs.rmSync(owned, { recursive: true, force: true });
});
