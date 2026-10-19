#!/usr/bin/env node
'use strict';
const {more, revealInspector}=require('./ui-helpers');
// Actual Electron activity feedback. All model endpoints, pages and credentials
// are owned by this fixture; no real subscription or user data is used.
const assert = require('assert/strict');
const fs = require('fs'), path = require('path'), os = require('os'), http = require('http'), crypto = require('crypto');
const { _electron } = require('playwright-core');
const { Config } = require('../src/config');
const { fingerprint } = require('../scripts/build-manifest');
const root = path.resolve(__dirname, '..'), pkg = require('../package.json');
const selected = process.env.OPENBOT_E2E_APP && path.resolve(process.env.OPENBOT_E2E_APP);
const executable = selected && (selected.endsWith('.app') ? path.join(selected, 'Contents/MacOS/OpenBot') : selected);
const output = process.env.OPENBOT_E2E_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-brain-motion-evidence-'));
const owned = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-brain-motion-owned-')), dir = path.join(owned, 'userdata');
const ids = { brain: 'motion_brain', worker: 'motion_worker', other: 'motion_other' };
const keys = Object.fromEntries(Object.keys(ids).map(n => [n, 'OWNED_BRAIN_MOTION_' + n.toUpperCase()]));
const results = [], requests = [], runtimeErrors = [], effects = [], logs = [], held = new Map(), steps = new Map();
let app, page, origin, actualBuild, failure = null, pageGate = null, frameCapture = null;
fs.mkdirSync(output, { recursive: true }); fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, label, ms = 20000) { const end = Date.now() + ms; while (Date.now() < end) { const value = await fn(); if (value) return value; await sleep(50); } throw Error('Timeout: ' + label); }
function record(name, detail = {}) { results.push({ name, ok: true, ...detail }); console.log('PASS | ' + name); }
function json(res, value, status = 200) { if (!res.destroyed) { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); } }
function reply(res, body, text, calls) { json(res, { model: body.model, choices: [{ message: { role: 'assistant', content: text || null,
  ...(calls ? { tool_calls: calls } : {}) }, finish_reason: calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } }); }
function call(id, name, args) { return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } }; }
function textOf(body) { return body.messages.filter(m => m.role === 'user').map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n'); }
function hold(label, res, body, entry) { assert(!held.has(label)); held.set(label, { res, body, entry }); }
function release(label, text, calls) { const gate = held.get(label); assert(gate, label); gate.entry.released = true;
  if (gate.res.destroyed) { gate.entry.lateResponseDropped = true; return; } reply(gate.res, gate.body, text, calls); }
const html = '<!doctype html><title>OpenBot owned activity page</title><link rel="icon" href="data:,"><body style="font:24px system-ui;background:#f7f7f5">' +
  '<h1>主脑执行验收</h1><button id="target" data-count="0" style="position:absolute;left:60px;top:100px;width:220px;height:70px" onclick="this.dataset.count=String(Number(this.dataset.count)+1);document.getElementById(\'result\').textContent=\'MOTION_PAGE_CONFIRMED\';fetch(\'/effect\',{method:\'POST\'})">目标按钮</button>' +
  '<input id="note" aria-label="人工接管备注" style="position:absolute;left:60px;top:260px;width:360px;height:45px"><p id="result" style="position:absolute;left:60px;top:360px">等待操作</p></body>';
const server = http.createServer(async (req, res) => {
  if (req.url === '/page') { pageGate = res; return; }
  if (req.url === '/other-page') { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(html); return; }
  if (req.url === '/effect') { effects.push({ at: Date.now() }); json(res, { ok: true }); return; }
  const name = req.url.match(/^\/(brain|worker|other)\/v1\/chat\/completions$/)?.[1];
  if (!name) { res.writeHead(404); res.end(); return; }
  const entry = { name, at: Date.now() }; requests.push(entry); res.on('close', () => { entry.closed = true; });
  try {
    assert(requests.length <= 30, 'Owned model request limit'); assert.equal(req.headers.authorization, 'Bearer ' + keys[name]);
    let raw = ''; for await (const chunk of req) raw += chunk; const body = JSON.parse(raw), text = textOf(body);
    assert.equal(body.model, 'owned-motion-' + name); assert(!body.stream);
    const label = [...text.matchAll(/MOTION_(THINK|SCREEN|DELEGATE|WORKER|UNRELATED|STOP|STALE|ERROR|OTHER_APPROVAL|ROLE)\b/g)].at(-1)?.[1]; assert(label);
    const counter = name + ':' + label, step = (steps.get(counter) || 0) + 1; steps.set(counter, step); Object.assign(entry, { label, step });
    if (['WORKER', 'UNRELATED'].includes(label)) { assert(!body.tools || body.tools.length === 0); return hold(label, res, body, entry); }
    if (label === 'ERROR') return json(res, { error: { message: 'Owned deliberate provider failure' } }, 503);
    if (label === 'SCREEN') {
      if (step === 1) return reply(res, body, null, [call('screen_open', 'screen_open', { botId: ids.brain, url: origin + '/page' })]);
      const frames = body.messages.flatMap(m => Array.isArray(m.content) ? m.content.filter(c => c.type === 'image_url') : []);
      assert(frames.length && frames.at(-1).image_url.url.length > 1000, 'Actual native screenshot feeds the next model decision');
      if (step === 2) return hold('SCREEN_OLD', res, body, entry);
      assert.equal(step, 3); return reply(res, body, null, [call('screen_fresh_click', 'screen_click', { botId: ids.brain, x: 170, y: 135 })]);
    }
    if (label === 'DELEGATE') {
      if (step === 1) return reply(res, body, null, [call('child_dispatch', 'tasks_dispatch', { botId: ids.worker, title: '主脑动效关联任务', instruction: 'MOTION_WORKER 只返回真实文本结果，不操作屏幕。' })]);
      assert.equal(step, 2); return reply(res, body, '任务已委派，执行 Bot 仍在处理；这不是已完成结果。');
    }
    if (label === 'OTHER_APPROVAL') {
      assert.equal(name, 'other');
      if (step === 1) return reply(res, body, null, [call('other_screen_open', 'screen_open', { botId: ids.other, url: origin + '/other-page' })]);
      assert.equal(step, 2); return reply(res, body, '未获授权，未打开网页。');
    }
    assert(['THINK', 'STOP', 'STALE', 'ROLE'].includes(label)); assert.equal(step, 1); return hold(label, res, body, entry);
  } catch (error) { entry.fixtureError = error.message; json(res, { error: { message: 'Owned motion fixture: ' + error.message } }, 503); }
});
function seed() {
  const config = new Config(dir);
  for (const name of Object.keys(ids)) assert(config.upsertProfile({ id: 'motion_' + name, name: 'Owned ' + name, baseUrl: origin + '/' + name + '/v1', apiKey: keys[name], model: 'owned-motion-' + name }).ok);
  assert(config.selectProfile('motion_brain').ok);
  fs.writeFileSync(path.join(dir, 'bots.json'), JSON.stringify({ version: 6, activeId: ids.brain, primaryBotId: ids.brain, orgMinimal: false,
    showProgress: true, showToolDetails: false, configOpen: false, bots: Object.keys(ids).map(name => ({ id: ids[name], name: name === 'brain' ? '超级大脑' : name === 'worker' ? '执行 Bot' : '独立 Bot',
      providerId: 'motion_' + name, model: '', harness: name === 'brain' ? 'legacy' : 'pi', temperature: 0.2, toolsEnabled: true,
      agent: null, persona: 'Owned motion acceptance, only perform the approved task.', avatar: name === 'brain' ? 'orbit' : 'sprout', color: '#7aa2f7',
      messages: [], files: [], skills: [], channels: {}, memory: { profile: '', journal: [] } })), shared: { files: [], skills: [] } }), { mode: 0o600 });
}
async function inspectBuild() {
  const expected = fingerprint();
  const actual = await app.evaluate(({ app }) => {
    const load = process.getBuiltinModule('module').createRequire(app.getAppPath() + '/package.json');
    const fs = load('fs'), path = load('path'), crypto = load('crypto'), files = {}, hash = value => crypto.createHash('sha256').update(value).digest('hex');
    const visit = name => { const p = path.join(app.getAppPath(), name); if (fs.statSync(p).isDirectory()) fs.readdirSync(p).sort().forEach(child => visit(name + '/' + child)); else files[name] = hash(fs.readFileSync(p)); };
    ['main.js', 'preload.js', 'LICENSE', 'THIRD_PARTY_LICENSES.txt', 'src', 'renderer', 'node', 'cloud-resources'].forEach(visit);
    const info = path.join(app.getAppPath(), 'build-info.json'), build = fs.existsSync(info) ? JSON.parse(fs.readFileSync(info)) : null, pkg = load(app.getAppPath() + '/package.json');
    return { version: app.getVersion(), packaged: app.isPackaged, executablePath: process.execPath, appPath: app.getAppPath(), userData: app.getPath('userData'),
      runtimeSha256: hash(JSON.stringify(files)), packageIdentity: { name: pkg.name, version: pkg.version, main: pkg.main, dependencies: pkg.dependencies }, sourceSha256: build?.sourceSha256 || null };
  });
  assert.equal(actual.version, pkg.version); assert.equal(actual.userData, dir);
  assert.deepEqual(actual.packageIdentity, { name: pkg.name, version: pkg.version, main: pkg.main, dependencies: pkg.dependencies });
  assert.equal(actual.runtimeSha256, sha(JSON.stringify(Object.fromEntries(Object.entries(expected.files).filter(([name]) => !['package.json', 'package-lock.json'].includes(name))))));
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
  await page.evaluate(() => { window.__motionApprovals = []; window.__motionDone = []; window.__motionErrors = [];
    window.grokbot.onToolApproval(e => window.__motionApprovals.push(e)); window.grokbot.onDone(e => window.__motionDone.push(e)); window.grokbot.onError(e => window.__motionErrors.push(e)); });
}
async function state() { return page.evaluate(() => window.grokbot.loadState()); }
async function tasks() { return (await page.evaluate(() => window.grokbot.listTasks())).tasks; }
async function closeDrawer() { if (await page.locator('#org-close').isVisible()) await page.locator('#org-close').click(); }
async function mode(enabled) { await closeDrawer(); if ((await state()).orgMinimal !== enabled) await more(page, '#btn-jarvis-toggle'); await until(async () => (await state()).orgMinimal === enabled, 'Jarvis mode ' + enabled); }
async function send(id, text) { await closeDrawer(); const item = page.locator('.bot-item[data-id="' + id + '"]'); await item.locator('.bot-select').click({position:{x:16,y:16}}); assert.equal(await page.locator('.bot-item.active').getAttribute('data-id'),id); await page.locator('#btn-send:not(.stop)').waitFor(); await page.locator('#chat-input').fill(text); await page.locator('#btn-send').click(); }
async function activity(expected, visible = true) { await until(async () => {
  const element = page.locator('#brain-activity'); if (!await element.count()) return false;
  if (!visible) return !await element.isVisible(); return await element.isVisible() && await element.getAttribute('data-state') === expected;
}, 'brain activity ' + expected + '/' + visible); }
async function idle() { await activity('idle', false); }
async function snap(name) { await page.screenshot({ path: path.join(output, 'brain-' + name + '.png') }); }
async function captureExecutingFrames() {
  if (process.env.OPENBOT_MOTION_FRAMES !== '1') return;
  const directory = path.join(output, 'motion-frames'), count = 21, intervalMs = 90, started = Date.now(), requestCount = requests.length;
  fs.mkdirSync(directory);
  frameCapture = { source: 'Actual native Electron main-window renderer, owned HTTP navigation held during execution; no real provider',
    captureSurface: 'Whole main-window renderer viewport, uncropped and unchanged', state: 'executing', directory,
    requestedFrames: count, intervalMs, startedAt: new Date(started).toISOString(), modelRequestsBefore: requestCount, frames: [] };
  for (let i = 0; i < count; i++) {
    const wait = started + i * intervalMs - Date.now(); if (wait > 0) await sleep(wait);
    assert.equal(await page.locator('#brain-activity').getAttribute('data-state'), 'executing');
    const file = 'frame-' + String(i).padStart(3, '0') + '.png';
    const bytes = await page.screenshot({ path: path.join(directory, file) });
    const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
    if (frameCapture.frames.length) { assert.equal(width, frameCapture.frames[0].width); assert.equal(height, frameCapture.frames[0].height); }
    frameCapture.frames.push({ file: 'motion-frames/' + file, elapsedMs: Date.now() - started, width, height, sha256: sha(bytes) });
  }
  frameCapture.modelRequestsAfter = requests.length; frameCapture.durationMs = Date.now() - started;
  assert.equal(frameCapture.modelRequestsAfter, requestCount, 'Optional native frame capture never adds a model request');
}
async function progress(enabled) { await closeDrawer(); await page.locator('#btn-settings').click(); await page.locator('#set-show-progress').setChecked(enabled); await page.locator('#set-close').click(); await until(async () => (await state()).showProgress === enabled, 'progress preference'); }
async function approval(name, botId = ids.brain) { return until(async () => {
  const list = await page.evaluate(() => window.__motionApprovals); return list.find(r => r.name === name && r.botId === botId && !r.__used);
}, 'actual approval ' + name + '/' + botId); }
async function decide(request, decision = 'allow') { const button = page.locator('[data-approval-' + decision + '="' + request.id + '"]'); await button.waitFor(); assert.equal(await button.getAttribute('data-approval-bot'), request.botId); await button.click(); await page.evaluate(id => { const r = window.__motionApprovals.find(r => r.id === id); if (r) r.__used = true; }, request.id); }
async function waitTask(id, status) { return until(async () => { const task = (await tasks()).find(t => t.id === id); return task?.status === status ? task : false; }, 'task -> ' + status); }
async function control(action) { await page.locator('#btn-organize').click(); await page.locator('[data-org-tab="screens"]').click(); await page.locator('#org-body [data-screen-select="' + ids.brain + '"]').click();
  const button = page.locator('[data-org-screen-control="' + ids.brain + '"]'); assert((await button.innerText()).includes(action === 'takeover' ? '接管' : '交还')); await button.click(); await until(async () => (await page.evaluate(id => window.grokbot.screenStatus(id), ids.brain)).owner === (action === 'takeover' ? 'human' : 'agent'), 'native control ' + action); await closeDrawer(); }
async function finalReply(text) { await until(async () => (await state()).bots.find(b => b.id === ids.brain).messages.some(m => m.role === 'bot' && m.text.includes(text)), 'saved final reply ' + text); await until(async () => !await page.locator('#btn-send.stop').count(), 'primary terminal event'); }
(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); origin = 'http://127.0.0.1:' + server.address().port; seed(); await launch(); await mode(true); await idle();
  assert.equal(await page.locator('.bot-item').count(), 1); assert.equal(requests.length, 0);
  record('真实App/source/ASAR身份与独立数据一致，空闲主脑不展示运行效果');

  await send(ids.brain, 'MOTION_THINK 请思考这项任务。'); await until(() => held.has('THINK'), 'real primary model pending'); await activity('planning'); await snap('thinking');
  await mode(false); await idle(); await mode(true); await activity('planning');
  await progress(false); await idle(); assert(await page.locator('#btn-send.stop').isVisible(), 'Stopping stays available when feedback is hidden'); await progress(true); await activity('planning');
  await page.emulateMedia({ reducedMotion: 'reduce' }); await sleep(100);
  const motion = await page.locator('#brain-activity').evaluate(el => el.getAnimations({ subtree: true }).filter(a => a.playState === 'running' && a.effect?.getComputedTiming().duration > 1).length);
  assert.equal(motion, 0, 'Reduced motion stops active decorative animation without hiding actual status');
  const pseudo = await page.locator('#brain-activity .brain-activity-visual').evaluate(el => {
    const css = getComputedStyle(el, '::before'); return { name: css.animationName, duration: css.animationDuration, state: css.animationPlayState };
  });
  assert(pseudo.name === 'none' || pseudo.state === 'paused' || pseudo.duration.split(',').every(value => parseFloat(value) <= 0.001), 'Reduced motion also disables the visual pseudo-element animation');
  await activity('planning'); await page.emulateMedia({ reducedMotion: 'no-preference' });
  await until(() => page.locator('#brain-activity').evaluate(el => el.getAnimations({ subtree: true }).some(a => a.playState === 'running' && a.effect?.getComputedTiming().duration > 1)), 'normal motion actually animates');
  assert(await page.locator('#chat-input').isEnabled()); release('THINK', 'MOTION_THINK_DONE'); await finalReply('MOTION_THINK_DONE'); await idle();
  record('真实思考态可见，模式/进度偏好即时生效、停止可达，减少动态效果保留静态状态');

  await send(ids.brain, 'MOTION_SCREEN 打开 ' + origin + '/page，点击目标按钮一次，确认页面显示 MOTION_PAGE_CONFIRMED 后结束。');
  const opening = await approval('screen_open'); await activity('approval'); await snap('approval'); await decide(opening);
  await until(() => pageGate, 'native navigation reaches owned HTTP gate'); await activity('executing'); await snap('executing');
  await captureExecutingFrames();
  pageGate.writeHead(200, { 'Content-Type': 'text/html' }); pageGate.end(html); await until(() => held.has('SCREEN_OLD'), 'real screenshot decision pending');
  const screen = await until(() => app.windows().find(w => w.url() === origin + '/page'), 'owned native page');
  await control('takeover'); release('SCREEN_OLD', null, [call('stale_click', 'screen_click', { botId: ids.brain, x: 170, y: 135 })]);
  // The shared engine asks for this returned call's approval before its native
  // controller rejects the stale observation. Allow that actual request, then
  // wait for the host's next-model pause; approval itself is not a fake pause.
  const staleClick = await approval('screen_click'); await activity('approval'); await decide(staleClick);
  assert.equal((await page.evaluate(id => window.grokbot.screenStatus(id), ids.brain)).owner, 'human');
  await activity('paused'); await snap('paused');
  assert.equal(Number(await screen.locator('#target').getAttribute('data-count')), 0); assert.equal(effects.length, 0, 'An approved old call cannot dispatch input during human takeover');
  assert.equal(requests.filter(r => r.label === 'SCREEN').length, 2, 'No new model request runs before control returns');
  await screen.locator('#note').fill('人工接管后的新画面');
  await control('release'); const clicking = await approval('screen_click'); assert.notEqual(clicking.id, staleClick.id, 'Fresh observation needs a separate actual input approval'); await decide(clicking);
  await until(async () => Number(await screen.locator('#target').getAttribute('data-count')) === 1, 'one actual native click'); await finalReply('已执行操作'); await idle(); assert.equal(effects.length, 1);
  assert((await page.evaluate(id => window.grokbot.screenStatus(id), ids.brain)).running, 'An open idle screen alone does not keep the indicator active');
  record('真实审批、原生执行与人工接管分别反馈，交还后重新观察；宿主核查完成后收起且空闲屏幕不冒充执行');

  const independent = await page.evaluate(botId => window.grokbot.dispatchTask({ botId, title: '无关独立任务', instruction: 'MOTION_UNRELATED 等待文字交付。' }), ids.other); assert(independent.ok); await until(() => held.has('UNRELATED'), 'independent task running'); await idle();
  await send(ids.brain, 'MOTION_DELEGATE 委派已有执行Bot处理文字任务。'); const dispatch = await approval('tasks_dispatch'); await activity('approval'); await decide(dispatch);
  await until(() => held.has('WORKER'), 'linked real worker running'); await finalReply('任务已委派'); await activity('executing'); await snap('child-running');
  const child = (await tasks()).find(t => t.delegatorBotId === ids.brain && t.botId === ids.worker); assert(child && child.status === 'running' && child.parentRunId);
  release('WORKER', 'MOTION_WORKER_DONE'); await waitTask(child.id, 'done'); await idle(); assert.equal((await tasks()).find(t => t.id === independent.task.id).status, 'running');
  release('UNRELATED', 'MOTION_UNRELATED_DONE'); await waitTask(independent.task.id, 'done');
  record('主脑回复结束后关联执行Bot仍驱动运行反馈，子任务终态后收起，无关独立任务不会点亮主脑');

  await send(ids.brain, 'MOTION_STOP 等待。'); await until(() => held.has('STOP'), 'real stoppable request'); await activity('planning'); const stoppedRun = (await page.evaluate(() => window.grokbot.auditList())).runs.find(r => r.botId === ids.brain && r.status === 'running'); assert(stoppedRun);
  await page.locator('#btn-send.stop').click(); await idle(); await until(() => held.get('STOP').entry.closed, 'aborted request closed'); release('STOP', 'LATE_STOP_REPLY'); await sleep(80); await idle();
  await send(ids.brain, 'MOTION_STALE 等待新的任务。'); await until(() => held.has('STALE'), 'new exact round'); await activity('planning');
  // Isolated synthetic-IPC guard checks, explicitly distinct from engine runs.
  await app.evaluate(({ BrowserWindow }, { oldRun, botId, otherId }) => {
    const main = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes('renderer/index.html')); if (!main) throw Error('Main window missing');
    main.webContents.send('tool:event', { type: 'paused', botId, streamId: oldRun, runId: oldRun });
    main.webContents.send('tool:event', { type: 'call', botId: otherId, streamId: 'unrelated_old', runId: 'unrelated_old', name: 'screen_open' });
    main.webContents.send('llm:done', { botId, streamId: oldRun, text: 'STALE_SYNTHETIC_DONE' });
  }, { oldRun: stoppedRun.id, botId: ids.brain, otherId: ids.other });
  await sleep(100); await activity('planning'); release('STALE', 'MOTION_STALE_DONE'); await finalReply('MOTION_STALE_DONE'); await idle();
  record('停止立即收起且迟到HTTP不复活；隔离的旧轮次/其他Bot合成IPC不会改变新轮真实状态', { syntheticGuardEvents: 3 });

  const errorStarted = Date.now(); await send(ids.brain, 'MOTION_ERROR 受控失败。');
  await until(async () => {
    const run = (await page.evaluate(() => window.grokbot.auditList())).runs.find(r => r.botId === ids.brain && r.startedAt >= errorStarted);
    return run && (await page.evaluate(() => window.__motionErrors)).some(e => e.streamId === run.id);
  }, 'exact real provider error round'); await idle();
  assert.equal(requests.filter(r => r.label === 'ERROR').length, 1); record('真实模型请求失败后收起，不继续旋转或自动重试');

  await mode(false); await send(ids.other, 'MOTION_OTHER_APPROVAL 请打开受控网页。'); const foreign = await approval('screen_open', ids.other); await mode(true); await idle();
  assert(await page.locator('[data-approval-deny="' + foreign.id + '"]').isVisible(), 'Unrelated approval remains accessible without claiming primary execution'); await decide(foreign, 'deny');
  await until(async () => (await state()).bots.find(b => b.id === ids.other).messages.some(m => m.role === 'bot' && m.text.includes('未获授权')), 'other Bot terminal'); await idle();
  record('其他Bot的真实待批项仍可访问，但不会冒充当前超级大脑的执行状态');

  await send(ids.brain, 'MOTION_ROLE 在切换主角色前等待。'); await until(() => held.has('ROLE'), 'old primary real pending'); await activity('planning'); await mode(false);
  await page.locator('.bot-item[data-id="' + ids.worker + '"] .bot-select').click({position:{x:16,y:16}});
  await revealInspector(page, '#cfg-primary');
  await page.locator('#cfg-primary').click(); await until(async () => (await state()).primaryBotId === ids.worker, 'actual primary role changed'); await mode(true); await idle();
  assert.equal(await page.locator('.bot-item.active').getAttribute('data-id'), ids.worker); release('ROLE', 'OLD_PRIMARY_LATE_REPLY'); await sleep(100); await idle();
  assert.equal(runtimeErrors.length, 0); assert(!requests.some(r => r.fixtureError));
  record('实际主角色切换不会把旧主脑运行反馈带到新主脑，整个流程无页面运行错误');
})().catch(error => { failure = { message: error.message, stack: error.stack }; console.error(error.stack || error); process.exitCode = 1; }).finally(async () => {
  if (page && !page.isClosed()) { try { await snap('final'); fs.writeFileSync(path.join(output, 'brain-motion-dom.txt'), await page.locator('body').innerText()); } catch (_) {} }
  if (app) await app.close().catch(error => { if (!failure) { failure = { message: error.message }; process.exitCode = 1; } });
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  const receipt = { version: pkg.version, actualBuild, realProviders: false, environment: 'Actual Electron UI/IPC and native Chromium with owned local API fixtures; synthetic IPC used only for the named stale-event guard',
    results, passed: results.length, failed: failure ? 1 : 0, requests, effects, runtimeErrors, frameCapture, ...(failure ? { failure } : {}) };
  fs.writeFileSync(path.join(output, 'brain-motion-receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
  for (const stream of ['stdout', 'stderr']) fs.writeFileSync(path.join(output, 'brain-motion-' + stream + '.log'), logs.filter(l => l.stream === stream).map(l => l.text).join(''));
  fs.rmSync(owned, { recursive: true, force: true }); console.log(results.length + '/8 passed' + (failure ? '; failed' : ''));
});
