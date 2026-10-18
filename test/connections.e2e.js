#!/usr/bin/env node
'use strict';
// Native connection workflow with three isolated localhost services only.
// Profile A/B are created through the actual settings UI, never injected.
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const { _electron } = require('playwright-core');
const { Config } = require('../src/config');
const { fingerprint } = require('../scripts/build-manifest');

const root = path.resolve(__dirname, '..');
const output = process.env.OPENBOT_E2E_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-connections-evidence-'));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-connections-user-'));
fs.mkdirSync(output, { recursive: true });
const expectedVersion = require('../package.json').version;
const defaults = { id: 'fixture-global-default', name: '全局默认连接', model: 'connection-global-model', key: 'connection-fixture-default-key' };
const connectionA = { name: '连接 A 原生验收', model: 'connection-a-model', changedModel: 'connection-a-bot-model', key: 'connection-fixture-a-key' };
const connectionB = { name: '连接 B 原生验收', model: 'connection-b-model', key: 'connection-fixture-b-key' };
const results = [], requests = [], services = [];
let app, testedBuild, initialHost, botA, botB, profileA, profileB, failure = null;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, label, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (await fn()) return; await sleep(60); }
  throw new Error('Timeout: ' + label);
}
function record(name, ok, detail = {}) {
  assert(ok, name);
  results.push({ name, ok: true, ...detail });
  console.log('PASS | ' + name);
}
const allKeys = () => [defaults.key, connectionA.key, connectionB.key];
const clean = value => allKeys().reduce((text, key) => text.split(key).join('[fixture-key-redacted]'), String(value));

async function service(id, fixture, models) {
  const server = http.createServer(async (req, res) => {
    const authorized = req.headers.authorization === 'Bearer ' + fixture.key;
    const request = { service: id, method: req.method, path: req.url, authorized };
    requests.push(request);
    try {
      if (!authorized) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Owned fixture credential mismatch' } })); return;
      }
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: models.map(model => ({ id: model })) })); return;
      }
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions') { res.writeHead(404); res.end(); return; }
      let raw = ''; for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw); request.model = body.model; request.stream = body.stream === true;
      if (!models.includes(body.model)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Owned fixture rejects unknown model' } })); return;
      }
      const text = 'CONNECTION_' + id.toUpperCase() + '_REPLY:' + body.model;
      if (body.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        res.write('data: ' + JSON.stringify({ model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] }) + '\n\n');
        res.write('data: ' + JSON.stringify({ model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + '\n\n');
        res.end('data: [DONE]\n\n');
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ model: body.model, choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }] }));
      }
    } catch (error) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: clean(error.message) } }));
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const value = { id, server, origin }; services.push(value); return value;
}

async function inspectBuild() {
  const actual = await app.evaluate(({ app }) => {
    const load = process.getBuiltinModule('module').createRequire(app.getAppPath() + '/package.json');
    const fs = load('fs'), path = load('path'), file = path.join(app.getAppPath(), 'build-info.json');
    const build = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
    return { version: load(app.getAppPath() + '/package.json').version, packaged: app.isPackaged, sourceSha256: build && build.sourceSha256 || null };
  });
  assert.equal(actual.version, expectedVersion, 'actual App version must match source');
  if (process.env.OPENBOT_E2E_APP) {
    assert(actual.packaged, 'final-package verification needs a packaged App');
    assert.equal(actual.sourceSha256, fingerprint().sourceSha256, 'actual App fingerprint must match current runtime');
  }
  return actual;
}
const postRequests = () => requests.filter(request => request.method === 'POST');
const modelRequests = () => requests.filter(request => request.path === '/v1/models');

(async () => {
  const defaultService = await service('default', defaults, [defaults.model]);
  const aService = await service('a', connectionA, [connectionA.model, connectionA.changedModel]);
  const bService = await service('b', connectionB, [connectionB.model]);
  // A known global default makes accidental selection or credential fallback
  // observable. The two connections under test are still created via the UI.
  const config = new Config(dir);
  assert(config.upsertProfile({ id: defaults.id, name: defaults.name, baseUrl: defaultService.origin + '/v1', apiKey: defaults.key, model: defaults.model }).ok);
  assert(config.selectProfile(defaults.id).ok);
  const env = { ...process.env, OPENBOT_USERDATA: dir, OPENBOT_AGENT_ENGINE: 'pi' };
  for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'OPENBOT_API_KEY', 'XAI_API_KEY', 'GROK_API_KEY', 'OPENBOT_API_BASE', 'GROK_API_BASE']) delete env[key];
  const executable = process.env.OPENBOT_E2E_APP;
  const launch = () => _electron.launch({ executablePath: executable || require('electron'), args: executable ? [] : [root], cwd: root, env, timeout: 20000 });
  app = await launch(); let page = await app.firstWindow(); await page.waitForSelector('.bot-item');
  testedBuild = await inspectBuild();
  initialHost = (await page.evaluate(() => window.grokbot.info())).executionHost;
  assert(initialHost.available && initialHost.id);
  await until(() => page.evaluate(async () => !!(await window.grokbot.loadState())?.bots?.length), 'initial Bot snapshot saved');
  const fresh = await page.evaluate(() => window.grokbot.loadState());
  botA = fresh.activeId || fresh.bots[0].id;

  const selectBot = async id => page.locator('.bot-item[data-id="' + id + '"]').click();
  const createConnection = async (botId, fixture, origin, screenshot) => {
    await selectBot(botId); await page.locator('#btn-settings').click(); await page.locator('#set-tab-model').click();
    await page.selectOption('#set-profile', '__new__');
    await page.locator('#set-profile-name').fill(fixture.name);
    await page.locator('#set-base').fill(origin + '/v1');
    await page.locator('#set-key').fill(fixture.key);
    await page.locator('#set-model').fill(fixture.model);
    if (screenshot) await page.screenshot({ path: path.join(output, screenshot) });
    await page.locator('#set-save').click(); await page.locator('#set-mask').waitFor({ state: 'hidden' });
    const state = await page.evaluate(() => window.grokbot.loadState());
    const view = await page.evaluate(() => window.grokbot.getConfig());
    const profile = view.profiles.find(profile => profile.name === fixture.name);
    assert(profile, 'new named connection must exist after Save');
    assert.equal(state.bots.find(bot => bot.id === botId).providerId, profile.id);
    assert.equal(state.bots.find(bot => bot.id === botId).model, fixture.model);
    assert.equal(view.activeProfileId, defaults.id, 'binding must not change global default');
    return profile.id;
  };
  profileA = await createConnection(botA, connectionA, aService.origin, 'connections-new-profile.png');
  let cfg = await page.evaluate(() => window.grokbot.getConfig());
  record('在现有设置中新建连接A并仅绑定当前Bot，全局默认不变且保存不发模型请求',
    cfg.profiles.find(profile => profile.id === profileA).baseUrl === aService.origin + '/v1' &&
    cfg.profiles.find(profile => profile.id === profileA).model === connectionA.model && requests.length === 0);

  await page.locator('#btn-new-bot').click(); await page.locator('#m-name').fill('连接 B 原生 Bot'); await page.locator('#m-create').click();
  await page.locator('#modal-mask').waitFor({ state: 'hidden' });
  await until(() => page.evaluate(async () => (await window.grokbot.loadState()).bots.some(bot => bot.name === '连接 B 原生 Bot')), 'UI-created second Bot persisted');
  botB = (await page.evaluate(() => window.grokbot.loadState())).bots.find(bot => bot.name === '连接 B 原生 Bot').id;
  profileB = await createConnection(botB, connectionB, bService.origin);
  let saved = await page.evaluate(() => window.grokbot.loadState()); cfg = await page.evaluate(() => window.grokbot.getConfig());
  record('再创建连接B并绑定另一Bot，连接A与全局默认保持原样',
    profileA !== profileB && saved.bots.find(bot => bot.id === botA).providerId === profileA &&
    cfg.activeProfileId === defaults.id && cfg.profiles.find(profile => profile.id === profileA).model === connectionA.model &&
    cfg.profiles.find(profile => profile.id === profileB).model === connectionB.model && requests.length === 0);

  const send = async (botId, expectedService, model) => {
    await selectBot(botId);
    const text = 'CONNECTION_' + expectedService.toUpperCase() + '_REPLY:' + model;
    const before = await page.evaluate(async ({ botId, text }) => (await window.grokbot.loadState()).bots.find(bot => bot.id === botId).messages.filter(message => message.role === 'bot' && message.text.includes(text)).length, { botId, text });
    const beforeRequests = postRequests().length;
    await page.locator('#chat-input').fill('Verify only this Bot connection.'); await page.locator('#btn-send').click();
    await until(() => page.evaluate(async ({ botId, text, before }) => (await window.grokbot.loadState()).bots.find(bot => bot.id === botId).messages.filter(message => message.role === 'bot' && message.text.includes(text)).length > before, { botId, text, before }), 'reply from selected connection ' + expectedService);
    assert.equal(postRequests().length, beforeRequests + 1);
    const request = postRequests().at(-1); assert.equal(request.service, expectedService); assert.equal(request.model, model); assert(request.authorized);
  };
  await send(botA, 'a', connectionA.model); await send(botB, 'b', connectionB.model);
  record('两个Bot的真实流式请求分别到自己的地址，使用各自凭据和模型',
    postRequests().length === 2 && requests.every(request => request.authorized) && !requests.some(request => request.service === 'default'));

  await selectBot(botA); await page.locator('#btn-settings').click(); await page.locator('#set-tab-model').click(); await page.locator('#set-model').fill(connectionA.changedModel);
  await page.screenshot({ path: path.join(output, 'connections-bot-model.png') });
  await page.locator('#set-save').click(); await page.locator('#set-mask').waitFor({ state: 'hidden' });
  saved = await page.evaluate(() => window.grokbot.loadState()); cfg = await page.evaluate(() => window.grokbot.getConfig());
  assert.equal(saved.bots.find(bot => bot.id === botA).model, connectionA.changedModel);
  assert.equal(saved.bots.find(bot => bot.id === botB).model, connectionB.model);
  assert.equal(cfg.profiles.find(profile => profile.id === profileA).model, connectionA.model);
  await send(botA, 'a', connectionA.changedModel);
  record('修改当前Bot模型只改变其实际请求，不改连接默认模型或另一Bot',
    cfg.profiles.find(profile => profile.id === profileB).model === connectionB.model && cfg.activeProfileId === defaults.id);

  const postsBeforeTests = postRequests().length;
  for (const [botId, profileId, expectedService] of [[botA, profileA, 'a'], [botB, profileB, 'b']]) {
    await selectBot(botId); await page.locator('#btn-settings').click(); await page.locator('#set-tab-model').click();
    assert.equal(await page.locator('#set-profile').inputValue(), profileId);
    const before = modelRequests().length;
    await page.locator('#set-test').click();
    await until(async () => modelRequests().length === before + 1 && !await page.locator('#set-test').isDisabled(), 'selected named connection GET/models');
    assert.equal(modelRequests().at(-1).service, expectedService); assert(modelRequests().at(-1).authorized);
    assert(!await page.locator('#set-status').evaluate(node => node.classList.contains('error')));
    await page.locator('#set-close').click();
  }
  record('测试连接经真实IPC使用当前选中的命名连接，不请求全局默认或模型回复',
    modelRequests().length === 2 && postRequests().length === postsBeforeTests && !requests.some(request => request.service === 'default'));

  const beforeUnknown = requests.length;
  const unknown = await page.evaluate(async () => {
    const results = [];
    for (const profileId of ['missing-owned-connection', '__new__', '__proto__']) {
      try { const result = await window.grokbot.testConnection({ profileId }); results.push({ rejected: result && result.ok === false, message: result && result.message }); }
      catch (error) { results.push({ rejected: true, message: error.message }); }
    }
    return results;
  });
  await sleep(150);
  record('未知或非法连接ID在请求前拒绝，不借用任何默认地址和Key',
    unknown.every(result => result.rejected) && requests.length === beforeUnknown &&
    (await page.evaluate(() => window.grokbot.getConfig())).activeProfileId === defaults.id);

  const botData = fs.readFileSync(path.join(dir, 'bots.json'), 'utf8');
  const audit = await page.evaluate(() => window.grokbot.auditList({ limit: 200 }));
  const configView = await page.evaluate(() => window.grokbot.getConfig());
  const auditFile = path.join(dir, 'tool-history.json');
  const auditData = fs.existsSync(auditFile) ? fs.readFileSync(auditFile, 'utf8') : '';
  record('连接凭据留在主进程配置，不进入Bot数据、审计或渲染层配置视图',
    allKeys().every(key => !botData.includes(key) && !auditData.includes(key) && !JSON.stringify(audit).includes(key) && !JSON.stringify(configView).includes(key)) &&
    configView.profiles.filter(profile => [profileA, profileB].includes(profile.id)).every(profile => profile.hasKey && profile.apiKeyMasked && !Object.hasOwn(profile, 'apiKey')));

  const beforeRestart = requests.length;
  const transcriptSizes = (await page.evaluate(() => window.grokbot.loadState())).bots.filter(bot => [botA, botB].includes(bot.id)).map(bot => ({ id: bot.id, count: bot.messages.length }));
  await app.close(); app = null;
  app = await launch(); page = await app.firstWindow(); await page.waitForSelector('.bot-item');
  assert.deepEqual(await inspectBuild(), testedBuild);
  await sleep(500);
  saved = await page.evaluate(() => window.grokbot.loadState()); cfg = await page.evaluate(() => window.grokbot.getConfig());
  const host = (await page.evaluate(() => window.grokbot.info())).executionHost;
  for (const previous of transcriptSizes) assert.equal(saved.bots.find(bot => bot.id === previous.id).messages.length, previous.count);
  record('重启保留逐Bot绑定、独立模型和全局默认，既有对话与模型请求不重放',
    saved.bots.find(bot => bot.id === botA).providerId === profileA && saved.bots.find(bot => bot.id === botA).model === connectionA.changedModel &&
    saved.bots.find(bot => bot.id === botB).providerId === profileB && saved.bots.find(bot => bot.id === botB).model === connectionB.model &&
    cfg.activeProfileId === defaults.id && cfg.profiles.find(profile => profile.id === profileA).model === connectionA.model &&
    host.available && host.id === initialHost.id && requests.length === beforeRestart);
  await send(botA, 'a', connectionA.changedModel); await send(botB, 'b', connectionB.model);
  record('重启后的两个Bot继续使用自己的真实本地连接，未回退默认配置',
    requests.length === beforeRestart + 2 && !requests.some(request => request.service === 'default') && requests.every(request => request.authorized));
})().catch(error => {
  failure = { message: clean(error.message), stack: clean(error.stack || error) };
  console.error(failure.stack); process.exitCode = 1;
}).finally(async () => {
  if (app) await app.close().catch(error => { if (!failure) { failure = { message: clean('App cleanup: ' + error.message) }; process.exitCode = 1; } });
  for (const fixture of services) {
    fixture.server.closeAllConnections();
    await new Promise(resolve => fixture.server.close(resolve));
  }
  const receipt = { version: expectedVersion, actualBuild: testedBuild || null,
    environment: 'Real isolated Electron, UI-created named connections, three distinct localhost model services; no paid requests',
    generatedAt: new Date().toISOString(), realProviders: false, hostId: initialHost && initialHost.id || null,
    botBindings: [{ botId: botA || null, profileId: profileA || null }, { botId: botB || null, profileId: profileB || null }],
    fixtureOrigins: services.map(fixture => ({ service: fixture.id, origin: fixture.origin })), requests,
    results, passed: results.length, failed: failure ? 1 : 0, ...(failure ? { failure } : {}) };
  fs.writeFileSync(path.join(output, 'connections-receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
  console.log(results.length + '/9 passed' + (failure ? '; failed' : ''));
});
