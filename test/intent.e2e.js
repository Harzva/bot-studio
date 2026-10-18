#!/usr/bin/env node
'use strict';
// Real Electron intent races. Only this test's data and localhost HTTP services
// are used. Scoped IPC gates delay the actual handlers, never a fake bridge.
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { _electron } = require('playwright-core');
const { Config } = require('../src/config');
const { fingerprint } = require('../scripts/build-manifest');

const root = path.resolve(__dirname, '..'), expectedPackage = require('../package.json');
const selected = process.env.OPENBOT_E2E_APP && path.resolve(process.env.OPENBOT_E2E_APP);
const executable = selected && (selected.endsWith('.app') ? path.join(selected, 'Contents/MacOS/OpenBot') : selected);
const output = process.env.OPENBOT_E2E_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-intent-evidence-'));
const owned = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-intent-owned-')), dir = path.join(owned, 'userdata');
const key = 'OWNED_INTENT_API_KEY_ONLY', profile = 'owned-intent-profile';
const ids = { ui: 'intent_ui', fallback: 'intent_fallback', override: 'intent_override', invalid: 'intent_invalid',
  tools: 'intent_tools', unbind: 'intent_unbind', latest: 'intent_latest', deleted: 'intent_deleted', quit: 'intent_quit' };
const models = { profile: 'owned-profile-model', ui: 'owned-ui-model', override: 'owned-override-model', next: 'owned-tool-next-model' };
const tokenNames = ['unbind', 'latestOld', 'latestNew', 'deleted', 'quit'];
const tokens = Object.fromEntries(tokenNames.map((name, index) => [name, String(610000 + index) + ':' + ('owned_' + name + '_').padEnd(35, 'A')]));
const results = [], requests = [], telegramRequests = [], nativeLogs = [], runtimeErrors = [], checkpoints = [], launches = [];
const streams = new Map(), telegramHolds = new Map();
let app, page, actualBuild, origin, failure = null, launchCount = 0, toolStep = 0;
fs.mkdirSync(output, { recursive: true }); fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const record = (name, detail = {}) => { results.push({ name, ok: true, ...detail }); console.log('PASS | ' + name); };
const write = (name, value) => fs.writeFileSync(path.join(dir, name), JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
const read = name => fs.existsSync(path.join(dir, name)) ? JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) : {};
async function until(fn, label, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (await fn()) return; await sleep(50); }
  throw new Error('Timeout: ' + label);
}
function bot(id, model, toolsEnabled = false) {
  return { id, name: '意图验收 ' + id.replace('intent_', ''), avatar: toolsEnabled ? 'orbit' : 'sprout', color: '#7aa2f7',
    model, providerId: profile, temperature: 0.37, toolsEnabled, harness: 'pi', persona: 'Owned intent acceptance',
    agent: null, messages: [], files: [], skills: [], memory: { profile: '', journal: [] }, channels: {} };
}
function fixture() {
  const config = new Config(dir);
  assert(config.upsertProfile({ id: profile, name: '自有意图验收连接', baseUrl: origin + '/v1', apiKey: key, model: models.profile }).ok);
  assert(config.selectProfile(profile).ok); assert(config.set({ telegramApiBase: origin }).ok);
  write('bots.json', { version: 6, activeId: ids.ui, primaryBotId: ids.tools, configOpen: false,
    showProgress: true, showToolDetails: false, bots: Object.entries(ids).map(([name, id]) =>
      bot(id, name === 'fallback' || name === 'tools' ? '' : name === 'invalid' ? 'custom' : name === 'override' ? models.override : models.ui, name === 'tools')),
    shared: { files: [], skills: [] } });
}
function json(res, value, status = 200) {
  if (res.destroyed) return;
  res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value));
}
function completion(res, model, text, calls) {
  json(res, { model, choices: [{ message: { role: 'assistant', content: text || null, ...(calls ? { tool_calls: calls } : {}) },
    finish_reason: calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } });
}
function delta(res, text) {
  if (!res.destroyed) res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: text }, finish_reason: null }] }) + '\n\n');
}
function finishStream(label) {
  const value = streams.get(label); assert(value, 'Owned stream exists: ' + label);
  delta(value.res, '_COMPLETED'); value.res.end('data: [DONE]\n\n'); value.entry.finished = true;
}
function releaseTelegram(name) {
  const value = telegramHolds.get(name); assert(value, 'Owned Telegram hold exists: ' + name);
  value.entry.responseReleased = true;
  json(value.res, { ok: true, result: { id: 710000 + tokenNames.indexOf(name), username: 'owned_' + name, first_name: 'Owned ' + name } });
}
const server = http.createServer(async (req, res) => {
  if (req.url.startsWith('/bot')) {
    const match = req.url.match(/^\/bot([^/]+)\/([^/?]+)/), name = match && tokenNames.find(name => tokens[name] === match[1]);
    const entry = { name: name || 'UNKNOWN', method: match && match[2], at: Date.now() }; telegramRequests.push(entry);
    res.on('close', () => { entry.closed = true; entry.closedAt = Date.now(); });
    if (!name) return json(res, { ok: false, description: 'Owned token required' }, 401);
    if (entry.method === 'getMe') { telegramHolds.set(name, { res, entry }); return; }
    if (entry.method === 'getUpdates') { setTimeout(() => json(res, { ok: true, result: [] }), 100); return; }
    return json(res, { ok: true, result: true });
  }
  const entry = { method: req.method, url: req.url, at: Date.now() }; requests.push(entry);
  try {
    assert.equal(req.headers.authorization, 'Bearer ' + key); assert.equal(req.method, 'POST'); assert.equal(req.url, '/v1/chat/completions');
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw), lastUser = body.messages.filter(message => message.role === 'user').at(-1);
    const text = lastUser && typeof lastUser.content === 'string' ? lastUser.content : JSON.stringify(lastUser && lastUser.content || '');
    const challenge = text.match(/OB_HEALTH_[a-f0-9]{12}/)?.[0];
    const label = challenge ? 'HEALTH' : text.match(/INTENT_(STOP_SAVE|NEW_AFTER_SAVE|NEW_AFTER_CHAT|FORGED_FALLBACK|FORGED_OVERRIDE|TOOL_FREEZE)/)?.[1];
    Object.assign(entry, { label: label || 'UNEXPECTED', model: body.model, temperature: body.temperature, stream: body.stream === true,
      toolCount: (body.tools || []).length });
    assert(Object.values(models).includes(body.model), 'Owned fixture rejects unexpected model: ' + body.model);
    assert(label && label !== 'STOP_SAVE', 'Stopped/unrecognized work must never reach the provider');
    if (challenge) { assert.equal(entry.toolCount, 0); return completion(res, body.model, challenge); }
    if (label === 'TOOL_FREEZE') {
      entry.step = ++toolStep;
      assert(!body.stream && entry.toolCount > 0);
      if (toolStep === 1) return completion(res, body.model, null, [{ id: 'owned_update_model', type: 'function', function: {
        name: 'bots_update', arguments: JSON.stringify({ botId: ids.tools, model: models.next }) } }]);
      assert.equal(toolStep, 2, 'Tool round is finite');
      assert(body.messages.some(message => message.role === 'tool'), 'Second round contains actual tool result');
      return completion(res, body.model, 'INTENT_TOOL_FREEZE_COMPLETED');
    }
    assert(body.stream, 'Ordinary chat uses the actual stream path');
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' }); res.flushHeaders();
    res.on('close', () => { entry.closed = true; }); delta(res, 'INTENT_' + label + '_STARTED');
    streams.set(label, { res, entry });
    if (label.startsWith('FORGED_')) finishStream(label);
  } catch (error) {
    entry.error = error.message;
    if (!res.headersSent) json(res, { error: { message: 'Owned intent fixture: ' + error.message } }, 503);
    else res.end();
  }
});
async function inspectBuild(sourceIdentity) {
  const actual = await app.evaluate(({ app }) => {
    const load = process.getBuiltinModule('module').createRequire(app.getAppPath() + '/package.json');
    const fs = load('fs'), path = load('path'), crypto = load('crypto'), files = {};
    const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
    const visit = name => {
      const file = path.join(app.getAppPath(), name);
      if (fs.statSync(file).isDirectory()) fs.readdirSync(file).sort().forEach(child => visit(name + '/' + child));
      else files[name] = hash(fs.readFileSync(file));
    };
    ['main.js', 'preload.js', 'LICENSE', 'THIRD_PARTY_LICENSES.txt', 'src', 'renderer'].forEach(visit);
    const file = path.join(app.getAppPath(), 'build-info.json'), build = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
    const pkg = load(app.getAppPath() + '/package.json');
    return { version: app.getVersion(), packaged: app.isPackaged, executablePath: process.execPath, appPath: app.getAppPath(),
      userData: app.getPath('userData'), runtimeSha256: hash(JSON.stringify(files)),
      packageIdentity: { name: pkg.name, version: pkg.version, main: pkg.main, dependencies: pkg.dependencies },
      buildInfoVersion: build && build.version || null, sourceSha256: build && build.sourceSha256 || null };
  });
  assert.equal(actual.version, expectedPackage.version); assert.equal(actual.userData, dir);
  assert.deepEqual(actual.packageIdentity, { name: expectedPackage.name, version: expectedPackage.version,
    main: expectedPackage.main, dependencies: expectedPackage.dependencies });
  const runtimeFiles = Object.fromEntries(Object.entries(sourceIdentity.files).filter(([name]) => !['package.json', 'package-lock.json'].includes(name)));
  assert.equal(actual.runtimeSha256, sha(JSON.stringify(runtimeFiles)), 'Actual runtime files match current source');
  if (executable) {
    assert(actual.packaged); assert.equal(fs.realpathSync(actual.executablePath), fs.realpathSync(executable));
    assert(actual.appPath.endsWith('app.asar')); assert.equal(actual.buildInfoVersion, expectedPackage.version);
    assert.equal(actual.sourceSha256, sourceIdentity.sourceSha256); actual.asarSha256 = sha(fs.readFileSync(actual.appPath));
    if (process.env.OPENBOT_E2E_ASAR_SHA256) assert.equal(actual.asarSha256, process.env.OPENBOT_E2E_ASAR_SHA256);
  } else { assert(!actual.packaged); assert.equal(path.resolve(actual.appPath), root); actual.sourceSha256 = sourceIdentity.sourceSha256; }
  return { ...actual, candidateSource: !actual.packaged, versionMeaning: actual.packaged ?
    'Actual packaged App, executable, embedded fingerprint and ASAR runtime verified' : 'Unpackaged source acceptance only' };
}
async function installGates() {
  await app.evaluate(({ ipcMain }) => {
    if (!(ipcMain._invokeHandlers instanceof Map)) throw new Error('Owned intent test requires Electron actual IPC handler map');
    const test = global.__intentTest = { originals: new Map(), gates: {}, invocations: [] };
    for (const channel of ['state:save', 'llm:chat']) {
      const original = ipcMain._invokeHandlers.get(channel);
      if (typeof original !== 'function') throw new Error('Actual handler missing: ' + channel);
      test.originals.set(channel, original); ipcMain.removeHandler(channel);
      ipcMain.handle(channel, (event, ...args) => {
        test.invocations.push({ channel, streamId: args[0] && args[0].streamId || null });
        const gate = test.gates[channel];
        if (!gate || !gate.armed) return original(event, ...args);
        gate.armed = false; gate.entered = true;
        return new Promise((resolve, reject) => {
          gate.release = async failure => {
            if (gate.released) return; gate.released = true;
            if (failure) { reject(new Error(failure)); return; }
            try { resolve(await original(event, ...args)); } catch (error) { reject(error); }
          };
        });
      });
    }
  });
}
async function launch() {
  const env = { ...process.env, OPENBOT_USERDATA: dir, OPENBOT_AGENT_ENGINE: 'pi' };
  for (const name of Object.keys(env)) if (/^(ELECTRON_RUN_AS_NODE|NODE_OPTIONS|GROKBOT_USERDATA|OPENBOT_LIVE_PROVIDERS_FILE)$|(?:API_KEY|API_BASE|BASE_URL)$/.test(name)) delete env[name];
  const sourceIdentity = fingerprint();
  app = await _electron.launch({ executablePath: executable || require('electron'), args: executable ? [] : [root], cwd: root, env, timeout: 20000 });
  launchCount++; const launch = launchCount;
  for (const [stream, pipe] of [['stdout', app.process().stdout], ['stderr', app.process().stderr]]) if (pipe) {
    pipe.on('data', chunk => nativeLogs.push({ launch, stream, text: String(chunk) }));
  }
  page = await app.firstWindow(); page.on('pageerror', error => runtimeErrors.push({ launch, message: error.message }));
  await page.locator('.bot-item').first().waitFor(); const build = await inspectBuild(sourceIdentity);
  if (actualBuild) assert.deepEqual(build, actualBuild); else actualBuild = build;
  await page.evaluate(({ toolId, nextModel }) => {
    window.__intentEvents = []; window.__intentApprovals = []; window.__intentBindings = {};
    for (const [method, kind] of [['onDelta', 'delta'], ['onDone', 'done'], ['onError', 'error']]) {
      window.grokbot[method](event => window.__intentEvents.push({ ...event, eventKind: event.kind || null, kind }));
    }
    window.grokbot.onToolApproval(async request => {
      const allow = request.name === 'bots_update' && request.botId === toolId && request.args.botId === toolId && request.args.model === nextModel;
      window.__intentApprovals.push({ id: request.id, name: request.name, botId: request.botId, allow });
      await window.grokbot.toolApprove({ id: request.id, allow });
    });
  }, { toolId: ids.tools, nextModel: models.next });
  await sleep(450); await installGates();
  launches.push({ launch, pid: app.process().pid, sourceSha256: build.sourceSha256, asarSha256: build.asarSha256 || null });
}
async function arm(channel) {
  await app.evaluate((_electron, channel) => {
    const previous = global.__intentTest.gates[channel];
    if (previous && previous.entered && !previous.released) throw new Error('Previous owned gate still held');
    global.__intentTest.gates[channel] = { armed: true, entered: false, released: false };
  }, channel);
}
async function waitGate(channel) {
  await until(() => app.evaluate((_electron, channel) => !!global.__intentTest.gates[channel]?.entered, channel), channel + ' actual IPC gate entered');
}
async function release(channel, failure) {
  await app.evaluate(async (_electron, { channel, failure }) => {
    const gate = global.__intentTest && global.__intentTest.gates[channel];
    if (gate && gate.release) await gate.release(failure);
  }, { channel, failure });
}
async function releaseGates() {
  if (!app) return;
  for (const channel of ['state:save', 'llm:chat']) await release(channel).catch(() => {});
}
async function chatCount() {
  return app.evaluate(() => global.__intentTest.invocations.filter(item => item.channel === 'llm:chat').length);
}
async function select(id) { await page.locator('.bot-item[data-id="' + id + '"]').click(); }
async function send(id, label, fullText) {
  await select(id); await page.locator('#chat-input').fill(fullText || 'INTENT_' + label); await page.locator('#btn-send').click();
}
async function events() { return page.evaluate(() => window.__intentEvents); }
async function waitReply(label) {
  await until(async () => (await events()).some(event => event.kind === 'done' && String(event.text).includes('INTENT_' + label)), label + ' completion');
  await until(() => page.evaluate(async ({ id, text }) => (await window.grokbot.loadState()).bots.find(bot => bot.id === id).messages.some(message =>
    message.role === 'bot' && message.text.includes(text)), { id: ids.ui, text: 'INTENT_' + label }), label + ' persisted reply');
}
async function stateSnapshot(label) {
  const snapshot = { label, state: await page.evaluate(() => window.grokbot.loadState()), events: await events(),
    audit: await page.evaluate(() => window.grokbot.auditList()), channel: await page.evaluate(() => window.grokbot.channelStatus()),
    tokenPresence: Object.fromEntries(Object.values(ids).map(id => [id, !!read('secrets.json')[id]?.telegram])) };
  checkpoints.push({ label, botIds: snapshot.state.bots.map(bot => bot.id), tokenPresence: snapshot.tokenPresence });
  fs.writeFileSync(path.join(output, 'intent-' + label + '.json'), JSON.stringify(snapshot, null, 2) + '\n'); return snapshot;
}
async function beginBinding(name, id) {
  await page.evaluate(({ name, id, token }) => {
    window.__intentBindings[name] = { status: 'pending' };
    window.grokbot.bindChannel(id, token).then(result => { window.__intentBindings[name] = { status: 'done', result }; },
      error => { window.__intentBindings[name] = { status: 'error', message: error.message }; });
  }, { name, id, token: tokens[name] });
  await until(() => telegramHolds.has(name), name + ' actual Telegram validation held');
}
async function bindingResult(name) {
  await until(() => page.evaluate(name => window.__intentBindings[name]?.status !== 'pending', name), name + ' binding settles');
  return page.evaluate(name => window.__intentBindings[name], name);
}
async function assertNoBinding(id, names) {
  const status = await page.evaluate(async id => (await window.grokbot.channelStatus())[id], id);
  assert(!status || !status.running); assert(!read('secrets.json')[id]?.telegram);
  for (const name of names) assert(!telegramRequests.some(entry => entry.name === name && entry.method === 'getUpdates'), name + ' never polls');
}
async function deleteBot(id) {
  await select(id);
  if (!await page.locator('#btn-del').isVisible()) { await page.locator('#btn-more').click(); await page.locator('#toggle-config').click(); }
  await page.locator('#btn-del').click(); await page.locator('#del-yes').click();
  await until(() => page.evaluate(async id => !(await window.grokbot.loadState()).bots.some(bot => bot.id === id), id), 'Actual UI deletion persisted');
}

(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); origin = 'http://127.0.0.1:' + server.address().port;
  fixture(); await launch(); assert.equal(requests.length, 0); assert.equal(telegramRequests.length, 0);
  record('实际App版本、源码与ASAR一致，只使用独立数据和自有HTTP服务', { packaged: actualBuild.packaged, sourceSha256: actualBuild.sourceSha256 });

  await arm('state:save'); const beforeStop = await chatCount(); await send(ids.ui, 'STOP_SAVE'); await waitGate('state:save');
  assert(await page.locator('#btn-send').evaluate(node => node.classList.contains('stop')));
  await page.locator('#btn-send').click(); assert(!await page.locator('#btn-send').evaluate(node => node.classList.contains('stop')));
  await release('state:save'); await sleep(350);
  assert.equal(await chatCount(), beforeStop); assert.equal(requests.length, 0);
  record('真实发送在状态保存期间停止后，不派发聊天IPC或模型请求');

  await arm('state:save'); await send(ids.ui, 'OLD_SAVE'); await waitGate('state:save'); await page.locator('#btn-send').click();
  await send(ids.ui, 'NEW_AFTER_SAVE'); await release('state:save', 'OWNED_INTENT_OLD_SAVE_FAILURE');
  await until(() => streams.has('NEW_AFTER_SAVE'), 'New round starts after old save failure');
  assert(await page.locator('#btn-send').evaluate(node => node.classList.contains('stop')));
  assert(!requests.some(request => request.label === 'OLD_SAVE'));
  finishStream('NEW_AFTER_SAVE'); await waitReply('NEW_AFTER_SAVE');
  record('旧保存失败不清掉同Bot新一轮，真实新回复正常保存');

  await arm('llm:chat'); await send(ids.ui, 'OLD_CHAT'); await waitGate('llm:chat');
  const oldChatStreamId = await app.evaluate(() => global.__intentTest.invocations.filter(item => item.channel === 'llm:chat').at(-1).streamId);
  await page.locator('#btn-send').click();
  await send(ids.ui, 'NEW_AFTER_CHAT'); await until(() => streams.has('NEW_AFTER_CHAT'), 'New round starts while old chat acknowledgement held');
  await release('llm:chat', 'OWNED_INTENT_OLD_CHAT_FAILURE');
  await app.evaluate(({ BrowserWindow }, { streamId, botId }) => {
    const window = BrowserWindow.getAllWindows().find(window => window.webContents.getURL().includes('/renderer/index.html'));
    if (!window) throw new Error('Owned workbench missing');
    window.webContents.send('llm:error', { streamId, botId, message: 'OWNED_INTENT_LATE_OLD_ERROR' });
  }, { streamId: oldChatStreamId, botId: ids.ui });
  await sleep(180);
  assert(await page.locator('#btn-send').evaluate(node => node.classList.contains('stop')));
  finishStream('NEW_AFTER_CHAT'); await waitReply('NEW_AFTER_CHAT');
  record('旧派发拒绝与带旧streamId的迟到错误不影响新一轮停止入口、回复和保存');

  for (const [id, label, model] of [[ids.fallback, 'FORGED_FALLBACK', models.profile], [ids.override, 'FORGED_OVERRIDE', models.override]]) {
    const streamId = 'direct_' + label;
    assert((await page.evaluate(request => window.grokbot.chat(request), { botId: id, streamId, model: 'forged-renderer-model', temperature: 1.9,
      providerId: 'forged-profile', messages: [{ role: 'user', content: 'INTENT_' + label }] })).ok);
    await until(async () => (await events()).some(event => event.kind === 'done' && event.streamId === streamId), label + ' direct actual completion');
    const request = requests.find(request => request.label === label); assert.equal(request.model, model); assert.equal(request.temperature, 0.37);
    assert.equal((await events()).find(event => event.kind === 'done' && event.streamId === streamId).model, model);
  }
  const health = await page.evaluate(id => window.grokbot.checkRuntimeHealth(id), ids.fallback); assert(health.ok && health.health.status === 'healthy');
  assert.equal(requests.find(request => request.label === 'HEALTH').model, models.profile);
  const beforeInvalid = requests.length;
  const invalid = await page.evaluate(async id => { try { return { accepted: true, value: await window.grokbot.chat({ botId: id,
    streamId: 'direct_invalid', model: 'forged-valid-model', messages: [{ role: 'user', content: 'must reject missing configured model' }] }) }; }
  catch (error) { return { accepted: false, message: error.message }; } }, ids.invalid);
  assert(!invalid.accepted); assert.equal(requests.length, beforeInvalid);
  record('普通聊天和健康检测按主进程Bot/连接模型与温度路由，拒绝界面覆盖和未配置模型');

  await send(ids.tools, 'TOOL_FREEZE', 'INTENT_TOOL_FREEZE：只把当前自有测试Bot的模型改为 ' + models.next + '，经过一次授权后报告完成。');
  await until(async () => (await events()).some(event => event.kind === 'done' && String(event.text).includes('INTENT_TOOL_FREEZE_COMPLETED')), 'Real authorized tool round completes');
  const toolRequests = requests.filter(request => request.label === 'TOOL_FREEZE'); assert.equal(toolRequests.length, 2);
  assert(toolRequests.every(request => request.model === models.profile && request.temperature === 0.37));
  const afterTool = await stateSnapshot('after-tool'); assert.equal(afterTool.state.bots.find(bot => bot.id === ids.tools).model, models.next);
  const done = afterTool.events.find(event => event.kind === 'done' && String(event.text).includes('INTENT_TOOL_FREEZE_COMPLETED'));
  assert.equal(done.model, models.profile); assert.equal(afterTool.audit.runs.find(run => run.id === done.streamId).model, models.profile);
  const approvals = await page.evaluate(() => window.__intentApprovals); assert.equal(approvals.length, 1); assert(approvals[0].allow);
  record('工具聊天继承连接模型，真实授权改模型后当轮请求、审计与完成事件仍冻结原模型');

  await beginBinding('unbind', ids.unbind); assert((await page.evaluate(id => window.grokbot.unbindChannel(id), ids.unbind)).ok);
  const unbound = await bindingResult('unbind'); assert.equal(unbound.status, 'done'); assert.equal(unbound.result.ok, false);
  releaseTelegram('unbind'); await sleep(150); await assertNoBinding(ids.unbind, ['unbind']);
  record('绑定校验尚未返回时解绑，旧绑定返回取消且不保存Token或开启轮询');

  await beginBinding('latestOld', ids.latest); await beginBinding('latestNew', ids.latest);
  const superseded = await bindingResult('latestOld'); assert.equal(superseded.status, 'done'); assert.equal(superseded.result.ok, false);
  releaseTelegram('latestNew'); const latest = await bindingResult('latestNew'); assert.equal(latest.status, 'done'); assert(latest.result.ok);
  await until(() => telegramRequests.some(request => request.name === 'latestNew' && request.method === 'getUpdates'), 'Latest valid binding polls');
  releaseTelegram('latestOld'); await sleep(150);
  assert.equal(read('secrets.json')[ids.latest].telegram, tokens.latestNew);
  assert(!telegramRequests.some(request => request.name === 'latestOld' && request.method === 'getUpdates'));
  assert((await page.evaluate(id => window.grokbot.unbindChannel(id), ids.latest)).ok);
  record('同Bot两次绑定以较新的意图为准，旧验证迟到不能覆盖凭据或重启旧轮询');

  await beginBinding('deleted', ids.deleted); await deleteBot(ids.deleted);
  const deleted = await bindingResult('deleted'); assert.equal(deleted.status, 'done'); assert.equal(deleted.result.ok, false);
  releaseTelegram('deleted'); await sleep(150); await assertNoBinding(ids.deleted, ['deleted']);
  record('真实界面删除等待绑定的Bot，迟到校验不保存凭据或复活渠道');

  await beginBinding('quit', ids.quit); const beforeQuit = await stateSnapshot('before-quit');
  const beforeRestartRequests = requests.length, closing = app; await releaseGates(); await closing.close(); app = null; page = null;
  await until(() => telegramHolds.get('quit').entry.closed, 'Pending validation HTTP closes on quit'); releaseTelegram('quit');
  assert(!read('secrets.json')[ids.quit]?.telegram); assert(!telegramRequests.some(request => request.name === 'quit' && request.method === 'getUpdates'));
  await launch(); await sleep(250); const restarted = await stateSnapshot('cold-restart');
  assert.equal(requests.length, beforeRestartRequests); assert(!restarted.state.bots.some(bot => bot.id === ids.deleted));
  assert.deepEqual(restarted.state.bots.map(bot => bot.id), beforeQuit.state.bots.map(bot => bot.id));
  assert.equal(restarted.state.bots.find(bot => bot.id === ids.tools).model, models.next);
  for (const id of [ids.unbind, ids.latest, ids.deleted, ids.quit]) assert(!restarted.tokenPresence[id]);
  assert(!Object.values(restarted.channel).some(channel => channel.running)); assert.equal(runtimeErrors.length, 0);
  record('退出取消等待中的绑定，冷启动保留真实改动且不重放模型请求或恢复已取消凭据');
})().catch(error => {
  failure = { message: error.message, stack: error.stack }; console.error(error.stack || error); process.exitCode = 1;
}).finally(async () => {
  if (page && !page.isClosed()) {
    try { await stateSnapshot('final-live'); } catch (_) {}
    try { fs.writeFileSync(path.join(output, 'intent-dom.txt'), await page.locator('body').innerText()); } catch (_) {}
  }
  await releaseGates();
  if (app) await app.close().catch(error => { if (!failure) { failure = { message: 'App cleanup: ' + error.message }; process.exitCode = 1; } });
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  const receipt = { ok: !failure && results.length === 10, version: expectedPackage.version, generatedAt: new Date().toISOString(),
    actualBuild: actualBuild || null, selectedExecutable: executable || null, sourceRoot: root,
    environment: 'Actual Electron UI/IPC handlers with scoped one-request gates, owned model HTTP and held Telegram validation only',
    realProviders: false, realAccounts: false, userDataIsolated: true, productionSourceModified: false,
    results, passed: results.length, failed: failure ? 1 : 0, requests, telegramRequests, runtimeErrors, launches, checkpoints,
    ...(failure ? { failure } : {}) };
  fs.writeFileSync(path.join(output, 'intent-receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
  fs.writeFileSync(path.join(output, 'intent-native-log.json'), JSON.stringify(nativeLogs, null, 2) + '\n');
  for (const stream of ['stdout', 'stderr']) fs.writeFileSync(path.join(output, 'intent-' + stream + '.log'),
    nativeLogs.filter(item => item.stream === stream).map(item => item.text).join(''));
  console.log(results.length + '/10 passed' + (failure ? '; failed' : ''));
  fs.rmSync(owned, { recursive: true, force: true });
});
