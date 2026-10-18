#!/usr/bin/env node
'use strict';
// Jarvis mode on the actual Electron application. Every model endpoint and file
// belongs to this test; the primary and workers use the real saved Harnesses.
const assert = require('assert/strict');
const fs = require('fs'), path = require('path'), os = require('os'), http = require('http'), crypto = require('crypto');
const { _electron } = require('playwright-core');
const { Config } = require('../src/config');
const { fingerprint } = require('../scripts/build-manifest');
const root = path.resolve(__dirname, '..'), expectedPackage = require('../package.json');
const selected = process.env.OPENBOT_E2E_APP && path.resolve(process.env.OPENBOT_E2E_APP);
const executable = selected && (selected.endsWith('.app') ? path.join(selected, 'Contents/MacOS/OpenBot') : selected);
const output = process.env.OPENBOT_E2E_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-jarvis-evidence-'));
const owned = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-jarvis-owned-')), dir = path.join(owned, 'userdata');
const ids = { brain: 'jarvis_brain', alpha: 'jarvis_alpha', beta: 'jarvis_beta', idle: 'jarvis_idle' };
const keys = { brain: 'OWNED_JARVIS_BRAIN_KEY', alpha: 'OWNED_JARVIS_ALPHA_KEY', beta: 'OWNED_JARVIS_BETA_KEY' };
const models = { brain: 'owned-jarvis-brain', alpha: 'owned-jarvis-alpha', beta: 'owned-jarvis-beta', next: 'owned-jarvis-alpha-next' };
const results = [], requests = [], logs = [], runtimeErrors = [], snapshots = [], launches = [];
const held = new Map(), rootSteps = new Map();
let app, page, actualBuild, origin, failure = null, retainedFixture = null, launchCount = 0, hiddenSteps = 0, blankRequests = 0;
fs.mkdirSync(output, { recursive: true }); fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const read = name => fs.existsSync(path.join(dir, name)) ? JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) : {};
const write = (name, value) => fs.writeFileSync(path.join(dir, name), JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
const record = (name, detail = {}) => { results.push({ name, ok: true, ...detail }); console.log('PASS | ' + name); };
async function until(fn, label, ms = 20000) { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return; await sleep(50); } throw Error('Timeout: ' + label); }
function makeBot(id, name, role, profile, harness) {
  return { id, name, persona: role, providerId: profile, model: '', temperature: 0.2, harness, toolsEnabled: false, agent: null,
    avatar: id === ids.brain ? 'orbit' : id === ids.alpha ? 'sprout' : 'spark', color: id === ids.alpha ? '#72b98d' : '#7aa2f7',
    messages: [{ id: 'private_' + id, role: 'user', text: 'PRIVATE_HISTORY_' + id, ts: 1 }],
    summary: { text: 'SUMMARY_' + id, upTo: 1 }, files: [], skills: [], channels: {},
    memory: { profile: 'MEMORY_' + id, journal: [] } };
}
function fixture() {
  const config = new Config(dir);
  for (const name of ['brain', 'alpha', 'beta']) assert(config.upsertProfile({ id: 'owned_' + name, name: 'Owned ' + name,
    baseUrl: origin + '/' + name + '/v1', apiKey: keys[name], model: models[name] }).ok);
  assert(config.selectProfile('owned_brain').ok);
  write('bots.json', { version: 6, activeId: ids.alpha, primaryBotId: ids.brain, orgMinimal: false,
    showProgress: true, showToolDetails: false, configOpen: false,
    bots: [makeBot(ids.brain, '超级大脑', 'ROLE_BRAIN_COORDINATOR', 'owned_brain', 'pi'),
      makeBot(ids.alpha, '分析 Bot', 'ROLE_ALPHA_ANALYST', 'owned_alpha', 'pi'),
      makeBot(ids.beta, '写作 Bot', 'ROLE_BETA_WRITER', 'owned_beta', 'legacy'),
      makeBot(ids.idle, '待命 Bot', 'ROLE_IDLE', 'owned_beta', 'pi')], shared: { files: [], skills: [] } });
}
function json(res, value, status = 200) { if (!res.destroyed) { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); } }
function complete(res, model, text, calls) { json(res, { model, choices: [{ message: { role: 'assistant', content: text || null,
  ...(calls ? { tool_calls: calls } : {}) }, finish_reason: calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 } }); }
function call(id, name, args) { return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } }; }
function toolResults(body, name) {
  const names = new Map(body.messages.filter(m => m.role === 'assistant').flatMap(m => m.tool_calls || []).map(c => [c.id, c.function.name]));
  return body.messages.filter(m => m.role === 'tool' && names.get(m.tool_call_id) === name).map(m => JSON.parse(m.content));
}
function finish(label, text) {
  const value = held.get(label); assert(value, 'Owned held request exists: ' + label); value.entry.finished = true;
  if (value.body.stream) { value.res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: null }] }) + '\n\n'); value.res.end('data: [DONE]\n\n'); }
  else complete(value.res, value.body.model, text);
}
const server = http.createServer(async (req, res) => {
  if (req.url === '/blank') { blankRequests++; res.writeHead(200); res.end('<title>Owned blank</title>'); return; }
  const entry = { at: Date.now(), url: req.url, method: req.method }; requests.push(entry);
  res.on('close', () => { entry.closed = true; entry.closedBeforeFinish = !entry.finished; });
  try {
    const name = req.url.match(/^\/(brain|alpha|beta)\/v1\/chat\/completions$/)?.[1]; assert(name, 'Owned API path required');
    assert.equal(req.method, 'POST'); assert.equal(req.headers.authorization, 'Bearer ' + keys[name]);
    let raw = ''; for await (const chunk of req) raw += chunk; const body = JSON.parse(raw);
    const text = body.messages.filter(m => m.role === 'user').map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n');
    Object.assign(entry, { name, model: body.model, temperature: body.temperature, stream: !!body.stream, toolCount: (body.tools || []).length,
      ownRole: text.includes(name === 'alpha' ? 'ROLE_ALPHA_ANALYST' : name === 'beta' ? 'ROLE_BETA_WRITER' : 'ROLE_BRAIN_COORDINATOR'),
      otherMemory: text.includes(name === 'alpha' ? 'MEMORY_' + ids.beta : 'MEMORY_' + ids.alpha),
      privateHistory: text.includes('PRIVATE_HISTORY_' + ids.alpha) || text.includes('PRIVATE_HISTORY_' + ids.beta) });
    assert.equal(body.model, models[name]); assert.equal(body.temperature, 0.2);
    if (body.stream) {
      assert.equal(name, 'alpha'); assert(text.includes('JARVIS_BACKGROUND')); entry.label = 'BACKGROUND';
      res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.flushHeaders();
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'BACKGROUND_STARTED ' }, finish_reason: null }] }) + '\n\n');
      held.set('BACKGROUND', { entry, res, body }); return;
    }
    if (name === 'alpha' && text.includes('JARVIS_HIDDEN_APPROVAL')) {
      entry.label = 'HIDDEN_APPROVAL'; entry.step = ++hiddenSteps;
      if (hiddenSteps === 1) return complete(res, body.model, null, [call('hidden_screen', 'screen_open', { botId: ids.alpha, url: origin + '/blank' })]);
      assert.equal(hiddenSteps, 2); assert(toolResults(body, 'screen_open').some(r => !r.ok));
      return complete(res, body.model, 'HIDDEN_APPROVAL_DECLINED');
    }
    if (name !== 'brain') {
      const label = text.match(/JARVIS_(SUCCESS_ALPHA|SUCCESS_BETA|STOP_CHILD|UNRELATED|DRAWER|CONFIG_FIRST|CONFIG_SECOND|RESTART_FIRST|RESTART_SECOND)/)?.[1];
      assert(label, 'Owned worker task required'); assert.equal(entry.toolCount, 0, 'API delegation never supplies tools');
      assert(entry.ownRole && !entry.otherMemory && !entry.privateHistory, 'Worker gets its own role/memory and bounded task book only');
      entry.label = label; held.set(label, { entry, res, body }); return;
    }
    // The real primary retains earlier user turns. Route by the latest owned
    // scenario instead of mistaking a previous SUCCESS turn for this CANCEL.
    const label = [...text.matchAll(/JARVIS_(SUCCESS|CANCEL)\b/g)].at(-1)?.[1]; assert(label, 'Owned primary scenario required');
    const step = (rootSteps.get(label) || 0) + 1; rootSteps.set(label, step); Object.assign(entry, { label, step });
    assert(entry.toolCount > 0); entry.modePrompt = body.messages.some(m => m.role === 'system' && /贾维斯|Jarvis|组织协调/.test(String(m.content))); assert(entry.modePrompt);
    if (label === 'SUCCESS') {
      if (step === 1) return complete(res, body.model, null, [call('success_list', 'bots_list', {})]);
      if (step === 2) {
        const bots = toolResults(body, 'bots_list').find(r => r.ok)?.data; assert(Array.isArray(bots) && bots.some(b => b.id === ids.alpha) && bots.some(b => b.id === ids.beta));
        return complete(res, body.model, null, [call('success_alpha', 'tasks_dispatch', { botId: ids.alpha, title: '方案分析', instruction: 'JARVIS_SUCCESS_ALPHA 只返回 ALPHA_REAL_RESULT。' }),
          call('success_beta', 'tasks_dispatch', { botId: ids.beta, title: '方案写作', instruction: 'JARVIS_SUCCESS_BETA 只返回 BETA_REAL_RESULT。' })]);
      }
      if (step === 3) {
        const tasks = toolResults(body, 'tasks_dispatch').filter(r => r.ok).map(r => r.data); assert.equal(tasks.length, 2);
        return complete(res, body.model, null, tasks.map((task, index) => call('success_wait_' + index, 'tasks_wait', { taskId: task.id, timeoutMs: 30000 })));
      }
      assert.equal(step, 4); const waited = toolResults(body, 'tasks_wait').filter(r => r.ok).map(r => r.data);
      assert.equal(waited.length, 2); assert(waited.every(t => t.status === 'done'));
      assert(waited.some(t => t.conclusion.includes('ALPHA_REAL_RESULT')) && waited.some(t => t.conclusion.includes('BETA_REAL_RESULT')));
      return complete(res, body.model, 'JARVIS_SUCCESS_SUMMARY ALPHA_REAL_RESULT + BETA_REAL_RESULT');
    }
    if (step === 1) return complete(res, body.model, null, [call('cancel_child', 'tasks_dispatch', { botId: ids.alpha, title: '本轮可停止任务', instruction: 'JARVIS_STOP_CHILD 等待输出。' })]);
    assert.equal(step, 2); const task = toolResults(body, 'tasks_dispatch').find(r => r.ok)?.data; assert(task?.id);
    return complete(res, body.model, null, [call('cancel_wait', 'tasks_wait', { taskId: task.id, timeoutMs: 30000 })]);
  } catch (error) { entry.error = error.message; if (!res.headersSent) json(res, { error: { message: 'Owned Jarvis fixture: ' + error.message } }, 503); else res.end(); }
});
async function inspectBuild() {
  const sourceIdentity = fingerprint();
  const actual = await app.evaluate(({ app }) => {
    const load = process.getBuiltinModule('module').createRequire(app.getAppPath() + '/package.json');
    const fs = load('fs'), path = load('path'), crypto = load('crypto'), files = {};
    const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
    const visit = name => { const file = path.join(app.getAppPath(), name); if (fs.statSync(file).isDirectory()) fs.readdirSync(file).sort().forEach(child => visit(name + '/' + child)); else files[name] = hash(fs.readFileSync(file)); };
    ['main.js', 'preload.js', 'LICENSE', 'THIRD_PARTY_LICENSES.txt', 'src', 'renderer'].forEach(visit);
    const file = path.join(app.getAppPath(), 'build-info.json'), build = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null, pkg = load(app.getAppPath() + '/package.json');
    return { version: app.getVersion(), packaged: app.isPackaged, executablePath: process.execPath, appPath: app.getAppPath(), userData: app.getPath('userData'),
      runtimeSha256: hash(JSON.stringify(files)), packageIdentity: { name: pkg.name, version: pkg.version, main: pkg.main, dependencies: pkg.dependencies },
      buildInfoVersion: build?.version || null, sourceSha256: build?.sourceSha256 || null };
  });
  assert.equal(actual.version, expectedPackage.version); assert.equal(actual.userData, dir);
  assert.deepEqual(actual.packageIdentity, { name: expectedPackage.name, version: expectedPackage.version, main: expectedPackage.main, dependencies: expectedPackage.dependencies });
  assert.equal(actual.runtimeSha256, sha(JSON.stringify(Object.fromEntries(Object.entries(sourceIdentity.files).filter(([name]) => !['package.json', 'package-lock.json'].includes(name))))));
  if (executable) { assert(actual.packaged); assert.equal(fs.realpathSync(actual.executablePath), fs.realpathSync(executable)); assert(actual.appPath.endsWith('app.asar'));
    assert.equal(actual.buildInfoVersion, expectedPackage.version); assert.equal(actual.sourceSha256, sourceIdentity.sourceSha256); actual.asarSha256 = sha(fs.readFileSync(actual.appPath));
    if (process.env.OPENBOT_E2E_ASAR_SHA256) assert.equal(actual.asarSha256, process.env.OPENBOT_E2E_ASAR_SHA256);
  } else { assert(!actual.packaged); actual.sourceSha256 = sourceIdentity.sourceSha256; }
  return { ...actual, candidateSource: !actual.packaged, versionMeaning: actual.packaged ? 'Final packaged App runtime, source and ASAR verified' : 'Source Electron acceptance only' };
}
async function installObservers() {
  await page.evaluate(() => { window.__jarvisEvents = []; window.__jarvisApprovals = [];
    for (const [method, kind] of [['onDelta', 'delta'], ['onDone', 'done'], ['onError', 'error']]) window.grokbot[method](event => window.__jarvisEvents.push({ ...event, eventKind: event.kind || null, kind }));
    window.grokbot.onToolApproval(event => window.__jarvisApprovals.push(event)); });
}
async function reload() {
  await page.reload(); await page.locator('.bot-item').first().waitFor();
  await installObservers(); await sleep(350);
}
async function launch() {
  const env = { ...process.env, OPENBOT_USERDATA: dir, OPENBOT_AGENT_ENGINE: 'pi' };
  for (const key of Object.keys(env)) if (/^(ELECTRON_RUN_AS_NODE|NODE_OPTIONS|GROKBOT_USERDATA|OPENBOT_LIVE_PROVIDERS_FILE)$|(?:API_KEY|API_BASE|BASE_URL)$/.test(key)) delete env[key];
  app = await _electron.launch({ executablePath: executable || require('electron'), args: executable ? [] : [root], cwd: root, env, timeout: 25000 });
  const launch = ++launchCount; for (const [stream, pipe] of [['stdout', app.process().stdout], ['stderr', app.process().stderr]]) if (pipe) pipe.on('data', chunk => logs.push({ launch, stream, text: String(chunk) }));
  page = await app.firstWindow(); page.on('pageerror', error => runtimeErrors.push({ launch, message: error.message })); await page.locator('.bot-item').first().waitFor();
  const build = await inspectBuild(); if (actualBuild) assert.deepEqual(build, actualBuild); else actualBuild = build;
  await installObservers();
  launches.push({ launch, pid: app.process().pid, sourceSha256: build.sourceSha256, asarSha256: build.asarSha256 || null }); await sleep(350);
}
async function closeDrawer() { if (await page.locator('#org-close').isVisible()) await page.locator('#org-close').click(); }
async function openDrawer(tab) { if (!await page.locator('#org-close').isVisible()) await page.locator('#btn-organize').click(); if (tab) await page.locator('[data-org-tab="' + tab + '"]').click(); }
async function mode(enabled) { await openDrawer(); await page.locator('#org-minimal').setChecked(enabled); await closeDrawer(); await until(async () => (await page.evaluate(() => window.grokbot.loadState())).orgMinimal === enabled, 'mode persisted'); }
async function active() { return page.locator('.bot-item.active').getAttribute('data-id'); }
async function state() { return page.evaluate(() => window.grokbot.loadState()); }
async function tasks() { return (await page.evaluate(() => window.grokbot.listTasks())).tasks; }
async function task(id) { return (await tasks()).find(t => t.id === id); }
async function snapshot(label) { const value = { label, state: await state(), tasks: await tasks(), audit: await page.evaluate(() => window.grokbot.auditList()), requests: JSON.parse(JSON.stringify(requests)) };
  snapshots.push({ label, botIds: value.state.bots.map(b => b.id), primaryBotId: value.state.primaryBotId, orgMinimal: value.state.orgMinimal }); fs.writeFileSync(path.join(output, 'jarvis-' + label + '.json'), JSON.stringify(value, null, 2)); return value; }
async function send(id, text) { const item = page.locator('.bot-item[data-id="' + id + '"]'); await item.click(); await page.locator('#btn-send:not(.stop)').waitFor(); await page.locator('#chat-input').fill(text); await page.locator('#btn-send').click(); }
async function configOpen() { if (!await page.locator('#cfg-tools-enabled').isVisible()) { await page.locator('#btn-more').click(); await page.locator('#toggle-config').click(); } }
async function configForBot(id) {
  const sidebar = page.locator('.bot-item[data-id="' + id + '"]');
  if (!await sidebar.count()) {
    await openDrawer('bots'); await page.locator('[data-org-bot-open="' + id + '"]').click();
    await until(async () => (await state()).orgMinimal === false, 'explicit settings target opens worker conversation');
  } else await sidebar.click();
  assert.equal(await active(), id); await configOpen();
}
async function setTools(id, enabled) {
  await configForBot(id); await page.locator('#cfg-tools-enabled').setChecked(enabled);
  await until(async () => (await state()).bots.find(b => b.id === id).toolsEnabled === enabled, 'actual tools setting saved for ' + id);
}
async function setModel(id, model) {
  await configForBot(id); await page.locator('#cfg-model').selectOption('custom');
  await page.locator('#cfg-model-custom').fill(model);
  await until(async () => (await state()).bots.find(b => b.id === id).model === model, 'actual model setting saved for ' + id);
}
async function setProgress(enabled) {
  await page.locator('#btn-settings').click(); await page.locator('#set-show-progress').setChecked(enabled); await page.locator('#set-close').click();
  await until(async () => (await state()).showProgress === enabled, 'actual display preference saved');
}
async function dispatch(botId, title, instruction) { const r = await page.evaluate(req => window.grokbot.dispatchTask(req), { botId, title, instruction }); assert(r.ok, JSON.stringify(r)); return r.task; }
async function approveDispatches(expected, allowedTargets) {
  for (let n = 0; n < expected; n++) { const button = page.locator('[data-approval-allow]').first(); await button.waitFor(); const id = await button.getAttribute('data-approval-allow');
    const requests = await page.evaluate(() => window.__jarvisApprovals || []), approval = requests.find(r => r.id === id);
    assert(approval && approval.name === 'tasks_dispatch' && approval.botId === ids.brain && approval.runId && allowedTargets.includes(approval.args.botId), 'Only the actual primary\'s owned child assignment is allowed'); await button.click(); }
}
(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); origin = 'http://127.0.0.1:' + server.address().port; fixture(); await launch();
  const original = await state(); assert.equal(requests.length, 0); assert.equal(await page.locator('.bot-item').count(), 4);
  record('实际App版本、独立数据、运行文件和ASAR身份一致');

  await send(ids.alpha, 'JARVIS_BACKGROUND'); await until(() => held.has('BACKGROUND'), 'background real stream starts');
  await mode(true); assert.equal(await page.locator('.bot-item').count(), 1); assert.equal(await active(), ids.brain);
  assert(!(await state()).bots.find(b => b.id === ids.brain).toolsEnabled, 'Display mode never grants tools'); assert(!held.get('BACKGROUND').entry.closed);
  await mode(false); assert.equal(await active(), ids.alpha); assert.equal(await page.locator('.bot-item').count(), 4);
  await mode(true); finish('BACKGROUND', 'BACKGROUND_COMPLETED'); await until(async () => (await state()).bots.find(b => b.id === ids.alpha).messages.some(m => m.text.includes('BACKGROUND_COMPLETED')), 'hidden worker reply saves');
  assert.deepEqual((await state()).bots.map(b => b.id), original.bots.map(b => b.id)); assert((await state()).bots.every(b => b.messages.some(m => m.id === 'private_' + b.id)));
  record('模式只展示主脑且不授权、不重建Bot，退出恢复原会话，隐藏worker流式工作继续并正确保存');

  await reload(); await page.locator('.bot-item[data-id="' + ids.brain + '"]').waitFor(); assert.equal(await page.locator('.bot-item').count(), 1); assert.equal(await active(), ids.brain);
  assert((await page.evaluate(id => window.grokbot.primarySet(id), ids.beta)).ok); await until(() => page.locator('.bot-item[data-id="' + ids.beta + '"]').count(), 'primary change follows');
  assert.equal(await page.locator('.bot-item').count(), 1); assert((await page.evaluate(id => window.grokbot.primarySet(id), ids.brain)).ok);
  await until(() => page.locator('.bot-item[data-id="' + ids.brain + '"]').count(), 'primary restored');
  await mode(false); assert.equal(await active(), ids.alpha); await mode(true);
  record('模式和返回目标跨页面恢复，切换主Bot始终跟随真实主身份，不显示隐藏worker');

  await mode(false); await setTools(ids.alpha, true);
  await send(ids.alpha, 'JARVIS_HIDDEN_APPROVAL'); await page.locator('[data-approval-deny]').first().waitFor(); await mode(true);
  await page.locator('[data-approval-deny]').first().waitFor(); assert((await page.locator('#messages').innerText()).includes('分析 Bot'), 'Hidden approval identifies actual worker');
  assert.equal(await page.locator('[data-approval-deny]').first().getAttribute('data-approval-bot'), ids.alpha);
  await page.locator('[data-approval-deny]').first().click(); await until(async () => (await state()).bots.find(b => b.id === ids.alpha).messages.some(m => m.text.includes('HIDDEN_APPROVAL_DECLINED')), 'hidden worker denial settles');
  assert.equal(blankRequests, 0); const denied = (await page.evaluate(() => window.grokbot.auditList())).events.find(e => e.type === 'approval' && e.botId === ids.alpha && e.decision === 'denied'); assert(denied);
  await setTools(ids.alpha, false); await mode(true); await setTools(ids.brain, true);
  record('隐藏worker审批汇入主脑且保留真实来源，拒绝后没有浏览器副作用；主脑工具需显式开启');

  await send(ids.brain, 'JARVIS_SUCCESS 请按职责把方案分析和写作交给两个已有Bot，等真实结果再汇总。');
  await approveDispatches(2, [ids.alpha, ids.beta]); await until(() => held.has('SUCCESS_ALPHA') && held.has('SUCCESS_BETA'), 'both real API workers start');
  const running = (await tasks()).filter(t => t.delegatorBotId === ids.brain); assert.equal(running.length, 2); assert(running.every(t => t.status === 'running'));
  finish('SUCCESS_ALPHA', 'ALPHA_REAL_RESULT'); finish('SUCCESS_BETA', 'BETA_REAL_RESULT');
  await until(async () => (await state()).bots.find(b => b.id === ids.brain).messages.some(m => m.text.includes('JARVIS_SUCCESS_SUMMARY')), 'actual main summary after both waits');
  const success = await snapshot('success'); const mainRun = success.audit.runs.find(r => r.botId === ids.brain && r.status === 'done'); assert(mainRun);
  for (const [id, harness, model, label] of [[ids.alpha, 'pi', models.alpha, 'SUCCESS_ALPHA'], [ids.beta, 'legacy', models.beta, 'SUCCESS_BETA']]) {
    const t = success.tasks.find(t => t.botId === id && t.delegatorBotId === ids.brain); assert(t && t.status === 'done' && t.executorKind === 'api');
    assert.equal(t.harness, harness); assert.equal(t.model, model); assert.equal(t.dispatchSource, 'bot'); assert.equal(t.parentRunId, mainRun.id); assert(t.dispatchApprovalId);
    const approved = (await page.evaluate(() => window.__jarvisApprovals)).find(a => a.id === t.dispatchApprovalId);
    assert(approved && approved.botId === ids.brain && approved.runId === mainRun.id && approved.args.botId === id);
    const run = success.audit.runs.find(r => r.taskId === t.id); assert(run && run.status === 'done' && run.engine === harness);
    const req = requests.find(r => r.label === label); assert(req && req.toolCount === 0 && req.ownRole && !req.otherMemory && !req.privateHistory);
  }
  record('主脑真实列Bot、逐项授权派单并等待，两子Bot按各自连接/模型/Pi或legacy执行，最后给出一条真实汇总');

  for (const id of [ids.alpha, ids.beta]) {
    const bot = success.state.bots.find(b => b.id === id), t = success.tasks.find(t => t.botId === id && t.delegatorBotId === ids.brain);
    assert.equal(bot.messages.filter(m => m.taskId === t.id && m.taskResultSaved).length, 1); assert.equal(bot.memory.journal.filter(m => m.taskId === t.id).length, 1);
    assert(bot.files.some(f => f.taskId === t.id));
  }
  await openDrawer('tasks'); await page.locator('[data-task-view="graph"]').click();
  await until(() => page.locator('[data-graph-relation]').count().then(n => n === 2), 'actual source arrows');
  const arrows = await page.locator('[data-graph-relation]').evaluateAll(els => els.map(e => ({ from: e.dataset.graphSource, to: e.dataset.graphTarget })));
  assert(arrows.every(a => a.from === 'bot:' + ids.brain || a.from === ids.brain)); assert(arrows.some(a => a.to.endsWith(ids.alpha)) && arrows.some(a => a.to.endsWith(ids.beta)));
  assert.equal(await active(), ids.brain); await page.locator('[data-org-tab="screens"]').click(); assert.equal(await active(), ids.brain);
  await page.locator('[data-org-tab="bots"]').click(); await page.locator('[data-org-bot-open="' + ids.alpha + '"]').click();
  await until(async () => (await state()).orgMinimal === false, 'explicit worker chat persists mode exit'); assert.equal(await active(), ids.alpha); await mode(true);
  record('委派来源、结果文件与记忆真实持久，头像箭头和屏幕可展开；明确查看worker会话才退出主脑模式');

  const unrelated = await dispatch(ids.beta, '独立任务', 'JARVIS_UNRELATED 不属于下一轮主脑工作。'); await until(() => held.has('UNRELATED'), 'unrelated API task starts');
  await send(ids.brain, 'JARVIS_CANCEL 派出一项可停止的分析工作，等它完成。'); await approveDispatches(1, [ids.alpha]);
  await until(() => held.has('STOP_CHILD'), 'owned child starts'); const child = (await tasks()).find(t => t.botId === ids.alpha && t.status === 'running'); assert(child?.parentRunId);
  await page.locator('#btn-send').click(); await until(async () => (await task(child.id)).status === 'canceled' && held.get('STOP_CHILD').entry.closed, 'primary stop cancels own child');
  assert.equal((await task(unrelated.id)).status, 'running'); assert(!held.get('UNRELATED').entry.closed); finish('UNRELATED', 'UNRELATED_COMPLETED');
  await until(async () => (await task(unrelated.id)).status === 'done', 'independent task continues');
  record('停止主脑本轮只取消它实际派出的子任务，不取消其他独立任务');

  const drawerTask = await dispatch(ids.beta, '低进度偏好停止', 'JARVIS_DRAWER 等待明确停止。'); await until(() => held.has('DRAWER'), 'drawer task starts');
  await setProgress(false); await openDrawer('tasks'); await page.locator('[data-task-view="list"]').click();
  const cancel = page.locator('[data-task-cancel-drawer="' + drawerTask.id + '"]'); await cancel.waitFor(); await cancel.click();
  await until(async () => (await task(drawerTask.id)).status === 'canceled' && held.get('DRAWER').entry.closed, 'drawer cancels actual task');
  await closeDrawer(); assert.equal(await active(), ids.brain);
  record('关闭进度显示后仍可展开任务并停止真实worker，主聊天保持主脑');

  const first = await dispatch(ids.alpha, '固定模型先运行', 'JARVIS_CONFIG_FIRST 只返回配置验证。'); await until(() => held.has('CONFIG_FIRST'), 'first config task runs');
  const queued = await dispatch(ids.alpha, '旧配置等待派发', 'JARVIS_CONFIG_SECOND 不能换模型执行。'); assert.equal((await task(queued.id)).status, 'queued');
  await setModel(ids.alpha, models.next); await mode(true); finish('CONFIG_FIRST', 'CONFIG_FIRST_COMPLETED');
  await until(async () => (await task(first.id)).status === 'done' && (await task(queued.id)).status === 'failed', 'queued old config fails');
  assert(!(requests.some(r => r.label === 'CONFIG_SECOND'))); assert.match((await task(queued.id)).error, /配置.*变化/);
  const privateTasks = fs.readFileSync(path.join(dir, 'tasks.json'), 'utf8'); assert(Object.values(keys).every(k => !privateTasks.includes(k))); assert(!privateTasks.includes(origin));
  await setModel(ids.alpha, models.alpha); await mode(true);
  record('排队期间修改Bot配置会明确失败而不静默改道，已开始任务固定原模型，任务记录不含Key或原始地址');

  const restartFirst = await dispatch(ids.beta, '退出中断运行', 'JARVIS_RESTART_FIRST 等待退出。'); await until(() => held.has('RESTART_FIRST'), 'restart running task starts');
  const restartQueued = await dispatch(ids.beta, '退出中断排队', 'JARVIS_RESTART_SECOND 不得自动重放。'); assert.equal((await task(restartQueued.id)).status, 'queued');
  const before = await snapshot('before-restart'), requestCount = requests.length; await app.close(); app = null; page = null; await launch(); await sleep(400);
  const after = await snapshot('cold-restart'); assert.equal(requests.length, requestCount); assert.equal(after.state.orgMinimal, true); assert.equal(await page.locator('.bot-item').count(), 1); assert.equal(await active(), ids.brain);
  assert.deepEqual(after.state.bots.map(b => b.id), before.state.bots.map(b => b.id));
  assert.equal(after.tasks.find(t => t.id === restartFirst.id).status, 'interrupted'); assert.equal(after.tasks.find(t => t.id === restartQueued.id).status, 'interrupted');
  for (const t of success.tasks) { const saved = after.tasks.find(v => v.id === t.id); assert(saved && saved.status === 'done' && saved.parentRunId === t.parentRunId); }
  assert.equal(runtimeErrors.length, 0); record('冷启动保留主脑模式、身份、来源和交付，运行及排队工作如实中断，不重放请求');
})().catch(error => { failure = { message: error.message, stack: error.stack }; console.error(error.stack || error); process.exitCode = 1; }).finally(async () => {
  if (page && !page.isClosed()) { try { await snapshot('final-live'); fs.writeFileSync(path.join(output, 'jarvis-dom.txt'), await page.locator('body').innerText()); } catch (_) {} }
  if (app) await app.close().catch(error => { if (!failure) { failure = { message: 'Cleanup: ' + error.message }; process.exitCode = 1; } });
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  if (!failure && results.length === 10 && process.env.OPENBOT_E2E_FIXTURE_OUT) {
    try {
      retainedFixture = path.resolve(process.env.OPENBOT_E2E_FIXTURE_OUT);
      fs.mkdirSync(path.dirname(retainedFixture), { recursive: true }); fs.mkdirSync(retainedFixture);
      // Only synthetic local profiles and genuine acceptance artifacts. No
      // browser cache, external credentials, or running endpoints are retained.
      for (const name of ['bots.json', 'tasks.json', 'tool-history.json', 'action-tasks.json', 'execution-host.json', 'config.json', 'spaces']) {
        const source = path.join(dir, name); if (fs.existsSync(source)) fs.cpSync(source, path.join(retainedFixture, name), { recursive: true });
      }
    } catch (error) { failure = { message: 'Owned fixture retention: ' + error.message }; process.exitCode = 1; }
  }
  const receipt = { ok: !failure && results.length === 10, version: expectedPackage.version, generatedAt: new Date().toISOString(), actualBuild,
    selectedExecutable: executable || null, userDataIsolated: true, realProviders: false, productionSourceModified: false,
    environment: 'Actual Electron UI + native IPC + real Pi/legacy Harnesses, TaskBoard and owned model HTTP endpoints',
    results, passed: results.length, failed: failure ? 1 : 0, requests, runtimeErrors, launches, snapshots, blankRequests,
    retainedFixture, fixtureEndpointsClosed: true, ...(failure ? { failure } : {}) };
  fs.writeFileSync(path.join(output, 'jarvis-receipt.json'), JSON.stringify(receipt, null, 2));
  for (const stream of ['stdout', 'stderr']) fs.writeFileSync(path.join(output, 'jarvis-' + stream + '.log'), logs.filter(e => e.stream === stream).map(e => e.text).join(''));
  fs.writeFileSync(path.join(output, 'jarvis-native-log.json'), JSON.stringify(logs, null, 2)); console.log(results.length + '/10 passed' + (failure ? '; failed' : ''));
  fs.rmSync(owned, { recursive: true, force: true });
});
