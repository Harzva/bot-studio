#!/usr/bin/env node
'use strict';
// Real source or explicitly owned packaged Electron/preload/IPC/host/persistence. Only the model HTTP server
// and native provider executables are owned deterministic protocol fixtures.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { _electron } = require('playwright-core');
const root = path.resolve(__dirname, '..');
const candidate = process.env.OPENBOT_E2E_APP ? fs.realpathSync(process.env.OPENBOT_E2E_APP) : null;

const output = path.resolve(process.env.OPENBOT_E2E_OUT || path.join(root, '../native-mainline-evidence/20261021-unified-executors/host-smoke'));
const {validateConsolidatedCandidate}=require('./consolidation-candidate-helper');
if (candidate && !validateConsolidatedCandidate(process.env.OPENBOT_E2E_APP,output,root)) {
  const relative = path.relative(fs.realpathSync(os.tmpdir()), candidate);
  assert(/^openbot-build\.[A-Za-z0-9]+\/output\/OpenBot-darwin-arm64\/OpenBot\.app$/.test(relative),
    'Only a fresh owned build under the system temporary directory is permitted; never the installed App');
}
const owned = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-unified-ui-')));
const home = path.join(owned, 'home'), data = path.join(owned, 'data'), bins = path.join(owned, 'bin');
const codexHome = path.join(home, '.codex');
for (const folder of [home, codexHome, data, bins, output]) fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
const report = { checks: [], screenshots: [], exits: [], errors: [], requests: 0, modelCalls: [],
  evidence: (candidate ? 'owned packaged App' : 'source Electron') + ' + local model/protocol fixtures; no real account' };
let app, page, failure;
const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, title, timeout = 25000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const value = await fn(); if (value) return value; await sleep(70); }
  throw new Error('Timeout: ' + title);
}
function pass(name) { report.checks.push(name); console.log('PASS ' + name); }
const readState = () => page.evaluate(() => window.grokbot.loadState());
const inspect = () => page.evaluate(() => window.grokbot.inspectExecutor('switcher'));
async function capture(name) { await page.screenshot({ path: path.join(output, name + '.png') }); report.screenshots.push(name + '.png'); }
async function send(text) {
  await page.waitForFunction(() => /^(发送|Send)$/.test(document.querySelector('#btn-send')?.getAttribute('aria-label') || ''));
  await page.locator('#chat-input').fill(text); await page.locator('#btn-send').click();
  await until(async () => (await readState()).bots.find(b => b.id === 'switcher').messages.some(m => m.role === 'bot' && m.text.includes(text)), text);
  await until(async () => (await inspect()).state.status === 'idle', 'host idle');
  // Host persistence precedes the renderer's terminal notification. Wait for
  // the actual Send affordance so the next click cannot mean Stop instead.
  await page.waitForFunction(() => /^(发送|Send)$/.test(document.querySelector('#btn-send')?.getAttribute('aria-label') || ''));
}
async function switchTo(executorId, model) {
  const prior = await inspect();
  assert.equal(prior.ok, true, JSON.stringify(prior));
  const request = { botId: 'switcher', executorId, expectedRevision: prior.binding.revision, requestId: 'switch_' + Date.now(), ...(model ? { model } : {}) };
  const result = await page.evaluate(request => window.grokbot.switchExecutor(request), request);
  assert.equal(result.ok, true, JSON.stringify(result));
  return result;
}
const server = http.createServer(async (req, res) => {
  const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
  if (req.method === 'GET' && pathname === '/v1/models') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ object: 'list', data: [{ id: 'owned-model', object: 'model', owned_by: 'fixture' }] }));
    return;
  }
  if (req.method !== 'POST' || pathname !== '/v1/chat/completions') {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Unexpected owned fixture request' } }));
    return;
  }
  const chunks = []; for await (const chunk of req) chunks.push(chunk);
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString()); }
  catch (_) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Invalid owned fixture JSON' } }));
    return;
  }
  report.requests++;
  const user = [...body.messages].reverse().find(m => m.role === 'user');
  report.modelCalls.push({ model: body.model, text: String(user.content).slice(0, 160) });
  if (String(user.content).includes('OWNED_SLOW_')) return; // bounded by explicit stop/crash below
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ id: 'owned-' + report.requests, model: body.model, choices: [{ finish_reason: 'stop',
    message: { role: 'assistant', content: 'Owned reply: ' + user.content } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
});
async function launch({ requireChat = true } = {}) {
  if (candidate) {
    const asar = await import('@electron/asar');
    const archive = path.join(candidate, 'Contents/Resources/app.asar');
    const build = JSON.parse(asar.extractFile(archive, 'build-info.json').toString());
    assert.equal(build.sourceSha256, require('../src/build-fingerprint').fingerprint().sourceSha256,
      'Packaged source must match this exact candidate checkout');
    report.build = { sourceSha256: build.sourceSha256, uiBaseline: build.uiBaseline, app: candidate };
  }
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(?:OPENBOT_|GROKBOT_)/.test(key) || /API_KEY|API_BASE|BASE_URL|TOKEN|SECRET|PASSWORD/.test(key) ||
    ['NODE_OPTIONS','ELECTRON_RUN_AS_NODE','CODEX_HOME','CLAUDE_CONFIG_DIR','KIMI_HOME'].includes(key)) delete env[key];
  Object.assign(env, { OPENBOT_USERDATA: data, HOME: home, CODEX_HOME: codexHome, OPENBOT_CODEX_BIN: path.join(bins,'codex'), PATH: bins + ':/usr/bin:/bin',
    FAKE_AGENT_FAST: '1', FAKE_AGENT_ECHO: '1', FAKE_AGENT_ACP_CONFIG: '1', FAKE_AGENT_LOG: path.join(owned, 'native.jsonl') });
  app = await _electron.launch({ executablePath: candidate ? path.join(candidate,'Contents/MacOS/OpenBot') : require('electron'),
    args: candidate ? [] : [root], cwd: root, env, timeout: 40000 });
  app.process().stderr?.on('data', bytes => fs.appendFileSync(path.join(output,'stderr.log'), bytes));
  page = await app.firstWindow(); page.setDefaultTimeout(12000);
  await page.emulateMedia({colorScheme:null, reducedMotion:'reduce'});
  page.on('pageerror', error => report.errors.push(error.stack || error.message));
  await page.locator('#chat-input').waitFor({ state: requireChat ? 'visible' : 'attached' });
  if (!requireChat) await page.waitForFunction(() => window.grokbot && typeof window.grokbot.info === 'function');
  await (await app.browserWindow(page)).evaluate(win => win.setSize(1280, 850));
  const actual = await app.evaluate(({ app }) => ({ home: app.getPath('userData'), source: app.getAppPath(), packaged: app.isPackaged }));
  assert.deepEqual(actual, { home: data, source: candidate ? path.join(candidate,'Contents/Resources/app.asar') : root, packaged: !!candidate });
  await page.evaluate(() => { window.__executorErrors = []; window.grokbot.onError(e => window.__executorErrors.push(e)); });
}
async function abnormalExit() {
  const closing = app, child = app.process(); app = null; page = null;
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  const impl = closing._connection.toImpl(closing);
  const nodeSocket = impl._nodeConnection._transport._ws, browserSocket = impl._browserContext._browser._connection._transport._ws;
  await closing.evaluate(({ app }) => { const inspector = process.getBuiltinModule('node:inspector');
    setTimeout(() => { inspector.close(); app.exit(23); }, 400); });
  nodeSocket.terminate(); const result = await exited; browserSocket.terminate();
  assert.deepEqual(result, {code:23,signal:null}); report.exits.push({...result, expectedAbnormal:true});
  server.closeAllConnections();
}
async function startSlow(text) {
  const prior = report.requests;
  await page.waitForFunction(() => /^(发送|Send)$/.test(document.querySelector('#btn-send')?.getAttribute('aria-label') || ''));
  await page.locator('#chat-input').fill(text); await page.locator('#btn-send').click();
  await until(() => report.requests > prior, 'actual slow model request admitted');
  assert.equal((await inspect()).state.status, 'running');
}
async function close() {
  if (!app) return;
  const closing = app, child = app.process(); app = null; page = null;
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  const impl = closing._connection.toImpl(closing);
  const nodeSocket = impl._nodeConnection._transport._ws, browserSocket = impl._browserContext._browser._connection._transport._ws;
  const quit = path.join(output, 'quit-' + child.pid + '.json');
  await closing.evaluate(({ app }, file) => {
    const fs = process.getBuiltinModule('node:fs'), inspector = process.getBuiltinModule('node:inspector');
    app.on('quit', (_event, code) => fs.writeFileSync(file, JSON.stringify({ code })));
    setTimeout(() => { inspector.close(); app.quit(); }, 400);
  }, quit);
  nodeSocket.terminate(); await until(() => fs.existsSync(quit), 'normal App quit', 45000); browserSocket.terminate();
  const exit = await exited; report.exits.push(exit); assert.deepEqual(exit, { code: 0, signal: null });
}
(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  write(path.join(data,'ui-appearance.json'), {schema:1, theme:'light', language: process.env.OPENBOT_E2E_LANGUAGE || 'zh-CN'});
  write(path.join(data,'config.json'), { apiKey: 'OWNED_LOCAL_FIXTURE', baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1', model:'owned-model', profiles: [] });
  const bot = { id:'switcher', name:'接力 Bot', avatar:'orbit', color:'#5b8cff', model:'owned-model', harness:'dsh', agent:null,
    persona:'Owned fixture', providerId:'', temperature:0, toolsEnabled:false, containerEnabled:false, permissionRevision:0, settingsRevision:0,
    executionLocation:'local', channels:{telegram:{connected:false}}, messages:[], skills:[], files:[], memory:{profile:'OWNED_MEMORY',journal:[]}, summary:null };
  write(path.join(data,'bots.json'), { version:3, primaryBotId:bot.id, activeId:bot.id, bots:[bot], view:'chat', configOpen:false,
    companionMode:'quiet', shared:{files:[],skills:[]} });
  for (const id of ['kimi','codex']) fs.writeFileSync(path.join(bins,id), '#!' + process.execPath + '\nrequire(' + JSON.stringify(path.join(root,'test/fake-agent.js')) + ');\n', { mode:0o700 });
  await launch();
  assert.equal((await inspect()).binding.executorId, 'dsh');
  await send('DSH_FIRST'); pass('Actual App DSH turn durably saves host terminal and idle checkpoint');
  await switchTo('pi','owned-model'); await send('PI_SECOND'); pass('Same Bot switches to Pi Agent Core and keeps visible history');
  await switchTo('agent:kimi');
  const nativeEvents = () => fs.existsSync(path.join(owned, 'native.jsonl'))
    ? fs.readFileSync(path.join(owned, 'native.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  await page.locator('[data-executor-switch-trigger]').click();
  await page.locator('[data-executor-switch-acp-initialize]').click();
  await page.locator('[data-executor-switch-acp-model]').waitFor();
  assert.equal(nativeEvents().filter(event => event.method === 'session/prompt').length, 0);
  assert.deepEqual(await page.locator('[data-executor-switch-acp-model] option').evaluateAll(options => options.map(option => option.value)), ['', 'model-a', 'model-b']);
  await capture('00-acp-model-options');
  await page.locator('[data-executor-switch-acp-model]').selectOption('model-b');
  await page.locator('[data-executor-switch-submit]').click();
  await until(async () => (await inspect()).binding.model === 'model-b', 'negotiated model preference saved');
  await capture('00-acp-initialization-model');
  await page.locator('[data-executor-switch-close]').click();
  await send('ACP_THIRD');
  const events = nativeEvents(), prompt = events.findIndex(event => event.method === 'session/prompt');
  assert(prompt > 0 && events.slice(0, prompt).some(event => event.method === 'session/set_config_option' && event.params.value === 'model-b'));
  pass('Real UI initialization sends no prompt; negotiated model is saved and confirmed before the actual ACP task');
  const before = (await inspect()).binding;
  // WorkBuddy.app may be installed on the host, so this fixture uses a target
  // that cannot appear in any real executor catalog.
  const missing = await page.evaluate(expectedRevision => window.grokbot.switchExecutor({botId:'switcher',executorId:'agent:missing-executor-fixture',expectedRevision,requestId:'missing'}), before.revision);
  assert.equal(missing.ok,false); assert.deepEqual((await inspect()).binding,before); pass('Unavailable target leaves current binding untouched');
  await switchTo('agent:codex');
  // CLI fixture has a deterministic reply; validate through durable host state.
  await page.locator('#chat-input').fill('CLI_FOURTH'); await page.locator('#btn-send').click();
  await until(async () => (await inspect()).state.receipt?.executorId === 'agent:codex' && (await inspect()).state.status === 'idle', 'CLI finish');
  pass('CLI binding completes with independent generation and same Bot');
  await switchTo('dsh','owned-model'); await send('DSH_FIFTH');
  const final = (await readState()).bots.find(b => b.id==='switcher');
  assert.equal(final.memory.profile,'OWNED_MEMORY'); assert.equal(final.messages.filter(m=>m.role==='bot').length,5);
  assert.equal(final.messages.filter(m=>m.kind==='executor-result').length,5);
  await capture('01-five-executor-turns'); pass('Bot identity, authorized memory and five authoritative messages survive all switches');
  const ui = require('./executor-switch-ui-steps');
  await ui.run({page,app,capture,pass,inspect});
  await close(); await launch();
  assert.equal((await inspect()).state.status,'idle'); assert.equal((await readState()).bots[0].messages.filter(m=>m.kind==='executor-result').length,5);
  pass('Actual App restart preserves binding, receipts and visible history without replay');
  await startSlow('OWNED_SLOW_STOP');
  const stoppedRequests = report.requests;
  await ui.stopAndReview({page,app,capture,pass,inspect});
  assert.equal(report.requests, stoppedRequests, 'stop/review does not automatically run a turn');
  await send('AFTER_REVIEW');
  await startSlow('OWNED_SLOW_CRASH');
  await abnormalExit();
  const crashRequests = report.requests;
  await launch();
  assert.equal((await inspect()).state.status, 'unknown');
  assert.equal((await inspect()).state.reason, 'EXECUTOR_RESTART_INTERRUPTED');
  assert.equal(report.requests, crashRequests, 'App restart never replays unfinished work');
  await ui.reviewUnknown({page,capture,pass,inspect});
  assert.equal(report.requests, crashRequests, 'review never auto-runs');
  const reviewed = await inspect();
  const locked = await page.evaluate(revision => window.grokbot.switchExecutor({botId:'switcher',executorId:'dsh',model:'owned-model',
    expectedRevision:revision, requestId:'retained-dsh-lock'}), reviewed.binding.revision);
  assert.equal(locked.code, 'DSH_RUNTIME_LOCKED', JSON.stringify(locked));
  assert.deepEqual((await inspect()).binding, reviewed.binding);
  assert.equal(report.requests, crashRequests);
  await switchTo('pi','owned-model');
  await send('AFTER_CRASH_REVIEW');
  pass('Abnormal App exit retains unknown outcome and DSH lock; explicit review plus Pi selection continues without replay or deleting the lock');
  await close();
  const completedRequests = report.requests;
  const statePath = path.join(data,'bots.json');
  const intact = fs.readFileSync(statePath);
  fs.copyFileSync(statePath,statePath+'.bak'); fs.writeFileSync(statePath,'{owned-corrupt');
  await launch({ requireChat: false });
  assert.match((await page.evaluate(() => window.grokbot.info())).recoveryWarning, /bots.json/);
  const blocked = await page.evaluate(() => window.grokbot.switchExecutor({botId:'switcher', executorId:'pi', model:'owned-model', expectedRevision:0,requestId:'corrupt'}).then(r=>r,e=>({code:String(e)})));
  assert.match(blocked.code || blocked.message, /RECOVERY_REQUIRED|恢复/);
  assert.equal(fs.readFileSync(statePath,'utf8'),'{owned-corrupt');
  assert.equal(report.requests, completedRequests, 'read-only recovery must not start a task or a background model request');
  pass('Corrupt host state may show backup read-only but cannot roll back an unknown effect into runnable idle');
  await close(); fs.writeFileSync(statePath,intact);
  assert.deepEqual(report.errors, [], 'renderer page errors must stay empty');
})().catch(async error => {
  failure=error; report.failure={message:error.message,stack:error.stack}; console.error(error);
  if (page) {
    try { await capture('99-failure'); } catch (_) {}
    try { report.failureState = { executor: await inspect(), ui: await page.evaluate(() => ({
      sendButton: document.querySelector('#btn-send')?.outerHTML,
      errors: window.__executorErrors || []
    })) }; } catch (_) {}
  }
})
.finally(async () => {
  try { await close(); } catch(error) { failure ||= error; report.closeFailure=error.message; }
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  report.ok=!failure; report.ownedProfile=owned;
  write(path.join(output,'result.json'),report);
  if (!failure) { fs.rmSync(owned,{recursive:true,force:true}); report.ownedProfileRemoved=true; write(path.join(output,'result.json'),report); }
  process.exitCode=failure?1:0;
});
