#!/usr/bin/env node
'use strict';
const {appAction}=require('./ui-helpers');
// Actual Electron UI/IPC, task queue, adapters and Chromium. Every model,
// credential, page and side effect here belongs to this bounded local fixture.
const assert = require('assert/strict');
const fs = require('fs'), path = require('path'), os = require('os'), http = require('http'), crypto = require('crypto');
const { _electron } = require('playwright-core');
const { Config } = require('../src/config');
const { fingerprint } = require('../scripts/build-manifest');
const root = path.resolve(__dirname, '..'), pkg = require('../package.json');
const selected = process.env.OPENBOT_E2E_APP && path.resolve(process.env.OPENBOT_E2E_APP);
const executable = selected && (selected.endsWith('.app') ? path.join(selected, 'Contents/MacOS/OpenBot') : selected);
const output = path.resolve(process.env.OPENBOT_E2E_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-orchestration-evidence-')));
const owned = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-orchestration-owned-')), dir = path.join(owned, 'userdata');
const ids = { brain: 'orch_brain', alpha: 'orch_alpha', beta: 'orch_beta', other: 'orch_other' };
const keys = Object.fromEntries(Object.keys(ids).map(n => [n, 'OWNED_ORCHESTRATION_' + n.toUpperCase()]));
const results = [], requests = [], runtimeErrors = [], logs = [], pageRequests = [], snapshots = [], captures = [];
const held = new Map(), steps = new Map();
let app, page, origin, actualBuild, failure = null;
fs.mkdirSync(output, { recursive: true }); fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, label, ms = 20000) { const end = Date.now() + ms; while (Date.now() < end) { const value = await fn(); if (value) return value; await sleep(50); } throw Error('Timeout: ' + label); }
const record = (name, detail = {}) => { results.push({ name, ok: true, ...detail }); console.log('PASS | ' + name); };
function json(res, value, status = 200) { if (!res.destroyed) { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); } }
function reply(res, body, text, calls) { json(res, { model: body.model, choices: [{ message: { role: 'assistant', content: text || null,
  ...(calls ? { tool_calls: calls } : {}) }, finish_reason: calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }); }
function call(id, name, args) { return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } }; }
function toolResults(body, name) {
  const names = new Map(body.messages.filter(m => m.role === 'assistant').flatMap(m => m.tool_calls || []).map(c => [c.id, c.function.name]));
  return body.messages.filter(m => m.role === 'tool' && names.get(m.tool_call_id) === name).map(m => JSON.parse(m.content));
}
function textOf(body) { return body.messages.filter(m => m.role === 'user').map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n'); }
function hold(label, res, body, entry) { assert(!held.has(label), label); held.set(label, { res, body, entry }); }
function release(label, text, calls) { const gate = held.get(label); assert(gate, label); gate.entry.released = true;
  if (gate.res.destroyed) { gate.entry.lateResponseDropped = true; return; } reply(gate.res, gate.body, text, calls); }
function dispatchCall(label, name, browser = false) {
  return call(label + '_dispatch_' + name, 'tasks_dispatch', { botId: ids[name], title: label + ' ' + name,
    instruction: 'ORCH_' + label + '_' + name.toUpperCase() + (browser ? ' 打开 ' + origin + '/page/' + label + '，只观察页面标题，不点击、不输入、不修改页面。返回实际看到的标题。' : ' 只返回本任务真实文字结果，不操作屏幕。'),
    ...(browser ? { mode: 'browser' } : {}) });
}
function primary(label, step, res, body, entry) {
  if (step === 1) return hold(label + '_PLAN', res, body, entry);
  if (step === 2) {
    const tasks = toolResults(body, 'tasks_dispatch').filter(r => r.ok).map(r => r.data);
    assert.equal(tasks.length, label === 'HAPPY' ? 2 : 1); assert(tasks.every(t => t.id && t.parentRunId && t.delegatorBotId === ids.brain));
    entry.childTasks = tasks.map(t => ({ id: t.id, botId: t.botId, parentRunId: t.parentRunId }));
    return reply(res, body, null, tasks.map((t, index) => call(label + '_wait_' + index, 'tasks_wait', { taskId: t.id, timeoutMs: 30000 })));
  }
  assert.equal(step, 3, 'One actual result-read phase before summary');
  const tasks = toolResults(body, 'tasks_wait').filter(r => r.ok).map(r => r.data); assert.equal(tasks.length, label === 'HAPPY' ? 2 : 1);
  if (label === 'HAPPY') { assert(tasks.every(t => t.status === 'done')); assert(tasks.some(t => t.conclusion.includes('ALPHA_ACTUAL_RESULT'))); assert(tasks.some(t => t.conclusion.includes('BETA_ACTUAL_TITLE'))); }
  else { assert(tasks.every(t => t.status === 'failed')); assert(tasks.every(t => t.completionStatus !== 'confirmed')); }
  entry.readResults = tasks.map(t => ({ id: t.id, botId: t.botId, status: t.status, completionStatus: t.completionStatus || null, conclusion: t.conclusion }));
  return hold(label + '_SUMMARY', res, body, entry);
}
const server = http.createServer(async (req, res) => {
  if (req.url.startsWith('/page/')) { pageRequests.push({ url: req.url, at: Date.now() }); res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end('<!doctype html><title>BETA_ACTUAL_TITLE</title><link rel="icon" href="data:,"><body style="font:24px system-ui;padding:40px"><h1>BETA_ACTUAL_TITLE</h1><p>Owned read-only native observation.</p></body>'); return; }
  const name = req.url.match(/^\/(brain|alpha|beta|other)\/v1\/chat\/completions$/)?.[1];
  if (!name) { res.writeHead(404); res.end(); return; }
  const entry = { name, at: Date.now() }; requests.push(entry); res.on('close', () => { entry.closed = true; });
  try {
    assert(requests.length <= 30, 'Owned model request cap'); assert.equal(req.method, 'POST'); assert.equal(req.headers.authorization, 'Bearer ' + keys[name]);
    let raw = ''; for await (const chunk of req) raw += chunk; const body = JSON.parse(raw), text = textOf(body);
    assert.equal(body.model, 'owned-orchestration-' + name); assert(!body.stream);
    const label = [...text.matchAll(/ORCH_(BLOCK_ALPHA|BLOCK_OTHER|HAPPY_ALPHA|HAPPY_BETA|ERROR_ALPHA|REFUSE_BETA|STOP_ALPHA|UNRELATED|HAPPY|ERROR|REFUSE|STOP|STALE|MAINERROR)\b/g)].at(-1)?.[1]; assert(label, 'Owned scenario label');
    const counter = name + ':' + label, step = (steps.get(counter) || 0) + 1; steps.set(counter, step); Object.assign(entry, { label, step });
    if (name === 'brain') {
      if (label === 'MAINERROR') return json(res, { error: { message: 'Owned primary deliberate failure' } }, 503);
      if (label === 'STALE') { assert.equal(step, 1); return hold('STALE', res, body, entry); }
      assert(['HAPPY', 'ERROR', 'REFUSE', 'STOP'].includes(label)); return primary(label, step, res, body, entry);
    }
    if (label === 'ERROR_ALPHA') return json(res, { error: { message: 'Owned worker deliberate failure' } }, 503);
    if (['BLOCK_ALPHA', 'BLOCK_OTHER', 'HAPPY_ALPHA', 'STOP_ALPHA', 'UNRELATED'].includes(label)) { assert.equal(step, 1); assert(!body.tools || !body.tools.length); return hold(label, res, body, entry); }
    assert.equal(name, 'beta'); assert(['HAPPY_BETA', 'REFUSE_BETA'].includes(label));
    if (step === 1) return reply(res, body, null, [call(label + '_open', 'screen_open', { botId: ids.beta, url: origin + '/page/' + label })]);
    assert.equal(step, 2);
    const opened = toolResults(body, 'screen_open'); assert.equal(opened.length, 1);
    if (label === 'HAPPY_BETA') {
      assert(opened[0].ok); const frames = body.messages.flatMap(m => Array.isArray(m.content) ? m.content.filter(c => c.type === 'image_url') : []);
      assert(frames.length && frames.at(-1).image_url.url.length > 1000, 'Next worker model receives its actual native screenshot');
      return hold('HAPPY_BETA', res, body, entry);
    }
    assert.equal(opened[0].ok, false); return reply(res, body, '页面授权被拒绝，没有访问页面，也没有完成观察。');
  } catch (error) { entry.fixtureError = error.message; json(res, { error: { message: 'Owned orchestration fixture: ' + error.message } }, 503); }
});
function seed() {
  const config = new Config(dir);
  for (const name of Object.keys(ids)) assert(config.upsertProfile({ id: 'orch_' + name, name: 'Owned ' + name, baseUrl: origin + '/' + name + '/v1', apiKey: keys[name], model: 'owned-orchestration-' + name }).ok);
  assert(config.selectProfile('orch_brain').ok);
  fs.writeFileSync(path.join(dir, 'bots.json'), JSON.stringify({ version: 6, activeId: ids.brain, primaryBotId: ids.brain, orgMinimal: true,
    showProgress: true, showToolDetails: false, configOpen: false, bots: Object.keys(ids).map(name => ({ id: ids[name], name: name === 'brain' ? '超级大脑' : name === 'alpha' ? '分析 Bot' : name === 'beta' ? '观察 Bot' : '独立 Bot',
      providerId: 'orch_' + name, model: '', harness: name === 'beta' ? 'pi' : 'legacy', temperature: 0.2, toolsEnabled: true, agent: null,
      persona: 'Owned orchestration acceptance; only do the approved task.', avatar: name === 'brain' ? 'orbit' : name === 'alpha' ? 'sprout' : 'spark', color: name === 'alpha' ? '#72b98d' : '#7aa2f7',
      messages: [], files: [], skills: [], channels: {}, memory: { profile: '', journal: [] } })), shared: { files: [], skills: [] } }), { mode: 0o600 });
}
async function inspectBuild() {
  const expected = fingerprint();
  const runtimeFiles = Object.fromEntries(Object.entries(expected.files).filter(([name]) => !['package.json', 'package-lock.json'].includes(name)));
  const groups = [...new Set(Object.keys(runtimeFiles).map(name => name.includes('/') ? name.split('/')[0] : name))];
  const actual = await app.evaluate(({ app }, names) => {
    const load = process.getBuiltinModule('module').createRequire(app.getAppPath() + '/package.json');
    const fs = load('fs'), path = load('path'), crypto = load('crypto'), files = {}, hash = value => crypto.createHash('sha256').update(value).digest('hex');
    const visit = name => { const p = path.join(app.getAppPath(), name); if (fs.statSync(p).isDirectory()) fs.readdirSync(p).sort().forEach(child => visit(name + '/' + child)); else files[name] = hash(fs.readFileSync(p)); };
    names.forEach(visit);
    const info = path.join(app.getAppPath(), 'build-info.json'), build = fs.existsSync(info) ? JSON.parse(fs.readFileSync(info)) : null, pkg = load(app.getAppPath() + '/package.json');
    return { version: app.getVersion(), packaged: app.isPackaged, executablePath: process.execPath, appPath: app.getAppPath(), userData: app.getPath('userData'),
      runtimeSha256: hash(JSON.stringify(files)), packageIdentity: { name: pkg.name, version: pkg.version, main: pkg.main, dependencies: pkg.dependencies }, sourceSha256: build?.sourceSha256 || null };
  }, groups);
  assert.equal(actual.version, pkg.version); assert.equal(actual.userData, dir);
  assert.deepEqual(actual.packageIdentity, { name: pkg.name, version: pkg.version, main: pkg.main, dependencies: pkg.dependencies });
  assert.equal(actual.runtimeSha256, sha(JSON.stringify(runtimeFiles)));
  if (executable) { assert(actual.packaged); assert.equal(fs.realpathSync(actual.executablePath), fs.realpathSync(executable)); assert.equal(actual.sourceSha256, expected.sourceSha256);
    actual.asarSha256 = sha(fs.readFileSync(actual.appPath)); if (process.env.OPENBOT_E2E_ASAR_SHA256) assert.equal(actual.asarSha256, process.env.OPENBOT_E2E_ASAR_SHA256);
  } else { assert(!actual.packaged); actual.sourceSha256 = expected.sourceSha256; }
  return actual;
}
async function launch() {
  const env = { ...process.env, OPENBOT_USERDATA: dir };
  for (const key of Object.keys(env)) if (/^(ELECTRON_RUN_AS_NODE|NODE_OPTIONS|GROKBOT_USERDATA|OPENBOT_LIVE_PROVIDERS_FILE)$|(?:API_KEY|API_BASE|BASE_URL)$/.test(key)) delete env[key];
  app = await _electron.launch({ executablePath: executable || require('electron'), args: executable ? [] : [root], cwd: root, env, timeout: 25000 });
  for (const [stream, pipe] of [['stdout', app.process().stdout], ['stderr', app.process().stderr]]) if (pipe) pipe.on('data', b => logs.push({ stream, text: String(b) }));
  page = await app.firstWindow(); page.on('pageerror', e => runtimeErrors.push(e.message)); await page.locator('.bot-item').first().waitFor(); actualBuild = await inspectBuild();
  await page.evaluate(() => {
    window.__orchApprovals = []; window.__orchDone = []; window.__orchErrors = []; window.__orchTools = []; window.__orchStates = [];
    window.grokbot.onToolApproval(e => window.__orchApprovals.push(e)); window.grokbot.onDone(e => window.__orchDone.push(e));
    window.grokbot.onError(e => window.__orchErrors.push(e)); window.grokbot.onToolEvent(e => window.__orchTools.push(e));
    const region = document.getElementById('brain-activity');
    const note = () => window.__orchStates.push({ state: region.dataset.state, hidden: region.hidden, at: Date.now(), workers: [...region.querySelectorAll('[data-brain-worker]')].map(el => ({ botId: el.dataset.brainWorker, status: el.dataset.status })) });
    new MutationObserver(note).observe(region, { attributes: true, attributeFilter: ['data-state', 'hidden'], subtree: true, childList: true }); note();
  });
}
async function state() { return page.evaluate(() => window.grokbot.loadState()); }
async function tasks() { return (await page.evaluate(() => window.grokbot.listTasks())).tasks; }
async function closeDrawer() { if (await page.locator('#org-close').isVisible()) await page.locator('#org-close').click(); }
async function send(text) { await closeDrawer(); await page.locator('#btn-send:not(.stop)').waitFor(); await page.locator('#chat-input').fill(text); await page.locator('#btn-send').click(); }
async function activity(expected) { await until(async () => { const el = page.locator('#brain-activity'); return await el.isVisible() && await el.getAttribute('data-state') === expected; }, 'activity ' + expected); }
async function idle() { await until(async () => !await page.locator('#brain-activity').isVisible(), 'idle collapses'); }
async function worker(botId, expected) { await until(async () => { const el = page.locator('#brain-activity [data-brain-worker="' + botId + '"]'); return await el.count() === 1 && await el.getAttribute('data-status') === expected; }, 'worker ' + botId + ' ' + expected); }
async function absentWorker(botId) { assert.equal(await page.locator('#brain-activity [data-brain-worker="' + botId + '"]').count(), 0); }
async function snapshot(label) {
  const value = await page.locator('#brain-activity').evaluate(el => ({ state: el.dataset.state, hidden: el.hidden, text: el.innerText,
    workers: [...el.querySelectorAll('[data-brain-worker]')].map(w => ({ botId: w.dataset.brainWorker, status: w.dataset.status })) }));
  snapshots.push({ label, ...value }); await page.screenshot({ path: path.join(output, 'orchestration-' + label + '.png') });
  if (process.env.OPENBOT_MOTION_FRAMES !== '1') return;
  const directory = path.join(output, 'sequence-frames'); fs.mkdirSync(directory, { recursive: true }); const before = requests.length;
  for (let i = 0; i < 6; i++) {
    if (i) await sleep(100);
    const file = 'frame-' + String(captures.length).padStart(3, '0') + '.png', bytes = await page.screenshot({ path: path.join(directory, file) });
    captures.push({ file: 'sequence-frames/' + file, label, state: value.state, width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), sha256: sha(bytes), at: Date.now() });
  }
  assert.equal(requests.length, before, 'Capturing frames adds no model request');
}
async function progress(enabled) { await closeDrawer(); await appAction(page, '#btn-settings'); await page.locator('#set-tab-general').click(); await page.locator('#set-show-progress').setChecked(enabled); await page.locator('#set-close').click(); await until(async () => (await state()).showProgress === enabled, 'progress preference'); }
async function approval(name, botId = ids.brain) { return until(async () => (await page.evaluate(() => window.__orchApprovals)).find(r => r.name === name && r.botId === botId && !r.__used), 'actual approval ' + name + '/' + botId); }
async function decide(req, decision = 'allow') { await closeDrawer(); const button = page.locator('[data-approval-' + decision + '="' + req.id + '"]'); await button.waitFor(); assert.equal(await button.getAttribute('data-approval-bot'), req.botId); await button.click(); await page.evaluate(id => { const request = window.__orchApprovals.find(r => r.id === id); if (request) request.__used = true; }, req.id); }
async function waitTask(id, status) { return until(async () => { const task = (await tasks()).find(t => t.id === id); return task?.status === status ? task : false; }, 'actual task ' + id + ' -> ' + status); }
async function childFor(label, name) { return until(async () => (await tasks()).find(t => t.title === label + ' ' + name && t.delegatorBotId === ids.brain), 'owned child ' + label + '/' + name); }
async function finalReply(text) { await until(async () => (await state()).bots.find(b => b.id === ids.brain).messages.some(m => m.role === 'bot' && m.text.includes(text)), 'saved final ' + text); await until(async () => !await page.locator('#btn-send.stop').count(), 'primary terminal'); }
async function standalone(name, label) { const result = await page.evaluate(({ botId, label }) => window.grokbot.dispatchTask({ botId, title: label, instruction: 'ORCH_' + label + ' 等待真实文字结果。' }), { botId: ids[name], label }); assert(result.ok); await until(() => held.has(label), 'real independent ' + label); await waitTask(result.task.id, 'running'); return result.task; }
async function summaryCase(label, name, browser) {
  await send('ORCH_' + label + ' 将任务派给已有 Bot，等待读回实际结果并汇总未完成事项。'); await until(() => held.has(label + '_PLAN'), label + ' planning');
  release(label + '_PLAN', null, [dispatchCall(label, name, browser)]); await decide(await approval('tasks_dispatch'));
  return childFor(label, name);
}
(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); origin = 'http://127.0.0.1:' + server.address().port; seed(); await launch(); await idle();
  assert.equal(await page.locator('#brain-activity').count(), 1); assert.equal(await page.locator('.bot-item').count(), 1); assert.equal(requests.length, 0);
  record('最终App/source/ASAR与隔离数据精确对应，单主脑空闲不展示虚构进度');

  const blockedAlpha = await standalone('alpha', 'BLOCK_ALPHA'), blockedOther = await standalone('other', 'BLOCK_OTHER'); await idle();
  await send('ORCH_HAPPY 拆解任务，将分析派给分析 Bot，将网页只读观察派给观察 Bot，等实际结果后汇总。');
  await until(() => held.has('HAPPY_PLAN'), 'held actual primary planning'); await activity('planning');
  await progress(false); await idle(); assert(await page.locator('#btn-send.stop').isVisible()); await progress(true); await activity('planning');
  await page.emulateMedia({ reducedMotion: 'reduce' }); await sleep(80);
  assert.equal(await page.locator('#brain-activity').evaluate(el => el.getAnimations({ subtree: true }).filter(a => a.playState === 'running' && a.effect?.getComputedTiming().duration > 1).length), 0);
  const pseudo = await page.locator('#brain-activity .brain-activity-visual').evaluate(el => getComputedStyle(el, '::before').animationName); assert.equal(pseudo, 'none');
  await page.emulateMedia({ reducedMotion: 'no-preference' }); await snapshot('planning');
  record('梳理反馈来自真实主脑请求；进度偏好与减少动态效果生效且停止仍可达');

  release('HAPPY_PLAN', null, [dispatchCall('HAPPY', 'alpha'), dispatchCall('HAPPY', 'beta', true)]);
  await decide(await approval('tasks_dispatch')); await decide(await approval('tasks_dispatch'));
  const alpha = await childFor('HAPPY', 'alpha'), beta = await childFor('HAPPY', 'beta');
  assert.equal(alpha.parentRunId, beta.parentRunId); await waitTask(alpha.id, 'queued'); await waitTask(beta.id, 'queued');
  await activity('waiting'); await worker(ids.alpha, 'queued'); await worker(ids.beta, 'queued'); await absentWorker(ids.other); await snapshot('queued');
  const dispatchEvents = await page.evaluate(() => window.__orchTools.filter(e => e.type === 'call' && e.name === 'tasks_dispatch'));
  assert.equal(dispatchEvents.length, 2); assert(dispatchEvents.every(e => e.runId === alpha.parentRunId));
  assert((await page.evaluate(() => window.__orchStates)).some(s => s.state === 'dispatching'), 'Actual dispatch lifecycle produced dispatching feedback');
  record('真实派单、同轮来源和两条排队任务驱动分配/等候状态，独立任务不混入头像');

  release('BLOCK_ALPHA', 'BLOCK_ALPHA_DONE'); await waitTask(blockedAlpha.id, 'done'); await until(() => held.has('HAPPY_ALPHA'), 'alpha actual running');
  await activity('executing'); await worker(ids.alpha, 'running'); await worker(ids.beta, 'queued');
  release('BLOCK_OTHER', 'BLOCK_OTHER_DONE'); await waitTask(blockedOther.id, 'done');
  const opening = await approval('screen_open', ids.beta); await activity('executing'); await worker(ids.alpha, 'running'); await worker(ids.beta, 'approval'); await snapshot('mixed');
  assert.equal(pageRequests.length, 0, 'Browser does not open before its own approval');
  record('执行与等待授权并存时继续真实执行反馈，每个执行Bot头像独立显示实际状态');

  release('HAPPY_ALPHA', 'ALPHA_ACTUAL_RESULT'); await waitTask(alpha.id, 'done'); await activity('approval'); await worker(ids.alpha, 'done'); await worker(ids.beta, 'approval');
  assert(!held.has('HAPPY_SUMMARY'), 'One completed worker cannot trigger summary while another remains blocked');
  await decide(opening); await until(() => held.has('HAPPY_BETA'), 'native browser screenshot read');
  await activity('executing'); await worker(ids.alpha, 'done'); await worker(ids.beta, 'running'); await snapshot('remaining-worker');
  assert(!held.has('HAPPY_SUMMARY')); assert.equal(pageRequests.length, 1);
  release('HAPPY_BETA', 'BETA_ACTUAL_TITLE'); await waitTask(beta.id, 'done'); await until(() => held.has('HAPPY_SUMMARY'), 'primary actually read both task results');
  await activity('summarizing'); await worker(ids.alpha, 'done'); await worker(ids.beta, 'done'); await snapshot('summarizing');
  assert.equal(await page.locator('#brain-activity [data-brain-worker]').count(), 2);
  release('HAPPY_SUMMARY', 'ORCH_HAPPY_SUMMARY ALPHA_ACTUAL_RESULT + BETA_ACTUAL_TITLE'); await finalReply('ORCH_HAPPY_SUMMARY'); await idle();
  record('部分完成不提前汇总；两项实际结果读回后才整理，最终回复后收起');

  const failed = await summaryCase('ERROR', 'alpha', false); await waitTask(failed.id, 'failed'); await until(() => held.has('ERROR_SUMMARY'), 'failed result actually read');
  await activity('summarizing'); await worker(ids.alpha, 'failed'); assert.equal(requests.filter(r => r.label === 'ERROR_ALPHA').length, 1);
  assert(!(await page.locator('#brain-activity').innerText()).includes('全部完成'));
  release('ERROR_SUMMARY', 'ORCH_ERROR_SUMMARY 执行失败，任务没有完成。'); await finalReply('ORCH_ERROR_SUMMARY'); await idle();
  record('真实子任务503失败如实呈现，整理失败结果不冒充任务成功且不自动重试');

  const refused = await summaryCase('REFUSE', 'beta', true); const refusing = await approval('screen_open', ids.beta);
  await activity('approval'); await worker(ids.beta, 'approval'); const beforePages = pageRequests.length; await decide(refusing, 'deny');
  await waitTask(refused.id, 'failed'); await until(() => held.has('REFUSE_SUMMARY'), 'refused result actually read');
  await activity('summarizing'); await worker(ids.beta, 'failed'); assert.equal(pageRequests.length, beforePages);
  release('REFUSE_SUMMARY', 'ORCH_REFUSE_SUMMARY 授权被拒绝，没有访问页面，任务没有完成。'); await finalReply('ORCH_REFUSE_SUMMARY'); await idle();
  record('浏览器授权拒绝保持可达、零访问且失败可见，未产生虚假完成反馈');

  const unrelated = await standalone('other', 'UNRELATED'); await idle();
  const stopped = await summaryCase('STOP', 'alpha', false); await until(() => held.has('STOP_ALPHA'), 'stoppable child actual request');
  await activity('executing'); await worker(ids.alpha, 'running'); await absentWorker(ids.other);
  const oldRun = stopped.parentRunId; await page.locator('#btn-send.stop').click(); await waitTask(stopped.id, 'canceled'); await idle();
  assert.equal((await tasks()).find(t => t.id === unrelated.id).status, 'running'); release('STOP_ALPHA', 'LATE_OLD_RESULT');
  await send('ORCH_STALE 当前新请求保持等待。'); await until(() => held.has('STALE'), 'new real exact primary round'); await activity('planning');
  // Explicitly synthetic guard checks, separate from real engine lifecycle.
  await app.evaluate(({ BrowserWindow }, { oldRun, botId, otherId }) => {
    const main = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes('renderer/index.html')); if (!main) throw Error('Main window missing');
    main.webContents.send('tool:event', { type: 'paused', botId, streamId: oldRun, runId: oldRun });
    main.webContents.send('tool:event', { type: 'call', name: 'tasks_dispatch', botId: otherId, streamId: 'unrelated_old', runId: 'unrelated_old' });
    main.webContents.send('llm:done', { botId, streamId: oldRun, text: 'SYNTHETIC_STALE_DONE' });
  }, { oldRun, botId: ids.brain, otherId: ids.other });
  await sleep(100); await activity('planning'); assert.equal(await page.locator('#brain-activity [data-brain-worker]').count(), 0);
  release('STALE', 'ORCH_STALE_DONE'); await finalReply('ORCH_STALE_DONE'); await idle();
  release('UNRELATED', 'UNRELATED_DONE'); await waitTask(unrelated.id, 'done');
  record('父停止只取消本轮子任务；独立工作和旧轮迟到事件不串台，不复活动效', { syntheticGuardEvents: 3 });

  await send('ORCH_MAINERROR 受控主脑请求失败。'); await until(async () => (await page.evaluate(() => window.__orchErrors)).some(e => e.message.includes('Owned primary deliberate failure')), 'actual primary 503 error');
  await idle(); assert.equal(requests.filter(r => r.label === 'MAINERROR').length, 1); assert.equal(runtimeErrors.length, 0); assert(!requests.some(r => r.fixtureError));
  record('主脑真实请求失败后收起，所有阶段无页面运行错误或付费模型调用');
})().catch(error => { failure = { message: error.message, stack: error.stack }; console.error(error.stack || error); process.exitCode = 1; }).finally(async () => {
  let uiStates = [], toolEvents = [];
  if (page && !page.isClosed()) {
    try { await page.screenshot({ path: path.join(output, 'orchestration-final.png') }); fs.writeFileSync(path.join(output, 'orchestration-dom.txt'), await page.locator('body').innerText());
      uiStates = await page.evaluate(() => window.__orchStates || []); toolEvents = await page.evaluate(() => window.__orchTools || []); } catch (_) {}
  }
  if (app) await app.close().catch(error => { if (!failure) { failure = { message: error.message }; process.exitCode = 1; } });
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  const receipt = { version: pkg.version, actualBuild, realProviders: false, environment: 'Actual Electron/native Chromium/TaskBoard and real saved adapters against owned local HTTP model fixtures; only the three named stale-event guard IPC messages are synthetic',
    results, passed: results.length, totalPlanned: 9, failed: failure ? 1 : 0, requests, pageRequests, runtimeErrors, snapshots, uiStates, toolEvents, captures, ...(failure ? { failure } : {}) };
  fs.writeFileSync(path.join(output, 'orchestration-motion-receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
  for (const stream of ['stdout', 'stderr']) fs.writeFileSync(path.join(output, 'orchestration-' + stream + '.log'), logs.filter(l => l.stream === stream).map(l => l.text).join(''));
  fs.rmSync(owned, { recursive: true, force: true }); console.log(results.length + '/9 passed' + (failure ? '; failed' : ''));
});
